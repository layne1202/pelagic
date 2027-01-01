"use client";
import React, { useEffect, useMemo } from "react";
import * as THREE from "three/webgpu";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import { LineSegments2 } from "three/addons/lines/webgpu/LineSegments2.js";
import proj4 from "proj4";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useShallow } from "zustand/shallow";
import { buildGreatCirclePath } from "@/lib/transect";
import {
  computeVolumeLonShift,
  DEFAULT_NATIVE_CRS,
  detectPresetId,
  PROJECTION_PRESETS,
} from "@/data/geo/projectionPresets";
import { useAxisIndices, useDimAxis, useGeoDimAxis } from "@/hooks";
import { isUniformStep, unwrapMonotonicLon } from "@/gpu/textures/ProjectionTexture";
import {
  detectVolumeAxisLayout,
  detectVolumeVerticalDomain,
  estimateSurfaceLandOceanCoverage,
} from "@/lib/axisOrientation";
import { GetCurrentArray } from "@/lib/helpers";

export interface TransectProjectionContext {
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
}

function geoToSphere(lon: number, lat: number, r = 1.008): THREE.Vector3 {
  const radLat = (lat * Math.PI) / 180;
  const radLon = (-lon * Math.PI) / 180;
  return new THREE.Vector3(
    Math.cos(radLat) * Math.cos(radLon) * r,
    Math.sin(radLat) * r,
    Math.cos(radLat) * Math.sin(radLon) * r
  );
}

function fractionalIndexAsc(arr: ArrayLike<number>, value: number): number | null {
  const n = arr.length;
  if (n < 2) return 0;
  const first = Number(arr[0]);
  const last = Number(arr[n - 1]);
  if (value < first || value > last) return null;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (Number(arr[mid]) < value) lo = mid;
    else hi = mid;
  }
  const v0 = Number(arr[lo]);
  const v1 = Number(arr[hi]);
  const d = v1 - v0;
  return Math.abs(d) > 1e-12 ? lo + (value - v0) / d : lo;
}

/**
 * Projects a geographic `(lon, lat)` transect point onto world space across
 * Sphere, FlatMap (native or reprojected), and 3D Volume (strictly pinned to the top surface
 * honoring `centralLon` shift, `flipDepthZ`, `xRange`/`yRange`/`zRange`, and non-uniform latitudes).
 */
