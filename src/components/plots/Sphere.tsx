import { evaluateColorMap } from '@/gpu/textures';
import { uniformUpdater } from '@/gpu/tsl/utils/uniformUpdater';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useZarrStore } from '@/stores/ZarrStore';
import { useGeoDimAxis, useAxisIndices } from '@/hooks';
import { useCoordBounds } from '@/hooks/useCoordBounds';
import { GetCurrentArray, GetTimeSeries } from '@/lib/helpers';
import { useMemo, useEffect, useRef, useCallback } from 'react';
import * as THREE from 'three';
import { ThreeEvent } from '@react-three/fiber';
import { useShallow } from 'zustand/shallow';
import { createSphereMaterial } from '@/gpu/tsl/sphere';
import { SquareMeshes } from './TransectMeshes';
import { lookupBasinId } from '@/lib/oceanBasins';
import { decodeCFTime, getTimeCalendarFromMeta } from '@/lib/oceanAnalytics';
import { detectVolumeAxisLayout } from '@/lib/axisOrientation';
import { useLanguageStore } from '@/lib/i18n';
import { computeDraggedRegionBox } from './RegionAndStippleOverlays';
import { safeInvalidate } from '@/lib/safeInvalidate';
import { getOperationLabel } from '@/components/elements/colorbarUtils';
import { findLonFracOnAxis, findMonotonicFrac, normalizeLonToRange, unwrapLonAxis } from '@/lib/lonWrap';
import { isCurrentArrayFresh } from '@/data/zarr/GetArray';
import { createVolumeTextureDecoder } from '@/lib/volumeFastDecode';
import type { CustomRegionBox } from '@/stores/PlotStore';

const MONTH_NAMES_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_NAMES_ZH = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];

function isPointInGeoExtent(
  lonDeg: number,
  latDeg: number,
  lonExtent: [number, number],
  latExtent: [number, number],
  is360Deg: boolean,
  borderCompatible: boolean,
): boolean {
  if (!borderCompatible) return true;
  const latMin = Math.min(latExtent[0], latExtent[1]);
  const latMax = Math.max(latExtent[0], latExtent[1]);
  if (latMax - latMin < 175 && (latDeg < latMin - 0.5 || latDeg > latMax + 0.5)) {
    return false;
  }
  const lonMin = Math.min(lonExtent[0], lonExtent[1]);
  const lonMax = Math.max(lonExtent[0], lonExtent[1]);
  const lonSpan = lonMax - lonMin;
  if (lonSpan >= 345) return true;
  const shifted = (((lonDeg - lonMin) % 360) + 360) % 360;
  return shifted <= lonSpan + 0.5 || shifted >= 360 - 0.5;
}

/** O(log N) nearest index lookup on monotonic (ascending or descending) coordinate arrays. */
function nearestMonotonicIdx(arr: ArrayLike<number>, target: number): number {
  const n = arr.length;
  if (n <= 1) return 0;
  const asc = Number(arr[0]) <= Number(arr[n - 1]);
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const mv = Number(arr[mid]);
    if (asc ? mv < target : mv > target) lo = mid;
    else hi = mid;
  }
  return Math.abs(Number(arr[lo]) - target) <= Math.abs(Number(arr[hi]) - target) ? lo : hi;
}

