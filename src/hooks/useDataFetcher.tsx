import { useState, useEffect, useRef } from 'react';
import * as THREE from 'three';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useZarrStore } from '@/stores/ZarrStore';
import { useCacheStore } from '@/stores/CacheStore';
import { useShallow } from 'zustand/shallow';
import { GetDimInfo, GetCurrentArray } from '@/lib/helpers';
import { GetAttributes } from '@/data/zarr/ZarrLoaderLRU';
import {
    GetArray,
    buildCurrentSliceSignature,
    buildPlane2DCacheKey,
    buildVolumeFrameCacheKey,
    clearPlane2DCache,
    clearVolumeFrameCache,
    collectActiveFrameCacheKeys,
    fetchVolumeFrameCached,
    getCached2DPlane,
    getCachedVolumeFrame,
    plane2dCache,
    seedCurrentVolumeFrameCache,
    setCached2DPlane,
    volumeFrameCache,
} from '@/data/zarr/GetArray';
import { handleIrregularGrid, reproject } from '@/gpu/textures/ProjectionTexture';
import { parseExtent } from '@/data/geo/parseExtent';
import { ArrayToTexture, createDataTexture, updateMainTexturesInPlace } from '@/gpu/textures/TextureMakers';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useColormapStore } from '@/stores/ColormapStore';
import { getRasterData } from '@/data/zarr/GTGetters';
import { detectGeographicAxisMapping, detectVolumeAxisLayout } from '@/lib/axisOrientation';
import { analyzeSparseCoverage, consumeSavedSparseSlice, setSparseViewModeAsync } from '@/lib/sparseComposite';
import { IDENTITY_CONVERSION, UNIT_PRESETS, createCustomConversion, withSeawaterDensity } from '@/lib/unitConversion';
import {
    decodeFloat32Base64,
    decodeUint8Base64,
    workspaceSnapshotRegistry,
} from '@/lib/workspaceSnapshotRegistry';
import { clearActiveLoad, isAbortError, registerActiveController } from '@/lib/loadAbort';
import { DEFAULT_NATIVE_CRS } from '@/data/geo/projectionPresets';
import { useLanguageStore } from '@/lib/i18n';
import { withSuppressedPrefsSave } from '@/lib/persistPrefs';
import {
    computeTemporalField,
    decodeCFTime,
    getTimeCalendarFromMeta,
    type TemporalComputeOptions,
    type TemporalMode,
} from '@/lib/oceanAnalytics';
import { safeInvalidate as invalidate } from '@/lib/safeInvalidate';

const VALID_TEMPORAL_MODES = new Set<TemporalMode>([
    'climatology', 'anomaly', 'detrended', 'annual', 'djf', 'mam', 'jja', 'son', 'trend', 'epoch_diff',
]);

function writeSingleDepthPlaneIntoTexture(
    plane: Float32Array | Float64Array,
    backing: Uint8Array | Uint16Array,
    zPlaneIdx: number,
    planeSize: number,
    valueScale: { minVal: number; maxVal: number },
    scalingFactor: number,
    useF16: boolean
): void {
    const offset = zPlaneIdx * planeSize;
    if (offset < 0 || offset + planeSize > backing.length) return;
    const { minVal, maxVal } = valueScale;
    const span = maxVal - minVal;
    const invRange = span === 0 || !Number.isFinite(span) ? 0 : 1 / span;
    const rawToScaled = scalingFactor ? Math.pow(10, -scalingFactor) : 1;
    const len = Math.min(plane.length, planeSize);

    if (useF16) {
        const nanHalf = THREE.DataUtils.toHalfFloat(NaN);
        for (let i = 0; i < len; i++) {
            const v = plane[i] * rawToScaled;
            const normed = (v - minVal) * invRange;
            backing[offset + i] = normed !== normed ? nanHalf : THREE.DataUtils.toHalfFloat(normed);
        }
    } else {
        const scale = 254 * invRange;
        for (let i = 0; i < len; i++) {
            const v = plane[i] * rawToScaled;
            const scaled = (v - minVal) * scale;
            backing[offset + i] = scaled !== scaled ? 255 : scaled < 0 ? 0 : scaled > 254 ? 254 : scaled;
        }
    }
}

function formatCollapsedStepForStatus(): { label: string; total: number } | null {
    const gs = useGlobalStore.getState();
    const zs = useZarrStore.getState();
    const ps = usePlotStore.getState();
    const meta = (gs.zMeta as any[])?.find((m) => m?.name === gs.variable);
    const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
    const rank = fullShape.length || gs.dimNames.length;
    if (rank < 3) return null;

    const dimIdx = ps.playingCollapsedDim;
    const mapped = [zs.axisMapping.x, zs.axisMapping.y, zs.axisMapping.z].map((v) =>
        Number.isInteger(v) && v >= 0 && v < rank ? v : -1
    );
    const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter((i) => !mapped.includes(i));
    const active = mapped.map((m) => (m >= 0 ? m : free.shift() ?? -1));
    const targetDim =
        dimIdx !== null && dimIdx >= 0 && dimIdx < rank && !active.includes(dimIdx)
            ? dimIdx
            : Array.from({ length: rank }, (_, i) => i).find(
                  (d) => !active.includes(d) && (fullShape[d] ?? gs.dimArrays[d]?.length ?? 0) > 1
              );
    if (targetDim === undefined) return null;

    const total = fullShape[targetDim] ?? gs.dimArrays[targetDim]?.length ?? 1;
    const sl = zs.ndSlices?.[targetDim];
    const idx = Array.isArray(sl) ? (sl[0] ?? 0) : typeof sl === 'number' ? sl : 0;
    const arr = gs.dimArrays[targetDim];
    const unit = gs.dimUnits[targetDim] ?? '';
    const val = arr?.[idx];
    if (val !== undefined && Number.isFinite(val) && unit.toLowerCase().includes('since')) {
        const timeCal = getTimeCalendarFromMeta(meta, gs.dimNames[targetDim]) ?? ps.multiFileInfo?.timeCalendar ?? undefined;
        const dec = decodeCFTime([val], unit, timeCal)?.[0];
        if (dec?.label) return { label: dec.label, total };
    }
    return { label: `#${idx + 1}/${total}`, total };
}