export function projectTransectPointToWorld(
  lon: number,
  lat: number,
  ctx: TransectProjectionContext,
  lift = 0.014
): THREE.Vector3 | null {
  if (!ctx.borderCompatible || !Number.isFinite(lon) || !Number.isFinite(lat)) return null;

  if (ctx.plotType === "sphere") {
    return geoToSphere(lon, lat, 1 + lift);
  }
  if (ctx.plotType !== "flat" && ctx.plotType !== "volume") {
    return null;
  }

  const xSpan = ctx.xBounds[1] - ctx.xBounds[0];
  const ySpan = ctx.yBounds[1] - ctx.yBounds[0];
  if (Math.abs(xSpan) < 1e-12 || Math.abs(ySpan) < 1e-12) return null;

  const useProj = ctx.plotType === "flat" && ctx.useProjected && Boolean(ctx.projForward);
  if (useProj) {
    if (ctx.polarHemisphere === "north" && lat < -0.5) return null;
    if (ctx.polarHemisphere === "south" && lat > 0.5) return null;
  }

  let fx: number;
  let fy: number;
  if (useProj && ctx.projForward) {
    try {
      const fwd = ctx.projForward([lon, lat]);
      if (!Number.isFinite(fwd[0]) || !Number.isFinite(fwd[1])) return null;
      fx = (fwd[0] - ctx.xBounds[0]) / xSpan;
      fy = (fwd[1] - ctx.yBounds[0]) / ySpan;
    } catch {
      return null;
    }
  } else {
    let px = lon;
    if (ctx.globalLon) {
      px = ((((lon - ctx.xBounds[0]) % 360) + 360) % 360) + ctx.xBounds[0];
    } else if (ctx.xBounds[0] >= 0 && lon < 0) {
      px = lon + 360;
    } else if (ctx.xBounds[1] <= 181 && lon > 180) {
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
  if (fx < -0.02 || fx > 1.02 || fy < -0.02 || fy > 1.02) return null;

  if (ctx.plotType === "flat") {
    const halfW = 1;
    const halfH = ctx.shape.x > 0 ? ctx.shape.y / ctx.shape.x : 0.5;
    return new THREE.Vector3(-halfW + fx * (2 * halfW), -halfH + fy * (2 * halfH), lift);
  }

  // Volume (DataCube): strictly anchored to the top surface (depth cube) or front face (time cube)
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

  const lzTop = (ctx.isDepthVolume && ctx.flipDepthZ ? -ctx.zRange[0] : ctx.zRange[1]) * halfZ;
  const lz = lzTop + lift;

  if (ctx.isDepthVolume) {
    // DataCube rotates depth volumes by Rx(-90°): (lx, ly, lz) -> (lx, +lz, -ly)
    return new THREE.Vector3(lx, lz, -ly);
  }
  return new THREE.Vector3(lx, ly, lz);
}

/**
 * Builds great-circle segment positions `[x0,y0,z0, x1,y1,z1, ...]` cleanly split across
 * horizontal projection / antimeridian / central-meridian wrap seams.
 */
export function buildTransectWorldSegments(
  ptA: { lon: number; lat: number },
  ptB: { lon: number; lat: number },
  ctx: TransectProjectionContext,
  samples = 96,
  lift = 0.012
): number[] {
  const rawPts = buildGreatCirclePath(ptA, ptB, samples);
  const segPositions: number[] = [];
  const flatMapWidth = 2.0;
  const flatSeamThreshold = flatMapWidth * 0.35;
  const seamJumpX =
    ctx.plotType === "volume"
      ? Math.max(0.4, ctx.shape.x * 0.35)
      : ctx.plotType === "flat"
        ? flatSeamThreshold
        : Infinity;
  const seamJumpY =
    ctx.plotType === "volume"
      ? Math.max(0.4, ctx.shape.y * 0.35)
      : ctx.plotType === "flat"
        ? flatSeamThreshold
        : Infinity;

  let prev: THREE.Vector3 | null = null;
  let prevPt: { lon: number; lat: number } | null = null;
  for (const p of rawPts) {
    const w = projectTransectPointToWorld(p.lon, p.lat, ctx, lift);
    if (!w) {
      prev = null;
      prevPt = null;
      continue;
    }
    if (prev && prevPt) {
      if (ctx.plotType === "volume" && ctx.isDepthVolume) {
        if (Math.abs(w.x - prev.x) > seamJumpX || Math.abs(w.z - prev.z) > seamJumpY) {
          prev = w;
          prevPt = p;
          continue;
        }
      } else if (ctx.plotType === "flat") {
        const dx = Math.abs(w.x - prev.x);
        const dy = Math.abs(w.y - prev.y);
        const dist = Math.hypot(dx, dy);
        // Break across standard map seams (> 0.35 of map width) AND high-latitude pseudocylindrical
        // seams (Sinusoidal/Mollweide where parallel width shrinks as 2 * cos(lat))
        let isSeamJump = dist > flatSeamThreshold || dx > seamJumpX || dy > seamJumpY;
        if (!isSeamJump && ctx.useProjected && !ctx.polarHemisphere && Math.sign(w.x) !== Math.sign(prev.x)) {
          const avgLatRad = (Math.min(89, (Math.abs(p.lat) + Math.abs(prevPt.lat)) * 0.5) * Math.PI) / 180;
          const localParallelThresh = Math.max(0.06, flatMapWidth * 0.35 * Math.cos(avgLatRad));
          if (dx > localParallelThresh) {
            isSeamJump = true;
          }
        }
        if (isSeamJump) {
          prev = w;
          prevPt = p;
          continue;
        }
      } else if (ctx.plotType !== "sphere") {
        if (Math.abs(w.x - prev.x) > seamJumpX || Math.abs(w.y - prev.y) > seamJumpY) {
          prev = w;
          prevPt = p;
          continue;
        }
      }
      segPositions.push(prev.x, prev.y, prev.z, w.x, w.y, w.z);
    }
    prev = w;
    prevPt = p;
  }
  return segPositions;
}

function createEndpointLabelTexture(label: "A" | "B", bgColor: string): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const size = 96;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.clearRect(0, 0, size, size);
  const cx = size / 2;
  const cy = size / 2;
  const r = size * 0.38;

  // Dark outer drop halo for legibility over bright colormaps
  ctx.beginPath();
  ctx.arc(cx, cy, r + 5, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(9, 13, 22, 0.88)";
  ctx.fill();

  // Crisp white collar
  ctx.beginPath();
  ctx.arc(cx, cy, r + 1.5, 0, Math.PI * 2);
  ctx.fillStyle = "#ffffff";
  ctx.fill();

  // Colored badge fill
  ctx.beginPath();
  ctx.arc(cx, cy, r - 2.5, 0, Math.PI * 2);
  ctx.fillStyle = bgColor;
  ctx.fill();

  // High-contrast bold letter
  ctx.fillStyle = "#ffffff";
  ctx.font = "700 42px Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, cx, cy + 2);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

interface EndpointMarkerProps {
  label: "A" | "B";
  color: string;
  position: THREE.Vector3;
  normalOffset: THREE.Vector3;
  pinRadius: number;
  spriteScale: number;
}

const TransectEndpointMarker: React.FC<EndpointMarkerProps> = ({
  label,
  color,
  position,
  normalOffset,
  pinRadius,
  spriteScale,
}) => {
  const { pinGeo, haloGeo, collarGeo, pinMat, haloMat, collarMat, spriteMat, spriteTex } = useMemo(() => {
    const tex = createEndpointLabelTexture(label, color);
    return {
      pinGeo: new THREE.SphereGeometry(pinRadius, 18, 18),
      collarGeo: new THREE.SphereGeometry(pinRadius * 1.28, 18, 18),
      haloGeo: new THREE.SphereGeometry(pinRadius * 1.55, 18, 18),
      pinMat: new THREE.MeshBasicMaterial({ color }),
      collarMat: new THREE.MeshBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.92, depthWrite: false }),
      haloMat: new THREE.MeshBasicMaterial({ color: "#090d16", transparent: true, opacity: 0.72, depthWrite: false }),
      spriteMat: tex
        ? new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: true, depthWrite: false })
        : null,
      spriteTex: tex,
    };
  }, [label, color, pinRadius]);

  useEffect(() => {
    return () => {
      pinGeo.dispose();
      collarGeo.dispose();
      haloGeo.dispose();
      pinMat.dispose();
      collarMat.dispose();
      haloMat.dispose();
      spriteMat?.dispose();
      spriteTex?.dispose();
    };
  }, [pinGeo, collarGeo, haloGeo, pinMat, collarMat, haloMat, spriteMat, spriteTex]);

  const spritePos: [number, number, number] = [
    position.x + normalOffset.x,
    position.y + normalOffset.y,
    position.z + normalOffset.z,
  ];

  return (
    <group>
      <mesh position={position} geometry={haloGeo} material={haloMat} renderOrder={7} />
      <mesh position={position} geometry={collarGeo} material={collarMat} renderOrder={8} />
      <mesh position={position} geometry={pinGeo} material={pinMat} renderOrder={9} />
      {spriteMat && (
        <sprite position={spritePos} scale={[spriteScale, spriteScale, 1]} material={spriteMat} renderOrder={12} />
      )}
    </group>
  );
};

