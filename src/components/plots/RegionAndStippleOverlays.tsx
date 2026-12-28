"use client";

import React, { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { useThree } from "@react-three/fiber";
import proj4 from "proj4";
import { useShallow } from "zustand/shallow";
import { usePlotStore, type CustomRegionBox, type QcOutlierMarker } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { useAxisIndices, useDimAxis, useGeoDimAxis } from "@/hooks";
import {
  DEFAULT_NATIVE_CRS,
  PROJECTION_PRESETS,
  computeVolumeLonShift,
  detectPresetId,
} from "@/data/geo/projectionPresets";
import { isUniformStep, unwrapMonotonicLon } from "@/gpu/textures/ProjectionTexture";
import {
  detectVolumeAxisLayout,
  detectVolumeVerticalDomain,
  estimateSurfaceLandOceanCoverage,
} from "@/lib/axisOrientation";
import { GetCurrentArray } from "@/lib/helpers";
import { buildGridBasinMask } from "@/lib/oceanBasins";
import { safeInvalidate } from "@/lib/safeInvalidate";

export interface OverlayProjectionContext {
  plotType: string;
  shape: { x: number; y: number; z: number };
  borderCompatible: boolean;
  xBounds: [number, number];
  yBounds: [number, number];
  unwrappedX: number[] | null;
  yArrayAsc: ArrayLike<number> | null;
  nonUniformY: boolean;
  globalLon: boolean;
  useProjected: boolean;
  projForward?: ((pt: [number, number]) => [number, number]) | null;
  polarHemisphere?: "north" | "south";
  isDepthVolume: boolean;
  flipDepthZ: boolean;
  lonShift: number;
  xRange: [number, number];
  yRange: [number, number];
  zRange: [number, number];
  /** Active Z-layer count for 3D depth positioning of QC markers in Volume mode */
  nz?: number;
  /** Active Z coordinate array for physical-depth fallback positioning */
  zArray?: ArrayLike<number> | null;
  /** True when FlatMap extrusion (FlatBlocks) is active */
  displaceFaces?: boolean;
  /** Extrusion displacement scale (matches u.displacement) */
  displacement?: number;
  /** Normalized volume transfer value clip [0, 1] */
  valueRange?: [number, number];
}

export interface ProjectedOverlayPoint {
  position: [number, number, number];
  quaternion: [number, number, number, number];
}

export interface RegionBoxGeometryResult {
  /** Continuous 3D polylines (split cleanly at projection / antimeridian seams) */
  polylines: [number, number, number][][];
  /** Subtle inset inner border polylines */
  innerPolylines: [number, number, number][][];
  /** Crisp corner tick segments [start, end] */
  cornerTickSegments: [[number, number, number], [number, number, number]][];
  /** Valid projected corner positions */
  corners: [number, number, number][];
}

export interface SampleStipplingParams {
  sigMask: Uint8Array;
  ny: number;
  nx: number;
  rawYArray: ArrayLike<number>;
  xArray: ArrayLike<number>;
  ctx: OverlayProjectionContext;
  selectedBasinId?: number;
  /** Target angular spacing in degrees on global grids (default 3.0, within 2.5°-4°) */
  targetSpacingDeg?: number;
  /** Maximum point budget for 120fps rendering (default 4500) */
  maxPoints?: number;
  /** Active depth/time layer index when sigMask is a 3D stack [nz * ny * nx] */
  zLayerIdx?: number;
  /** Optional precomputed basin mask (avoids reallocating on layer scrub) */
  precomputedBasinMask?: Uint8Array | null;
  /** Optional raw field values aligned to sigMask for Volume valueRange clipping */
  fieldValues?: ArrayLike<number> | null;
  /** Value scale corresponding to fieldValues for normalizing into [0, 1] */
  valueScale?: { minVal: number; maxVal: number } | null;
  /** Optional normalized [min, max] value clip range (defaults to ctx.valueRange) */
  valueRange?: [number, number];
}

export interface SampledStipplingResult {
  positions: Float32Array;
  quaternions: Float32Array;
  count: number;
  stepX: number;
  stepY: number;
}

export type QcOutlierMarkerInput = Pick<QcOutlierMarker, "lat" | "lon"> & {
  id?: string;
  depth?: number;
  depthIdx?: number;
  value?: number;
  zScore?: number;
  z?: number;
};

export interface ProjectedQcOutlierMarker {
  position: [number, number, number];
  quaternion: [number, number, number, number];
  radius: number;
  zScore?: number;
}

const MAX_STIPPLE_PTS = 4500;
const MAX_QC_OUTLIER_PTS = 512;
const Z_AXIS = new THREE.Vector3(0, 0, 1);

function round1(v: number): number {
  const r = Math.round(v * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

export function normLon180(lon: number): number {
  let v = (((lon + 180) % 360) + 360) % 360 - 180;
  if (v === -180 && lon > 0) v = 180;
  return Object.is(v, -0) ? 0 : v;
}

export function computeEastwardLonSpan(lonMin: number, lonMax: number): number {
  const rawDiff = lonMax - lonMin;
  if (Math.abs(rawDiff) >= 359.9) return 360;
  if (rawDiff >= 0) return rawDiff;
  return ((rawDiff % 360) + 360) % 360;
}

/**
 * Computes a cleanly normalized CustomRegionBox from a live mouse drag between
 * anchor (anchorLat, anchorLon) and cursor (curLat, curLon), clamping latitudes to [-90, 90],
 * rounding to 0.1°, handling antimeridian / shortest-arc drags, and ignoring < minSpanDeg accidental clicks.
 */
export function computeDraggedRegionBox(params: {
  anchorLat: number;
  anchorLon: number;
  curLat: number;
  curLon: number;
  flatDeltaX?: number;
  useShortestLonArc?: boolean;
  minSpanDeg?: number;
}): CustomRegionBox | null {
  const {
    anchorLat,
    anchorLon,
    curLat,
    curLon,
    flatDeltaX,
    useShortestLonArc = true,
    minSpanDeg = 0.5,
  } = params;
  if (![anchorLat, anchorLon, curLat, curLon].every(Number.isFinite)) return null;

  const clampLat = (v: number) => round1(Math.max(-90, Math.min(90, v)));
  const latMin = clampLat(Math.min(anchorLat, curLat));
  const latMax = clampLat(Math.max(anchorLat, curLat));
  if (latMax - latMin < minSpanDeg) return null;

  const lonA = normLon180(anchorLon);
  const lonB = normLon180(curLon);
  let lonMin: number;
  let lonMax: number;
  let lonSpan: number;

  if (
    !useShortestLonArc &&
    flatDeltaX !== undefined &&
    Number.isFinite(flatDeltaX) &&
    Math.abs(flatDeltaX) > 1e-6
  ) {
    const west = flatDeltaX >= 0 ? lonA : lonB;
    const east = flatDeltaX >= 0 ? lonB : lonA;
    lonMin = round1(west);
    lonMax = round1(east);
    lonSpan = computeEastwardLonSpan(lonMin, lonMax);
  } else {
    const deltaLon = ((((lonB - lonA) % 360) + 540) % 360) - 180;
    lonSpan = Math.abs(deltaLon);
    if (deltaLon >= 0) {
      lonMin = round1(lonA);
      lonMax = round1(lonB);
    } else {
      lonMin = round1(lonB);
      lonMax = round1(lonA);
    }
  }

  if (lonSpan < minSpanDeg) return null;
  return { latMin, latMax, lonMin, lonMax };
}

function fractionalIndexAsc(arr: ArrayLike<number>, value: number): number | null {
  const n = arr.length;
  if (n < 2) return 0;
  const first = Number(arr[0]);
  const last = Number(arr[n - 1]);
  if (value < first - 1e-6 || value > last + 1e-6) return null;
  const clamped = Math.max(first, Math.min(last, value));
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (Number(arr[mid]) < clamped) lo = mid;
    else hi = mid;
  }
  const v0 = Number(arr[lo]);
  const v1 = Number(arr[hi]);
  const d = v1 - v0;
  return Math.abs(d) > 1e-12 ? lo + (clamped - v0) / d : lo;
}

function geoToSphereUnit(lon: number, lat: number): [number, number, number] {
  const radLat = (lat * Math.PI) / 180;
  const radLon = (-lon * Math.PI) / 180;
  return [
    Math.cos(radLat) * Math.cos(radLon),
    Math.sin(radLat),
    Math.cos(radLat) * Math.sin(radLon),
  ];
}

function fractionalIndexMonotonic(arr: ArrayLike<number>, value: number): number | null {
  const n = arr.length;
  if (n < 2) return 0;
  const first = Number(arr[0]);
  const last = Number(arr[n - 1]);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return null;
  const asc = first <= last;
  const loVal = asc ? first : last;
  const hiVal = asc ? last : first;
  if (value < loVal - 1e-6 || value > hiVal + 1e-6) return null;
  const clamped = Math.max(loVal, Math.min(hiVal, value));
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const mv = Number(arr[mid]);
    if (asc ? mv < clamped : mv > clamped) lo = mid;
    else hi = mid;
  }
  const v0 = Number(arr[lo]);
  const v1 = Number(arr[hi]);
  const d = v1 - v0;
  return Math.abs(d) > 1e-12 ? lo + (clamped - v0) / d : lo;
}

/**
 * Pure helper mapping a 3D volume layer index `depthIdx` in `[0, nz - 1]` to local cube Z
 * in `[-halfZ, +halfZ]`, respecting `flipVerticalZ` (from `detectVolumeVerticalDomain`)
 * and testing against active `zRange` clip bounds.
 */
export function mapVolumeDepthToLocalZ(params: {
  depthIdx: number;
  nz: number;
  halfZ: number;
  flipVerticalZ: boolean;
  zRange?: [number, number];
}): { lz: number; zNorm: number; clipped: boolean } {
  const { depthIdx, nz, halfZ, flipVerticalZ, zRange = [-1, 1] } = params;
  const fz = nz > 1 ? Math.max(0, Math.min(1, depthIdx / (nz - 1))) : 0;
  const zNorm = fz * 2 - 1; // -1 at idx 0, +1 at idx nz-1
  const lz = (flipVerticalZ ? -zNorm : zNorm) * halfZ;
  const zMin = Math.min(zRange[0], zRange[1]);
  const zMax = Math.max(zRange[0], zRange[1]);
  const clipped =
    zRange[1] < zRange[0] - 1e-6 || zNorm < zMin - 0.02 || zNorm > zMax + 0.02;
  return { lz, zNorm, clipped };
}

/**
 * Pure helper computing a dynamic latitude-aware horizontal seam-split threshold `maxDx`
 * in flat scene space `[-1, 1]` from the projected parallel width at `lat`.
 * Eliminates horizontal Arctic/Antarctic streaks on Sinusoidal (|lat| >= 74°) and
 * Mollweide (|lat| >= 78°) where the full parallel width shrinks below 0.55.
 */
export function computeProjectionSeamMaxDx(
  lat: number,
  ctx: Pick<OverlayProjectionContext, "useProjected" | "projForward" | "xBounds" | "polarHemisphere">
): number {
  if (!ctx.useProjected || !ctx.projForward) return 0.55;
  const xSpan = ctx.xBounds[1] - ctx.xBounds[0];
  if (!Number.isFinite(xSpan) || Math.abs(xSpan) < 1e-12) return 0.55;
  const safeLat = Math.max(-89.5, Math.min(89.5, lat));
  if (ctx.polarHemisphere === "north" && safeLat < 0) return 0.10;
  if (ctx.polarHemisphere === "south" && safeLat > 0) return 0.10;

  let minX = Infinity;
  let maxX = -Infinity;
  const sampleLon = (lon: number) => {
    try {
      const fwd = ctx.projForward!([lon, safeLat]);
      if (Number.isFinite(fwd[0])) {
        const sx = ((fwd[0] - ctx.xBounds[0]) / xSpan) * 2 - 1;
        if (sx < minX) minX = sx;
        if (sx > maxX) maxX = sx;
      }
    } catch {}
  };
  for (let k = 0; k < 36; k++) {
    sampleLon(-180 + k * 10);
  }
  sampleLon(-179.9);
  sampleLon(179.9);
  sampleLon(-0.1);
  sampleLon(0.1);

  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || maxX <= minX) return 0.55;
  const projectedSpanAtLat = Math.min(2.0, maxX - minX);
  return Math.min(0.55, Math.max(0.10, 0.35 * projectedSpanAtLat));
}

