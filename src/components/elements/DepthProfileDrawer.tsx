"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { Crosshair, Download, GripHorizontal, Image as ImageIcon, Loader2, Trash2, X } from "lucide-react";
import { DepthProfileIcon } from "@/components/widgets/Icons";
import { Button } from "@/components/ui/button-enhanced";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices, useGeoDimAxis } from "@/hooks";
import { useLanguageStore } from "@/lib/i18n";
import { decodeCFTime, exportSeriesToCsv } from "@/lib/oceanAnalytics";
import { detectVolumeAxisLayout, getToolSeriesCapabilities } from "@/lib/axisOrientation";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { getDisplayUnitOpts } from "./colorbarUtils";
import { GetCurrentArray } from "@/lib/helpers";
import { prepareCleanToolMode } from "@/lib/resetState";
import { showToast } from "@/lib/toast";
import type { PanelRect } from "./TimeSeriesDrawer";

const PROFILE_COLORS = ["#10b981", "#38bdf8", "#f97316", "#a78bfa", "#f43f5e", "#eab308"];

export interface DepthProfileStation {
  id: string;
  color: string;
  lat: number;
  lon: number;
  sourceLabel: string;
  isActiveOverlay: boolean;
  depthUnit: string;
  unit: string;
  depths: number[];
  values: (number | null)[];
  validCount: number;
  totalCount: number;
  surfaceVal: number | null;
  bottomVal: number | null;
}

export interface DepthProfileSummaryStats {
  surfaceVal: number;
  surfaceDepth: number;
  bottomVal: number;
  bottomDepth: number;
  minVal: number;
  minDepth: number;
  maxVal: number;
  maxDepth: number;
  maxGradDepth: number | null;
  maxGradAbs: number | null;
  mean: number;
  std: number;
  n: number;
}

/**
 * Computes oceanographic summary statistics for a vertical profile including
 * surface/bottom values, extrema with exact depths, and max vertical gradient depth (thermocline / oxycline).
 */
export function computeDepthProfileStats(
  depths: number[],
  values: (number | null)[]
): DepthProfileSummaryStats | null {
  const pts: { d: number; v: number }[] = [];
  const len = Math.min(depths.length, values.length);
  for (let i = 0; i < len; i++) {
    const d = depths[i];
    const v = values[i];
    if (v !== null && Number.isFinite(v) && Number.isFinite(d)) {
      pts.push({ d, v });
    }
  }
  if (pts.length === 0) return null;
  pts.sort((a, b) => a.d - b.d);

  let sum = 0;
  let sumSq = 0;
  let minVal = Infinity;
  let minDepth = pts[0].d;
  let maxVal = -Infinity;
  let maxDepth = pts[0].d;

  for (const p of pts) {
    sum += p.v;
    sumSq += p.v * p.v;
    if (p.v < minVal) {
      minVal = p.v;
      minDepth = p.d;
    }
    if (p.v > maxVal) {
      maxVal = p.v;
      maxDepth = p.d;
    }
  }

  let maxGradAbs: number | null = null;
  let maxGradDepth: number | null = null;
  for (let i = 1; i < pts.length; i++) {
    const dz = Math.abs(pts[i].d - pts[i - 1].d);
    if (dz <= 1e-6) continue;
    const grad = Math.abs((pts[i].v - pts[i - 1].v) / dz);
    if (maxGradAbs === null || grad > maxGradAbs) {
      maxGradAbs = grad;
      maxGradDepth = 0.5 * (pts[i].d + pts[i - 1].d);
    }
  }

  const mean = sum / pts.length;
  const variance = Math.max(0, sumSq / pts.length - mean * mean);
  return {
    surfaceVal: pts[0].v,
    surfaceDepth: pts[0].d,
    bottomVal: pts[pts.length - 1].v,
    bottomDepth: pts[pts.length - 1].d,
    minVal,
    minDepth,
    maxVal,
    maxDepth,
    maxGradDepth,
    maxGradAbs,
    mean,
    std: Math.sqrt(variance),
    n: pts.length,
  };
}

/**
 * Clean right-side default layout for DepthProfileDrawer (right: 74, top: 82),
 * clearing the right toolbar and bottom-right status pill without obstructing the central plot.
 */
export function computeDefaultDepthProfileLayout(viewportW: number, viewportH: number): PanelRect {
  const safeW = Math.max(360, viewportW || 1440);
  const safeH = Math.max(420, viewportH || 900);
  const rightMargin = safeW < 768 ? 12 : 74;
  const w = Math.round(Math.max(320, Math.min(378, safeW - rightMargin - 16)));
  const top = 82;
  const h = Math.round(Math.max(380, Math.min(540, safeH - top - 96)));
  const x = Math.max(8, safeW - rightMargin - w);
  return { x, y: top, w, h };
}

const fmtVal = (v: number | null | undefined, digits = 2): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (Math.abs(v) >= 1000) return v.toFixed(0);
  if (Math.abs(v) >= 10) return v.toFixed(digits);
  return v.toFixed(Math.max(digits, 3));
};

const fmtDepthTick = (v: number): string => {
  if (!Number.isFinite(v)) return "";
  const a = Math.abs(v);
  if (a >= 10000) return `${(v / 1000).toFixed(0)}k`;
  if (a >= 100) return v.toFixed(0);
  if (a >= 10) return v.toFixed(1);
  return v.toFixed(Math.abs(v - Math.round(v)) < 0.05 ? 0 : 1);
};

const fmtCoord = (lat: number, lon: number, isGeo: boolean): string => {
  if (!isGeo) return `(${Math.round(lon)}, ${Math.round(lat)})`;
  const latStr = `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? "N" : "S"}`;
  const normLon = (((lon + 180) % 360) + 360) % 360 - 180;
  const lonStr = `${Math.abs(normLon).toFixed(1)}°${normLon >= 0 ? "E" : "W"}`;
  return `${latStr}, ${lonStr}`;
};

function shortDepthUnit(raw: string): string {
  const s = (raw || "").trim();
  const low = s.toLowerCase();
  if (!s || low.includes("since")) return "m";
  if (/^met(re|er)s?$/.test(low)) return "m";
  if (/^centimet(re|er)s?$/.test(low)) return "cm";
  if (/^millimet(re|er)s?$/.test(low)) return "mm";
  return s;
}

