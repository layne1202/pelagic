import { useState, useEffect, useRef } from 'react';
import * as THREE from 'three';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useZarrStore } from '@/stores/ZarrStore';
import { useShallow } from 'zustand/shallow';
import { GetDimInfo, GetCurrentArray } from '@/lib/helpers';
import { GetAttributes } from '@/data/zarr/ZarrLoaderLRU';
import { GetArray } from '@/data/zarr/GetArray';
import { handleIrregularGrid, reproject } from '@/gpu/textures/ProjectionTexture';
import { parseExtent } from '@/data/geo/parseExtent';
import { createDataTexture, updateMainTexturesInPlace } from '@/gpu/textures/TextureMakers';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useColormapStore } from '@/stores/ColormapStore';
import { getRasterData } from '@/data/zarr/GTGetters';
import { detectGeographicAxisMapping } from '@/lib/axisOrientation';
import { analyzeSparseCoverage, consumeSavedSparseSlice } from '@/lib/sparseComposite';
import { IDENTITY_CONVERSION, UNIT_PRESETS, createCustomConversion } from '@/lib/unitConversion';
import { clearActiveLoad, isAbortError, registerActiveController } from '@/lib/loadAbort';
import { DEFAULT_NATIVE_CRS } from '@/data/geo/projectionPresets';