function alignCoordArray(arr: ArrayLike<number>, targetLen: number): ArrayLike<number> {
  const srcLen = arr.length;
  if (srcLen === targetLen || srcLen === 0 || targetLen <= 0) return arr;
  const out = new Float64Array(targetLen);
  if (targetLen === 1) {
    out[0] = Number(arr[Math.floor((srcLen - 1) / 2)]);
    return out;
  }
  for (let i = 0; i < targetLen; i++) {
    const f = ((i + 0.5) / targetLen) * srcLen - 0.5;
    const clamped = Math.max(0, Math.min(srcLen - 1, f));
    const lo = Math.floor(clamped);
    const hi = Math.min(srcLen - 1, lo + 1);
    const t = clamped - lo;
    out[i] = Number(arr[lo]) + (Number(arr[hi]) - Number(arr[lo])) * t;
  }
  return out;
}

function alignLonCoordArray(arr: ArrayLike<number>, targetLen: number): ArrayLike<number> {
  const srcLen = arr.length;
  if (srcLen === targetLen || srcLen === 0 || targetLen <= 0) return arr;
  const unwrapped = unwrapMonotonicLon(Array.from({ length: srcLen }, (_, i) => Number(arr[i]))).unwrapped;
  return alignCoordArray(unwrapped, targetLen);
}

/**
 * Unified pure geographic/grid projection to world-space surface coordinates:
 * - Sphere: r = 1 + sphereLift
 * - FlatMap: z = flatZ (+ displacement lift when displaceFaces is active), strictly clamped to grid bounds
 * - Volume: top surface lz = lzTop + volumeLift (or real depth Z when depthOverride is given),
 *   respecting lonShift, detectVolumeVerticalDomain().flipVerticalZ & clip bounds
 */
