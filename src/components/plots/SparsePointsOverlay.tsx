"use client";

import React, { useEffect, useMemo, useRef } from "react";
import * as THREE from "three/webgpu";
import proj4 from "proj4";
import { useShallow } from "zustand/shallow";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useAxisIndices, useDimAxis, useGeoDimAxis } from "@/hooks";
import { GetCurrentArray } from "@/lib/helpers";
import { evaluateColorMap } from "@/gpu/textures";
import { DEFAULT_NATIVE_CRS, detectPresetId, PROJECTION_PRESETS } from "@/data/geo/projectionPresets";
import { buildGridBasinMask } from "@/lib/oceanBasins";
import { safeInvalidate as invalidate } from "@/lib/safeInvalidate";

const MAX_PTS = 12000;

/**
 * Non-destructive crisp dot overlay for sparse gridded observation fields
 * (e.g. SOCAT ship-track fCO2 ~0.4–2%, daily satellite soil-moisture swaths ~1–2%)
 * rendered on Flat Map (BOTH unprojected and proj4-projected) using fixed-capacity WebGPU InstancedMesh.
 */
export const SparsePointsOverlay: React.FC = () => {
  const {
    plotType, sparseBoost, sparseInfo, sparseViewMode, animProg,
    cScale, cOffset, destCRS, nativeCRS, selectedBasinId
  } = usePlotStore(
    useShallow((s) => ({
      plotType: s.plotType,
      sparseBoost: s.sparseBoost,
      sparseInfo: s.sparseInfo,
      sparseViewMode: s.sparseViewMode,
      animProg: s.animProg,
      cScale: s.cScale,
      cOffset: s.cOffset,
      destCRS: s.destCRS,
      nativeCRS: s.nativeCRS,
      selectedBasinId: s.selectedBasinId,
    }))
  );
  const {
    dataShape, isFlat, shape, flipY, valueScales, borderCompatible,
    mainTextures, variable, remapTexture, dataVersion
  } = useGlobalStore(
    useShallow((s) => ({
      dataShape: s.dataShape,
      isFlat: s.isFlat,
      shape: s.shape,
      flipY: s.flipY,
      valueScales: s.valueScales,
      borderCompatible: s.borderCompatible,
      mainTextures: s.mainTextures,
      variable: s.variable,
      remapTexture: s.remapTexture,
      dataVersion: s.dataVersion,
    }))
  );
  const { colormapName, flipColormap } = useColormapStore(
    useShallow((s) => ({ colormapName: s.colormapName, flipColormap: s.flipColormap }))
  );

  const { xArray, yArray, rawYArray } = useGeoDimAxis();
  const dimAxis = useDimAxis();
  useAxisIndices();

  const haloRef = useRef<THREE.InstancedMesh | null>(null);
  const dotRef = useRef<THREE.InstancedMesh | null>(null);

  const active =
    plotType === "flat" &&
    borderCompatible &&
    sparseBoost &&
    sparseViewMode === "slice" &&
    Boolean(sparseInfo) &&
    xArray.length >= 2 &&
    yArray.length >= 2;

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

  const projBounds = useMemo(() => {
    if (!useProjected || !dimAxis.xArray?.length || !dimAxis.yArray?.length) return null;
    const xa = dimAxis.xArray;
    const ya = dimAxis.yArray;
    if (xa.length < 2 || ya.length < 2) return null;
    const minX = Math.min(Number(xa[0]), Number(xa[xa.length - 1]));
    const maxX = Math.max(Number(xa[0]), Number(xa[xa.length - 1]));
    const minY = Math.min(Number(ya[0]), Number(ya[ya.length - 1]));
    const maxY = Math.max(Number(ya[0]), Number(ya[ya.length - 1]));
    const dx = (maxX - minX) / Math.max(1, xa.length - 1) / 2;
    const dy = (maxY - minY) / Math.max(1, ya.length - 1) / 2;
    return {
      x0: minX - dx,
      xSpan: (maxX + dx) - (minX - dx),
      y0: minY - dy,
      ySpan: (maxY + dy) - (minY - dy),
    };
  }, [useProjected, dimAxis.xArray, dimAxis.yArray]);

  const basinMask = useMemo(() => {
    if (!active || selectedBasinId === 0 || !rawYArray?.length || !xArray?.length) return null;
    return buildGridBasinMask(selectedBasinId, rawYArray, xArray);
  }, [active, selectedBasinId, rawYArray, xArray]);

  const shapeRatio = shape.y / Math.max(0.001, shape.x);
  const radius = useMemo(() => {
    const base = 2 / Math.max(60, Math.min(360, xArray.length || 180));
    return Math.max(0.011, Math.min(0.024, base * 1.95));
  }, [xArray.length]);

  const points = useMemo(() => {
    if (!active) return [] as { x: number; y: number; t: number }[];
    const arr = GetCurrentArray();
    if (!arr || arr.length === 0) return [];
    const nx = xArray.length;
    const ny = yArray.length;
    const sliceStride = nx * ny;
    const effectiveNz = sliceStride > 0 ? Math.max(1, Math.floor(arr.length / sliceStride)) : 1;
    const zOff = isFlat || effectiveNz <= 1 ? 0 : Math.min(effectiveNz - 1, Math.floor(effectiveNz * animProg));
    const baseIdx = zOff * sliceStride;
    const vs = valueScales?.[0] ?? { minVal: 0, maxVal: 1 };
    const span = Math.max(1e-9, vs.maxVal - vs.minVal);
    const out: { x: number; y: number; t: number }[] = [];
    const latArr = rawYArray?.length === ny ? rawYArray : yArray;
    const useBasin = Boolean(basinMask && basinMask.length === ny * nx);

    for (let yi = 0; yi < ny; yi++) {
      const lat = Number(latArr[yi]);
      if (useProjected && polarHemisphere === "north" && lat < -0.5) continue;
      if (useProjected && polarHemisphere === "south" && lat > 0.5) continue;
      const rowOff = yi * nx;
      for (let xi = 0; xi < nx; xi++) {
        if (useBasin && !basinMask![rowOff + xi]) continue;
        const idx = baseIdx + rowOff + xi;
        if (idx >= arr.length) continue;
        const v = arr[idx];
        if (!Number.isFinite(v)) continue;
        if (out.length >= MAX_PTS) break;

        let px: number;
        let py: number;
        if (useProjected && proj && projBounds && Math.abs(projBounds.xSpan) > 1e-9 && Math.abs(projBounds.ySpan) > 1e-9) {
          const lon = Number(xArray[xi]);
          let fwd: [number, number];
          try {
            fwd = proj.forward([lon, lat]) as [number, number];
          } catch {
            continue;
          }
          if (!Number.isFinite(fwd[0]) || !Number.isFinite(fwd[1])) continue;
          const fx = (fwd[0] - projBounds.x0) / projBounds.xSpan;
          const fy = (fwd[1] - projBounds.y0) / projBounds.ySpan;
          if (fx < -0.01 || fx > 1.01 || fy < -0.01 || fy > 1.01) continue;
          px = -1 + fx * 2;
          py = shapeRatio * (-1 + fy * 2);
        } else {
          const u = (xi + 0.5) / nx;
          const vTex = (yi + 0.5) / ny;
          // Match FlatMap scale.y = flipY ? -1 : 1
          px = -1 + u * 2;
          py = flipY ? shapeRatio * (1 - vTex * 2) : shapeRatio * (-1 + vTex * 2);
        }
        const norm = (v - vs.minVal) / span;
        const scaled = Math.max(0, Math.min(1, norm * (cScale || 1) + (cOffset || 0)));
        out.push({ x: px, y: py, t: scaled });
      }
      if (out.length >= MAX_PTS) break;
    }
    return out;
  }, [
    active, xArray, yArray, rawYArray, isFlat, animProg, dataVersion, shapeRatio, flipY,
    valueScales, cScale, cOffset, dataShape, mainTextures, variable, sparseViewMode,
    useProjected, proj, projBounds, polarHemisphere, basinMask
  ]);

  const geo = useMemo(() => new THREE.CircleGeometry(1, 12), []);
  const haloMat = useMemo(() => new THREE.MeshBasicMaterial({ color: "#0f172a", depthTest: false, depthWrite: false }), []);
  const dotMat = useMemo(() => new THREE.MeshBasicMaterial({ color: "#ffffff", depthTest: false, depthWrite: false }), []);

  useEffect(() => () => { geo.dispose(); haloMat.dispose(); dotMat.dispose(); }, [geo, haloMat, dotMat]);

  useEffect(() => {
    const hMesh = haloRef.current;
    const dMesh = dotRef.current;
    if (!hMesh || !dMesh) return;
    hMesh.count = points.length;
    dMesh.count = points.length;
    if (points.length === 0) {
      invalidate();
      return;
    }
    const dummy = new THREE.Object3D();
    const col = new THREE.Color();
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      dummy.position.set(p.x, p.y, 0.014);
      dummy.scale.set(radius * 1.42, radius * 1.42, 1);
      dummy.updateMatrix();
      hMesh.setMatrixAt(i, dummy.matrix);

      dummy.position.set(p.x, p.y, 0.024);
      dummy.scale.set(radius, radius, 1);
      dummy.updateMatrix();
      dMesh.setMatrixAt(i, dummy.matrix);

      const rgb = evaluateColorMap(p.t, colormapName || "Spectral", Boolean(flipColormap));
      col.setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255);
      dMesh.setColorAt(i, col);
    }
    hMesh.instanceMatrix.needsUpdate = true;
    dMesh.instanceMatrix.needsUpdate = true;
    if (dMesh.instanceColor) dMesh.instanceColor.needsUpdate = true;
    invalidate();
  }, [points, radius, colormapName, flipColormap, active]);

  if (!active) return null;

  return (
    <group visible={points.length > 0}>
      <instancedMesh ref={haloRef} args={[geo, haloMat, MAX_PTS]} frustumCulled={false} renderOrder={4} />
      <instancedMesh ref={dotRef} args={[geo, dotMat, MAX_PTS]} frustumCulled={false} renderOrder={5} />
    </group>
  );
};
