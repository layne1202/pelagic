"use client";

import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useZarrStore } from '@/stores/ZarrStore';
import { useImageExportStore } from '@/stores/ImageExportStore';
import React, {useState, useMemo, useEffect, useRef} from 'react'
import { useShallow } from 'zustand/shallow'
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineSegments2 } from 'three/addons/lines/webgpu/LineSegments2.js';
import { LineMaterial } from 'three-stdlib';
import { useFrame } from '@react-three/fiber';
import { parseLoc, coarsenFlatArray, linspace, GetCurrentArray } from '@/lib/helpers';
import { useCSSVariable } from '../ui';
import { useAxisIndices, useDimAxis, useGeoDimAxis } from '@/hooks';
import * as THREE from 'three/webgpu'
import { CanvasText } from './utils/CanvasText';
import {
  detectVolumeAxisLayout,
  detectVolumeVerticalDomain,
  estimateSurfaceLandOceanCoverage,
} from '@/lib/axisOrientation';
import { useLanguageStore } from '@/lib/i18n';
import proj4 from 'proj4';
import { DEFAULT_NATIVE_CRS, formatLonLabel, parseCentralLon, detectPresetId } from '@/data/geo/projectionPresets';
import { unwrapMonotonicLon } from '@/gpu/textures/ProjectionTexture';
import { formatGeoTick } from '@/lib/figureExport';
import { computeDepthAxisScreenLayout } from '@/lib/depthAxisLayout';

function detectGeoAxisKind(name?: string, unit?: string, fallback?: 'lon' | 'lat'): 'lon' | 'lat' | undefined {
  const n = (name ?? '').trim().toLowerCase();
  const u = (unit ?? '').trim().toLowerCase();
  if (u.includes('since') || u.includes('meter') || u.includes('metre') || u === 'm' || u === 'cm') return undefined;
  if (u.includes('east') || u.includes('west') || /^(lon|longitude|nlon|x_lon|xlon|lon_rho|lon_u|lon_v)$/.test(n)) return 'lon';
  if (u.includes('north') || u.includes('south') || /^(lat|latitude|nlat|y_lat|ylat|lat_rho|lat_u|lat_v)$/.test(n)) return 'lat';
  if (fallback && (u.includes('deg') || u.includes('°') || !u)) return fallback;
  return undefined;
}

/** Remove overly crowded neighboring ticks so axis labels never collide or overlap. */
function thinTicksByGap(ticks: NiceTick[], minGap: number): NiceTick[] {
  if (ticks.length <= 2 || minGap <= 0) return ticks;
  const sorted = [...ticks].sort((a, b) => a.frac - b.frac);
  const kept: NiceTick[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const prev = kept[kept.length - 1];
    if (cur.frac - prev.frac >= minGap) {
      kept.push(cur);
    } else if (i === sorted.length - 1 && kept.length >= 2) {
      // Preserve last tick only if replacing the previous keeps spacing valid
      if (cur.frac - kept[kept.length - 2].frac >= minGap) {
        kept[kept.length - 1] = cur;
      }
    }
  }
  return kept;
}

function fmtLatLabel(lat: number): string {
  if (Math.abs(lat) < 0.01) return '0°';
  return lat > 0 ? `${Math.round(lat)}°N` : `${Math.round(Math.abs(lat))}°S`;
}

function buildProjectedGeoTicks(
  destCRS: string | undefined,
  nativeCRS: string | undefined,
  xArr: ArrayLike<number> | undefined,
  yArr: ArrayLike<number> | undefined,
): { xTicks: NiceTick[]; yTicks: NiceTick[] } | null {
  if (!destCRS || !xArr || !yArr || xArr.length < 2 || yArr.length < 2) return null;
  const presetId = detectPresetId(destCRS);
  // Show clean geographic lon/lat axes on cylindrical & pseudo-cylindrical world projections
  const supported = ['eqc', 'merc', 'mill', 'cea', 'robin', 'eqearth', 'moll', 'sinu'];
  if (!presetId || !supported.includes(presetId)) return null;
  let proj: proj4.Converter;
  try {
    proj = proj4(nativeCRS || DEFAULT_NATIVE_CRS, destCRS);
  } catch {
    return null;
  }
  const lon0 = parseCentralLon(destCRS) ?? 0;
  const x0 = Number(xArr[0]);
  const x1 = Number(xArr[xArr.length - 1]);
  const y0 = Number(yArr[0]);
  const y1 = Number(yArr[yArr.length - 1]);
  const xSpan = x1 - x0;
  const ySpan = y1 - y0;
  if (!Number.isFinite(xSpan) || !Number.isFinite(ySpan) || Math.abs(xSpan) < 1e-6 || Math.abs(ySpan) < 1e-6) {
    return null;
  }

  const xTicks: NiceTick[] = [];
  const stepLon = 60;
  for (let d = -180; d <= 180; d += stepLon) {
    // Avoid duplicating ±180° relative to central meridian
    if (d === 180) continue;
    const rawLon = lon0 + d;
    const wrapped = ((rawLon + 180) % 360 + 360) % 360 - 180;
    // Project just inside the antimeridian seam for endpoints so proj4 keeps correct sign
    const safeDelta = Math.abs(d) >= 179.9 ? Math.sign(d) * 179.5 : d;
    const testLon = ((lon0 + safeDelta + 180) % 360 + 360) % 360 - 180;
    const [px] = proj.forward([testLon, 0]);
    if (!Number.isFinite(px)) continue;
    const frac = (px - x0) / xSpan;
    if (frac < -0.02 || frac > 1.02) continue;
    xTicks.push({
      frac: Math.max(0, Math.min(1, frac)),
      value: wrapped,
      label: formatLonLabel(wrapped),
    });
  }
  xTicks.sort((a, b) => a.frac - b.frac);

  const yTicks: NiceTick[] = [];
  for (const lat of [-60, -30, 0, 30, 60]) {
    const [, py] = proj.forward([lon0, lat]);
    if (!Number.isFinite(py)) continue;
    const frac = (py - y0) / ySpan;
    if (frac < 0.01 || frac > 0.99) continue;
    yTicks.push({ frac, value: lat, label: fmtLatLabel(lat) });
  }
  yTicks.sort((a, b) => a.frac - b.frac);

  if (xTicks.length < 2 || yTicks.length < 2) return null;
  return { xTicks, yTicks };
}
function fmtAxisTick(val: number, unit?: string, geoKind?: 'lon' | 'lat'): string {
  if (typeof val === 'number' && Number.isFinite(val)) {
    if (geoKind) {
      return formatGeoTick(val, geoKind === 'lat');
    }
    if (Math.abs(val) >= 10000) {
      if (Math.abs(val) >= 1e6) return `${(val / 1e6).toFixed(1)}M`;
      return `${(val / 1e3).toFixed(0)}k`;
    }
    const u = (unit ?? '').toLowerCase();
    const isDeg = u.includes('deg') || u.includes('°') || u.includes('north') || u.includes('south') || u.includes('east') || u.includes('west');
    if (isDeg) {
      if (Math.abs(val - Math.round(val)) < 1e-4) return `${Math.round(val)}°`;
      return `${val.toFixed(1)}°`;
    }
    if (!u.includes('since') && Math.abs(val - Math.round(val)) < 1e-4) {
      return `${Math.round(val)}`;
    }
  }
  return parseLoc(val, unit);
}

interface NiceTick {
  frac: number;
  label: string;
  value: number;
}

/**
 * Place nice physical depth ticks at their EXACT non-uniform layer-index positions
 * so AxisLines ticks match DataCube voxel rows AND AxisCropper slider values 1:1.
 */
function buildDepthLayerTicks(
  arr: ArrayLike<number> | undefined,
  targetCount: number,
  unit?: string,
  reverse = false,
  includeOceanUpperMarks = true
): NiceTick[] {
  if (!arr || arr.length < 2) return [];
  const u = (unit ?? '').toLowerCase();
  if (u.includes('since')) return [];
  const n = arr.length;
  const first = Number(arr[0]);
  const last = Number(arr[n - 1]);
  if (!Number.isFinite(first) || !Number.isFinite(last) || first === last) return [];
  const asc = first < last;
  const minVal = asc ? first : last;
  const maxVal = asc ? last : first;
  const span = maxVal - minVal;
  const ideal = span / Math.max(2, targetCount - 1);
  const mag = Math.pow(10, Math.floor(Math.log10(Math.max(ideal, 1e-6))));
  const norm = ideal / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const candidates: number[] = [];
  if (minVal >= 0 && minVal < step * 0.5) candidates.push(minVal);
  // Include informative upper-ocean 200m / 500m marks on non-uniform full-depth ocean grids
  if (includeOceanUpperMarks && maxVal >= 2000 && minVal < 500) {
    if (minVal < 200 && step >= 1000) candidates.push(200);
    if (step >= 1000) candidates.push(500);
  }
  const start = Math.ceil(minVal / step) * step;
  for (let val = start; val <= maxVal + step * 0.01; val += step) {
    if (!candidates.some((c) => Math.abs(c - val) < 1e-6)) candidates.push(val);
  }
  candidates.sort((a, b) => a - b);
  const out: NiceTick[] = [];
  for (const val of candidates) {
    // Binary search exact fractional index inside non-uniform depth array
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (asc ? Number(arr[mid]) < val : Number(arr[mid]) > val) lo = mid;
      else hi = mid;
    }
    const v0 = Number(arr[lo]);
    const v1 = Number(arr[hi]);
    const d = v1 - v0;
    const fIdx = Math.max(0, Math.min(1, (lo + (Math.abs(d) > 1e-12 ? (val - v0) / d : 0)) / Math.max(1, n - 1)));
    out.push({
      frac: reverse ? 1 - fIdx : fIdx,
      value: val,
      label: fmtAxisTick(val, unit),
    });
  }
  return out;
}

