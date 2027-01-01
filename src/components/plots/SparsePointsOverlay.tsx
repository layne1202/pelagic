"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three/webgpu";
import proj4 from "proj4";
import { useShallow } from "zustand/shallow";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices, useDimAxis, useGeoDimAxis } from "@/hooks";
import { GetCurrentArray } from "@/lib/helpers";
import { isCurrentArrayFresh, ensureFreshCurrentArray } from "@/data/zarr/GetArray";
import { createVolumeTextureDecoder } from "@/lib/volumeFastDecode";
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
    cScale, cOffset, destCRS, nativeCRS, selectedBasinId, valueRange, fillValue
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
      valueRange: s.valueRange,
      fillValue: s.fillValue,
    }))
  );
  const {
    dataShape, isFlat, shape, flipY, valueScales, borderCompatible,
    mainTextures, variable, remapTexture, dataVersion, gear1ActivePlane, scalingFactors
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
      gear1ActivePlane: s.gear1ActivePlane,
      scalingFactors: s.scalingFactors,
    }))
  );
  const [hydratedTick, setHydratedTick] = useState(0);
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

  // Hydrate full float array if neither CacheStore nor gear1ActivePlane has the live stepped frame
  useEffect(() => {
    if (!active) return;
    if (isCurrentArrayFresh()) return;
    const texNx = dataShape.length >= 2 ? dataShape[dataShape.length - 1] : xArray.length;
    const texNy = dataShape.length >= 2 ? dataShape[dataShape.length - 2] : yArray.length;
    const nz = dataShape.length >= 3 ? dataShape[0] : 1;
    const zOff = isFlat || nz <= 1 ? 0 : Math.min(nz - 1, Math.floor(nz * animProg));
    if (
      gear1ActivePlane &&
      gear1ActivePlane.nx === texNx &&
      gear1ActivePlane.ny === texNy &&
      gear1ActivePlane.zIndex === zOff
    ) {
      return;
    }
    let cancelled = false;
    ensureFreshCurrentArray()
      .then(() => {
        if (!cancelled) setHydratedTick((t) => t + 1);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [active, dataVersion, animProg, isFlat, dataShape, xArray.length, yArray.length, gear1ActivePlane]);

  const points = useMemo(() => {
    if (!active) return [] as { x: number; y: number; t: number }[];
    const coordNx = xArray.length;
    const coordNy = yArray.length;
    const texNy = dataShape.length >= 2 ? Math.max(1, dataShape[dataShape.length - 2] || coordNy) : coordNy;
    const texNx = dataShape.length >= 2 ? Math.max(1, dataShape[dataShape.length - 1] || coordNx) : coordNx;
    const sliceStride = texNx * texNy;
    if (sliceStride <= 0) return [];

    const vs = valueScales?.[0] ?? { minVal: 0, maxVal: 1 };
    const span = Math.max(1e-9, vs.maxVal - vs.minVal);
    const rawToScaled = scalingFactors?.[0] ? Math.pow(10, -scalingFactors[0]) : 1;
    const shapeNz = dataShape.length >= 3 ? Math.max(1, dataShape[0] || 1) : 1;
    const zOffExpected = isFlat || shapeNz <= 1 ? 0 : Math.min(shapeNz - 1, Math.floor(shapeNz * animProg));

    const useGear1 = Boolean(
      gear1ActivePlane &&
      gear1ActivePlane.nx === texNx &&
      gear1ActivePlane.ny === texNy &&
      gear1ActivePlane.zIndex === zOffExpected
    );

    let readVal: ((rowOff: number, xi: number) => number) | null = null;
    const cacheFreshOrGT = useZarrStore.getState().useGT || isCurrentArrayFresh();
    if (useGear1 && gear1ActivePlane) {
      const planeData = gear1ActivePlane.data;
      readVal = (rowOff, xi) => planeData[rowOff + xi] * rawToScaled;
    } else if (cacheFreshOrGT) {
      const arr = GetCurrentArray();
      if (!arr || arr.length === 0) return [];
      const effectiveNz = Math.max(1, Math.floor(arr.length / sliceStride));
      const zOff = isFlat || effectiveNz <= 1 ? 0 : Math.min(effectiveNz - 1, Math.floor(effectiveNz * animProg));
      const baseIdx = zOff * sliceStride;
      readVal = (rowOff, xi) => {
        const idx = baseIdx + rowOff + xi;
        return idx < arr.length ? arr[idx] : NaN;
      };
    } else {
      // Fallback while hydrating: read directly from live GPU texture backing buffer
      const texBacking =
        mainTextures?.length === 1
          ? ((mainTextures?.[0] as any)?.image?.data as Uint8Array | Uint16Array | undefined)
          : undefined;
      if (
        (texBacking instanceof Uint8Array || texBacking instanceof Uint16Array) &&
        texBacking.length >= sliceStride
      ) {
        const effectiveNz = Math.max(1, Math.floor(texBacking.length / sliceStride));
        const zOff = isFlat || effectiveNz <= 1 ? 0 : Math.min(effectiveNz - 1, Math.floor(effectiveNz * animProg));
        const baseIdx = zOff * sliceStride;
        const decoder = createVolumeTextureDecoder(
          texBacking,
          texBacking instanceof Uint16Array,
          vs.minVal,
          vs.maxVal
        );
        readVal = (rowOff, xi) => {
          const idx = baseIdx + rowOff + xi;
          return idx < decoder.length ? decoder.at(idx) : NaN;
        };
      }
    }
    if (!readVal) return [];

    const vLo = Math.max(0, Math.min(1, valueRange?.[0] ?? 0));
    const vHi = Math.max(0, Math.min(1, valueRange?.[1] ?? 1));
    const hasFill = typeof fillValue === "number" && Number.isFinite(fillValue);
    const latArr = rawYArray?.length === coordNy ? rawYArray : yArray;
    const useBasin = Boolean(basinMask && basinMask.length === coordNy * coordNx);
    const allValid: { x: number; y: number; t: number }[] = [];

    for (let yi = 0; yi < texNy; yi++) {
      const coordYi = texNy === coordNy ? yi : Math.min(coordNy - 1, Math.round((yi / Math.max(1, texNy - 1)) * (coordNy - 1)));
      const lat = Number(latArr[coordYi]);
      if (useProjected && polarHemisphere === "north" && lat < 0) continue;
      if (useProjected && polarHemisphere === "south" && lat > 0) continue;
      const rowOff = yi * texNx;
      const basinRowOff = coordYi * coordNx;
      for (let xi = 0; xi < texNx; xi++) {
        const coordXi = texNx === coordNx ? xi : Math.min(coordNx - 1, Math.round((xi / Math.max(1, texNx - 1)) * (coordNx - 1)));
        if (useBasin && !basinMask![basinRowOff + coordXi]) continue;
        const v = readVal(rowOff, xi);
        if (!Number.isFinite(v)) continue;

        const norm = (v - vs.minVal) / span;
        if ((vLo > 0 && norm < vLo) || (vHi < 1 && norm > vHi)) continue;
        if (hasFill && Math.abs(norm - fillValue!) < 0.005) continue;

        let px: number;
        let py: number;
        if (useProjected && proj && projBounds && Math.abs(projBounds.xSpan) > 1e-9 && Math.abs(projBounds.ySpan) > 1e-9) {
          const lon = Number(xArray[coordXi]);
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
          // Enforce circular polar projection disk boundary so out-of-disk points never leak into corners
          if (polarHemisphere && Math.hypot(fx - 0.5, fy - 0.5) > 0.502) continue;
          px = -1 + fx * 2;
          py = shapeRatio * (-1 + fy * 2);
        } else {
          const u = (xi + 0.5) / texNx;
          const vTex = (yi + 0.5) / texNy;
          // Match FlatMap scale.y = flipY ? -1 : 1
          px = -1 + u * 2;
          py = flipY ? shapeRatio * (1 - vTex * 2) : shapeRatio * (-1 + vTex * 2);
        }
        const scaled = Math.max(0, Math.min(1, norm * (cScale || 1) + (cOffset || 0)));
        allValid.push({ x: px, y: py, t: scaled });
      }
    }

    // Uniform strided sampling when valid points exceed render cap (preserves global lat/lon coverage)
    if (allValid.length <= MAX_PTS) return allValid;
    const step = Math.ceil(allValid.length / MAX_PTS);
    const out: { x: number; y: number; t: number }[] = [];
    for (let i = 0; i < allValid.length && out.length < MAX_PTS; i += step) {
      out.push(allValid[i]);
    }
    return out;
  }, [
    active, xArray, yArray, rawYArray, isFlat, animProg, dataVersion, shapeRatio, flipY,
    valueScales, scalingFactors, cScale, cOffset, valueRange, fillValue, dataShape,
    mainTextures, gear1ActivePlane, hydratedTick, variable, sparseViewMode,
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