export const useDataFetcher = () => {
    const { variable, bivariate, variable2, setUnits, setIsFlat, setUseF16Textures, setValueScales,
    setShape, setDataShape, setFlipY, setMainTextures, setMetadata, setPlotOn, setStatus, setScalingFactors} = useGlobalStore(
    useShallow(s => ({
        variable: s.variable, bivariate: s.bivariate, variable2: s.variable2,
        setUnits: s.setUnits, setIsFlat: s.setIsFlat, setUseF16Textures: s.setUseF16Textures, setValueScales: s.setValueScales,
        setShape: s.setShape, setDataShape: s.setDataShape, setFlipY: s.setFlipY, setMainTextures: s.setMainTextures,
        setMetadata: s.setMetadata, setPlotOn: s.setPlotOn, setStatus: s.setStatus, setScalingFactors: s.setScalingFactors
    })))
    const {preProject, setPlotType} = usePlotStore(useShallow(s => ({
        preProject: s.preProject, setPlotType: s.setPlotType
    })))
    const {reFetch, silentReFetchNonce, useGT} = useZarrStore(useShallow(s => ({
        reFetch: s.reFetch, silentReFetchNonce: s.silentReFetchNonce, useGT: s.useGT
    })))

    //---- Local State ----//
    const [show, setShow] = useState<boolean>(false);
    const [stableMetadata, setStableMetadata] = useState<Record<string, any>>({});
    const prevVarRef = useRef<string | undefined>(undefined);
    const silentReqIdRef = useRef(0);
    const arrayGetter = useGT ? getRasterData : GetArray
    useEffect(() => {
        if (variable) {
            // Could remove this. But I think it looks better to just wipe then have an empty texture.
            // ---- RESET STATES ---- //
            setShow(false);
            setUseF16Textures(false);
            // Keep URL-provided crs through the reset when preprojecting or restoring a .bzproj workspace
            const {
                nativeCRS: urlNativeCRS,
                destCRS: urlDestCRS,
                sparseViewMode: prevSparseMode,
                pendingProjectRestore,
            } = usePlotStore.getState();
            const isProjectRestore = Boolean(pendingProjectRestore);
            const isVarSwitch = prevVarRef.current !== undefined && prevVarRef.current !== variable;
            prevVarRef.current = variable;
            if (prevSparseMode === 'composite' || isVarSwitch) {
                if (prevSparseMode === 'composite') consumeSavedSparseSlice();
                useAnalysisStore.setState({
                    analysisMode: false,
                    analysisArray: new Uint8Array(1),
                    analysisShape: [],
                    analysisDepthRange: null,
                    analysisDim: null,
                    analysisInfo: undefined,
                });
            }
            if (isVarSwitch) {
                usePlotStore.getState().triggerAbortTemporal();
            }
            usePlotStore.setState({
                nativeCRS: undefined,
                destCRS: undefined,
                sparseViewMode: 'slice',
                ...(isVarSwitch ? {
                    playingCollapsedDim: null,
                    animate: false,
                    temporalMode: 'raw' as const,
                    temporalSigMask: null,
                    origFieldMeta: null,
                    diffMeta: null,
                    selectedBasinId: 0,
                    unitConversion: IDENTITY_CONVERSION,
                } : {}),
            });
            useGlobalStore.getState().setRemapTexture(undefined);
            useGlobalStore.getState().setRemapBorders(undefined);
            // ---- FETCH DATA ---- //
            try {
                //---- Texture Cleanup (deferred safely inside GlobalStore.setMainTextures) ----//
                setMainTextures(undefined);
                //----- TimeSeries Cleanup ----//
                useGlobalStore.setState({timeSeries:{}, dimCoords:{}})
                //---- Fetch DimInfo FIRST so non-standard (lon, lat) ordering sets axisMapping before GetArray ----//
                let cancelled = false;
                const loadController = new AbortController();
                const loadSignal = registerActiveController(loadController);
                (async () => {
                    try {
                        const arrays = await GetDimInfo(variable);
                        if (cancelled || loadSignal.aborted) return;
                        const { dimArrays, dimUnits, dimNames } = arrays;
                        const existingMapping = useZarrStore.getState().axisMapping;
                        const detectedMapping = detectGeographicAxisMapping(dimNames, dimUnits);
                        const hasDetectedOverride =
                            detectedMapping.x >= 0 || detectedMapping.y >= 0 || detectedMapping.z >= 0;
                        const hasValidExisting =
                            existingMapping &&
                            existingMapping.x >= 0 &&
                            existingMapping.y >= 0 &&
                            existingMapping.x < dimNames.length &&
                            existingMapping.y < dimNames.length &&
                            (existingMapping.z == null || existingMapping.z < 0 || existingMapping.z < dimNames.length);
                        const rawMapping = hasDetectedOverride
                            ? detectedMapping
                            : hasValidExisting
                                ? existingMapping
                                : detectedMapping;
                        const mapping = {
                            x: rawMapping.x,
                            y: rawMapping.y,
                            z: rawMapping.z ?? -1,
                        };
                        useZarrStore.getState().setAxisMapping(mapping);
                        useGlobalStore.setState({
                            dimArrays, dimNames, dimUnits,
                            axisDimArrays: dimArrays, axisDimNames: dimNames, axisDimUnits: dimUnits
                        });
                        const yIdx = (mapping.y >= 0 && mapping.y < dimArrays.length)
                            ? mapping.y
                            : Math.max(0, dimArrays.length - 2);
                        const targetDim = dimArrays[yIdx] || dimArrays[0];
                        const shouldFlip = (targetDim && targetDim.length >= 2) ? targetDim[1] < targetDim[0] : false;
                        setFlipY(shouldFlip);

                        //---- Main Fetch & Metadata in parallel using resolved axisMapping ----//
                        const scalingFactors: number[] = [];
                        const promises: Promise<any>[] = [];
                        const valueScales: {minVal: number, maxVal:number}[] = [];
                        if (bivariate) promises.push(arrayGetter(variable2, { signal: loadSignal }).then(
                            result => {
                                if (cancelled || loadSignal.aborted) return;
                                scalingFactors[1] = result.scalingFactor ?? 0;
                                valueScales[1] = result.valueScale;
                            }
                        ));
                        promises.push(arrayGetter(undefined, { signal: loadSignal }).then((result) => {
                            if (cancelled || loadSignal.aborted) return;
                            setDataShape(result.shape);
                            const shape = result.shape.filter((val) => val != 1);
                            const activeIndices = result.indices.filter((_, idx) => result.shape[idx] != 1);
                            useGlobalStore.getState().setActiveIndices(activeIndices);
                            scalingFactors[0] = result.scalingFactor ?? 0;
                            valueScales[0] = result.valueScale;
                            useAnalysisStore.setState({originalScalingFactor: result.scalingFactor ?? 0});
                            const shapeLength = shape.length;
                            const curPlotType = usePlotStore.getState().plotType;
                            if (shapeLength === 2) {
                                setIsFlat(true);
                                if (!["flat", "sphere"].includes(curPlotType)) {
                                    setPlotType("flat");
                                }
                            } else {
                                setIsFlat(false);
                            }
                            const aspectRatio = shape[shapeLength - 2] / Math.max(1, shape[shapeLength - 1]);
                            const timeRatio = shapeLength >= 3 ? shape[shapeLength - 3] / Math.max(1, shape[shapeLength - 1]) : 1;
                            setShape(new THREE.Vector3(2, (Number.isFinite(aspectRatio) ? aspectRatio : 1) * 2, Math.max(Number.isFinite(timeRatio) ? timeRatio : 1, 2)));
                        }));

                        const units: string[] = [];
                        promises.push(GetAttributes(variable).then((result) => {
                            if (cancelled || loadSignal.aborted) return;
                            setMetadata(result);
                            setStableMetadata(result);
                            units[0] = result.units;
                        }));
                        if (bivariate) promises.push(GetAttributes(variable2).then((result) => {
                            if (cancelled || loadSignal.aborted) return;
                            units[1] = result.units;
                        }));

                        await Promise.all(promises);
                        if (cancelled || loadSignal.aborted) return;
                        try {
                            await parseExtent();
                        } catch (extentErr) {
                            console.warn("parseExtent failed:", extentErr);
                        }
                        if (cancelled || loadSignal.aborted) return;
                        // Detect sparse gridded observations (e.g. SOCATv2025 ship tracks 0.4–3%, 95 empty months incl. t=0;
                        // daily ESA_CCI_SM swaths ~1–2%) and configure optimal Flat Map + auto-jump to peak coverage month
                        // + robust P2–P98 color scale when coastal outliers compress ocean gradients.
                        try {
                            const curArr = GetCurrentArray();
                            const curShape = useGlobalStore.getState().dataShape;
                            const isBC = useGlobalStore.getState().borderCompatible;
                            const isSOCATLike = /socat|tracks?_gridded/i.test(`${useGlobalStore.getState().initStore} ${variable}`);
                            const info = (curArr && curArr.length > 0 && isBC && curShape.length >= 2)
                                ? analyzeSparseCoverage(curArr, curShape, isSOCATLike)
                                : null;
                            if (info && info.isSparse) {
                                const shouldJump = !isProjectRestore && info.nz > 1 && info.validCounts[0] === 0 && info.validCounts[info.peakIdx] > 0;
                                const nextAnimProg = shouldJump ? info.peakIdx / Math.max(1, info.nz - 1) : 0;
                                const curIdx = shouldJump ? info.peakIdx : 0;
                                const curValid = info.validCounts[curIdx] ?? 0;
                                usePlotStore.setState({
                                    ...(!isProjectRestore && !preProject ? {
                                        plotType: 'flat',
                                        useOrtho: true,
                                        showCoastlines: true,
                                    } : {}),
                                    sparseBoost: true,
                                    sparseViewMode: 'slice',
                                    ...(shouldJump ? { animProg: nextAnimProg } : {}),
                                    sparseInfo: {
                                        validPct: Math.round((curValid / info.sliceTotal) * 10000) / 100,
                                        medianValidPct: Math.round(info.medianValidPct * 100) / 100,
                                        totalCount: info.sliceTotal,
                                        validCount: curValid,
                                        validCounts: info.validCounts,
                                        peakIdx: info.peakIdx,
                                        firstValidIdx: info.firstValidIdx,
                                        emptyCount: info.emptyCount,
                                        everValidPct: Math.round(info.everValidPct * 100) / 100,
                                        everValidCount: info.everValidCount,
                                        autoSwitched: !isProjectRestore && !preProject,
                                        autoJumped: shouldJump,
                                    },
                                });
                                if (!isProjectRestore && info.hasExtremeOutliers && valueScales[0]) {
                                    valueScales[0] = { minVal: info.p2, maxVal: info.p98 };
                                }
                            } else {
                                const curIsBC = useGlobalStore.getState().borderCompatible;
                                usePlotStore.setState({
                                    sparseInfo: null,
                                    sparseViewMode: 'slice',
                                    sparseBoost: false,
                                    // Preserve project / URL-preProject plotType instead of forcing Sphere
                                    ...(!isProjectRestore && !preProject
                                        ? (curIsBC
                                            ? { plotType: 'sphere' as const, useOrtho: true }
                                            : usePlotStore.getState().plotType === 'sphere'
                                                ? { plotType: 'flat' as const }
                                                : {})
                                        : {}),
                                });
                            }
                        } catch (sparseErr) {
                            console.warn("Sparse coverage detection failed:", sparseErr);
                            usePlotStore.setState({ sparseInfo: null, sparseViewMode: 'slice', sparseBoost: false });
                        }
                        if (cancelled || loadSignal.aborted) return;
                        setValueScales(valueScales);
                        createDataTexture();
                        if (isProjectRestore && pendingProjectRestore) {
                            const proj = pendingProjectRestore;
                            const cm = useColormapStore.getState();
                            if (typeof proj.discreteLevels === 'number') cm.setDiscreteLevels(proj.discreteLevels);
                            if (typeof proj.flipColormap === 'boolean') cm.setFlipColormap(proj.flipColormap);
                            if (typeof proj.colormapName === 'string' && proj.colormapName) cm.setColormapName(proj.colormapName);
                            let restoredConv = IDENTITY_CONVERSION;
                            if (proj.unitConversionId === 'custom' && typeof proj.customUnitScale === 'number') {
                                restoredConv = createCustomConversion(
                                    proj.customUnitScale,
                                    typeof proj.customUnitOffset === 'number' ? proj.customUnitOffset : 0,
                                    typeof proj.customUnitTarget === 'string' ? proj.customUnitTarget : ''
                                );
                            } else if (typeof proj.unitConversionId === 'string' && proj.unitConversionId !== 'none') {
                                restoredConv = UNIT_PRESETS.find((u) => u.id === proj.unitConversionId) ?? IDENTITY_CONVERSION;
                            }
                            usePlotStore.setState({
                                plotType: proj.plotType || usePlotStore.getState().plotType,
                                centralLon: typeof proj.centralLon === 'number' ? proj.centralLon : usePlotStore.getState().centralLon,
                                valueRange: Array.isArray(proj.valueRange) ? proj.valueRange : [0, 1],
                                ...(Array.isArray(proj.xRange) ? { xRange: proj.xRange } : {}),
                                ...(Array.isArray(proj.yRange) ? { yRange: proj.yRange } : {}),
                                ...(Array.isArray(proj.zRange) ? { zRange: proj.zRange } : {}),
                                cScale: typeof proj.cScale === 'number' ? proj.cScale : 1,
                                cOffset: typeof proj.cOffset === 'number' ? proj.cOffset : 0,
                                nanColor: typeof proj.nanColor === 'string' ? proj.nanColor : usePlotStore.getState().nanColor,
                                nanTransparency: typeof proj.nanTransparency === 'number' ? proj.nanTransparency : 0,
                                ...(typeof proj.volumeNanVisible === 'boolean' ? { volumeNanVisible: proj.volumeNanVisible } : {}),
                                selectedBasinId: typeof proj.selectedBasinId === 'number' ? proj.selectedBasinId : 0,
                                ...(typeof proj.depthInterpMode === 'string' ? { depthInterpMode: proj.depthInterpMode as any } : {}),
                                showCrossSection: Boolean(proj.showCrossSection),
                                ...(typeof proj.crossSectionAxis === 'string' ? { crossSectionAxis: proj.crossSectionAxis as any } : {}),
                                ...(typeof proj.showSliceX === 'boolean' ? { showSliceX: proj.showSliceX } : {}),
                                ...(typeof proj.showSliceY === 'boolean' ? { showSliceY: proj.showSliceY } : {}),
                                ...(typeof proj.showSliceZ === 'boolean' ? { showSliceZ: proj.showSliceZ } : {}),
                                sliceXPos: typeof proj.sliceXPos === 'number' ? proj.sliceXPos : 0.5,
                                sliceYPos: typeof proj.sliceYPos === 'number' ? proj.sliceYPos : 0.5,
                                sliceZPos: typeof proj.sliceZPos === 'number' ? proj.sliceZPos : 0.5,
                                ...(typeof proj.animProg === 'number' ? { animProg: proj.animProg } : {}),
                                transectPoints: Array.isArray(proj.transectPoints) ? proj.transectPoints : [],
                                showIsoSurface: Boolean(proj.showIsoSurface),
                                isoThreshold: typeof proj.isoThreshold === 'number' ? proj.isoThreshold : 60,
                                unitConversion: restoredConv,
                                exportBbox: proj.bbox ?? null,
                                exportGridStep: typeof proj.gridStepDeg === 'number' ? proj.gridStepDeg : 30,
                                smoothSeam180: typeof proj.smoothSeam180 === 'boolean' ? proj.smoothSeam180 : true,
                                smoothSeamWidthDeg: typeof proj.smoothSeamWidthDeg === 'number' ? proj.smoothSeamWidthDeg : 2.0,
                                pendingProjectRestore: null,
                            });
                            if (typeof proj.destCRS === 'string' && proj.destCRS.trim()) {
                                usePlotStore.setState({
                                    nativeCRS: usePlotStore.getState().nativeCRS ?? DEFAULT_NATIVE_CRS,
                                    destCRS: proj.destCRS,
                                });
                                reproject(540);
                            } else {
                                handleIrregularGrid();
                            }
                        } else if (preProject) {
                            usePlotStore.setState({
                                nativeCRS: urlNativeCRS ?? usePlotStore.getState().nativeCRS,
                                destCRS: urlDestCRS,
                                preProject: false
                            });
                            reproject();
                        }
                        else handleIrregularGrid();
                        setShow(true);
                        setPlotOn(true);
                        setStatus(null);
                        setUnits(units);
                        setScalingFactors(scalingFactors);
                    } catch (error) {
                        if (cancelled || loadSignal.aborted || isAbortError(error)) {
                            setStatus(null);
                            useGlobalStore.getState().setProgress(0);
                            return;
                        }
                        console.error("Failed to fetch/render variable data:", error);
                        setStatus(`Error: ${error instanceof Error ? error.message : String(error)}`);
                        setTimeout(() => {
                            const cur = useGlobalStore.getState().status;
                            if (cur && cur.startsWith("Error:")) setStatus(null);
                        }, 5000);
                    } finally {
                        clearActiveLoad(loadSignal);
                    }
                })();
                return () => {
                    cancelled = true;
                    try { loadController.abort(); } catch {}
                    clearActiveLoad(loadSignal);
                };
            } catch (error) {
                console.warn("useDataFetcher reset error:", error);
                setStatus(null);
                return;
            }
        } else {
            prevVarRef.current = undefined;
            setShow(false);
            setMainTextures(undefined);
            useGlobalStore.getState().setRemapTexture(undefined);
            useGlobalStore.getState().setRemapBorders(undefined);
            setMetadata(null);
        }
    }, [reFetch]);

    // Seamless in-place update for multi-file merged time stepping / playback:
    // Preserves camera, depth layer (animProg), valueRange (OMZ clipping!), x/y/z crop,
    // locked colorbar scale, projection, borders, and colormap with ZERO blank screen flash.
    useEffect(() => {
        if (silentReFetchNonce === 0 || !variable) return;
        let cancelled = false;
        const reqId = ++silentReqIdRef.current;
        const controller = new AbortController();
        useZarrStore.getState().setIsSilentFetching(true);
        (async () => {
            try {
                const res = await arrayGetter(undefined, { signal: controller.signal, silent: true });
                if (cancelled || reqId !== silentReqIdRef.current) return;
                // Clear stale analysis/temporal/diff overlay flags so the stepped raw slice renders cleanly
                const psCur = usePlotStore.getState();
                const asCur = useAnalysisStore.getState();
                if (asCur.analysisMode || psCur.temporalMode !== 'raw' || psCur.diffMeta) {
                    useAnalysisStore.setState({
                        analysisMode: false,
                        analysisArray: new Uint8Array(1),
                        analysisShape: [],
                        analysisDepthRange: null,
                        analysisDim: null,
                    });
                    usePlotStore.setState({
                        temporalMode: 'raw',
                        temporalSigMask: null,
                        origFieldMeta: null,
                        diffMeta: null,
                    });
                }
                const prevGlobal = useGlobalStore.getState();
                const oldSf = prevGlobal.scalingFactors[0] ?? 0;
                const newSf = res.scalingFactor ?? 0;
                const nextSf = [...prevGlobal.scalingFactors];
                nextSf[0] = newSf;
                if (newSf !== oldSf) {
                    setScalingFactors(nextSf);
                    const curScales = prevGlobal.valueScales;
                    if (curScales?.length && Number.isFinite(curScales[0]?.minVal) && Number.isFinite(curScales[0]?.maxVal)) {
                        // Rescale locked valueScales[0] by 10^(oldSf - newSf) so physical colorbar bounds remain identical
                        const factor = Math.pow(10, oldSf - newSf);
                        setValueScales(
                            curScales.map((sc, idx) =>
                                idx === 0 ? { minVal: sc.minVal * factor, maxVal: sc.maxVal * factor } : sc
                            )
                        );
                    } else {
                        setValueScales([res.valueScale]);
                    }
                } else {
                    if (prevGlobal.scalingFactors[0] === undefined && res.scalingFactor !== undefined) {
                        setScalingFactors(nextSf);
                    }
                    // Keep existing valueScales locked across timesteps so colormap & OMZ threshold stay comparable!
                    const curScales = prevGlobal.valueScales;
                    if (!curScales?.length || !Number.isFinite(curScales[0]?.minVal)) {
                        setValueScales([res.valueScale]);
                    }
                }
                setDataShape(res.shape);
                updateMainTexturesInPlace();
            } catch (err) {
                if (!cancelled && !isAbortError(err) && reqId === silentReqIdRef.current) {
                    console.error("Silent multi-file step fetch failed:", err);
                }
            } finally {
                if (reqId === silentReqIdRef.current) {
                    useZarrStore.getState().setIsSilentFetching(false);
                }
            }
        })();
        return () => {
            cancelled = true;
            try { controller.abort(); } catch {}
        };
    }, [silentReFetchNonce]);

    return { show, stableMetadata };
};

