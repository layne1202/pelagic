"use client";

import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useZarrStore } from '@/stores/ZarrStore';
import { evaluateColorMap } from '@/gpu/textures';
import { useAxisIndices, useGeoDimAxis } from '@/hooks';
import { uniformUpdater } from '@/gpu/tsl/utils/uniformUpdater';
import { GetCurrentArray, GetTimeSeries, parseUVCoords } from '@/lib/helpers';
import { isCurrentArrayFresh } from '@/data/zarr/GetArray';
import { createVolumeTextureDecoder } from '@/lib/volumeFastDecode';
import { ThreeEvent } from '@react-three/fiber';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three/webgpu';
import { useShallow } from 'zustand/shallow';
import { sampleCRS } from '@/gpu/textures/ProjectionUtils';
import { createFlatMapMaterial } from '@/gpu/tsl/flatMap';
import { SquareMeshes } from './TransectMeshes';
import { lookupBasinId } from '@/lib/oceanBasins';
import { decodeCFTime, getTimeCalendarFromMeta } from '@/lib/oceanAnalytics';
import { detectVolumeAxisLayout } from '@/lib/axisOrientation';
import { useLanguageStore } from '@/lib/i18n';
import { detectPresetId, PROJECTION_PRESETS } from '@/data/geo/projectionPresets';
import { computeDraggedRegionBox } from './RegionAndStippleOverlays';
import { safeInvalidate } from '@/lib/safeInvalidate';
import { getOperationLabel, shouldFlipFlatY } from '@/components/elements/colorbarUtils';
import type { CustomRegionBox } from '@/stores/PlotStore';

const MONTH_NAMES_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_NAMES_ZH = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];

export { shouldFlipFlatY };