export function projectGeoPointToWorld(
  lat: number,
  lon: number,
  ctx: OverlayProjectionContext,
  offsets: { sphereR: number; flatZ: number; volumeLift: number },
  depthOverride?: { depthIdx?: number; depth?: number }
): ProjectedOverlayPoint | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

  if (ctx.plotType === "sphere") {
    if (!ctx.borderCompatible) return null;
    const [nx, ny, nz] = geoToSphereUnit(lon, lat);
    const r = offsets.sphereR;
    const px = nx * r;
    const py = ny * r;
    const pz = nz * r;
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) return null;
    const q = new THREE.Quaternion();
    if (nz < -0.999999) {
      q.set(0, 1, 0, 0);
    } else {
      q.setFromUnitVectors(Z_AXIS, new THREE.Vector3(nx, ny, nz));
    }
    return {
      position: [px, py, pz],
      quaternion: [q.x, q.y, q.z, q.w],
    };
  }

  if (ctx.plotType !== "flat" && ctx.plotType !== "volume") {
    return null;
  }

  if (ctx.useProjected) {
    if (ctx.polarHemisphere === "north" && lat < 0) return null;
    if (ctx.polarHemisphere === "south" && lat > 0) return null;
  }

  const xSpan = ctx.xBounds[1] - ctx.xBounds[0];
  const ySpan = ctx.yBounds[1] - ctx.yBounds[0];
  if (Math.abs(xSpan) < 1e-12 || Math.abs(ySpan) < 1e-12) return null;

  let fx: number;
  let fy: number;

  if (ctx.useProjected && ctx.projForward) {
    // Guard against Mercator/cylindrical singularities at exact ±90°
    const safeLat =
      !ctx.polarHemisphere && Math.abs(lat) > 89.5 ? Math.sign(lat) * 89.5 : lat;
    try {
      const fwd = ctx.projForward([normLon180(lon), safeLat]);
      if (!Number.isFinite(fwd[0]) || !Number.isFinite(fwd[1])) return null;
      fx = (fwd[0] - ctx.xBounds[0]) / xSpan;
      fy = (fwd[1] - ctx.yBounds[0]) / ySpan;
    } catch {
      return null;
    }
  } else {
    let px = lon;
    if (ctx.globalLon) {
      if (lon < ctx.xBounds[0] - 1e-6 || lon > ctx.xBounds[1] + 1e-6) {
        px = ((((lon - ctx.xBounds[0]) % 360) + 360) % 360) + ctx.xBounds[0];
      }
    } else if (ctx.borderCompatible && ctx.xBounds[0] >= 0 && lon < 0) {
      px = lon + 360;
    } else if (ctx.borderCompatible && ctx.xBounds[1] <= 181 && lon > 180) {
      px = lon - 360;
    }

    if (
      ctx.unwrappedX &&
      ctx.unwrappedX.length >= 2 &&
      ctx.unwrappedX[0] > ctx.unwrappedX[ctx.unwrappedX.length - 1]
    ) {
      fx = 1 - (px - ctx.xBounds[0]) / xSpan;
    } else {
      fx = (px - ctx.xBounds[0]) / xSpan;
    }

    if (ctx.plotType === "volume" && ctx.lonShift !== 0) {
      fx = (((fx - ctx.lonShift) % 1) + 1) % 1;
    }

    if (ctx.nonUniformY && ctx.yArrayAsc && ctx.yArrayAsc.length >= 2) {
      const fIdx = fractionalIndexAsc(ctx.yArrayAsc, lat);
      if (fIdx === null) return null;
      fy = (fIdx + 0.5) / ctx.yArrayAsc.length;
    } else {
      fy = (lat - ctx.yBounds[0]) / ySpan;
    }
  }

  if (!Number.isFinite(fx) || !Number.isFinite(fy)) return null;
  // Strictly stay within grid bounds (eliminates polar & edge border bleed)
  if (fx < -0.002 || fx > 1.002 || fy < -0.002 || fy > 1.002) return null;
  fx = Math.max(0, Math.min(1, fx));
  fy = Math.max(0, Math.min(1, fy));
  if (ctx.useProjected && ctx.polarHemisphere) {
    const dxC = fx - 0.5;
    const dyC = fy - 0.5;
    if (dxC * dxC + dyC * dyC > 0.502 * 0.502) return null;
  }

  if (ctx.plotType === "flat") {
    const halfW = 1;
    const halfH = ctx.shape.x > 0 ? ctx.shape.y / ctx.shape.x : 0.5;
    const displaceLift = ctx.displaceFaces
      ? Math.max(0.02, 0.05 * Math.max(0, ctx.displacement ?? 0) + 0.015)
      : 0;
    return {
      position: [-halfW + fx * (2 * halfW), -halfH + fy * (2 * halfH), offsets.flatZ + displaceLift],
      quaternion: [0, 0, 0, 1],
    };
  }

  const halfX = ctx.shape.x * 0.5;
  const halfY = ctx.shape.y * 0.5;
  const halfZ = ctx.shape.z * 0.5;
  const lx = (fx - 0.5) * ctx.shape.x;
  const ly = (fy - 0.5) * ctx.shape.y;

  const xMinClip = ctx.xRange[0] * halfX - 0.02;
  const xMaxClip = ctx.xRange[1] * halfX + 0.02;
  const yMinClip = ctx.yRange[0] * halfY - 0.02;
  const yMaxClip = ctx.yRange[1] * halfY + 0.02;
  if (lx < xMinClip || lx > xMaxClip || ly < yMinClip || ly > yMaxClip) {
    return null;
  }

  let lz: number;
  let resolvedDepthIdx: number | null = null;
  let resolvedNz = ctx.nz && ctx.nz > 1 ? ctx.nz : 0;

  if (depthOverride) {
    if (depthOverride.depthIdx !== undefined && Number.isFinite(depthOverride.depthIdx) && resolvedNz > 1) {
      resolvedDepthIdx = depthOverride.depthIdx;
    } else if (
      depthOverride.depth !== undefined &&
      Number.isFinite(depthOverride.depth) &&
      ctx.zArray &&
      ctx.zArray.length > 1
    ) {
      const fIdx = fractionalIndexMonotonic(ctx.zArray, depthOverride.depth);
      if (fIdx !== null) {
        resolvedDepthIdx = fIdx;
        resolvedNz = ctx.zArray.length;
      }
    }
  }

  if (resolvedDepthIdx !== null && resolvedNz > 1) {
    const mapped = mapVolumeDepthToLocalZ({
      depthIdx: resolvedDepthIdx,
      nz: resolvedNz,
      halfZ,
      flipVerticalZ: Boolean(ctx.isDepthVolume && ctx.flipDepthZ),
      zRange: ctx.zRange,
    });
    if (mapped.clipped) return null;
    lz = mapped.lz;
  } else {
    const lzTop = (ctx.isDepthVolume && ctx.flipDepthZ ? -ctx.zRange[0] : ctx.zRange[1]) * halfZ;
    lz = lzTop + offsets.volumeLift;
  }

  if (ctx.isDepthVolume) {
    return {
      position: [lx, lz, -ly],
      quaternion: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2],
    };
  }

  return {
    position: [lx, ly, lz],
    quaternion: [0, 0, 0, 1],
  };
}

function exceedsSeamJump(
  a: [number, number, number],
  b: [number, number, number],
  ctx: OverlayProjectionContext,
  lat?: number,
  cachedMaxDx?: number
): boolean {
  if (ctx.plotType === "sphere") {
    const dx = a[0] - b[0];
    const dy = a[1] - b[1];
    const dz = a[2] - b[2];
    return dx * dx + dy * dy + dz * dz > 0.45 * 0.45;
  }
  if (ctx.plotType === "flat") {
    const halfH = ctx.shape.x > 0 ? ctx.shape.y / ctx.shape.x : 0.5;
    const maxDx =
      cachedMaxDx !== undefined
        ? cachedMaxDx
        : lat !== undefined
          ? computeProjectionSeamMaxDx(lat, ctx)
          : 0.55;
    const maxDy = Math.max(0.45, halfH * 0.65);
    return Math.abs(a[0] - b[0]) > maxDx || Math.abs(a[1] - b[1]) > maxDy;
  }
  if (ctx.plotType === "volume") {
    const maxDx = Math.max(0.35, ctx.shape.x * 0.35);
    const maxDy = Math.max(0.35, ctx.shape.y * 0.35);
    const dX = Math.abs(a[0] - b[0]);
    const dY = ctx.isDepthVolume ? Math.abs(a[2] - b[2]) : Math.abs(a[1] - b[1]);
    return dX > maxDx || dY > maxDy;
  }
  return false;
}

function sampleEdgePolylines(
  sampleAt: (t: number) => { lat: number; lon: number },
  segments: number,
  ctx: OverlayProjectionContext,
  offsets: { sphereR: number; flatZ: number; volumeLift: number }
): [number, number, number][][] {
  const out: [number, number, number][][] = [];
  let current: [number, number, number][] = [];
  let prevLat: number | null = null;
  const maxDxCache = ctx.plotType === "flat" && ctx.useProjected ? new Map<number, number>() : null;

  const getMaxDxForLat = (midLat: number): number | undefined => {
    if (!maxDxCache) return undefined;
    const key = Math.round(midLat * 10);
    let hit = maxDxCache.get(key);
    if (hit === undefined) {
      hit = computeProjectionSeamMaxDx(midLat, ctx);
      maxDxCache.set(key, hit);
    }
    return hit;
  };

  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const { lat, lon } = sampleAt(t);
    const projected = projectGeoPointToWorld(lat, lon, ctx, offsets);
    if (!projected) {
      if (current.length >= 2) out.push(current);
      current = [];
      prevLat = null;
      continue;
    }
    const pt = projected.position;
    const midLat = prevLat !== null ? (prevLat + lat) * 0.5 : lat;
    if (
      current.length > 0 &&
      exceedsSeamJump(current[current.length - 1], pt, ctx, midLat, getMaxDxForLat(midLat))
    ) {
      if (current.length >= 2) out.push(current);
      current = [pt];
    } else {
      current.push(pt);
    }
    prevLat = lat;
  }
  if (current.length >= 2) out.push(current);
  return out;
}