function buildCenteredLonTicks(centralLon: number, targetCount: number): NiceTick[] {
  const step = targetCount >= 7 ? 60 : 90;
  const out: NiceTick[] = [];
  for (let d = -180; d <= 180; d += step) {
    if (d === 180) continue;
    const frac = (d + 180) / 360;
    const wrapped = (((centralLon + d + 180) % 360) + 360) % 360 - 180;
    out.push({ frac, value: wrapped, label: formatLonLabel(wrapped) });
  }
  return out;
}

function isNonUniformArray(arr: ArrayLike<number>): boolean {
  const n = arr.length;
  if (n < 3) return false;
  const step0 = Number(arr[1]) - Number(arr[0]);
  const absStep0 = Math.abs(step0);
  if (absStep0 < 1e-12) return true;
  for (let i = 2; i < n; i++) {
    const diff = Number(arr[i]) - Number(arr[i - 1]);
    if (Math.abs(diff - step0) / absStep0 > 0.01) return true;
  }
  return false;
}

function fractionalIndexInArray(arr: ArrayLike<number>, value: number): number | null {
  const n = arr.length;
  if (n < 2) return 0;
  const first = Number(arr[0]);
  const last = Number(arr[n - 1]);
  const asc = first <= last;
  if (asc ? (value < first || value > last) : (value > first || value < last)) return null;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const mv = Number(arr[mid]);
    if (asc ? mv < value : mv > value) lo = mid;
    else hi = mid;
  }
  const v0 = Number(arr[lo]);
  const v1 = Number(arr[hi]);
  const d = v1 - v0;
  return Math.abs(d) > 1e-12 ? lo + (value - v0) / d : lo;
}

function buildNiceTicks(
  arr: ArrayLike<number> | undefined,
  targetCount: number,
  unit?: string,
  reverse = false,
  geoKind?: 'lon' | 'lat'
): NiceTick[] {
  if (!arr || arr.length < 2) return [];
  const u = (unit ?? '').toLowerCase();
  if (u.includes('since')) return [];
  const n = arr.length;
  const first = Number(arr[0]);
  const last = Number(arr[n - 1]);
  if (!Number.isFinite(first) || !Number.isFinite(last) || first === last) return [];
  const asc = first < last;
  const minVal = asc ? first : last;
  const maxVal = asc ? last : first;
  const span = maxVal - minVal;
  if (span >= 10000) {
    const out: NiceTick[] = [];
    const cnt = Math.max(2, targetCount);
    for (let i = 0; i < cnt; i++) {
      const f = i / (cnt - 1);
      const val = minVal + f * span;
      out.push({ frac: reverse ? 1 - f : f, value: val, label: fmtAxisTick(val, unit, geoKind) });
    }
    return out;
  }
  const nonUniform = isNonUniformArray(arr);
  const dx = span / Math.max(n - 1, 1);
  const minEdge = minVal - dx * 0.5;
  const maxEdge = maxVal + dx * 0.5;
  const edgeSpan = maxEdge - minEdge;
  const isDeg = Boolean(geoKind) || u.includes('deg') || u.includes('°') || u.includes('north') || u.includes('south') || u.includes('east') || u.includes('west');
  let step: number;
  if (isDeg) {
    const degSteps = [0.5, 1, 2, 5, 10, 15, 20, 30, 45, 60, 90];
    const ideal = edgeSpan / Math.max(2, targetCount - 1);
    step = degSteps.find((st) => st >= ideal * 0.85) ?? 90;
  } else {
    const ideal = edgeSpan / Math.max(2, targetCount - 1);
    const mag = Math.pow(10, Math.floor(Math.log10(Math.max(ideal, 1e-6))));
    const norm = ideal / mag;
    step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
    if (step >= 1 && span >= 4) step = Math.round(step);
  }
  const start = Math.ceil((minEdge - 1e-6) / step) * step;
  const out: NiceTick[] = [];
  for (let v = start; v <= maxEdge + 1e-6; v += step) {
    const cleanV = Math.abs(v) < 1e-9 ? 0 : Number(v.toPrecision(8));
    let visualFrac: number;
    if (nonUniform) {
      const fIdx = fractionalIndexInArray(arr, cleanV);
      if (fIdx === null) continue;
      visualFrac = Math.max(0, Math.min(1, (fIdx + 0.5) / n));
    } else {
      const rawFrac = (cleanV - minEdge) / edgeSpan;
      if (rawFrac < -0.005 || rawFrac > 1.005) continue;
      const clampedFrac = Math.max(0, Math.min(1, rawFrac));
      visualFrac = asc ? clampedFrac : 1 - clampedFrac;
    }
    out.push({ frac: reverse ? 1 - visualFrac : visualFrac, value: cleanV, label: fmtAxisTick(cleanV, unit, geoKind) });
    if (out.length > 30) break;
  }
  return out;
}

const ROT_ZERO: [number, number, number] = [0, 0, 0];
const ROT_Y_PI: [number, number, number] = [0, Math.PI, 0];
const ROT_Y_HALF_PI: [number, number, number] = [0, Math.PI / 2, 0];
const ROT_Y_NEG_HALF_PI: [number, number, number] = [0, -Math.PI / 2, 0];

const TickMark = React.memo(({ geom, mat, rotation }: { geom: LineSegmentsGeometry; mat: THREE.Line2NodeMaterial; rotation: [number, number, number] }) => {
  const obj = useMemo(() => new LineSegments2(geom, mat), [geom, mat]);
  return <primitive object={obj} rotation={rotation} />;
});

const AXIS_CONSTANTS = {
  INITIAL_RESOLUTION: 7,
  MAX_RESOLUTION: 20,
  MIN_RESOLUTION: 1,
  PC_GLOBAL_SCALE_DIVISOR: 500,
  LINE_WIDTH: 2.0,
  TICK_LENGTH_FACTOR: 0.05,
  TICK_FONT_SIZE_FACTOR: 0.05,
  TITLE_FONT_SIZE_FACTOR: 0.08,
  CONTROL_FONT_SIZE_FACTOR: 0.15,
  X_TITLE_OFFSET_FACTOR: 0.15,
  Y_TITLE_OFFSET_FACTOR: 0.325,
  Z_TITLE_OFFSET_FACTOR: 0.15,
};