const FlatMap = () => {
    // ---- Imports ---- //
    const zh = useLanguageStore(s => s.language === 'zh');
    const {
      flipY, dimNames, dimUnits, dimArrays, isFlat, variable, variable2,
      dataShape, strides, remapTexture, shape, mainTextures, mapVersion, dataVersion,
      bivariate, borderCompatible, zMeta, metadata,
      setPlotDim, updateDimCoords, updateTimeSeries
    } = useGlobalStore(useShallow(s => ({
        flipY: s.flipY, dimNames: s.dimNames, dimUnits: s.dimUnits, dimArrays: s.dimArrays,
        isFlat: s.isFlat, dataShape: s.dataShape, strides: s.strides, bivariate: s.bivariate,
        remapTexture: s.remapTexture, shape: s.shape, variable: s.variable, variable2: s.variable2,
        mainTextures: s.mainTextures, mapVersion: s.mapVersion, dataVersion: s.dataVersion,
        borderCompatible: s.borderCompatible, zMeta: s.zMeta, metadata: s.metadata,
        setPlotDim: s.setPlotDim, updateDimCoords: s.updateDimCoords,
        updateTimeSeries: s.updateTimeSeries
      })));
    const {
      animProg, selectTS, selectProfile, activePickTarget, transectMode, addTransectPoint, colorScale, getColorIdx, incrementColorIdx,
      boxDrawMode, destCRS, multiFileInfo
    } = usePlotStore(useShallow(s => ({
        animProg: s.animProg, selectTS: s.selectTS, selectProfile: s.selectProfile, activePickTarget: s.activePickTarget, transectMode: s.transectMode, addTransectPoint: s.addTransectPoint,
        colorScale: s.colorScale,
        getColorIdx: s.getColorIdx, incrementColorIdx: s.incrementColorIdx,
        boxDrawMode: s.boxDrawMode,
        destCRS: s.destCRS,
        multiFileInfo: s.multiFileInfo,
      })));
    const { zarrXSlice, zarrYSlice } = useZarrStore(useShallow(s => ({
      zarrXSlice: s.xSlice,
      zarrYSlice: s.ySlice,
    })));
    const { analysisDim: axis, analysisMode, analysisArray, analysisShape } = useAnalysisStore(useShallow(s => s));
    // --- DIMENSIONS --- //
    const { xIdx, yIdx, zIdx } = useAxisIndices();
    const arrays = useGeoDimAxis();
    const { xArray, yArray, zArray } = useMemo(() => {
      if (analysisMode && axis) {
        return {
          xArray: axis == 1 ? arrays.xArray : arrays.yArray,
          yArray: arrays.zArray,
          zArray: arrays.zArray
        };
      }
      // Under cropped + reprojected FlatMap, PlotStore.xSlice/ySlice are reset to [0, null]
      // for projected axes, while remapTexture UV [0, 1] maps over ZarrStore's cropped sub-extent.
      if (remapTexture && dimArrays[xIdx]?.length && dimArrays[yIdx]?.length) {
        const subX = dimArrays[xIdx].slice(zarrXSlice[0], zarrXSlice[1] ?? undefined);
        const rawSubY = dimArrays[yIdx].slice(zarrYSlice[0], zarrYSlice[1] ?? undefined);
        return {
          xArray: subX.length > 0 ? subX : arrays.xArray,
          yArray: rawSubY.length > 0 ? (flipY ? rawSubY.toReversed() : rawSubY) : arrays.yArray,
          zArray: arrays.zArray,
        };
      }
      return arrays;
    }, [arrays, analysisMode, axis, remapTexture, dimArrays, xIdx, yIdx, zarrXSlice, zarrYSlice, flipY]);
    const timeCalendar = useMemo(() => {
      const dimName = dimNames[zIdx];
      return (
        getTimeCalendarFromMeta(zMeta as any, dimName) ??
        getTimeCalendarFromMeta(metadata, dimName) ??
        getTimeCalendarFromMeta(multiFileInfo, dimName)
      );
    }, [zMeta, metadata, multiFileInfo, dimNames, zIdx]);
    const dimSlices = [zArray, yArray, xArray];
    const shapeRatio = useMemo(() => {
      if (dataShape.length == 2) {
        return shape.y / shape.x;
      } else if (analysisMode && axis) {
        const thisShape = dataShape.filter((_val, idx) => idx != axis);
        return thisShape[0] / thisShape[1];
      } else {
        return shape.y / shape.x;
      }
    }, [axis, shape, dataShape, analysisMode]);
    // --- Geometry --- //
    const geometry = useMemo(() => new THREE.PlaneGeometry(2, 2 * shapeRatio), [shapeRatio]);
    const rotateMap = analysisMode && axis == 2;

    const sampleArrays = useMemo(() => {
      void dataVersion;
      return analysisMode
        ? [analysisArray]
        : bivariate
            ? [GetCurrentArray(), GetCurrentArray(undefined, variable2)]
            : [GetCurrentArray()];
    }, [analysisMode, analysisArray, bivariate, variable, variable2, mainTextures, dataShape, dataVersion]);

    const probeRafRef = useRef<number | null>(null);
    const pendingMoveRef = useRef<{ uv: THREE.Vector2; clientX: number; clientY: number } | null>(null);
    const boxDragRef = useRef<{
      active: boolean;
      anchorLat: number;
      anchorLon: number;
      anchorX: number;
      box: CustomRegionBox | null;
    }>({ active: false, anchorLat: 0, anchorLon: 0, anchorX: 0, box: null });
    const suppressClickRef = useRef(false);

    useEffect(() => () => {
      if (probeRafRef.current !== null) cancelAnimationFrame(probeRafRef.current);
    }, []);

    const isPolarProj = useMemo(() => {
      if (!destCRS || !remapTexture) return false;
      const id = detectPresetId(destCRS);
      return Boolean(PROJECTION_PRESETS.find((p) => p.id === id)?.polarHemisphere);
    }, [destCRS, remapTexture]);

    const sampleFlatLatLon = useCallback((uvInput: THREE.Vector2): { lat: number; lon: number } | null => {
      if (!xArray?.length || !yArray?.length) return null;
      let uv = uvInput;
      if (remapTexture) {
        const [thisUV, valid] = sampleCRS(remapTexture, uv.x, uv.y);
        if (!valid) return null;
        uv = thisUV;
      }
      const xi = Math.max(0, Math.min(xArray.length - 1, Math.round(uv.x * (xArray.length - 1))));
      const yiRaw = Math.max(0, Math.min(yArray.length - 1, Math.round(uv.y * (yArray.length - 1))));
      const yi = shouldFlipFlatY(analysisMode, axis, flipY) ? (yArray.length - 1 - yiRaw) : yiRaw;
      const lat = Number(yArray[yi]);
      const lon = Number(xArray[xi]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      return { lat, lon };
    }, [remapTexture, xArray, yArray, analysisMode, axis, flipY]);

    const finishBoxDrag = useCallback(() => {
      if (!boxDragRef.current.active) return;
      const finalBox = boxDragRef.current.box;
      boxDragRef.current.active = false;
      boxDragRef.current.box = null;
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 0);
      if (finalBox) {
        const ps = usePlotStore.getState();
        ps.setCustomRegionBox(finalBox);
        ps.setBoxDrawMode(false);
        window.dispatchEvent(new CustomEvent('pelagic:region-box-drawn', { detail: finalBox }));
        safeInvalidate();
      }
    }, []);

    useEffect(() => {
      if (!boxDrawMode) {
        boxDragRef.current.active = false;
        boxDragRef.current.box = null;
        return;
      }
      const onWinUp = () => finishBoxDrag();
      window.addEventListener('pointerup', onWinUp);
      window.addEventListener('pointercancel', onWinUp);
      return () => {
        window.removeEventListener('pointerup', onWinUp);
        window.removeEventListener('pointercancel', onWinUp);
      };
    }, [boxDrawMode, finishBoxDrag]);

    const handlePointerDown = useCallback((e: ThreeEvent<PointerEvent>) => {
      if (!boxDrawMode || e.button !== 0 || !e.uv) return;
      const pt = sampleFlatLatLon(e.uv);
      if (!pt) return;
      e.stopPropagation();
      boxDragRef.current = {
        active: true,
        anchorLat: pt.lat,
        anchorLon: pt.lon,
        anchorX: e.point.x,
        box: null,
      };
    }, [boxDrawMode, sampleFlatLatLon]);

    const handlePointerUp = useCallback((e: ThreeEvent<PointerEvent>) => {
      if (!boxDragRef.current.active) return;
      e.stopPropagation();
      finishBoxDrag();
    }, [finishBoxDrag]);

    const handleMove = useCallback((e: ThreeEvent<PointerEvent>) => {
      if (boxDragRef.current.active && e.uv) {
        e.stopPropagation();
        const pt = sampleFlatLatLon(e.uv);
        if (!pt) return;
        const candidate = computeDraggedRegionBox({
          anchorLat: boxDragRef.current.anchorLat,
          anchorLon: boxDragRef.current.anchorLon,
          curLat: pt.lat,
          curLon: pt.lon,
          flatDeltaX: e.point.x - boxDragRef.current.anchorX,
          useShortestLonArc: isPolarProj,
          minSpanDeg: 0.5,
        });
        if (candidate) {
          boxDragRef.current.box = candidate;
          usePlotStore.getState().setCustomRegionBox(candidate);
          safeInvalidate();
        }
        return;
      }
      if (!e.uv || e.buttons !== 0) return;
      pendingMoveRef.current = { uv: e.uv.clone(), clientX: e.clientX, clientY: e.clientY };
      if (probeRafRef.current !== null) return;
      probeRafRef.current = requestAnimationFrame(() => {
        probeRafRef.current = null;
        const ev = pendingMoveRef.current;
        pendingMoveRef.current = null;
        if (!ev) return;
        let { uv } = ev;
        if (remapTexture) {
          const [thisUV, isValid] = sampleCRS(remapTexture, uv.x, uv.y);
          uv = thisUV;
          if (!isValid) {
            const pState = usePlotStore.getState();
            if (!pState.probePinned) pState.setProbeInfo(null);
            return;
          }
        }
        const { x, y } = uv;
        const coordXSize = xArray.length;
        const coordYSize = yArray.length;
        if (coordXSize <= 0 || coordYSize <= 0) return;

        // Under coarsen === true, map pointer UV (0..1) separately to full-res coord axes
        // and to coarsened texture indices so probes never index full-res axes with coarsened strides.
        const activeShape = analysisMode && analysisShape.length >= 2 ? analysisShape : dataShape;
        const texNx = activeShape.length >= 2 ? Math.max(1, activeShape[activeShape.length - 1] || coordXSize) : coordXSize;
        const texNy = activeShape.length >= 2 ? Math.max(1, activeShape[activeShape.length - 2] || coordYSize) : coordYSize;

        const coordXId = Math.max(0, Math.min(coordXSize - 1, Math.round(x * (coordXSize - 1))));
        const coordYRaw = Math.max(0, Math.min(coordYSize - 1, Math.round(y * (coordYSize - 1))));
        const latCoordIdx = shouldFlipFlatY(analysisMode, axis, flipY) ? (coordYSize - 1 - coordYRaw) : coordYRaw;

        const texXId = Math.max(0, Math.min(texNx - 1, Math.round(x * (texNx - 1))));
        const texYId = Math.max(0, Math.min(texNy - 1, Math.round(y * (texNy - 1))));
        const sliceStride = texNx * texNy;
        const primaryArr = sampleArrays[0];
        const shapeNz = activeShape.length >= 3 ? Math.max(1, activeShape[0] || 1) : 1;
        const effectiveNz = primaryArr && sliceStride > 0
          ? Math.max(1, Math.floor(primaryArr.length / sliceStride))
          : shapeNz;
        const zOffset = isFlat || effectiveNz <= 1 ? 0 : Math.min(effectiveNz - 1, Math.floor(effectiveNz * animProg));
        const dataIdx = zOffset * sliceStride + texNx * texYId + texXId;
        const pState = usePlotStore.getState();
        if (!pState.probePinned) {
          const { units, scalingFactors, gear1ActivePlane, valueScales } = useGlobalStore.getState();
          const sf = Math.pow(10, scalingFactors[0] ?? 0);
          const useGear1 =
            !analysisMode &&
            gear1ActivePlane &&
            gear1ActivePlane.nx === texNx &&
            gear1ActivePlane.ny === texNy &&
            gear1ActivePlane.zIndex === zOffset;
          const trueLon = Number(xArray[coordXId]);
          const trueLat = Number(yArray[latCoordIdx]);
          const basinId = lookupBasinId(trueLon, trueLat);
          const outsideSelectedBasin =
            pState.selectedBasinId !== 0 && borderCompatible && basinId !== pState.selectedBasinId;

          let phys: number | null = null;
          if (!outsideSelectedBasin) {
            if (useGear1) {
              const gVal = gear1ActivePlane.data[texNx * texYId + texXId];
              phys = Number.isFinite(gVal) ? gVal : null;
            } else {
              const needsLiveTexFallback =
                !analysisMode &&
                !bivariate &&
                !useZarrStore.getState().useGT &&
                !isCurrentArrayFresh() &&
                mainTextures?.length === 1;
              let resolvedFromTex = false;
              if (needsLiveTexFallback) {
                const texBacking = (mainTextures?.[0] as any)?.image?.data as Uint8Array | Uint16Array | undefined;
                const vs0 = valueScales?.[0];
                if (
                  vs0 &&
                  (texBacking instanceof Uint8Array || texBacking instanceof Uint16Array) &&
                  dataIdx < texBacking.length
                ) {
                  const dec = createVolumeTextureDecoder(
                    texBacking,
                    texBacking instanceof Uint16Array,
                    vs0.minVal,
                    vs0.maxVal
                  );
                  const rawTex = dec.at(dataIdx);
                  phys = Number.isFinite(rawTex) ? rawTex * sf : null;
                  resolvedFromTex = true;
                }
              }
              if (!resolvedFromTex) {
                const rawV = primaryArr ? primaryArr[dataIdx] : NaN;
                phys = Number.isFinite(rawV) ? rawV * sf : null;
              }
            }
          }

          const monthNames = zh ? MONTH_NAMES_ZH : MONTH_NAMES_EN;
          const isZDepthAxis = detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === 'depth';
          let dimLabel: string | undefined;
          if (pState.temporalMode === 'climatology' && !isZDepthAxis) {
            dimLabel = monthNames[zOffset % 12];
          } else if (pState.temporalMode !== 'raw' && effectiveNz === 1) {
            const singleDepthLbl = isZDepthAxis && zArray?.length === 1 && Number.isFinite(Number(zArray[0]))
              ? `${dimNames[zIdx] ?? 'depth'}=${Number(zArray[0]).toFixed(1)}`
              : undefined;
            const opLabel = useAnalysisStore.getState().analysisInfo?.operation;
            dimLabel = singleDepthLbl ?? getOperationLabel(opLabel || pState.temporalMode, zh);
          } else if (!isFlat && zArray?.length) {
            const zCoordIdx =
              effectiveNz > 1 && zArray.length > 1
                ? Math.max(0, Math.min(zArray.length - 1, Math.round((zOffset / (effectiveNz - 1)) * (zArray.length - 1))))
                : Math.min(Math.max(0, zArray.length - 1), zOffset);
            const cfLabel = decodeCFTime([zArray[zCoordIdx]], dimUnits[zIdx], timeCalendar)?.[0]?.label;
            dimLabel = cfLabel ?? `${dimNames[zIdx] ?? ''}=${zArray[zCoordIdx]}`;
          }
          pState.setProbeInfo({
            lon: trueLon,
            lat: trueLat,
            value: phys,
            unit: units?.[0],
            dimLabel,
            basinId,
            x: ev.clientX,
            y: ev.clientY,
          });
        }
      });
    }, [sampleArrays, remapTexture, xArray, yArray, zArray, flipY, analysisMode, analysisShape, axis, dataShape, isFlat, animProg, dimNames, dimUnits, zIdx, zh, sampleFlatLatLon, isPolarProj, borderCompatible, bivariate, mainTextures, timeCalendar]);

    // ----- TIMESERIES ----- //
    function HandleTimeSeries(event: THREE.Intersection) {
      const activeShape = analysisMode && analysisShape.length === 3 ? analysisShape : dataShape;
      const activeStrides = analysisMode && analysisShape.length === 3
        ? [analysisShape[1] * analysisShape[2], analysisShape[2], 1]
        : strides;
      if (activeShape.length < 3 || activeShape[0] < 2) return;
      const uv = event.uv;
      if (!uv) return;
      const normal = new THREE.Vector3(0, 0, 1);
      // FlatMap shader samples remapTexture directly with mesh uv (no 1-uv.y flip);
      // remapTexture already returns raw storage (u, v).
      let newUV: THREE.Vector2 | undefined;
      if (remapTexture) {
        const [thisUV, isValid] = sampleCRS(remapTexture, uv.x, uv.y);
        if (!isValid) return;
        newUV = thisUV;
      }
      const dataUV = newUV ?? uv;
      const tempTS = GetTimeSeries(
        { data: analysisMode ? analysisArray : GetCurrentArray(), shape: activeShape, stride: activeStrides },
        { uv: dataUV, normal }
      );
      setPlotDim(0);

      // Map raw storage UV to visual south-up dimSlices coordinates (matching reprojected lon/lat!)
      const labelUV = new THREE.Vector2(
        dataUV.x,
        shouldFlipFlatY(analysisMode, axis, flipY) ? (1 - dataUV.y) : dataUV.y
      );
      // SquareMeshes sits outside the scale.y=-1 mesh, so markerUV is screen-space south-up
      const markerUV = new THREE.Vector2(uv.x, flipY ? (1 - uv.y) : uv.y);

      const coordUV = parseUVCoords({ normal, uv: labelUV });
      const activeDimNames = [dimNames[zIdx], dimNames[yIdx], dimNames[xIdx]];
      const activeDimUnits = [dimUnits[zIdx], dimUnits[yIdx], dimUnits[xIdx]];
      const dimCoordsRaw = coordUV.map((val, idx) => {
        if (val === null || val === undefined || !dimSlices[idx]?.length) return null;
        const clamped = Math.max(0, Math.min(dimSlices[idx].length - 1, Math.floor(val * dimSlices[idx].length)));
        return dimSlices[idx][clamped];
      });
      const thisDimNames = activeDimNames.filter((_, idx) => dimCoordsRaw[idx] !== null);
      const thisDimUnits = activeDimUnits.filter((_, idx) => dimCoordsRaw[idx] !== null);
      const dimCoords = dimCoordsRaw.filter((val): val is number => val !== null);
      const tsID = `${dimCoords[0]}_${dimCoords[1]}`;
      const tsObj = {
        color: evaluateColorMap(getColorIdx() / 10, 'Paired'),
        data: tempTS,
        normal,
        uv: markerUV,
      };
      incrementColorIdx();
      updateTimeSeries({ [tsID]: tsObj });
      const dimObj = {
        first: {
          name: thisDimNames[0],
          loc: dimCoords[0] ?? 0,
          units: thisDimUnits[0]
        },
        second: {
          name: thisDimNames[1],
          loc: dimCoords[1] ?? 0,
          units: thisDimUnits[1]
        },
        plot: {
          units: dimUnits[zIdx] ?? ''
        }
      };
      updateDimCoords({ [tsID]: dimObj });
    }

    // ----- SHADER MATERIAL ----- //
    uniformUpdater();
    const shaderMaterial = useMemo(() => createFlatMapMaterial(), [colorScale, mapVersion]);
    useEffect(() => {
      useGlobalStore.setState({ timeSeries: {}, dimCoords: {} });
    }, [remapTexture]);
    // --- CLEANUP --- //
    useEffect(() => () => { shaderMaterial.dispose(); }, [shaderMaterial]);
    useEffect(() => () => { geometry.dispose(); }, [geometry]);

    function handleMapClick(e: ThreeEvent<MouseEvent>) {
      if (e.delta > 5) return;
      if (suppressClickRef.current || boxDrawMode) {
        suppressClickRef.current = false;
        return;
      }
      if (transectMode && e.uv) {
        const pt = sampleFlatLatLon(e.uv);
        if (!pt) return;
        addTransectPoint({ lon: pt.lon, lat: pt.lat });
        return;
      }
      const pickTarget =
        activePickTarget === 'timeseries' && selectTS
          ? 'timeseries'
          : activePickTarget === 'profile' && selectProfile
            ? 'profile'
            : null;
      if (pickTarget && e.uv && xArray?.length && yArray?.length) {
        const pt = sampleFlatLatLon(e.uv);
        if (!pt) return;
        window.dispatchEvent(
          new CustomEvent(pickTarget === 'timeseries' ? 'pelagic:pick-timeseries' : 'pelagic:pick-depth-profile', {
            detail: { lat: pt.lat, lon: pt.lon },
          })
        );
        return;
      }
      const pState = usePlotStore.getState();
      if (pState.probeInfo) pState.setProbePinned(!pState.probePinned);
    }

    return (
      <>
        <SquareMeshes />
        <mesh
          material={shaderMaterial}
          geometry={geometry}
          scale={[((analysisMode && axis == 2) && flipY) ? -1 : 1, flipY ? -1 : ((analysisMode && axis == 2) ? -1 : 1), 1]}
          rotation={[0, 0, rotateMap ? Math.PI / 2 : 0]}
          onPointerLeave={() => { const ps = usePlotStore.getState(); if (!ps.probePinned) ps.setProbeInfo(null); }}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerMove={handleMove}
          onClick={handleMapClick}
        />
      </>
    );
};

export { FlatMap };