function findNearestDepthIndex(depths: number[], targetDepth: number): number {
  if (depths.length === 0) return -1;
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < depths.length; i++) {
    const d = Math.abs(depths[i] - targetDepth);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

function exportSvgAsPng(svgEl: SVGSVGElement | null, fileName: string) {
  if (!svgEl) return;
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  const vb = svgEl.viewBox.baseVal;
  const w = vb.width || 348;
  const h = vb.height || 340;
  clone.setAttribute("width", String(w * 2));
  clone.setAttribute("height", String(h * 2));
  clone.querySelectorAll("text").forEach((t) => {
    const cur = t.getAttribute("fill") || "";
    if (!cur || cur === "currentColor" || cur.includes("muted")) {
      t.setAttribute("fill", "#1e293b");
    }
  });
  clone.querySelectorAll("line").forEach((l) => {
    const st = l.getAttribute("stroke") || "";
    if (st === "currentColor") l.setAttribute("stroke", "#94a3b8");
  });
  const bgRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  bgRect.setAttribute("x", "0");
  bgRect.setAttribute("y", "0");
  bgRect.setAttribute("width", String(w));
  bgRect.setAttribute("height", String(h));
  bgRect.setAttribute("fill", "#ffffff");
  clone.insertBefore(bgRect, clone.firstChild);

  const xml = new XMLSerializer().serializeToString(clone);
  const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = w * 2;
    canvas.height = h * 2;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((pngBlob) => {
        if (!pngBlob) return;
        const pngUrl = URL.createObjectURL(pngBlob);
        const a = document.createElement("a");
        a.href = pngUrl;
        a.download = fileName;
        a.click();
        setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
      }, "image/png");
    }
    URL.revokeObjectURL(url);
  };
  img.src = url;
}

type ResizeDir = "e" | "w" | "s" | "se" | "sw";