const DepthAxisTicksAndTitle = ({
  depthLine,
  ticks,
  title,
  colorString,
  x0,
  x1,
  yBot,
  yTop,
  hy,
  zFront,
  zBack,
}: {
  depthLine: LineSegments2;
  ticks: NiceTick[];
  title: string;
  colorString?: string;
  x0: number;
  x1: number;
  yBot: number;
  yTop: number;
  hy: number;
  zFront: number;
  zBack: number;
}) => {
  const tickRefs = useRef<(THREE.Group | null)[]>([]);
  const tickBillboardRefs = useRef<(THREE.Group | null)[]>([]);
  const titleGroupRef = useRef<THREE.Group | null>(null);
  const titleBillboardRef = useRef<THREE.Group | null>(null);
  const titleInnerRef = useRef<THREE.Group | null>(null);
  const lastSyncRef = useRef<{ camera: THREE.Camera | null; mat: THREE.Matrix4; aspect: number }>({
    camera: null,
    mat: new THREE.Matrix4(),
    aspect: 0,
  });

  const maxTickChars = useMemo(
    () => Math.max(2, ...ticks.map((tk) => tk.label.length)),
    [ticks]
  );

  const applyCameraLayout = useMemo(() => {
    const pBot = new THREE.Vector3();
    const pTop = new THREE.Vector3();
    const boxCenter = new THREE.Vector3();
    const yMidVec = new THREE.Vector3();
    const camWorldQuat = new THREE.Quaternion();
    const parentWorldQuat = new THREE.Quaternion();
    const localQuat = new THREE.Quaternion();

    const orientBillboardToCamera = (bb: THREE.Group | null) => {
      if (!bb) return;
      if (bb.parent) {
        bb.parent.updateWorldMatrix(true, false);
        bb.parent.getWorldQuaternion(parentWorldQuat);
        localQuat.copy(parentWorldQuat).invert().multiply(camWorldQuat);
        bb.quaternion.copy(localQuat);
      } else {
        bb.quaternion.copy(camWorldQuat);
      }
    };

    return (camera: THREE.Camera, aspect: number) => {
      camera.updateMatrixWorld();
      const cache = lastSyncRef.current;
      if (
        cache.camera === camera &&
        Math.abs(cache.aspect - aspect) < 1e-4 &&
        cache.mat.equals(camera.matrixWorld)
      ) {
        return;
      }
      cache.camera = camera;
      cache.aspect = aspect;
      cache.mat.copy(camera.matrixWorld);

      camera.getWorldQuaternion(camWorldQuat);
      pBot.set(x1, yBot, zFront);
      pTop.set(x1, yTop, zFront);
      boxCenter.set((x0 + x1) * 0.5, (yBot + yTop) * 0.5, (zBack + zFront) * 0.5);
      const layout = computeDepthAxisScreenLayout({
        camera,
        aspect,
        pBot,
        pTop,
        boxCenter,
        maxTickChars,
        tickFontSize: 0.046,
        titleFontSize: 0.075,
        tickGap: 0.085,
        titleGap: 0.11,
      });

      const n = ticks.length;
      for (let i = 0; i < n; i++) {
        const g = tickRefs.current[i];
        if (!g) continue;
        const tk = ticks[i];
        const showTick = !layout.severelyForeshortened || i === 0 || i === n - 1;
        g.visible = showTick;
        if (!showTick) continue;
        const d = layout.tickCenterDist(tk.label.length);
        const yPos = -hy + tk.frac * 2 * hy;
        g.position.set(
          x1 + layout.outDirWorld.x * d,
          yPos + layout.outDirWorld.y * d,
          zFront + layout.outDirWorld.z * d
        );
        g.updateMatrixWorld(false);
        orientBillboardToCamera(tickBillboardRefs.current[i]);
        g.updateMatrixWorld(true);
      }

      if (titleGroupRef.current) {
        yMidVec.set(x1, (yBot + yTop) * 0.5, zFront);
        titleGroupRef.current.position.set(
          yMidVec.x + layout.outDirWorld.x * layout.titleCenterDist,
          yMidVec.y + layout.outDirWorld.y * layout.titleCenterDist,
          yMidVec.z + layout.outDirWorld.z * layout.titleCenterDist
        );
        titleGroupRef.current.updateMatrixWorld(false);
        orientBillboardToCamera(titleBillboardRef.current);
        if (titleInnerRef.current) {
          titleInnerRef.current.rotation.set(0, 0, layout.titleAngleRad);
        }
        titleGroupRef.current.updateMatrixWorld(true);
      }
    };
  }, [ticks, maxTickChars, x0, x1, yBot, yTop, hy, zFront, zBack]);

  // Reset layout cache when geometry/ticks change
  useEffect(() => {
    lastSyncRef.current.camera = null;
  }, [applyCameraLayout]);

  const handleBeforeCameraRender = useMemo(() => {
    const tmpSize = new THREE.Vector2();
    return (renderer: any, _scene: THREE.Scene, camera: THREE.Camera) => {
      const sz = renderer.getSize(tmpSize);
      const aspect = sz.y > 0 ? sz.x / sz.y : 1.6;
      applyCameraLayout(camera, aspect);
    };
  }, [applyCameraLayout]);

  useFrame(({ camera, size }) => {
    const aspect = size.height > 0 ? size.width / size.height : 1.6;
    applyCameraLayout(camera, aspect);
  });

  // Hook depthLine.onBeforeRender AND each CanvasText mesh so isolated export cameras
  // (PNG/SVG/MP4 360° orbit / flyover) ALWAYS face the actual rendering camera with zero mirroring!
  useEffect(() => {
    const prevHook = depthLine.onBeforeRender;
    const tmpSize = new THREE.Vector2();
    depthLine.onBeforeRender = (renderer, scene, camera, geometry, material, group) => {
      const sz = renderer.getSize(tmpSize);
      const aspect = sz.y > 0 ? sz.x / sz.y : 1.6;
      applyCameraLayout(camera, aspect);
      if (typeof prevHook === 'function') {
        prevHook.call(depthLine, renderer, scene, camera, geometry, material, group);
      }
    };
    return () => {
      depthLine.onBeforeRender = prevHook;
    };
  }, [depthLine, applyCameraLayout]);

  return (
    <>
      <primitive object={depthLine} />
      {ticks.map((tk, idx) => (
        <group
          key={`tt-${idx}`}
          ref={(el) => { tickRefs.current[idx] = el; }}
          position={[x1 + 0.14, -hy + tk.frac * 2 * hy, zFront]}
        >
          <group ref={(el) => { tickBillboardRefs.current[idx] = el; }}>
            <CanvasText
              color={colorString}
              anchorX='center'
              anchorY='middle'
              fontSize={0.046}
              onBeforeCameraRender={handleBeforeCameraRender}
            >
              {tk.label}
            </CanvasText>
          </group>
        </group>
      ))}
      <group ref={titleGroupRef} position={[x1 + 0.42, (yBot + yTop) * 0.5, zFront]}>
        <group ref={titleBillboardRef}>
          <group ref={titleInnerRef} rotation={[0, 0, Math.PI / 2]}>
            <CanvasText
              color={colorString}
              anchorX='center'
              anchorY='middle'
              fontSize={0.075}
              onBeforeCameraRender={handleBeforeCameraRender}
            >
              {title}
            </CanvasText>
          </group>
        </group>
      </group>
    </>
  );
};