/**
 * Pure helper generating subdivided 3D polylines, subtle inset inner borders, and corner ticks
 * for a geographic region box across Sphere (r=1.013), FlatMap (z=+0.016, native & proj4 destCRS),
 * and Volume (top surface lzTop+0.016 with lonShift). Cleanly splits across antimeridian and map seams.
 */
export function buildRegionBoxPolylines(
  box: CustomRegionBox,
  ctx: OverlayProjectionContext,
  segmentsPerEdge = 32
): RegionBoxGeometryResult {
  const empty: RegionBoxGeometryResult = {
    polylines: [],
    innerPolylines: [],
    cornerTickSegments: [],
    corners: [],
  };
  if (
    !box ||
    ![box.latMin, box.latMax, box.lonMin, box.lonMax].every(Number.isFinite)
  ) {
    return empty;
  }

  const latLo = Math.max(-90, Math.min(90, Math.min(box.latMin, box.latMax)));
  const latHi = Math.max(-90, Math.min(90, Math.max(box.latMin, box.latMax)));
  const latSpan = latHi - latLo;
  const lonSpan = computeEastwardLonSpan(box.lonMin, box.lonMax);
  if (latSpan < 1e-4 || lonSpan < 1e-4) return empty;

  const segs = Math.max(24, Math.min(64, Math.round(segmentsPerEdge)));
  const startLon = box.lonMin;
  const endLon = startLon + lonSpan;

  const outerOffsets = { sphereR: 1.013, flatZ: 0.016, volumeLift: 0.016 };
  const innerOffsets = { sphereR: 1.0124, flatZ: 0.0154, volumeLift: 0.0154 };
  const tickOffsets = { sphereR: 1.0138, flatZ: 0.0168, volumeLift: 0.0168 };

  const buildFourEdges = (
    loLat: number,
    hiLat: number,
    loLon: number,
    spanLon: number,
    offsets: { sphereR: number; flatZ: number; volumeLift: number }
  ): [number, number, number][][] => {
    const hiLon = loLon + spanLon;
    return [
      ...sampleEdgePolylines((t) => ({ lat: loLat, lon: loLon + t * spanLon }), segs, ctx, offsets),
      ...sampleEdgePolylines((t) => ({ lat: hiLat, lon: loLon + t * spanLon }), segs, ctx, offsets),
      ...sampleEdgePolylines((t) => ({ lat: loLat + t * (hiLat - loLat), lon: loLon }), segs, ctx, offsets),
      ...sampleEdgePolylines((t) => ({ lat: loLat + t * (hiLat - loLat), lon: hiLon }), segs, ctx, offsets),
    ];
  };

  const polylines = buildFourEdges(latLo, latHi, startLon, lonSpan, outerOffsets);

  let innerPolylines: [number, number, number][][] = [];
  if (latSpan > 0.8 && lonSpan > 0.8) {
    const dLat = Math.min(1.0, latSpan * 0.045);
    const dLon = Math.min(1.5, lonSpan * 0.045);
    if (latHi - dLat > latLo + dLat && lonSpan - 2 * dLon > 0.1) {
      innerPolylines = buildFourEdges(
        latLo + dLat,
        latHi - dLat,
        startLon + dLon,
        lonSpan - 2 * dLon,
        innerOffsets
      );
    }
  }

  // Four geographic corners + crisp inward L-ticks
  const cornerDefs: Array<{ lat: number; lon: number; latDir: 1 | -1; lonDir: 1 | -1 }> = [
    { lat: latLo, lon: startLon, latDir: 1, lonDir: 1 },
    { lat: latLo, lon: endLon, latDir: 1, lonDir: -1 },
    { lat: latHi, lon: startLon, latDir: -1, lonDir: 1 },
    { lat: latHi, lon: endLon, latDir: -1, lonDir: -1 },
  ];

  const tickLat = Math.min(3.2, Math.max(0.4, latSpan * 0.16));
  const tickLon = Math.min(4.2, Math.max(0.5, lonSpan * 0.14));
  const corners: [number, number, number][] = [];
  const cornerTickSegments: [[number, number, number], [number, number, number]][] = [];

  for (const c of cornerDefs) {
    const cProj = projectGeoPointToWorld(c.lat, c.lon, ctx, tickOffsets);
    if (!cProj) continue;
    corners.push(cProj.position);

    const latTip = projectGeoPointToWorld(c.lat + c.latDir * tickLat, c.lon, ctx, tickOffsets);
    if (latTip && !exceedsSeamJump(cProj.position, latTip.position, ctx, c.lat + 0.5 * c.latDir * tickLat)) {
      cornerTickSegments.push([cProj.position, latTip.position]);
    }
    const lonTip = projectGeoPointToWorld(c.lat, c.lon + c.lonDir * tickLon, ctx, tickOffsets);
    if (lonTip && !exceedsSeamJump(cProj.position, lonTip.position, ctx, c.lat)) {
      cornerTickSegments.push([cProj.position, lonTip.position]);
    }
  }

  return { polylines, innerPolylines, cornerTickSegments, corners };
}

/**
 * Pure helper that smartly strides high-resolution grids (targeting ~2.5°-4° spacing on global grids,
 * hard-capped at <= maxPoints = 4,500), filters for p < 0.05 significance and active ocean basin,
 * and projects valid stipple dots cleanly onto Sphere (r=1.008), FlatMap (z=+0.012), and Volume top surface.
 */