export const useDataFetcher = () => {
    const { variable, bivariate, variable2, dataVersion, setUnits, setIsFlat, setUseF16Textures, setValueScales,
    setShape, setDataShape, setFlipY, setMainTextures, setMetadata, setPlotOn, setStatus, setScalingFactors} = useGlobalStore(
    useShallow(s => ({
        variable: s.variable, bivariate: s.bivariate, variable2: s.variable2, dataVersion: s.dataVersion,
        setUnits: s.setUnits, setIsFlat: s.setIsFlat, setUseF16Textures: s.setUseF16Textures, setValueScales: s.setValueScales,
        setShape: s.setShape, setDataShape: s.setDataShape, setFlipY: s.setFlipY, setMainTextures: s.setMainTextures,
        setMetadata: s.setMetadata, setPlotOn: s.setPlotOn, setStatus: s.setStatus, setScalingFactors: s.setScalingFactors
    })))
    const {preProject, plotType, animProg, showCrossSection, showOceanPanel, showIsoSurface, setPlotType} = usePlotStore(useShallow(s => ({
        preProject: s.preProject, plotType: s.plotType,
        animProg: s.animProg, showCrossSection: s.showCrossSection, showOceanPanel: s.showOceanPanel,
        showIsoSurface: s.showIsoSurface, setPlotType: s.setPlotType
    })))
    const showAnalysisPanel = useAnalysisStore((s) => s.showAnalysisPanel);
    const {reFetch, silentReFetchNonce, useGT} = useZarrStore(useShallow(s => ({
        reFetch: s.reFetch, silentReFetchNonce: s.silentReFetchNonce, useGT: s.useGT
    })))

    //---- Local State ----//
    const [show, setShow] = useState<boolean>(false);
    const [stableMetadata, setStableMetadata] = useState<Record<string, any>>({});
    const prevVarRef = useRef<string | undefined>(undefined);
    const prevDatasetKeyRef = useRef<string | undefined>(undefined);
    const silentReqIdRef = useRef(0);
    const partialFrameRef = useRef<{ depthIdx: number; ndKey: string } | null>(null);
    const volumeFastFrameRef = useRef<{ ndKey: string } | null>(null);
    const forceFullCubeRef = useRef(false);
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
                origFieldMeta: prevOrigFieldMeta,
                diffMeta: prevDiffMeta,
            } = usePlotStore.getState();
            const isProjectRestore = Boolean(pendingProjectRestore);
            const curDatasetKey = `${useGlobalStore.getState().initStore ?? ''}::${variable}`;
            const isVarSwitch = prevVarRef.current !== undefined && prevVarRef.current !== variable;
            const isDatasetSwitch = prevDatasetKeyRef.current !== undefined && prevDatasetKeyRef.current !== curDatasetKey;
            prevVarRef.current = variable;
            prevDatasetKeyRef.current = curDatasetKey;
            const shouldResetTransientPanels = (isVarSwitch || isDatasetSwitch) && !isProjectRestore;
            const wasAnalysisActive = useAnalysisStore.getState().analysisMode;
            if (prevSparseMode === 'composite' || isVarSwitch || wasAnalysisActive) {
                if (prevSparseMode === 'composite') consumeSavedSparseSlice();
                // P0-6: Restore original scales/colormap before clearing analysisMode & origFieldMeta
                if (!isProjectRestore) {
                    if (prevOrigFieldMeta) {
                        useGlobalStore.setState({
                            valueScales: [{ minVal: prevOrigFieldMeta.minVal, maxVal: prevOrigFieldMeta.maxVal }],
                            scalingFactors: [prevOrigFieldMeta.scaling],
                        });
                        withSuppressedPrefsSave(() => {
                            const cm = useColormapStore.getState();
                            cm.setFlipColormap(prevOrigFieldMeta.flipColormap);
                            cm.setColormapName(prevOrigFieldMeta.colormapName);
                        });
                    } else if (prevDiffMeta) {
                        useGlobalStore.setState({
                            valueScales: [{ minVal: prevDiffMeta.origMin, maxVal: prevDiffMeta.origMax }],
                            scalingFactors: [prevDiffMeta.origScaling],
                        });
                        if (prevDiffMeta.origColormapName) {
                            withSuppressedPrefsSave(() => {
                                const cm = useColormapStore.getState();
                                cm.setFlipColormap(Boolean(prevDiffMeta.origFlipColormap));
                                cm.setColormapName(prevDiffMeta.origColormapName!);
                            });
                        }
                    }
                }
                useAnalysisStore.setState({
                    analysisMode: false,
                    analysisArray: new Uint8Array(1),
                    analysisShape: [],
                    analysisDepthRange: null,
                    analysisDim: null,
                    valueScalesOrig: null,
                    analysisInfo: undefined,
                });
            }
            if (isVarSwitch || isDatasetSwitch) {
                clearVolumeFrameCache();
                clearPlane2DCache();
            }
            if (isVarSwitch) {
                usePlotStore.getState().triggerAbortTemporal();
            }
            usePlotStore.setState({
                nativeCRS: undefined,
                destCRS: undefined,
                sparseViewMode: 'slice',
                ...(wasAnalysisActive && !isProjectRestore ? {
                    temporalMode: 'raw' as const,
                    temporalSigMask: null,
                    origFieldMeta: null,
                    diffMeta: null,
                    ...((prevOrigFieldMeta || prevDiffMeta) ? { cScale: 1, cOffset: 0 } : {}),
                } : {}),
                ...(isVarSwitch ? {
                    playingCollapsedDim: null,
                    animate: false,
                    temporalMode: 'raw' as const,
                    temporalSigMask: null,
                    origFieldMeta: null,
                    diffMeta: null,
                    selectedBasinId: 0,
                    boxDrawMode: false,
                    qcOutlierMarkers: [],
                    focusLonLat: null,
                    ...(!isProjectRestore && (prevOrigFieldMeta || prevDiffMeta) ? { cScale: 1, cOffset: 0 } : {}),
                    unitConversion: IDENTITY_CONVERSION,
                } : {}),
                ...(shouldResetTransientPanels ? {
                    showCrossSection: false,
                    showSliceX: false,
                    showSliceY: false,
                    showSliceZ: false,
                    transectMode: false,
                    transectPoints: [],
                    hoverCoord: null,
                    sliceDragLabel: null,
                    probePinned: false,
                    probeInfo: null,
                    restoredWorkspaceUI: null,
                } : {}),
            });
            useGlobalStore.getState().setGear1ActivePlane(null);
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

                        // Clamp restored .bzproj ndSlices against actual dimension lengths before fetching
                        if (isProjectRestore && Array.isArray(pendingProjectRestore?.ndSlices) && pendingProjectRestore.ndSlices.length > 0) {
                            const clampedSlices: [number, number][] = dimArrays.map((arr: ArrayLike<number>, di: number) => {
                                const dimLen = Math.max(1, arr?.length ?? 1);
                                const saved = pendingProjectRestore.ndSlices[di];
                                if (Array.isArray(saved) && saved.length >= 2) {
                                    const lo = Math.max(0, Math.min(dimLen - 1, Math.trunc(Number(saved[0]) || 0)));
                                    const hi = Math.max(lo + 1, Math.min(dimLen, Math.trunc(Number(saved[1]) || dimLen)));
                                    return [lo, hi];
                                }
                                return [0, dimLen];
                            });
                            useZarrStore.getState().setNdSlices(clampedSlices);
                        }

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
                        useZarrStore.getState().setCachedSliceSignature(buildCurrentSliceSignature(variable));
                        // Pin active frame chunks & metadata so background preloading never evicts the visible frame
                        useCacheStore.getState().cache.setPinnedKeys(collectActiveFrameCacheKeys());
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
                        // Apply saved useF16Textures BEFORE createDataTexture() so .bzproj HalfFloat textures build directly
                        if (isProjectRestore && pendingProjectRestore && typeof pendingProjectRestore.useF16Textures === 'boolean') {
                            setUseF16Textures(pendingProjectRestore.useF16Textures);
                        }
                        setValueScales(valueScales);
                        createDataTexture();
                        useGlobalStore.getState().setGear1ActivePlane(null);
                        useGlobalStore.getState().setVolumeFastFrameActive(false);
                        useGlobalStore.getState().bumpDataVersion();
                        let restoreCamSpec: { pos: [number, number, number]; target?: [number, number, number]; zoom?: number; viewPan?: [number, number] } | null = null;
                        let restoreSparseComposite = false;
                        if (isProjectRestore && pendingProjectRestore) {
                            const proj = pendingProjectRestore;
                            withSuppressedPrefsSave(() => {
                                const cm = useColormapStore.getState();
                                const prevCmName = cm.colormapName;
                                const prevCmFlip = cm.flipColormap;
                                const gsNow = useGlobalStore.getState();
                                const psPre = usePlotStore.getState();
                                const savedTMode = typeof proj.temporalMode === 'string' ? proj.temporalMode : 'raw';
                                const hasSavedDerivedBlob = Boolean(proj.derivedField && typeof proj.derivedField.dataBase64 === 'string' && Array.isArray(proj.derivedField.shape));
                                const isDerivedSavedMode = savedTMode !== 'raw' || Boolean(proj.wasAnalysisMode) || hasSavedDerivedBlob;
                                const isMultiFile =
                                    Boolean(psPre.multiFileInfo) ||
                                    (Array.isArray(proj.filePaths) && proj.filePaths.length > 1);
                                const zDimPos = gsNow.activeIndices.length >= 3
                                    ? gsNow.activeIndices[0]
                                    : (mapping.z >= 0 ? mapping.z : 0);
                                const isTimeZ = detectVolumeAxisLayout(dimNames[zDimPos], dimUnits[zDimPos]) === 'time';
                                const canRestoreInMemoryTemporal =
                                    !hasSavedDerivedBlob &&
                                    !isMultiFile &&
                                    savedTMode !== 'raw' &&
                                    VALID_TEMPORAL_MODES.has(savedTMode as TemporalMode) &&
                                    gsNow.dataShape.length === 3 &&
                                    isTimeZ;

                                // P1-12: For multi-file (or non-restorable) projects saved during an analysis field
                                // without an embedded derivedField blob, do NOT blindly smear derived 'balance' colormap
                                // or derived cScale/cOffset onto raw data!
                                const skipDerivedColormap = isDerivedSavedMode && !hasSavedDerivedBlob && !canRestoreInMemoryTemporal;
                                if (typeof proj.discreteLevels === 'number') cm.setDiscreteLevels(proj.discreteLevels);
                                if (typeof proj.extendArrows === 'boolean') cm.setExtendArrows(proj.extendArrows);
                                if (typeof proj.bottomLeft === 'string') cm.setBottomLeft(proj.bottomLeft);
                                if (typeof proj.topLeft === 'string') cm.setTopLeft(proj.topLeft);
                                if (typeof proj.bottomRight === 'string') cm.setBottomRight(proj.bottomRight);
                                if (typeof proj.resolution === 'number') cm.setResolution(proj.resolution);
                                if (typeof proj.mixMode === 'number') cm.setMixMode(proj.mixMode);
                                if (typeof proj.bivariateSelection === 'number') cm.setBivariateSelection(proj.bivariateSelection);
                                if (skipDerivedColormap) {
                                    if (typeof proj.origFlipColormap === 'boolean') cm.setFlipColormap(proj.origFlipColormap);
                                    if (typeof proj.origColormapName === 'string' && proj.origColormapName) {
                                        cm.setColormapName(proj.origColormapName);
                                    } else if (
                                        typeof proj.colormapName === 'string' &&
                                        proj.colormapName &&
                                        proj.colormapName.toLowerCase() !== 'balance'
                                    ) {
                                        if (typeof proj.flipColormap === 'boolean') cm.setFlipColormap(proj.flipColormap);
                                        cm.setColormapName(proj.colormapName);
                                    }
                                } else {
                                    if (typeof proj.flipColormap === 'boolean') cm.setFlipColormap(proj.flipColormap);
                                    if (typeof proj.colormapName === 'string' && proj.colormapName) cm.setColormapName(proj.colormapName);
                                }

                                let restoredConv = IDENTITY_CONVERSION;
                                if (proj.unitConversionId === 'custom' && typeof proj.customUnitScale === 'number') {
                                    restoredConv = createCustomConversion(
                                        proj.customUnitScale,
                                        typeof proj.customUnitOffset === 'number' ? proj.customUnitOffset : 0,
                                        typeof proj.customUnitTarget === 'string' ? proj.customUnitTarget : ''
                                    );
                                } else if (typeof proj.unitConversionId === 'string' && proj.unitConversionId !== 'none') {
                                    const preset = UNIT_PRESETS.find((u) => u.id === proj.unitConversionId) ?? IDENTITY_CONVERSION;
                                    restoredConv =
                                        typeof proj.unitDensityRef === 'number' && Number.isFinite(proj.unitDensityRef) && preset.densityRef
                                            ? withSeawaterDensity(preset, proj.unitDensityRef)
                                            : preset;
                                }
                                let restoredPlotType = typeof proj.plotType === 'string' && proj.plotType
                                    ? proj.plotType
                                    : usePlotStore.getState().plotType;
                                if (gsNow.isFlat && restoredPlotType === 'volume') restoredPlotType = 'flat';
                                if (!gsNow.borderCompatible && restoredPlotType === 'sphere') restoredPlotType = 'flat';
                                const restoredUseOrtho =
                                    typeof proj.useOrtho === 'boolean' ? proj.useOrtho : restoredPlotType !== 'volume';

                                if (Array.isArray(proj.cameraPos) && proj.cameraPos.length === 3) {
                                    restoreCamSpec = {
                                        pos: [Number(proj.cameraPos[0]), Number(proj.cameraPos[1]), Number(proj.cameraPos[2])],
                                        target: Array.isArray(proj.cameraTarget) && proj.cameraTarget.length === 3
                                            ? [Number(proj.cameraTarget[0]), Number(proj.cameraTarget[1]), Number(proj.cameraTarget[2])]
                                            : undefined,
                                        zoom: typeof proj.cameraZoom === 'number' && Number.isFinite(proj.cameraZoom) && proj.cameraZoom > 0
                                            ? proj.cameraZoom
                                            : undefined,
                                        viewPan: Array.isArray(proj.cameraViewPan) && proj.cameraViewPan.length === 2
                                            ? [Number(proj.cameraViewPan[0]), Number(proj.cameraViewPan[1])]
                                            : undefined,
                                    };
                                }

                                const savedCScale = typeof proj.cScale === 'number' && Number.isFinite(proj.cScale) ? proj.cScale : 1;
                                const savedCOffset = typeof proj.cOffset === 'number' && Number.isFinite(proj.cOffset) ? proj.cOffset : 0;

                                // Restore custom colorbar range on raw fields when persisted
                                // Skip redundant 69M-voxel createDataTexture() when saved scale already matches computed scale!
                                if (
                                    !hasSavedDerivedBlob &&
                                    !canRestoreInMemoryTemporal &&
                                    !skipDerivedColormap &&
                                    proj.customValueScale &&
                                    Number.isFinite(proj.customValueScale.minVal) &&
                                    Number.isFinite(proj.customValueScale.maxVal) &&
                                    proj.customValueScale.maxVal > proj.customValueScale.minVal
                                ) {
                                    const curSc0 = valueScales[0];
                                    const scaleChanged =
                                        !curSc0 ||
                                        Math.abs(proj.customValueScale.minVal - curSc0.minVal) > 1e-6 ||
                                        Math.abs(proj.customValueScale.maxVal - curSc0.maxVal) > 1e-6;
                                    valueScales[0] = {
                                        minVal: proj.customValueScale.minVal,
                                        maxVal: proj.customValueScale.maxVal,
                                    };
                                    setValueScales([...valueScales]);
                                    if (scaleChanged) {
                                        createDataTexture();
                                        useGlobalStore.getState().bumpDataVersion();
                                    }
                                }

                                const restoredSelectTS = typeof proj.selectTS === 'boolean' ? proj.selectTS : false;
                                const restoredSelectProfile = typeof proj.selectProfile === 'boolean' ? proj.selectProfile : false;
                                const restoredPickTarget =
                                    proj.activePickTarget === 'timeseries' && restoredSelectTS
                                        ? 'timeseries'
                                        : proj.activePickTarget === 'profile' && restoredSelectProfile
                                            ? 'profile'
                                            : proj.activePickTarget === null
                                                ? null
                                                : restoredSelectTS
                                                    ? 'timeseries'
                                                    : restoredSelectProfile
                                                        ? 'profile'
                                                        : null;

                                usePlotStore.setState({
                                    plotType: restoredPlotType,
                                    useOrtho: restoredUseOrtho,
                                    ...(typeof proj.preferredFlatPreset === 'string' && proj.preferredFlatPreset ? { preferredFlatPreset: proj.preferredFlatPreset } : {}),
                                    centralLon: typeof proj.centralLon === 'number' ? proj.centralLon : usePlotStore.getState().centralLon,
                                    valueRange: Array.isArray(proj.valueRange) ? proj.valueRange : [0, 1],
                                    ...(Array.isArray(proj.xRange) ? { xRange: proj.xRange } : {}),
                                    ...(Array.isArray(proj.yRange) ? { yRange: proj.yRange } : {}),
                                    ...(Array.isArray(proj.zRange) ? { zRange: proj.zRange } : {}),
                                    cScale: skipDerivedColormap ? 1 : savedCScale,
                                    cOffset: skipDerivedColormap ? 0 : savedCOffset,
                                    ...(proj.colorScale !== undefined ? { colorScale: proj.colorScale ?? undefined } : {}),
                                    ...(typeof proj.quality === 'number' ? { quality: proj.quality } : {}),
                                    ...(typeof proj.useRayMarch === 'boolean' ? { useRayMarch: proj.useRayMarch } : {}),
                                    ...(proj.volumeMode === 'additive' || proj.volumeMode === 'max' || proj.volumeMode === 'min' ? { volumeMode: proj.volumeMode } : {}),
                                    ...(typeof proj.timeScale === 'number' ? { timeScale: proj.timeScale } : {}),
                                    ...(typeof proj.rotateFlat === 'boolean' ? { rotateFlat: proj.rotateFlat } : {}),
                                    ...(typeof proj.sphereResolution === 'number' ? { sphereResolution: proj.sphereResolution } : {}),
                                    ...(typeof proj.displacement === 'number' ? { displacement: proj.displacement } : {}),
                                    ...(typeof proj.displaceFaces === 'boolean' ? { displaceFaces: proj.displaceFaces } : {}),
                                    ...(typeof proj.offsetNegatives === 'boolean' ? { offsetNegatives: proj.offsetNegatives } : {}),
                                    ...(typeof proj.pointSize === 'number' ? { pointSize: proj.pointSize } : {}),
                                    ...(typeof proj.scalePoints === 'boolean' ? { scalePoints: proj.scalePoints } : {}),
                                    ...(typeof proj.scaleIntensity === 'number' ? { scaleIntensity: proj.scaleIntensity } : {}),
                                    ...(typeof proj.maskValue === 'number' ? { maskValue: proj.maskValue } : {}),
                                    ...(proj.fillValue !== undefined ? { fillValue: proj.fillValue ?? undefined } : {}),
                                    ...(typeof proj.sparseBoost === 'boolean' ? { sparseBoost: proj.sparseBoost } : {}),
                                    ...(Array.isArray(proj.lonExtent) && proj.lonExtent.length === 2 ? { lonExtent: [proj.lonExtent[0], proj.lonExtent[1]] as [number, number] } : {}),
                                    ...(Array.isArray(proj.latExtent) && proj.latExtent.length === 2 ? { latExtent: [proj.latExtent[0], proj.latExtent[1]] as [number, number] } : {}),
                                    nanColor: typeof proj.nanColor === 'string' ? proj.nanColor : usePlotStore.getState().nanColor,
                                    nanTransparency: typeof proj.nanTransparency === 'number' ? proj.nanTransparency : 0,
                                    ...(typeof proj.volumeNanVisible === 'boolean' ? { volumeNanVisible: proj.volumeNanVisible } : {}),
                                    ...(proj.volumeBorderPlacement === 'auto' || proj.volumeBorderPlacement === 'top' || proj.volumeBorderPlacement === 'bottom'
                                        ? { volumeBorderPlacement: proj.volumeBorderPlacement }
                                        : {}),
                                    ...(typeof proj.transparency === 'number' ? { transparency: proj.transparency } : {}),
                                    ...(typeof proj.revTransparency === 'boolean' ? { revTransparency: proj.revTransparency } : {}),
                                    ...(proj.vOpacityMode === 'linear' || proj.vOpacityMode === 'diverging' ? { vOpacityMode: proj.vOpacityMode } : {}),
                                    ...(typeof proj.vShowVolume === 'boolean' ? { vShowVolume: proj.vShowVolume } : {}),
                                    ...(typeof proj.vTransferRange === 'boolean' ? { vTransferRange: proj.vTransferRange } : {}),
                                    ...(typeof proj.vTransferScale === 'number' ? { vTransferScale: proj.vTransferScale } : {}),
                                    ...(typeof proj.interpPixels === 'boolean' ? { interpPixels: proj.interpPixels } : {}),
                                    selectedBasinId: typeof proj.selectedBasinId === 'number' ? proj.selectedBasinId : 0,
                                    customRegionBox: proj.customRegionBox ?? null,
                                    boxDrawMode: false,
                                    qcOutlierMarkers: [],
                                    focusLonLat: null,
                                    ...(typeof proj.showSignificanceStippling === 'boolean'
                                        ? { showSignificanceStippling: proj.showSignificanceStippling }
                                        : {}),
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
                                    ...(Array.isArray(proj.zSlice) && proj.zSlice.length >= 2 ? { zSlice: [proj.zSlice[0], proj.zSlice[1]] as [number, number | null] } : {}),
                                    ...(Array.isArray(proj.ySlice) && proj.ySlice.length >= 2 ? { ySlice: [proj.ySlice[0], proj.ySlice[1]] as [number, number | null] } : {}),
                                    ...(Array.isArray(proj.xSlice) && proj.xSlice.length >= 2 ? { xSlice: [proj.xSlice[0], proj.xSlice[1]] as [number, number | null] } : {}),
                                    ...(typeof proj.coarsen === 'boolean' ? { coarsen: proj.coarsen } : {}),
                                    ...(typeof proj.kernelSize === 'number' || typeof proj.kernelDepth === 'number'
                                        ? {
                                            kernel: {
                                                kernelSize: typeof proj.kernelSize === 'number' ? proj.kernelSize : usePlotStore.getState().kernel.kernelSize,
                                                kernelDepth: typeof proj.kernelDepth === 'number' ? proj.kernelDepth : usePlotStore.getState().kernel.kernelDepth,
                                            },
                                        }
                                        : {}),
                                    transectPoints: Array.isArray(proj.transectPoints) ? proj.transectPoints : [],
                                    showIsoSurface: Boolean(proj.showIsoSurface),
                                    isoThreshold: typeof proj.isoThreshold === 'number' ? proj.isoThreshold : 60,
                                    ...(typeof proj.isoOpacity === 'number' ? { isoOpacity: proj.isoOpacity } : {}),
                                    ...(typeof proj.isoColor === 'string' ? { isoColor: proj.isoColor } : {}),
                                    ...(typeof proj.isoUseColormap === 'boolean' ? { isoUseColormap: proj.isoUseColormap } : {}),
                                    unitConversion: restoredConv,
                                    ...(typeof proj.showBorders === 'boolean' ? { showBorders: proj.showBorders } : {}),
                                    ...(typeof proj.showCoastlines === 'boolean' ? { showCoastlines: proj.showCoastlines } : {}),
                                    ...(typeof proj.showLakes === 'boolean' ? { showLakes: proj.showLakes } : {}),
                                    ...(typeof proj.showRivers === 'boolean' ? { showRivers: proj.showRivers } : {}),
                                    ...(typeof proj.showOceanBasemap === 'boolean' ? { showOceanBasemap: proj.showOceanBasemap } : {}),
                                    ...(typeof proj.showLandBasemap === 'boolean' ? { showLandBasemap: proj.showLandBasemap } : {}),
                                    ...(typeof proj.borderColor === 'string' ? { borderColor: proj.borderColor } : {}),
                                    ...(typeof proj.borderWidth === 'number' ? { borderWidth: proj.borderWidth } : {}),
                                    exportBbox: proj.bbox ?? null,
                                    exportGridStep: typeof proj.gridStepDeg === 'number' ? proj.gridStepDeg : 30,
                                    smoothSeam180: typeof proj.smoothSeam180 === 'boolean' ? proj.smoothSeam180 : true,
                                    smoothSeamWidthDeg: typeof proj.smoothSeamWidthDeg === 'number' ? proj.smoothSeamWidthDeg : 2.0,
                                    ...(Array.isArray(proj.surfaceMarkers) ? { surfaceMarkers: proj.surfaceMarkers } : {}),
                                    selectTS: restoredSelectTS,
                                    selectProfile: restoredSelectProfile,
                                    activePickTarget: restoredPickTarget,
                                    ...(typeof proj.showOceanPanel === 'boolean' ? { showOceanPanel: proj.showOceanPanel } : {}),
                                    ...(typeof proj.oceanPanelTab === 'string'
                                        ? { oceanPanelTab: (proj.oceanPanelTab === 'ts' || proj.oceanPanelTab === 'box' ? 'basins' : proj.oceanPanelTab) as any }
                                        : {}),
                                    ...(typeof proj.showVectorOverlay === 'boolean' ? { showVectorOverlay: proj.showVectorOverlay } : {}),
                                    ...(proj.vectorMode === 'arrows' || proj.vectorMode === 'streamlines' ? { vectorMode: proj.vectorMode } : {}),
                                    ...(proj.vectorUName !== undefined ? { vectorUName: proj.vectorUName } : {}),
                                    ...(proj.vectorVName !== undefined ? { vectorVName: proj.vectorVName } : {}),
                                    ...(typeof proj.vectorStride === 'number' ? { vectorStride: proj.vectorStride } : {}),
                                    ...(typeof proj.vectorScale === 'number' ? { vectorScale: proj.vectorScale } : {}),
                                    ...(typeof proj.vectorColor === 'string' ? { vectorColor: proj.vectorColor } : {}),
                                    ...(typeof proj.probePinned === 'boolean' ? { probePinned: proj.probePinned } : {}),
                                    ...(proj.probePinned && proj.probeInfo
                                        ? {
                                            probeInfo: {
                                                lon: proj.probeInfo.lon,
                                                lat: proj.probeInfo.lat,
                                                value: proj.probeInfo.value,
                                                unit: proj.probeInfo.unit,
                                                dimLabel: proj.probeInfo.dimLabel,
                                                basinId: proj.probeInfo.basinId,
                                                x: 0,
                                                y: 0,
                                            },
                                        }
                                        : {}),
                                    ...(restoreCamSpec ? { overRideCamera: true } : {}),
                                    pendingProjectRestore: null,
                                });

                                if (typeof proj.showAnalysisPanel === 'boolean') {
                                    useAnalysisStore.getState().setShowAnalysisPanel(proj.showAnalysisPanel);
                                }

                                // Instant zero-recompute restore of embedded 2D/compact-3D derived analysis field
                                // (covers multi-file trend/anomaly/epoch_diff + stippling + vertical mean/integral/isosurface!)
                                if (hasSavedDerivedBlob && proj.derivedField) {
                                    try {
                                        const df = proj.derivedField;
                                        const decodedArr = decodeFloat32Base64(df.dataBase64);
                                        const expectedCount = df.shape.reduce((acc: number, n: number) => acc * n, 1);
                                        if (decodedArr.length >= expectedCount && expectedCount > 0) {
                                            const origScale = valueScales[0] ?? { minVal: 0, maxVal: 1 };
                                            const sigMask =
                                                typeof df.sigMaskBase64 === 'string' && df.sigMaskBase64
                                                    ? decodeUint8Base64(df.sigMaskBase64)
                                                    : null;
                                            const tShape = df.shape.length === 2 ? [1, df.shape[0], df.shape[1]] : [...df.shape];
                                            usePlotStore.setState({
                                                origFieldMeta: {
                                                    minVal: origScale.minVal,
                                                    maxVal: origScale.maxVal,
                                                    scaling: scalingFactors[0] ?? 0,
                                                    colormapName: typeof proj.origColormapName === 'string' && proj.origColormapName
                                                        ? proj.origColormapName
                                                        : prevCmName,
                                                    flipColormap: typeof proj.origFlipColormap === 'boolean'
                                                        ? proj.origFlipColormap
                                                        : prevCmFlip,
                                                },
                                                temporalMode: savedTMode as TemporalMode,
                                                temporalSigMask: sigMask,
                                            });
                                            useAnalysisStore.setState({
                                                analysisMode: true,
                                                analysisArray: decodedArr.subarray(0, expectedCount),
                                                analysisShape: tShape,
                                                analysisDim: df.analysisDim ?? null,
                                                analysisDepthRange: df.analysisDepthRange ?? null,
                                                analysisInfo: {
                                                    operation: df.operation,
                                                    kernelOp: df.kernelOp,
                                                } as any,
                                            });
                                            const nextScale = { minVal: df.minVal, maxVal: df.maxVal };
                                            valueScales[0] = nextScale;
                                            setValueScales([...valueScales]);
                                            if (typeof df.scaling === 'number' && Number.isFinite(df.scaling)) {
                                                scalingFactors[0] = df.scaling;
                                            }
                                            // Do NOT set isFlat=true here: tShape=[1, ny, nx] builds a Data3DTexture
                                            const liveUseF16 = useGlobalStore.getState().useF16Textures;
                                            const tex = ArrayToTexture(
                                                { data: decodedArr.subarray(0, expectedCount), shape: tShape },
                                                nextScale,
                                                liveUseF16
                                            );
                                            if (tex) {
                                                useGlobalStore.getState().setMainTextures(tex);
                                                useGlobalStore.getState().setGear1ActivePlane(null);
                                                useGlobalStore.getState().bumpDataVersion();
                                            }
                                        }
                                    } catch (dfErr) {
                                        console.warn('Failed to restore embedded derivedField snapshot:', dfErr);
                                    }
                                } else if (canRestoreInMemoryTemporal) {
                                    const gCur = useGlobalStore.getState();
                                    let rawArr: ArrayLike<number> | null = null;
                                    try { rawArr = GetCurrentArray(); } catch { rawArr = null; }
                                    if (rawArr) {
                                        const varMeta = (gCur.zMeta as any[] | undefined)?.find((m) => m?.name === gCur.variable);
                                        const timeCal = getTimeCalendarFromMeta(varMeta, dimNames[zDimPos]);
                                        const tOpts: TemporalComputeOptions = {
                                            ...(typeof proj.baselineYearStart === 'number' ? { baselineYearStart: proj.baselineYearStart } : {}),
                                            ...(typeof proj.baselineYearEnd === 'number' ? { baselineYearEnd: proj.baselineYearEnd } : {}),
                                            ...(typeof proj.targetYearStart === 'number' ? { targetYearStart: proj.targetYearStart } : {}),
                                            ...(typeof proj.targetYearEnd === 'number' ? { targetYearEnd: proj.targetYearEnd } : {}),
                                            ...(typeof proj.epochAStart === 'number' ? { epochAStart: proj.epochAStart } : {}),
                                            ...(typeof proj.epochAEnd === 'number' ? { epochAEnd: proj.epochAEnd } : {}),
                                            ...(typeof proj.epochBStart === 'number' ? { epochBStart: proj.epochBStart } : {}),
                                            ...(typeof proj.epochBEnd === 'number' ? { epochBEnd: proj.epochBEnd } : {}),
                                            ...(proj.trendMethod === 'ols' || proj.trendMethod === 'ols_ar1' || proj.trendMethod === 'theil_sen'
                                                ? { trendMethod: proj.trendMethod }
                                                : {}),
                                            ...(typeof proj.deseasonalize === 'boolean' ? { deseasonalize: proj.deseasonalize } : {}),
                                            ...(timeCal ? { calendar: timeCal } : {}),
                                        };
                                        let tRes: ReturnType<typeof computeTemporalField> = null;
                                        try {
                                            tRes = computeTemporalField(
                                                rawArr,
                                                gCur.dataShape,
                                                dimArrays[zDimPos] ?? [],
                                                dimUnits[zDimPos],
                                                savedTMode as TemporalMode,
                                                tOpts
                                            );
                                        } catch (tErr) {
                                            console.warn("Failed to restore saved temporal mode:", tErr);
                                            tRes = null;
                                        }
                                        if (tRes) {
                                            const origScale = valueScales[0] ?? { minVal: 0, maxVal: 1 };
                                            usePlotStore.setState({
                                                origFieldMeta: {
                                                    minVal: origScale.minVal,
                                                    maxVal: origScale.maxVal,
                                                    scaling: scalingFactors[0] ?? 0,
                                                    colormapName: typeof proj.origColormapName === 'string' && proj.origColormapName
                                                        ? proj.origColormapName
                                                        : prevCmName,
                                                    flipColormap: typeof proj.origFlipColormap === 'boolean'
                                                        ? proj.origFlipColormap
                                                        : prevCmFlip,
                                                },
                                                temporalMode: savedTMode as TemporalMode,
                                                temporalSigMask: tRes.sigMask ?? null,
                                            });
                                            const tShape = tRes.shape.length === 2 ? [1, tRes.shape[0], tRes.shape[1]] : [...tRes.shape];
                                            const isDiv =
                                                savedTMode === 'anomaly' ||
                                                savedTMode === 'detrended' ||
                                                savedTMode === 'trend' ||
                                                savedTMode === 'epoch_diff';
                                            const hasSavedShift =
                                                Math.abs(savedCScale - 1) > 1e-6 || Math.abs(savedCOffset) > 1e-6;
                                            // P1-12: If .bzproj already persisted OceanAnalysisPanel's cScale/cOffset shift,
                                            // keep the raw [minVal, maxVal] texture range so the shader does not double-shift!
                                            // Only symmetrize texture bounds when saved cScale=1 & cOffset=0.
                                            const sym = Math.max(Math.abs(tRes.minVal), Math.abs(tRes.maxVal)) || 1;
                                            const nextScale =
                                                isDiv && !hasSavedShift
                                                    ? { minVal: -sym, maxVal: sym }
                                                    : { minVal: tRes.minVal, maxVal: tRes.maxVal };
                                            useAnalysisStore.setState({
                                                analysisMode: true,
                                                analysisArray: tRes.data,
                                                analysisShape: tShape,
                                                analysisDepthRange: null,
                                                analysisInfo: { operation: tRes.labelEn, kernelOp: undefined } as any,
                                            });
                                            valueScales[0] = nextScale;
                                            setValueScales([...valueScales]);
                                            const tex = ArrayToTexture(
                                                { data: tRes.data, shape: tShape },
                                                nextScale,
                                                useGlobalStore.getState().useF16Textures
                                            );
                                            if (tex) {
                                                useGlobalStore.getState().setMainTextures(tex);
                                                useGlobalStore.getState().setGear1ActivePlane(null);
                                                useGlobalStore.getState().bumpDataVersion();
                                            }
                                        } else {
                                            // Fallback: temporal restore failed -> do not leave derived balance/cScale on raw field
                                            cm.setFlipColormap(typeof proj.origFlipColormap === 'boolean' ? proj.origFlipColormap : prevCmFlip);
                                            cm.setColormapName(typeof proj.origColormapName === 'string' && proj.origColormapName ? proj.origColormapName : prevCmName);
                                            usePlotStore.setState({ cScale: 1, cOffset: 0, temporalMode: 'raw', temporalSigMask: null });
                                        }
                                    }
                                }

                                if (proj.sparseViewMode === 'composite' && usePlotStore.getState().sparseInfo) {
                                    restoreSparseComposite = true;
                                }

                                if (proj.uiState && typeof proj.uiState === 'object') {
                                    usePlotStore.getState().setRestoredWorkspaceUI(proj.uiState);
                                }

                                if (typeof proj.destCRS === 'string' && proj.destCRS.trim()) {
                                    usePlotStore.setState({
                                        nativeCRS: usePlotStore.getState().nativeCRS ?? DEFAULT_NATIVE_CRS,
                                        destCRS: proj.destCRS,
                                    });
                                    reproject(540);
                                } else {
                                    handleIrregularGrid();
                                }
                            });
                        } else if (preProject) {
                            usePlotStore.setState({
                                nativeCRS: urlNativeCRS ?? usePlotStore.getState().nativeCRS,
                                destCRS: urlDestCRS,
                                preProject: false
                            });
                            reproject();
                        }
                        else handleIrregularGrid();
                        if (restoreSparseComposite) {
                            void setSparseViewModeAsync('composite');
                        }
                        partialFrameRef.current = null;
                        volumeFastFrameRef.current = null;
                        setShow(true);
                        setPlotOn(true);
                        setStatus(null);
                        setUnits(units);
                        setScalingFactors(scalingFactors);
                        if (!useAnalysisStore.getState().analysisMode) {
                            seedCurrentVolumeFrameCache({
                                scalingFactorOverride: scalingFactors[0] ?? 0,
                                valueScaleOverride: valueScales[0],
                            });
                        }

                        // Apply restored .bzproj camera pose & frustum viewPan AFTER plotOn=true mounts
                        if (restoreCamSpec && typeof requestAnimationFrame === 'function') {
                            const camSpec = restoreCamSpec as { pos: [number, number, number]; target?: [number, number, number]; zoom?: number; viewPan?: [number, number] };
                            requestAnimationFrame(() => {
                                requestAnimationFrame(() => {
                                    if (cancelled) return;
                                    const pNow = usePlotStore.getState();
                                    const cam = pNow.camera;
                                    const controls = (cam?.userData as any)?.controls;
                                    const targetVec = new THREE.Vector3(
                                        camSpec.target ? camSpec.target[0] : 0,
                                        camSpec.target ? camSpec.target[1] : 0,
                                        camSpec.target ? camSpec.target[2] : 0
                                    );
                                    if (cam && controls) {
                                        // Cancel any in-progress reveal animation inside Plot.tsx
                                        try { controls.dispatchEvent?.({ type: 'start' }); } catch {}
                                        controls.enableDamping = false;
                                        cam.position.set(camSpec.pos[0], camSpec.pos[1], camSpec.pos[2]);
                                        controls.target.copy(targetVec);
                                        if (camSpec.zoom !== undefined && (cam as THREE.OrthographicCamera).isOrthographicCamera) {
                                            (cam as THREE.OrthographicCamera).zoom = camSpec.zoom;
                                            (cam as THREE.OrthographicCamera).updateProjectionMatrix();
                                        } else {
                                            cam.updateMatrixWorld();
                                        }
                                        cam.lookAt(targetVec);
                                        controls.update();
                                        controls.enableDamping = true;
                                        if (camSpec.viewPan) {
                                            workspaceSnapshotRegistry.applyCameraViewPan?.(camSpec.viewPan);
                                        }
                                        invalidate();
                                    }
                                    usePlotStore.setState({
                                        cameraPosition: new THREE.Vector3(camSpec.pos[0], camSpec.pos[1], camSpec.pos[2]),
                                        overRideCamera: false,
                                    });
                                });
                            });
                        }
                    } catch (error) {
                        if (isProjectRestore) {
                            usePlotStore.getState().setPendingProjectRestore(null);
                        }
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
                if (isProjectRestore) {
                    usePlotStore.getState().setPendingProjectRestore(null);
                }
                console.warn("useDataFetcher reset error:", error);
                setStatus(null);
                return;
            }
        } else {
            prevVarRef.current = undefined;
            partialFrameRef.current = null;
            volumeFastFrameRef.current = null;
            clearVolumeFrameCache();
            setShow(false);
            useGlobalStore.getState().setGear1ActivePlane(null);
            useGlobalStore.getState().setVolumeFastFrameActive(false);
            setMainTextures(undefined);
            useGlobalStore.getState().setRemapTexture(undefined);
            useGlobalStore.getState().setRemapBorders(undefined);
            setMetadata(null);
        }
    }, [reFetch]);

    // Seamless in-place update for multi-file merged time stepping / playback:
    // - Gear 1 (Flat/Sphere playback on 4D depth+time): checks bounded 2D plane LRU (<0.2 ms RAM hit!)
    //   and falls back to a foreground single-depth 2D slice (~16 ms via h5py), patching the exact
    //   plane in-place in GPU Data3DTexture + publishing gear1ActivePlane for live hover probes.
    // - Gear 2 (Volume playback, manual step, or post-pause hydration): fetches full 3D via parallel h5py + cache.
    useEffect(() => {
        if (silentReFetchNonce === 0) return;
        if (!variable) {
            useZarrStore.getState().setIsSilentFetching(false);
            return;
        }
        let cancelled = false;
        const reqId = ++silentReqIdRef.current;
        const controller = new AbortController();
        useZarrStore.getState().setIsSilentFetching(true);

        const zh = useLanguageStore.getState().language === 'zh';
        const stepInfo = formatCollapsedStepForStatus();
        let showedStatus = false;
        const statusTimer = setTimeout(() => {
            if (cancelled || reqId !== silentReqIdRef.current) return;
            showedStatus = true;
            usePlotStore.getState().setPlaybackStatus({
                loading: true,
                label: stepInfo
                    ? (zh ? `正在加载时间步 ${stepInfo.label}…` : `Loading ${stepInfo.label}…`)
                    : (zh ? '正在加载时间步…' : 'Loading frame…'),
            });
        }, 250);

        (async () => {
            const forceFullCube = forceFullCubeRef.current;
            forceFullCubeRef.current = false;
            try {
                const psCur = usePlotStore.getState();
                const gsCur = useGlobalStore.getState();
                const zsCur = useZarrStore.getState();
                const asCur = useAnalysisStore.getState();

                // Gear 1: Fast single-depth 2D plane patch for Flat/Sphere multi-file playback AND manual stepping.
                // Hits plane2dCache (<0.2 ms RAM!) warmed by preload2DPlaneSeries, avoiding spurious 138 MB 3D reloads.
                const canFastSingleDepthPatch =
                    !forceFullCube &&
                    !useGT &&
                    !bivariate &&
                    !zsCur.coarsen &&
                    !asCur.analysisMode &&
                    psCur.temporalMode === 'raw' &&
                    !psCur.diffMeta &&
                    !psCur.showCrossSection &&
                    !psCur.showOceanPanel &&
                    !asCur.showAnalysisPanel &&
                    (psCur.plotType === 'flat' || psCur.plotType === 'sphere') &&
                    Boolean(zsCur.ncModule?.isNative) &&
                    gsCur.dataShape.length === 3 &&
                    gsCur.dataShape[0] > 1 &&
                    gsCur.mainTextures?.length === 1 &&
                    (gsCur.textureArrayDepths[0] ?? 1) === 1 &&
                    (gsCur.textureArrayDepths[1] ?? 1) === 1 &&
                    (gsCur.textureArrayDepths[2] ?? 1) === 1 &&
                    Boolean(gsCur.valueScales?.[0]) &&
                    Number.isFinite(gsCur.valueScales[0].minVal) &&
                    Number.isFinite(gsCur.valueScales[0].maxVal);

                if (canFastSingleDepthPatch) {
                    const meta = (gsCur.zMeta as any[])?.find((m) => m?.name === variable);
                    const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
                    const rank = fullShape.length;
                    const mapped = [zsCur.axisMapping.x, zsCur.axisMapping.y, zsCur.axisMapping.z].map((v) =>
                        Number.isInteger(v) && v >= 0 && v < rank ? v : -1
                    );
                    const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter((i) => !mapped.includes(i));
                    const [xDimIndex, yDimIndex, zDimIndex] = mapped.map((m) => (m >= 0 ? m : free.shift() ?? -1));
                    const tex = gsCur.mainTextures![0] as THREE.Data3DTexture;
                    const img: any = tex?.image;
                    const backing = img?.data as Uint8Array | Uint16Array | undefined;
                    const nz = gsCur.dataShape[0];
                    const ny = gsCur.dataShape[1];
                    const nx = gsCur.dataShape[2];
                    const expectedLen = nz * ny * nx;

                    if (
                        rank >= 4 &&
                        zDimIndex >= 0 &&
                        yDimIndex >= 0 &&
                        xDimIndex >= 0 &&
                        yDimIndex < xDimIndex &&
                        backing &&
                        backing.length === expectedLen &&
                        img.width === nx &&
                        img.height === ny &&
                        img.depth === nz
                    ) {
                        const zSample = Math.min(nz - 1, Math.max(0, Math.floor(psCur.animProg * nz)));
                        const zBase = zsCur.ndSlices?.[zDimIndex]?.[0] ?? psCur.zSlice[0] ?? 0;
                        const yBase = zsCur.ndSlices?.[yDimIndex]?.[0] ?? psCur.ySlice[0] ?? 0;
                        const xBase = zsCur.ndSlices?.[xDimIndex]?.[0] ?? psCur.xSlice[0] ?? 0;
                        const starts = Array.from({ length: rank }, (_, i) => {
                            if (i === zDimIndex) return zBase + zSample;
                            if (i === yDimIndex) return yBase;
                            if (i === xDimIndex) return xBase;
                            const s = zsCur.ndSlices?.[i];
                            return Array.isArray(s) ? (s[0] ?? 0) : typeof s === 'number' ? s : 0;
                        });
                        const counts = Array.from({ length: rank }, (_, i) => {
                            if (i === yDimIndex) return ny;
                            if (i === xDimIndex) return nx;
                            return 1;
                        });
                        const activeDims = [zDimIndex, yDimIndex, xDimIndex];
                        const tDimIdx =
                            psCur.playingCollapsedDim !== null &&
                            psCur.playingCollapsedDim >= 0 &&
                            psCur.playingCollapsedDim < rank &&
                            !activeDims.includes(psCur.playingCollapsedDim)
                                ? psCur.playingCollapsedDim
                                : Array.from({ length: rank }, (_, i) => i).find(
                                      (d) => !activeDims.includes(d) && (fullShape[d] ?? 0) > 1
                                  ) ?? 0;
                        const tIdx = starts[tDimIdx] ?? 0;
                        const extraDimKey = Array.from({ length: rank }, (_, d) => {
                            if (d === zDimIndex || d === yDimIndex || d === xDimIndex) return '';
                            return `${d}=${starts[d] ?? 0}`;
                        })
                            .filter(Boolean)
                            .join(',');
                        const sessionId =
                            typeof zsCur.ncModule.getSessionId === 'function'
                                ? zsCur.ncModule.getSessionId()
                                : gsCur.initStore;
                        const planeKey = buildPlane2DCacheKey({
                            sessionId,
                            varPath: variable,
                            zIdx: zBase + zSample,
                            tIdx,
                            coarsen: zsCur.coarsen,
                            ySlice: [yBase, yBase + ny],
                            xSlice: [xBase, xBase + nx],
                            extraDimKey,
                        });

                        let plane2d: Float32Array | Float64Array | undefined = getCached2DPlane(planeKey);
                        if (!plane2d || plane2d.length !== ny * nx) {
                            plane2d = await zsCur.ncModule.getSlicedVariableArray(variable, starts, counts, {
                                signal: controller.signal,
                                priority: 'foreground',
                            });
                            if (cancelled || reqId !== silentReqIdRef.current) return;
                            if (plane2d && plane2d.length === ny * nx) {
                                const cachedF32 = plane2d instanceof Float32Array ? plane2d : new Float32Array(plane2d);
                                setCached2DPlane(planeKey, cachedF32);
                                plane2d = cachedF32;
                            }
                        }
                        if (cancelled || reqId !== silentReqIdRef.current) return;
                        if (plane2d && plane2d.length === ny * nx) {
                            const f32Plane = plane2d instanceof Float32Array ? plane2d : new Float32Array(plane2d);
                            plane2dCache.setPinnedKeys([planeKey]);
                            writeSingleDepthPlaneIntoTexture(
                                f32Plane,
                                backing,
                                zSample,
                                ny * nx,
                                gsCur.valueScales[0],
                                gsCur.scalingFactors[0] ?? 0,
                                gsCur.useF16Textures
                            );
                            gsCur.setTextureData(backing);
                            tex.needsUpdate = true;
                            useGlobalStore.getState().setGear1ActivePlane({
                                key: planeKey,
                                data: f32Plane,
                                ny,
                                nx,
                                zIndex: zSample,
                            });
                            useGlobalStore.getState().setVolumeFastFrameActive(false);
                            useZarrStore.getState().setCachedSliceSignature('');
                            useGlobalStore.getState().bumpDataVersion();
                            invalidate();
                            partialFrameRef.current = {
                                depthIdx: zSample,
                                ndKey: JSON.stringify(zsCur.ndSlices ?? []),
                            };
                            volumeFastFrameRef.current = null;
                            return;
                        }
                    }
                }

                // Gear 1.5: Direct GPU-ready 3D Volume texture fast path (`volumeFrameCache` + `/api/nc/volume_frame`).
                // - RAM hit (<15 ms): 0 HTTP, 0 Worker, 0 chunk stitching, 0 CPU normalization!
                // - SSD L2 miss (~85 ms): single 69 MB Uint8 request pre-normalized in NumPy C (4x smaller than float32).
                // - Also powers live synchronized CrossSection & 3D Isosurface playback (decoding directly from GPU buffer
                //   at <1 ms during animation and refining exact Float32 2D cross-sections from NVMe SSD when paused!).
                // - Preserves exact scientific precision via lazy full-float hydration when opening OceanAnalysis /
                //   GPU Analysis panels or switching out of Volume view.
                const canFastVolumeTexPath =
                    !forceFullCube &&
                    !useGT &&
                    !bivariate &&
                    !zsCur.coarsen &&
                    !asCur.analysisMode &&
                    psCur.temporalMode === 'raw' &&
                    !psCur.diffMeta &&
                    !psCur.showOceanPanel &&
                    !asCur.showAnalysisPanel &&
                    psCur.plotType === 'volume' &&
                    Boolean(zsCur.ncModule?.isNative) &&
                    typeof zsCur.ncModule?.getVolumeFrameBinary === 'function' &&
                    gsCur.dataShape.length === 3 &&
                    gsCur.mainTextures?.length === 1 &&
                    (gsCur.textureArrayDepths[0] ?? 1) === 1 &&
                    (gsCur.textureArrayDepths[1] ?? 1) === 1 &&
                    (gsCur.textureArrayDepths[2] ?? 1) === 1 &&
                    Boolean(gsCur.valueScales?.[0]) &&
                    Number.isFinite(gsCur.valueScales[0].minVal) &&
                    Number.isFinite(gsCur.valueScales[0].maxVal);

                if (canFastVolumeTexPath) {
                    const meta = (gsCur.zMeta as any[])?.find((m) => m?.name === variable);
                    const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
                    const rank = fullShape.length;
                    const mapped = [zsCur.axisMapping.x, zsCur.axisMapping.y, zsCur.axisMapping.z].map((v) =>
                        Number.isInteger(v) && v >= 0 && v < rank ? v : -1
                    );
                    const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter((i) => !mapped.includes(i));
                    const [xDimIndex, yDimIndex, zDimIndex] = mapped.map((m) => (m >= 0 ? m : free.shift() ?? -1));
                    const tex = gsCur.mainTextures![0] as THREE.Data3DTexture;
                    const img: any = tex?.image;
                    const backing = img?.data as Uint8Array | Uint16Array | undefined;
                    const nz = gsCur.dataShape[0];
                    const ny = gsCur.dataShape[1];
                    const nx = gsCur.dataShape[2];
                    const expectedLen = nz * ny * nx;
                    const backingTypeMatches = gsCur.useF16Textures
                        ? backing instanceof Uint16Array
                        : backing instanceof Uint8Array;

                    if (
                        rank >= 4 &&
                        zDimIndex >= 0 &&
                        yDimIndex >= 0 &&
                        xDimIndex >= 0 &&
                        zDimIndex < yDimIndex &&
                        yDimIndex < xDimIndex &&
                        backing &&
                        backingTypeMatches &&
                        backing.length === expectedLen &&
                        expectedLen <= 128_000_000 &&
                        img.width === nx &&
                        img.height === ny &&
                        img.depth === nz
                    ) {
                        const zBase = zsCur.ndSlices?.[zDimIndex]?.[0] ?? psCur.zSlice[0] ?? 0;
                        const yBase = zsCur.ndSlices?.[yDimIndex]?.[0] ?? psCur.ySlice[0] ?? 0;
                        const xBase = zsCur.ndSlices?.[xDimIndex]?.[0] ?? psCur.xSlice[0] ?? 0;
                        const activeDims = [zDimIndex, yDimIndex, xDimIndex];
                        const tDimIdx =
                            psCur.playingCollapsedDim !== null &&
                            psCur.playingCollapsedDim >= 0 &&
                            psCur.playingCollapsedDim < rank &&
                            !activeDims.includes(psCur.playingCollapsedDim)
                                ? psCur.playingCollapsedDim
                                : Array.from({ length: rank }, (_, i) => i).find(
                                      (d) => !activeDims.includes(d) && (fullShape[d] ?? 0) > 1
                                  ) ?? 0;
                        const starts = Array.from({ length: rank }, (_, i) => {
                            if (i === zDimIndex) return zBase;
                            if (i === yDimIndex) return yBase;
                            if (i === xDimIndex) return xBase;
                            const s = zsCur.ndSlices?.[i];
                            return Array.isArray(s) ? (s[0] ?? 0) : typeof s === 'number' ? s : 0;
                        });
                        const counts = Array.from({ length: rank }, (_, i) => {
                            if (i === zDimIndex) return nz;
                            if (i === yDimIndex) return ny;
                            if (i === xDimIndex) return nx;
                            return 1;
                        });
                        const tIdx = starts[tDimIdx] ?? 0;
                        const sessionId =
                            typeof zsCur.ncModule.getSessionId === 'function'
                                ? zsCur.ncModule.getSessionId()
                                : gsCur.initStore;
                        const extraNonPlottedKey = Array.from({ length: rank }, (_, d) => {
                            if (d === tDimIdx || d === zDimIndex || d === yDimIndex || d === xDimIndex) return '';
                            return `${d}:${starts[d]}`;
                        })
                            .filter(Boolean)
                            .join(',');
                        const volKey = buildVolumeFrameCacheKey({
                            sessionId,
                            varPath: variable,
                            tIdx,
                            zSlice: [zBase, zBase + nz],
                            ySlice: [yBase, yBase + ny],
                            xSlice: [xBase, xBase + nx],
                            minVal: gsCur.valueScales[0].minVal,
                            maxVal: gsCur.valueScales[0].maxVal,
                            scalingFactor: gsCur.scalingFactors[0] ?? 0,
                            useF16: gsCur.useF16Textures,
                            extraNonPlottedKey,
                        });

                        let volBuf = getCachedVolumeFrame(volKey);
                        if (!volBuf || volBuf.length !== expectedLen) {
                            const fetched = await fetchVolumeFrameCached({
                                ncModule: zsCur.ncModule,
                                key: volKey,
                                varPath: variable,
                                starts,
                                counts,
                                minVal: gsCur.valueScales[0].minVal,
                                maxVal: gsCur.valueScales[0].maxVal,
                                scalingFactor: gsCur.scalingFactors[0] ?? 0,
                                useF16: gsCur.useF16Textures,
                                expectedElems: expectedLen,
                                priority: 'foreground',
                                signal: controller.signal,
                            });
                            if (cancelled || reqId !== silentReqIdRef.current) return;
                            volBuf = fetched?.data;
                        }
                        if (cancelled || reqId !== silentReqIdRef.current) return;
                        if (volBuf && volBuf.length === expectedLen) {
                            volumeFrameCache.setPinnedKeys([volKey]);
                            (backing as any).set(volBuf);
                            gsCur.setTextureData(backing);
                            tex.needsUpdate = true;
                            useGlobalStore.getState().setGear1ActivePlane(null);
                            useGlobalStore.getState().setVolumeFastFrameActive(true);
                            useZarrStore.getState().setCachedSliceSignature('');
                            useGlobalStore.getState().bumpDataVersion();
                            invalidate();
                            partialFrameRef.current = null;
                            volumeFastFrameRef.current = {
                                ndKey: JSON.stringify(zsCur.ndSlices ?? []),
                            };
                            return;
                        }
                    }
                }

                // Gear 2: Full 3D cube update (hits parallel h5py backend + RAM cache + CacheStore)
                const res = await arrayGetter(undefined, { signal: controller.signal, silent: true });
                if (cancelled || reqId !== silentReqIdRef.current) return;
                partialFrameRef.current = null;
                volumeFastFrameRef.current = null;
                useZarrStore.getState().setCachedSliceSignature(buildCurrentSliceSignature(variable));
                useCacheStore.getState().cache.setPinnedKeys(collectActiveFrameCacheKeys());
                // P0-6: Before clearing analysis/temporal/diff overlay flags, FIRST restore original
                // raw field valueScales, scalingFactors, and colormapName/flipColormap so derived
                // scales/colormap never corrupt the reloaded raw field!
                const psAfter = usePlotStore.getState();
                const asAfter = useAnalysisStore.getState();
                if (asAfter.analysisMode || psAfter.temporalMode !== 'raw' || psAfter.diffMeta || psAfter.origFieldMeta) {
                    const origMeta = psAfter.origFieldMeta;
                    const diffMeta = psAfter.diffMeta;
                    const savedAnalysisScales = asAfter.valueScalesOrig;
                    const savedAnalysisScaling = asAfter.originalScalingFactor;
                    if (origMeta) {
                        useGlobalStore.setState({
                            valueScales: [{ minVal: origMeta.minVal, maxVal: origMeta.maxVal }],
                            scalingFactors: [origMeta.scaling],
                        });
                        withSuppressedPrefsSave(() => {
                            const cm = useColormapStore.getState();
                            cm.setFlipColormap(origMeta.flipColormap);
                            cm.setColormapName(origMeta.colormapName);
                        });
                    } else if (diffMeta) {
                        useGlobalStore.setState({
                            valueScales: [{ minVal: diffMeta.origMin, maxVal: diffMeta.origMax }],
                            scalingFactors: [diffMeta.origScaling],
                        });
                        if (diffMeta.origColormapName) {
                            withSuppressedPrefsSave(() => {
                                const cm = useColormapStore.getState();
                                cm.setFlipColormap(Boolean(diffMeta.origFlipColormap));
                                cm.setColormapName(diffMeta.origColormapName!);
                            });
                        }
                    } else if (savedAnalysisScales) {
                        useGlobalStore.setState({
                            valueScales: [savedAnalysisScales],
                            ...(savedAnalysisScaling !== null ? { scalingFactors: [savedAnalysisScaling ?? 0] } : {}),
                        });
                    } else {
                        useGlobalStore.setState({
                            valueScales: [res.valueScale],
                            scalingFactors: [res.scalingFactor ?? 0],
                        });
                    }
                    useAnalysisStore.setState({
                        analysisMode: false,
                        analysisArray: new Uint8Array(1),
                        analysisShape: [],
                        analysisDepthRange: null,
                        analysisDim: null,
                        valueScalesOrig: null,
                    });
                    usePlotStore.setState({
                        temporalMode: 'raw',
                        temporalSigMask: null,
                        origFieldMeta: null,
                        diffMeta: null,
                        cScale: 1,
                        cOffset: 0,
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
                useGlobalStore.getState().setGear1ActivePlane(null);
                useGlobalStore.getState().setVolumeFastFrameActive(false);
                useGlobalStore.getState().bumpDataVersion();
                if (!useAnalysisStore.getState().analysisMode) {
                    seedCurrentVolumeFrameCache();
                }
            } catch (err) {
                if (!cancelled && !isAbortError(err) && reqId === silentReqIdRef.current) {
                    console.error("Silent multi-file step fetch failed:", err);
                }
            } finally {
                clearTimeout(statusTimer);
                if (reqId === silentReqIdRef.current) {
                    useZarrStore.getState().setIsSilentFetching(false);
                    if (showedStatus) {
                        usePlotStore.getState().setPlaybackStatus(null);
                    }
                }
            }
        })();
        return () => {
            cancelled = true;
            clearTimeout(statusTimer);
            try { controller.abort(); } catch {}
        };
    }, [silentReFetchNonce]);

    // Lazy full-3D float hydration after Gear-1 (2D plane) OR Gear-1.5 (Volume fast texture) stepping/playback:
    // - Pausing playback NEVER triggers a spurious 138 MB 3D reload!
    // - Hydrate full float 3D cube ONLY when a float consumer actually opens/needs exact float values:
    //   * Gear-1 (Flat/Sphere): switching to Volume or opening CrossSection / Analysis panels.
    //   * Gear-1.5 (Volume fast texture): leaving Volume view (for Flat/Sphere PointProbe) or opening
    //     Isosurface / CrossSection / OceanAnalysis / GPU Analysis panels.
    // - Scrubbing depth (animProg) while in Flat/Sphere refreshes ONLY the new 2D plane via Gear 1 (~16 ms).
    useEffect(() => {
        if (!variable) return;
        const partial = partialFrameRef.current;
        const volFast = volumeFastFrameRef.current;
        if (!partial && !volFast) return;

        if (volFast) {
            if (plotType !== 'volume' || showOceanPanel || showAnalysisPanel) {
                volumeFastFrameRef.current = null;
                forceFullCubeRef.current = true;
                useZarrStore.getState().triggerSilentReFetch();
            }
            return;
        }

        if (partial) {
            const gsNow = useGlobalStore.getState();
            const nz = gsNow.dataShape.length >= 3 ? gsNow.dataShape[0] : 1;
            const curZSample = Math.min(Math.max(0, nz - 1), Math.max(0, Math.floor(animProg * nz)));
            if (plotType === 'volume' || showCrossSection || showOceanPanel || showAnalysisPanel) {
                partialFrameRef.current = null;
                forceFullCubeRef.current = true;
                useZarrStore.getState().triggerSilentReFetch();
                return;
            }
            if (curZSample !== partial.depthIdx && !useZarrStore.getState().isSilentFetching) {
                const debounceTimer = setTimeout(() => {
                    if (!partialFrameRef.current) return;
                    useZarrStore.getState().triggerSilentReFetch();
                }, 80);
                return () => clearTimeout(debounceTimer);
            }
        }
    }, [plotType, animProg, variable, showIsoSurface, showCrossSection, showOceanPanel, showAnalysisPanel, silentReFetchNonce, dataVersion]);

    return { show, stableMetadata };
};