export const Sphere = () => {
    const zh = useLanguageStore(s => s.language === 'zh');
    const {
      dimNames, dimUnits, dataShape, strides, flipY, borderCompatible, mapVersion,
      zMeta, metadata, mainTextures, bivariate,
      setPlotDim, updateDimCoords, updateTimeSeries
    } = useGlobalStore(useShallow(s => ({
        dimNames: s.dimNames, dimUnits: s.dimUnits,
        dataShape: s.dataShape, strides: s.strides, flipY: s.flipY,
        borderCompatible: s.borderCompatible, mapVersion: s.mapVersion,
        zMeta: s.zMeta, metadata: s.metadata, mainTextures: s.mainTextures, bivariate: s.bivariate,
        setPlotDim: s.setPlotDim, updateDimCoords: s.updateDimCoords, updateTimeSeries: s.updateTimeSeries
      })));
    const {
      selectTS, selectProfile, activePickTarget, transectMode, addTransectPoint, sphereResolution, colorScale,
      getColorIdx, incrementColorIdx, animProg, probePinned, setProbeInfo, setProbePinned,
      selectedBasinId, lonExtent, latExtent, is360Deg, boxDrawMode, multiFileInfo
    } = usePlotStore(useShallow(s => ({
        selectTS: s.selectTS, selectProfile: s.selectProfile, activePickTarget: s.activePickTarget, transectMode: s.transectMode, addTransectPoint: s.addTransectPoint,
        sphereResolution: s.sphereResolution, colorScale: s.colorScale,
        getColorIdx: s.getColorIdx, incrementColorIdx: s.incrementColorIdx,
        animProg: s.animProg, probePinned: s.probePinned, setProbeInfo: s.setProbeInfo, setProbePinned: s.setProbePinned,
        selectedBasinId: s.selectedBasinId, lonExtent: s.lonExtent, latExtent: s.latExtent, is360Deg: s.is360Deg,
        boxDrawMode: s.boxDrawMode, multiFileInfo: s.multiFileInfo,
      })));
    const { analysisMode, analysisArray, analysisShape } = useAnalysisStore(useShallow(s => s));
    const { xArray, yArray, zArray } = useGeoDimAxis();
    const { xIdx, yIdx, zIdx } = useAxisIndices();
    const unwrappedLon = useMemo(() => unwrapLonAxis(xArray), [xArray]);
    const geometry = useMemo(() => new THREE.IcosahedronGeometry(1, sphereResolution), [sphereResolution]);
    const shaderMaterial = useMemo(() => createSphereMaterial(), [colorScale, mapVersion]);
    // No reprojection on Sphere. Remains static and can't update
    uniformUpdater();
    const backMaterial = useMemo(() => {
      const mat = shaderMaterial.clone();
      mat.side = THREE.BackSide;
      return mat;
    }, [shaderMaterial]);
    const { lonBounds, latBounds } = useCoordBounds();
    const probeRafRef = useRef<number | null>(null);
    const pendingPointRef = useRef<THREE.Vector3 | null>(null);
    const boxDragRef = useRef<{
      active: boolean;
      anchorLat: number;
      anchorLon: number;
      box: CustomRegionBox | null;
    }>({ active: false, anchorLat: 0, anchorLon: 0, box: null });
    const suppressClickRef = useRef(false);

    useEffect(() => () => {
      if (probeRafRef.current !== null) cancelAnimationFrame(probeRafRef.current);
    }, []);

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

    function locateSphereCell(point: THREE.Vector3) {
      const p = point.clone().normalize();
      const lonDeg = (-Math.atan2(p.z, p.x) * 180) / Math.PI;
      const latDeg = (Math.asin(Math.max(-1, Math.min(1, p.y))) * 180) / Math.PI;
      const inBounds = isPointInGeoExtent(lonDeg, latDeg, lonExtent, latExtent, is360Deg, borderCompatible);
      let xi = 0;
      let uFrac = 0;
      if (xArray.length > 0 && unwrappedLon.values.length > 0) {
        const uVals = unwrappedLon.values;
        const qLon = normalizeLonToRange(lonDeg, unwrappedLon.min, unwrappedLon.max);
        if (unwrappedLon.span >= 345) {
          const frac = findMonotonicFrac(qLon, uVals);
          xi = Math.max(0, Math.min(xArray.length - 1, Math.round(frac)));
          // Check seam wrap near 0° / ±180° edge on global grids
          const dMid = Math.abs((((uVals[xi] - lonDeg + 540) % 360) - 180));
          const d0 = Math.abs((((uVals[0] - lonDeg + 540) % 360) - 180));
          const dLast = Math.abs((((uVals[uVals.length - 1] - lonDeg + 540) % 360) - 180));
          if (d0 < dMid && d0 <= dLast) xi = 0;
          else if (dLast < dMid && dLast < d0) xi = xArray.length - 1;
          uFrac = xArray.length > 1 ? xi / (xArray.length - 1) : 0;
        } else {
          const frac = findLonFracOnAxis(lonDeg, xArray, 0.5);
          if (frac >= 0) {
            xi = Math.max(0, Math.min(xArray.length - 1, Math.round(frac)));
            uFrac = xArray.length > 1 ? frac / (xArray.length - 1) : 0;
          } else {
            xi = nearestMonotonicIdx(uVals, qLon);
            uFrac = xArray.length > 1 ? xi / (xArray.length - 1) : 0;
          }
        }
      }
      let yi = 0;
      let vFrac = 0;
      if (yArray.length > 0) {
        const yFracIdx = findMonotonicFrac(latDeg, yArray);
        yi = Math.max(0, Math.min(yArray.length - 1, Math.round(yFracIdx)));
        vFrac = yArray.length > 1 ? yFracIdx / (yArray.length - 1) : 0;
      }
      return { lonDeg, latDeg, xi, yi, uFrac, vFrac, inBounds };
    }

    function HandleTimeSeries(event: THREE.Intersection) {
      const activeShape = analysisMode && analysisShape.length === 3 ? analysisShape : dataShape;
      const activeStrides = analysisMode && analysisShape.length === 3
        ? [analysisShape[1] * analysisShape[2], analysisShape[2], 1]
        : strides;
      if (activeShape.length < 3 || activeShape[0] < 2) return;
      if (!xArray?.length || !yArray?.length) return;
      const { lonDeg, latDeg, xi, yi, inBounds } = locateSphereCell(event.point);
      if (!inBounds) return;
      const nx = xArray.length;
      const ny = yArray.length;
      const rawYi = flipY ? (ny - 1 - yi) : yi;
      const normal = new THREE.Vector3(0, 0, 1);
      const dataUV = new THREE.Vector2((xi + 0.5) / nx, (rawYi + 0.5) / ny);
      const arr = analysisMode && analysisArray.length > 1 ? analysisArray : GetCurrentArray();
      const tempTS = GetTimeSeries({ data: arr, shape: activeShape, stride: activeStrides }, { uv: dataUV, normal });
      setPlotDim(0);

      // Compute visual marker UV for SquareMeshes (handles 0..360 lonBounds & flipY cleanly)
      const lonRad = (lonDeg * Math.PI) / 180;
      const latRad = (latDeg * Math.PI) / 180;
      const lonSpan = lonBounds[1] - lonBounds[0];
      const uWrapped = Math.abs(lonSpan) > 1e-9
        ? ((((lonRad - lonBounds[0]) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) / lonSpan
        : (xi + 0.5) / nx;
      const latSpan = latBounds[1] - latBounds[0];
      const vLinear = Math.abs(latSpan) > 1e-9
        ? (latRad - latBounds[0]) / latSpan
        : (yi + 0.5) / ny;
      const markerUV = new THREE.Vector2(
        Math.max(0, Math.min(1, uWrapped)),
        Math.max(0, Math.min(1, flipY ? 1 - vLinear : vLinear))
      );

      const pickedLat = yArray[yi];
      const pickedLon = xArray[xi];
      const tsID = `${pickedLat}_${pickedLon}`;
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
          name: dimNames[yIdx],
          loc: pickedLat ?? 0,
          units: dimUnits[yIdx] ?? ''
        },
        second: {
          name: dimNames[xIdx],
          loc: pickedLon ?? 0,
          units: dimUnits[xIdx] ?? ''
        },
        plot: {
          units: dimUnits[zIdx] ?? ''
        }
      };
      updateDimCoords({ [tsID]: dimObj });
    }

    // --- CLEANUP --- //
    useEffect(() => () => { shaderMaterial.dispose(); }, [shaderMaterial]);
    useEffect(() => () => { geometry.dispose(); }, [geometry]);
    useEffect(() => () => { backMaterial.dispose(); }, [backMaterial]);

    const timeCalendar = useMemo(() => {
      const dimName = dimNames[zIdx];
      return (
        getTimeCalendarFromMeta(zMeta as any, dimName) ??
        getTimeCalendarFromMeta(metadata, dimName) ??
        getTimeCalendarFromMeta(multiFileInfo, dimName)
      );
    }, [zMeta, metadata, multiFileInfo, dimNames, zIdx]);

    const decodedDates = useMemo(() => {
      if (!zArray?.length) return null;
      return decodeCFTime(zArray, dimUnits[zIdx], timeCalendar);
    }, [zArray, dimUnits, zIdx, timeCalendar]);

    const sampleSphereProbe = (e: THREE.Intersection, pinToggle = false) => {
      if (!xArray?.length || !yArray?.length) return;
      const { lonDeg, latDeg, uFrac, vFrac, inBounds } = locateSphereCell(e.point);
      const { units, scalingFactors, gear1ActivePlane, valueScales } = useGlobalStore.getState();
      const { temporalMode } = usePlotStore.getState();
      const sf = Math.pow(10, scalingFactors[0] ?? 0);
      const activeShape = analysisMode && analysisShape.length >= 2 ? analysisShape : dataShape;
      const texNx = activeShape.length >= 2 ? Math.max(1, activeShape[activeShape.length - 1] || xArray.length) : xArray.length;
      const texNy = activeShape.length >= 2 ? Math.max(1, activeShape[activeShape.length - 2] || yArray.length) : yArray.length;
      const texXi = Math.max(0, Math.min(texNx - 1, Math.round(uFrac * (texNx - 1))));
      const texYi = Math.max(0, Math.min(texNy - 1, Math.round(vFrac * (texNy - 1))));
      const rawTexYi = flipY ? (texNy - 1 - texYi) : texYi;
      const sliceStride = texNx * texNy;
      const arr = analysisMode && analysisArray.length > 1 ? analysisArray : GetCurrentArray();
      const shapeNz = activeShape.length >= 3 ? Math.max(1, activeShape[0] || 1) : 1;
      const effectiveNz = arr && sliceStride > 0 ? Math.max(1, Math.floor(arr.length / sliceStride)) : shapeNz;
      const zi = effectiveNz > 1 ? Math.max(0, Math.min(effectiveNz - 1, Math.round(animProg * (effectiveNz - 1)))) : 0;
      const zSample = effectiveNz > 1 ? Math.max(0, Math.min(effectiveNz - 1, Math.floor(animProg * effectiveNz))) : 0;
      const useGear1 =
        !analysisMode &&
        gear1ActivePlane &&
        gear1ActivePlane.nx === texNx &&
        gear1ActivePlane.ny === texNy &&
        gear1ActivePlane.zIndex === zSample;
      const idx = zi * sliceStride + rawTexYi * texNx + texXi;
      const basinId = lookupBasinId(lonDeg, latDeg);
      const outsideSelectedBasin =
        selectedBasinId !== 0 && borderCompatible && basinId !== selectedBasinId;

      let phys: number | null = null;
      if (inBounds && !outsideSelectedBasin) {
        if (useGear1) {
          const gVal = gear1ActivePlane.data[rawTexYi * texNx + texXi];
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
              idx < texBacking.length
            ) {
              const dec = createVolumeTextureDecoder(
                texBacking,
                texBacking instanceof Uint16Array,
                vs0.minVal,
                vs0.maxVal
              );
              const rawTex = dec.at(idx);
              phys = Number.isFinite(rawTex) ? rawTex * sf : null;
              resolvedFromTex = true;
            }
          }
          if (!resolvedFromTex) {
            const rawV = arr?.[idx];
            phys = Number.isFinite(rawV) ? rawV! * sf : null;
          }
        }
      }
      const monthNames = zh ? MONTH_NAMES_ZH : MONTH_NAMES_EN;
      const isZDepthAxis = detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === 'depth';
      let dimLabel: string | undefined;
      if (temporalMode === 'climatology' && !isZDepthAxis) {
        dimLabel = monthNames[zi % 12];
      } else if (temporalMode !== 'raw' && effectiveNz === 1) {
        const singleDepthLbl = isZDepthAxis && zArray?.length === 1 && Number.isFinite(Number(zArray[0]))
          ? `${dimNames[zIdx] ?? 'depth'}=${Number(zArray[0]).toFixed(1)}`
          : undefined;
        const opLabel = useAnalysisStore.getState().analysisInfo?.operation;
        dimLabel = singleDepthLbl ?? getOperationLabel(opLabel || temporalMode, zh);
      } else if (effectiveNz > 1 && zArray?.length) {
        const zCoordIdx =
          zArray.length > 1
            ? Math.max(0, Math.min(zArray.length - 1, Math.round((zi / (effectiveNz - 1)) * (zArray.length - 1))))
            : 0;
        dimLabel = decodedDates?.[zCoordIdx]?.label ?? `${dimNames[zIdx] ?? ''}=${zArray[zCoordIdx]}`;
      }
      setProbeInfo({
        lon: lonDeg,
        lat: latDeg,
        value: phys,
        unit: units?.[0],
        dimLabel,
        basinId,
        x: 0,
        y: 0,
      });
      if (pinToggle) setProbePinned(!probePinned);
    };

    function handleSphereClick(e: ThreeEvent<MouseEvent>) {
      if (e.delta > 5) return;
      if (suppressClickRef.current || boxDrawMode) {
        suppressClickRef.current = false;
        return;
      }
      if (transectMode) {
        const p = e.point.clone().normalize();
        const lonDeg = (-Math.atan2(p.z, p.x) * 180) / Math.PI;
        const latDeg = (Math.asin(Math.max(-1, Math.min(1, p.y))) * 180) / Math.PI;
        addTransectPoint({ lon: lonDeg, lat: latDeg });
        return;
      }
      const pickTarget =
        activePickTarget === 'timeseries' && selectTS
          ? 'timeseries'
          : activePickTarget === 'profile' && selectProfile
            ? 'profile'
            : null;
      if (pickTarget) {
        const { lonDeg, latDeg, inBounds } = locateSphereCell(e.point);
        if (!inBounds) return;
        window.dispatchEvent(
          new CustomEvent(pickTarget === 'timeseries' ? 'pelagic:pick-timeseries' : 'pelagic:pick-depth-profile', {
            detail: { lat: latDeg, lon: lonDeg },
          })
        );
        return;
      }
      sampleSphereProbe(e, true);
    }

    return (
      <group scale={[1, 1, 1]}>
        <SquareMeshes />
        <mesh
          renderOrder={1}
          geometry={geometry}
          material={shaderMaterial}
          onClick={handleSphereClick}
          onPointerDown={(e) => {
            if (!boxDrawMode || e.button !== 0) return;
            const { lonDeg, latDeg, inBounds } = locateSphereCell(e.point);
            if (!inBounds) return;
            e.stopPropagation();
            boxDragRef.current = {
              active: true,
              anchorLat: latDeg,
              anchorLon: lonDeg,
              box: null,
            };
          }}
          onPointerUp={(e) => {
            if (!boxDragRef.current.active) return;
            e.stopPropagation();
            finishBoxDrag();
          }}
          onPointerMove={(e) => {
            if (boxDragRef.current.active) {
              e.stopPropagation();
              const { lonDeg, latDeg, inBounds } = locateSphereCell(e.point);
              if (!inBounds) return;
              const candidate = computeDraggedRegionBox({
                anchorLat: boxDragRef.current.anchorLat,
                anchorLon: boxDragRef.current.anchorLon,
                curLat: latDeg,
                curLon: lonDeg,
                useShortestLonArc: true,
                minSpanDeg: 0.5,
              });
              if (candidate) {
                boxDragRef.current.box = candidate;
                usePlotStore.getState().setCustomRegionBox(candidate);
                safeInvalidate();
              }
              return;
            }
            // Skip probe updates completely while dragging/orbiting (e.buttons !== 0) for 120fps rotation
            if (probePinned || e.buttons !== 0) return;
            pendingPointRef.current = e.point.clone();
            if (probeRafRef.current === null) {
              probeRafRef.current = requestAnimationFrame(() => {
                probeRafRef.current = null;
                const pt = pendingPointRef.current;
                pendingPointRef.current = null;
                if (pt && !usePlotStore.getState().probePinned) {
                  sampleSphereProbe({ point: pt } as THREE.Intersection);
                }
              });
            }
          }}
          onPointerLeave={() => {
            pendingPointRef.current = null;
            if (!probePinned) setProbeInfo(null);
          }}
        />
        <mesh renderOrder={0} geometry={geometry} material={backMaterial} visible={selectedBasinId === 0} />
      </group>
    );
};
