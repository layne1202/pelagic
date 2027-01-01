"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three/webgpu";
import proj4 from "proj4";
import { useShallow } from "zustand/shallow";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices, useDimAxis, useGeoDimAxis } from "@/hooks";
import { DEFAULT_NATIVE_CRS, detectPresetId, PROJECTION_PRESETS } from "@/data/geo/projectionPresets";
import { sampleCRS } from "@/gpu/textures/ProjectionUtils";
import { buildGridBasinMask } from "@/lib/oceanBasins";
import { detectVolumeAxisLayout } from "@/lib/axisOrientation";
import { findMonotonicFrac, normalizeLonToRange, unwrapLonAxis } from "@/lib/lonWrap";
import { showToast } from "@/lib/toast";
import { useLanguageStore } from "@/lib/i18n";
import { safeInvalidate as invalidate } from "@/lib/safeInvalidate";

function avgFinite(a: number, b: number): number {
  const af = Number.isFinite(a);
  const bf = Number.isFinite(b);
  if (af && bf) return 0.5 * (a + b);
  if (af) return a;
  if (bf) return b;
  return NaN;
}

/**
 * Aligns a 2D vector component onto the displayed (targetNy, targetNx) rho grid.
 * Supports exact matches and staggered Arakawa C/B-grid components (+/-1 along X and/or Y)
 * via adjacent-cell averaging; returns null if grid dimensions are incompatible.
 */
function alignVectorComponentToRhoGrid(
  arr: ArrayLike<number>,
  srcNy: number,
  srcNx: number,
  targetNy: number,
  targetNx: number
): ArrayLike<number> | null {
  if (srcNy === targetNy && srcNx === targetNx) return arr;
  if (Math.abs(srcNy - targetNy) > 1 || Math.abs(srcNx - targetNx) > 1) return null;
  if (srcNy <= 0 || srcNx <= 0 || targetNy <= 0 || targetNx <= 0) return null;

  let cur: ArrayLike<number> = arr;
  let curNx = srcNx;
  if (curNx !== targetNx) {
    const outX = new Float32Array(srcNy * targetNx);
    for (let r = 0; r < srcNy; r++) {
      const sRow = r * curNx;
      const dRow = r * targetNx;
      if (curNx === targetNx + 1) {
        for (let c = 0; c < targetNx; c++) {
          outX[dRow + c] = avgFinite(Number(cur[sRow + c]), Number(cur[sRow + c + 1]));
        }
      } else {
        // curNx === targetNx - 1
        for (let c = 0; c < targetNx; c++) {
          if (c === 0) outX[dRow + c] = Number(cur[sRow]);
          else if (c === targetNx - 1) outX[dRow + c] = Number(cur[sRow + curNx - 1]);
          else outX[dRow + c] = avgFinite(Number(cur[sRow + c - 1]), Number(cur[sRow + c]));
        }
      }
    }
    cur = outX;
    curNx = targetNx;
  }

  if (srcNy !== targetNy) {
    const outY = new Float32Array(targetNy * curNx);
    for (let r = 0; r < targetNy; r++) {
      const dRow = r * curNx;
      if (srcNy === targetNy + 1) {
        const s0 = r * curNx;
        const s1 = (r + 1) * curNx;
        for (let c = 0; c < curNx; c++) {
          outY[dRow + c] = avgFinite(Number(cur[s0 + c]), Number(cur[s1 + c]));
        }
      } else {
        // srcNy === targetNy - 1
        const r0 = Math.max(0, r - 1);
        const r1 = Math.min(srcNy - 1, r);
        const s0 = r0 * curNx;
        const s1 = r1 * curNx;
        for (let c = 0; c < curNx; c++) {
          outY[dRow + c] = r0 === r1 ? Number(cur[s0 + c]) : avgFinite(Number(cur[s0 + c]), Number(cur[s1 + c]));
        }
      }
    }
    cur = outY;
  }

  return cur;
}