export function sampleStipplingPositions(params: SampleStipplingParams): SampledStipplingResult {
  const {
    sigMask,
    ny,
    nx,
    rawYArray,
    xArray,
    ctx,
    selectedBasinId = 0,
    targetSpacingDeg = 3.0,
    maxPoints = MAX_STIPPLE_PTS,
    zLayerIdx = 0,
    precomputedBasinMask,
    fieldValues,
    valueScale,
    valueRange,
  } = params;

  const empty: SampledStipplingResult = {
    positions: new Float32Array(0),
    quaternions: new Float32Array(0),
    count: 0,
    stepX: 1,
    stepY: 1,
  };

  if (!sigMask || ny <= 0 || nx <= 0 || rawYArray.length === 0 || xArray.length === 0) {
    return empty;
  }
  const stride2d = ny * nx;
  if (sigMask.length < stride2d) return empty;

  const nz = Math.max(1, Math.floor(sigMask.length / stride2d));
  const safeZ = nz > 1 ? Math.max(0, Math.min(nz - 1, Math.round(zLayerIdx))) : 0;
  const zOff = safeZ * stride2d;

  // Volume zRange clipping: clip when zRange is inverted or active stipple layer lies outside [zRange[0], zRange[1]]
  if (ctx.plotType === "volume") {
    const zr0 = ctx.zRange[0] ?? -1;
    const zr1 = ctx.zRange[1] ?? 1;
    if (zr1 < zr0 - 1e-6) return empty;
    if (nz > 1) {
      const zNorm = (safeZ / (nz - 1)) * 2 - 1;
      if (zNorm < zr0 - 1e-4 || zNorm > zr1 + 1e-4) {
        return empty;
      }
    }
  }

  // Coarsened Zarr grids: resample full coordinate arrays to match actual mask/field (ny, nx) dimensions
  const effYArray = rawYArray.length === ny ? rawYArray : alignCoordArray(rawYArray, ny);
  const effXArray = xArray.length === nx ? xArray : alignLonCoordArray(xArray, nx);

  const y0 = Number(effYArray[0]);
  const yLast = Number(effYArray[ny - 1]);
  const latSpan = Number.isFinite(y0) && Number.isFinite(yLast) ? Math.abs(yLast - y0) : 180;
  const dLat = ny > 1 && latSpan > 0 ? latSpan / (ny - 1) : 1;

  let lonSpan = 360;
  if (nx > 1) {
    const unwrap = unwrapMonotonicLon(Array.from({ length: nx }, (_, i) => Number(effXArray[i])));
    const u0 = unwrap.unwrapped[0];
    const uLast = unwrap.unwrapped[unwrap.unwrapped.length - 1];
    if (Number.isFinite(u0) && Number.isFinite(uLast) && Math.abs(uLast - u0) > 0) {
      lonSpan = Math.abs(uLast - u0);
    }
  }
  const dLon = nx > 1 && lonSpan > 0 ? lonSpan / (nx - 1) : 1;

  const isGlobalOrBroad = ctx.borderCompatible && Math.max(latSpan, lonSpan) >= 60;
  let stepY: number;
  let stepX: number;
  if (isGlobalOrBroad) {
    const effDeg = Math.max(2.5, Math.min(4.0, targetSpacingDeg));
    stepY = Math.max(1, Math.round(effDeg / Math.max(1e-4, dLat)));
    stepX = Math.max(1, Math.round(effDeg / Math.max(1e-4, dLon)));
  } else if (ctx.borderCompatible && Math.max(latSpan, lonSpan) > 0) {
    const regionalDeg = Math.min(targetSpacingDeg, Math.max(0.4, Math.max(latSpan, lonSpan) / 40));
    stepY = Math.max(1, Math.round(regionalDeg / Math.max(1e-4, dLat)));
    stepX = Math.max(1, Math.round(regionalDeg / Math.max(1e-4, dLon)));
  } else {
    stepY = Math.max(1, Math.round(ny / 45));
    stepX = Math.max(1, Math.round(nx / 45));
  }

  const basinMask =
    selectedBasinId !== 0
      ? precomputedBasinMask && precomputedBasinMask.length === stride2d
        ? precomputedBasinMask
        : buildGridBasinMask(selectedBasinId, effYArray, effXArray)
      : null;

  const activeVR = valueRange ?? ctx.valueRange;
  const clipByValue = Boolean(
    ctx.plotType === "volume" &&
      fieldValues &&
      valueScale &&
      Number.isFinite(valueScale.minVal) &&
      Number.isFinite(valueScale.maxVal) &&
      valueScale.maxVal > valueScale.minVal &&
      activeVR &&
      (activeVR[0] > 1e-6 || activeVR[1] < 1 - 1e-6)
  );
  const vMin = valueScale?.minVal ?? 0;
  const vSpan = (valueScale?.maxVal ?? 1) - vMin;
  const vrLo = activeVR?.[0] ?? 0;
  const vrHi = activeVR?.[1] ?? 1;

  const stippleOffsets = { sphereR: 1.008, flatZ: 0.012, volumeLift: 0.012 };

  const rawPos: number[] = [];
  const rawQuat: number[] = [];

  let rowIdx = 0;
  for (let yi = 0; yi < ny; yi += stepY, rowIdx++) {
    const lat = Number(effYArray[yi]);
    if (!Number.isFinite(lat)) continue;

    // Gentle cos(lat) polar thinning on global grids keeps stipple spacing visually uniform near poles
    const localStepX = isGlobalOrBroad
      ? Math.max(stepX, Math.round(stepX / Math.max(0.28, Math.cos((lat * Math.PI) / 180))))
      : stepX;
    const xStart = localStepX >= 2 && (rowIdx & 1) === 1 ? Math.floor(localStepX / 2) : 0;
    const rowOff = yi * nx;

    for (let xi = xStart; xi < nx; xi += localStepX) {
      const flatCellIdx = zOff + rowOff + xi;
      if (sigMask[flatCellIdx] === 0) continue;
      if (basinMask && !basinMask[rowOff + xi]) continue;
      if (clipByValue && fieldValues && flatCellIdx < fieldValues.length) {
        const fv = Number(fieldValues[flatCellIdx]);
        if (!Number.isFinite(fv)) continue;
        const norm = (fv - vMin) / vSpan;
        if (norm < vrLo - 1e-6 || norm > vrHi + 1e-6) continue;
      }
      const lon = Number(effXArray[xi]);
      if (!Number.isFinite(lon)) continue;
      const proj = projectGeoPointToWorld(lat, lon, ctx, stippleOffsets);
      if (!proj) continue;
      const [px, py, pz] = proj.position;
      const [qx, qy, qz, qw] = proj.quaternion;
      if (
        !Number.isFinite(px) ||
        !Number.isFinite(py) ||
        !Number.isFinite(pz) ||
        !Number.isFinite(qx) ||
        !Number.isFinite(qy) ||
        !Number.isFinite(qz) ||
        !Number.isFinite(qw)
      ) {
        continue;
      }
      rawPos.push(px, py, pz);
      rawQuat.push(qx, qy, qz, qw);
    }
  }

  const totalCollected = rawPos.length / 3;
  if (totalCollected === 0) {
    return { ...empty, stepX, stepY };
  }

  const cap = Math.max(1, Math.min(MAX_STIPPLE_PTS, Math.floor(maxPoints)));
  if (totalCollected <= cap) {
    return {
      positions: new Float32Array(rawPos),
      quaternions: new Float32Array(rawQuat),
      count: totalCollected,
      stepX,
      stepY,
    };
  }

  // Uniformly downsample across entire array so northern/southern hemispheres stay evenly represented
  const positions = new Float32Array(cap * 3);
  const quaternions = new Float32Array(cap * 4);
  for (let i = 0; i < cap; i++) {
    const srcIdx = Math.min(totalCollected - 1, Math.floor((i * totalCollected) / cap));
    positions[i * 3] = rawPos[srcIdx * 3];
    positions[i * 3 + 1] = rawPos[srcIdx * 3 + 1];
    positions[i * 3 + 2] = rawPos[srcIdx * 3 + 2];
    quaternions[i * 4] = rawQuat[srcIdx * 4];
    quaternions[i * 4 + 1] = rawQuat[srcIdx * 4 + 1];
    quaternions[i * 4 + 2] = rawQuat[srcIdx * 4 + 2];
    quaternions[i * 4 + 3] = rawQuat[srcIdx * 4 + 3];
  }
  return { positions, quaternions, count: cap, stepX, stepY };
}

export function projectQcOutlierMarkers(
  markers: QcOutlierMarkerInput[],
  ctx: OverlayProjectionContext
): ProjectedQcOutlierMarker[] {
  if (!markers?.length) return [];
  const offsets = { sphereR: 1.014, flatZ: 0.018, volumeLift: 0.018 };
  const radius = ctx.plotType === "sphere" ? 0.022 : ctx.plotType === "volume" ? 0.030 : 0.024;
  const out: ProjectedQcOutlierMarker[] = [];
  const lim = Math.min(markers.length, MAX_QC_OUTLIER_PTS);
  for (let i = 0; i < lim; i++) {
    const m = markers[i];
    if (!m || !Number.isFinite(m.lat) || !Number.isFinite(m.lon)) continue;
    const hasDepth = m.depthIdx !== undefined || m.depth !== undefined;
    const proj = projectGeoPointToWorld(
      m.lat,
      m.lon,
      ctx,
      offsets,
      hasDepth ? { depthIdx: m.depthIdx, depth: m.depth } : undefined
    );
    if (!proj) continue;
    out.push({
      position: proj.position,
      quaternion: proj.quaternion,
      radius,
      zScore: m.zScore ?? m.z,
    });
  }
  return out;
}

function polylinesToSegmentsFloat32(polylines: [number, number, number][][]): Float32Array {
  let segCount = 0;
  for (const poly of polylines) {
    if (poly.length >= 2) segCount += poly.length - 1;
  }
  const arr = new Float32Array(segCount * 6);
  let k = 0;
  for (const poly of polylines) {
    for (let i = 1; i < poly.length; i++) {
      const a = poly[i - 1];
      const b = poly[i];
      arr[k++] = a[0];
      arr[k++] = a[1];
      arr[k++] = a[2];
      arr[k++] = b[0];
      arr[k++] = b[1];
      arr[k++] = b[2];
    }
  }
  return arr;
}

