"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import {
  Crosshair,
  Download,
  Globe,
  GripHorizontal,
  Image as ImageIcon,
  Loader2,
  MapPin,
  SquareDashed,
  Trash2,
  Waves,
  X,
} from "lucide-react";
import { DepthProfileIcon } from "@/components/widgets/Icons";
import { Button } from "@/components/ui/button-enhanced";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore, type CustomRegionBox } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices, useGeoDimAxis } from "@/hooks";
import { useLanguageStore } from "@/lib/i18n";
import { decodeCFTime, exportSeriesToCsv, getTimeCalendarFromMeta } from "@/lib/oceanAnalytics";
import { BASIN_BY_ID, OCEAN_BASINS } from "@/lib/oceanBasins";
import { detectVolumeAxisLayout, getToolSeriesCapabilities } from "@/lib/axisOrientation";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { alignCoordToLength, computeLocalRegionDepthProfile, normalizeDepthAxis } from "@/lib/verticalDiagnostics";
import { getDisplayUnitOpts } from "./colorbarUtils";
import { GetCurrentArray } from "@/lib/helpers";
import { isCurrentArrayFresh, ensureFreshCurrentArray } from "@/data/zarr/GetArray";
import { prepareCleanToolMode } from "@/lib/resetState";
import { showToast } from "@/lib/toast";
import {
  workspaceSnapshotRegistry,
  type WorkspaceDepthProfileSnapshot,
} from "@/lib/workspaceSnapshotRegistry";
import type { RegionProfileParams, RegionProfileResult } from "@/data/loaders/loadNativeNetCDF";
import {
  REGION_BOX_PRESETS,
  csvSafeCell,
  formatBboxShortLabel,
  parseRegionBoxDetail,
  type PanelRect,
} from "./TimeSeriesDrawer";

const PROFILE_COLORS = ["#10b981", "#38bdf8", "#f97316", "#a78bfa", "#f43f5e", "#eab308"];
const SELECTABLE_BASINS = OCEAN_BASINS.filter((b) => b.id !== 0);

export type DepthProfileScope = "point" | "global" | "basin" | "bbox";
export type DepthProfileTimeMode = "single" | "epoch";

export interface OpenDepthProfileDetail {
  mode?: DepthProfileScope;
  basinId?: number;
  bbox?: CustomRegionBox | [number, number, number, number];
  lat?: number;
  lon?: number;
  yearStart?: number;
  yearEnd?: number;
  autoExtract?: boolean;
}

export interface DepthProfileStation {
  id: string;
  color: string;
  lat: number;
  lon: number;
  sourceKind?: DepthProfileScope;
  label?: string;
  sourceLabel: string;
  epochLabel?: string;
  basinId?: number;
  bbox?: [number, number, number, number];
  cellCount?: number;
  stepCount?: number;
  isActiveOverlay: boolean;
  depthUnit: string;
  unit: string;
  depths: number[];
  values: (number | null)[];
  stds?: (number | null)[];
  counts?: number[];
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
  let minVal = Infinity;
  let minDepth = pts[0].d;
  let maxVal = -Infinity;
  let maxDepth = pts[0].d;

  for (const p of pts) {
    sum += p.v;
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
  let sumSqDiff = 0;
  for (const p of pts) {
    const diff = p.v - mean;
    sumSqDiff += diff * diff;
  }
  const variance = Math.max(0, sumSqDiff / pts.length);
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
  const w = Math.round(Math.max(320, Math.min(396, safeW - rightMargin - 16)));
  const top = 82;
  const h = Math.round(Math.max(400, Math.min(580, safeH - top - 96)));
  const x = Math.max(8, safeW - rightMargin - w);
  return { x, y: top, w, h };
}

const fmtVal = (v: number | null | undefined, digits = 2): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs > 0 && (abs < 1e-3 || abs >= 1e6)) return v.toExponential(2);
  if (abs >= 1000) return v.toFixed(0);
  if (abs >= 10) return v.toFixed(digits);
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

function stationBaseLabel(st: DepthProfileStation, borderCompatible: boolean): string {
  if (st.sourceKind && st.sourceKind !== "point") {
    return st.label || st.sourceLabel;
  }
  return fmtCoord(st.lat, st.lon, borderCompatible);
}

function stationTooltipLabel(st: DepthProfileStation, borderCompatible: boolean): string {
  const base = stationBaseLabel(st, borderCompatible);
  if (st.epochLabel) return `${base} · ${st.epochLabel}`;
  if (st.sourceKind && st.sourceKind !== "point" && st.sourceLabel) {
    return `${base} · ${st.sourceLabel}`;
  }
  return base;
}

function shortDepthUnit(raw: string): string {
  const s = (raw || "").trim();
  const low = s.toLowerCase();
  if (!s || low.includes("since")) return "m";
  if (/^met(re|er)s?$/.test(low)) return "m";
  if (/^centimet(re|er)s?$/.test(low)) return "cm";
  if (/^millimet(re|er)s?$/.test(low)) return "mm";
  return s;
}

export interface NormalizedStationProfileData {
  depths: number[];
  values: (number | null)[];
  stds?: (number | null)[];
  counts?: number[];
  depthUnit: "m";
  validCount: number;
  totalCount: number;
  surfaceVal: number | null;
  bottomVal: number | null;
}

/**
 * Normalizes any vertical profile (cm/mm/km/dbar/m; positive-down or negative-down ROMS;
 * ascending or descending) into strictly ascending positive-downward meters ("m"),
 * reordering values, optional stds, and optional counts in lockstep.
 */
export function normalizeStationDepthProfile(params: {
  depths: ArrayLike<number | null | undefined>;
  values: ArrayLike<number | null | undefined>;
  depthUnit?: string;
  stds?: ArrayLike<number | null | undefined>;
  counts?: ArrayLike<number | null | undefined>;
  scaleFactor?: number;
  suppressZeroStds?: boolean;
}): NormalizedStationProfileData {
  const {
    depths: rawDepthsIn,
    values: rawValuesIn,
    depthUnit,
    stds: rawStdsIn,
    counts: rawCountsIn,
    scaleFactor = 1,
    suppressZeroStds = false,
  } = params;

  const nLen = Math.min(rawDepthsIn.length, rawValuesIn.length);
  const finiteDepths: number[] = [];
  const srcIndices: number[] = [];
  for (let i = 0; i < nLen; i++) {
    const rawD = rawDepthsIn[i];
    if (rawD === null || rawD === undefined) continue;
    const dNum = Number(rawD);
    if (!Number.isFinite(dNum)) continue;
    finiteDepths.push(dNum);
    srcIndices.push(i);
  }

  const norm = normalizeDepthAxis(finiteDepths, depthUnit);
  const order = norm.origIndices;
  const depths: number[] = [];
  const values: (number | null)[] = [];
  const stds: (number | null)[] | undefined = rawStdsIn ? [] : undefined;
  const counts: number[] | undefined = rawCountsIn ? [] : undefined;

  let validCount = 0;
  let surfaceVal: number | null = null;
  let bottomVal: number | null = null;
  let hasPositiveStd = false;

  for (let k = 0; k < norm.depthsM.length; k++) {
    const origI = srcIndices[order[k]];
    depths.push(norm.depthsM[k]);

    const rawV = rawValuesIn[origI];
    const v =
      rawV !== null && rawV !== undefined && Number.isFinite(Number(rawV))
        ? Number(rawV) * scaleFactor
        : null;
    values.push(v);
    if (v !== null) {
      validCount++;
      if (surfaceVal === null) surfaceVal = v;
      bottomVal = v;
    }

    if (stds && rawStdsIn) {
      const rawSd = origI < rawStdsIn.length ? rawStdsIn[origI] : null;
      const sd =
        rawSd !== null && rawSd !== undefined && Number.isFinite(Number(rawSd))
          ? Math.abs(Number(rawSd) * scaleFactor)
          : null;
      stds.push(sd);
      if (sd !== null && sd > 1e-12) hasPositiveStd = true;
    }

    if (counts && rawCountsIn) {
      const rawC = origI < rawCountsIn.length ? rawCountsIn[origI] : 0;
      counts.push(rawC !== null && rawC !== undefined && Number.isFinite(Number(rawC)) ? Number(rawC) : 0);
    }
  }

  const keepStds = Boolean(stds && hasPositiveStd);

  return {
    depths,
    values,
    ...(keepStds && stds ? { stds } : {}),
    ...(counts ? { counts } : {}),
    depthUnit: "m",
    validCount,
    totalCount: depths.length,
    surfaceVal,
    bottomVal,
  };
}

/**
 * Evaluates a strictly ascending positive-downward meter profile at `targetDepth` (m)
 * using exact grid match within 1e-4 m or piecewise-linear interpolation between adjacent
 * finite levels (returns null outside the valid depth span or across missing gaps).
 */
export function interpolateProfileAtDepth(
  depths: number[],
  values: (number | null)[],
  targetDepth: number
): number | null {
  if (!Number.isFinite(targetDepth)) return null;
  const len = Math.min(depths.length, values.length);
  for (let i = 0; i < len; i++) {
    const d = depths[i];
    if (!Number.isFinite(d)) continue;
    if (Math.abs(d - targetDepth) <= 1e-4) {
      const v = values[i];
      return v !== null && Number.isFinite(v) ? v : null;
    }
    if (i > 0) {
      const dPrev = depths[i - 1];
      if (Number.isFinite(dPrev) && dPrev < targetDepth && targetDepth < d) {
        const vPrev = values[i - 1];
        const vCur = values[i];
        if (vPrev === null || vCur === null || !Number.isFinite(vPrev) || !Number.isFinite(vCur)) {
          return null;
        }
        const span = d - dPrev;
        if (span <= 1e-12) return vCur;
        return vPrev + ((targetDepth - dPrev) / span) * (vCur - vPrev);
      }
    }
  }
  return null;
}

