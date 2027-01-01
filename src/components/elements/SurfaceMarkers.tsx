"use client";

import React, { useEffect, useMemo } from "react";
import * as THREE from "three";
import proj4 from "proj4";
import { useShallow } from "zustand/shallow";
import { usePlotStore, type SurfaceMarker } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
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
  resolveVolumeBorderSurface,
} from "@/lib/axisOrientation";
import { GetCurrentArray } from "@/lib/helpers";
import { safeInvalidate } from "@/lib/safeInvalidate";

export interface SurfaceMarkerProjectionContext {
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
  /** Effective volume border surface ('top' | 'bottom'); defaults to 'top'. */
  borderSurface?: "top" | "bottom";
  lonShift: number;
  xRange: [number, number];
  yRange: [number, number];
  zRange: [number, number];
}

export interface ProjectedSurfaceMarker {
  position: [number, number, number];
  quaternion: [number, number, number, number];
  radius: number;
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

const Z_AXIS = new THREE.Vector3(0, 0, 1);

/**
 * Pure projection from geographic/grid (lat, lon) to 3D surface placement:
 * - Sphere: strictly on globe surface at radius 1.012, tangent to outward normal
 * - FlatMap: strictly on map plane at z = +0.015 (respecting destCRS / centralLon / non-uniform lat)
 * - Volume: strictly on the TOP surface (depth volume y = topSurfaceY + 0.015) or front face (time volume),
 *   respecting volumeLonShift (centralLon) and clip bounds — NEVER a vertical rod piercing the cube.
 */
export function projectSurfaceMarkerToWorld(
  marker: Pick<SurfaceMarker, "lat" | "lon">,
  ctx: SurfaceMarkerProjectionContext
): ProjectedSurfaceMarker | null {
  const { lat, lon } = marker;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

  if (ctx.plotType === "sphere") {
    if (!ctx.borderCompatible) return null;
    const [nx, ny, nz] = geoToSphereUnit(lon, lat);
    const r = 1.012;
    const q = new THREE.Quaternion();
    if (nz < -0.999999) {
      q.set(0, 1, 0, 0);
    } else {
      q.setFromUnitVectors(Z_AXIS, new THREE.Vector3(nx, ny, nz));
    }
    return {
      position: [nx * r, ny * r, nz * r],
      quaternion: [q.x, q.y, q.z, q.w],
      radius: 0.024,
    };
  }

  if (ctx.plotType !== "flat" && ctx.plotType !== "volume") {
    return null;
  }

  if (ctx.useProjected) {
    if (ctx.polarHemisphere === "north" && lat < -0.5) return null;
    if (ctx.polarHemisphere === "south" && lat > 0.5) return null;
  }

  const xSpan = ctx.xBounds[1] - ctx.xBounds[0];
  const ySpan = ctx.yBounds[1] - ctx.yBounds[0];
  if (Math.abs(xSpan) < 1e-12 || Math.abs(ySpan) < 1e-12) return null;

  let fx: number;
  let fy: number;

  if (ctx.useProjected && ctx.projForward) {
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
  if (fx < -0.02 || fx > 1.02 || fy < -0.02 || fy > 1.02) return null;

  if (ctx.plotType === "flat") {
    const halfW = 1;
    const halfH = ctx.shape.x > 0 ? ctx.shape.y / ctx.shape.x : 0.5;
    return {
      position: [-halfW + fx * (2 * halfW), -halfH + fy * (2 * halfH), 0.015],
      quaternion: [0, 0, 0, 1],
      radius: 0.026,
    };
  }

  // Volume (DataCube): strictly on top surface (depth cube) or front face (time cube)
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

  const effectiveSurface = ctx.borderSurface ?? "top";
  const lz = ctx.isDepthVolume
    ? effectiveSurface === "bottom"
      ? (ctx.flipDepthZ ? -ctx.zRange[1] : ctx.zRange[0]) * halfZ - 0.015
      : (ctx.flipDepthZ ? -ctx.zRange[0] : ctx.zRange[1]) * halfZ + 0.015
    : effectiveSurface === "bottom"
      ? ctx.zRange[0] * halfZ - 0.015
      : ctx.zRange[1] * halfZ + 0.015;

  if (ctx.isDepthVolume) {
    // DataCube applies Rx(-90°) to depth volumes: (lx, ly, lz) -> (lx, +lz, -ly)
    return {
      position: [lx, lz, -ly],
      quaternion: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2],
      radius: 0.032,
    };
  }

  return {
    position: [lx, ly, lz],
    quaternion: [0, 0, 0, 1],
    radius: 0.032,
  };
}

interface MarkerBadgeProps {
  kind: "timeseries" | "profile";
  color: string;
  position: [number, number, number];
  quaternion: [number, number, number, number];
  radius: number;
}

const MarkerBadge: React.FC<MarkerBadgeProps> = ({ kind, color, position, quaternion, radius }) => {
  const isProfile = kind === "profile";
  const segs = isProfile ? 4 : 28;
  const rScale = isProfile ? 1.15 : 1.0;

  const geos = useMemo(() => {
    const r = radius * rScale;
    const halo = new THREE.CircleGeometry(r * 1.46, segs);
    const outerRing = new THREE.RingGeometry(r * 0.80, r * 1.26, segs);
    const whiteRing = new THREE.RingGeometry(r * 0.50, r * 0.80, segs);
    const core = new THREE.CircleGeometry(r * 0.50, isProfile ? 16 : 24);
    return { halo, outerRing, whiteRing, core };
  }, [radius, rScale, segs, isProfile]);

  const mats = useMemo(() => {
    const halo = new THREE.MeshBasicMaterial({
      color: "#090d16",
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const colored = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.98,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const white = new THREE.MeshBasicMaterial({
      color: "#ffffff",
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    return { halo, colored, white };
  }, [color]);

  useEffect(() => {
    return () => {
      geos.halo.dispose();
      geos.outerRing.dispose();
      geos.whiteRing.dispose();
      geos.core.dispose();
    };
  }, [geos]);

  useEffect(() => {
    return () => {
      mats.halo.dispose();
      mats.colored.dispose();
      mats.white.dispose();
    };
  }, [mats]);

  return (
    <group position={position} quaternion={quaternion}>
      <mesh geometry={geos.halo} material={mats.halo} position={[0, 0, 0]} renderOrder={12} />
      <mesh geometry={geos.outerRing} material={mats.colored} position={[0, 0, 0.0008]} renderOrder={13} />
      <mesh geometry={geos.whiteRing} material={mats.white} position={[0, 0, 0.0014]} renderOrder={14} />
      <mesh geometry={geos.core} material={mats.colored} position={[0, 0, 0.0020]} renderOrder={15} />
    </group>
  );
};

/**
 * Renders distinct surface-only station markers on Sphere, FlatMap, and Volume (top surface):
 * - Time Series: circular ring + solid core dot (◉)
 * - Depth Profile: rotated diamond outline + bright core dot (◈)
 */
export const SurfaceMarkers: React.FC = () => {
  const {
    surfaceMarkers,
    plotType,
    destCRS,
    nativeCRS,
    centralLon,
    is360Deg,
    xRange,
    yRange,
    zRange,
    volumeBorderPlacement,
    fillValue,
  } = usePlotStore(
    useShallow((s) => ({
      surfaceMarkers: s.surfaceMarkers,
      plotType: s.plotType,
      destCRS: s.destCRS,
      nativeCRS: s.nativeCRS,
      centralLon: s.centralLon,
      is360Deg: s.is360Deg,
      xRange: s.xRange,
      yRange: s.yRange,
      zRange: s.zRange,
      volumeBorderPlacement: s.volumeBorderPlacement,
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

  // Trigger demand-mode canvas repaint whenever markers or view settings change
  useEffect(() => {
    safeInvalidate();
  }, [surfaceMarkers, plotType, destCRS, centralLon, xRange, yRange, zRange, volumeBorderPlacement]);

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
  }, [useProjected, dimAxis.xArray, dimAxis.yArray, geoAxis.xArray, geoAxis.yArray, is360Deg, borderCompatible]);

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
        zArray: geoAxis.zArray,
        landValidRatio: surfaceCoverage?.landValidRatio ?? null,
        oceanValidRatio: surfaceCoverage?.oceanValidRatio ?? null,
        varName: variable,
      }),
    [dimNames, dimUnits, zIdx, geoAxis.zArray, surfaceCoverage, variable]
  );
  const flipDepthZ = useMemo(
    () => isDepthVolume && verticalDomain.flipVerticalZ,
    [isDepthVolume, verticalDomain.flipVerticalZ]
  );
  const borderSurface = useMemo<"top" | "bottom">(() => {
    if (isDepthVolume) {
      return resolveVolumeBorderSurface(volumeBorderPlacement, verticalDomain.defaultBorderSurface);
    }
    return volumeBorderPlacement === "bottom" ? "bottom" : "top";
  }, [isDepthVolume, volumeBorderPlacement, verticalDomain.defaultBorderSurface]);

  const lonShift = useMemo(() => {
    if (plotType !== "volume" || !borderCompatible || remapTexture) return 0;
    return computeVolumeLonShift({
      lonMinDeg: xBounds[0],
      lonMaxDeg: xBounds[1],
      is360Deg,
      centralLon,
    });
  }, [plotType, borderCompatible, remapTexture, xBounds, is360Deg, centralLon]);

  const projectedMarkers = useMemo(() => {
    if (!surfaceMarkers.length) return [];
    const ctx: SurfaceMarkerProjectionContext = {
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
      borderSurface,
      lonShift,
      xRange: [xRange[0] ?? -1, xRange[1] ?? 1],
      yRange: [yRange[0] ?? -1, yRange[1] ?? 1],
      zRange: [zRange[0] ?? -1, zRange[1] ?? 1],
    };
    const out: { marker: SurfaceMarker; projected: ProjectedSurfaceMarker }[] = [];
    for (const marker of surfaceMarkers) {
      const projected = projectSurfaceMarkerToWorld(marker, ctx);
      if (projected) out.push({ marker, projected });
    }
    return out;
  }, [
    surfaceMarkers,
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
    borderSurface,
    lonShift,
    xRange,
    yRange,
    zRange,
  ]);

  if (!projectedMarkers.length) return null;

  return (
    <group>
      {projectedMarkers.map(({ marker, projected }) => (
        <MarkerBadge
          key={`${marker.kind}-${marker.id}`}
          kind={marker.kind}
          color={marker.color}
          position={projected.position}
          quaternion={projected.quaternion}
          radius={projected.radius}
        />
      ))}
    </group>
  );
};