function buildStippleDotTexture(): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const c = size / 2;
  ctx.clearRect(0, 0, size, size);

  // Crisp white outer halo ring so dots read sharply over deep navy / dark colormap bands
  ctx.beginPath();
  ctx.arc(c, c, 25, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(255, 255, 255, 0.90)";
  ctx.fill();

  // Deep charcoal center core so dots read sharply over bright yellow / pale colormap bands
  ctx.beginPath();
  ctx.arc(c, c, 16.5, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(15, 23, 42, 0.96)";
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function useOverlayProjectionContext(): OverlayProjectionContext {
  const {
    plotType,
    destCRS,
    nativeCRS,
    centralLon,
    is360Deg,
    xRange,
    yRange,
    zRange,
    valueRange,
    displaceFaces,
    displacement,
    fillValue,
  } = usePlotStore(
    useShallow((s) => ({
      plotType: s.plotType,
      destCRS: s.destCRS,
      nativeCRS: s.nativeCRS,
      centralLon: s.centralLon,
      is360Deg: s.is360Deg,
      xRange: s.xRange,
      yRange: s.yRange,
      zRange: s.zRange,
      valueRange: s.valueRange,
      displaceFaces: s.displaceFaces,
      displacement: s.displacement,
      fillValue: s.fillValue,
    }))
  );
  const {
    borderCompatible,
    shape,
    remapTexture,
    dimNames,
    dimUnits,
    dataShape,
    initStore,
    variable,
    mainTextures,
  } = useGlobalStore(
    useShallow((s) => ({
      borderCompatible: s.borderCompatible,
      shape: s.shape,
      remapTexture: s.remapTexture,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      dataShape: s.dataShape,
      initStore: s.initStore,
      variable: s.variable,
      mainTextures: s.mainTextures,
    }))
  );
  const { analysisMode, analysisShape } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      analysisShape: s.analysisShape,
    }))
  );
  const { zIdx } = useAxisIndices();
  const geoAxis = useGeoDimAxis();
  const dimAxis = useDimAxis();

  const useProjected = Boolean(plotType === "flat" && destCRS && remapTexture);

  const projForward = useMemo(() => {
    if (!useProjected || !destCRS) return null;
    try {
      const p = proj4(nativeCRS || DEFAULT_NATIVE_CRS, destCRS);
      return (pt: [number, number]): [number, number] => p.forward(pt);
    } catch {
      return null;
    }
  }, [useProjected, nativeCRS, destCRS]);

  const polarHemisphere = useMemo(() => {
    if (!useProjected || !destCRS) return undefined;
    const id = detectPresetId(destCRS);
    return PROJECTION_PRESETS.find((p) => p.id === id)?.polarHemisphere;
  }, [useProjected, destCRS]);

  const { xBounds, yBounds, unwrappedX, nonUniformY, globalLon } = useMemo(() => {
    const xa = useProjected ? dimAxis.xArray : geoAxis.xArray;
    const ya = useProjected ? dimAxis.yArray : geoAxis.yArray;
    if (!xa?.length || !ya?.length || xa.length < 2 || ya.length < 2) {
      return {
        xBounds: [-180, 180] as [number, number],
        yBounds: [-90, 90] as [number, number],
        unwrappedX: null as number[] | null,
        nonUniformY: false,
        globalLon: true,
      };
    }
    let workX: number[];
    let wasWrapped = false;
    if (!useProjected) {
      const unwrap = unwrapMonotonicLon(xa);
      workX = unwrap.unwrapped;
      wasWrapped = unwrap.wasWrapped;
    } else {
      workX = Array.from(xa, Number);
    }
    const xMin = Math.min(workX[0], workX[workX.length - 1]);
    const xMax = Math.max(workX[0], workX[workX.length - 1]);
    const y0 = Number(ya[0]);
    const y1 = Number(ya[ya.length - 1]);
    const yMin = Math.min(y0, y1);
    const yMax = Math.max(y0, y1);
    const dx = (xMax - xMin) / Math.max(1, workX.length - 1) / 2;
    const dy = (yMax - yMin) / Math.max(1, ya.length - 1) / 2;
    const isGlobal = borderCompatible && (is360Deg || wasWrapped || xMax - xMin >= 350);
    const nonUniY = !useProjected && !isUniformStep(Array.from(ya, Number), false);
    return {
      xBounds: [xMin - dx, xMax + dx] as [number, number],
      yBounds: [yMin - dy, yMax + dy] as [number, number],
      unwrappedX: workX,
      nonUniformY: nonUniY,
      globalLon: isGlobal,
    };
  }, [
    useProjected,
    dimAxis.xArray,
    dimAxis.yArray,
    geoAxis.xArray,
    geoAxis.yArray,
    is360Deg,
    borderCompatible,
  ]);

  const volLayout = useMemo(
    () => detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]),
    [dimNames, dimUnits, zIdx]
  );
  const isDepthVolume = plotType === "volume" && volLayout === "depth";
  const surfaceCoverage = useMemo(() => {
    if (!isDepthVolume || !borderCompatible) return null;
    try {
      const raw = GetCurrentArray();
      return estimateSurfaceLandOceanCoverage(raw, dataShape, geoAxis.rawYArray, geoAxis.xArray, { fillValue });
    } catch {
      return null;
    }
  }, [initStore, variable, dataShape, borderCompatible, isDepthVolume, geoAxis.rawYArray, geoAxis.xArray, fillValue, mainTextures]);

  const verticalDomain = useMemo(
    () =>
      detectVolumeVerticalDomain({
        dimName: dimNames[zIdx],
        dimUnit: dimUnits[zIdx],
        zArray: dimAxis.zArray,
        landValidRatio: surfaceCoverage?.landValidRatio ?? null,
        oceanValidRatio: surfaceCoverage?.oceanValidRatio ?? null,
        varName: variable,
      }),
    [dimNames, dimUnits, zIdx, dimAxis.zArray, surfaceCoverage, variable]
  );

  const flipDepthZ = useMemo(
    () => isDepthVolume && verticalDomain.flipVerticalZ,
    [isDepthVolume, verticalDomain.flipVerticalZ]
  );

  const activeShape = analysisMode && analysisShape.length >= 2 ? analysisShape : dataShape;
  const nz = activeShape.length >= 3 ? activeShape[0] : 1;

  const lonShift = useMemo(() => {
    if (plotType !== "volume" || !borderCompatible || remapTexture) return 0;
    return computeVolumeLonShift({
      lonMinDeg: xBounds[0],
      lonMaxDeg: xBounds[1],
      is360Deg,
      centralLon,
    });
  }, [plotType, borderCompatible, remapTexture, xBounds, is360Deg, centralLon]);

  return useMemo(
    () => ({
      plotType,
      shape: { x: shape.x, y: shape.y, z: shape.z },
      borderCompatible,
      xBounds,
      yBounds,
      unwrappedX,
      yArrayAsc: geoAxis.yArray ?? null,
      nonUniformY,
      globalLon,
      useProjected,
      projForward,
      polarHemisphere,
      isDepthVolume,
      flipDepthZ,
      lonShift,
      xRange: [xRange[0] ?? -1, xRange[1] ?? 1] as [number, number],
      yRange: [yRange[0] ?? -1, yRange[1] ?? 1] as [number, number],
      zRange: [zRange[0] ?? -1, zRange[1] ?? 1] as [number, number],
      nz,
      zArray: dimAxis.zArray ?? null,
      displaceFaces,
      displacement,
      valueRange: [valueRange[0] ?? 0, valueRange[1] ?? 1] as [number, number],
    }),
    [
      plotType,
      shape.x,
      shape.y,
      shape.z,
      borderCompatible,
      xBounds,
      yBounds,
      unwrappedX,
      geoAxis.yArray,
      nonUniformY,
      globalLon,
      useProjected,
      projForward,
      polarHemisphere,
      isDepthVolume,
      flipDepthZ,
      lonShift,
      xRange,
      yRange,
      zRange,
      nz,
      dimAxis.zArray,
      displaceFaces,
      displacement,
      valueRange,
    ]
  );
}

/**
 * A) RegionBoxOverlay: crisp glowing cyan outer border + subtle inner border + corner ticks
 * across Sphere (r=1.013), FlatMap (z=+0.016, native & projected), and Volume top surface.
 * Hidden automatically during static/MP4 exports (!hideAxisControls).
 */