function exportSvgAsPng(svgEl: SVGSVGElement | null, fileName: string) {
  if (!svgEl) return;
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  const vb = svgEl.viewBox.baseVal;
  const w = vb.width || 368;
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
    activePickTarget,
    showOceanPanel,
    boxDrawMode,
    customRegionBox,
    multiFileInfo,
    unitConversion,
    temporalMode,
    diffMeta,
    ySlice,
    xSlice,
    resetNonce,
    restoredWorkspaceUI,
    setSelectProfile,
    setActivePickTarget,
    setCustomRegionBox,
    setSurfaceMarkersByKind,
    clearSurfaceMarkers,
  } = usePlotStore(
    useShallow((s) => ({
      selectProfile: s.selectProfile,
      activePickTarget: s.activePickTarget,
      showOceanPanel: s.showOceanPanel,
      boxDrawMode: s.boxDrawMode,
      customRegionBox: s.customRegionBox,
      multiFileInfo: s.multiFileInfo,
      unitConversion: s.unitConversion,
      temporalMode: s.temporalMode,
      diffMeta: s.diffMeta,
      ySlice: s.ySlice,
      xSlice: s.xSlice,
      resetNonce: s.resetNonce,
      restoredWorkspaceUI: s.restoredWorkspaceUI,
      setSelectProfile: s.setSelectProfile,
      setActivePickTarget: s.setActivePickTarget,
      setCustomRegionBox: s.setCustomRegionBox,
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
  const { zIdx, yIdx, xIdx } = useAxisIndices();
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
    const tName = dimNames[cap.timeDimIdx];
    const cal =
      getTimeCalendarFromMeta(zMeta as Record<string, any> | undefined, tName) ??
      getTimeCalendarFromMeta(multiFileInfo as Record<string, any> | null, tName);
    const decoded = u.toLowerCase().includes("since") ? decodeCFTime(arr, u, cal) : null;
    const labels = Array.from({ length: cap.timeLen }, (_, k) =>
      decoded?.[k]?.label ?? (arr[k] !== undefined ? String(arr[k]) : `#${k + 1}`)
    );
    const years = decoded
      ? decoded.map((d) => d.year).filter((y) => Number.isFinite(y))
      : [];
    const sl = ndSlices?.[cap.timeDimIdx];
    const curIdx = Array.isArray(sl)
      ? Math.max(0, Math.min(cap.timeLen - 1, sl[0] ?? 0))
      : typeof sl === "number"
        ? Math.max(0, Math.min(cap.timeLen - 1, sl))
        : 0;
    return { tIdx: cap.timeDimIdx, len: cap.timeLen, labels, years, curIdx };
  }, [cap.timeDimIdx, cap.timeLen, dimArrays, dimUnits, dimNames, zMeta, multiFileInfo, ndSlices]);

  const yearBounds = useMemo<{ min: number; max: number } | null>(() => {
    if (
      multiFileInfo &&
      typeof multiFileInfo.yearMin === "number" &&
      typeof multiFileInfo.yearMax === "number" &&
      Number.isFinite(multiFileInfo.yearMin) &&
      Number.isFinite(multiFileInfo.yearMax)
    ) {
      return {
        min: Math.min(multiFileInfo.yearMin, multiFileInfo.yearMax),
        max: Math.max(multiFileInfo.yearMin, multiFileInfo.yearMax),
      };
    }
    if (timeDimInfo && timeDimInfo.years.length > 0) {
      let min = Infinity;
      let max = -Infinity;
      for (const y of timeDimInfo.years) {
        if (y < min) min = y;
        if (y > max) max = y;
      }
      if (Number.isFinite(min) && Number.isFinite(max)) return { min, max };
    }
    return null;
  }, [multiFileInfo, timeDimInfo]);

  const canUseEpoch = Boolean(!isActive3DDepthAnalysis && cap.hasTimeSeries && cap.timeLen >= 2);

  const [scope, setScope] = useState<DepthProfileScope>("point");
  const [timeMode, setTimeMode] = useState<DepthProfileTimeMode>("single");
  const [basinId, setBasinId] = useState<number>(2); // North Pacific default
  const [bboxLatMin, setBboxLatMin] = useState("-5");
  const [bboxLatMax, setBboxLatMax] = useState("5");
  const [bboxLonMin, setBboxLonMin] = useState("-170");
  const [bboxLonMax, setBboxLonMax] = useState("-120");
  const [epochStart, setEpochStart] = useState<number | "">("");
  const [epochEnd, setEpochEnd] = useState<number | "">("");
  const [epochStride, setEpochStride] = useState(1);

  const [stations, setStations] = useState<DepthProfileStation[]>([]);
  const [focusedStationId, setFocusedStationId] = useState<string | null>(null);
  const pickActive = activePickTarget === "profile";
  const [showEnvelope, setShowEnvelope] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [logDepth, setLogDepth] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [timeIdx, setTimeIdx] = useState(0);
  const [inputLat, setInputLat] = useState("");
  const [inputLon, setInputLon] = useState("");

  const [panelRect, setPanelRect] = useState<PanelRect | null>(null);
  const [chartSize, setChartSize] = useState<{ w: number; h: number }>({ w: 360, h: 310 });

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
  const awaitingBoxDrawRef = useRef(false);
  const lastLocalBoxSyncRef = useRef<CustomRegionBox | null>(null);

  // Release box-draw ownership if another full-screen panel becomes active
  useEffect(() => {
    if (showOceanPanel) {
      awaitingBoxDrawRef.current = false;
    }
  }, [showOceanPanel]);

  // Recover cleanly when boxDrawMode is cancelled (e.g. Escape key) without emitting region-box-drawn
  const prevBoxDrawModeRef = useRef(boxDrawMode);
  useEffect(() => {
    const wasDrawing = prevBoxDrawModeRef.current;
    prevBoxDrawModeRef.current = boxDrawMode;
    if (wasDrawing && !boxDrawMode && awaitingBoxDrawRef.current) {
      awaitingBoxDrawRef.current = false;
      const ps = usePlotStore.getState();
      if (!ps.selectProfile && !ps.selectTS && !ps.showOceanPanel && !ps.transectMode) {
        prepareCleanToolMode("profile");
        setSelectProfile(true);
      }
    }
  }, [boxDrawMode, setSelectProfile]);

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
        const maxW = Math.max(320, Math.floor(vw * 0.7));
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

  // Bidirectional sync from PlotStore.customRegionBox -> local bbox inputs (skipping self-emitted edits)
  useEffect(() => {
    if (!customRegionBox) return;
    if (customRegionBox === lastLocalBoxSyncRef.current) return;
    setBboxLatMin((cur) => (Number(cur) === customRegionBox.latMin ? cur : String(customRegionBox.latMin)));
    setBboxLatMax((cur) => (Number(cur) === customRegionBox.latMax ? cur : String(customRegionBox.latMax)));
    setBboxLonMin((cur) => (Number(cur) === customRegionBox.lonMin ? cur : String(customRegionBox.lonMin)));
    setBboxLonMax((cur) => (Number(cur) === customRegionBox.lonMax ? cur : String(customRegionBox.lonMax)));
  }, [customRegionBox]);

  // Initialize sensible default epoch range whenever dataset year span changes
  useEffect(() => {
    if (yearBounds) {
      const span = yearBounds.max - yearBounds.min;
      setEpochStart(yearBounds.min);
      setEpochEnd(span >= 15 ? Math.min(yearBounds.max, yearBounds.min + 9) : yearBounds.max);
      const defaultStride =
        multiFileInfo?.cadence === "annual"
          ? 1
          : multiFileInfo?.cadence === "daily"
            ? multiFileInfo.fileCount > 365
              ? 5
              : 1
            : multiFileInfo?.cadence === "irregular"
              ? multiFileInfo.fileCount > 180
                ? 2
                : 1
              : multiFileInfo && multiFileInfo.fileCount > 180
                ? 3
                : 1;
      setEpochStride(defaultStride);
    } else {
      setEpochStart("");
      setEpochEnd("");
      setEpochStride(1);
    }
  }, [yearBounds?.min, yearBounds?.max, multiFileInfo?.fileCount, multiFileInfo?.cadence, variable]);

  // Ensure map picking activates if opened without a competing open drawer or active pick target;
  // cancel in-flight requests cleanly when closed.
  useEffect(() => {
    if (selectProfile) {
      const st = usePlotStore.getState();
      if (!st.selectTS || st.activePickTarget === null) {
        st.setActivePickTarget("profile");
      }
    } else {
      reqIdRef.current++;
      setBusy(false);
      setHoverIdx(null);
    }
  }, [selectProfile]);

  // Expose live drawer state for `.bzproj` workspace save & hydrate instantaneously on restore
  const dpSnapRef = useRef<() => WorkspaceDepthProfileSnapshot>(() => ({
    scope: "point",
    timeMode: "single",
    basinId: 2,
    bboxLatMin: "-5",
    bboxLatMax: "5",
    bboxLonMin: "-170",
    bboxLonMax: "-120",
    timeIdx: 0,
    epochStart: "",
    epochEnd: "",
    epochStride: 1,
    logDepth: false,
    showEnvelope: true,
    inputLat: "",
    inputLon: "",
  }));
  dpSnapRef.current = () => ({
    scope,
    timeMode,
    basinId,
    bboxLatMin,
    bboxLatMax,
    bboxLonMin,
    bboxLonMax,
    timeIdx,
    epochStart,
    epochEnd,
    epochStride,
    logDepth,
    showEnvelope,
    inputLat,
    inputLon,
    panelRect: userMovedRef.current ? panelRect : null,
    userMoved: userMovedRef.current,
    focusedStationId,
    stations: stations.slice(0, 6),
  });
  useEffect(() => {
    workspaceSnapshotRegistry.captureDepthProfile = () => dpSnapRef.current();
    return () => {
      workspaceSnapshotRegistry.captureDepthProfile = null;
    };
  }, []);

  const lastRestoredOverlayNonceRef = useRef<number>(0);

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
      setTimeMode("single");
      colorCursorRef.current = 0;
      awaitingBoxDrawRef.current = false;
      clearSurfaceMarkers("profile");
      userMovedRef.current = false;
      if (typeof window !== "undefined") {
        setPanelRect(computeDefaultDepthProfileLayout(window.innerWidth, window.innerHeight));
      }
    }
  }, [resetNonce, clearSurfaceMarkers]);

  // Sync ONLY point profile stations to PlotStore surfaceMarkers (regional curves never drop fake (0, 0) pins)
  useEffect(() => {
    if (!selectProfile || !plotOn) {
      clearSurfaceMarkers("profile");
      return;
    }
    const markers = stations
      .filter((s) => (s.sourceKind ?? "point") === "point" && Number.isFinite(s.lat) && Number.isFinite(s.lon))
      .map((s) => ({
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

  // Clear old profile overlays if active 3D statistical field switches (compare against restoredWorkspaceUI?.nonce)
  useEffect(() => {
    const curRestored = usePlotStore.getState().restoredWorkspaceUI;
    if (
      curRestored &&
      curRestored.nonce !== lastRestoredOverlayNonceRef.current &&
      Array.isArray(curRestored.uiState?.depthProfile?.stations)
    ) {
      lastRestoredOverlayNonceRef.current = curRestored.nonce;
      return;
    }
    setStations([]);
    setFocusedStationId(null);
    setHoverIdx(null);
    colorCursorRef.current = 0;
  }, [isActive3DDepthAnalysis, temporalMode, analysisShape[0]]);

  // Hydrate `.bzproj` drawer state strictly AFTER all dataset/variable/overlay clear & seed effects
  const lastRestoredDpNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!restoredWorkspaceUI || restoredWorkspaceUI.nonce === lastRestoredDpNonceRef.current) return;
    lastRestoredDpNonceRef.current = restoredWorkspaceUI.nonce;
    lastRestoredOverlayNonceRef.current = restoredWorkspaceUI.nonce;
    const snap = restoredWorkspaceUI.uiState?.depthProfile;
    if (!snap) return;
    if (snap.scope === "point" || snap.scope === "global" || snap.scope === "basin" || snap.scope === "bbox") {
      setScope(snap.scope);
    }
    if (snap.timeMode === "single" || snap.timeMode === "epoch") setTimeMode(snap.timeMode);
    if (typeof snap.basinId === "number" && Number.isFinite(snap.basinId)) setBasinId(snap.basinId);
    if (typeof snap.bboxLatMin === "string") setBboxLatMin(snap.bboxLatMin);
    if (typeof snap.bboxLatMax === "string") setBboxLatMax(snap.bboxLatMax);
    if (typeof snap.bboxLonMin === "string") setBboxLonMin(snap.bboxLonMin);
    if (typeof snap.bboxLonMax === "string") setBboxLonMax(snap.bboxLonMax);
    if (typeof snap.timeIdx === "number" && Number.isFinite(snap.timeIdx)) setTimeIdx(Math.max(0, Math.trunc(snap.timeIdx)));
    if (snap.epochStart === "" || (typeof snap.epochStart === "number" && Number.isFinite(snap.epochStart))) setEpochStart(snap.epochStart);
    if (snap.epochEnd === "" || (typeof snap.epochEnd === "number" && Number.isFinite(snap.epochEnd))) setEpochEnd(snap.epochEnd);
    if (typeof snap.epochStride === "number" && Number.isFinite(snap.epochStride) && snap.epochStride >= 1) setEpochStride(Math.trunc(snap.epochStride));
    if (typeof snap.logDepth === "boolean") setLogDepth(snap.logDepth);
    if (typeof snap.showEnvelope === "boolean") setShowEnvelope(snap.showEnvelope);
    if (typeof snap.inputLat === "string") setInputLat(snap.inputLat);
    if (typeof snap.inputLon === "string") setInputLon(snap.inputLon);
    if (snap.panelRect && Number.isFinite(snap.panelRect.x) && Number.isFinite(snap.panelRect.y)) {
      userMovedRef.current = Boolean(snap.userMoved ?? true);
      setPanelRect({ ...snap.panelRect });
    }
    if (Array.isArray(snap.stations)) {
      const validStations = snap.stations.filter(
        (st: any) => st && typeof st.id === "string" && Array.isArray(st.depths) && Array.isArray(st.values)
      ) as DepthProfileStation[];
      setStations(validStations);
      colorCursorRef.current = validStations.length;
      setFocusedStationId(
        typeof snap.focusedStationId === "string"
          ? snap.focusedStationId
          : validStations[validStations.length - 1]?.id ?? null
      );
      setErr(null);
    }
  }, [restoredWorkspaceUI]);

  const activeAnalysisOp = analysisMode
    ? analysisInfo?.operation === "Convolution"
      ? analysisInfo?.kernelOp
      : analysisInfo?.operation
    : undefined;
  const unitOpts = useMemo(
    () =>
      isActive3DDepthAnalysis
        ? getDisplayUnitOpts(temporalMode, diffMeta?.op, activeAnalysisOp)
        : { isDelta: false, isPercent: false },
    [isActive3DDepthAnalysis, temporalMode, diffMeta?.op, activeAnalysisOp]
  );
  const conv = (v: number) => applyDisplayUnitConversion(v, unitConversion, unitOpts);
  const convDelta = (v: number) =>
    applyDisplayUnitConversion(v, unitConversion, { ...unitOpts, isDelta: true });
  const dispUnit = formatDisplayUnit(stations[0]?.unit || units[0], unitConversion, unitOpts);
  const dUnitRaw = cap.depthDimIdx >= 0 ? dimUnits[cap.depthDimIdx] || "m" : dimUnits[zIdx] || "m";
  const dUnitShort = shortDepthUnit(stations[0]?.depthUnit || "m");
  const dName = cap.depthDimIdx >= 0 ? dimNames[cap.depthDimIdx] || "depth" : dimNames[zIdx] || "depth";

  const hasAnyEnvelope = useMemo(
    () => stations.some((s) => s.stds?.some((sd) => sd !== null && Number.isFinite(sd) && sd > 1e-12)),
    [stations]
  );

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

  const syncBboxToStore = (la0s: string, la1s: string, lo0s: string, lo1s: string) => {
    const la0 = Number(la0s);
    const la1 = Number(la1s);
    const lo0 = Number(lo0s);
    const lo1 = Number(lo1s);
    if ([la0, la1, lo0, lo1].every(Number.isFinite)) {
      const nextBox: CustomRegionBox = {
        latMin: Math.min(la0, la1),
        latMax: Math.max(la0, la1),
        lonMin: lo0,
        lonMax: lo1,
      };
      lastLocalBoxSyncRef.current = nextBox;
      setCustomRegionBox(nextBox);
    }
  };

  const upsertStation = useCallback((nextItem: Omit<DepthProfileStation, "color">) => {
    setFocusedStationId(nextItem.id);
    setStations((prev) => {
      const existing = prev.find((s) => s.id === nextItem.id);
      const color = existing?.color ?? PROFILE_COLORS[colorCursorRef.current++ % PROFILE_COLORS.length];
      const rest = prev.filter((s) => s.id !== nextItem.id);
      return [...rest.slice(-5), { ...nextItem, color }];
    });
  }, []);

  const extractAt = useCallback(
    async (lat: number, lon: number, overrideTime?: number) => {
      if (!variable || !cap.hasDepthProfile) return;
      if (!rawYArray?.length || !xArray?.length) return;
      if (!usePlotStore.getState().selectProfile) {
        prepareCleanToolMode("profile");
        setSelectProfile(true);
      }
      const reqId = ++reqIdRef.current;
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
        const alignedY = alignCoordToLength(rawYArray, nySub);
        const alignedX = alignCoordToLength(xArray, nxSub, true);
        const alignedZ = alignCoordToLength(zArray, nzSub);
        const safeLi = Math.max(0, Math.min(nySub - 1, nearestIdx(alignedY, lat)));
        const safeLo = Math.max(0, Math.min(nxSub - 1, nearestIdx(alignedX, qLon)));
        const rawDepths: number[] = [];
        const rawValues: (number | null)[] = [];
        for (let k = 0; k < nzSub; k++) {
          rawDepths.push(k < alignedZ.length ? Number(alignedZ[k]) : k);
          const rv = Number(analysisArray[k * stride2d + safeLi * nxSub + safeLo]);
          rawValues.push(Number.isFinite(rv) ? rv : null);
        }
        const norm = normalizeStationDepthProfile({
          depths: rawDepths,
          values: rawValues,
          depthUnit: dUnitRaw,
          scaleFactor: sf,
        });
        if (norm.validCount < 2) {
          setErr(zh ? "该像元为陆地或有效深度层不足" : "Land / insufficient wet depth levels at this cell");
          return;
        }
        const latReal = Number(alignedY[safeLi] ?? lat);
        const lonReal = Number(alignedX[safeLo] ?? lon);
        const id = `${latReal.toFixed(2)}_${lonReal.toFixed(2)}_3d`;
        setInputLat(latReal.toFixed(2));
        setInputLon(lonReal.toFixed(2));
        upsertStation({
          id,
          lat: latReal,
          lon: lonReal,
          sourceKind: "point",
          label: fmtCoord(latReal, lonReal, borderCompatible),
          sourceLabel: analysisInfo?.operation || temporalMode.toUpperCase(),
          isActiveOverlay: true,
          depthUnit: norm.depthUnit,
          unit: units[0] || "",
          depths: norm.depths,
          values: norm.values,
          validCount: norm.validCount,
          totalCount: norm.totalCount,
          surfaceVal: norm.surfaceVal,
          bottomVal: norm.bottomVal,
        });
        return;
      }

      // Optional single-point Epoch Mean path when user explicitly selected Epoch mode
      const usePointEpoch = overrideTime === undefined && canUseEpoch && timeMode === "epoch";
      if (usePointEpoch) {
        const getRegionProfile = (ncModule as any)?.getRegionProfile as
          | ((p: RegionProfileParams) => Promise<RegionProfileResult>)
          | undefined;
        if (!ncModule || (ncModule as any).isNative === false || typeof getRegionProfile !== "function") {
          setErr(
            zh
              ? "单点年代均值需要本地 NetCDF 后端，请切换至单期或全球/海盆/区域模式"
              : "Point epoch mean requires native NetCDF backend; switch to Single Step or regional scope."
          );
          return;
        }
        const rawYS = typeof epochStart === "number" && Number.isFinite(epochStart) ? Math.round(epochStart) : null;
        const rawYE = typeof epochEnd === "number" && Number.isFinite(epochEnd) ? Math.round(epochEnd) : null;
        const yS = rawYS !== null && rawYE !== null ? Math.min(rawYS, rawYE) : rawYS;
        const yE = rawYS !== null && rawYE !== null ? Math.max(rawYS, rawYE) : rawYE;
        const isFullPeriod = yS === null && yE === null;
        const effYS = yS ?? (yearBounds ? yearBounds.min : null);
        const effYE = yE ?? (yearBounds ? yearBounds.max : null);
        const latReal = Number(rawYArray[li] ?? lat);
        const lonReal = Number(xArray[lo] ?? lon);
        const epLbl = yS !== null && yE !== null ? `${yS}–${yE}` : yS !== null ? `${yS}+` : yE !== null ? `≤${yE}` : zh ? "全时段" : "Full";
        setBusy(true);
        try {
          const res = await getRegionProfile.call(ncModule, {
            variable,
            mode: "bbox",
            singlePoint: true,
            pointLat: latReal,
            pointLon: lonReal,
            timeIdx: null,
            yearStart: effYS,
            yearEnd: effYE,
            epochMean: true,
            fullPeriod: isFullPeriod,
            stride: epochStride,
          } as RegionProfileParams & { epochMean?: boolean; fullPeriod?: boolean });
          if (reqId !== reqIdRef.current) return;
          const resDepthUnit = res.depthUnit || (res as any).depth_unit || dUnitRaw;
          const norm = normalizeStationDepthProfile({
            depths: res.depths,
            values: res.values,
            stds: res.stds,
            counts: res.validCounts,
            depthUnit: resDepthUnit,
            suppressZeroStds: true,
          });
          if (norm.validCount < 2) {
            setErr(zh ? "该像元为陆地或有效深度层不足" : "Land / insufficient wet depth levels at this cell");
            return;
          }
          setInputLat(latReal.toFixed(2));
          setInputLon(lonReal.toFixed(2));
          upsertStation({
            id: `${latReal.toFixed(2)}_${lonReal.toFixed(2)}_ep_${yS ?? "all"}_${yE ?? "all"}_s${epochStride}`,
            lat: latReal,
            lon: lonReal,
            sourceKind: "point",
            label: fmtCoord(latReal, lonReal, borderCompatible),
            sourceLabel: epLbl,
            epochLabel: epLbl,
            stepCount: res.stepCount,
            isActiveOverlay: false,
            depthUnit: norm.depthUnit,
            unit: res.unit || units[0] || "",
            depths: norm.depths,
            values: norm.values,
            ...(norm.stds ? { stds: norm.stds } : {}),
            ...(norm.counts ? { counts: norm.counts } : {}),
            validCount: norm.validCount,
            totalCount: norm.totalCount,
            surfaceVal: norm.surfaceVal,
            bottomVal: norm.bottomVal,
          });
        } catch (e: any) {
          if (reqId !== reqIdRef.current) return;
          setErr(e?.message ?? String(e));
        } finally {
          if (reqId === reqIdRef.current) setBusy(false);
        }
        return;
      }

      // Path 2: In-memory raw 3D depth volume at current timestep (requires fresh CacheStore;
      // allow extraction even when a 2D analysis overlay is active, only blocking if a 3D depth overlay replaces depth)
      const useTime = overrideTime ?? timeIdx;
      const isActiveStepMatch = !timeDimInfo || useTime === timeDimInfo.curIdx;
      const gsSnap = useGlobalStore.getState();
      const zsSnap = useZarrStore.getState();
      const isStaticMemoryCache =
        !gsSnap.volumeFastFrameActive &&
        !gsSnap.gear1ActivePlane &&
        !zsSnap.cachedSliceSignature &&
        !zsSnap.ncModule &&
        !zsSnap.useNC &&
        Boolean(GetCurrentArray()?.length);
      const memFresh = isCurrentArrayFresh() || isStaticMemoryCache;
      const isCurrentInMemoryStep = isActiveStepMatch && memFresh;
      const hasNativePointProfile = Boolean(ncModule?.getPointProfile);
      if (cap.isDepthActiveZ && !isActive3DDepthAnalysis && (isCurrentInMemoryStep || (isActiveStepMatch && !hasNativePointProfile))) {
        try {
          let rawArr: ArrayLike<number> | null = memFresh ? GetCurrentArray() : null;
          if (!memFresh) {
            const hydrated = (await ensureFreshCurrentArray()) as unknown;
            if (reqId !== reqIdRef.current) return;
            rawArr =
              hydrated &&
              typeof (hydrated as ArrayLike<number>).length === "number" &&
              (hydrated as ArrayLike<number>).length > 0
                ? (hydrated as ArrayLike<number>)
                : isCurrentArrayFresh()
                  ? GetCurrentArray()
                  : null;
          }
          const nz = dataShape[0] ?? 0;
          const ny = dataShape[1] ?? rawYArray.length;
          const nx = dataShape[2] ?? xArray.length;
          if (rawArr && rawArr.length >= nz * ny * nx && nz >= 2 && zArray?.length) {
            const psNow = usePlotStore.getState();
            const rawScaling =
              psNow.origFieldMeta?.scaling ??
              psNow.diffMeta?.origScaling ??
              useAnalysisStore.getState().originalScalingFactor ??
              (scalingFactors[0] ?? 0);
            const rawSf = Math.pow(10, rawScaling);
            const stride2d = ny * nx;
            const alignedY = alignCoordToLength(rawYArray, ny);
            const alignedX = alignCoordToLength(xArray, nx, true);
            const alignedZ = alignCoordToLength(zArray, nz);
            const safeLi = Math.max(0, Math.min(ny - 1, nearestIdx(alignedY, lat)));
            const safeLo = Math.max(0, Math.min(nx - 1, nearestIdx(alignedX, qLon)));
            const rawDepths: number[] = [];
            const rawValues: (number | null)[] = [];
            for (let k = 0; k < nz; k++) {
              rawDepths.push(k < alignedZ.length ? Number(alignedZ[k]) : k);
              const rv = Number(rawArr[k * stride2d + safeLi * nx + safeLo]);
              rawValues.push(Number.isFinite(rv) ? rv : null);
            }
            const norm = normalizeStationDepthProfile({
              depths: rawDepths,
              values: rawValues,
              depthUnit: dUnitRaw,
              scaleFactor: rawSf,
            });
            if (norm.validCount < 2) {
              setErr(zh ? "该像元为陆地或有效深度层不足" : "Land / insufficient wet depth levels at this cell");
              return;
            }
            const latReal = Number(alignedY[safeLi] ?? lat);
            const lonReal = Number(alignedX[safeLo] ?? lon);
            const tLbl = timeDimInfo?.labels[useTime] ?? (zh ? "当前场" : "Current");
            setInputLat(latReal.toFixed(2));
            setInputLon(lonReal.toFixed(2));
            upsertStation({
              id: `${latReal.toFixed(2)}_${lonReal.toFixed(2)}_t${useTime}`,
              lat: latReal,
              lon: lonReal,
              sourceKind: "point",
              label: fmtCoord(latReal, lonReal, borderCompatible),
              sourceLabel: tLbl,
              isActiveOverlay: false,
              depthUnit: norm.depthUnit,
              unit: units[0] || "",
              depths: norm.depths,
              values: norm.values,
              validCount: norm.validCount,
              totalCount: norm.totalCount,
              surfaceVal: norm.surfaceVal,
              bottomVal: norm.bottomVal,
            });
            return;
          }
        } catch {
          // Fall through to native backend
        }
      }

      // Path 3: Native NetCDF backend point_profile
      if (!ncModule?.getPointProfile) {
        setErr(zh ? "当前数据源不支持该时间步深度廓线提取" : "Backend depth profile unavailable for this source.");
        return;
      }
      setBusy(true);
      try {
        const yOffset = Math.max(0, Math.floor(ySlice?.[0] ?? 0));
        const xOffset = Math.max(0, Math.floor(xSlice?.[0] ?? 0));
        const fullNy = dimArrays[yIdx]?.length ?? 0;
        const fullNx = dimArrays[xIdx]?.length ?? 0;
        const nativeLatIdx = fullNy > 0 ? Math.min(fullNy - 1, yOffset + li) : yOffset + li;
        const nativeLonIdx = fullNx > 0 ? Math.min(fullNx - 1, xOffset + lo) : xOffset + lo;
        const res = await ncModule.getPointProfile({
          variable,
          latIdx: nativeLatIdx,
          lonIdx: nativeLonIdx,
          timeIdx: useTime,
        });
        if (reqId !== reqIdRef.current) return;
        const resDepthUnit = res.depthUnit || (res as any).depth_unit || dUnitRaw;
        const norm = normalizeStationDepthProfile({
          depths: res.depths,
          values: res.values,
          depthUnit: resDepthUnit,
        });
        if (norm.validCount < 2) {
          setErr(zh ? "该像元为陆地或有效深度层不足" : "Land / insufficient wet depth levels at this cell");
          return;
        }
        setInputLat(res.lat.toFixed(2));
        setInputLon(res.lon.toFixed(2));
        upsertStation({
          id: `${res.lat.toFixed(2)}_${res.lon.toFixed(2)}_t${useTime}`,
          lat: res.lat,
          lon: res.lon,
          sourceKind: "point",
          label: fmtCoord(res.lat, res.lon, borderCompatible),
          sourceLabel: res.timeLabel || timeDimInfo?.labels[useTime] || "",
          isActiveOverlay: false,
          depthUnit: norm.depthUnit,
          unit: res.unit || units[0] || "",
          depths: norm.depths,
          values: norm.values,
          validCount: norm.validCount,
          totalCount: norm.totalCount,
          surfaceVal: norm.surfaceVal,
          bottomVal: norm.bottomVal,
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
      dimArrays,
      yIdx,
      xIdx,
      ySlice,
      xSlice,
      ncModule,
      borderCompatible,
      canUseEpoch,
      timeMode,
      epochStart,
      epochEnd,
      epochStride,
      setSelectProfile,
      upsertStation,
      zh,
    ]
  );

  const extractRegionProfile = useCallback(
    async (
      targetScope: "global" | "basin" | "bbox",
      opts?: {
        basinId?: number;
        bbox?: [number, number, number, number];
        timeIdx?: number;
        yearStart?: number | null;
        yearEnd?: number | null;
        stride?: number;
        forceSingleStep?: boolean;
        forceEpoch?: boolean;
      }
    ) => {
      if (!variable || !cap.hasDepthProfile) return;
      if (!rawYArray?.length || !xArray?.length) return;

      const useBasin = opts?.basinId ?? basinId;
      let useBbox: [number, number, number, number] | undefined = opts?.bbox;
      if (targetScope === "bbox" && !useBbox) {
        const la0 = Number(bboxLatMin);
        const la1 = Number(bboxLatMax);
        const lo0 = Number(bboxLonMin);
        const lo1 = Number(bboxLonMax);
        if (![la0, la1, lo0, lo1].every(Number.isFinite)) {
          setErr(zh ? "请输入有效的经纬度边界" : "Enter valid numeric lat/lon bounds");
          return;
        }
        if (la0 === la1 || lo0 === lo1) {
          setErr(zh ? "区域经纬度上下界不能相同" : "Region min and max bounds must differ");
          return;
        }
        const nLa0 = Math.min(la0, la1);
        const nLa1 = Math.max(la0, la1);
        useBbox = [nLa0, nLa1, lo0, lo1];
        setCustomRegionBox({ latMin: nLa0, latMax: nLa1, lonMin: lo0, lonMax: lo1 });
      }
      if (targetScope === "bbox" && useBbox) {
        const nLa0 = Math.min(useBbox[0], useBbox[1]);
        const nLa1 = Math.max(useBbox[0], useBbox[1]);
        useBbox = [nLa0, nLa1, useBbox[2], useBbox[3]];
      }

      if (!usePlotStore.getState().selectProfile) {
        prepareCleanToolMode("profile");
        setSelectProfile(true);
      }
      const reqId = ++reqIdRef.current;
      setErr(null);

      const useEpoch = opts?.forceSingleStep
        ? false
        : Boolean(
            opts?.forceEpoch ||
              opts?.yearStart != null ||
              opts?.yearEnd != null ||
              (canUseEpoch && timeMode === "epoch")
          );
      const useTime = opts?.timeIdx ?? timeIdx;
      const rawYS =
        opts?.yearStart !== undefined
          ? opts.yearStart
          : typeof epochStart === "number" && Number.isFinite(epochStart)
            ? Math.round(epochStart)
            : null;
      const rawYE =
        opts?.yearEnd !== undefined
          ? opts.yearEnd
          : typeof epochEnd === "number" && Number.isFinite(epochEnd)
            ? Math.round(epochEnd)
            : null;
      const yS = rawYS !== null && rawYE !== null ? Math.min(rawYS, rawYE) : rawYS;
      const yE = rawYS !== null && rawYE !== null ? Math.max(rawYS, rawYE) : rawYE;
      const useStride = Math.max(1, Math.round(opts?.stride ?? epochStride ?? 1));

      const makeLabel = (fallback?: string) => {
        if (targetScope === "global") return zh ? "全球均值" : "Global Mean";
        if (targetScope === "basin") {
          const b = BASIN_BY_ID[useBasin];
          return b ? (zh ? b.shortZh : b.nameEn) : fallback || `Basin ${useBasin}`;
        }
        if (useBbox) return formatBboxShortLabel(useBbox, zh);
        return fallback || (zh ? "自定义区域" : "Region Box");
      };

      const epochLabel = useEpoch
        ? yS !== null && yE !== null
          ? `${yS}–${yE}`
          : yS !== null
            ? `${yS}+`
            : yE !== null
              ? `≤${yE}`
              : zh
                ? "全时段"
                : "Full"
        : undefined;

      const timeSuffix = isActive3DDepthAnalysis
        ? "3d"
        : useEpoch
          ? `ep_${yS ?? "all"}_${yE ?? "all"}_s${useStride}`
          : `t${useTime}`;

      const makeId = () => {
        if (targetScope === "global") return `global_${timeSuffix}`;
        if (targetScope === "basin") return `basin_${useBasin}_${timeSuffix}`;
        const bb = useBbox ?? [0, 0, 0, 0];
        return `bbox_${bb.map((n) => n.toFixed(1)).join("_")}_${timeSuffix}`;
      };

      const bboxFilterObj = useBbox
        ? { latMin: useBbox[0], latMax: useBbox[1], lonMin: useBbox[2], lonMax: useBbox[3] }
        : null;
      const sf = Math.pow(10, scalingFactors[0] ?? 0);

      const commitLocalResult = (
        localRes: ReturnType<typeof computeLocalRegionDepthProfile>,
        sourceLbl: string,
        isOverlay: boolean,
        scaleOverride?: number
      ): boolean => {
        if (!localRes) return false;
        const norm = normalizeStationDepthProfile({
          depths: localRes.depths,
          values: localRes.values,
          stds: localRes.stds,
          counts: localRes.validCounts,
          depthUnit: "m",
          scaleFactor: scaleOverride ?? sf,
        });
        if (norm.validCount < 2) {
          setErr(
            zh
              ? "所选区域无足够有效海洋格点或深度层"
              : "Insufficient valid ocean cells or depth levels in region"
          );
          return true;
        }
        upsertStation({
          id: makeId(),
          lat: 0,
          lon: 0,
          sourceKind: targetScope,
          label: makeLabel(),
          sourceLabel: sourceLbl,
          basinId: targetScope === "basin" ? useBasin : undefined,
          bbox: useBbox,
          cellCount: localRes.totalCells,
          stepCount: 1,
          isActiveOverlay: isOverlay,
          depthUnit: norm.depthUnit,
          unit: units[0] || "",
          depths: norm.depths,
          values: norm.values,
          ...(norm.stds ? { stds: norm.stds } : {}),
          ...(norm.counts ? { counts: norm.counts } : {}),
          validCount: norm.validCount,
          totalCount: norm.totalCount,
          surfaceVal: norm.surfaceVal,
          bottomVal: norm.bottomVal,
        });
        return true;
      };

      // Path 1: Active 3D multi-depth statistical analysis volume (always local CPU)
      if (isActive3DDepthAnalysis && zArray?.length) {
        const localRes = computeLocalRegionDepthProfile({
          data: analysisArray,
          shape: analysisShape,
          zArray,
          yArray: rawYArray,
          xArray,
          zUnit: dUnitRaw,
          regionType: targetScope,
          basinId: targetScope === "basin" ? useBasin : undefined,
          bbox: targetScope === "bbox" ? bboxFilterObj : null,
        });
        if (commitLocalResult(localRes, analysisInfo?.operation || temporalMode.toUpperCase(), true)) {
          return;
        }
      }

      const getRegionProfile = (ncModule as any)?.getRegionProfile as
        | ((p: RegionProfileParams) => Promise<RegionProfileResult>)
        | undefined;
      const hasNativeRegionProfile = Boolean(
        ncModule && (ncModule as any).isNative !== false && typeof getRegionProfile === "function"
      );
      const hasMultiFile = Boolean(multiFileInfo && multiFileInfo.fileCount > 1);
      const isActiveStepMatch = !timeDimInfo || useTime === timeDimInfo.curIdx;
      const gsSnap = useGlobalStore.getState();
      const zsSnap = useZarrStore.getState();
      const isStaticMemoryCache =
        !gsSnap.volumeFastFrameActive &&
        !gsSnap.gear1ActivePlane &&
        !zsSnap.cachedSliceSignature &&
        !zsSnap.ncModule &&
        !zsSnap.useNC &&
        Boolean(GetCurrentArray()?.length);
      const memFresh = isCurrentArrayFresh() || isStaticMemoryCache;
      const isCurrentInMemoryStep = isActiveStepMatch && memFresh;
      const preferNative =
        hasNativeRegionProfile && (useEpoch || hasMultiFile || !isCurrentInMemoryStep || !cap.isDepthActiveZ);

      // Path 2: Single-file in-memory 3D depth volume (Zarr / single NetCDF / current timestep)
      // Requires fresh CacheStore (or hydrates when no native backend exists); does not block on 2D overlays.
      if (
        !preferNative &&
        !useEpoch &&
        cap.isDepthActiveZ &&
        !isActive3DDepthAnalysis &&
        (isCurrentInMemoryStep || (isActiveStepMatch && !hasNativeRegionProfile))
      ) {
        try {
          let rawArr: ArrayLike<number> | null = memFresh ? GetCurrentArray() : null;
          if (!memFresh) {
            const hydrated = (await ensureFreshCurrentArray()) as unknown;
            if (reqId !== reqIdRef.current) return;
            rawArr =
              hydrated &&
              typeof (hydrated as ArrayLike<number>).length === "number" &&
              (hydrated as ArrayLike<number>).length > 0
                ? (hydrated as ArrayLike<number>)
                : isCurrentArrayFresh()
                  ? GetCurrentArray()
                  : null;
          }
          const nz = dataShape[0] ?? 0;
          const ny = dataShape[1] ?? rawYArray.length;
          const nx = dataShape[2] ?? xArray.length;
          if (rawArr && rawArr.length >= nz * ny * nx && nz >= 2 && zArray?.length) {
            const psNow = usePlotStore.getState();
            const rawScaling =
              psNow.origFieldMeta?.scaling ??
              psNow.diffMeta?.origScaling ??
              useAnalysisStore.getState().originalScalingFactor ??
              (scalingFactors[0] ?? 0);
            const rawSf = Math.pow(10, rawScaling);
            const localRes = computeLocalRegionDepthProfile({
              data: rawArr,
              shape: [nz, ny, nx],
              zArray,
              yArray: rawYArray,
              xArray,
              zUnit: dUnitRaw,
              regionType: targetScope,
              basinId: targetScope === "basin" ? useBasin : undefined,
              bbox: targetScope === "bbox" ? bboxFilterObj : null,
            });
            const tLbl = timeDimInfo?.labels[useTime] ?? (zh ? "当前场" : "Current");
            if (commitLocalResult(localRes, tLbl, false, rawSf)) {
              return;
            }
          }
        } catch {
          // Fall through to native backend if available
        }
      }

      // Path 3: Native NetCDF backend getRegionProfile (supports single-step & multi-epoch streaming!)
      if (!hasNativeRegionProfile || !getRegionProfile) {
        setErr(
          useEpoch
            ? zh
              ? "当前数据源不支持年代均值深度廓线提取"
              : "Epoch depth profile extraction requires native NetCDF backend."
            : zh
              ? "当前数据源不支持区域深度廓线提取"
              : "Backend region depth profile unavailable for this source."
        );
        return;
      }

      setBusy(true);
      try {
        const isFullEpoch = useEpoch && yS === null && yE === null;
        const effYS = useEpoch ? (yS ?? (yearBounds ? yearBounds.min : null)) : null;
        const effYE = useEpoch ? (yE ?? (yearBounds ? yearBounds.max : null)) : null;
        const res = await getRegionProfile.call(ncModule, {
          variable,
          mode: targetScope,
          basinId: targetScope === "basin" ? useBasin : undefined,
          bbox: targetScope === "bbox" ? useBbox : undefined,
          timeIdx: useEpoch ? null : useTime,
          yearStart: effYS,
          yearEnd: effYE,
          ...(useEpoch ? { epochMean: true, fullPeriod: isFullEpoch } : {}),
          stride: useEpoch ? useStride : 1,
        } as RegionProfileParams & { epochMean?: boolean; fullPeriod?: boolean });
        if (reqId !== reqIdRef.current) return;

        const resDepthUnit = res.depthUnit || (res as any).depth_unit || dUnitRaw;
        const norm = normalizeStationDepthProfile({
          depths: res.depths,
          values: res.values,
          stds: res.stds,
          counts: res.validCounts,
          depthUnit: resDepthUnit,
        });
        if (norm.validCount < 2) {
          setErr(
            zh
              ? "所选区域无足够有效海洋格点或深度层"
              : "Insufficient valid ocean cells or depth levels in region"
          );
          return;
        }
        const tLbl = epochLabel ?? (timeDimInfo?.labels[useTime] || (zh ? "当前场" : "Current"));
        upsertStation({
          id: makeId(),
          lat: 0,
          lon: 0,
          sourceKind: targetScope,
          label: makeLabel(res.label),
          sourceLabel: tLbl,
          epochLabel,
          basinId: targetScope === "basin" ? useBasin : undefined,
          bbox: useBbox,
          cellCount: res.totalCells,
          stepCount: res.stepCount,
          isActiveOverlay: false,
          depthUnit: norm.depthUnit,
          unit: res.unit || units[0] || "",
          depths: norm.depths,
          values: norm.values,
          ...(norm.stds ? { stds: norm.stds } : {}),
          ...(norm.counts ? { counts: norm.counts } : {}),
          validCount: norm.validCount,
          totalCount: norm.totalCount,
          surfaceVal: norm.surfaceVal,
          bottomVal: norm.bottomVal,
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
      basinId,
      bboxLatMin,
      bboxLatMax,
      bboxLonMin,
      bboxLonMax,
      canUseEpoch,
      timeMode,
      timeIdx,
      epochStart,
      epochEnd,
      epochStride,
      isActive3DDepthAnalysis,
      zArray,
      analysisArray,
      analysisShape,
      analysisInfo,
      temporalMode,
      dUnitRaw,
      scalingFactors,
      units,
      ncModule,
      multiFileInfo,
      timeDimInfo,
      analysisMode,
      dataShape,
      setCustomRegionBox,
      setSelectProfile,
      upsertStation,
      zh,
    ]
  );

  const extractRef = useRef(extractAt);
  extractRef.current = extractAt;
  const extractRegionRef = useRef(extractRegionProfile);
  extractRegionRef.current = extractRegionProfile;

  useEffect(() => {
    const onPick = (ev: Event) => {
      const detail = (ev as CustomEvent<{ lat: number; lon: number; timeIdx?: number; force?: boolean }>).detail;
      if (!detail || !Number.isFinite(detail.lat) || !Number.isFinite(detail.lon)) return;
      if (selectProfileRef.current && !pickActiveRef.current && !detail.force) return;
      setScope("point");
      setInputLat(detail.lat.toFixed(2));
      setInputLon(detail.lon.toFixed(2));
      void extractRef.current(detail.lat, detail.lon, detail.timeIdx);
    };

    const onBoxDrawn = (ev: Event) => {
      const box = parseRegionBoxDetail((ev as CustomEvent<any>).detail);
      if (!box) return;
      setBboxLatMin(String(box.latMin));
      setBboxLatMax(String(box.latMax));
      setBboxLonMin(String(box.lonMin));
      setBboxLonMax(String(box.lonMax));
      setCustomRegionBox(box);
      setErr(null);
      if (awaitingBoxDrawRef.current) {
        awaitingBoxDrawRef.current = false;
        setScope("bbox");
        if (!usePlotStore.getState().selectProfile) {
          prepareCleanToolMode("profile");
          setSelectProfile(true);
        }
      }
    };

    const onOpenProfile = (ev: Event) => {
      const detail = (ev as CustomEvent<OpenDepthProfileDetail>).detail ?? {};
      awaitingBoxDrawRef.current = false;
      if (!usePlotStore.getState().selectProfile) {
        prepareCleanToolMode("profile");
        setSelectProfile(true);
      }
      setErr(null);

      let targetScope: DepthProfileScope | null = null;
      if (detail.mode === "basin" && detail.basinId === 0) {
        targetScope = "global";
      } else if (
        detail.mode === "point" ||
        detail.mode === "global" ||
        detail.mode === "basin" ||
        detail.mode === "bbox"
      ) {
        targetScope = detail.mode;
      } else if (detail.bbox) {
        targetScope = "bbox";
      } else if (typeof detail.basinId === "number") {
        targetScope = detail.basinId === 0 ? "global" : "basin";
      } else if (Number.isFinite(detail.lat) && Number.isFinite(detail.lon)) {
        targetScope = "point";
      }

      const parsedBox = detail.bbox ? parseRegionBoxDetail(detail.bbox) : null;
      if (parsedBox) {
        setBboxLatMin(String(parsedBox.latMin));
        setBboxLatMax(String(parsedBox.latMax));
        setBboxLonMin(String(parsedBox.lonMin));
        setBboxLonMax(String(parsedBox.lonMax));
        setCustomRegionBox(parsedBox);
      }

      if (typeof detail.basinId === "number" && detail.basinId > 0) {
        setBasinId(detail.basinId);
      }

      const hasExplicitYears =
        typeof detail.yearStart === "number" &&
        Number.isFinite(detail.yearStart) &&
        typeof detail.yearEnd === "number" &&
        Number.isFinite(detail.yearEnd);
      if (hasExplicitYears) {
        setTimeMode("epoch");
        setEpochStart(detail.yearStart!);
        setEpochEnd(detail.yearEnd!);
      }

      if (targetScope) {
        setScope(targetScope);
      }

      if (targetScope === "point" && Number.isFinite(detail.lat) && Number.isFinite(detail.lon)) {
        setInputLat(Number(detail.lat).toFixed(2));
        setInputLon(Number(detail.lon).toFixed(2));
        if (detail.autoExtract) {
          void extractRef.current(Number(detail.lat), Number(detail.lon));
        }
        return;
      }

      const shouldAutoExtract =
        detail.autoExtract === true ||
        (detail.autoExtract !== false &&
          (targetScope === "global" || targetScope === "basin" || targetScope === "bbox"));

      if (shouldAutoExtract && (targetScope === "global" || targetScope === "basin" || targetScope === "bbox")) {
        void extractRegionRef.current(targetScope, {
          basinId: targetScope === "basin" ? detail.basinId : undefined,
          bbox:
            targetScope === "bbox" && parsedBox
              ? [parsedBox.latMin, parsedBox.latMax, parsedBox.lonMin, parsedBox.lonMax]
              : undefined,
          yearStart: hasExplicitYears ? detail.yearStart : undefined,
          yearEnd: hasExplicitYears ? detail.yearEnd : undefined,
          forceEpoch: hasExplicitYears ? true : undefined,
        });
      }
    };

    window.addEventListener("pelagic:pick-depth-profile", onPick);
    window.addEventListener("pelagic:region-box-drawn", onBoxDrawn);
    window.addEventListener("pelagic:open-depth-profile", onOpenProfile);
    return () => {
      window.removeEventListener("pelagic:pick-depth-profile", onPick);
      window.removeEventListener("pelagic:region-box-drawn", onBoxDrawn);
      window.removeEventListener("pelagic:open-depth-profile", onOpenProfile);
    };
  }, [setCustomRegionBox, setSelectProfile]);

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
    const minH = 360;
    const maxW = Math.max(minW, Math.floor(vw * 0.7));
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

  const handleTriggerExtract = () => {
    if (scope === "point") {
      const la = Number(inputLat);
      const lo = Number(inputLon);
      if (!Number.isFinite(la) || !Number.isFinite(lo)) {
        setErr(zh ? "请输入有效的经纬度数值" : "Enter valid lat/lon numbers");
        return;
      }
      void extractAt(la, lo);
    } else {
      void extractRegionProfile(scope);
    }
  };

  const handleStepTime = (nextIdx: number) => {
    setTimeIdx(nextIdx);
    if (stations.length > 0) {
      const last = stations[stations.length - 1];
      const kind = last.sourceKind ?? "point";
      if (kind === "point") {
        void extractAt(last.lat, last.lon, nextIdx);
      } else {
        void extractRegionProfile(kind, {
          basinId: last.basinId,
          bbox: last.bbox,
          timeIdx: nextIdx,
          forceSingleStep: true,
        });
      }
    }
  };

  const handleClose = () => {
    awaitingBoxDrawRef.current = false;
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
        const sdRaw = showEnvelope ? st.stds?.[i] : null;
        const sdDisp = sdRaw !== null && sdRaw !== undefined && Number.isFinite(sdRaw) ? Math.abs(convDelta(sdRaw)) : 0;
        if (cv - sdDisp < vMin0) vMin0 = cv - sdDisp;
        if (cv + sdDisp > vMax0) vMax0 = cv + sdDisp;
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
    const cMin = conv(rawStats.minVal);
    const cMax = conv(rawStats.maxVal);
    const swapped = Number.isFinite(cMin) && Number.isFinite(cMax) && cMin > cMax;
    return {
      ...rawStats,
      surfaceVal: conv(rawStats.surfaceVal),
      bottomVal: conv(rawStats.bottomVal),
      minVal: swapped ? cMax : cMin,
      minDepth: swapped ? rawStats.maxDepth : rawStats.minDepth,
      maxVal: swapped ? cMin : cMax,
      maxDepth: swapped ? rawStats.minDepth : rawStats.maxDepth,
      mean: conv(rawStats.mean),
      std: Math.abs(convDelta(rawStats.std)),
    };
  })();

  // Clamped hover tooltip coordinates (flips above/below hover line and stays inside SVG bounds)
  const hoverDepthVal = hoverIdx !== null && refSt ? refSt.depths[hoverIdx] : undefined;
  const hoverPixelY = hoverDepthVal !== undefined && Number.isFinite(hoverDepthVal) ? toY(hoverDepthVal) : 0;
  const estTipH = 26 + stations.length * 16 + (stations.length === 2 ? 18 : 0);
  const tipTop =
    hoverPixelY + 10 + estTipH <= H - 6
      ? Math.max(6, hoverPixelY + 10)
      : Math.max(6, Math.min(H - estTipH - 6, hoverPixelY - estTipH - 10));

  const twoCurveHoverDelta = (() => {
    if (hoverIdx === null || stations.length !== 2 || hoverDepthVal === undefined || !Number.isFinite(hoverDepthVal)) {
      return null;
    }
    const v0 =
      stations[0] === refSt
        ? stations[0].values[hoverIdx]
        : interpolateProfileAtDepth(stations[0].depths, stations[0].values, hoverDepthVal);
    const v1 =
      stations[1] === refSt
        ? stations[1].values[hoverIdx]
        : interpolateProfileAtDepth(stations[1].depths, stations[1].values, hoverDepthVal);
    if (v0 === null || v1 === null || !Number.isFinite(v0) || !Number.isFinite(v1)) return null;
    return conv(v1) - conv(v0);
  })();

  const handleExportCsv = () => {
    if (!stations.length) return;
    const base = stations[0];
    const hasStds = (s: DepthProfileStation) =>
      Boolean(s.stds?.some((sd) => sd !== null && Number.isFinite(sd) && sd > 1e-12));
    const sanitizeCol = (s: DepthProfileStation) =>
      stationTooltipLabel(s, borderCompatible).replace(/[,\s/°]+/g, "_");

    if (stations.length === 1 && !hasStds(base)) {
      const tag =
        (base.sourceKind ?? "point") === "point"
          ? `${base.lat.toFixed(1)}_${base.lon.toFixed(1)}`
          : sanitizeCol(base);
      exportSeriesToCsv(
        `${variable ?? "var"}_profile_${tag}.csv`,
        `${dName}_${dUnitShort}`,
        `${variable ?? "value"}${dispUnit ? `_${dispUnit}` : ""}`,
        base.depths.map((d) => String(d)),
        base.values.map((v) => (v === null ? NaN : conv(v)))
      );
    } else {
      const unitTag = dispUnit ? `_${dispUnit.replace(/[,\s]+/g, "_")}` : "";
      const headerCols = [csvSafeCell(`${dName}_${dUnitShort}`)];
      for (const s of stations) {
        const colBase = `${variable ?? "value"}_${sanitizeCol(s)}${unitTag}`;
        if (hasStds(s)) {
          headerCols.push(csvSafeCell(`${colBase}_mean`), csvSafeCell(`${colBase}_std`));
        } else {
          headerCols.push(csvSafeCell(colBase));
        }
      }
      // Build unified strictly ascending meter depth grid across all overlaid stations
      const allDepths: number[] = [];
      for (const s of stations) {
        for (const d of s.depths) {
          if (Number.isFinite(d)) allDepths.push(d);
        }
      }
      allDepths.sort((a, b) => a - b);
      const mergedDepths: number[] = [];
      for (const d of allDepths) {
        if (mergedDepths.length === 0 || Math.abs(d - mergedDepths[mergedDepths.length - 1]) > 1e-4) {
          mergedDepths.push(d);
        }
      }

      const rows = [headerCols.join(",")];
      for (const bd of mergedDepths) {
        const rowCells = [csvSafeCell(String(bd))];
        for (const s of stations) {
          const v = interpolateProfileAtDepth(s.depths, s.values, bd);
          rowCells.push(v !== null && Number.isFinite(v) ? csvSafeCell(String(conv(v))) : "");
          if (hasStds(s)) {
            const sd = s.stds ? interpolateProfileAtDepth(s.depths, s.stds, bd) : null;
            rowCells.push(
              sd !== null && Number.isFinite(sd) ? csvSafeCell(String(Math.abs(convDelta(sd)))) : ""
            );
          }
        }
        rows.push(rowCells.join(","));
      }
      const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download =
        stations.length === 1
          ? `${variable ?? "var"}_profile_${sanitizeCol(base)}.csv`
          : `${variable ?? "var"}_profile_multi.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    showToast(zh ? "已导出深度廓线 CSV" : "Exported depth profile CSV", "success");
  };

  const canShowEpochPresets = Boolean(yearBounds && yearBounds.max - yearBounds.min >= 15);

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
        onPointerCancel={onHeaderUp}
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
              {hasAnyEnvelope && (
                <button
                  type="button"
                  onClick={() => setShowEnvelope((v) => !v)}
                  className={`h-5 px-1.5 rounded border text-[10px] font-medium cursor-pointer transition-colors ${
                    showEnvelope
                      ? "border-emerald-500/45 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                      : "border-border/70 text-muted-foreground hover:text-foreground"
                  }`}
                >
                  ±1σ
                </button>
              )}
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

      {/* Controls: Scope Switcher + Multi-Epoch / Time Controls + Scope Action Row */}
      <div className="shrink-0 px-3 py-1.5 border-b border-border/45 bg-muted/10 space-y-1.5 text-[10.5px]">
        {/* Row 1: 4-way Source Scope Switcher + Single/Epoch pill toggle */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="inline-flex items-center rounded-lg border border-border/65 bg-background/70 p-0.5 gap-0.5">
            {(
              [
                { id: "point", zh: "单点", en: "Point", Icon: MapPin },
                { id: "global", zh: "全球", en: "Global", Icon: Globe },
                { id: "basin", zh: "海盆", en: "Basin", Icon: Waves },
                { id: "bbox", zh: "区域", en: "Region", Icon: SquareDashed },
              ] as const
            ).map(({ id, zh: lZh, en: lEn, Icon }) => {
              const active = scope === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setScope(id);
                    setErr(null);
                  }}
                  className={`inline-flex items-center gap-1 h-5 px-1.5 rounded-md text-[10px] font-medium cursor-pointer transition-colors ${
                    active
                      ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Icon className="size-2.5 shrink-0" />
                  <span>{zh ? lZh : lEn}</span>
                </button>
              );
            })}
          </div>

          {canUseEpoch && (
            <div className="inline-flex items-center rounded-lg border border-border/65 bg-background/70 p-0.5 gap-0.5">
              {(
                [
                  { id: "single", zh: "单期", en: "Single" },
                  { id: "epoch", zh: "年代均值", en: "Epoch" },
                ] as const
              ).map(({ id, zh: lZh, en: lEn }) => {
                const active = timeMode === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setTimeMode(id);
                      setErr(null);
                    }}
                    className={`h-5 px-1.5 rounded-md text-[10px] font-medium cursor-pointer transition-colors ${
                      active
                        ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {zh ? lZh : lEn}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Row 2: Active 3D overlay badge OR Single-Step / Multi-Epoch controls */}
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
        ) : canUseEpoch && timeMode === "epoch" ? (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-muted-foreground shrink-0">{zh ? "年代" : "Years"}</span>
              <input
                type="number"
                aria-label={zh ? "起始年份" : "Start year"}
                placeholder={yearBounds ? String(yearBounds.min) : "1960"}
                value={epochStart}
                onChange={(e) => setEpochStart(e.target.value === "" ? "" : Number(e.target.value))}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleTriggerExtract();
                }}
                className="h-5.5 w-14 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              />
              <span className="text-muted-foreground">–</span>
              <input
                type="number"
                aria-label={zh ? "结束年份" : "End year"}
                placeholder={yearBounds ? String(yearBounds.max) : "1969"}
                value={epochEnd}
                onChange={(e) => setEpochEnd(e.target.value === "" ? "" : Number(e.target.value))}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleTriggerExtract();
                }}
                className="h-5.5 w-14 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              />
              <select
                aria-label={zh ? "采样步长" : "Stride"}
                value={epochStride}
                onChange={(e) => setEpochStride(Number(e.target.value))}
                className="h-5.5 rounded border border-border bg-background px-1 font-mono text-[10px]"
              >
                {multiFileInfo?.cadence === "annual" ? (
                  <>
                    <option value={1}>{zh ? "逐年" : "1yr"}</option>
                    <option value={2}>{zh ? "2年" : "2yr"}</option>
                    <option value={5}>{zh ? "5年" : "5yr"}</option>
                  </>
                ) : multiFileInfo?.cadence === "daily" ? (
                  <>
                    <option value={1}>{zh ? "逐日" : "1d"}</option>
                    <option value={5}>{zh ? "5日" : "5d"}</option>
                    <option value={10}>{zh ? "10日" : "10d"}</option>
                    <option value={30}>{zh ? "30日" : "30d"}</option>
                  </>
                ) : multiFileInfo?.cadence === "irregular" ? (
                  <>
                    <option value={1}>{zh ? "每步" : "1x"}</option>
                    <option value={2}>{zh ? "每2步" : "2x"}</option>
                    <option value={5}>{zh ? "每5步" : "5x"}</option>
                    <option value={10}>{zh ? "每10步" : "10x"}</option>
                  </>
                ) : (
                  <>
                    <option value={1}>{zh ? "逐月" : "1mo"}</option>
                    <option value={3}>{zh ? "逐季" : "3mo"}</option>
                    <option value={6}>{zh ? "半年" : "6mo"}</option>
                    <option value={12}>{zh ? "逐年" : "12mo"}</option>
                  </>
                )}
              </select>
              {canShowEpochPresets && yearBounds && (
                <div className="inline-flex items-center gap-1 ml-auto">
                  <button
                    type="button"
                    onClick={() => {
                      setEpochStart(yearBounds.min);
                      setEpochEnd(Math.min(yearBounds.max, yearBounds.min + 9));
                    }}
                    className="h-5 px-1.5 rounded border border-border/60 bg-background/70 hover:bg-muted text-[9.5px] font-medium cursor-pointer"
                  >
                    {zh ? "前10年" : "First 10y"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEpochStart(Math.max(yearBounds.min, yearBounds.max - 9));
                      setEpochEnd(yearBounds.max);
                    }}
                    className="h-5 px-1.5 rounded border border-border/60 bg-background/70 hover:bg-muted text-[9.5px] font-medium cursor-pointer"
                  >
                    {zh ? "近10年" : "Last 10y"}
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : (
          timeDimInfo &&
          timeDimInfo.len > 1 && (
            <div className="flex items-center gap-1">
              <span className="text-muted-foreground shrink-0">{zh ? "时间步" : "Time"}</span>
              <button
                type="button"
                disabled={timeIdx <= 0 || busy}
                onClick={() => handleStepTime(Math.max(0, timeIdx - 1))}
                className="h-5.5 w-5.5 rounded border border-border bg-background hover:bg-muted disabled:opacity-40 cursor-pointer"
              >
                ‹
              </button>
              <select
                aria-label={zh ? "时间步选择" : "Time step"}
                value={timeIdx}
                onChange={(e) => handleStepTime(Number(e.target.value))}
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
                onClick={() => handleStepTime(Math.min(timeDimInfo.len - 1, timeIdx + 1))}
                className="h-5.5 w-5.5 rounded border border-border bg-background hover:bg-muted disabled:opacity-40 cursor-pointer"
              >
                ›
              </button>
            </div>
          )
        )}

        {/* Row 3: Scope-specific action strip */}
        {scope === "point" && (
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => setActivePickTarget(pickActive ? null : "profile")}
              aria-label={zh ? "主图选点" : "Pick on map"}
              title={
                pickActive
                  ? zh
                    ? "主图选点已开启：点击地图/球面/体渲染即提取廓线，再次点击可暂停"
                    : "Map picking active: click plot to sample profile; click again to pause"
                  : zh
                    ? "主图选点已暂停：点击开启地图点选"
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
                if (e.key === "Enter") handleTriggerExtract();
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
                if (e.key === "Enter") handleTriggerExtract();
              }}
              className="h-5.5 w-13 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
            />
            <Button size="sm" disabled={busy} onClick={handleTriggerExtract} className="h-5.5 px-2 text-[10px] gap-1 ml-auto cursor-pointer">
              {busy && <Loader2 className="size-3 animate-spin" />}
              {zh ? "提取" : "Plot"}
            </Button>
          </div>
        )}

        {scope === "global" && (
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-muted-foreground truncate">
              {zh ? "按 cos(lat) 面积加权计算全球垂向均值 ±1σ" : "cos(lat)-weighted global mean profile ±1σ"}
            </span>
            <Button size="sm" disabled={busy} onClick={handleTriggerExtract} className="h-5.5 px-2.5 text-[10px] gap-1 ml-auto shrink-0 cursor-pointer">
              {busy && <Loader2 className="size-3 animate-spin" />}
              {zh ? "提取" : "Extract"}
            </Button>
          </div>
        )}

        {scope === "basin" && (
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground shrink-0">{zh ? "海盆" : "Basin"}</span>
            <select
              aria-label={zh ? "选择海盆" : "Select ocean basin"}
              value={basinId}
              onChange={(e) => setBasinId(Number(e.target.value))}
              className="h-5.5 flex-1 min-w-0 rounded border border-border bg-background px-1.5 text-[10.5px]"
            >
              {SELECTABLE_BASINS.map((b) => (
                <option key={b.id} value={b.id}>
                  {zh ? b.shortZh : b.nameEn}
                </option>
              ))}
            </select>
            <Button size="sm" disabled={busy} onClick={handleTriggerExtract} className="h-5.5 px-2.5 text-[10px] gap-1 ml-auto shrink-0 cursor-pointer">
              {busy && <Loader2 className="size-3 animate-spin" />}
              {zh ? "提取" : "Extract"}
            </Button>
          </div>
        )}

        {scope === "bbox" && (
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-1">
              {REGION_BOX_PRESETS.map((pr) => (
                <button
                  key={pr.id}
                  type="button"
                  onClick={() => {
                    setBboxLatMin(String(pr.box.latMin));
                    setBboxLatMax(String(pr.box.latMax));
                    setBboxLonMin(String(pr.box.lonMin));
                    setBboxLonMax(String(pr.box.lonMax));
                    setCustomRegionBox(pr.box);
                    setErr(null);
                  }}
                  className="h-5 px-1.5 rounded border border-border/60 bg-background/70 hover:bg-muted text-[9.5px] cursor-pointer"
                >
                  {zh ? pr.zh : pr.en}
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  const next = !usePlotStore.getState().boxDrawMode;
                  awaitingBoxDrawRef.current = next;
                  usePlotStore.getState().setBoxDrawMode(next);
                }}
                title={
                  boxDrawMode
                    ? zh
                      ? "拉框模式已开启：在主图拖拽矩形区域，再次点击可退出"
                      : "Box-draw active: drag a rectangle on the main map; click again to exit"
                    : zh
                      ? "在主图拖拽绘制矩形区域并自动填入经纬度边界"
                      : "Drag a rectangle on the main map to populate Lat/Lon bounds"
                }
                className={`inline-flex items-center gap-1 h-5 px-1.5 ml-auto rounded-md border text-[10px] font-medium cursor-pointer transition-colors ${
                  boxDrawMode
                    ? "border-emerald-500/55 bg-emerald-500/18 text-emerald-700 dark:text-emerald-300"
                    : "border-border/70 bg-background/70 text-muted-foreground hover:text-foreground"
                }`}
              >
                <SquareDashed className="size-2.5 shrink-0" />
                <span>{zh ? "主图拉框" : "Draw Box"}</span>
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-muted-foreground">{zh ? "南" : "S"}</span>
              <input
                type="text"
                aria-label={zh ? "南纬" : "South latitude"}
                value={bboxLatMin}
                onChange={(e) => {
                  setBboxLatMin(e.target.value);
                  syncBboxToStore(e.target.value, bboxLatMax, bboxLonMin, bboxLonMax);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleTriggerExtract();
                }}
                className="h-5.5 w-11 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              />
              <span className="text-muted-foreground">{zh ? "北" : "N"}</span>
              <input
                type="text"
                aria-label={zh ? "北纬" : "North latitude"}
                value={bboxLatMax}
                onChange={(e) => {
                  setBboxLatMax(e.target.value);
                  syncBboxToStore(bboxLatMin, e.target.value, bboxLonMin, bboxLonMax);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleTriggerExtract();
                }}
                className="h-5.5 w-11 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              />
              <span className="text-muted-foreground">{zh ? "西" : "W"}</span>
              <input
                type="text"
                aria-label={zh ? "西经" : "West longitude"}
                value={bboxLonMin}
                onChange={(e) => {
                  setBboxLonMin(e.target.value);
                  syncBboxToStore(bboxLatMin, bboxLatMax, e.target.value, bboxLonMax);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleTriggerExtract();
                }}
                className="h-5.5 w-11 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              />
              <span className="text-muted-foreground">{zh ? "东" : "E"}</span>
              <input
                type="text"
                aria-label={zh ? "东经" : "East longitude"}
                value={bboxLonMax}
                onChange={(e) => {
                  setBboxLonMax(e.target.value);
                  syncBboxToStore(bboxLatMin, bboxLatMax, bboxLonMin, e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleTriggerExtract();
                }}
                className="h-5.5 w-11 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              />
              <Button size="sm" disabled={busy} onClick={handleTriggerExtract} className="h-5.5 px-2 text-[10px] gap-1 ml-auto cursor-pointer">
                {busy && <Loader2 className="size-3 animate-spin" />}
                {zh ? "提取" : "Extract"}
              </Button>
            </div>
          </div>
        )}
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
                    {scope === "point"
                      ? zh
                        ? "点击球面、平面或体渲染任意海域绘制垂直廓线"
                        : "Click any ocean cell on Sphere, Flat Map, or Volume"
                      : zh
                        ? "点击「提取」绘制面积加权区域垂直廓线 ±1σ"
                        : "Click Extract to plot cos(lat)-weighted profile ±1σ"}
                  </span>
                  <span className="text-[10px]">
                    {zh
                      ? `纵轴深度向下（${cap.depthLen} 层）· 支持单点/区域/多年代叠加对比`
                      : `Depth increases downward (${cap.depthLen} lvls) · Multi-region & epoch`}
                  </span>
                </>
              )}
            </div>
          ) : (
            <>
              <svg
                ref={svgRef}
                data-chart="depth-profile"
                aria-label={zh ? "深度廓线图" : "Depth profile chart"}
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

                {/* Translucent ±1σ spatial/epoch spread envelopes (behind curves) */}
                {showEnvelope &&
                  stations.map((st) => {
                    if (!st.stds?.some((sd) => sd !== null && Number.isFinite(sd) && sd > 1e-12)) return null;
                    const segments: Array<Array<{ xLo: number; xHi: number; y: number }>> = [];
                    let curSeg: Array<{ xLo: number; xHi: number; y: number }> = [];
                    for (let i = 0; i < st.values.length; i++) {
                      const v = st.values[i];
                      const d = st.depths[i];
                      const sd = st.stds[i];
                      if (
                        v !== null &&
                        Number.isFinite(v) &&
                        Number.isFinite(d) &&
                        sd !== null &&
                        sd !== undefined &&
                        Number.isFinite(sd)
                      ) {
                        const cv = conv(v);
                        const sdDisp = Math.abs(convDelta(sd));
                        curSeg.push({
                          xLo: toX(cv - sdDisp),
                          xHi: toX(cv + sdDisp),
                          y: toY(d),
                        });
                      } else {
                        if (curSeg.length >= 2) segments.push(curSeg);
                        curSeg = [];
                      }
                    }
                    if (curSeg.length >= 2) segments.push(curSeg);
                    if (segments.length === 0) return null;
                    return (
                      <g key={`env-${st.id}`}>
                        {segments.map((seg, sIdx) => {
                          const fwd = seg.map((pt) => `${pt.xHi.toFixed(1)},${pt.y.toFixed(1)}`);
                          const rev = [...seg].reverse().map((pt) => `${pt.xLo.toFixed(1)},${pt.y.toFixed(1)}`);
                          return (
                            <polygon
                              key={sIdx}
                              data-envelope={st.id}
                              points={[...fwd, ...rev].join(" ")}
                              fill={st.color}
                              fillOpacity={0.14}
                              stroke="none"
                            />
                          );
                        })}
                      </g>
                    );
                  })}

                {/* Solid vertical profile curves */}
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
                      const v =
                        st === refSt
                          ? st.values[hoverIdx]
                          : interpolateProfileAtDepth(st.depths, st.values, hoverDepthVal);
                      if (v === null || v === undefined || !Number.isFinite(v)) return null;
                      return (
                        <circle
                          key={`hv-${st.id}`}
                          cx={toX(conv(v))}
                          cy={toY(hoverDepthVal)}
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

              {/* Clamped floating multi-curve hover tooltip with ±1σ and live 2-curve Δ */}
              {hoverIdx !== null && refSt && hoverDepthVal !== undefined && Number.isFinite(hoverDepthVal) && (
                <div
                  style={{ top: tipTop, right: 8, maxWidth: Math.max(190, W - 16) }}
                  className="pointer-events-none absolute rounded-lg border border-border/75 bg-popover/95 backdrop-blur-md px-2 py-1 shadow-lg text-[10px] font-mono tabular-nums space-y-0.5 z-10"
                >
                  <div className="font-semibold text-foreground">
                    {dName}: {fmtDepthTick(hoverDepthVal)} {dUnitShort}
                  </div>
                  {stations.map((st) => {
                    const v =
                      st === refSt
                        ? st.values[hoverIdx]
                        : interpolateProfileAtDepth(st.depths, st.values, hoverDepthVal);
                    const sd =
                      st === refSt
                        ? st.stds?.[hoverIdx]
                        : st.stds
                          ? interpolateProfileAtDepth(st.depths, st.stds, hoverDepthVal)
                          : null;
                    const stationHasSpread = Boolean(
                      st.stds?.some((sVal) => sVal !== null && Number.isFinite(sVal) && sVal > 1e-12)
                    );
                    const hasFiniteSd = stationHasSpread && sd !== null && sd !== undefined && Number.isFinite(sd);
                    return (
                      <div key={`tip-${st.id}`} className="flex items-center gap-1.5 whitespace-nowrap">
                        <span className="size-1.5 rounded-full shrink-0" style={{ backgroundColor: st.color }} />
                        <span className="text-muted-foreground truncate max-w-[130px]">
                          {stationTooltipLabel(st, borderCompatible)}:
                        </span>
                        <span className="font-semibold text-foreground">
                          {v !== null && v !== undefined && Number.isFinite(v)
                            ? hasFiniteSd
                              ? `${fmtVal(conv(v), 3)} ± ${fmtVal(Math.abs(convDelta(sd)), 3)}${dispUnit ? ` ${dispUnit}` : ""}`
                              : `${fmtVal(conv(v), 3)}${dispUnit ? ` ${dispUnit}` : ""}`
                            : "NaN"}
                        </span>
                      </div>
                    );
                  })}
                  {twoCurveHoverDelta !== null && (
                    <div className="flex items-center justify-between gap-2 border-t border-border/55 pt-0.5 mt-0.5 whitespace-nowrap">
                      <span className="text-muted-foreground">Δ (2 − 1):</span>
                      <span
                        className={`font-semibold ${
                          twoCurveHoverDelta >= 0
                            ? "text-emerald-600 dark:text-emerald-400"
                            : "text-rose-600 dark:text-rose-400"
                        }`}
                      >
                        {twoCurveHoverDelta >= 0 ? "+" : ""}
                        {fmtVal(twoCurveHoverDelta, 3)}
                        {dispUnit ? ` ${dispUnit}` : ""}
                      </span>
                    </div>
                  )}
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

        {/* Station & regional curve legend */}
        {stations.length > 0 && (
          <div className="shrink-0 space-y-1 max-h-[86px] overflow-y-auto">
            {stations.map((st) => {
              const isFocused = refSt?.id === st.id;
              const isPoint = (st.sourceKind ?? "point") === "point";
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
                    <span
                      className={`size-1.5 shrink-0 ${isPoint ? "rotate-45" : "rounded-full"}`}
                      style={{ backgroundColor: st.color }}
                    />
                    <span className="font-medium text-foreground shrink-0 truncate max-w-[130px]">
                      {stationBaseLabel(st, borderCompatible)}
                    </span>
                    <span className="text-muted-foreground truncate">
                      · {st.epochLabel || st.sourceLabel}
                      {st.stepCount && st.stepCount > 1
                        ? ` (${st.stepCount}${zh ? "步" : "st"})`
                        : ` · ${st.validCount}/${st.totalCount}${zh ? "层" : "L"}`}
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
        onPointerCancel={onResizeUp}
      />
      <div
        className="absolute top-2 bottom-3 left-0 w-1.5 cursor-ew-resize"
        onPointerDown={onResizeDown("w")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
      />
      <div
        className="absolute left-3 right-3 bottom-0 h-1.5 cursor-ns-resize"
        onPointerDown={onResizeDown("s")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
      />
      <div
        className="absolute left-0 bottom-0 size-3.5 cursor-nesw-resize"
        onPointerDown={onResizeDown("sw")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
      />
      <div
        title={zh ? "拖拽调整窗口大小" : "Drag to resize"}
        className="absolute right-0 bottom-0 size-4 cursor-nwse-resize flex items-end justify-end p-1 text-muted-foreground/55 hover:text-foreground/80"
        onPointerDown={onResizeDown("se")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
      >
        <svg width="8" height="8" viewBox="0 0 8 8" fill="none" className="pointer-events-none">
          <path d="M7 1L1 7M7 4.5L4.5 7" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      </div>
    </div>
  );
};
