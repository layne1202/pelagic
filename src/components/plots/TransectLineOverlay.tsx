"use client";
import React, { useEffect, useMemo } from "react";
import * as THREE from "three";
import proj4 from "proj4";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useShallow } from "zustand/shallow";
import { buildGreatCirclePath } from "@/lib/transect";
import { DEFAULT_NATIVE_CRS, detectPresetId, PROJECTION_PRESETS } from "@/data/geo/projectionPresets";
import { useDimAxis, useGeoDimAxis } from "@/hooks";
import { isUniformStep, unwrapMonotonicLon } from "@/gpu/textures/ProjectionTexture";

function geoToSphere(lon: number, lat: number, r = 1.006): THREE.Vector3 {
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
 * Displays picked A→B transect endpoints and great-circle arc on BOTH Sphere and FlatMap views.
 */
export const TransectLineOverlay = () => {
  const { transectPoints, plotType, destCRS, nativeCRS, is360Deg } = usePlotStore(
    useShallow((s) => ({
      transectPoints: s.transectPoints,
      plotType: s.plotType,
      destCRS: s.destCRS,
      nativeCRS: s.nativeCRS,
      is360Deg: s.is360Deg,
    }))
  );
  const { borderCompatible, shape, remapTexture } = useGlobalStore(
    useShallow((s) => ({
      borderCompatible: s.borderCompatible,
      shape: s.shape,
      remapTexture: s.remapTexture,
    }))
  );
  const geoAxis = useGeoDimAxis();
  const dimAxis = useDimAxis();

  const isSphere = plotType === "sphere";
  const isFlat = plotType === "flat";
  const visible = (isSphere || isFlat) && borderCompatible && transectPoints.length > 0;
  const useProjected = Boolean(destCRS && remapTexture);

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
    const isGlobal = is360Deg || wasWrapped || (xMax - xMin) >= 350;
    const nonUniY = !useProjected && !isUniformStep(Array.from(ya, Number), false);
    return {
      xBounds: [xMin - dx, xMax + dx] as [number, number],
      yBounds: [yMin - dy, yMax + dy] as [number, number],
      unwrappedX: workX,
      nonUniformY: nonUniY,
      globalLon: isGlobal,
    };
  }, [useProjected, dimAxis.xArray, dimAxis.yArray, geoAxis.xArray, geoAxis.yArray, is360Deg]);

  const toWorld = useMemo(() => {
    if (isSphere) return (lon: number, lat: number, r = 1.012) => geoToSphere(lon, lat, r);
    const halfW = 1;
    const halfH = shape.x > 0 ? shape.y / shape.x : 0.5;
    const yArrAsc = geoAxis.yArray;
    return (lon: number, lat: number): THREE.Vector3 | null => {
      if (polarHemisphere === "north" && lat < -0.5) return null;
      if (polarHemisphere === "south" && lat > 0.5) return null;
      const xSpan = xBounds[1] - xBounds[0];
      const ySpan = yBounds[1] - yBounds[0];
      if (Math.abs(xSpan) < 1e-12 || Math.abs(ySpan) < 1e-12) return null;

      let fx: number;
      let fy: number;
      if (useProjected && proj) {
        try {
          const fwd = proj.forward([lon, lat]);
          if (!Number.isFinite(fwd[0]) || !Number.isFinite(fwd[1])) return null;
          fx = (fwd[0] - xBounds[0]) / xSpan;
          fy = (fwd[1] - yBounds[0]) / ySpan;
        } catch {
          return null;
        }
      } else {
        // Wrap longitude into [xBounds[0], xBounds[1]] for 0..360 or JAMSTEC unprojected arrays
        let px = lon;
        if (globalLon) {
          px = (((lon - xBounds[0]) % 360) + 360) % 360 + xBounds[0];
        }
        if (unwrappedX && unwrappedX.length >= 2 && unwrappedX[0] > unwrappedX[unwrappedX.length - 1]) {
          fx = 1 - (px - xBounds[0]) / xSpan;
        } else {
          fx = (px - xBounds[0]) / xSpan;
        }
        if (nonUniformY && yArrAsc?.length >= 2) {
          const fIdx = fractionalIndexAsc(yArrAsc, lat);
          if (fIdx === null) return null;
          fy = (fIdx + 0.5) / yArrAsc.length;
        } else {
          fy = (lat - yBounds[0]) / ySpan;
        }
      }
      if (!Number.isFinite(fx) || !Number.isFinite(fy)) return null;
      if (fx < -0.02 || fx > 1.02 || fy < -0.02 || fy > 1.02) return null;
      return new THREE.Vector3(-halfW + fx * (2 * halfW), -halfH + fy * (2 * halfH), 0.015);
    };
  }, [isSphere, shape.x, shape.y, useProjected, proj, polarHemisphere, xBounds, yBounds, unwrappedX, nonUniformY, globalLon, geoAxis.yArray]);

  const lineObj = useMemo(() => {
    if (!visible || transectPoints.length < 2) return null;
    const rawPts = buildGreatCirclePath(transectPoints[0], transectPoints[1], 80);
    const segPositions: number[] = [];
    let prev: THREE.Vector3 | null = null;
    for (const p of rawPts) {
      const w = toWorld(p.lon, p.lat, 1.008);
      if (!w) { prev = null; continue; }
      if (prev) {
        // Avoid horizontal wrap-jump line across the ±180° edge on flat maps
        if (isFlat && (Math.abs(w.x - prev.x) > 0.8 || Math.abs(w.y - prev.y) > 0.8)) {
          prev = w;
          continue;
        }
        segPositions.push(prev.x, prev.y, prev.z, w.x, w.y, w.z);
      }
      prev = w;
    }
    if (segPositions.length === 0) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(segPositions, 3));
    const mat = new THREE.LineBasicMaterial({ color: "#38bdf8", linewidth: 2 });
    return new THREE.LineSegments(geo, mat);
  }, [visible, transectPoints, toWorld, isFlat]);

  useEffect(() => {
    return () => {
      if (lineObj) {
        lineObj.geometry.dispose();
        (lineObj.material as THREE.Material).dispose();
      }
    };
  }, [lineObj]);

  if (!visible) return null;

  return (
    <group>
      {transectPoints.map((pt, idx) => {
        const pos = toWorld(pt.lon, pt.lat, 1.012);
        if (!pos) return null;
        return (
          <mesh key={`tp-${idx}`} position={pos}>
            <sphereGeometry args={[isSphere ? 0.022 : 0.028, 16, 16]} />
            <meshBasicMaterial color={idx === 0 ? "#22c55e" : "#f97316"} />
          </mesh>
        );
      })}
      {lineObj && <primitive object={lineObj} />}
    </group>
  );
};