const CubeAxis = ({flipX, flipY, flipDown}: {flipX: boolean, flipY: boolean, flipDown: boolean}) =>{
  const {
    axisDimArrays,
    axisDimNames,
    axisDimUnits,
    dimNames,
    dimUnits,
    dataShape,
    shape,
    borderCompatible,
    initStore,
    variable,
    mainTextures,
    remapTexture,
    revY,
  } = useGlobalStore(useShallow(s => ({
    axisDimArrays: s.axisDimArrays,
    axisDimNames: s.axisDimNames,
    axisDimUnits: s.axisDimUnits,
    dimNames: s.dimNames,
    dimUnits: s.dimUnits,
    dataShape: s.dataShape,
    shape: s.shape,
    borderCompatible: s.borderCompatible,
    initStore: s.initStore,
    variable: s.variable,
    mainTextures: s.mainTextures,
    remapTexture: s.remapTexture,
    revY: s.flipY,
  })))
  const {
    xRange,
    yRange,
    zRange,
    plotType,
    timeScale,
    animProg,
    zSlice,
    ySlice,
    xSlice,
    coarsen,
    centralLon,
    is360Deg,
    fillValue,
  } = usePlotStore(useShallow(s => ({
    xRange: s.xRange,
    yRange: s.yRange,
    zRange: s.zRange,
    plotType: s.plotType,
    timeScale: s.timeScale,
    animProg: s.animProg,
    zSlice: s.zSlice,
    ySlice: s.ySlice,
    xSlice: s.xSlice,
    coarsen: s.coarsen,
    centralLon: s.centralLon,
    is360Deg: s.is360Deg,
    fillValue: s.fillValue,
  })))
  const {analysisMode, analysisDepthRange} = useAnalysisStore(useShallow(s => ({
    analysisMode: s.analysisMode,
    analysisDepthRange: s.analysisDepthRange,
  })))
  const {hideAxis, hideAxisControls, exportAxisColor} = useImageExportStore(useShallow(s => ({
    hideAxis: s.hideAxis,
    hideAxisControls: s.hideAxisControls,
    exportAxisColor: s.exportAxisColor,
  })))
  const zh = useLanguageStore((s) => s.language === 'zh')
  const {xIdx, yIdx, zIdx} = useAxisIndices()
  const { rawYArray: geoRawYArray, xArray: geoXArray } = useGeoDimAxis()
  const isFlatReprojected = plotType === 'flat' && Boolean(remapTexture)
  const dimSlices = useMemo(()=> {
    const rawZ = axisDimArrays[zIdx] ?? [];
    const slicedZ = analysisMode && analysisDepthRange && rawZ.length > 0
      ? rawZ.slice(
          Math.max(0, Math.min(rawZ.length - 1, analysisDepthRange[0])),
          Math.max(0, Math.min(rawZ.length - 1, analysisDepthRange[1])) + 1
        )
      : rawZ.slice(zSlice[0], zSlice[1] ? zSlice[1] : undefined);
    const rawY = isFlatReprojected
      ? (axisDimArrays[yIdx]?.slice() ?? [])
      : (axisDimArrays[yIdx]?.slice(ySlice[0], ySlice[1] ? ySlice[1] : undefined) ?? []);
    const rawX = isFlatReprojected
      ? (axisDimArrays[xIdx]?.slice() ?? [])
      : (axisDimArrays[xIdx]?.slice(xSlice[0], xSlice[1] ? xSlice[1] : undefined) ?? []);
    let slices = [
      slicedZ,
      revY ? rawY.reverse() : rawY,
      rawX,
    ] 
    if (coarsen && !(analysisMode && analysisDepthRange)) {
      const {kernelDepth, kernelSize} = useZarrStore.getState()
      slices = slices.map((val, idx) => coarsenFlatArray(val, (idx === 0 ? kernelDepth : kernelSize)))
    }
    return slices
  },[revY, axisDimArrays, zSlice, ySlice, xSlice, coarsen, xIdx, yIdx, zIdx, analysisMode, analysisDepthRange, isFlatReprojected])
  const dimLengths = dimSlices.map(val => val.length)
  const [xResolution, setXResolution] = useState<number>(AXIS_CONSTANTS.INITIAL_RESOLUTION)
  const [yResolution, setYResolution] = useState<number>(AXIS_CONSTANTS.INITIAL_RESOLUTION)
  const [zResolution, setZResolution] = useState<number>(AXIS_CONSTANTS.INITIAL_RESOLUTION)
  const [timeResolution, setTimeResolution] = useState(0);
  const isTimeCompatible = axisDimUnits[zIdx]?.toLowerCase().includes('since')

  const isPC = useMemo(()=>plotType == 'point-cloud',[plotType])
  const globalScale = isPC ? dataShape[2]/AXIS_CONSTANTS.PC_GLOBAL_SCALE_DIVISOR : 1
  const [verboseTime, setVerboseTime] = useState(false)

  const depthRatio = useMemo(()=> dataShape[0]/dataShape[2]*timeScale, [timeScale, dataShape]);
  const shapeRatio = useMemo(()=>shape.y/shape.x, [shape])
  const timeRatio = useMemo(()=>Math.max(shape.z/shape.x * 2, 2),[shape]);
  const volLayout = useMemo(() => detectVolumeAxisLayout(axisDimNames[zIdx], axisDimUnits[zIdx]), [axisDimNames, axisDimUnits, zIdx]);
  const isDepthVol = plotType === 'volume' && volLayout === 'depth';
  const surfaceCoverage = useMemo(() => {
    if (!isDepthVol || !borderCompatible) return null;
    try {
      const raw = GetCurrentArray();
      return estimateSurfaceLandOceanCoverage(raw, dataShape, geoRawYArray, geoXArray, { fillValue });
    } catch {
      return null;
    }
  }, [initStore, variable, dataShape, borderCompatible, isDepthVol, geoRawYArray, geoXArray, fillValue, mainTextures]);

  const verticalDomain = useMemo(
    () =>
      detectVolumeVerticalDomain({
        dimName: dimNames[zIdx] ?? axisDimNames[zIdx],
        dimUnit: dimUnits[zIdx] ?? axisDimUnits[zIdx],
        zArray: dimSlices[0],
        landValidRatio: surfaceCoverage?.landValidRatio ?? null,
        oceanValidRatio: surfaceCoverage?.oceanValidRatio ?? null,
        varName: variable,
      }),
    [dimNames, dimUnits, axisDimNames, axisDimUnits, zIdx, dimSlices, surfaceCoverage, variable]
  );

  const flipDepthZ = useMemo(() => isDepthVol && verticalDomain.flipVerticalZ, [isDepthVol, verticalDomain.flipVerticalZ]);
  const verticalAxisTitle = useMemo(() => {
    if (!isDepthVol) return axisDimNames[zIdx];
    if (verticalDomain.domain === 'ocean_depth') {
      return axisDimNames[zIdx] || (zh ? verticalDomain.axisLabelZh : verticalDomain.axisLabelEn);
    }
    return zh ? verticalDomain.axisLabelZh : verticalDomain.axisLabelEn;
  }, [isDepthVol, verticalDomain, axisDimNames, zIdx, zh]);
  const secondaryColor = useCSSVariable('--text-plot') //replace with needed variable
  const effectiveAxisColor = exportAxisColor || secondaryColor
  const {colorHex, colorString} = useMemo(()=>{
    if (!effectiveAxisColor){return {}}
    const col = new THREE.Color(effectiveAxisColor) 
    return {colorHex: col.getHex(), colorString: `#${col.getHexString()}`}
  },[effectiveAxisColor])
  const lineMat = useMemo(()=>new THREE.Line2NodeMaterial({color: colorHex?? 0, linewidth: AXIS_CONSTANTS.LINE_WIDTH}),[colorHex])
  const tickLength = AXIS_CONSTANTS.TICK_LENGTH_FACTOR*globalScale;

  const xLine = useMemo(()=> {
    const geom = new LineSegmentsGeometry().setPositions([xRange[0]*globalScale-tickLength/2, 0, 0, xRange[1]*globalScale+tickLength/2, 0, 0]);
    return new LineSegments2(geom, lineMat)},[xRange, lineMat, globalScale])

  const yLine = useMemo(() =>{
    const geom = new LineSegmentsGeometry().setPositions([0, yRange[0]*shapeRatio*globalScale, 0, 0, yRange[1]*shapeRatio*globalScale+tickLength/2, 0]);
    return new LineSegments2(geom, lineMat)},[yRange, shapeRatio, lineMat, globalScale])

  const zLine = useMemo(()=> {
    const geom = new LineSegmentsGeometry().setPositions([0, 0, isPC ? zRange[0]*globalScale*depthRatio-tickLength/2 : (zRange[0]*timeRatio-tickLength)/2, 0, 0, isPC ? zRange[1]*globalScale*depthRatio+tickLength/2 : (zRange[1]*timeRatio+tickLength)/2]);
    return new LineSegments2(geom, lineMat)},[zRange, depthRatio, isPC, lineMat, globalScale, timeRatio])

  const tickGeom = useMemo(() => {
    return new LineSegmentsGeometry().setPositions([0, 0, 0, 0, 0, tickLength]);
  }, [tickLength]);

  useEffect(() => {
    return () => {
      lineMat.dispose();
    };
  }, [lineMat]);

  useEffect(() => {
    return () => {
      xLine.geometry.dispose();
    };
  }, [xLine]);

  useEffect(() => {
    return () => {
      yLine.geometry.dispose();
    };
  }, [yLine]);

  useEffect(() => {
    return () => {
      zLine.geometry.dispose();
    };
  }, [zLine]);

  useEffect(() => {
    return () => {
      tickGeom.dispose();
    };
  }, [tickGeom]);
  
  const xDimScale = xResolution/(xResolution-1)
  const xValDelta = 1/(xResolution-1)
  const yDimScale = yResolution/(yResolution-1)
  const yValDelta = 1/(yResolution-1)
  const zDimScale = zResolution/(zResolution-1)
  const zValDelta = 1/(zResolution-1)

  const xTitleOffset = useMemo(() => ((axisDimNames[xIdx]?.length || 0) * AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR / 2 + 0.1) * globalScale, [axisDimNames, globalScale, xIdx]);
  const yTitleOffset = useMemo(() => ((axisDimNames[yIdx]?.length || 0) * AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR / 2 + 0.1) * globalScale, [axisDimNames, globalScale, yIdx]);
  const zTitleOffset = useMemo(() => ((axisDimNames[zIdx]?.length || 0) * AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR / 2 + 0.1) * globalScale, [axisDimNames, globalScale, zIdx]);
  const timeLineX = useMemo(() => {
    const hx = shape.x / 2, hy = shape.z / 2, hz = shape.y / 2;
    const x0 = xRange[0] * hx, x1 = xRange[1] * hx;
    const yBot = (flipDepthZ ? -zRange[1] : zRange[0]) * hy;
    const zFront = -yRange[0] * hz;
    return new LineSegments2(new LineSegmentsGeometry().setPositions([x0, yBot, zFront, x1, yBot, zFront]), lineMat);
  }, [shape.x, shape.y, shape.z, xRange, yRange, zRange, flipDepthZ, lineMat]);
  const timeLineY = useMemo(() => {
    const hx = shape.x / 2, hy = shape.z / 2, hz = shape.y / 2;
    const x1 = xRange[1] * hx;
    const yBot = (flipDepthZ ? -zRange[1] : zRange[0]) * hy;
    const yTop = (flipDepthZ ? -zRange[0] : zRange[1]) * hy;
    const zFront = -yRange[0] * hz;
    return new LineSegments2(new LineSegmentsGeometry().setPositions([x1, yBot, zFront, x1, yTop, zFront]), lineMat);
  }, [shape.x, shape.y, shape.z, xRange, yRange, zRange, flipDepthZ, lineMat]);
  const timeLineZ = useMemo(() => {
    const hx = shape.x / 2, hy = shape.z / 2, hz = shape.y / 2;
    const x0 = xRange[0] * hx;
    const yBot = (flipDepthZ ? -zRange[1] : zRange[0]) * hy;
    const zFront = -yRange[0] * hz;
    const zBack = -yRange[1] * hz;
    return new LineSegments2(new LineSegmentsGeometry().setPositions([x0, yBot, zBack, x0, yBot, zFront]), lineMat);
  }, [shape.x, shape.y, shape.z, xRange, yRange, zRange, flipDepthZ, lineMat]);

  useEffect(() => {
    return () => {
      timeLineX.geometry.dispose();
      timeLineY.geometry.dispose();
      timeLineZ.geometry.dispose();
    };
  }, [timeLineX, timeLineY, timeLineZ]);

  const cubeXTicks = useMemo(() => {
    const xArr = dimSlices[2];
    const borderCompat = useGlobalStore.getState().borderCompatible;
    const xGeo = detectGeoAxisKind(axisDimNames[xIdx], axisDimUnits[xIdx], borderCompat ? 'lon' : undefined);
    let xSpan = 0;
    if (xArr && xArr.length >= 2) {
      const unwrapped = unwrapMonotonicLon(xArr).unwrapped;
      xSpan = Math.abs(unwrapped[unwrapped.length - 1] - unwrapped[0]);
    }
    const isGlobalX = (is360Deg || xSpan >= 350) && (plotType === 'volume' || plotType === 'point-cloud');
    const all = isGlobalX
      ? buildCenteredLonTicks(centralLon, xResolution)
      : buildNiceTicks(xArr, xResolution, axisDimUnits[xIdx], false, xGeo);
    const list = all.length > 0 ? all : Array.from({ length: xResolution }, (_, idx) => {
      const f = xResolution > 1 ? idx / (xResolution - 1) : 0;
      const len = dimSlices[2]?.length ?? 0;
      const safe = Math.max(0, Math.min(len - 1, Math.floor(f * Math.max(len - 1, 0))));
      const val = xArr?.[safe] ?? 0;
      return { frac: f, value: val, label: fmtAxisTick(val, axisDimUnits[xIdx], xGeo) };
    });
    const xLo = (xRange[0] + 1) / 2, xHi = (xRange[1] + 1) / 2;
    const clipped = list.filter((tk) => tk.frac >= xLo - 0.001 && tk.frac <= xHi + 0.001);
    return thinTicksByGap(clipped, Math.max(0.11, 0.13 * Math.max(0.4, xHi - xLo)));
  }, [dimSlices, is360Deg, plotType, centralLon, xResolution, axisDimNames, axisDimUnits, xIdx, xRange]);

  const cubeYTicks = useMemo(() => {
    const yArr = dimSlices[1];
    const borderCompat = useGlobalStore.getState().borderCompatible;
    const yGeo = detectGeoAxisKind(axisDimNames[yIdx], axisDimUnits[yIdx], borderCompat ? 'lat' : undefined);
    const nice = buildNiceTicks(yArr, yResolution, axisDimUnits[yIdx], false, yGeo);
    const list = nice.length > 0 ? nice : Array.from({ length: yResolution }, (_, idx) => {
      const f = yResolution > 1 ? idx / (yResolution - 1) : 0;
      const len = yArr?.length ?? 0;
      const safe = Math.max(0, Math.min(len - 1, Math.floor(f * Math.max(len - 1, 0))));
      const val = yArr?.[safe] ?? 0;
      return { frac: f, value: val, label: fmtAxisTick(val, axisDimUnits[yIdx], yGeo) };
    });
    const yLo = (yRange[0] + 1) / 2, yHi = (yRange[1] + 1) / 2;
    const clipped = list.filter((tk) => tk.frac >= yLo - 0.001 && tk.frac <= yHi + 0.001);
    return thinTicksByGap(clipped, Math.max(0.10, 0.12 * Math.max(0.4, yHi - yLo)));
  }, [dimSlices, yResolution, axisDimNames, axisDimUnits, yIdx, yRange]);

  const depthZTicks = useMemo(() => {
    const all = buildDepthLayerTicks(
      dimSlices[0],
      zResolution,
      axisDimUnits[zIdx],
      flipDepthZ,
      verticalDomain.domain === 'ocean_depth'
    );
    const zLo = (zRange[0] + 1) / 2, zHi = (zRange[1] + 1) / 2;
    const filtered = all.filter((tk) => {
      const idxF = flipDepthZ ? 1 - tk.frac : tk.frac;
      return idxF >= zLo - 0.001 && idxF <= zHi + 0.001;
    });
    return thinTicksByGap(filtered.length > 0 ? filtered : all, 0.085);
  }, [dimSlices, zResolution, axisDimUnits, zIdx, flipDepthZ, zRange, verticalDomain.domain]);

  const cubeZTicks = useMemo(() => {
    const zArr = dimSlices[0];
    const len = zArr?.length ?? 0;
    const nice = buildNiceTicks(zArr, zResolution, axisDimUnits[zIdx], flipDepthZ);
    const list = nice.length > 0 ? nice : Array.from({ length: zResolution }, (_, idx) => {
      const f = zResolution > 1 ? idx / (zResolution - 1) : 0;
      const rawV = flipDepthZ
        ? (zArr?.[Math.max(0, Math.min(len - 1, (len - 1) - Math.round((len - 1) * f)))] ?? 0)
        : (zArr?.[len > 0 ? (Math.floor((len - 1) * f) + Math.floor(len * animProg)) % len : 0] ?? 0);
      return { frac: f, value: rawV, label: parseLoc(rawV, axisDimUnits[zIdx], verboseTime, timeResolution) };
    });
    const zLo = (zRange[0] + 1) / 2, zHi = (zRange[1] + 1) / 2;
    return list.filter((tk) => tk.frac >= zLo - 0.001 && tk.frac <= zHi + 0.001);
  }, [dimSlices, zResolution, axisDimUnits, zIdx, flipDepthZ, animProg, verboseTime, timeResolution, zRange]);

  // Dedicated upright Z-up depth cube axes matching the bottom-left triad:
  // X = lon (bottom-front, left→right), Y = lat (bottom-left, front→back), Z = depth (vertical, shallow top → deep bottom)
  // Time volume uses the unrotated CubeAxis below: X = lon, Y = time (front→back), Z = lat (vertical)
  if (isDepthVol) {
    const hx = shape.x / 2;
    const hy = shape.z / 2;
    const hz = shape.y / 2;
    const x0 = xRange[0] * hx, x1 = xRange[1] * hx;
    const yBot = (flipDepthZ ? -zRange[1] : zRange[0]) * hy;
    const yTop = (flipDepthZ ? -zRange[0] : zRange[1]) * hy;
    const zFront = -yRange[0] * hz;
    const zBack = -yRange[1] * hz;
    return (
      <group visible={!hideAxis}>
        {/* X = Longitude (bottom-front, centered at centralLon for global depth volumes!) */}
        <primitive object={timeLineX} />
        {cubeXTicks.map((tk, idx) => (
          <group key={`tx-${idx}`} position={[-hx + tk.frac * 2 * hx, yBot, zFront]}>
            <CanvasText color={colorString} anchorX='center' anchorY='top' fontSize={0.048} rotation={[-Math.PI / 2, 0, 0]} position={[0, 0, 0.07]} keepUpright>
              {tk.label}
            </CanvasText>
          </group>
        ))}
        <CanvasText color={colorString} anchorX='center' anchorY='top' fontSize={0.075} rotation={[-Math.PI / 2, 0, 0]} position={[(x0 + x1) / 2, yBot, zFront + 0.21]} keepUpright>
          {axisDimNames[xIdx]}
        </CanvasText>

        {/* Z = Vertical axis (ocean depth / atmospheric height / pressure; screen-perpendicular camera-adaptive layout) */}
        <DepthAxisTicksAndTitle
          depthLine={timeLineY}
          ticks={depthZTicks}
          title={verticalAxisTitle}
          colorString={colorString}
          x0={x0}
          x1={x1}
          yBot={yBot}
          yTop={yTop}
          hy={hy}
          zFront={zFront}
          zBack={zBack}
        />

        {/* Y = Latitude (bottom-left front +hz = south -> back -hz = north) */}
        <primitive object={timeLineZ} />
        {cubeYTicks.map((tk, idx) => (
          <group key={`tz-${idx}`} position={[x0, yBot, hz - tk.frac * 2 * hz]}>
            <CanvasText color={colorString} anchorX='right' anchorY='top' fontSize={0.046} rotation={[-Math.PI / 2, 0, 0]} position={[-0.08, 0, 0]} keepUpright>
              {tk.label}
            </CanvasText>
          </group>
        ))}
        <CanvasText color={colorString} anchorX='center' anchorY='top' fontSize={0.075} rotation={[-Math.PI / 2, 0, -Math.PI / 2]} position={[x0 - 0.30, yBot, (zBack + zFront) / 2]} keepUpright>
          {axisDimNames[yIdx]}
        </CanvasText>
      </group>
    );
  }

  return (
    <group visible={plotType != 'sphere' && plotType != 'flat' && !hideAxis}>
    {/* Horizontal Group */}
    <group position={[0, isPC ? shapeRatio*globalScale*yRange[0] : shapeRatio*yRange[0], 0]}  >
      {/* X Group */}
      <group position={[0, 0, flipX ? isPC ? zRange[0]*depthRatio*(globalScale)-tickLength/2 : (zRange[0]*timeRatio-tickLength)/2 : isPC ? zRange[1] * (globalScale) * depthRatio +tickLength/2 : (zRange[1]*timeRatio+tickLength)/2]} rotation={[flipDown ? flipX ? -Math.PI/2 : Math.PI/2 : 0, 0, 0]}> 
        <primitive key={'xLine'} object={xLine} />
        {cubeXTicks.map((tk, idx, arr) => (
          <group key={`xGroup_${idx}`} position={[isPC ? -globalScale + tk.frac * 2 * globalScale : -1 + tk.frac * 2, 0, 0]}>
            <TickMark geom={tickGeom} mat={lineMat} rotation={flipX ? ROT_Y_PI : ROT_ZERO} />
            <CanvasText
              key={`textX_${idx}`}
              color={colorString}
              anchorX={idx == 0 ? (flipX ? 'right' : 'left') : idx == arr.length - 1 ? (flipX ? 'left' : 'right') : 'center'}
              anchorY={'top'}
              fontSize={AXIS_CONSTANTS.TICK_FONT_SIZE_FACTOR*globalScale}
              rotation={[-Math.PI/2, 0, flipX ? Math.PI : 0]}
              position={[0, 0, flipX ? -AXIS_CONSTANTS.TICK_LENGTH_FACTOR*globalScale : AXIS_CONSTANTS.TICK_LENGTH_FACTOR*globalScale]}
            >{tk.label}</CanvasText>
          </group>
        ))}
        <group rotation={[-Math.PI/2, 0, flipX ? Math.PI : 0]} position={[(xRange[0]+xRange[1])/2*globalScale, 0, flipX ? -AXIS_CONSTANTS.X_TITLE_OFFSET_FACTOR*globalScale : AXIS_CONSTANTS.X_TITLE_OFFSET_FACTOR*globalScale]}>
          <CanvasText 
            key={'xTitle'}
            anchorX={'center'}
            anchorY={'top'} 
            fontSize={AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR*globalScale} 
            color={colorString}
          >{axisDimNames[xIdx]}</CanvasText>
          <group visible={!hideAxisControls}>
            {xResolution < AXIS_CONSTANTS.MAX_RESOLUTION &&
            <CanvasText 
              key={'xAdd'}
              anchorX={'center'}
              anchorY={'middle'} 
              fontSize={0.15*globalScale} 
              color={colorString}
              position={[xTitleOffset, -AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR * globalScale / 2, 0]}
              onClick={e=>setXResolution(x=> Math.min(x+1,AXIS_CONSTANTS.MAX_RESOLUTION))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >
              +
            </CanvasText>}
            { xResolution > AXIS_CONSTANTS.MIN_RESOLUTION &&
            <CanvasText 
              key={'xSub'}
              anchorX={'center'}
              anchorY={'middle'} 
              fontSize={0.15*globalScale} 
              color={colorString}
              position={[-xTitleOffset, -AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR * globalScale / 2, 0]}
              onClick={e=>setXResolution(x=> Math.max(x-1,AXIS_CONSTANTS.MIN_RESOLUTION))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >
              -
            </CanvasText>}
          </group>
        </group>
      </group>
      {/* Z Group */}
      <group position={[flipY ? xRange[1]*globalScale + tickLength/2: xRange[0]*globalScale - tickLength/2, 0, 0]} rotation={[0, 0, flipDown ? flipY ? -Math.PI/2 : Math.PI/2 : 0]}>
        <primitive key={'zLine'} object={zLine} />
        {cubeZTicks.map((tk, idx, arr) => (
          <group key={`zGroup_${idx}`} position={[0, 0, isPC ? -depthRatio*globalScale + tk.frac*2*depthRatio*globalScale : -0.5*timeRatio + tk.frac*timeRatio]}>
            <TickMark geom={tickGeom} mat={lineMat} rotation={flipY ? ROT_Y_HALF_PI : ROT_Y_NEG_HALF_PI} />
            <CanvasText
              key={`textY_${idx}`}
              anchorX={idx == 0 ? (flipY ? 'right' : 'left') : idx == arr.length-1 ? (flipY ? 'left' : 'right') : 'center'}
              anchorY={'top'}
              fontSize={AXIS_CONSTANTS.TICK_FONT_SIZE_FACTOR*globalScale*0.8}
              color={colorString}
              rotation={[-Math.PI/2, 0, flipY ? Math.PI/2 : -Math.PI/2]}
              position={[flipY ? AXIS_CONSTANTS.TICK_LENGTH_FACTOR*globalScale : -AXIS_CONSTANTS.TICK_LENGTH_FACTOR*globalScale, 0, 0]}
            >{tk.label}</CanvasText>
          </group>
        ))}
        <group rotation={[-Math.PI/2, 0, flipY ? Math.PI/2 : -Math.PI/2]} position={[flipY ? AXIS_CONSTANTS.Z_TITLE_OFFSET_FACTOR*globalScale : -AXIS_CONSTANTS.Z_TITLE_OFFSET_FACTOR*globalScale, 0, isPC ? (zRange[0]+zRange[1])/2*depthRatio*(globalScale) : (zRange[0]+zRange[1])/2*depthRatio]}>
          <CanvasText 
            key={'zTitle'}
            anchorX={'center'}
            anchorY={'top'} 
            fontSize={AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR*globalScale} 
            color={colorString}
          >{axisDimNames[zIdx]}</CanvasText>
          
          <group visible={!hideAxisControls}>
            {zResolution < AXIS_CONSTANTS.MAX_RESOLUTION &&
            <CanvasText 
              key={'zAdd'}
              anchorX={'center'}
              anchorY={'middle'} 
              fontSize={0.15*globalScale} 
              color={colorString}
              position={[zTitleOffset, -AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR * globalScale / 2, 0]}
              onClick={e=>setZResolution(x=> Math.min(x+1,AXIS_CONSTANTS.MAX_RESOLUTION))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >
              +
            </CanvasText>}
            {zResolution > AXIS_CONSTANTS.MIN_RESOLUTION &&
            <CanvasText 
              key={'zSub'}
              anchorX={'center'}
              anchorY={'middle'} 
              fontSize={0.15*globalScale} 
              color={colorString}
              position={[-zTitleOffset, -AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR * globalScale / 2, 0]}
              onClick={e=>setZResolution(x=> Math.max(x-1,AXIS_CONSTANTS.MIN_RESOLUTION))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >
              -
            </CanvasText>}
            {isTimeCompatible &&
            <>
            <CanvasText 
              visible={timeResolution < 3}
              key={'zUpRes'}
              anchorX={'center'}
              anchorY={'top'} 
              fontSize={AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR*globalScale} 
              position={[zTitleOffset*0.5, -AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR * globalScale *2, 0]}
              color={colorString}
              onClick={e=>setTimeResolution(x=> Math.min(x+1,3))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >⇒</CanvasText>
            <CanvasText 
              key={'zVerbose'}
              anchorX={'center'}
              anchorY={'top'} 
              fontSize={AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR*globalScale*0.66} 
              position={[0, -AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR * globalScale*1.33 , 0]}
              color={colorString}
              onClick={() => setVerboseTime(x => !x)}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >① ⮀ Ⓐ</CanvasText>
            <CanvasText 
              visible={timeResolution > 0}
              key={'zDownRes'}
              anchorX={'center'}
              anchorY={'top'} 
              fontSize={AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR*globalScale} 
              position={[-zTitleOffset*0.5, -AXIS_CONSTANTS.TITLE_FONT_SIZE_FACTOR * globalScale*2, 0]}
              color={colorString}
              onClick={e=>setTimeResolution(x=> Math.max(x-1,0))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >⇐</CanvasText>
            </>}
          </group>
        </group>
      </group>
    </group>
    {/* Vertical Group */}
    <group position={[flipY ? xRange[0]*globalScale - tickLength/2 : xRange[1]*globalScale + tickLength/2, 0, flipX ? isPC ? zRange[0]*depthRatio*(globalScale) - tickLength/2 : (zRange[0]*timeRatio - tickLength)/2 : isPC ? zRange[1]*depthRatio*(globalScale) + tickLength/2 : (zRange[1]*timeRatio +tickLength)/2]}> 
      <primitive key={'yLine'} object={yLine} />
      {cubeYTicks.map((tk, idx) => (
          <group key={`yGroup_${idx}`} position={[0, isPC ? (-shapeRatio*globalScale + tk.frac*2*shapeRatio*globalScale) : -shapeRatio + tk.frac*2*shapeRatio, 0]}>
            <TickMark geom={tickGeom} mat={lineMat} rotation={flipY ? ROT_Y_NEG_HALF_PI : ROT_Y_HALF_PI} />
            <CanvasText
              key={`text_${idx}`}
              anchorX={flipY ? flipX ? 'left' : 'right' : flipX ? 'right' : 'left'}
              anchorY={'middle'}
              fontSize={0.05*globalScale}
              color={colorString}
              rotation={[0, flipX ? Math.PI : 0, 0]}
              position={[flipY ? -0.07*globalScale : 0.07*globalScale, 0, 0]}
            >{tk.label}</CanvasText>
          </group>
        ))}
        <group rotation={[0, flipX ? Math.PI : 0 , 0]} position={[flipY ? -0.32*globalScale : 0.32*globalScale, (yRange[0]+yRange[1])/2*shapeRatio*globalScale, 0]}>
          <CanvasText 
            key={'yTitle'}
            anchorX={'center'}
            anchorY={'middle'} 
            fontSize={0.08*globalScale} 
            color={colorString}
            rotation={[0, 0, Math.PI / 2]}
          >
            {axisDimNames[yIdx]}
          </CanvasText>

          <group visible={!hideAxisControls}>
            {yResolution < AXIS_CONSTANTS.MAX_RESOLUTION &&
            <CanvasText 
              key={'zAdd'}
              anchorX={'center'}
              anchorY={'middle'} 
              fontSize={AXIS_CONSTANTS.CONTROL_FONT_SIZE_FACTOR*globalScale} 
              color={colorString}
              position={[0, yTitleOffset, 0]}
              onClick={e=>setYResolution(x=> Math.min(x+1,AXIS_CONSTANTS.MAX_RESOLUTION))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >
              +
            </CanvasText>
          }
          {yResolution > AXIS_CONSTANTS.MIN_RESOLUTION &&
            <CanvasText 
              key={'zSub'}
              anchorX={'center'}
              anchorY={'middle'}
              rotation={[0, 0, Math.PI / 2]}
              fontSize={AXIS_CONSTANTS.CONTROL_FONT_SIZE_FACTOR*globalScale} 
              color={colorString}
              position={[0, -yTitleOffset, 0]}
              onClick={e=>setYResolution(x=> Math.max(x-1,AXIS_CONSTANTS.MIN_RESOLUTION))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >
              -
            </CanvasText>
          }
        </group>
      </group>
    </group>

  </group>
  )
}

const FLAT_AXIS_CONSTANTS = {
  INITIAL_RESOLUTION: 7,
  MAX_RESOLUTION: 20,
  MIN_RESOLUTION: 1,
  LINE_WIDTH: 1.0,
  TICK_LENGTH: 0.028,
  TICK_FONT_SIZE: 0.046,
  TITLE_FONT_SIZE: 0.066,
  CONTROL_FONT_SIZE: 0.11,
  X_TITLE_OFFSET: 0.175,
  Y_TITLE_OFFSET: 0.34,
};

const FlatAxis = () =>{
  const {axisDimArrays, axisDimNames, axisDimUnits} = useGlobalStore(useShallow(s => ({
    axisDimArrays: s.axisDimArrays,
    axisDimNames: s.axisDimNames,
    axisDimUnits: s.axisDimUnits,
  })))
  const {plotType, rotateFlat, destCRS, nativeCRS} = usePlotStore(useShallow(s => ({
    plotType: s.plotType,
    rotateFlat: s.rotateFlat,
    destCRS: s.destCRS,
    nativeCRS: s.nativeCRS,
  })))
  const {hideAxis, hideAxisControls} = useImageExportStore(useShallow(s => ({
    hideAxis: s.hideAxis,
    hideAxisControls: s.hideAxisControls,
  })))
  const {analysisMode, analysisDim:axis} = useAnalysisStore(useShallow(s => ({
    analysisMode: s.analysisMode,
    analysisDim: s.analysisDim,
  })))

  const originallyFlat = axisDimArrays.length == 2;
  const {xIdx, yIdx, zIdx} = useAxisIndices()
  const {xArray, yArray, zArray} = useDimAxis()
  const dimSlices = useMemo(()=> {
    return originallyFlat ? 
    [yArray, xArray] : [zArray, yArray, xArray]
  },[xArray, yArray, zArray])

  const dimLengths = useMemo(()=>{
    if (analysisMode && !originallyFlat){
      return dimSlices.map((val) => val.length)
        .filter((_val, idx )=> idx != axis)
    }else{
      return dimSlices.map((val) => val.length)
    }
  },[axis, dimSlices, analysisMode, originallyFlat])

  const swap = useMemo(() => (analysisMode && axis == 2 && !originallyFlat),[axis, analysisMode]) // This is for the horrible case when users plot along the horizontal dimension i.e; Longitude. Everything swaps
  const widthIdx = swap ? dimLengths.length-2 : dimLengths.length-1
  const heightIdx = swap ? dimLengths.length-1 : dimLengths.length-2

  const [xResolution, setXResolution] = useState<number>(FLAT_AXIS_CONSTANTS.INITIAL_RESOLUTION)
  const [yResolution, setYResolution] = useState<number>(FLAT_AXIS_CONSTANTS.INITIAL_RESOLUTION)

  const { axisArrays, axisUnits, axisNames } = useMemo(() => {
    if (originallyFlat) {
      return {
        axisArrays: dimSlices,
        axisUnits: [axisDimUnits[yIdx], axisDimUnits[xIdx]],
        axisNames: [axisDimNames[yIdx], axisDimNames[xIdx]],
      };
    }

    const baseUnits = [axisDimUnits[zIdx], axisDimUnits[yIdx], axisDimUnits[xIdx]];
    const baseNames = [axisDimNames[zIdx], axisDimNames[yIdx], axisDimNames[xIdx]];

    const isAxisReduced = analysisMode && axis !== null && axis !== undefined;
    if (isAxisReduced) {
      return {
        axisArrays: dimSlices.filter((_val, idx) => idx != axis),
        axisUnits: baseUnits.filter((_val, idx) => idx != axis),
        axisNames: baseNames.filter((_val, idx) => idx != axis),
      };
    } else {
      return {
        axisArrays: dimSlices,
        axisUnits: baseUnits,
        axisNames: baseNames,
      };
    }
  }, [analysisMode, axisDimArrays, axisDimUnits, axisDimNames, dimSlices, originallyFlat, axis, xIdx, yIdx, zIdx]);
  const shapeRatio = useMemo(()=>{
    if(analysisMode && axis == 2){
      return dimLengths[heightIdx]/dimLengths[widthIdx]
    }else{
      return dimLengths[heightIdx]/dimLengths[widthIdx]
    }
  }, [dimLengths, analysisMode, axis])

  const secondaryColor = useCSSVariable('--text-plot') //replace with needed variable
   const {colorHex, colorString} = useMemo(()=>{
    if (!secondaryColor){return {}}
    const col = new THREE.Color(secondaryColor) 
    return {colorHex: col.getHex(), colorString: `#${col.getHexString()}`}
  },[secondaryColor])

  const lineMat = useMemo(()=>new THREE.Line2NodeMaterial({color: colorHex ? colorHex : 0, linewidth: FLAT_AXIS_CONSTANTS.LINE_WIDTH, transparent: true, opacity: 0.42}),[colorHex])
  const tickColor = useMemo(() => {
    if (!colorString) return colorString;
    const isLight = colorHex === 0 || (colorHex !== undefined && ((colorHex >> 16) & 255) < 80);
    return isLight ? '#475569' : '#cbd5e1';
  }, [colorString, colorHex]);
  const isAxisReduced = analysisMode && axis !== null && axis !== undefined;
  const geoProjTicks = useMemo(
    () => (isAxisReduced ? null : buildProjectedGeoTicks(destCRS, nativeCRS, axisArrays[widthIdx], axisArrays[heightIdx])),
    [isAxisReduced, destCRS, nativeCRS, axisArrays, widthIdx, heightIdx]
  );
  const useGeoProjTicks = Boolean(geoProjTicks);
  const tickLength = FLAT_AXIS_CONSTANTS.TICK_LENGTH;
  const xLine = useMemo(()=> {
    const geom = new LineSegmentsGeometry().setPositions( [(-1/(swap ? shapeRatio : 1)-tickLength/2), 0, 0, (1/(swap ? shapeRatio : 1)+tickLength/2), 0, 0]);
    return new LineSegments2(geom, lineMat)},[lineMat, swap, shapeRatio])

  const yLine = useMemo(() =>{
    const geom = new LineSegmentsGeometry().setPositions([0, -(swap ? 1 : shapeRatio)-tickLength/2, 0, 0, (swap ? 1 : shapeRatio)+tickLength/2, 0]);
    return new LineSegments2(geom, lineMat)},[shapeRatio, lineMat, swap])
  
  const tickGeom = useMemo(() => {
    return new LineSegmentsGeometry().setPositions([0, 0, 0, 0, 0, FLAT_AXIS_CONSTANTS.TICK_LENGTH]);
  }, []);

  useEffect(() => {
    return () => {
      lineMat.dispose();
    };
  }, [lineMat]);

  useEffect(() => {
    return () => {
      xLine.geometry.dispose();
    };
  }, [xLine]);

  useEffect(() => {
    return () => {
      yLine.geometry.dispose();
    };
  }, [yLine]);

  useEffect(() => {
    return () => {
      tickGeom.dispose();
    };
  }, [tickGeom]);
  const xDimScale = xResolution/(xResolution-1)
  const xValDelta = 1/(xResolution-1)
  const yDimScale = yResolution/(yResolution-1)
  const yValDelta = 1/(yResolution-1)

  const xTitleOffset = useMemo(() => ((axisNames[widthIdx]?.length || 0) * FLAT_AXIS_CONSTANTS.TITLE_FONT_SIZE / 2 + 0.1), [axisNames, widthIdx]);
  const yTitleOffset = useMemo(() => ((axisNames[heightIdx]?.length || 0) * FLAT_AXIS_CONSTANTS.TITLE_FONT_SIZE / 2 + 0.1), [axisNames, heightIdx]);

  const flatXTicks = useMemo(() => {
    if (geoProjTicks?.xTicks) return thinTicksByGap(geoProjTicks.xTicks, 0.11);
    const arr = axisArrays[widthIdx];
    const borderCompat = useGlobalStore.getState().borderCompatible;
    const xGeo = !isAxisReduced
      ? detectGeoAxisKind(axisNames[widthIdx], axisUnits[widthIdx], borderCompat && !swap ? 'lon' : undefined)
      : detectGeoAxisKind(axisNames[widthIdx], axisUnits[widthIdx]);
    const nice = buildNiceTicks(arr, xResolution, axisUnits[widthIdx], false, xGeo);
    if (nice.length > 0) return thinTicksByGap(nice, 0.11);
    const len = arr?.length ?? 0;
    const fallback = Array.from({ length: xResolution }, (_, idx) => {
      const f = xResolution > 1 ? idx / (xResolution - 1) : 0;
      const val = arr?.[Math.round(f * Math.max(len - 1, 0))] ?? 0;
      return { frac: f, value: val, label: fmtAxisTick(val, axisUnits[widthIdx], xGeo) };
    });
    return thinTicksByGap(fallback, 0.11);
  }, [geoProjTicks, axisArrays, axisNames, widthIdx, xResolution, axisUnits, isAxisReduced, swap]);

  const flatYTicks = useMemo(() => {
    if (geoProjTicks?.yTicks) return thinTicksByGap(geoProjTicks.yTicks, 0.10);
    const arr = axisArrays[heightIdx];
    const borderCompat = useGlobalStore.getState().borderCompatible;
    const yGeo = !isAxisReduced
      ? detectGeoAxisKind(axisNames[heightIdx], axisUnits[heightIdx], borderCompat && !swap ? 'lat' : undefined)
      : detectGeoAxisKind(axisNames[heightIdx], axisUnits[heightIdx]);
    const nice = buildNiceTicks(arr, yResolution, axisUnits[heightIdx], false, yGeo);
    if (nice.length > 0) return thinTicksByGap(nice, 0.10);
    const len = arr?.length ?? 0;
    const fallback = Array.from({ length: yResolution }, (_, idx) => {
      const f = yResolution > 1 ? idx / (yResolution - 1) : 0;
      const val = arr?.[Math.round(f * Math.max(len - 1, 0))] ?? 0;
      return { frac: f, value: val, label: fmtAxisTick(val, axisUnits[heightIdx], yGeo) };
    });
    return thinTicksByGap(fallback, 0.10);
  }, [geoProjTicks, axisArrays, axisNames, heightIdx, yResolution, axisUnits, isAxisReduced, swap]);

  return (
    <group 
      visible={plotType == 'flat' && !hideAxis} 
      rotation={[rotateFlat ? -Math.PI/2 : 0, 0, 0]}
    >
      {/* X Group */}
      <group position={[0, -(swap ? 1 :  shapeRatio)-tickLength/2, 0]} rotation={[ Math.PI/2, 0, 0]}> 
        <primitive key={'xLine'} object={xLine} />
        {flatXTicks.map((tk, idx) => (
          <group key={`xGroup_${idx}`} position={[-(swap ? 1/shapeRatio : 1) + tk.frac * 2 * (swap ? 1/shapeRatio : 1), 0, 0]}>
            <TickMark geom={tickGeom} mat={lineMat} rotation={ROT_ZERO} />
            <CanvasText
              key={`textX_${idx}`}
              anchorX={'center'}
              anchorY={'top'}
              fontSize={FLAT_AXIS_CONSTANTS.TICK_FONT_SIZE}
              color={tickColor}
              rotation={[-Math.PI/2, 0, 0]}
              position={[0, 0, FLAT_AXIS_CONSTANTS.TICK_LENGTH * 1.45]}
            >{tk.label}</CanvasText>
          </group>
        ))}
        {!useGeoProjTicks && (
        <group rotation={[-Math.PI/2, 0, 0]} position={[0, 0, FLAT_AXIS_CONSTANTS.X_TITLE_OFFSET]}>
          <CanvasText 
            key={'xTitle'}
            anchorX={'center'}
            anchorY={'top'} 
            fontSize={FLAT_AXIS_CONSTANTS.TITLE_FONT_SIZE} 
            color={colorString}
          >{axisNames[widthIdx]}</CanvasText>
          <group visible={!hideAxisControls}>
            {xResolution < FLAT_AXIS_CONSTANTS.MAX_RESOLUTION &&
            <CanvasText 
              key={'xAdd'}
              anchorX={'center'}
              anchorY={'middle'} 
              fontSize={0.125} 
              color={colorString}
              position={[xTitleOffset, -0.05, 0]}
              onClick={e=>setXResolution(x=> Math.min(x+1,FLAT_AXIS_CONSTANTS.MAX_RESOLUTION))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >
              +
            </CanvasText>}
            { xResolution > FLAT_AXIS_CONSTANTS.MIN_RESOLUTION &&
            <CanvasText 
              key={'xSub'}
              anchorX={'center'}
              anchorY={'middle'} 
              fontSize={0.125} 
              color={colorString}
              position={[-xTitleOffset, -0.05, 0]}
              onClick={e=>setXResolution(x=> Math.max(x-1,FLAT_AXIS_CONSTANTS.MIN_RESOLUTION))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >
              -
            </CanvasText>}
          </group>
        </group>
        )}
      </group>
    {/* Vertical Group */}
    <group position={[-(swap ? 1/shapeRatio : 1 )- tickLength/2, 0, 0]}> 
      <primitive key={'yLine'} object={yLine} />
      {flatYTicks.map((tk, idx) => (
          <group key={`yGroup_${idx}`} position={[0, -(swap ? 1 : shapeRatio) + tk.frac * 2 * (swap ? 1 : shapeRatio), 0]} rotation={[0, 0, Math.PI]}>
            <TickMark geom={tickGeom} mat={lineMat} rotation={ROT_Y_HALF_PI} />
            <CanvasText
              key={`text_${idx}`}
              anchorX={'right'}
              anchorY={'middle'}
              fontSize={FLAT_AXIS_CONSTANTS.TICK_FONT_SIZE}
              color={tickColor}
              rotation={[0, 0, -Math.PI]}
              position={[FLAT_AXIS_CONSTANTS.TICK_LENGTH * 1.9, 0, 0]}
            >{tk.label}</CanvasText>
          </group>
        ))}
        {!useGeoProjTicks && (
        <group rotation={[0, 0, 0]} position={[-FLAT_AXIS_CONSTANTS.Y_TITLE_OFFSET, 0, 0]}>
          <CanvasText 
            key={'yTitle'}
            anchorX={'center'}
            anchorY={'middle'} 
            rotation={[0, 0, Math.PI/2]}
            fontSize={FLAT_AXIS_CONSTANTS.TITLE_FONT_SIZE}
            color={colorString}
          >{axisNames[heightIdx]}</CanvasText>
          <group visible={!hideAxisControls}>
            {yResolution < FLAT_AXIS_CONSTANTS.MAX_RESOLUTION &&
            <CanvasText 
              key={'zAdd'}
              anchorX={'center'}
              anchorY={'middle'} 
              fontSize={0.125} 
              color={colorString}
              position={[ 0.0, yTitleOffset, 0]}
              onClick={e=>setYResolution(x=> Math.min(x+1,FLAT_AXIS_CONSTANTS.MAX_RESOLUTION))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >
              +
            </CanvasText>}
            {yResolution > FLAT_AXIS_CONSTANTS.MIN_RESOLUTION &&
            <CanvasText 
              key={'zSub'}
              anchorX={'center'}
              anchorY={'middle'} 
              fontSize={0.125} 
              color={colorString}
              material-depthTest={false}
              position={[0.0, -yTitleOffset, 0]}
              onClick={e=>setYResolution(x=> Math.max(x-1,FLAT_AXIS_CONSTANTS.MIN_RESOLUTION))}
              onPointerEnter={e=>document.body.style.cursor = 'pointer'}
              onPointerLeave={e=>document.body.style.cursor = 'default'}
            >
              -
            </CanvasText>}
          </group>
        </group>
        )}
    </group>
    </group>
  )
}


export const AxisLines = () => {
  const [flipX, setFlipX] = useState<boolean>(false)
  const [flipY, setFlipY] = useState<boolean>(false)
  const [flipDown, setFlipDown] = useState<boolean>(false)

  const isFlat = useGlobalStore((s) => s.isFlat)
  const plotType = usePlotStore((s) => s.plotType)
  useFrame(({camera})=>{
      if (plotType === 'sphere' || isFlat || plotType === 'flat') return;
      const shouldFlipX = Math.abs(camera.rotation.z) > Math.PI / 2
      if (flipX !== shouldFlipX) {
        setFlipX(shouldFlipX);
      }

      const shouldFlipY =
        (camera.rotation.z > 0 && camera.rotation.x < 0) ||
        (camera.rotation.z <= 0 && camera.rotation.x > 0) 
      if (flipY !== shouldFlipY){
        setFlipY(shouldFlipY);
      } 
      const shouldFlipDown = camera.rotation.x > 0 || camera.position.y <= 0;
      if (flipDown !== shouldFlipDown){
        setFlipDown(shouldFlipDown)
      }
      
  })
  const cond = isFlat || plotType == "flat"
  return (
    <>
    {!cond && <CubeAxis flipX={flipX} flipY={flipY} flipDown={flipDown} />}
    {cond && <FlatAxis />}
    </>
  )
}
