"use client";

import React, { useEffect, useMemo, useState } from "react";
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
import { safeInvalidate as invalidate } from "@/lib/safeInvalidate";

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
  const {
    show, mode, uName, vName, stride, scale, color, plotType,
    animProg, destCRS, nativeCRS, is360Deg, selectedBasinId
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
    }))
  );
  const { variables, shape, dataShape, flipY, remapTexture, remapBorders, borderCompatible } = useGlobalStore(
    useShallow((s) => ({
      variables: s.variables,
      shape: s.shape,
      dataShape: s.dataShape,
      flipY: s.flipY,
      remapTexture: s.remapTexture,
      remapBorders: s.remapBorders,
      borderCompatible: s.borderCompatible,
    }))
  );
  const { ncModule, ndSlices } = useZarrStore(
    useShallow((s) => ({ ncModule: s.ncModule, ndSlices: s.ndSlices }))
  );
  const { zIdx } = useAxisIndices();
  const { xArray, yArray, rawYArray } = useGeoDimAxis();
  const dimAxis = useDimAxis();

  const [uvData, setUvData] = useState<{ u: ArrayLike<number>; v: ArrayLike<number>; ny: number; nx: number } | null>(null);

  useEffect(() => {
    if (!show || !ncModule) { setUvData(null); return; }
    if (plotType !== "sphere" && plotType !== "flat") { setUvData(null); return; }
    const uVar = uName || variables.find((v) => U_RE.test(v));
    const vVar = vName || variables.find((v) => V_RE.test(v));
    if (!uVar || !vVar) { setUvData(null); return; }
    let cancelled = false;
    (async () => {
      try {
        const uInfo = await ncModule.getVariableInfo?.(uVar);
        const s: number[] = uInfo?.shape ?? dataShape;
        const rank = s.length;
        if (rank < 2) {
          if (!cancelled) setUvData(null);
          return;
        }
        const ny = s[rank - 2];
        const nx = s[rank - 1];
        const starts = new Array<number>(rank).fill(0);
        const counts = new Array<number>(rank).fill(1);
        counts[rank - 2] = ny;
        counts[rank - 1] = nx;

        // Build rank-matched leading indices from animProg + ndSlices (supports 2D, 3D, and 4D+)
        for (let d = 0; d < rank - 2; d++) {
          const dimLen = Math.max(1, s[d] ?? 1);
          const sl = ndSlices?.[d];
          let idxVal = 0;
          if (rank === 3) {
            idxVal = Math.round(animProg * Math.max(dimLen - 1, 0));
          } else if (sl && sl.length >= 2) {
            const lo = Math.max(0, Math.min(dimLen - 1, sl[0]));
            const hi = Math.max(lo + 1, Math.min(dimLen, sl[1]));
            idxVal = hi - lo <= 1
              ? lo
              : lo + Math.round(animProg * Math.max(hi - lo - 1, 0));
          } else if (d === zIdx) {
            idxVal = Math.round(animProg * Math.max(dimLen - 1, 0));
          }
          starts[d] = Math.max(0, Math.min(dimLen - 1, idxVal));
        }

        const [uArr, vArr] = await Promise.all([
          ncModule.getSlicedVariableArray(uVar, starts, counts),
          ncModule.getSlicedVariableArray(vVar, starts, counts),
        ]);
        if (!cancelled) setUvData({ u: uArr, v: vArr, ny, nx });
      } catch {
        if (!cancelled) setUvData(null);
      }
    })();
    return () => { cancelled = true; };
  }, [show, ncModule, uName, vName, variables, dataShape, animProg, ndSlices, zIdx, plotType]);

  const useProjected = Boolean(remapTexture && destCRS);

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

  const [xBounds, yBounds, isGlobalLon] = useMemo(() => {
    const xa = useProjected ? dimAxis.xArray : xArray;
    const ya = useProjected ? dimAxis.yArray : yArray;
    if (!xa?.length || !ya?.length || xa.length < 2 || ya.length < 2) {
      return [[-180, 180] as [number, number], [-90, 90] as [number, number], true];
    }
    const minX = Math.min(Number(xa[0]), Number(xa[xa.length - 1]));
    const maxX = Math.max(Number(xa[0]), Number(xa[xa.length - 1]));
    const minY = Math.min(Number(ya[0]), Number(ya[ya.length - 1]));
    const maxY = Math.max(Number(ya[0]), Number(ya[ya.length - 1]));
    const dx = (maxX - minX) / Math.max(1, xa.length - 1) / 2;
    const dy = (maxY - minY) / Math.max(1, ya.length - 1) / 2;
    const global = is360Deg || (maxX - minX) >= 350;
    return [
      [minX - dx, maxX + dx] as [number, number],
      [minY - dy, maxY + dy] as [number, number],
      global,
    ];
  }, [useProjected, dimAxis.xArray, dimAxis.yArray, xArray, yArray, is360Deg]);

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
          : lon;
        newX = (wLon - xBounds[0]) / xSpan;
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

    const isJump = (p0: THREE.Vector3, p1: THREE.Vector3) =>
      plotType === "flat" && (Math.abs(p1.x - p0.x) > 0.8 || Math.abs(p1.y - p0.y) > 0.8);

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
          if (!p0 || !p1 || isJump(p0, p1)) continue;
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
      // Short streamlines integrated via 5 Euler steps
      const y0 = Number(yArray[0]), y1 = Number(yArray[ny - 1]);
      const x0 = Number(xArray[0]), x1 = Number(xArray[nx - 1]);
      const sampleUV = (lon: number, lat: number): [number, number] | null => {
        const wLon = isGlobalLon ? (((lon - x0) % 360) + 360) % 360 + x0 : lon;
        const r = Math.round(((lat - y0) / (y1 - y0 || 1)) * (ny - 1));
        const c = Math.round(((wLon - x0) / (x1 - x0 || 1)) * (nx - 1));
        if (r < 0 || r >= ny || c < 0 || c >= nx) return null;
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
            if (!p0 || !p1 || isJump(p0, p1)) break;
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
    flipY, useProjected, proj, polarHemisphere, xBounds, yBounds, isGlobalLon,
    remapBorders, remapTexture, basinMask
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
