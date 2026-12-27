import { evaluateColorMap } from '@/gpu/textures';
import { uniformUpdater } from '@/gpu/tsl/utils/uniformUpdater';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useGeoDimAxis, useAxisIndices } from '@/hooks';
import { useCoordBounds } from '@/hooks/useCoordBounds';
import { GetCurrentArray, GetTimeSeries } from '@/lib/helpers';
import { useMemo, useEffect } from 'react';
import * as THREE from 'three';
import { useShallow } from 'zustand/shallow';
import { createSphereMaterial } from '@/gpu/tsl/sphere';
import { SquareMeshes } from './TransectMeshes';
import { lookupBasinId } from '@/lib/oceanBasins';
import { decodeCFTime } from '@/lib/oceanAnalytics';
import { useLanguageStore } from '@/lib/i18n';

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
  if (is360Deg || lonSpan >= 350) return true;
  const shifted = (((lonDeg - lonMin) % 360) + 360) % 360;
  return shifted <= lonSpan + 0.5 || shifted >= 360 - 0.5;
}

export const Sphere = () => {
    const zh = useLanguageStore(s => s.language === 'zh');
    const {
      dimNames, dimUnits, dataShape, strides, flipY, borderCompatible, mapVersion,
      setPlotDim, updateDimCoords, updateTimeSeries
    } = useGlobalStore(useShallow(s => ({
        dimNames: s.dimNames, dimUnits: s.dimUnits,
        dataShape: s.dataShape, strides: s.strides, flipY: s.flipY,
        borderCompatible: s.borderCompatible, mapVersion: s.mapVersion,
        setPlotDim: s.setPlotDim, updateDimCoords: s.updateDimCoords, updateTimeSeries: s.updateTimeSeries
      })));
    const {
      selectTS, transectMode, addTransectPoint, sphereResolution, colorScale,
      getColorIdx, incrementColorIdx, animProg, probePinned, setProbeInfo, setProbePinned,
      selectedBasinId, lonExtent, latExtent, is360Deg
    } = usePlotStore(useShallow(s => ({
        selectTS: s.selectTS, transectMode: s.transectMode, addTransectPoint: s.addTransectPoint,
        sphereResolution: s.sphereResolution, colorScale: s.colorScale,
        getColorIdx: s.getColorIdx, incrementColorIdx: s.incrementColorIdx,
        animProg: s.animProg, probePinned: s.probePinned, setProbeInfo: s.setProbeInfo, setProbePinned: s.setProbePinned,
        selectedBasinId: s.selectedBasinId, lonExtent: s.lonExtent, latExtent: s.latExtent, is360Deg: s.is360Deg
      })));
    const { analysisMode, analysisArray } = useAnalysisStore(useShallow(s => s));
    const { xArray, yArray, zArray } = useGeoDimAxis();
    const { xIdx, yIdx, zIdx } = useAxisIndices();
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

    function locateSphereCell(point: THREE.Vector3) {
      const p = point.clone().normalize();
      const lonDeg = (-Math.atan2(p.z, p.x) * 180) / Math.PI;
      const latDeg = (Math.asin(Math.max(-1, Math.min(1, p.y))) * 180) / Math.PI;
      const inBounds = isPointInGeoExtent(lonDeg, latDeg, lonExtent, latExtent, is360Deg, borderCompatible);
      let xi = 0, dxMin = Infinity;
      for (let i = 0; i < xArray.length; i++) {
        const d = Math.abs((((xArray[i] - lonDeg + 540) % 360) - 180));
        if (d < dxMin) { dxMin = d; xi = i; }
      }
      let yi = 0, dyMin = Infinity;
      for (let j = 0; j < yArray.length; j++) {
        const d = Math.abs(yArray[j] - latDeg);
        if (d < dyMin) { dyMin = d; yi = j; }
      }
      return { lonDeg, latDeg, xi, yi, inBounds };
    }

    function HandleTimeSeries(event: THREE.Intersection) {
      if (dataShape.length < 3 || dataShape[0] < 2) return;
      if (!xArray?.length || !yArray?.length) return;
      const { lonDeg, latDeg, xi, yi, inBounds } = locateSphereCell(event.point);
      if (!inBounds) return;
      const nx = xArray.length;
      const ny = yArray.length;
      const rawYi = flipY ? (ny - 1 - yi) : yi;
      const normal = new THREE.Vector3(0, 0, 1);
      const dataUV = new THREE.Vector2((xi + 0.5) / nx, (rawYi + 0.5) / ny);
      const arr = analysisMode && analysisArray.length > 1 ? analysisArray : GetCurrentArray();
      const tempTS = GetTimeSeries({ data: arr, shape: dataShape, stride: strides }, { uv: dataUV, normal });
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

    const decodedDates = useMemo(() => {
      if (!zArray?.length) return null;
      return decodeCFTime(zArray, dimUnits[zIdx]);
    }, [zArray, dimUnits, zIdx]);

    const sampleSphereProbe = (e: THREE.Intersection, pinToggle = false) => {
      if (!xArray?.length || !yArray?.length) return;
      const { lonDeg, latDeg, xi, yi, inBounds } = locateSphereCell(e.point);
      const { units, scalingFactors } = useGlobalStore.getState();
      const { temporalMode } = usePlotStore.getState();
      const sf = Math.pow(10, scalingFactors[0] ?? 0);
      const arr = analysisMode && analysisArray.length > 1 ? analysisArray : GetCurrentArray();
      const nx = xArray.length;
      const ny = yArray.length;
      const rawYi = flipY ? (ny - 1 - yi) : yi;
      const sliceStride = nx * ny;
      const effectiveNz = arr && sliceStride > 0 ? Math.max(1, Math.floor(arr.length / sliceStride)) : 1;
      const zi = effectiveNz > 1 ? Math.max(0, Math.min(effectiveNz - 1, Math.round(animProg * (effectiveNz - 1)))) : 0;
      const idx = zi * sliceStride + rawYi * nx + xi;
      const rawVal = inBounds ? arr?.[idx] : NaN;
      const phys = inBounds && Number.isFinite(rawVal) ? rawVal * sf : null;
      const monthNames = zh ? MONTH_NAMES_ZH : MONTH_NAMES_EN;
      let dimLabel: string | undefined;
      if (temporalMode === 'climatology') {
        dimLabel = monthNames[zi % 12];
      } else if (temporalMode !== 'raw' && effectiveNz === 1) {
        dimLabel = temporalMode === 'trend' ? '/10yr' : temporalMode.toUpperCase();
      } else if (effectiveNz > 1 && zArray?.length) {
        dimLabel = decodedDates?.[zi]?.label ?? `${dimNames[zIdx] ?? ''}=${zArray[Math.min(zArray.length - 1, zi)]}`;
      }
      setProbeInfo({
        lon: lonDeg,
        lat: latDeg,
        value: phys,
        unit: units?.[0],
        dimLabel,
        basinId: lookupBasinId(lonDeg, latDeg),
        x: 0,
        y: 0,
      });
      if (pinToggle) setProbePinned(!probePinned);
    };

    function handleSphereClick(e: THREE.Intersection) {
      if (transectMode) {
        const p = e.point.clone().normalize();
        const lonDeg = (-Math.atan2(p.z, p.x) * 180) / Math.PI;
        const latDeg = (Math.asin(Math.max(-1, Math.min(1, p.y))) * 180) / Math.PI;
        addTransectPoint({ lon: lonDeg, lat: latDeg });
        return;
      }
      if (selectTS) {
        HandleTimeSeries(e);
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
          onPointerMove={(e) => { if (!probePinned) sampleSphereProbe(e); }}
          onPointerLeave={() => { if (!probePinned) setProbeInfo(null); }}
        />
        <mesh renderOrder={0} geometry={geometry} material={backMaterial} visible={selectedBasinId === 0} />
      </group>
    );
};