/**
 * Displays picked A→B transect endpoints (A / B ringed badges) and crisp great-circle line
 * across Sphere, FlatMap (native & projected), and 3D Volume (pinned strictly to top surface).
 */
export const TransectLineOverlay = () => {
  const {
    transectPoints,
    transectMode,
    showCrossSection,
    crossSectionAxis,
    plotType,
    destCRS,
    nativeCRS,
    is360Deg,
    centralLon,
    xRange,
    yRange,
    zRange,
    fillValue,
  } = usePlotStore(
    useShallow((s) => ({
      transectPoints: s.transectPoints,
      transectMode: s.transectMode,
      showCrossSection: s.showCrossSection,
      crossSectionAxis: s.crossSectionAxis,
      plotType: s.plotType,
      destCRS: s.destCRS,
      nativeCRS: s.nativeCRS,
      is360Deg: s.is360Deg,
      centralLon: s.centralLon,
      xRange: s.xRange,
      yRange: s.yRange,
      zRange: s.zRange,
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
  const { zIdx } = useAxisIndices();
  const geoAxis = useGeoDimAxis();
  const dimAxis = useDimAxis();

  const isSphere = plotType === "sphere";
  const isFlat = plotType === "flat";
  const isVolume = plotType === "volume";
  const isTransectActive = transectMode || (showCrossSection && crossSectionAxis === "transect");
  const visible = (isSphere || isFlat || isVolume) && borderCompatible && isTransectActive && transectPoints.length > 0;
  const useProjected = Boolean(isFlat && destCRS && remapTexture);

  const volLayout = useMemo(
    () => detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]),
    [dimNames, dimUnits, zIdx]
  );
  const isDepthVolume = isVolume && volLayout === "depth";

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
        zArray: geoAxis.zArray,
        landValidRatio: surfaceCoverage?.landValidRatio ?? null,
        oceanValidRatio: surfaceCoverage?.oceanValidRatio ?? null,
        varName: variable,
      }),
    [dimNames, dimUnits, zIdx, geoAxis.zArray, surfaceCoverage, variable]
  );

  const proj = useMemo(() => {
    if (!useProjected || !destCRS) return undefined;
    try {
      return proj4(nativeCRS || DEFAULT_NATIVE_CRS, destCRS);
    } catch {
      return undefined;
    }
  }, [useProjected, nativeCRS, destCRS]);

  const polarHemisphere = useMemo(() => {
    if (!useProjected || !destCRS) return undefined;
    const id = detectPresetId(destCRS);
    return PROJECTION_PRESETS.find((p) => p.id === id)?.polarHemisphere;
  }, [useProjected, destCRS]);

  const { xBounds, yBounds, unwrappedX, nonUniformY, globalLon, lonShift } = useMemo(() => {
    const xa = useProjected ? dimAxis.xArray : geoAxis.xArray;
    const ya = useProjected ? dimAxis.yArray : geoAxis.yArray;
    if (!xa?.length || !ya?.length || xa.length < 2 || ya.length < 2) {
      return {
        xBounds: [-180, 180] as [number, number],
        yBounds: [-90, 90] as [number, number],
        unwrappedX: null as number[] | null,
        nonUniformY: false,
        globalLon: true,
        lonShift: 0,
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
    const isGlobal = is360Deg || wasWrapped || xMax - xMin >= 350;
    const nonUniY = !useProjected && !isUniformStep(Array.from(ya, Number), false);
    const shift =
      isVolume && !useProjected && isGlobal
        ? computeVolumeLonShift({
            lonMinDeg: xMin,
            lonMaxDeg: xMax,
            is360Deg,
            centralLon,
          })
        : 0;
    return {
      xBounds: [xMin - dx, xMax + dx] as [number, number],
      yBounds: [yMin - dy, yMax + dy] as [number, number],
      unwrappedX: workX,
      nonUniformY: nonUniY,
      globalLon: isGlobal,
      lonShift: shift,
    };
  }, [useProjected, dimAxis.xArray, dimAxis.yArray, geoAxis.xArray, geoAxis.yArray, is360Deg, isVolume, centralLon]);

  const projCtx = useMemo<TransectProjectionContext>(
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
      projForward: proj ? (pt) => proj.forward(pt) as [number, number] : null,
      polarHemisphere,
      isDepthVolume,
      flipDepthZ: verticalDomain.flipVerticalZ,
      lonShift,
      xRange: [xRange[0] ?? -1, xRange[1] ?? 1],
      yRange: [yRange[0] ?? -1, yRange[1] ?? 1],
      zRange: [zRange[0] ?? -1, zRange[1] ?? 1],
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
      proj,
      polarHemisphere,
      isDepthVolume,
      verticalDomain.flipVerticalZ,
      lonShift,
      xRange,
      yRange,
      zRange,
    ]
  );

  // Crisp WebGPU true-width dual-pass great-circle line (dark casing + bright cyan core)
  const { haloLine, coreLine, lineGeo, haloMat, coreMat } = useMemo(() => {
    if (!visible || transectPoints.length < 2) {
      return { haloLine: null, coreLine: null, lineGeo: null, haloMat: null, coreMat: null };
    }
    const lineLift = isSphere ? 0.008 : isVolume ? 0.012 : 0.015;
    const segPositions = buildTransectWorldSegments(transectPoints[0], transectPoints[1], projCtx, 96, lineLift);
    if (segPositions.length === 0) {
      return { haloLine: null, coreLine: null, lineGeo: null, haloMat: null, coreMat: null };
    }
    const geo = new LineSegmentsGeometry().setPositions(segPositions);
    const hMat = new THREE.Line2NodeMaterial({
      color: 0x090d16,
      linewidth: isVolume ? 5.2 : 4.5,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
    });
    const cMat = new THREE.Line2NodeMaterial({
      color: 0x38bdf8,
      linewidth: isVolume ? 2.8 : 2.4,
      transparent: true,
      opacity: 0.98,
      depthWrite: false,
    });
    const hLine = new LineSegments2(geo, hMat);
    hLine.renderOrder = 5;
    const cLine = new LineSegments2(geo, cMat);
    cLine.renderOrder = 6;
    return { haloLine: hLine, coreLine: cLine, lineGeo: geo, haloMat: hMat, coreMat: cMat };
  }, [visible, transectPoints, projCtx, isSphere, isVolume]);

  useEffect(() => {
    return () => {
      lineGeo?.dispose();
      haloMat?.dispose();
      coreMat?.dispose();
    };
  }, [lineGeo, haloMat, coreMat]);

  if (!visible) return null;

  const pinLift = isSphere ? 0.012 : isVolume ? 0.016 : 0.018;
  const pinRadius = isSphere ? 0.022 : isVolume ? 0.028 : 0.024;
  const spriteScale = isSphere ? 0.082 : isVolume ? 0.115 : 0.088;

  return (
    <group>
      {haloLine && <primitive object={haloLine} />}
      {coreLine && <primitive object={coreLine} />}
      {transectPoints.map((pt, idx) => {
        const pos = projectTransectPointToWorld(pt.lon, pt.lat, projCtx, pinLift);
        if (!pos) return null;
        const normalOffset = isSphere
          ? pos.clone().normalize().multiplyScalar(0.08)
          : isVolume && isDepthVolume
            ? new THREE.Vector3(0, 0.09, 0)
            : new THREE.Vector3(0, 0.055, 0.04);
        return (
          <TransectEndpointMarker
            key={`tp-${idx}`}
            label={idx === 0 ? "A" : "B"}
            color={idx === 0 ? "#22c55e" : "#f97316"}
            position={pos}
            normalOffset={normalOffset}
            pinRadius={pinRadius}
            spriteScale={spriteScale}
          />
        );
      })}
    </group>
  );
};