export const RegionBoxOverlay: React.FC<{ ctx: OverlayProjectionContext }> = ({ ctx }) => {
  const invalidateThree = useThree((s) => s.invalidate);
  const { customRegionBox, boxDrawMode } = usePlotStore(
    useShallow((s) => ({
      customRegionBox: s.customRegionBox,
      boxDrawMode: s.boxDrawMode,
    }))
  );
  const hideAxisControls = useImageExportStore((s) => s.hideAxisControls);
  const visible = Boolean(customRegionBox && !hideAxisControls);

  const built = useMemo(() => {
    if (!visible || !customRegionBox) return null;
    return buildRegionBoxPolylines(customRegionBox, ctx, 32);
  }, [visible, customRegionBox, ctx]);

  const objects = useMemo(() => {
    if (!built || built.polylines.length === 0) return null;

    const outerPos = polylinesToSegmentsFloat32(built.polylines);
    const outerGeo = new THREE.BufferGeometry();
    outerGeo.setAttribute("position", new THREE.BufferAttribute(outerPos, 3));
    const outerMat = new THREE.LineBasicMaterial({
      color: "#38bdf8",
      transparent: true,
      opacity: boxDrawMode ? 1.0 : 0.96,
      depthWrite: false,
    });
    const outerLine = new THREE.LineSegments(outerGeo, outerMat);
    outerLine.renderOrder = 16;

    let innerLine: THREE.LineSegments | null = null;
    if (built.innerPolylines.length > 0) {
      const innerPos = polylinesToSegmentsFloat32(built.innerPolylines);
      const innerGeo = new THREE.BufferGeometry();
      innerGeo.setAttribute("position", new THREE.BufferAttribute(innerPos, 3));
      const innerMat = new THREE.LineBasicMaterial({
        color: "#7dd3fc",
        transparent: true,
        opacity: boxDrawMode ? 0.65 : 0.45,
        depthWrite: false,
      });
      innerLine = new THREE.LineSegments(innerGeo, innerMat);
      innerLine.renderOrder = 15;
    }

    let tickLine: THREE.LineSegments | null = null;
    if (built.cornerTickSegments.length > 0) {
      const tickArr = new Float32Array(built.cornerTickSegments.length * 6);
      let k = 0;
      for (const [a, b] of built.cornerTickSegments) {
        tickArr[k++] = a[0];
        tickArr[k++] = a[1];
        tickArr[k++] = a[2];
        tickArr[k++] = b[0];
        tickArr[k++] = b[1];
        tickArr[k++] = b[2];
      }
      const tickGeo = new THREE.BufferGeometry();
      tickGeo.setAttribute("position", new THREE.BufferAttribute(tickArr, 3));
      const tickMat = new THREE.LineBasicMaterial({
        color: "#e0f2fe",
        transparent: true,
        opacity: 0.98,
        depthWrite: false,
      });
      tickLine = new THREE.LineSegments(tickGeo, tickMat);
      tickLine.renderOrder = 17;
    }

    return { outerLine, innerLine, tickLine };
  }, [built, boxDrawMode]);

  useEffect(() => {
    invalidateThree();
    safeInvalidate();
    return () => {
      if (objects) {
        objects.outerLine.geometry.dispose();
        (objects.outerLine.material as THREE.Material).dispose();
        if (objects.innerLine) {
          objects.innerLine.geometry.dispose();
          (objects.innerLine.material as THREE.Material).dispose();
        }
        if (objects.tickLine) {
          objects.tickLine.geometry.dispose();
          (objects.tickLine.material as THREE.Material).dispose();
        }
      }
      invalidateThree();
      safeInvalidate();
    };
  }, [objects, customRegionBox, visible, invalidateThree]);

  if (!objects) return null;

  return (
    <group name="region-box-overlay">
      {objects.innerLine && <primitive object={objects.innerLine} />}
      <primitive object={objects.outerLine} />
      {objects.tickLine && <primitive object={objects.tickLine} />}
    </group>
  );
};

/**
 * B) SignificanceStipplingOverlay: publication-grade p < 0.05 stippling dots
 * rendered with crisp charcoal-core + white-halo circular CanvasTexture on WebGPU-safe
 * InstancedMesh (1 draw call, <= 4,500 points). Kept VISIBLE during PNG/SVG/PDF/MP4 exports!
 */