function geoToSphere(lon: number, lat: number, r = 1.015): THREE.Vector3 {
  const radLat = (lat * Math.PI) / 180;
  const radLon = (-lon * Math.PI) / 180;
  return new THREE.Vector3(
    Math.cos(radLat) * Math.cos(radLon) * r,
    Math.sin(radLat) * r,
    Math.cos(radLat) * Math.sin(radLon) * r
  );
}

const U_RE = /^(u|uo|uvel|uwnd|u10|u_vel|u_wind|u_curr|taux|tau_x|eastward.*|zonal_wind.*)$/i;
const V_RE = /^(v|vo|vvel|vwnd|v10|v_vel|v_wind|v_curr|tauy|tau_y|northward.*|meridional_wind.*)$/i;

/**
 * 3D/2D Vector Field Overlay (Arrows / Streamlines) rendered in WebGPU scene space.
 * Supports Sphere and projected / unprojected FlatMap with 4D ndSlices, LayerBar playback,
 * cos(lat) high-latitude correction, antimeridian break-lines, and ocean basin isolation.
 */
export const VectorOverlay = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const {
    show, mode, uName, vName, stride, scale, color, plotType,
    animProg, destCRS, nativeCRS, is360Deg, selectedBasinId, setVectorLoading
  } = usePlotStore(
    useShallow((s) => ({
      show: s.showVectorOverlay,
      mode: s.vectorMode,
      uName: s.vectorUName,
      vName: s.vectorVName,
      stride: s.vectorStride,
      scale: s.vectorScale,
      color: s.vectorColor,
      plotType: s.plotType,
      animProg: s.animProg,
      destCRS: s.destCRS,
      nativeCRS: s.nativeCRS,
      is360Deg: s.is360Deg,
      selectedBasinId: s.selectedBasinId,
      setVectorLoading: s.setVectorLoading,
    }))
  );
  const {
    variables, shape, dataShape, flipY, remapTexture, remapBorders, borderCompatible,
    dimNames, dimUnits, dimArrays, dataVersion
  } = useGlobalStore(
    useShallow((s) => ({
      variables: s.variables,
      shape: s.shape,
      dataShape: s.dataShape,
      flipY: s.flipY,
      remapTexture: s.remapTexture,
      remapBorders: s.remapBorders,
      borderCompatible: s.borderCompatible,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      dimArrays: s.dimArrays,
      dataVersion: s.dataVersion,
    }))
  );
  const { ncModule, ndSlices, silentReFetchNonce, zarrXSlice, zarrYSlice, zarrZSlice } = useZarrStore(
    useShallow((s) => ({
      ncModule: s.ncModule,
      ndSlices: s.ndSlices,
      silentReFetchNonce: s.silentReFetchNonce,
      zarrXSlice: s.xSlice,
      zarrYSlice: s.ySlice,
      zarrZSlice: s.zSlice,
    }))
  );
  const { xIdx, yIdx, zIdx } = useAxisIndices();
  const { xArray, yArray, rawYArray } = useGeoDimAxis();
  const dimAxis = useDimAxis();

  const [uvData, setUvData] = useState<{ u: ArrayLike<number>; v: ArrayLike<number>; ny: number; nx: number } | null>(null);
  const lastMismatchKeyRef = useRef<string | null>(null);
  const ndSlicesKey = useMemo(() => JSON.stringify(ndSlices ?? []), [ndSlices]);

  useEffect(() => {
    if (!show || !ncModule) {
      setUvData(null);
      setVectorLoading(false);
      return;
    }
    if (plotType !== "sphere" && plotType !== "flat") {
      setUvData(null);
      setVectorLoading(false);
      return;
    }
    const validUName = uName && variables.includes(uName) ? uName : null;
    const validVName = vName && variables.includes(vName) ? vName : null;
    const uVar = validUName || variables.find((v) => U_RE.test(v));
    const vVar = validVName || variables.find((v) => V_RE.test(v));
    if (!uVar || !vVar) {
      setUvData(null);
      setVectorLoading(false);
      return;
    }
    const targetNy = yArray?.length ?? 0;
    const targetNx = xArray?.length ?? 0;
    if (targetNy < 2 || targetNx < 2) {
      setUvData(null);
      setVectorLoading(false);
      return;
    }

    let cancelled = false;
    setVectorLoading(true);
    (async () => {
      try {
        const [uInfo, vInfo] = await Promise.all([
          ncModule.getVariableInfo?.(uVar),
          ncModule.getVariableInfo?.(vVar),
        ]);
        if (cancelled) return;

        // Precompute primary variable's live index for every named dimension
        const primaryZLen = dataShape.length >= 3 ? Math.max(1, dataShape[0] ?? 1) : 1;
        const zBase = zarrZSlice?.[0] ?? 0;
        const activeZStep = zBase + Math.round(animProg * Math.max(primaryZLen - 1, 0));
        const primaryIndices = dimNames.map((nm, pd) => {
          if (pd === zIdx) return activeZStep;
          const sl = ndSlices?.[pd];
          if (Array.isArray(sl) && sl.length >= 2) {
            const lo = Math.max(0, sl[0] ?? 0);
            const hi = Math.max(lo + 1, sl[1] ?? lo + 1);
            return hi - lo <= 1 ? lo : lo + Math.round(animProg * Math.max(hi - lo - 1, 0));
          }
          if (typeof sl === "number" && Number.isFinite(sl)) return Math.max(0, Math.floor(sl));
          return 0;
        });
        const primaryLayouts = dimNames.map((nm, pd) => detectVolumeAxisLayout(nm, dimUnits[pd]));
        const fullDimY = dimArrays[yIdx]?.length ?? targetNy;
        const fullDimX = dimArrays[xIdx]?.length ?? targetNx;
        const yOff = zarrYSlice?.[0] ?? 0;
        const xOff = zarrXSlice?.[0] ?? 0;

        const buildRequest = (info: any) => {
          const s: number[] = Array.isArray(info?.shape) && info.shape.length >= 2 ? info.shape : dataShape;
          const rank = s.length;
          if (rank < 2) return null;
          const varDims: { name?: string; units?: string }[] = Array.isArray(info?.dims) ? info.dims : [];
          const fullNy = s[rank - 2];
          const fullNx = s[rank - 1];
          const starts = new Array<number>(rank).fill(0);
          const counts = new Array<number>(rank).fill(1);

          // Respect spatial cropping if component shares full grid extent (within +/-1 C-grid stagger)
          const matchesFullGrid =
            Math.abs(fullNy - fullDimY) <= 1 && Math.abs(fullNx - fullDimX) <= 1;
          if (matchesFullGrid && (yOff > 0 || xOff > 0 || targetNy < fullDimY || targetNx < fullDimX)) {
            const yStart = Math.max(0, Math.min(fullNy - 1, yOff));
            const xStart = Math.max(0, Math.min(fullNx - 1, xOff));
            const yEnd = Math.min(fullNy, yStart + targetNy + (fullNy > fullDimY ? 1 : 0));
            const xEnd = Math.min(fullNx, xStart + targetNx + (fullNx > fullDimX ? 1 : 0));
            starts[rank - 2] = yStart;
            starts[rank - 1] = xStart;
            counts[rank - 2] = Math.max(1, yEnd - yStart);
            counts[rank - 1] = Math.max(1, xEnd - xStart);
          } else {
            counts[rank - 2] = fullNy;
            counts[rank - 1] = fullNx;
          }

          // Map leading time/depth indices strictly by dimension name & physical axis layout
          for (let d = 0; d < rank - 2; d++) {
            const dimLen = Math.max(1, s[d] ?? 1);
            const dName = String(varDims[d]?.name ?? "").trim();
            const dUnit = String(varDims[d]?.units ?? "").trim();
            const dNameLow = dName.toLowerCase();

            // 1) Exact dimension-name match
            let matchedPd = dNameLow
              ? dimNames.findIndex((pn) => (pn ?? "").trim().toLowerCase() === dNameLow)
              : -1;
            // 2) Semantic time/depth layout match (fixes swapped depth/time or 3D winds on 4D ocean)
            if (matchedPd < 0 && (dName || dUnit)) {
              const dLayout = detectVolumeAxisLayout(dName, dUnit);
              matchedPd = primaryLayouts.findIndex(
                (lay, pd) => pd !== xIdx && pd !== yIdx && lay === dLayout
              );
            }

            let idxVal = 0;
            if (matchedPd >= 0 && matchedPd < primaryIndices.length) {
              idxVal = primaryIndices[matchedPd];
            } else if (rank === dimNames.length && d < primaryIndices.length) {
              idxVal = primaryIndices[d];
            } else if (d === zIdx) {
              idxVal = activeZStep;
            }
            starts[d] = Math.max(0, Math.min(dimLen - 1, idxVal));
          }

          return { starts, counts, ny: counts[rank - 2], nx: counts[rank - 1] };
        };

        const uReq = buildRequest(uInfo);
        const vReq = buildRequest(vInfo);
        if (!uReq || !vReq) {
          if (!cancelled) setUvData(null);
          return;
        }

        // Validate spatial compatibility before fetching / indexing
        const uCompatible = Math.abs(uReq.ny - targetNy) <= 1 && Math.abs(uReq.nx - targetNx) <= 1;
        const vCompatible = Math.abs(vReq.ny - targetNy) <= 1 && Math.abs(vReq.nx - targetNx) <= 1;
        if (!uCompatible || !vCompatible) {
          const mismatchKey = `${uVar}:${uReq.ny}x${uReq.nx}|${vVar}:${vReq.ny}x${vReq.nx}|${targetNy}x${targetNx}`;
          if (lastMismatchKeyRef.current !== mismatchKey) {
            lastMismatchKeyRef.current = mismatchKey;
            showToast(
              zh
                ? `矢量场网格不匹配：${uVar}(${uReq.ny}×${uReq.nx}) / ${vVar}(${vReq.ny}×${vReq.nx}) 与当前底图(${targetNy}×${targetNx}) 不一致`
                : `Vector grid mismatch: ${uVar}(${uReq.ny}×${uReq.nx}) / ${vVar}(${vReq.ny}×${vReq.nx}) does not match active grid (${targetNy}×${targetNx})`,
              "warn"
            );
          }
          if (!cancelled) setUvData(null);
          return;
        }
        lastMismatchKeyRef.current = null;

        const [uRaw, vRaw] = await Promise.all([
          ncModule.getSlicedVariableArray(uVar, uReq.starts, uReq.counts),
          ncModule.getSlicedVariableArray(vVar, vReq.starts, vReq.counts),
        ]);
        if (cancelled) return;

        const uAligned = alignVectorComponentToRhoGrid(uRaw, uReq.ny, uReq.nx, targetNy, targetNx);
        const vAligned = alignVectorComponentToRhoGrid(vRaw, vReq.ny, vReq.nx, targetNy, targetNx);
        if (!uAligned || !vAligned) {
          setUvData(null);
          return;
        }
        setUvData({ u: uAligned, v: vAligned, ny: targetNy, nx: targetNx });
      } catch {
        if (!cancelled) setUvData(null);
      } finally {
        if (!cancelled) setVectorLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      setVectorLoading(false);
    };
  }, [
    show, ncModule, uName, vName, variables, dataShape, animProg,
    ndSlicesKey, silentReFetchNonce, dataVersion, zIdx, xIdx, yIdx,
    plotType, dimNames, dimUnits, dimArrays, xArray.length, yArray.length,
    zarrXSlice, zarrYSlice, zarrZSlice, setVectorLoading, zh
  ]);

  const useProjected = Boolean(remapTexture && destCRS);

  const proj = useMemo(() => {
    if (!useProjected || !destCRS) return undefined;
    try {
      return proj4(nativeCRS || DEFAULT_NATIVE_CRS, destCRS);
    } catch {
      return undefined;
    }
  }, [useProjected, nativeCRS, destCRS]);

  const presetId = useMemo(() => (useProjected && destCRS ? detectPresetId(destCRS) : null), [useProjected, destCRS]);
  const polarHemisphere = useMemo(() => {
    if (!presetId) return undefined;
    return PROJECTION_PRESETS.find((p) => p.id === presetId)?.polarHemisphere;
  }, [presetId]);
  const isPseudocylProj = Boolean(
    useProjected &&
      !polarHemisphere &&
      presetId &&
      ["sinu", "moll", "robin", "eqearth", "vandg"].includes(presetId)
  );

  const unwrappedGeoLon = useMemo(() => unwrapLonAxis(xArray), [xArray]);

  const [xBounds, yBounds, isGlobalLon] = useMemo(() => {
    const xa = useProjected ? dimAxis.xArray : xArray;
    const ya = useProjected ? dimAxis.yArray : yArray;
    if (!xa?.length || !ya?.length || xa.length < 2 || ya.length < 2) {
      return [[-180, 180] as [number, number], [-90, 90] as [number, number], true];
    }
    let minX: number;
    let maxX: number;
    let global = false;
    if (!useProjected) {
      minX = unwrappedGeoLon.min;
      maxX = unwrappedGeoLon.max;
      global = is360Deg || unwrappedGeoLon.wrapped || unwrappedGeoLon.span >= 345;
    } else {
      minX = Math.min(Number(xa[0]), Number(xa[xa.length - 1]));
      maxX = Math.max(Number(xa[0]), Number(xa[xa.length - 1]));
      global = is360Deg || unwrappedGeoLon.wrapped || unwrappedGeoLon.span >= 345;
    }
    const minY = Math.min(Number(ya[0]), Number(ya[ya.length - 1]));
    const maxY = Math.max(Number(ya[0]), Number(ya[ya.length - 1]));
    const dx = (maxX - minX) / Math.max(1, xa.length - 1) / 2;
    const dy = (maxY - minY) / Math.max(1, ya.length - 1) / 2;
    return [
      [minX - dx, maxX + dx] as [number, number],
      [minY - dy, maxY + dy] as [number, number],
      global,
    ];
  }, [useProjected, dimAxis.xArray, dimAxis.yArray, xArray, yArray, is360Deg, unwrappedGeoLon]);

  const basinMask = useMemo(() => {
    if (!show || selectedBasinId === 0 || !borderCompatible || !rawYArray?.length || !xArray?.length) {
      return null;
    }
    return buildGridBasinMask(selectedBasinId, rawYArray, xArray);
  }, [show, selectedBasinId, borderCompatible, rawYArray, xArray]);

  const geometry = useMemo(() => {
    if (!show || !uvData || !xArray?.length || !yArray?.length) return null;
    if (plotType !== "sphere" && plotType !== "flat") return null;
    const { u, v, ny, nx } = uvData;
    const st = Math.max(2, Math.round(stride));
    const pts: number[] = [];
    const shapeRatio = shape.x > 0 ? shape.y / shape.x : 0.5;
    const xSpan = xBounds[1] - xBounds[0];
    const ySpan = yBounds[1] - yBounds[0];
    const useBasin = Boolean(basinMask && basinMask.length === ny * nx);

    const toPos = (lon: number, lat: number): THREE.Vector3 | null => {
      if (plotType === "sphere") {
        return geoToSphere(lon, lat, 1.015);
      }
      if (polarHemisphere === "north" && lat < -0.5) return null;
      if (polarHemisphere === "south" && lat > 0.5) return null;
      if (Math.abs(xSpan) < 1e-12 || Math.abs(ySpan) < 1e-12) return null;

      let newX: number;
      let newY: number;
      if (useProjected && proj) {
        try {
          const fwd = proj.forward([lon, lat]);
          if (!Number.isFinite(fwd[0]) || !Number.isFinite(fwd[1])) return null;
          newX = (fwd[0] - xBounds[0]) / xSpan;
          newY = (fwd[1] - yBounds[0]) / ySpan;
        } catch {
          return null;
        }
        if (newX < -0.02 || newX > 1.02 || newY < -0.02 || newY > 1.02) return null;
      } else {
        const wLon = isGlobalLon
          ? (((lon - xBounds[0]) % 360) + 360) % 360 + xBounds[0]
          : normalizeLonToRange(lon, xBounds[0], xBounds[1]);
        newX = unwrappedGeoLon.descending
          ? 1 - (wLon - xBounds[0]) / xSpan
          : (wLon - xBounds[0]) / xSpan;
        newY = (lat - yBounds[0]) / ySpan;
        if (remapBorders && !remapTexture) {
          const [newV] = sampleCRS(remapBorders, newX, newY);
          newX = newV.x;
          newY = flipY ? 1 - newV.y : newV.y;
        }
        if (!Number.isFinite(newX) || !Number.isFinite(newY)) return null;
        if (newX < -0.02 || newX > 1.02 || newY < -0.02 || newY > 1.02) return null;
      }
      const wx = (newX - 0.5) * 2;
      const wy = (newY - 0.5) * 2 * shapeRatio;
      return new THREE.Vector3(wx, wy, 0.03);
    };

    const flatMapWidth = 2.0;
    const isJump = (p0: THREE.Vector3, p1: THREE.Vector3, latDeg: number) => {
      if (plotType !== "flat") return false;
      const dx = Math.abs(p1.x - p0.x);
      const dy = Math.abs(p1.y - p0.y);
      const dist = Math.hypot(dx, dy);
      if (dist > flatMapWidth * 0.35) return true;
      if (isPseudocylProj) {
        const latRad = (Math.min(89, Math.abs(latDeg)) * Math.PI) / 180;
        const localThresh = Math.max(0.05, flatMapWidth * 0.35 * Math.cos(latRad));
        if (dx > localThresh) return true;
      }
      return false;
    };

    // Estimate RMS speed for auto-normalized arrow lengths
    let sumSq = 0, cnt = 0;
    for (let i = 0; i < u.length; i += st) {
      const ui = Number(u[i]), vi = Number(v[i]);
      if (Number.isFinite(ui) && Number.isFinite(vi)) { sumSq += ui * ui + vi * vi; cnt++; }
    }
    const rms = cnt > 0 ? Math.sqrt(sumSq / cnt) : 1;
    const degScale = (plotType === "sphere" ? 6.0 : 5.0) * scale / Math.max(rms, 1e-6);

    if (mode === "arrows") {
      for (let r = 0; r < ny; r += st) {
        const rawR = flipY ? ny - 1 - r : r;
        const lat = Number(yArray[r]);
        if (!Number.isFinite(lat)) continue;
        const cosLat = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
        for (let c = 0; c < nx; c += st) {
          const idx = rawR * nx + c;
          if (useBasin && !basinMask![idx]) continue;
          const lon = Number(xArray[c]);
          if (!Number.isFinite(lon)) continue;
          const uu = Number(u[idx]), vv = Number(v[idx]);
          if (!Number.isFinite(uu) || !Number.isFinite(vv)) continue;
          const mag = Math.hypot(uu, vv);
          if (mag < rms * 0.05) continue;
          const dLon = Math.max(-18, Math.min(18, (uu / cosLat) * degScale));
          const dLat = Math.max(-12, Math.min(12, vv * degScale));
          const p0 = toPos(lon, lat);
          const p1 = toPos(lon + dLon, Math.max(-88, Math.min(88, lat + dLat)));
          if (!p0 || !p1 || isJump(p0, p1, lat)) continue;
          pts.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z);
          // Simple arrow head wings
          const dir = p1.clone().sub(p0).multiplyScalar(0.32);
          const perp = plotType === "sphere"
            ? dir.clone().cross(p1.clone().normalize()).multiplyScalar(0.55)
            : new THREE.Vector3(-dir.y, dir.x, 0).multiplyScalar(0.55);
          const w1 = p1.clone().sub(dir).add(perp);
          const w2 = p1.clone().sub(dir).sub(perp);
          pts.push(p1.x, p1.y, p1.z, w1.x, w1.y, w1.z);
          pts.push(p1.x, p1.y, p1.z, w2.x, w2.y, w2.z);
        }
      }
    } else {
      // Short streamlines integrated via 5 Euler steps using binary search on unwrapped lon & non-uniform lat
      const uVals = unwrappedGeoLon.values;
      const latMin = Math.min(Number(yArray[0]), Number(yArray[ny - 1]));
      const latMax = Math.max(Number(yArray[0]), Number(yArray[ny - 1]));
      const sampleUV = (lon: number, lat: number): [number, number] | null => {
        if (lat < latMin || lat > latMax || uVals.length === 0) return null;
        const wLon = isGlobalLon
          ? (((lon - unwrappedGeoLon.min) % 360) + 360) % 360 + unwrappedGeoLon.min
          : normalizeLonToRange(lon, unwrappedGeoLon.min, unwrappedGeoLon.max);
        if (!isGlobalLon && (wLon < unwrappedGeoLon.min || wLon > unwrappedGeoLon.max)) return null;
        const r = Math.max(0, Math.min(ny - 1, Math.round(findMonotonicFrac(lat, yArray))));
        const cRaw = Math.round(findMonotonicFrac(wLon, uVals));
        const c = isGlobalLon ? ((cRaw % nx) + nx) % nx : Math.max(0, Math.min(nx - 1, cRaw));
        const rawR = flipY ? ny - 1 - r : r;
        const idx = rawR * nx + c;
        if (useBasin && !basinMask![idx]) return null;
        const uu = Number(u[idx]), vv = Number(v[idx]);
        return Number.isFinite(uu) && Number.isFinite(vv) ? [uu, vv] : null;
      };
      const stepStride = Math.max(2, Math.round(st * 1.3));
      for (let r = 0; r < ny; r += stepStride) {
        const startLat = Number(yArray[r]);
        if (!Number.isFinite(startLat)) continue;
        for (let c = 0; c < nx; c += stepStride) {
          let lon = Number(xArray[c]);
          let lat = startLat;
          if (!Number.isFinite(lon)) continue;
          for (let step = 0; step < 5; step++) {
            const uv = sampleUV(lon, lat);
            if (!uv) break;
            const cosLat = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
            const dLon = Math.max(-8, Math.min(8, (uv[0] / cosLat) * degScale * 0.45));
            const dLat = Math.max(-6, Math.min(6, uv[1] * degScale * 0.45));
            const nLon = lon + dLon;
            const nLat = Math.max(-88, Math.min(88, lat + dLat));
            const p0 = toPos(lon, lat);
            const p1 = toPos(nLon, nLat);
            if (!p0 || !p1 || isJump(p0, p1, 0.5 * (lat + nLat))) break;
            pts.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z);
            lon = nLon; lat = nLat;
          }
        }
      }
    }

    if (pts.length === 0) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    return geo;
  }, [
    show, uvData, xArray, yArray, plotType, stride, scale, mode, shape.x, shape.y,
    flipY, useProjected, proj, polarHemisphere, isPseudocylProj, unwrappedGeoLon,
    xBounds, yBounds, isGlobalLon, remapBorders, remapTexture, basinMask
  ]);

  const material = useMemo(
    () => new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.85, depthWrite: false }),
    [color]
  );

  const lineSegs = useMemo(() => {
    if (!geometry) return null;
    const obj = new THREE.LineSegments(geometry, material);
    obj.renderOrder = 5;
    return obj;
  }, [geometry, material]);

  useEffect(() => {
    invalidate();
    return () => { geometry?.dispose(); };
  }, [geometry]);
  useEffect(() => () => { material.dispose(); }, [material]);

  if (!show || !lineSegs) return null;
  return <primitive object={lineSegs} />;
};