export const DepthProfileDrawer: React.FC = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const {
    selectProfile,
    multiFileInfo,
    unitConversion,
    temporalMode,
    diffMeta,
    resetNonce,
    setSelectProfile,
    setSurfaceMarkersByKind,
    clearSurfaceMarkers,
  } = usePlotStore(
    useShallow((s) => ({
      selectProfile: s.selectProfile,
      multiFileInfo: s.multiFileInfo,
      unitConversion: s.unitConversion,
      temporalMode: s.temporalMode,
      diffMeta: s.diffMeta,
      resetNonce: s.resetNonce,
      setSelectProfile: s.setSelectProfile,
      setSurfaceMarkersByKind: s.setSurfaceMarkersByKind,
      clearSurfaceMarkers: s.clearSurfaceMarkers,
    }))
  );
  const {
    plotOn,
    variable,
    units,
    dataShape,
    dimNames,
    dimUnits,
    dimArrays,
    zMeta,
    scalingFactors,
    borderCompatible,
    initStore,
  } = useGlobalStore(
    useShallow((s) => ({
      plotOn: s.plotOn,
      variable: s.variable,
      units: s.units,
      dataShape: s.dataShape,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      dimArrays: s.dimArrays,
      zMeta: s.zMeta,
      scalingFactors: s.scalingFactors,
      borderCompatible: s.borderCompatible,
      initStore: s.initStore,
    }))
  );
  const { analysisMode, analysisArray, analysisShape, analysisInfo } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      analysisArray: s.analysisArray,
      analysisShape: s.analysisShape,
      analysisInfo: s.analysisInfo,
    }))
  );
  const { ncModule, ndSlices } = useZarrStore(
    useShallow((s) => ({ ncModule: s.ncModule, ndSlices: s.ndSlices }))
  );
  const { zIdx } = useAxisIndices();
  const { xArray, rawYArray, zArray } = useGeoDimAxis();

  const cap = useMemo(
    () =>
      getToolSeriesCapabilities({
        dataShape,
        dimNames,
        dimUnits,
        zIdx,
        zMeta,
        variable,
        multiFileInfo,
      }),
    [dataShape, dimNames, dimUnits, zIdx, zMeta, variable, multiFileInfo]
  );

  const isDepthZ = detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === "depth";
  const isActive3DDepthAnalysis = Boolean(
    isDepthZ &&
      analysisMode &&
      analysisArray.length > 1 &&
      analysisShape.length === 3 &&
      analysisShape[0] >= 2
  );

  const timeDimInfo = useMemo(() => {
    if (cap.timeDimIdx < 0 || cap.timeLen <= 1) return null;
    const arr = dimArrays[cap.timeDimIdx] ?? [];
    const u = dimUnits[cap.timeDimIdx] ?? "";
    const decoded = u.toLowerCase().includes("since") ? decodeCFTime(arr, u) : null;
    const labels = Array.from({ length: cap.timeLen }, (_, k) =>
      decoded?.[k]?.label ?? (arr[k] !== undefined ? String(arr[k]) : `#${k + 1}`)
    );
    const sl = ndSlices?.[cap.timeDimIdx];
    const curIdx = Array.isArray(sl)
      ? Math.max(0, Math.min(cap.timeLen - 1, sl[0] ?? 0))
      : typeof sl === "number"
        ? Math.max(0, Math.min(cap.timeLen - 1, sl))
        : 0;
    return { tIdx: cap.timeDimIdx, len: cap.timeLen, labels, curIdx };
  }, [cap.timeDimIdx, cap.timeLen, dimArrays, dimUnits, ndSlices]);

  const [stations, setStations] = useState<DepthProfileStation[]>([]);
  const [focusedStationId, setFocusedStationId] = useState<string | null>(null);
  const [pickActive, setPickActive] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [logDepth, setLogDepth] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [timeIdx, setTimeIdx] = useState(0);
  const [inputLat, setInputLat] = useState("");
  const [inputLon, setInputLon] = useState("");

  const [panelRect, setPanelRect] = useState<PanelRect | null>(null);
  const [chartSize, setChartSize] = useState<{ w: number; h: number }>({ w: 344, h: 310 });

  const userMovedRef = useRef(false);
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const resizeRef = useRef<{ dir: ResizeDir; sx: number; sy: number; orig: PanelRect } | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const chartBoxRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const reqIdRef = useRef(0);
  const colorCursorRef = useRef(0);
  const pickActiveRef = useRef(pickActive);
  pickActiveRef.current = pickActive;
  const selectProfileRef = useRef(selectProfile);
  selectProfileRef.current = selectProfile;

  // Initialize & keep clean right-side default layout on viewport resize
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!panelRect) {
      setPanelRect(computeDefaultDepthProfileLayout(window.innerWidth, window.innerHeight));
    }
    const onWinResize = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      setPanelRect((prev) => {
        if (!prev || !userMovedRef.current) {
          return computeDefaultDepthProfileLayout(vw, vh);
        }
        const maxW = Math.max(320, Math.floor(vw * 0.70));
        const maxH = Math.max(340, Math.floor(vh * 0.88));
        const w = Math.max(320, Math.min(maxW, prev.w));
        const h = Math.max(340, Math.min(maxH, prev.h));
        const x = Math.max(8, Math.min(vw - Math.min(w, 200), prev.x));
        const y = Math.max(36, Math.min(vh - 140, prev.y));
        return { x, y, w, h };
      });
    };
    window.addEventListener("resize", onWinResize);
    return () => window.removeEventListener("resize", onWinResize);
  }, [panelRect]);

  // Measure live chart container for distortion-free responsive SVG
  useEffect(() => {
    const el = chartBoxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 40 && r.height > 40) {
        setChartSize((prev) =>
          Math.abs(prev.w - r.width) > 1 || Math.abs(prev.h - r.height) > 1
            ? { w: Math.round(r.width), h: Math.round(r.height) }
            : prev
        );
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [selectProfile, stations.length]);

  // Re-enable map picking on open; cancel in-flight requests when closed
  useEffect(() => {
    if (selectProfile) {
      setPickActive(true);
    } else {
      reqIdRef.current++;
      setBusy(false);
      setHoverIdx(null);
    }
  }, [selectProfile]);

  useEffect(() => {
    reqIdRef.current++;
    setStations([]);
    setFocusedStationId(null);
    setErr(null);
    setBusy(false);
    setHoverIdx(null);
    colorCursorRef.current = 0;
  }, [initStore, variable, cap.hasDepthProfile]);

  // Full reset integration via resetNonce
  const prevResetNonceRef = useRef(resetNonce);
  useEffect(() => {
    if (resetNonce !== prevResetNonceRef.current) {
      prevResetNonceRef.current = resetNonce;
      reqIdRef.current++;
      setStations([]);
      setFocusedStationId(null);
      setErr(null);
      setBusy(false);
      setHoverIdx(null);
      colorCursorRef.current = 0;
      clearSurfaceMarkers("profile");
      userMovedRef.current = false;
      if (typeof window !== "undefined") {
        setPanelRect(computeDefaultDepthProfileLayout(window.innerWidth, window.innerHeight));
      }
    }
  }, [resetNonce, clearSurfaceMarkers]);

  // Sync plotted profile stations to PlotStore surfaceMarkers (distinct diamond shape)
  useEffect(() => {
    if (!selectProfile || !plotOn) {
      clearSurfaceMarkers("profile");
      return;
    }
    const markers = stations.map((s) => ({
      id: s.id,
      kind: "profile" as const,
      lat: s.lat,
      lon: s.lon,
      color: s.color,
      label: fmtCoord(s.lat, s.lon, borderCompatible),
    }));
    setSurfaceMarkersByKind("profile", markers);
  }, [stations, selectProfile, plotOn, borderCompatible, setSurfaceMarkersByKind, clearSurfaceMarkers]);

  useEffect(() => () => { clearSurfaceMarkers("profile"); }, [clearSurfaceMarkers]);

  useEffect(() => {
    if (timeDimInfo) setTimeIdx(timeDimInfo.curIdx);
  }, [timeDimInfo?.curIdx]);

  // Clear old profile overlays if active 3D statistical field switches
  useEffect(() => {
    setStations([]);
    setFocusedStationId(null);
    setHoverIdx(null);
    colorCursorRef.current = 0;
  }, [isActive3DDepthAnalysis, temporalMode, analysisShape[0]]);

  const unitOpts = useMemo(
    () => (isActive3DDepthAnalysis ? getDisplayUnitOpts(temporalMode, diffMeta?.op) : { isDelta: false, isPercent: false }),
    [isActive3DDepthAnalysis, temporalMode, diffMeta?.op]
  );
  const conv = (v: number) => applyDisplayUnitConversion(v, unitConversion, unitOpts);
  const dispUnit = formatDisplayUnit(stations[0]?.unit || units[0], unitConversion, unitOpts);
  const dUnitRaw = cap.depthDimIdx >= 0 ? dimUnits[cap.depthDimIdx] || "m" : dimUnits[zIdx] || "m";
  const dUnitShort = shortDepthUnit(stations[0]?.depthUnit || dUnitRaw);
  const dName = cap.depthDimIdx >= 0 ? dimNames[cap.depthDimIdx] || "depth" : dimNames[zIdx] || "depth";

  const nearestIdx = (arr: ArrayLike<number> | undefined, target: number): number => {
    if (!arr || arr.length === 0) return 0;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < arr.length; i++) {
      const d = Math.abs(Number(arr[i]) - target);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  };

  const extractAt = useCallback(
    async (lat: number, lon: number, overrideTime?: number) => {
      if (!variable || !cap.hasDepthProfile) return;
      if (!rawYArray?.length || !xArray?.length) return;
      const reqId = ++reqIdRef.current;
      if (!usePlotStore.getState().selectProfile) {
        prepareCleanToolMode("profile");
        setSelectProfile(true);
      }
      setErr(null);

      let qLon = lon;
      if (xArray.length >= 2) {
        const xMin = Number(xArray[0]);
        const xMax = Number(xArray[xArray.length - 1]);
        if (xMin >= -1 && xMax > 180 && qLon < 0) qLon += 360;
        else if (xMin < 0 && xMax <= 181 && qLon > 180) qLon -= 360;
      }
      const li = nearestIdx(rawYArray, lat);
      const lo = nearestIdx(xArray, qLon);
      const sf = Math.pow(10, scalingFactors[0] ?? 0);

      // Path 1: Active 3D multi-depth statistical volume
      if (isActive3DDepthAnalysis && zArray?.length) {
        const nzSub = analysisShape[0];
        const nySub = analysisShape[1];
        const nxSub = analysisShape[2];
        const stride2d = nySub * nxSub;
        const safeLi = Math.max(0, Math.min(nySub - 1, li));
        const safeLo = Math.max(0, Math.min(nxSub - 1, lo));
        const depths: number[] = [];
        const values: (number | null)[] = [];
        let validCount = 0;
        let sfc: number | null = null;
        let bot: number | null = null;
        for (let k = 0; k < nzSub; k++) {
          depths.push(k < zArray.length ? Number(zArray[k]) : k);
          const rv = Number(analysisArray[k * stride2d + safeLi * nxSub + safeLo]);
          if (Number.isFinite(rv)) {
            const pv = rv * sf;
            values.push(pv);
            validCount++;
            if (sfc === null) sfc = pv;
            bot = pv;
          } else {
            values.push(null);
          }
        }
        if (validCount < 2) {
          setErr(zh ? "该像元为陆地或有效深度层不足" : "Land / insufficient wet depth levels at this cell");
          return;
        }
        const latReal = Number(rawYArray[safeLi] ?? lat);
        const lonReal = Number(xArray[safeLo] ?? lon);
        const id = `${latReal.toFixed(2)}_${lonReal.toFixed(2)}_3d`;
        setInputLat(latReal.toFixed(2));
        setInputLon(lonReal.toFixed(2));
        setFocusedStationId(id);
        setStations((prev) => {
          const existing = prev.find((s) => s.id === id);
          const color = existing?.color ?? PROFILE_COLORS[colorCursorRef.current++ % PROFILE_COLORS.length];
          const nextItem: DepthProfileStation = {
            id,
            color,
            lat: latReal,
            lon: lonReal,
            sourceLabel: analysisInfo?.operation || temporalMode.toUpperCase(),
            isActiveOverlay: true,
            depthUnit: dUnitRaw,
            unit: units[0] || "",
            depths,
            values,
            validCount,
            totalCount: nzSub,
            surfaceVal: sfc,
            bottomVal: bot,
          };
          const rest = prev.filter((s) => s.id !== id);
          return [...rest.slice(-5), nextItem];
        });
        return;
      }

      // Path 2: In-memory raw 3D depth volume at current timestep
      const useTime = overrideTime ?? timeIdx;
      const isCurrentInMemoryStep = !timeDimInfo || useTime === timeDimInfo.curIdx;
      if (cap.isDepthActiveZ && isCurrentInMemoryStep && !analysisMode) {
        try {
          const rawArr = GetCurrentArray();
          const nz = dataShape[0] ?? 0;
          const ny = dataShape[1] ?? rawYArray.length;
          const nx = dataShape[2] ?? xArray.length;
          if (rawArr && rawArr.length >= nz * ny * nx && nz >= 2 && zArray?.length) {
            const stride2d = ny * nx;
            const safeLi = Math.max(0, Math.min(ny - 1, li));
            const safeLo = Math.max(0, Math.min(nx - 1, lo));
            const depths: number[] = [];
            const values: (number | null)[] = [];
            let validCount = 0;
            let sfc: number | null = null;
            let bot: number | null = null;
            for (let k = 0; k < nz; k++) {
              depths.push(k < zArray.length ? Number(zArray[k]) : k);
              const rv = Number(rawArr[k * stride2d + safeLi * nx + safeLo]);
              if (Number.isFinite(rv)) {
                const pv = rv * sf;
                values.push(pv);
                validCount++;
                if (sfc === null) sfc = pv;
                bot = pv;
              } else {
                values.push(null);
              }
            }
            if (validCount < 2) {
              setErr(zh ? "该像元为陆地或有效深度层不足" : "Land / insufficient wet depth levels at this cell");
              return;
            }
            const latReal = Number(rawYArray[safeLi] ?? lat);
            const lonReal = Number(xArray[safeLo] ?? lon);
            const tLbl = timeDimInfo?.labels[useTime] ?? (zh ? "当前场" : "Current");
            const id = `${latReal.toFixed(2)}_${lonReal.toFixed(2)}_t${useTime}`;
            setInputLat(latReal.toFixed(2));
            setInputLon(lonReal.toFixed(2));
            setFocusedStationId(id);
            setStations((prev) => {
              const existing = prev.find((s) => s.id === id);
              const color = existing?.color ?? PROFILE_COLORS[colorCursorRef.current++ % PROFILE_COLORS.length];
              const nextItem: DepthProfileStation = {
                id,
                color,
                lat: latReal,
                lon: lonReal,
                sourceLabel: tLbl,
                isActiveOverlay: false,
                depthUnit: dUnitRaw,
                unit: units[0] || "",
                depths,
                values,
                validCount,
                totalCount: nz,
                surfaceVal: sfc,
                bottomVal: bot,
              };
              const rest = prev.filter((s) => s.id !== id);
              return [...rest.slice(-5), nextItem];
            });
            return;
          }
        } catch {
          // Fall through to native backend
        }
      }

      // Path 3: Native NetCDF backend
      if (!ncModule?.getPointProfile) {
        setErr(zh ? "当前数据源不支持该时间步深度廓线提取" : "Backend depth profile unavailable for this source.");
        return;
      }
      setBusy(true);
      try {
        const res = await ncModule.getPointProfile({
          variable,
          latIdx: li,
          lonIdx: lo,
          timeIdx: useTime,
        });
        if (reqId !== reqIdRef.current) return;
        if (res.validCount < 2) {
          setErr(zh ? "该像元为陆地或有效深度层不足" : "Land / insufficient wet depth levels at this cell");
          return;
        }
        const id = `${res.lat.toFixed(2)}_${res.lon.toFixed(2)}_t${useTime}`;
        setInputLat(res.lat.toFixed(2));
        setInputLon(res.lon.toFixed(2));
        setFocusedStationId(id);
        setStations((prev) => {
          const existing = prev.find((s) => s.id === id);
          const color = existing?.color ?? PROFILE_COLORS[colorCursorRef.current++ % PROFILE_COLORS.length];
          const nextItem: DepthProfileStation = {
            id,
            color,
            lat: res.lat,
            lon: res.lon,
            sourceLabel: res.timeLabel || timeDimInfo?.labels[useTime] || "",
            isActiveOverlay: false,
            depthUnit: res.depthUnit || dUnitRaw,
            unit: res.unit || units[0] || "",
            depths: res.depths,
            values: res.values,
            validCount: res.validCount,
            totalCount: res.totalCount,
            surfaceVal: res.surfaceVal,
            bottomVal: res.bottomVal,
          };
          const rest = prev.filter((s) => s.id !== id);
          return [...rest.slice(-5), nextItem];
        });
      } catch (e: any) {
        if (reqId !== reqIdRef.current) return;
        setErr(e?.message ?? String(e));
      } finally {
        if (reqId === reqIdRef.current) setBusy(false);
      }
    },
    [
      variable,
      cap,
      rawYArray,
      xArray,
      scalingFactors,
      isActive3DDepthAnalysis,
      zArray,
      analysisShape,
      analysisArray,
      analysisInfo,
      temporalMode,
      dUnitRaw,
      units,
      timeIdx,
      timeDimInfo,
      analysisMode,
      dataShape,
      ncModule,
      setSelectProfile,
      zh,
    ]
  );

  const extractRef = useRef(extractAt);
  extractRef.current = extractAt;
  useEffect(() => {
    const onPick = (ev: Event) => {
      const detail = (ev as CustomEvent<{ lat: number; lon: number; timeIdx?: number; force?: boolean }>).detail;
      if (!detail || !Number.isFinite(detail.lat) || !Number.isFinite(detail.lon)) return;
      if (selectProfileRef.current && !pickActiveRef.current && !detail.force) return;
      setInputLat(detail.lat.toFixed(2));
      setInputLon(detail.lon.toFixed(2));
      void extractRef.current(detail.lat, detail.lon, detail.timeIdx);
    };
    window.addEventListener("pelagic:pick-depth-profile", onPick);
    return () => window.removeEventListener("pelagic:pick-depth-profile", onPick);
  }, []);

  if (!plotOn || !cap.hasDepthProfile || !selectProfile) return null;

  const rect =
    panelRect ??
    computeDefaultDepthProfileLayout(
      typeof window !== "undefined" ? window.innerWidth : 1440,
      typeof window !== "undefined" ? window.innerHeight : 900
    );

  const onHeaderDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button, input, select")) return;
    userMovedRef.current = true;
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: rect.x, oy: rect.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onHeaderMove = (e: React.PointerEvent) => {
    if (!dragRef.current) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const x = Math.max(8, Math.min(vw - Math.min(rect.w, 200), dragRef.current.ox + (e.clientX - dragRef.current.sx)));
    const y = Math.max(36, Math.min(vh - 140, dragRef.current.oy + (e.clientY - dragRef.current.sy)));
    setPanelRect((prev) => (prev ? { ...prev, x, y } : { ...rect, x, y }));
  };
  const onHeaderUp = () => {
    dragRef.current = null;
  };

  const onResizeDown = (dir: ResizeDir) => (e: React.PointerEvent) => {
    e.stopPropagation();
    userMovedRef.current = true;
    resizeRef.current = { dir, sx: e.clientX, sy: e.clientY, orig: { ...rect } };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onResizeMove = (e: React.PointerEvent) => {
    const r = resizeRef.current;
    if (!r) return;
    const dx = e.clientX - r.sx;
    const dy = e.clientY - r.sy;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const minW = 320;
    const minH = 340;
    const maxW = Math.max(minW, Math.floor(vw * 0.70));
    const maxH = Math.max(minH, Math.floor(vh * 0.88));

    let { x, y, w, h } = r.orig;
    if (r.dir === "e" || r.dir === "se") {
      w = Math.max(minW, Math.min(maxW, vw - x - 8, r.orig.w + dx));
    }
    if (r.dir === "w" || r.dir === "sw") {
      const rightEdge = r.orig.x + r.orig.w;
      const nextW = Math.max(minW, Math.min(maxW, rightEdge - 8, r.orig.w - dx));
      x = rightEdge - nextW;
      w = nextW;
    }
    if (r.dir === "s" || r.dir === "se" || r.dir === "sw") {
      h = Math.max(minH, Math.min(maxH, vh - y - 16, r.orig.h + dy));
    }
    setPanelRect({ x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) });
  };
  const onResizeUp = () => {
    resizeRef.current = null;
  };

  const handleManualExtract = () => {
    const la = Number(inputLat);
    const lo = Number(inputLon);
    if (!Number.isFinite(la) || !Number.isFinite(lo)) {
      setErr(zh ? "请输入有效的经纬度数值" : "Enter valid lat/lon numbers");
      return;
    }
    void extractAt(la, lo);
  };

  const handleClose = () => {
    setSelectProfile(false);
  };

  // Responsive SVG dimensions matched 1:1 with live container CSS pixels
  const W = Math.max(240, chartSize.w);
  const H = Math.max(180, chartSize.h);
  const pL = 56;
  const pR = 16;
  const pT = 40;
  const pB = 14;
  const plotW = Math.max(120, W - pL - pR);
  const plotH = Math.max(100, H - pT - pB);

  let vMin0 = Infinity;
  let vMax0 = -Infinity;
  let dMin = Infinity;
  let dMax = -Infinity;
  let dMinPos = Infinity;
  for (const st of stations) {
    for (let i = 0; i < st.values.length; i++) {
      const v = st.values[i];
      const d = st.depths[i];
      if (v !== null && Number.isFinite(v)) {
        const cv = conv(v);
        if (cv < vMin0) vMin0 = cv;
        if (cv > vMax0) vMax0 = cv;
        if (Number.isFinite(d)) {
          if (d < dMin) dMin = d;
          if (d > dMax) dMax = d;
          if (d > 0 && d < dMinPos) dMinPos = d;
        }
      }
    }
  }
  if (!Number.isFinite(vMin0)) {
    vMin0 = 0;
    vMax0 = 1;
  }
  if (vMax0 === vMin0) {
    vMin0 -= 0.5;
    vMax0 += 0.5;
  }
  const vPad = (vMax0 - vMin0) * 0.08;
  const vMin = vMin0 - vPad;
  const vMax = vMax0 + vPad;
  if (!Number.isFinite(dMin) || !Number.isFinite(dMax) || dMax === dMin) {
    dMin = 0;
    dMax = 100;
  }

  const canUseLog = dMax > 0 && Number.isFinite(dMinPos) && dMax / Math.max(dMinPos, 1e-2) >= 5;
  const useLog = logDepth && canUseLog;
  const logFloor = Math.max(1e-2, Math.min(dMinPos, dMax * 1e-3));
  const dLogMin = Math.log10(Math.max(dMin, logFloor));
  const dLogMax = Math.log10(Math.max(dMax, logFloor * 10));

  const toX = (v: number) => pL + ((v - vMin) / (vMax - vMin || 1)) * plotW;
  const toY = (d: number) => {
    if (useLog) {
      const lv = Math.log10(Math.max(d, logFloor));
      return pT + ((lv - dLogMin) / (dLogMax - dLogMin || 1)) * plotH;
    }
    return pT + ((d - dMin) / (dMax - dMin || 1)) * plotH;
  };

  const xTickCount = Math.max(3, Math.min(6, Math.floor(plotW / 64)));
  const xTickFracs = Array.from({ length: xTickCount }, (_, i) => i / Math.max(1, xTickCount - 1));

  const yLinearTickCount = Math.max(4, Math.min(8, Math.floor(plotH / 48)));
  const depthTicks = (() => {
    if (useLog) {
      const res: number[] = [];
      const p0 = Math.floor(dLogMin);
      const p1 = Math.ceil(dLogMax);
      for (let p = p0; p <= p1; p++) {
        for (const m of [1, 2, 5]) {
          const val = m * Math.pow(10, p);
          if (val >= Math.max(dMin, logFloor) * 0.99 && val <= dMax * 1.01) res.push(val);
        }
      }
      if (res.length >= 2) return res.slice(0, 8);
    }
    return Array.from({ length: yLinearTickCount }, (_, i) => dMin + (i / Math.max(1, yLinearTickCount - 1)) * (dMax - dMin));
  })();

  const refSt = stations.find((s) => s.id === focusedStationId) ?? stations[stations.length - 1];

  const activeStats = (() => {
    if (!refSt) return null;
    const rawStats = computeDepthProfileStats(refSt.depths, refSt.values);
    if (!rawStats) return null;
    return {
      ...rawStats,
      surfaceVal: conv(rawStats.surfaceVal),
      bottomVal: conv(rawStats.bottomVal),
      minVal: conv(rawStats.minVal),
      maxVal: conv(rawStats.maxVal),
      mean: conv(rawStats.mean),
    };
  })();

  // Clamped hover tooltip coordinates (flips above/below hover line and stays inside SVG bounds)
  const hoverDepthVal = hoverIdx !== null && refSt ? refSt.depths[hoverIdx] : undefined;
  const hoverPixelY = hoverDepthVal !== undefined && Number.isFinite(hoverDepthVal) ? toY(hoverDepthVal) : 0;
  const estTipH = 26 + stations.length * 16;
  const tipTop =
    hoverPixelY + 10 + estTipH <= H - 6
      ? Math.max(6, hoverPixelY + 10)
      : Math.max(6, Math.min(H - estTipH - 6, hoverPixelY - estTipH - 10));

  const handleExportCsv = () => {
    if (!stations.length) return;
    const base = stations[0];
    if (stations.length === 1) {
      exportSeriesToCsv(
        `${variable ?? "var"}_profile_${base.lat.toFixed(1)}_${base.lon.toFixed(1)}.csv`,
        `${dName}_${dUnitShort}`,
        `${variable ?? "value"}${dispUnit ? `_${dispUnit}` : ""}`,
        base.depths.map((d) => String(d)),
        base.values.map((v) => (v === null ? NaN : conv(v)))
      );
    } else {
      const header = [`${dName}_${dUnitShort}`, ...stations.map((s) => `${variable}_${s.lat.toFixed(1)}_${s.lon.toFixed(1)}`)].join(",");
      const rows = [header];
      for (let i = 0; i < base.depths.length; i++) {
        const bd = base.depths[i];
        const vals = stations.map((s) => {
          const idx = s === base ? i : findNearestDepthIndex(s.depths, bd);
          const v = idx >= 0 ? s.values[idx] : null;
          return v !== null && Number.isFinite(v) ? String(conv(v)) : "";
        });
        rows.push([String(bd), ...vals].join(","));
      }
      const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${variable ?? "var"}_profile_multi.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    showToast(zh ? "已导出深度廓线 CSV" : "Exported depth profile CSV", "success");
  };

  return (
    <div
      ref={panelRef}
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
      className="fixed z-[65] flex flex-col rounded-2xl border border-border/75 bg-popover/92 backdrop-blur-2xl text-popover-foreground shadow-2xl overflow-hidden text-xs select-none"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Header (draggable) */}
      <div
        className="shrink-0 flex items-center justify-between gap-1.5 px-3 py-1.5 border-b border-border/60 bg-muted/25 cursor-move"
        onPointerDown={onHeaderDown}
        onPointerMove={onHeaderMove}
        onPointerUp={onHeaderUp}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <GripHorizontal className="size-3.5 text-muted-foreground shrink-0" />
          <DepthProfileIcon className="size-4 text-emerald-500 shrink-0" />
          <span className="font-semibold text-[11.5px] truncate">{zh ? "深度廓线" : "Depth Profile"}</span>
          {variable && (
            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-muted/80 text-muted-foreground truncate">
              {variable}
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {stations.length > 0 && (
            <>
              {canUseLog && (
                <button
                  type="button"
                  onClick={() => setLogDepth((v) => !v)}
                  className={`h-5 px-1.5 rounded border text-[10px] font-medium cursor-pointer transition-colors ${
                    logDepth
                      ? "border-emerald-500/45 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                      : "border-border/70 text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {logDepth ? (zh ? "对数" : "Log") : zh ? "线性" : "Lin"}
                </button>
              )}
              <Button variant="ghost" size="sm" className="h-5 px-1.5 text-[10px] gap-0.5 cursor-pointer" onClick={handleExportCsv}>
                <Download className="size-2.5" />
                CSV
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-5 px-1.5 text-[10px] gap-0.5 cursor-pointer"
                onClick={() => {
                  exportSvgAsPng(svgRef.current, `${variable ?? "var"}_depth_profile.png`);
                  showToast(zh ? "已导出深度廓线 PNG" : "Exported depth profile PNG", "success");
                }}
              >
                <ImageIcon className="size-2.5" />
                PNG
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-5 w-5 rounded text-muted-foreground hover:text-rose-500 cursor-pointer"
                title={zh ? "清空廓线" : "Clear profiles"}
                onClick={() => {
                  setStations([]);
                  setFocusedStationId(null);
                  setHoverIdx(null);
                  colorCursorRef.current = 0;
                }}
              >
                <Trash2 className="size-3" />
              </Button>
            </>
          )}
          <Button variant="ghost" size="icon" className="h-5 w-5 rounded-full cursor-pointer" onClick={handleClose}>
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Controls */}
      <div className="shrink-0 px-3 py-1.5 border-b border-border/45 bg-muted/10 space-y-1.5 text-[10.5px]">
        {isActive3DDepthAnalysis ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] text-sky-700 dark:text-sky-400">
            <span className="truncate font-medium">
              {zh
                ? `基于三维统计场 · ${analysisInfo?.operation ?? temporalMode}`
                : `3D Active Field · ${analysisInfo?.operation ?? temporalMode}`}
            </span>
            <span className="font-mono shrink-0">
              {analysisShape[0]}
              {zh ? "层" : " lvls"}
            </span>
          </div>
        ) : (
          timeDimInfo &&
          timeDimInfo.len > 1 && (
            <div className="flex items-center gap-1">
              <span className="text-muted-foreground shrink-0">{zh ? "时间步" : "Time"}</span>
              <button
                type="button"
                disabled={timeIdx <= 0 || busy}
                onClick={() => {
                  const n = Math.max(0, timeIdx - 1);
                  setTimeIdx(n);
                  if (stations.length > 0) {
                    const last = stations[stations.length - 1];
                    void extractAt(last.lat, last.lon, n);
                  }
                }}
                className="h-5.5 w-5.5 rounded border border-border bg-background hover:bg-muted disabled:opacity-40 cursor-pointer"
              >
                ‹
              </button>
              <select
                value={timeIdx}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  setTimeIdx(n);
                  if (stations.length > 0) {
                    const last = stations[stations.length - 1];
                    void extractAt(last.lat, last.lon, n);
                  }
                }}
                className="h-5.5 flex-1 min-w-0 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              >
                {timeDimInfo.labels.map((lbl, i) => (
                  <option key={i} value={i}>
                    {lbl} ({i + 1}/{timeDimInfo.len})
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={timeIdx >= timeDimInfo.len - 1 || busy}
                onClick={() => {
                  const n = Math.min(timeDimInfo.len - 1, timeIdx + 1);
                  setTimeIdx(n);
                  if (stations.length > 0) {
                    const last = stations[stations.length - 1];
                    void extractAt(last.lat, last.lon, n);
                  }
                }}
                className="h-5.5 w-5.5 rounded border border-border bg-background hover:bg-muted disabled:opacity-40 cursor-pointer"
              >
                ›
              </button>
            </div>
          )
        )}

        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => setPickActive((v) => !v)}
            title={
              pickActive
                ? zh
                  ? "图上选点已开启：点击地图/球面/体渲染即提取廓线，再次点击可暂停"
                  : "Map picking active: click plot to sample profile; click again to pause"
                : zh
                  ? "图上选点已暂停：点击开启地图点选"
                  : "Map picking paused: click to enable map picking"
            }
            className={`inline-flex items-center gap-1 h-5.5 px-1.5 rounded-md border text-[10px] font-medium cursor-pointer transition-colors ${
              pickActive
                ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground"
            }`}
          >
            <Crosshair className="size-3 shrink-0" />
            <span>{zh ? "选点" : "Pick"}</span>
          </button>
          <span className="text-muted-foreground">{zh ? "纬" : "Lat"}</span>
          <input
            type="text"
            value={inputLat}
            placeholder="0.0"
            onChange={(e) => setInputLat(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleManualExtract();
            }}
            className="h-5.5 w-13 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
          />
          <span className="text-muted-foreground">{zh ? "经" : "Lon"}</span>
          <input
            type="text"
            value={inputLon}
            placeholder="-150.0"
            onChange={(e) => setInputLon(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleManualExtract();
            }}
            className="h-5.5 w-13 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
          />
          <Button size="sm" disabled={busy} onClick={handleManualExtract} className="h-5.5 px-2 text-[10px] gap-1 ml-auto cursor-pointer">
            {busy && <Loader2 className="size-3 animate-spin" />}
            {zh ? "提取" : "Plot"}
          </Button>
        </div>
      </div>

      {/* Flexible Vertical SVG profile body */}
      <div className="flex-1 min-h-0 flex flex-col p-2.5 gap-1.5 overflow-hidden">
        {err && (
          <div className="shrink-0 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[10px] text-rose-700 dark:text-rose-400">
            {err}
          </div>
        )}

        <div ref={chartBoxRef} className="relative flex-1 min-h-[160px] w-full">
          {stations.length === 0 ? (
            <div className="h-full w-full rounded-xl border border-dashed border-border/70 bg-muted/20 flex flex-col items-center justify-center gap-1.5 text-center px-4 text-muted-foreground">
              {busy ? (
                <div className="inline-flex items-center gap-2 text-emerald-600 dark:text-emerald-400">
                  <Loader2 className="size-4 animate-spin" />
                  <span>{zh ? "正在提取深度廓线…" : "Extracting depth profile…"}</span>
                </div>
              ) : (
                <>
                  <DepthProfileIcon className="size-6 opacity-70 text-emerald-500" />
                  <span className="text-[11px] font-medium text-foreground/85">
                    {zh
                      ? "点击球面、平面或体渲染任意海域绘制垂直廓线"
                      : "Click any ocean cell on Sphere, Flat Map, or Volume"}
                  </span>
                  <span className="text-[10px]">
                    {zh
                      ? `纵轴深度向下（${cap.depthLen} 层）· 支持多站叠加对比`
                      : `Depth increases downward (${cap.depthLen} lvls) · Multi-station`}
                  </span>
                </>
              )}
            </div>
          ) : (
            <>
              <svg
                ref={svgRef}
                viewBox={`0 0 ${W} ${H}`}
                width={W}
                height={H}
                className="w-full h-full block rounded-xl border border-border/60 bg-background/70"
                onMouseMove={(e) => {
                  if (!refSt || refSt.depths.length === 0) return;
                  const svgRect = e.currentTarget.getBoundingClientRect();
                  const py = ((e.clientY - svgRect.top) / svgRect.height) * H;
                  if (py < pT - 6 || py > pT + plotH + 6) {
                    setHoverIdx(null);
                    return;
                  }
                  let best = 0;
                  let bestD = Infinity;
                  for (let i = 0; i < refSt.depths.length; i++) {
                    const dy = Math.abs(toY(refSt.depths[i]) - py);
                    if (dy < bestD) {
                      bestD = dy;
                      best = i;
                    }
                  }
                  setHoverIdx(best);
                }}
                onMouseLeave={() => setHoverIdx(null)}
              >
                {/* Top X-axis title */}
                <text
                  x={pL + plotW / 2}
                  y={13}
                  textAnchor="middle"
                  fontSize={10.5}
                  fontWeight={600}
                  className="fill-foreground/90"
                >
                  {`${variable ?? ""}${dispUnit ? ` [${dispUnit}]` : ""}`}
                </text>

                {/* Top X-axis ticks & vertical gridlines */}
                {xTickFracs.map((f) => {
                  const x = pL + f * plotW;
                  const xv = vMin + f * (vMax - vMin);
                  const anchor = f === 0 ? "start" : f === 1 ? "end" : "middle";
                  return (
                    <g key={`x-${f}`}>
                      <line
                        x1={x}
                        x2={x}
                        y1={pT}
                        y2={pT + plotH}
                        stroke="currentColor"
                        strokeOpacity={0.11}
                        strokeDasharray={f === 0 ? undefined : "3 3"}
                      />
                      <line x1={x} x2={x} y1={pT - 4} y2={pT} stroke="currentColor" strokeOpacity={0.45} />
                      <text x={x} y={pT - 8} textAnchor={anchor} fontSize={9.5} fontWeight={500} className="fill-foreground/85 font-mono">
                        {fmtVal(xv, 2)}
                      </text>
                    </g>
                  );
                })}

                {/* Left Y-axis depth ticks (increasing DOWNWARD) & horizontal gridlines */}
                {depthTicks.map((dv, idx) => {
                  const y = toY(dv);
                  return (
                    <g key={`y-${idx}`}>
                      <line x1={pL} x2={pL + plotW} y1={y} y2={y} stroke="currentColor" strokeOpacity={0.12} strokeDasharray="3 3" />
                      <line x1={pL - 4} x2={pL} y1={y} y2={y} stroke="currentColor" strokeOpacity={0.45} />
                      <text x={pL - 6} y={y + 3.5} textAnchor="end" fontSize={9.5} fontWeight={500} className="fill-foreground/85 font-mono">
                        {fmtDepthTick(dv)}
                      </text>
                    </g>
                  );
                })}

                {/* Axes border lines */}
                <line x1={pL} x2={pL + plotW} y1={pT} y2={pT} stroke="currentColor" strokeOpacity={0.4} />
                <line x1={pL} x2={pL} y1={pT} y2={pT + plotH} stroke="currentColor" strokeOpacity={0.4} />

                {/* Left Y-axis title */}
                <text
                  x={12}
                  y={pT + plotH / 2}
                  textAnchor="middle"
                  fontSize={10}
                  fontWeight={600}
                  transform={`rotate(-90 12 ${pT + plotH / 2})`}
                  className="fill-foreground/90"
                >
                  {`${dName} [${dUnitShort}]`}
                </text>

                {/* Max gradient depth subtle reference marker on active curve */}
                {activeStats?.maxGradDepth !== null &&
                  activeStats?.maxGradDepth !== undefined &&
                  activeStats.maxGradDepth >= dMin &&
                  activeStats.maxGradDepth <= dMax && (
                    <line
                      x1={pL}
                      x2={pL + plotW}
                      y1={toY(activeStats.maxGradDepth)}
                      y2={toY(activeStats.maxGradDepth)}
                      stroke={refSt?.color || "#10b981"}
                      strokeOpacity={0.28}
                      strokeWidth={1}
                      strokeDasharray="2 4"
                    />
                  )}

                {/* Vertical profile curves */}
                {stations.map((st) => {
                  let dPath = "";
                  let pen = false;
                  for (let i = 0; i < st.values.length; i++) {
                    const v = st.values[i];
                    const d = st.depths[i];
                    if (v === null || !Number.isFinite(v) || !Number.isFinite(d)) {
                      pen = false;
                      continue;
                    }
                    dPath += `${pen ? "L" : "M"}${toX(conv(v)).toFixed(1)},${toY(d).toFixed(1)}`;
                    pen = true;
                  }
                  return (
                    <g key={st.id}>
                      <path d={dPath} fill="none" stroke={st.color} strokeWidth={2.0} strokeLinejoin="round" />
                      {st.values.length <= 65 &&
                        st.values.map((v, i) =>
                          v !== null && Number.isFinite(v) && Number.isFinite(st.depths[i]) ? (
                            <circle key={i} cx={toX(conv(v))} cy={toY(st.depths[i])} r={2.2} fill={st.color} />
                          ) : null
                        )}
                    </g>
                  );
                })}

                {/* Interactive horizontal hover crosshair */}
                {hoverIdx !== null && refSt && hoverDepthVal !== undefined && Number.isFinite(hoverDepthVal) && (
                  <g>
                    <line
                      x1={pL}
                      x2={pL + plotW}
                      y1={hoverPixelY}
                      y2={hoverPixelY}
                      stroke="#10b981"
                      strokeOpacity={0.75}
                      strokeDasharray="3 2"
                    />
                    {stations.map((st) => {
                      const si = st === refSt ? hoverIdx : findNearestDepthIndex(st.depths, hoverDepthVal);
                      const v = si >= 0 ? st.values[si] : null;
                      const d = si >= 0 ? st.depths[si] : NaN;
                      if (v === null || v === undefined || !Number.isFinite(v) || !Number.isFinite(d)) return null;
                      return (
                        <circle
                          key={`hv-${st.id}`}
                          cx={toX(conv(v))}
                          cy={toY(d)}
                          r={3.8}
                          fill={st.color}
                          stroke="#ffffff"
                          strokeWidth={1.4}
                        />
                      );
                    })}
                  </g>
                )}
              </svg>

              {/* Clamped floating multi-station hover tooltip */}
              {hoverIdx !== null && refSt && hoverDepthVal !== undefined && Number.isFinite(hoverDepthVal) && (
                <div
                  style={{ top: tipTop, right: 8, maxWidth: Math.max(150, W - 16) }}
                  className="pointer-events-none absolute rounded-lg border border-border/75 bg-popover/95 backdrop-blur-md px-2 py-1 shadow-lg text-[10px] font-mono tabular-nums space-y-0.5 z-10"
                >
                  <div className="font-semibold text-foreground">
                    {dName}: {fmtDepthTick(hoverDepthVal)} {dUnitShort}
                  </div>
                  {stations.map((st) => {
                    const si = st === refSt ? hoverIdx : findNearestDepthIndex(st.depths, hoverDepthVal);
                    const v = si >= 0 ? st.values[si] : null;
                    return (
                      <div key={`tip-${st.id}`} className="flex items-center gap-1.5 whitespace-nowrap">
                        <span className="size-1.5 rounded-full shrink-0" style={{ backgroundColor: st.color }} />
                        <span className="text-muted-foreground">{fmtCoord(st.lat, st.lon, borderCompatible)}:</span>
                        <span className="font-semibold text-foreground">
                          {v !== null && v !== undefined && Number.isFinite(v)
                            ? `${fmtVal(conv(v), 3)}${dispUnit ? ` ${dispUnit}` : ""}`
                            : "NaN"}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>

        {/* Scientific Profile Summary Strip (Surface/Bottom, Min/Max @ depth, Max Gradient Depth) */}
        {activeStats && refSt && (
          <div className="shrink-0 flex flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1 rounded-md bg-muted/35 border border-border/45 text-[9.5px] font-mono tabular-nums text-muted-foreground">
            <span>
              {zh ? "表" : "Sfc"} <b className="text-foreground">{fmtVal(activeStats.surfaceVal, 2)}</b>
            </span>
            <span>
              {zh ? "底" : "Bot"} <b className="text-foreground">{fmtVal(activeStats.bottomVal, 2)}</b>
            </span>
            <span>
              {zh ? "最小" : "Min"} <b className="text-foreground">{fmtVal(activeStats.minVal, 2)}</b>
              @{fmtDepthTick(activeStats.minDepth)}
              {dUnitShort}
            </span>
            <span>
              {zh ? "最大" : "Max"} <b className="text-foreground">{fmtVal(activeStats.maxVal, 2)}</b>
              @{fmtDepthTick(activeStats.maxDepth)}
              {dUnitShort}
            </span>
            {activeStats.maxGradDepth !== null && (
              <span title={zh ? "最大垂直梯度深度（跃层核心深度）" : "Depth of maximum vertical gradient (cline depth)"}>
                {zh ? "最大梯度" : "Max|d/dz|"} @
                <b className="text-emerald-600 dark:text-emerald-400">
                  {fmtDepthTick(activeStats.maxGradDepth)}
                  {dUnitShort}
                </b>
              </span>
            )}
          </div>
        )}

        {/* Station legend & Surface/Bottom KPIs */}
        {stations.length > 0 && (
          <div className="shrink-0 space-y-1 max-h-[82px] overflow-y-auto">
            {stations.map((st) => {
              const isFocused = refSt?.id === st.id;
              return (
                <div
                  key={st.id}
                  onClick={() => setFocusedStationId(st.id)}
                  className={`flex items-center justify-between gap-1.5 rounded-lg border px-2 py-0.5 text-[9.5px] font-mono tabular-nums cursor-pointer transition-colors ${
                    isFocused
                      ? "border-emerald-500/50 bg-emerald-500/10"
                      : "border-border/65 bg-muted/35 hover:bg-muted/60"
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="size-1.5 rotate-45 shrink-0" style={{ backgroundColor: st.color }} />
                    <span className="font-medium text-foreground shrink-0">{fmtCoord(st.lat, st.lon, borderCompatible)}</span>
                    <span className="text-muted-foreground truncate">
                      · {st.sourceLabel} · {st.validCount}/{st.totalCount}
                      {zh ? "层" : "L"}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 text-muted-foreground">
                    {st.surfaceVal !== null && (
                      <span>
                        {zh ? "表" : "Sfc"} {fmtVal(conv(st.surfaceVal), 2)}
                      </span>
                    )}
                    {st.bottomVal !== null && (
                      <span>
                        {zh ? "底" : "Bot"} {fmtVal(conv(st.bottomVal), 2)}
                      </span>
                    )}
                    <button
                      type="button"
                      aria-label={zh ? "移除廓线" : "Remove profile"}
                      onClick={(e) => {
                        e.stopPropagation();
                        setStations((prev) => prev.filter((x) => x.id !== st.id));
                        if (focusedStationId === st.id) setFocusedStationId(null);
                      }}
                      className="text-muted-foreground hover:text-foreground cursor-pointer"
                    >
                      <X className="size-2.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Interactive Resize Handles */}
      <div
        className="absolute top-2 bottom-3 right-0 w-1.5 cursor-ew-resize"
        onPointerDown={onResizeDown("e")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
      />
      <div
        className="absolute top-2 bottom-3 left-0 w-1.5 cursor-ew-resize"
        onPointerDown={onResizeDown("w")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
      />
      <div
        className="absolute left-3 right-3 bottom-0 h-1.5 cursor-ns-resize"
        onPointerDown={onResizeDown("s")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
      />
      <div
        className="absolute left-0 bottom-0 size-3.5 cursor-nesw-resize"
        onPointerDown={onResizeDown("sw")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
      />
      <div
        title={zh ? "拖拽调整窗口大小" : "Drag to resize"}
        className="absolute right-0 bottom-0 size-4 cursor-nwse-resize flex items-end justify-end p-1 text-muted-foreground/55 hover:text-foreground/80"
        onPointerDown={onResizeDown("se")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
      >
        <svg width="8" height="8" viewBox="0 0 8 8" fill="none" className="pointer-events-none">
          <path d="M7 1L1 7M7 4.5L4.5 7" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      </div>
    </div>
  );
};