export const SignificanceStipplingOverlay: React.FC<{ ctx: OverlayProjectionContext }> = ({ ctx }) => {
  const invalidateThree = useThree((s) => s.invalidate);
  const { temporalSigMask, showSignificanceStippling, selectedBasinId, animProg, valueRange } = usePlotStore(
    useShallow((s) => ({
      temporalSigMask: s.temporalSigMask,
      showSignificanceStippling: s.showSignificanceStippling,
      selectedBasinId: s.selectedBasinId,
      animProg: s.animProg,
      valueRange: s.valueRange,
    }))
  );
  const { dataShape, valueScales, mainTextures } = useGlobalStore(
    useShallow((s) => ({
      dataShape: s.dataShape,
      valueScales: s.valueScales,
      mainTextures: s.mainTextures,
    }))
  );
  const { analysisMode, analysisShape, analysisArray } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      analysisShape: s.analysisShape,
      analysisArray: s.analysisArray,
    }))
  );
  const { xArray, rawYArray } = useGeoDimAxis();

  const meshRef = useRef<THREE.InstancedMesh | null>(null);

  const active = Boolean(
    temporalSigMask &&
      showSignificanceStippling &&
      xArray?.length >= 2 &&
      rawYArray?.length >= 2 &&
      (ctx.plotType === "sphere" || ctx.plotType === "flat" || ctx.plotType === "volume")
  );

  const activeShape = analysisMode && analysisShape.length >= 2 ? analysisShape : dataShape;
  const ny = activeShape.length >= 2 ? activeShape[activeShape.length - 2] : rawYArray?.length ?? 0;
  const nx = activeShape.length >= 2 ? activeShape[activeShape.length - 1] : xArray?.length ?? 0;
  const stride2d = ny * nx;
  const nzMask = temporalSigMask && stride2d > 0 ? Math.max(1, Math.floor(temporalSigMask.length / stride2d)) : 1;
  const zLayerIdx =
    nzMask > 1
      ? ctx.plotType === "volume"
        ? ctx.isDepthVolume && ctx.flipDepthZ
          ? Math.max(0, Math.min(nzMask - 1, Math.round((((ctx.zRange[0] ?? -1) + 1) * 0.5) * (nzMask - 1))))
          : Math.max(0, Math.min(nzMask - 1, Math.round((((ctx.zRange[1] ?? 1) + 1) * 0.5) * (nzMask - 1))))
        : Math.max(0, Math.min(nzMask - 1, Math.round(animProg * (nzMask - 1))))
      : 0;

  // Memoize aligned coordinates & basin mask separately from zLayerIdx/animProg so scrubbing layers never reallocates
  const alignedCoords = useMemo(() => {
    if (!rawYArray?.length || !xArray?.length || ny <= 0 || nx <= 0) return null;
    return {
      effY: rawYArray.length === ny ? rawYArray : alignCoordArray(rawYArray, ny),
      effX: xArray.length === nx ? xArray : alignLonCoordArray(xArray, nx),
    };
  }, [rawYArray, xArray, ny, nx]);

  const memoBasinMask = useMemo(() => {
    if (!active || selectedBasinId === 0 || !alignedCoords) return null;
    return buildGridBasinMask(selectedBasinId, alignedCoords.effY, alignedCoords.effX);
  }, [active, selectedBasinId, alignedCoords]);

  const volumeFieldValues = useMemo(() => {
    if (!active || ctx.plotType !== "volume") return null;
    const vr0 = valueRange[0] ?? 0;
    const vr1 = valueRange[1] ?? 1;
    if (vr0 <= 1e-6 && vr1 >= 1 - 1e-6) return null;
    if (analysisMode && analysisArray && analysisArray.length >= stride2d) {
      return analysisArray;
    }
    try {
      const raw = GetCurrentArray();
      return raw && raw.length >= stride2d ? raw : null;
    } catch {
      return null;
    }
  }, [active, ctx.plotType, valueRange, analysisMode, analysisArray, stride2d, mainTextures]);

  const sampled = useMemo(() => {
    if (!active || !temporalSigMask || !alignedCoords) return null;
    return sampleStipplingPositions({
      sigMask: temporalSigMask,
      ny,
      nx,
      rawYArray: alignedCoords.effY,
      xArray: alignedCoords.effX,
      ctx,
      selectedBasinId,
      targetSpacingDeg: 3.0,
      maxPoints: MAX_STIPPLE_PTS,
      zLayerIdx,
      precomputedBasinMask: memoBasinMask,
      fieldValues: volumeFieldValues,
      valueScale: valueScales?.[0] ?? null,
      valueRange: [valueRange[0] ?? 0, valueRange[1] ?? 1],
    });
  }, [
    active,
    temporalSigMask,
    ny,
    nx,
    alignedCoords,
    ctx,
    selectedBasinId,
    zLayerIdx,
    memoBasinMask,
    volumeFieldValues,
    valueScales,
    valueRange,
  ]);

  const dotResources = useMemo(() => {
    const geo = new THREE.PlaneGeometry(1, 1);
    const tex = buildStippleDotTexture();
    const mat = new THREE.MeshBasicMaterial({
      map: tex,
      transparent: true,
      alphaTest: 0.04,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    return { geo, tex, mat };
  }, []);

  useEffect(() => {
    return () => {
      dotResources.geo.dispose();
      dotResources.mat.dispose();
      dotResources.tex?.dispose();
      invalidateThree();
      safeInvalidate();
    };
  }, [dotResources, invalidateThree]);

  const dotDiameter = useMemo(() => {
    if (ctx.plotType === "sphere") return 0.0175;
    if (ctx.plotType === "volume") {
      return Math.max(0.014, Math.min(0.024, (ctx.shape.x || 2) * 0.009));
    }
    return 0.0125;
  }, [ctx.plotType, ctx.shape.x]);

  useEffect(() => {
    const mesh = meshRef.current;
    if (mesh) {
      const count = sampled?.count ?? 0;
      mesh.count = count;
      if (count > 0 && sampled) {
        const dummy = new THREE.Object3D();
        for (let i = 0; i < count; i++) {
          dummy.position.set(
            sampled.positions[i * 3],
            sampled.positions[i * 3 + 1],
            sampled.positions[i * 3 + 2]
          );
          dummy.quaternion.set(
            sampled.quaternions[i * 4],
            sampled.quaternions[i * 4 + 1],
            sampled.quaternions[i * 4 + 2],
            sampled.quaternions[i * 4 + 3]
          );
          dummy.scale.set(dotDiameter, dotDiameter, 1);
          dummy.updateMatrix();
          mesh.setMatrixAt(i, dummy.matrix);
        }
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
    invalidateThree();
    safeInvalidate();
    return () => {
      invalidateThree();
      safeInvalidate();
    };
  }, [sampled, dotDiameter, active, temporalSigMask, invalidateThree]);

  if (!active) return null;

  return (
    <instancedMesh
      ref={meshRef}
      name="significance-stippling-overlay"
      args={[dotResources.geo, dotResources.mat, MAX_STIPPLE_PTS]}
      visible={(sampled?.count ?? 0) > 0}
      frustumCulled={false}
      renderOrder={11}
    />
  );
};

/**
 * C) QcOutlierOverlay: warm amber/rose diamond ring markers locating |z| > 4σ outliers
 * on Sphere, FlatMap, and true 3D Volume depth coordinates (hidden during static/MP4 exports).
 */
export const QcOutlierOverlay: React.FC<{ ctx: OverlayProjectionContext }> = ({ ctx }) => {
  const invalidateThree = useThree((s) => s.invalidate);
  const qcOutlierMarkers = usePlotStore((s) => s.qcOutlierMarkers);
  const hideAxisControls = useImageExportStore((s) => s.hideAxisControls);

  const haloRef = useRef<THREE.InstancedMesh | null>(null);
  const roseRef = useRef<THREE.InstancedMesh | null>(null);
  const amberRef = useRef<THREE.InstancedMesh | null>(null);

  const active = Boolean(qcOutlierMarkers.length > 0 && !hideAxisControls);

  const projected = useMemo(() => {
    if (!active) return [];
    return projectQcOutlierMarkers(qcOutlierMarkers, ctx);
  }, [active, qcOutlierMarkers, ctx]);

  const res = useMemo(() => {
    const haloGeo = new THREE.CircleGeometry(1.32, 4);
    const roseGeo = new THREE.RingGeometry(0.62, 1.06, 4);
    const amberGeo = new THREE.RingGeometry(0.28, 0.62, 4);
    const haloMat = new THREE.MeshBasicMaterial({
      color: "#090d16",
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const roseMat = new THREE.MeshBasicMaterial({
      color: "#f43f5e",
      transparent: true,
      opacity: 0.96,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const amberMat = new THREE.MeshBasicMaterial({
      color: "#fbbf24",
      transparent: true,
      opacity: 0.96,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    return { haloGeo, roseGeo, amberGeo, haloMat, roseMat, amberMat };
  }, []);

  useEffect(() => {
    return () => {
      res.haloGeo.dispose();
      res.roseGeo.dispose();
      res.amberGeo.dispose();
      res.haloMat.dispose();
      res.roseMat.dispose();
      res.amberMat.dispose();
      invalidateThree();
      safeInvalidate();
    };
  }, [res, invalidateThree]);

  useEffect(() => {
    const hMesh = haloRef.current;
    const rMesh = roseRef.current;
    const aMesh = amberRef.current;
    if (hMesh && rMesh && aMesh) {
      const count = projected.length;
      hMesh.count = count;
      rMesh.count = count;
      aMesh.count = count;
      if (count > 0) {
        const dummy = new THREE.Object3D();
        const normal = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        for (let i = 0; i < count; i++) {
          const m = projected[i];
          quat.set(m.quaternion[0], m.quaternion[1], m.quaternion[2], m.quaternion[3]);
          normal.set(0, 0, 1).applyQuaternion(quat);

          dummy.quaternion.copy(quat);
          dummy.scale.set(m.radius, m.radius, 1);

          dummy.position.set(m.position[0], m.position[1], m.position[2]);
          dummy.updateMatrix();
          hMesh.setMatrixAt(i, dummy.matrix);

          dummy.position
            .set(m.position[0], m.position[1], m.position[2])
            .addScaledVector(normal, 0.0007);
          dummy.updateMatrix();
          rMesh.setMatrixAt(i, dummy.matrix);

          dummy.position
            .set(m.position[0], m.position[1], m.position[2])
            .addScaledVector(normal, 0.0014);
          dummy.updateMatrix();
          aMesh.setMatrixAt(i, dummy.matrix);
        }
        hMesh.instanceMatrix.needsUpdate = true;
        rMesh.instanceMatrix.needsUpdate = true;
        aMesh.instanceMatrix.needsUpdate = true;
      }
    }
    invalidateThree();
    safeInvalidate();
    return () => {
      invalidateThree();
      safeInvalidate();
    };
  }, [projected, active, qcOutlierMarkers, invalidateThree]);

  if (!active) return null;

  return (
    <group name="qc-outlier-overlay" visible={projected.length > 0}>
      <instancedMesh
        ref={haloRef}
        args={[res.haloGeo, res.haloMat, MAX_QC_OUTLIER_PTS]}
        frustumCulled={false}
        renderOrder={18}
      />
      <instancedMesh
        ref={roseRef}
        args={[res.roseGeo, res.roseMat, MAX_QC_OUTLIER_PTS]}
        frustumCulled={false}
        renderOrder={19}
      />
      <instancedMesh
        ref={amberRef}
        args={[res.amberGeo, res.amberMat, MAX_QC_OUTLIER_PTS]}
        frustumCulled={false}
        renderOrder={20}
      />
    </group>
  );
};

export const RegionAndStippleOverlays: React.FC = () => {
  const invalidateThree = useThree((s) => s.invalidate);
  const { analysisMode, analysisDim } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      analysisDim: s.analysisDim,
    }))
  );
  const ctx = useOverlayProjectionContext();
  // Hide geographic spatial overlays when GPU non-spatial axis reduction (axis=1 lat or axis=2 lon) replaces map axes
  const hideForNonSpatialReduction = Boolean(
    analysisMode && (analysisDim === 1 || analysisDim === 2)
  );

  useEffect(() => {
    invalidateThree();
    safeInvalidate();
    return () => {
      invalidateThree();
      safeInvalidate();
    };
  }, [hideForNonSpatialReduction, invalidateThree]);

  if (hideForNonSpatialReduction) return null;

  return (
    <group name="region-and-stipple-overlays">
      <SignificanceStipplingOverlay ctx={ctx} />
      <RegionBoxOverlay ctx={ctx} />
      <QcOutlierOverlay ctx={ctx} />
    </group>
  );
};
