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
  TrendingUp,
  Waves,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button-enhanced";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore, type CustomRegionBox } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices, useGeoDimAxis } from "@/hooks";
import { useLanguageStore } from "@/lib/i18n";
import {
  decodeCFTime,
  computeOLS,
  exportSeriesToCsv,
  getTimeCalendarFromMeta,
  isLonInBox,
} from "@/lib/oceanAnalytics";
import { alignCoordToLength, computeLatAreaWeights } from "@/lib/verticalDiagnostics";
import { BASIN_BY_ID, OCEAN_BASINS, lookupBasinId } from "@/lib/oceanBasins";
import { detectVolumeAxisLayout, getToolSeriesCapabilities } from "@/lib/axisOrientation";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { GetCurrentArray } from "@/lib/helpers";
import { isCurrentArrayFresh, ensureFreshCurrentArray } from "@/data/zarr/GetArray";
import { prepareCleanToolMode } from "@/lib/resetState";
import { showToast } from "@/lib/toast";
import {
  workspaceSnapshotRegistry,
  type WorkspaceTimeSeriesSnapshot,
} from "@/lib/workspaceSnapshotRegistry";

const STATION_COLORS = ["#38bdf8", "#f97316", "#10b981", "#a78bfa", "#f43f5e", "#eab308"];

const PLAIN_NEGATIVE_NUMBER_RE = /^-(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Neutralizes CSV formula injection (`^[=+\-@\t\r]`, preserving plain negative numeric literals)
 * and applies RFC-4180 quoting for commas, double quotes, and newlines.
 */
export function csvSafeCell(raw: string): string {
  const needsFormulaPrefix = /^[=+\-@\t\r]/.test(raw) && !PLAIN_NEGATIVE_NUMBER_RE.test(raw);
  const safe = needsFormulaPrefix ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export type TSMode = "point" | "global" | "basin" | "bbox";

export interface OpenTimeSeriesDetail {
  mode?: TSMode;
  basinId?: number;
  bbox?: CustomRegionBox | [number, number, number, number];
  lat?: number;
  lon?: number;
  depthIdx?: number;
  autoExtract?: boolean;
}

const roundCoord2 = (v: number): number => Math.round(v * 100) / 100;

/**
 * Parses a region box payload from `pelagic:region-box-drawn` or deep-link events,
 * accepting `CustomRegionBox`, `{ box }`, `{ bbox: CustomRegionBox }`, or `[latMin, latMax, lonMin, lonMax]`.
 */
export function parseRegionBoxDetail(raw: any): CustomRegionBox | null {
  if (!raw) return null;
  const candidate = raw.box ?? raw.bbox ?? raw;
  if (Array.isArray(candidate) && candidate.length >= 4) {
    const [la0, la1, lo0, lo1] = candidate.map(Number);
    if (![la0, la1, lo0, lo1].every(Number.isFinite)) return null;
    return {
      latMin: roundCoord2(Math.min(la0, la1)),
      latMax: roundCoord2(Math.max(la0, la1)),
      lonMin: roundCoord2(lo0),
      lonMax: roundCoord2(lo1),
    };
  }
  if (typeof candidate === "object") {
    const la0 = Number(candidate.latMin);
    const la1 = Number(candidate.latMax);
    const lo0 = Number(candidate.lonMin);
    const lo1 = Number(candidate.lonMax);
    if (![la0, la1, lo0, lo1].every(Number.isFinite)) return null;
    return {
      latMin: roundCoord2(Math.min(la0, la1)),
      latMax: roundCoord2(Math.max(la0, la1)),
      lonMin: roundCoord2(lo0),
      lonMax: roundCoord2(lo1),
    };
  }
  return null;
}

export interface RegionTimeSeriesParams {
  variable: string;
  mode: "global" | "basin" | "bbox";
  basinId?: number;
  bbox?: [number, number, number, number];
  depthIdx?: number | null;
  yearStart?: number | null;
  yearEnd?: number | null;
  stride?: number;
}

export interface RegionTimeSeriesResult {
  mode: "global" | "basin" | "bbox";
  label: string;
  depth: number | null;
  depthUnit: string;
  unit: string;
  labels: string[];
  xValues: number[];
  values: (number | null)[];
  validCount: number;
  cellCount: number;
  trend: {
    slopePerYear: number;
    slopePerDecade: number;
    intercept: number;
    r2: number;
    pValue: number;
    n: number;
  } | null;
}

export interface TimeSeriesStation {
  id: string;
  kind: TSMode;
  label: string;
  color: string;
  lat?: number;
  lon?: number;
  basinId?: number;
  bbox?: [number, number, number, number];
  cellCount?: number;
  depth: number | null;
  depthUnit: string;
  unit: string;
  labels: string[];
  xValues: number[];
  values: (number | null)[];
  trend: {
    slopePerYear: number;
    slopePerDecade: number;
    intercept: number;
    r2: number;
    pValue: number;
    n: number;
  } | null;
}

export interface PanelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const REGION_BOX_PRESETS: {
  id: string;
  zh: string;
  en: string;
  box: CustomRegionBox;
}[] = [
  { id: "nino34", zh: "Niño3.4", en: "Niño3.4", box: { latMin: -5, latMax: 5, lonMin: -170, lonMax: -120 } },
  { id: "china_seas", zh: "中国近海", en: "China Seas", box: { latMin: 5, latMax: 42, lonMin: 105, lonMax: 135 } },
  { id: "natl", zh: "北大西洋", en: "N. Atlantic", box: { latMin: 10, latMax: 65, lonMin: -80, lonMax: 0 } },
  { id: "kuroshio", zh: "黑潮", en: "Kuroshio", box: { latMin: 20, latMax: 42, lonMin: 120, lonMax: 155 } },
];

const SELECTABLE_BASINS = OCEAN_BASINS.filter((b) => b.id !== 0);

/**
 * Default lower-left desktop placement for TimeSeriesDrawer:
 * - Clears left vertical toolbar (x >= 72)
 * - Clears bottom-left XYZ axes gizmo & PointProbe pill (bottom >= 112)
 * - Stays strictly in the lower-left quadrant so the central 3D Volume / Sphere and bottom LayerBar stay unobstructed.
 */
export function computeDefaultTimeSeriesLayout(viewportW: number, viewportH: number): PanelRect {
  const safeW = Math.max(420, viewportW || 1440);
  const safeH = Math.max(400, viewportH || 900);
  const isCompact = safeW < 1024;
  const w = isCompact
    ? Math.round(Math.min(540, safeW - 16, Math.max(380, safeW * 0.92)))
    : Math.round(Math.max(380, Math.min(540, safeW * 0.42)));
  const h = Math.round(Math.max(305, Math.min(340, safeH * 0.34)));
  const x = isCompact ? Math.max(8, Math.round((safeW - w) / 2)) : 72;
  const bottomMargin = 144;
  const y = Math.max(64, safeH - bottomMargin - h);
  return { x, y, w, h };
}

export interface TimeSeriesSummaryStats {
  mean: number;
  std: number;
  min: number;
  max: number;
  n: number;
}

export function computeTimeSeriesStats(values: (number | null)[]): TimeSeriesSummaryStats | null {
  let n = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || !Number.isFinite(v)) continue;
    n++;
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (n === 0) return null;
  const mean = sum / n;
  let sumSqDiff = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || !Number.isFinite(v)) continue;
    const diff = v - mean;
    sumSqDiff += diff * diff;
  }
  const variance = Math.max(0, sumSqDiff / n);
  return { mean, std: Math.sqrt(variance), min, max, n };
}

function normLon180(lon: number): number {
  let v = (((lon + 180) % 360) + 360) % 360 - 180;
  if (v === -180 && lon > 0) v = 180;
  return v;
}

export interface InMemoryRegionTSParams {
  rawArr: ArrayLike<number>;
  shape: number[]; // [nz, ny, nx]
  rawYArray: ArrayLike<number>;
  xArray: ArrayLike<number>;
  timeArray: ArrayLike<number>;
  timeUnit?: string;
  timeCalendar?: string;
  scaleFactor?: number;
  mode: "global" | "basin" | "bbox";
  basinId?: number;
  bbox?: [number, number, number, number];
  yearStart?: number | null;
  yearEnd?: number | null;
  stride?: number;
  zh?: boolean;
}

export function formatBboxShortLabel(bbox: [number, number, number, number], zh: boolean): string {
  const [la0, la1, lo0, lo1] = bbox;
  const fmtLat = (v: number) => `${Math.abs(v).toFixed(0)}°${v >= 0 ? "N" : "S"}`;
  const fmtLon = (v: number) => {
    const n = normLon180(v);
    return `${Math.abs(n).toFixed(0)}°${n >= 0 ? "E" : "W"}`;
  };
  const prefix = zh ? "框选" : "Box";
  return `${prefix}[${fmtLat(la0)}~${fmtLat(la1)}, ${fmtLon(lo0)}~${fmtLon(lo1)}]`;
}

/**
 * Pure, fast (<5 ms) cos(lat) area-weighted Global / Ocean Basin / Region Box time-series extractor
 * for single-file in-memory 3D (time, lat, lon) arrays.
 */
export function computeInMemoryRegionTimeSeries(
  params: InMemoryRegionTSParams
): RegionTimeSeriesResult {
  const {
    rawArr,
    shape,
    rawYArray,
    xArray,
    timeArray,
    timeUnit = "",
    timeCalendar,
    scaleFactor = 1,
    mode,
    basinId = 2,
    bbox,
    yearStart = null,
    yearEnd = null,
    stride = 1,
    zh = true,
  } = params;

  const nz = shape[0] ?? 0;
  const ny = shape[1] ?? rawYArray.length;
  const nx = shape[2] ?? xArray.length;
  const stride2d = ny * nx;

  const alignedY = alignCoordToLength(rawYArray, ny);
  const alignedX = alignCoordToLength(xArray, nx, true);
  const alignedT = alignCoordToLength(timeArray, nz);

  const mask2d = new Uint8Array(stride2d);
  // Area-weighted cos(lat) * |dLat| row weights for accurate means on non-uniform latitude grids
  const rowCos = computeLatAreaWeights(alignedY);
  let loLat = -90;
  let hiLat = 90;

  if (mode === "bbox" && bbox) {
    loLat = Math.min(bbox[0], bbox[1]);
    hiLat = Math.max(bbox[0], bbox[1]);
  }

  let cellCount = 0;
  for (let y = 0; y < ny; y++) {
    const lat = Number(alignedY[y]);
    if (!Number.isFinite(lat)) continue;
    if (mode === "bbox" && (lat < loLat || lat > hiLat)) continue;
    const rOff = y * nx;
    for (let x = 0; x < nx; x++) {
      const lon = Number(alignedX[x]);
      if (!Number.isFinite(lon)) continue;
      let keep = false;
      if (mode === "global") {
        keep = true;
      } else if (mode === "basin") {
        keep = lookupBasinId(lon, lat) === basinId;
      } else if (mode === "bbox" && bbox) {
        keep = isLonInBox(lon, bbox[2], bbox[3]);
      }
      if (keep) {
        mask2d[rOff + x] = 1;
        cellCount++;
      }
    }
  }

  const decoded = timeUnit.toLowerCase().includes("since")
    ? decodeCFTime(alignedT, timeUnit, timeCalendar)
    : null;
  const step = Math.max(1, Math.round(stride || 1));

  const labels: string[] = [];
  const xValues: number[] = [];
  const values: (number | null)[] = [];
  const vx: number[] = [];
  const vy: number[] = [];
  let maxValidCells = 0;

  for (let t = 0; t < nz; t += step) {
    const dec = decoded?.[t];
    const yr = dec?.year;
    if (yr !== undefined && Number.isFinite(yr)) {
      if (yearStart !== null && Number.isFinite(yearStart) && yr < yearStart) continue;
      if (yearEnd !== null && Number.isFinite(yearEnd) && yr > yearEnd) continue;
    }
    const tOff = t * stride2d;
    let wSum = 0;
    let wTot = 0;
    let vCells = 0;
    for (let y = 0; y < ny; y++) {
      const w = rowCos[y];
      if (w <= 0) continue;
      const rOff = y * nx;
      for (let x = 0; x < nx; x++) {
        if (!mask2d[rOff + x]) continue;
        const rv = Number(rawArr[tOff + rOff + x]);
        if (!Number.isFinite(rv)) continue;
        wSum += rv * scaleFactor * w;
        wTot += w;
        vCells++;
      }
    }
    if (vCells > maxValidCells) maxValidCells = vCells;
    const meanVal = wTot > 0 ? wSum / wTot : null;
    const lbl =
      dec?.label ?? (alignedT[t] !== undefined && Number.isFinite(alignedT[t]) ? String(Number(alignedT[t]).toFixed(1)) : `#${t + 1}`);
    const xv = dec?.yearFrac ?? Number(alignedT[t] ?? t);
    labels.push(lbl);
    xValues.push(xv);
    values.push(meanVal);
    if (meanVal !== null) {
      vx.push(xv);
      vy.push(meanVal);
    }
  }

  const ols = vx.length >= 4 ? computeOLS(vx, vy) : null;
  const trend = ols
    ? {
        slopePerYear: ols.slope,
        slopePerDecade: ols.slope * 10,
        intercept: ols.intercept,
        r2: ols.r2,
        pValue: ols.pValue,
        n: vx.length,
      }
    : null;

  const label =
    mode === "global"
      ? zh
        ? "全球均值"
        : "Global Mean"
      : mode === "basin"
        ? zh
          ? BASIN_BY_ID[basinId]?.nameZh ?? `Basin ${basinId}`
          : BASIN_BY_ID[basinId]?.nameEn ?? `Basin ${basinId}`
        : bbox
          ? formatBboxShortLabel([Math.min(bbox[0], bbox[1]), Math.max(bbox[0], bbox[1]), bbox[2], bbox[3]], zh)
          : zh
            ? "自定义区域"
            : "Region Box";

  return {
    mode,
    label,
    depth: null,
    depthUnit: "",
    unit: "",
    labels,
    xValues,
    values,
    validCount: vx.length,
    cellCount: maxValidCells > 0 ? maxValidCells : cellCount,
    trend,
  };
}

export const fmtVal = (v: number | null | undefined, digits = 2): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs > 0 && (abs < 1e-3 || abs >= 1e6)) return v.toExponential(2);
  if (abs >= 1000) return v.toFixed(0);
  if (abs >= 10) return v.toFixed(digits);
  return v.toFixed(Math.max(digits, 3));
};

const fmtCoord = (lat: number, lon: number, isGeo: boolean): string => {
  if (!isGeo) return `(${Math.round(lon)}, ${Math.round(lat)})`;
  const latStr = `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? "N" : "S"}`;
  const normLon = normLon180(lon);
  const lonStr = `${Math.abs(normLon).toFixed(1)}°${normLon >= 0 ? "E" : "W"}`;
  return `${latStr}, ${lonStr}`;
};

function shortDepthUnit(raw: string): string {
  const s = (raw || "").trim();
  const low = s.toLowerCase();
  if (!s) return "m";
  if (/^met(re|er)s?$/.test(low)) return "m";
  if (/^centimet(re|er)s?$/.test(low)) return "cm";
  return s;
}

/**
 * Finds the nearest finite x-axis index to `targetX`, returning `-1` when `targetX` lies outside
 * the station's epoch bounds `[minX - tol, maxX + tol]` (where `tol = Math.max(0.55 * medianStep, 1e-6)`),
 * preventing fabricated hover or multi-station CSV values across disjoint epochs.
 */
export function findNearestIndexByX(arr: number[], targetX: number): number {
  if (arr.length === 0 || !Number.isFinite(targetX)) return -1;
  let minX = Infinity;
  let maxX = -Infinity;
  const steps: number[] = [];
  let prevFinite = NaN;
  for (let i = 0; i < arr.length; i++) {
    const x = arr[i];
    if (!Number.isFinite(x)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (Number.isFinite(prevFinite)) {
      const dx = Math.abs(x - prevFinite);
      if (dx > 0) steps.push(dx);
    }
    prevFinite = x;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return -1;
  let medianStep = 0;
  if (steps.length > 0) {
    steps.sort((a, b) => a - b);
    const mid = steps.length >>> 1;
    medianStep = (steps.length & 1) === 1 ? steps[mid] : 0.5 * (steps[mid - 1] + steps[mid]);
  }
  const tol = Math.max(0.55 * medianStep, 1e-6);
  if (targetX < minX - tol || targetX > maxX + tol) return -1;

  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < arr.length; i++) {
    const x = arr[i];
    if (!Number.isFinite(x)) continue;
    const d = Math.abs(x - targetX);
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
  const w = vb.width || 520;
  const h = vb.height || 220;
  clone.setAttribute("width", String(w * 2));
  clone.setAttribute("height", String(h * 2));
  clone.style.background = "#ffffff";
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

export const TimeSeriesDrawer: React.FC = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const {
    selectTS,
    activePickTarget,
    showOceanPanel,
    boxDrawMode,
    multiFileInfo,
    unitConversion,
    animProg,
    zSlice,
    ySlice,
    xSlice,
    customRegionBox,
    resetNonce,
    restoredWorkspaceUI,
    setSelectTS,
    setActivePickTarget,
    setCustomRegionBox,
    setSurfaceMarkersByKind,
    clearSurfaceMarkers,
  } = usePlotStore(
    useShallow((s) => ({
      selectTS: s.selectTS,
      activePickTarget: s.activePickTarget,
      showOceanPanel: s.showOceanPanel,
      boxDrawMode: s.boxDrawMode,
      multiFileInfo: s.multiFileInfo,
      unitConversion: s.unitConversion,
      animProg: s.animProg,
      zSlice: s.zSlice,
      ySlice: s.ySlice,
      xSlice: s.xSlice,
      customRegionBox: s.customRegionBox,
      resetNonce: s.resetNonce,
      restoredWorkspaceUI: s.restoredWorkspaceUI,
      setSelectTS: s.setSelectTS,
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
  const { ncModule, ndSlices, zarrZSlice } = useZarrStore(
    useShallow((s) => ({ ncModule: s.ncModule, ndSlices: s.ndSlices, zarrZSlice: s.zSlice }))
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
  const depthSliceOffset = useMemo(() => {
    if (cap.depthDimIdx < 0 || cap.depthDimIdx !== zIdx) return 0;
    const fromZSlice = Number(zSlice?.[0] ?? 0);
    if (Number.isFinite(fromZSlice) && fromZSlice > 0) return Math.floor(fromZSlice);
    const fromZarr = Number(zarrZSlice?.[0] ?? 0);
    if (Number.isFinite(fromZarr) && fromZarr > 0) return Math.floor(fromZarr);
    const ndStart = Array.isArray(ndSlices?.[cap.depthDimIdx]) ? Number(ndSlices[cap.depthDimIdx][0] ?? 0) : 0;
    return Number.isFinite(ndStart) && ndStart > 0 ? Math.floor(ndStart) : 0;
  }, [cap.depthDimIdx, zIdx, zSlice, zarrZSlice, ndSlices]);

  const fullDepthArray = useMemo(() => {
    if (cap.depthDimIdx < 0) return [];
    const raw = dimArrays[cap.depthDimIdx];
    if (!raw?.length) return [];
    if (cap.depthDimIdx === zIdx) {
      const endRaw =
        zSlice[1] ??
        zarrZSlice?.[1] ??
        (Array.isArray(ndSlices?.[cap.depthDimIdx]) ? ndSlices[cap.depthDimIdx][1] : undefined);
      return Array.from(raw).slice(depthSliceOffset, endRaw ?? undefined);
    }
    return Array.from(raw);
  }, [cap.depthDimIdx, dimArrays, zIdx, zSlice, zarrZSlice, ndSlices, depthSliceOffset]);
  const depthUnit = cap.depthDimIdx >= 0 ? dimUnits[cap.depthDimIdx] || "m" : "";

  const [mode, setMode] = useState<TSMode>("point");
  const pickActive = activePickTarget === "timeseries";
  const [basinId, setBasinId] = useState<number>(2); // North Pacific default
  const [bboxLatMin, setBboxLatMin] = useState("-5");
  const [bboxLatMax, setBboxLatMax] = useState("5");
  const [bboxLonMin, setBboxLonMin] = useState("-170");
  const [bboxLonMax, setBboxLonMax] = useState("-120");

  const [stations, setStations] = useState<TimeSeriesStation[]>([]);
  const [focusedStationId, setFocusedStationId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [showTrend, setShowTrend] = useState(true);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [depthIdx, setDepthIdx] = useState(0);
  const [yearStart, setYearStart] = useState<number | "">("");
  const [yearEnd, setYearEnd] = useState<number | "">("");
  const [stride, setStride] = useState(1);
  const [inputLat, setInputLat] = useState("");
  const [inputLon, setInputLon] = useState("");
  const [paramsDirty, setParamsDirty] = useState(false);

  const [panelRect, setPanelRect] = useState<PanelRect | null>(null);
  const [chartSize, setChartSize] = useState<{ w: number; h: number }>({ w: 500, h: 176 });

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
  const selectTSRef = useRef(selectTS);
  selectTSRef.current = selectTS;
  const awaitingBoxDrawRef = useRef(false);
  const lastLocalBoxSyncRef = useRef<CustomRegionBox | null>(null);

  // Release awaiting box-draw ownership if another full-screen panel takes over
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
      if (!ps.selectTS && !ps.selectProfile && !ps.showOceanPanel && !ps.transectMode) {
        prepareCleanToolMode("series");
        setSelectTS(true);
      }
    }
  }, [boxDrawMode, setSelectTS]);

  // Initialize & keep default lower-left layout cleanly clamped on window resize
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!panelRect) {
      setPanelRect(computeDefaultTimeSeriesLayout(window.innerWidth, window.innerHeight));
    }
    const onWinResize = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      setPanelRect((prev) => {
        if (!prev || !userMovedRef.current) {
          return computeDefaultTimeSeriesLayout(vw, vh);
        }
        const maxW = Math.max(400, Math.floor(vw * 0.94));
        const maxH = Math.max(260, Math.floor(vh * 0.82));
        const w = Math.max(400, Math.min(maxW, prev.w));
        const h = Math.max(260, Math.min(maxH, prev.h));
        const x = Math.max(8, Math.min(vw - Math.min(w, 220), prev.x));
        const y = Math.max(36, Math.min(vh - 100, prev.y));
        return { x, y, w, h };
      });
    };
    window.addEventListener("resize", onWinResize);
    return () => window.removeEventListener("resize", onWinResize);
  }, [panelRect]);

  // Measure live chart container via ResizeObserver for distortion-free responsive SVG
  useEffect(() => {
    const el = chartBoxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 40 && rect.height > 40) {
        setChartSize((prev) =>
          Math.abs(prev.w - rect.width) > 1 || Math.abs(prev.h - rect.height) > 1
            ? { w: Math.round(rect.width), h: Math.round(rect.height) }
            : prev
        );
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [selectTS, stations.length]);

  // Bidirectional sync from PlotStore.customRegionBox -> local bbox inputs (skipping self-emitted edits)
  useEffect(() => {
    if (!customRegionBox) return;
    if (customRegionBox === lastLocalBoxSyncRef.current) return;
    setBboxLatMin((cur) => (Number(cur) === customRegionBox.latMin ? cur : String(customRegionBox.latMin)));
    setBboxLatMax((cur) => (Number(cur) === customRegionBox.latMax ? cur : String(customRegionBox.latMax)));
    setBboxLonMin((cur) => (Number(cur) === customRegionBox.lonMin ? cur : String(customRegionBox.lonMin)));
    setBboxLonMax((cur) => (Number(cur) === customRegionBox.lonMax ? cur : String(customRegionBox.lonMax)));
  }, [customRegionBox]);

  // Ensure map picking activates if opened without a competing open drawer or active pick target;
  // cancel in-flight requests cleanly when closed.
  useEffect(() => {
    if (selectTS) {
      const st = usePlotStore.getState();
      if (!st.selectProfile || st.activePickTarget === null) {
        st.setActivePickTarget("timeseries");
      }
    } else {
      reqIdRef.current++;
      setBusy(false);
      setHoverIdx(null);
    }
  }, [selectTS]);

  // Expose live drawer state for `.bzproj` workspace save & hydrate instantaneously on restore
  const tsSnapRef = useRef<() => WorkspaceTimeSeriesSnapshot>(() => ({
    mode: "point",
    basinId: 2,
    bboxLatMin: "-5",
    bboxLatMax: "5",
    bboxLonMin: "-170",
    bboxLonMax: "-120",
    depthIdx: 0,
    yearStart: "",
    yearEnd: "",
    stride: 1,
    showTrend: true,
    inputLat: "",
    inputLon: "",
  }));
  tsSnapRef.current = () => ({
    mode,
    basinId,
    bboxLatMin,
    bboxLatMax,
    bboxLonMin,
    bboxLonMax,
    depthIdx,
    yearStart,
    yearEnd,
    stride,
    showTrend,
    inputLat,
    inputLon,
    panelRect: userMovedRef.current ? panelRect : null,
    userMoved: userMovedRef.current,
    focusedStationId,
    stations: stations.slice(0, 6),
  });
  useEffect(() => {
    workspaceSnapshotRegistry.captureTimeSeries = () => tsSnapRef.current();
    return () => {
      workspaceSnapshotRegistry.captureTimeSeries = null;
    };
  }, []);

  // Clear stations on dataset / variable change
  useEffect(() => {
    reqIdRef.current++;
    setStations([]);
    setFocusedStationId(null);
    setErr(null);
    setBusy(false);
    setHoverIdx(null);
    setParamsDirty(false);
    colorCursorRef.current = 0;
  }, [initStore, variable, cap.hasTimeSeries]);

  // Clear stations & markers on full reset (resetNonce)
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
      setParamsDirty(false);
      colorCursorRef.current = 0;
      awaitingBoxDrawRef.current = false;
      clearSurfaceMarkers("timeseries");
      userMovedRef.current = false;
      if (typeof window !== "undefined") {
        setPanelRect(computeDefaultTimeSeriesLayout(window.innerWidth, window.innerHeight));
      }
    }
  }, [resetNonce, clearSurfaceMarkers]);

  // Sync plotted point stations to PlotStore surfaceMarkers
  useEffect(() => {
    if (!selectTS || !plotOn) {
      clearSurfaceMarkers("timeseries");
      return;
    }
    const markers = stations
      .filter((s) => s.kind === "point" && Number.isFinite(s.lat) && Number.isFinite(s.lon))
      .map((s) => ({
        id: s.id,
        kind: "timeseries" as const,
        lat: s.lat!,
        lon: s.lon!,
        color: s.color,
        label: s.label,
      }));
    setSurfaceMarkersByKind("timeseries", markers);
  }, [stations, selectTS, plotOn, setSurfaceMarkersByKind, clearSurfaceMarkers]);

  useEffect(() => () => { clearSurfaceMarkers("timeseries"); }, [clearSurfaceMarkers]);

  // Sync default year range when multi-file metadata updates
  useEffect(() => {
    if (multiFileInfo?.yearMin && multiFileInfo?.yearMax) {
      setYearStart(multiFileInfo.yearMin);
      setYearEnd(multiFileInfo.yearMax);
      const defaultStride =
        multiFileInfo.cadence === "annual"
          ? 1
          : multiFileInfo.cadence === "daily"
            ? multiFileInfo.fileCount > 365
              ? 5
              : 1
            : multiFileInfo.cadence === "irregular"
              ? multiFileInfo.fileCount > 180
                ? 2
                : 1
              : multiFileInfo.fileCount > 180
                ? 3
                : 1;
      setStride(defaultStride);
    } else {
      setYearStart("");
      setYearEnd("");
      setStride(1);
    }
  }, [multiFileInfo?.yearMin, multiFileInfo?.yearMax, multiFileInfo?.fileCount, multiFileInfo?.cadence, variable]);

  // Keep depth selector aligned to active LayerBar depth before stations are picked
  useEffect(() => {
    if (!isDepthZ || !fullDepthArray.length || stations.length > 0) return;
    const idx = Math.max(0, Math.min(fullDepthArray.length - 1, Math.round(animProg * (fullDepthArray.length - 1))));
    setDepthIdx(idx);
  }, [animProg, isDepthZ, fullDepthArray.length, stations.length]);

  useEffect(() => {
    if (fullDepthArray.length > 0 && depthIdx >= fullDepthArray.length) {
      setDepthIdx(fullDepthArray.length - 1);
    }
  }, [fullDepthArray.length, depthIdx]);

  // Hydrate `.bzproj` drawer state strictly AFTER all dataset/variable seed & clear effects
  const lastRestoredTsNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!restoredWorkspaceUI || restoredWorkspaceUI.nonce === lastRestoredTsNonceRef.current) return;
    lastRestoredTsNonceRef.current = restoredWorkspaceUI.nonce;
    const snap = restoredWorkspaceUI.uiState?.timeSeries;
    if (!snap) return;
    if (snap.mode === "point" || snap.mode === "global" || snap.mode === "basin" || snap.mode === "bbox") {
      setMode(snap.mode);
    }
    if (typeof snap.basinId === "number" && Number.isFinite(snap.basinId)) setBasinId(snap.basinId);
    if (typeof snap.bboxLatMin === "string") setBboxLatMin(snap.bboxLatMin);
    if (typeof snap.bboxLatMax === "string") setBboxLatMax(snap.bboxLatMax);
    if (typeof snap.bboxLonMin === "string") setBboxLonMin(snap.bboxLonMin);
    if (typeof snap.bboxLonMax === "string") setBboxLonMax(snap.bboxLonMax);
    if (typeof snap.depthIdx === "number" && Number.isFinite(snap.depthIdx)) setDepthIdx(Math.max(0, Math.trunc(snap.depthIdx)));
    if (snap.yearStart === "" || (typeof snap.yearStart === "number" && Number.isFinite(snap.yearStart))) setYearStart(snap.yearStart);
    if (snap.yearEnd === "" || (typeof snap.yearEnd === "number" && Number.isFinite(snap.yearEnd))) setYearEnd(snap.yearEnd);
    if (typeof snap.stride === "number" && Number.isFinite(snap.stride) && snap.stride >= 1) setStride(Math.trunc(snap.stride));
    if (typeof snap.showTrend === "boolean") setShowTrend(snap.showTrend);
    if (typeof snap.inputLat === "string") setInputLat(snap.inputLat);
    if (typeof snap.inputLon === "string") setInputLon(snap.inputLon);
    if (snap.panelRect && Number.isFinite(snap.panelRect.x) && Number.isFinite(snap.panelRect.y)) {
      userMovedRef.current = Boolean(snap.userMoved ?? true);
      setPanelRect({ ...snap.panelRect });
    }
    if (Array.isArray(snap.stations)) {
      const validStations = snap.stations.filter(
        (st: any) => st && typeof st.id === "string" && Array.isArray(st.values) && Array.isArray(st.xValues)
      ) as TimeSeriesStation[];
      setStations(validStations);
      colorCursorRef.current = validStations.length;
      setFocusedStationId(
        typeof snap.focusedStationId === "string"
          ? snap.focusedStationId
          : validStations[validStations.length - 1]?.id ?? null
      );
      setParamsDirty(false);
      setErr(null);
    }
  }, [restoredWorkspaceUI]);

  const resolveBackendDepthIdx = useCallback(
    (localIdx: number): number | null => {
      if (cap.depthLen < 2) return null;
      const maxLocal = fullDepthArray.length > 0 ? fullDepthArray.length - 1 : cap.depthLen - 1;
      const clampedLocal = Math.max(0, Math.min(maxLocal, Math.floor(localIdx)));
      return Math.max(0, Math.min(cap.depthLen - 1, depthSliceOffset + clampedLocal));
    },
    [cap.depthLen, fullDepthArray.length, depthSliceOffset]
  );

  const conv = (v: number) => applyDisplayUnitConversion(v, unitConversion, { isDelta: false, isPercent: false });
  const convDelta = (v: number) => applyDisplayUnitConversion(v, unitConversion, { isDelta: true, isPercent: false });
  const dispUnit = formatDisplayUnit(stations[0]?.unit || units[0], unitConversion, { isDelta: false, isPercent: false });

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

  const extractAt = useCallback(
    async (lat: number, lon: number, overrideDepth?: number) => {
      if (!variable || !cap.hasTimeSeries) return;
      if (!rawYArray?.length || !xArray?.length) return;
      const reqId = ++reqIdRef.current;
      if (!usePlotStore.getState().selectTS) {
        prepareCleanToolMode("series");
        setSelectTS(true);
      }
      setErr(null);
      setParamsDirty(false);

      let qLon = lon;
      if (xArray.length >= 2) {
        const xMin = Number(xArray[0]);
        const xMax = Number(xArray[xArray.length - 1]);
        if (xMin >= -1 && xMax > 180 && qLon < 0) qLon += 360;
        else if (xMin < 0 && xMax <= 181 && qLon > 180) qLon -= 360;
      }
      const li = nearestIdx(rawYArray, lat);
      const lo = nearestIdx(xArray, qLon);
      const useDepth = resolveBackendDepthIdx(overrideDepth ?? depthIdx);

      // Fast path 1: Active 3D in-memory array IS the time dimension (guard against stale CacheStore under Gear-1/1.5)
      if (cap.isTimeActiveZ && !(multiFileInfo && multiFileInfo.fileCount > 1)) {
        const hasNativePointTs = Boolean(ncModule?.getPointTimeSeries);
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
        if (memFresh || !hasNativePointTs) {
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
            if (rawArr && rawArr.length >= nz * ny * nx && nz >= 2 && ny > 0 && nx > 0) {
            const psNow = usePlotStore.getState();
            const rawScaling =
              psNow.origFieldMeta?.scaling ??
              psNow.diffMeta?.origScaling ??
              useAnalysisStore.getState().originalScalingFactor ??
              (scalingFactors[0] ?? 0);
            const sf = Math.pow(10, rawScaling);
            const alignedY = alignCoordToLength(rawYArray, ny);
            const alignedX = alignCoordToLength(xArray, nx, true);
            const memLi = Math.max(0, Math.min(ny - 1, nearestIdx(alignedY, lat)));
            const memLo = Math.max(0, Math.min(nx - 1, nearestIdx(alignedX, qLon)));
            const tDimIdx = cap.timeDimIdx >= 0 ? cap.timeDimIdx : zIdx;
            const rawTArr = tDimIdx === zIdx && zArray?.length ? zArray : (dimArrays[tDimIdx] ?? []);
            const alignedT = alignCoordToLength(rawTArr, nz);
            const tUnit = dimUnits[tDimIdx] ?? "";
            const tName = dimNames[tDimIdx];
            const tCal =
              getTimeCalendarFromMeta(zMeta as Record<string, any> | undefined, tName) ??
              getTimeCalendarFromMeta(multiFileInfo as Record<string, any> | null, tName);
            const decoded = tUnit.toLowerCase().includes("since") ? decodeCFTime(alignedT, tUnit, tCal) : null;
            const stride2d = ny * nx;
            const labels: string[] = [];
            const xValues: number[] = [];
            const values: (number | null)[] = [];
            const vx: number[] = [];
            const vy: number[] = [];
            for (let t = 0; t < nz; t++) {
              const rawV = Number(rawArr[t * stride2d + memLi * nx + memLo]);
              const phys = Number.isFinite(rawV) ? rawV * sf : null;
              const lbl = decoded?.[t]?.label ?? (Number.isFinite(alignedT[t]) ? String(Number(alignedT[t]).toFixed(1)) : `#${t + 1}`);
              const xv = decoded?.[t]?.yearFrac ?? Number(alignedT[t] ?? t);
              labels.push(lbl);
              xValues.push(xv);
              values.push(phys);
              if (phys !== null) {
                vx.push(xv);
                vy.push(phys);
              }
            }
            if (vx.length < 2) {
              setErr(zh ? "该像元为陆地或有效时间步不足" : "Land / insufficient valid timesteps at this cell");
              return;
            }
            const ols = vx.length >= 4 ? computeOLS(vx, vy) : null;
            const trend = ols
              ? {
                  slopePerYear: ols.slope,
                  slopePerDecade: ols.slope * 10,
                  intercept: ols.intercept,
                  r2: ols.r2,
                  pValue: ols.pValue,
                  n: vx.length,
                }
              : null;
            const latReal = Number(alignedY[memLi] ?? lat);
            const lonReal = Number(alignedX[memLo] ?? lon);
            const id = `pt_${latReal.toFixed(2)}_${lonReal.toFixed(2)}_d-1`;
            setInputLat(latReal.toFixed(2));
            setInputLon(lonReal.toFixed(2));
            setFocusedStationId(id);
            setStations((prev) => {
              const existing = prev.find((s) => s.id === id);
              const color = existing?.color ?? STATION_COLORS[colorCursorRef.current++ % STATION_COLORS.length];
              const nextItem: TimeSeriesStation = {
                id,
                kind: "point",
                label: fmtCoord(latReal, lonReal, borderCompatible),
                color,
                lat: latReal,
                lon: lonReal,
                depth: null,
                depthUnit: "",
                unit: units[0] || "",
                labels,
                xValues,
                values,
                trend,
              };
              const rest = prev.filter((s) => s.id !== id);
              return [...rest.slice(-5), nextItem];
            });
            return;
            }
          } catch {
            // Fall through to native backend if available
          }
        }
      }

      // Path 2: Native NetCDF backend
      if (!ncModule?.getPointTimeSeries) {
        setErr(zh ? "当前数据源不支持跨文件/四维时间序列提取" : "Backend time series extraction unavailable for this source.");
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
        const res = await ncModule.getPointTimeSeries({
          variable,
          latIdx: nativeLatIdx,
          lonIdx: nativeLonIdx,
          depthIdx: useDepth,
          yearStart: typeof yearStart === "number" && Number.isFinite(yearStart) ? yearStart : null,
          yearEnd: typeof yearEnd === "number" && Number.isFinite(yearEnd) ? yearEnd : null,
          stride,
        });
        if (reqId !== reqIdRef.current) return;
        if (res.validCount < 2) {
          setErr(zh ? "该格点为陆地或有效时间步不足" : "Land / insufficient valid timesteps at this cell");
          return;
        }
        const id = `pt_${res.lat.toFixed(2)}_${res.lon.toFixed(2)}_d${useDepth ?? -1}`;
        setInputLat(res.lat.toFixed(2));
        setInputLon(res.lon.toFixed(2));
        setFocusedStationId(id);
        setStations((prev) => {
          const existing = prev.find((s) => s.id === id);
          const color = existing?.color ?? STATION_COLORS[colorCursorRef.current++ % STATION_COLORS.length];
          const nextItem: TimeSeriesStation = {
            id,
            kind: "point",
            label: fmtCoord(res.lat, res.lon, borderCompatible),
            color,
            lat: res.lat,
            lon: res.lon,
            depth: res.depth,
            depthUnit: res.depthUnit || depthUnit,
            unit: res.unit || units[0] || "",
            labels: res.labels,
            xValues: res.xValues,
            values: res.values,
            trend: res.trend,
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
      depthIdx,
      multiFileInfo,
      dataShape,
      scalingFactors,
      dimArrays,
      dimUnits,
      dimNames,
      zMeta,
      zIdx,
      yIdx,
      xIdx,
      zArray,
      ySlice,
      xSlice,
      units,
      ncModule,
      yearStart,
      yearEnd,
      stride,
      depthUnit,
      borderCompatible,
      resolveBackendDepthIdx,
      setSelectTS,
      zh,
    ]
  );

  const extractRegion = useCallback(
    async (
      targetMode: "global" | "basin" | "bbox",
      opts?: { basinId?: number; bbox?: [number, number, number, number]; depthIdx?: number }
    ) => {
      if (!variable || !cap.hasTimeSeries) return;
      if (!rawYArray?.length || !xArray?.length) return;

      const useBasin = opts?.basinId ?? basinId;
      let useBbox: [number, number, number, number] | undefined = opts?.bbox;
      if (targetMode === "bbox" && !useBbox) {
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

      const reqId = ++reqIdRef.current;
      if (!usePlotStore.getState().selectTS) {
        prepareCleanToolMode("series");
        setSelectTS(true);
      }
      setErr(null);
      setParamsDirty(false);

      const useDepth = resolveBackendDepthIdx(opts?.depthIdx ?? depthIdx);
      const yS = typeof yearStart === "number" && Number.isFinite(yearStart) ? yearStart : null;
      const yE = typeof yearEnd === "number" && Number.isFinite(yearEnd) ? yearEnd : null;

      const makeLabel = (fallback?: string) => {
        if (targetMode === "global") return zh ? "全球均值" : "Global Mean";
        if (targetMode === "basin") {
          const b = BASIN_BY_ID[useBasin];
          return b ? (zh ? b.nameZh : b.nameEn) : fallback || `Basin ${useBasin}`;
        }
        if (useBbox) return formatBboxShortLabel(useBbox, zh);
        return fallback || (zh ? "自定义区域" : "Region Box");
      };

      const makeId = () => {
        if (targetMode === "global") return `global_d${useDepth ?? -1}`;
        if (targetMode === "basin") return `basin_${useBasin}_d${useDepth ?? -1}`;
        const bb = useBbox ?? [0, 0, 0, 0];
        return `bbox_${bb.map((n) => n.toFixed(1)).join("_")}_d${useDepth ?? -1}`;
      };

      // Path 1: Single-file in-memory 3D (time, lat, lon) — guard against stale CacheStore under Gear-1/1.5
      if (cap.isTimeActiveZ && !(multiFileInfo && multiFileInfo.fileCount > 1)) {
        const hasNativeRegionTs = Boolean(
          ncModule && (ncModule as any).isNative !== false && typeof (ncModule as any).getRegionTimeSeries === "function"
        );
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
        if (memFresh || !hasNativeRegionTs) {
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
            if (rawArr && rawArr.length >= nz * ny * nx && nz >= 2 && ny > 0 && nx > 0) {
            const psNow = usePlotStore.getState();
            const rawScaling =
              psNow.origFieldMeta?.scaling ??
              psNow.diffMeta?.origScaling ??
              useAnalysisStore.getState().originalScalingFactor ??
              (scalingFactors[0] ?? 0);
            const sf = Math.pow(10, rawScaling);
            const tDimIdx = cap.timeDimIdx >= 0 ? cap.timeDimIdx : zIdx;
            const tArr = tDimIdx === zIdx && zArray?.length ? zArray : (dimArrays[tDimIdx] ?? []);
            const tUnit = dimUnits[tDimIdx] ?? "";
            const tName = dimNames[tDimIdx];
            const tCal =
              getTimeCalendarFromMeta(zMeta as Record<string, any> | undefined, tName) ??
              getTimeCalendarFromMeta(multiFileInfo as Record<string, any> | null, tName);
            const res = computeInMemoryRegionTimeSeries({
              rawArr,
              shape: [nz, ny, nx],
              rawYArray,
              xArray,
              timeArray: tArr,
              timeUnit: tUnit,
              timeCalendar: tCal,
              scaleFactor: sf,
              mode: targetMode,
              basinId: useBasin,
              bbox: useBbox,
              yearStart: yS,
              yearEnd: yE,
              stride,
              zh,
            });
            if (res.validCount < 2) {
              setErr(zh ? "所选区域无足够有效海洋格点或时间步" : "Insufficient valid ocean cells or timesteps in region");
              return;
            }
            const id = makeId();
            setFocusedStationId(id);
            setStations((prev) => {
              const existing = prev.find((s) => s.id === id);
              const color = existing?.color ?? STATION_COLORS[colorCursorRef.current++ % STATION_COLORS.length];
              const nextItem: TimeSeriesStation = {
                id,
                kind: targetMode,
                label: makeLabel(res.label),
                color,
                basinId: targetMode === "basin" ? useBasin : undefined,
                bbox: useBbox,
                cellCount: res.cellCount,
                depth: null,
                depthUnit: "",
                unit: units[0] || "",
                labels: res.labels,
                xValues: res.xValues,
                values: res.values,
                trend: res.trend,
              };
              const rest = prev.filter((s) => s.id !== id);
              return [...rest.slice(-5), nextItem];
            });
            return;
            }
          } catch {
            // Fall through to native backend if available
          }
        }
      }

      // Path 2: Native NetCDF backend getRegionTimeSeries
      const getRegionTS = (ncModule as any)?.getRegionTimeSeries as
        | ((p: RegionTimeSeriesParams) => Promise<RegionTimeSeriesResult>)
        | undefined;
      if (typeof getRegionTS !== "function") {
        setErr(zh ? "当前数据源不支持跨文件/四维区域均值时间序列" : "Backend region time series unavailable for this source.");
        return;
      }
      setBusy(true);
      try {
        const res = await getRegionTS.call(ncModule, {
          variable,
          mode: targetMode,
          basinId: targetMode === "basin" ? useBasin : undefined,
          bbox: targetMode === "bbox" ? useBbox : undefined,
          depthIdx: useDepth,
          yearStart: yS,
          yearEnd: yE,
          stride,
        });
        if (reqId !== reqIdRef.current) return;
        if (res.validCount < 2) {
          setErr(zh ? "所选区域无足够有效海洋格点或时间步" : "Insufficient valid ocean cells or timesteps in region");
          return;
        }
        const id = makeId();
        setFocusedStationId(id);
        setStations((prev) => {
          const existing = prev.find((s) => s.id === id);
          const color = existing?.color ?? STATION_COLORS[colorCursorRef.current++ % STATION_COLORS.length];
          const nextItem: TimeSeriesStation = {
            id,
            kind: targetMode,
            label: makeLabel(res.label),
            color,
            basinId: targetMode === "basin" ? useBasin : undefined,
            bbox: useBbox,
            cellCount: res.cellCount,
            depth: res.depth,
            depthUnit: res.depthUnit || depthUnit,
            unit: res.unit || units[0] || "",
            labels: res.labels,
            xValues: res.xValues,
            values: res.values,
            trend: res.trend,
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
      basinId,
      bboxLatMin,
      bboxLatMax,
      bboxLonMin,
      bboxLonMax,
      depthIdx,
      yearStart,
      yearEnd,
      stride,
      multiFileInfo,
      dataShape,
      scalingFactors,
      dimArrays,
      dimUnits,
      dimNames,
      zMeta,
      zIdx,
      zArray,
      units,
      ncModule,
      depthUnit,
      resolveBackendDepthIdx,
      setCustomRegionBox,
      setSelectTS,
      zh,
    ]
  );

  // Listen for map/globe/volume/PointProbe time-series pick events
  const extractRef = useRef(extractAt);
  extractRef.current = extractAt;
  const extractRegionRef = useRef(extractRegion);
  extractRegionRef.current = extractRegion;

  useEffect(() => {
    const onPick = (ev: Event) => {
      const detail = (ev as CustomEvent<{ lat: number; lon: number; depthIdx?: number; force?: boolean }>).detail;
      if (!detail || !Number.isFinite(detail.lat) || !Number.isFinite(detail.lon)) return;
      // When drawer is already open and user explicitly paused map picking, ignore clicks unless forced
      if (selectTSRef.current && !pickActiveRef.current && !detail.force) return;
      setMode("point");
      setInputLat(detail.lat.toFixed(2));
      setInputLon(detail.lon.toFixed(2));
      void extractRef.current(detail.lat, detail.lon, detail.depthIdx);
    };
    const onBoxDrawn = (ev: Event) => {
      const box = parseRegionBoxDetail((ev as CustomEvent<any>).detail);
      if (!box) return;
      setBboxLatMin(String(box.latMin));
      setBboxLatMax(String(box.latMax));
      setBboxLonMin(String(box.lonMin));
      setBboxLonMax(String(box.lonMax));
      setCustomRegionBox(box);
      setParamsDirty(true);
      setErr(null);
      if (awaitingBoxDrawRef.current) {
        awaitingBoxDrawRef.current = false;
        setMode("bbox");
        if (!usePlotStore.getState().selectTS) {
          prepareCleanToolMode("series");
          setSelectTS(true);
        }
      }
    };
    const onOpenTS = (ev: Event) => {
      const detail = (ev as CustomEvent<OpenTimeSeriesDetail>).detail ?? {};
      awaitingBoxDrawRef.current = false;
      if (!usePlotStore.getState().selectTS) {
        prepareCleanToolMode("series");
        setSelectTS(true);
      }
      setErr(null);

      let targetMode: TSMode | null = null;
      if (detail.mode === "basin" && detail.basinId === 0) {
        targetMode = "global";
      } else if (detail.mode === "point" || detail.mode === "global" || detail.mode === "basin" || detail.mode === "bbox") {
        targetMode = detail.mode;
      } else if (detail.bbox) {
        targetMode = "bbox";
      } else if (typeof detail.basinId === "number") {
        targetMode = detail.basinId === 0 ? "global" : "basin";
      } else if (Number.isFinite(detail.lat) && Number.isFinite(detail.lon)) {
        targetMode = "point";
      }

      if (typeof detail.depthIdx === "number" && Number.isFinite(detail.depthIdx)) {
        setDepthIdx(detail.depthIdx);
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

      if (targetMode) {
        setMode(targetMode);
      }

      if (targetMode === "point" && Number.isFinite(detail.lat) && Number.isFinite(detail.lon)) {
        setInputLat(Number(detail.lat).toFixed(2));
        setInputLon(Number(detail.lon).toFixed(2));
        if (detail.autoExtract) {
          void extractRef.current(Number(detail.lat), Number(detail.lon), detail.depthIdx);
        } else {
          setParamsDirty(true);
        }
        return;
      }

      const shouldAutoExtract =
        detail.autoExtract === true ||
        (detail.autoExtract !== false &&
          (targetMode === "global" || targetMode === "basin" || targetMode === "bbox"));

      if (shouldAutoExtract && (targetMode === "global" || targetMode === "basin" || targetMode === "bbox")) {
        void extractRegionRef.current(targetMode, {
          basinId: targetMode === "basin" ? detail.basinId : undefined,
          bbox:
            targetMode === "bbox" && parsedBox
              ? [parsedBox.latMin, parsedBox.latMax, parsedBox.lonMin, parsedBox.lonMax]
              : undefined,
          depthIdx: detail.depthIdx,
        });
      } else {
        setParamsDirty(true);
      }
    };
    window.addEventListener("pelagic:pick-timeseries", onPick);
    window.addEventListener("pelagic:region-box-drawn", onBoxDrawn);
    window.addEventListener("pelagic:open-timeseries", onOpenTS);
    return () => {
      window.removeEventListener("pelagic:pick-timeseries", onPick);
      window.removeEventListener("pelagic:region-box-drawn", onBoxDrawn);
      window.removeEventListener("pelagic:open-timeseries", onOpenTS);
    };
  }, [setCustomRegionBox, setSelectTS]);

  if (!plotOn || !cap.hasTimeSeries || !selectTS) return null;

  const rect = panelRect ?? computeDefaultTimeSeriesLayout(typeof window !== "undefined" ? window.innerWidth : 1440, typeof window !== "undefined" ? window.innerHeight : 900);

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
    const x = Math.max(8, Math.min(vw - Math.min(rect.w, 220), dragRef.current.ox + (e.clientX - dragRef.current.sx)));
    const y = Math.max(36, Math.min(vh - 100, dragRef.current.oy + (e.clientY - dragRef.current.sy)));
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
    const minW = 400;
    const minH = 260;
    const maxW = Math.max(minW, Math.floor(vw * 0.94));
    const maxH = Math.max(minH, Math.floor(vh * 0.82));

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
    if (mode === "point") {
      const la = Number(inputLat);
      const lo = Number(inputLon);
      if (!Number.isFinite(la) || !Number.isFinite(lo)) {
        setErr(zh ? "请输入有效的经纬度数值" : "Enter valid lat/lon numbers");
        return;
      }
      void extractAt(la, lo);
    } else {
      void extractRegion(mode);
    }
  };

  const handleClose = () => {
    awaitingBoxDrawRef.current = false;
    setSelectTS(false);
  };

  // Responsive SVG dimensions synced 1:1 with container pixels (zero text stretching!)
  const W = Math.max(300, chartSize.w);
  const H = Math.max(128, chartSize.h);
  const pL = 56;
  const pR = 16;
  const pT = 14;
  const pB = 34;
  const plotW = Math.max(120, W - pL - pR);
  const plotH = Math.max(60, H - pT - pB);

  let yMin0 = Infinity;
  let yMax0 = -Infinity;
  let xMin = Infinity;
  let xMax = -Infinity;
  for (const st of stations) {
    for (let i = 0; i < st.values.length; i++) {
      const v = st.values[i];
      if (v !== null && Number.isFinite(v)) {
        const cv = conv(v);
        if (cv < yMin0) yMin0 = cv;
        if (cv > yMax0) yMax0 = cv;
      }
      const xv = st.xValues[i];
      if (Number.isFinite(xv)) {
        if (xv < xMin) xMin = xv;
        if (xv > xMax) xMax = xv;
      }
    }
  }
  if (!Number.isFinite(yMin0)) {
    yMin0 = 0;
    yMax0 = 1;
  }
  if (yMax0 === yMin0) {
    yMin0 -= 0.5;
    yMax0 += 0.5;
  }
  const yPad = (yMax0 - yMin0) * 0.08;
  const yMin = yMin0 - yPad;
  const yMax = yMax0 + yPad;
  if (!Number.isFinite(xMin) || !Number.isFinite(xMax) || xMax === xMin) {
    xMin = 0;
    xMax = 1;
  }
  const xSpan = xMax - xMin || 1;
  const toX = (x: number) => pL + ((x - xMin) / xSpan) * plotW;
  const toY = (y: number) => pT + (1 - (y - yMin) / (yMax - yMin || 1)) * plotH;

  const refSt = stations.find((s) => s.id === focusedStationId) ?? stations[stations.length - 1];
  const nLabels = refSt?.labels.length ?? 0;
  const xTickCount = Math.max(3, Math.min(8, Math.floor(plotW / 78)));
  const xTickIndices = (() => {
    if (nLabels <= 1) return nLabels === 1 ? [0] : [];
    const targetTicks = Math.min(xTickCount, nLabels);
    const set = new Set<number>([0, nLabels - 1]);
    for (let k = 1; k < targetTicks - 1; k++) {
      set.add(Math.round((k / (targetTicks - 1)) * (nLabels - 1)));
    }
    return Array.from(set).sort((a, b) => a - b);
  })();

  const yTickCount = Math.max(3, Math.min(6, Math.floor(plotH / 34)));
  const yTickFracs = Array.from({ length: yTickCount }, (_, i) => i / Math.max(1, yTickCount - 1));

  const activeStats = (() => {
    if (!refSt) return null;
    const rawStats = computeTimeSeriesStats(refSt.values);
    if (!rawStats) return null;
    const cMin = conv(rawStats.min);
    const cMax = conv(rawStats.max);
    return {
      mean: conv(rawStats.mean),
      std: Math.abs(convDelta(rawStats.std)),
      min: Math.min(cMin, cMax),
      max: Math.max(cMin, cMax),
      n: rawStats.n,
    };
  })();

  // Clamped hover tooltip coordinates (never clipped outside SVG!)
  const hoverXVal = hoverIdx !== null && refSt ? refSt.xValues[hoverIdx] : undefined;
  const hoverPixelX = hoverXVal !== undefined ? toX(hoverXVal) : 0;
  const estTipW = Math.min(W - 16, 208);
  const tipLeft =
    hoverPixelX + 12 + estTipW <= W - 6
      ? Math.max(6, hoverPixelX + 12)
      : Math.max(6, Math.min(W - estTipW - 6, hoverPixelX - estTipW - 12));

  const handleExportCsv = () => {
    if (!stations.length) return;
    const base = stations[0];
    if (stations.length === 1) {
      const tag = base.label.replace(/[^a-zA-Z0-9._-]+/g, "_");
      exportSeriesToCsv(
        `${variable ?? "var"}_timeseries_${tag}.csv`,
        "time",
        `${variable ?? "value"}${dispUnit ? `_${dispUnit}` : ""}`,
        base.labels,
        base.values.map((v) => (v === null ? NaN : conv(v)))
      );
    } else {
      const header = [
        csvSafeCell("time"),
        ...stations.map((s) => csvSafeCell(`${variable ?? "value"}_${s.label.replace(/[,\s]+/g, "_")}`)),
      ].join(",");
      const rows = [header];
      // Build sorted UNION of all timestamps across all curves (leaving empty cells where a curve lacks a timestamp)
      const allEntries: { x: number; label: string }[] = [];
      for (const s of stations) {
        const len = Math.min(s.labels.length, s.xValues.length);
        for (let i = 0; i < len; i++) {
          const x = s.xValues[i];
          if (Number.isFinite(x)) {
            allEntries.push({ x, label: String(s.labels[i] ?? x) });
          }
        }
      }
      allEntries.sort((a, b) => a.x - b.x);
      const unionAxis: { x: number; label: string }[] = [];
      const DEDUP_EPS = 1e-6;
      for (const entry of allEntries) {
        const prev = unionAxis[unionAxis.length - 1];
        if (!prev || Math.abs(entry.x - prev.x) > DEDUP_EPS) {
          unionAxis.push(entry);
        }
      }
      const MATCH_TOL = 1e-5;
      for (const pt of unionAxis) {
        const vals = stations.map((s) => {
          const idx = findNearestIndexByX(s.xValues, pt.x);
          if (idx < 0 || !Number.isFinite(s.xValues[idx]) || Math.abs(s.xValues[idx] - pt.x) > MATCH_TOL) {
            return "";
          }
          const v = s.values[idx];
          return v !== null && Number.isFinite(v) ? csvSafeCell(String(conv(v))) : "";
        });
        rows.push([csvSafeCell(pt.label), ...vals].join(","));
      }
      const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${variable ?? "var"}_timeseries_multi.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    showToast(zh ? "已导出时间序列 CSV" : "Exported time series CSV", "success");
  };

  return (
    <div
      ref={panelRef}
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
      className="fixed z-[66] flex flex-col rounded-2xl border border-border/75 bg-popover/92 backdrop-blur-2xl text-popover-foreground shadow-2xl overflow-hidden text-xs select-none"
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
          <TrendingUp className="size-3.5 text-sky-500 shrink-0" />
          <span className="font-semibold text-[11.5px] truncate">{zh ? "时间序列" : "Time Series"}</span>
          {variable && (
            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-muted/80 text-muted-foreground truncate">
              {variable}
              {dispUnit ? ` [${dispUnit}]` : ""}
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {stations.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => setShowTrend((v) => !v)}
                className={`h-5 px-1.5 rounded border text-[10px] font-medium cursor-pointer transition-colors ${
                  showTrend
                    ? "border-orange-500/45 bg-orange-500/15 text-orange-700 dark:text-orange-400"
                    : "border-border/70 text-muted-foreground hover:text-foreground"
                }`}
              >
                {zh ? "趋势线" : "Trend"}
              </button>
              <Button variant="ghost" size="sm" className="h-5 px-1.5 text-[10px] gap-0.5 cursor-pointer" onClick={handleExportCsv}>
                <Download className="size-2.5" />
                CSV
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-5 px-1.5 text-[10px] gap-0.5 cursor-pointer"
                onClick={() => {
                  exportSvgAsPng(svgRef.current, `${variable ?? "var"}_timeseries.png`);
                  showToast(zh ? "已导出时间序列 PNG" : "Exported time series PNG", "success");
                }}
              >
                <ImageIcon className="size-2.5" />
                PNG
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-5 w-5 rounded text-muted-foreground hover:text-rose-500 cursor-pointer"
                title={zh ? "清空曲线" : "Clear curves"}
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

      {/* Mode segmented selector + Depth / Year / Stride controls */}
      <div className="shrink-0 px-3 py-1.5 border-b border-border/45 bg-muted/10 space-y-1.5 text-[10.5px]">
        <div className="flex flex-wrap items-center gap-1.5">
          {/* 4-way mode bar */}
          <div className="inline-flex items-center rounded-lg border border-border/65 bg-background/70 p-0.5 gap-0.5">
            {(
              [
                { id: "point", zh: "单点", en: "Point", Icon: MapPin },
                { id: "global", zh: "全球均值", en: "Global", Icon: Globe },
                { id: "basin", zh: "海盆均值", en: "Basin", Icon: Waves },
                { id: "bbox", zh: "自定义区域", en: "Region", Icon: SquareDashed },
              ] as const
            ).map(({ id, zh: lZh, en: lEn, Icon }) => {
              const active = mode === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setMode(id);
                    setErr(null);
                    setParamsDirty(true);
                  }}
                  className={`inline-flex items-center gap-1 h-5 px-1.5 rounded-md text-[10px] font-medium cursor-pointer transition-colors ${
                    active
                      ? "bg-sky-500/20 text-sky-700 dark:text-sky-300 shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Icon className="size-2.5 shrink-0" />
                  <span>{zh ? lZh : lEn}</span>
                </button>
              );
            })}
          </div>

          {/* Depth selector — NEVER auto-extracts on change */}
          {fullDepthArray.length > 0 && (
            <label className="inline-flex items-center gap-1">
              <span className="text-muted-foreground">{zh ? "深度" : "Depth"}</span>
              <select
                aria-label={zh ? "深度层" : "Depth level"}
                value={depthIdx}
                onChange={(e) => {
                  setDepthIdx(Number(e.target.value));
                  setParamsDirty(true);
                }}
                className="h-5 max-w-[120px] rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              >
                {fullDepthArray.map((dv, i) => (
                  <option key={i} value={i}>
                    #{depthSliceOffset + i + 1} · {Number(dv).toFixed(1)} {shortDepthUnit(depthUnit)}
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* Multi-file year range & stride */}
          {multiFileInfo && multiFileInfo.fileCount > 1 && (
            <div className="inline-flex items-center gap-1 ml-auto">
              <input
                type="number"
                aria-label={zh ? "起始年份" : "Start year"}
                value={yearStart}
                onChange={(e) => {
                  setYearStart(e.target.value === "" ? "" : Number(e.target.value));
                  setParamsDirty(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleTriggerExtract();
                }}
                className="h-5 w-12 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              />
              <span className="text-muted-foreground">–</span>
              <input
                type="number"
                aria-label={zh ? "结束年份" : "End year"}
                value={yearEnd}
                onChange={(e) => {
                  setYearEnd(e.target.value === "" ? "" : Number(e.target.value));
                  setParamsDirty(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleTriggerExtract();
                }}
                className="h-5 w-12 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              />
              <select
                aria-label={zh ? "采样步长" : "Stride"}
                value={stride}
                onChange={(e) => {
                  setStride(Number(e.target.value));
                  setParamsDirty(true);
                }}
                className="h-5 rounded border border-border bg-background px-1 font-mono text-[10px]"
              >
                {multiFileInfo.cadence === "annual" ? (
                  <>
                    <option value={1}>{zh ? "逐年" : "1yr"}</option>
                    <option value={2}>{zh ? "2年" : "2yr"}</option>
                    <option value={5}>{zh ? "5年" : "5yr"}</option>
                  </>
                ) : multiFileInfo.cadence === "daily" ? (
                  <>
                    <option value={1}>{zh ? "逐日" : "1d"}</option>
                    <option value={5}>{zh ? "5日" : "5d"}</option>
                    <option value={10}>{zh ? "10日" : "10d"}</option>
                    <option value={30}>{zh ? "30日" : "30d"}</option>
                  </>
                ) : multiFileInfo.cadence === "irregular" ? (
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
            </div>
          )}
        </div>

        {/* Mode-specific action row */}
        {mode === "point" && (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setActivePickTarget(pickActive ? null : "timeseries")}
              title={
                pickActive
                  ? zh
                    ? "图上选点已开启：点击地图/球面/体渲染即采样，再次点击可暂停"
                    : "Map picking active: click plot to sample; click again to pause"
                  : zh
                    ? "图上选点已暂停：点击开启地图点选"
                    : "Map picking paused: click to enable map picking"
              }
              className={`inline-flex items-center gap-1 h-5.5 px-2 rounded-md border text-[10px] font-medium cursor-pointer transition-colors ${
                pickActive
                  ? "border-sky-500/50 bg-sky-500/15 text-sky-700 dark:text-sky-300"
                  : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground"
              }`}
            >
              <Crosshair className="size-3 shrink-0" />
              <span>{zh ? "图上选点" : "Pick"}</span>
            </button>
            <span className="text-muted-foreground">{zh ? "纬" : "Lat"}</span>
            <input
              type="text"
              value={inputLat}
              placeholder="0.0"
              onChange={(e) => {
                setInputLat(e.target.value);
                setParamsDirty(true);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleTriggerExtract();
              }}
              className="h-5.5 w-14 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10.5px]"
            />
            <span className="text-muted-foreground">{zh ? "经" : "Lon"}</span>
            <input
              type="text"
              value={inputLon}
              placeholder="-150.0"
              onChange={(e) => {
                setInputLon(e.target.value);
                setParamsDirty(true);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleTriggerExtract();
              }}
              className="h-5.5 w-14 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10.5px]"
            />
            <Button
              size="sm"
              disabled={busy}
              onClick={handleTriggerExtract}
              className={`h-5.5 px-2.5 text-[10.5px] gap-1 ml-auto cursor-pointer ${
                paramsDirty && stations.length > 0 ? "ring-1 ring-amber-400/70" : ""
              }`}
            >
              {busy && <Loader2 className="size-3 animate-spin" />}
              {zh ? "提取" : "Extract"}
              {paramsDirty && stations.length > 0 && <span className="size-1.5 rounded-full bg-amber-300" />}
            </Button>
          </div>
        )}

        {mode === "global" && (
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-muted-foreground truncate">
              {zh ? "按 cos(lat) 面积加权计算全球海洋均值演化" : "cos(lat) area-weighted global ocean mean time series"}
            </span>
            <Button
              size="sm"
              disabled={busy}
              onClick={handleTriggerExtract}
              className={`h-5.5 px-2.5 text-[10.5px] gap-1 ml-auto shrink-0 cursor-pointer ${
                paramsDirty && stations.length > 0 ? "ring-1 ring-amber-400/70" : ""
              }`}
            >
              {busy && <Loader2 className="size-3 animate-spin" />}
              {zh ? "提取全球均值" : "Extract Global"}
              {paramsDirty && stations.length > 0 && <span className="size-1.5 rounded-full bg-amber-300" />}
            </Button>
          </div>
        )}

        {mode === "basin" && (
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground shrink-0">{zh ? "目标海盆" : "Basin"}</span>
            <select
              aria-label={zh ? "选择海盆" : "Select ocean basin"}
              value={basinId}
              onChange={(e) => {
                setBasinId(Number(e.target.value));
                setParamsDirty(true);
              }}
              className="h-5.5 flex-1 min-w-0 max-w-[200px] rounded border border-border bg-background px-1.5 text-[10.5px]"
            >
              {SELECTABLE_BASINS.map((b) => (
                <option key={b.id} value={b.id}>
                  {zh ? b.nameZh : b.nameEn}
                </option>
              ))}
            </select>
            <Button
              size="sm"
              disabled={busy}
              onClick={handleTriggerExtract}
              className={`h-5.5 px-2.5 text-[10.5px] gap-1 ml-auto shrink-0 cursor-pointer ${
                paramsDirty && stations.length > 0 ? "ring-1 ring-amber-400/70" : ""
              }`}
            >
              {busy && <Loader2 className="size-3 animate-spin" />}
              {zh ? "提取海盆" : "Extract"}
              {paramsDirty && stations.length > 0 && <span className="size-1.5 rounded-full bg-amber-300" />}
            </Button>
          </div>
        )}

        {mode === "bbox" && (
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
                    setParamsDirty(true);
                    setErr(null);
                  }}
                  className="h-5 px-1.5 rounded border border-border/60 bg-background/70 hover:bg-muted text-[9.5px] cursor-pointer"
                >
                  {zh ? pr.zh : pr.en}
                </button>
              ))}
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
                  setParamsDirty(true);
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
                  setParamsDirty(true);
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
                  setParamsDirty(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleTriggerExtract();
                }}
                className="h-5.5 w-12 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              />
              <span className="text-muted-foreground">{zh ? "东" : "E"}</span>
              <input
                type="text"
                aria-label={zh ? "东经" : "East longitude"}
                value={bboxLonMax}
                onChange={(e) => {
                  setBboxLonMax(e.target.value);
                  syncBboxToStore(bboxLatMin, bboxLatMax, bboxLonMin, e.target.value);
                  setParamsDirty(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleTriggerExtract();
                }}
                className="h-5.5 w-12 rounded border border-border bg-background px-1 font-mono tabular-nums text-[10px]"
              />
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
                className={`inline-flex items-center gap-1 h-5.5 px-2 rounded-md border text-[10px] font-medium cursor-pointer transition-colors ${
                  boxDrawMode
                    ? "border-sky-500/55 bg-sky-500/18 text-sky-700 dark:text-sky-300"
                    : "border-border/70 bg-background/70 text-muted-foreground hover:text-foreground"
                }`}
              >
                <SquareDashed className="size-3 shrink-0" />
                <span>{zh ? "主图拉框" : "Draw Box"}</span>
              </button>
              <Button
                size="sm"
                disabled={busy}
                onClick={handleTriggerExtract}
                className={`h-5.5 px-2 text-[10px] gap-1 ml-auto cursor-pointer ${
                  paramsDirty && stations.length > 0 ? "ring-1 ring-amber-400/70" : ""
                }`}
              >
                {busy && <Loader2 className="size-3 animate-spin" />}
                {zh ? "提取区域" : "Extract"}
                {paramsDirty && stations.length > 0 && <span className="size-1.5 rounded-full bg-amber-300" />}
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Main flexible chart body */}
      <div className="flex-1 min-h-0 flex flex-col p-2.5 gap-1.5 overflow-hidden">
        {err && (
          <div className="shrink-0 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[10px] text-rose-700 dark:text-rose-400">
            {err}
          </div>
        )}

        <div ref={chartBoxRef} className="relative flex-1 min-h-[120px] w-full">
          {stations.length === 0 ? (
            <div className="h-full w-full rounded-xl border border-dashed border-border/70 bg-muted/20 flex flex-col items-center justify-center gap-1 text-center px-4 text-muted-foreground">
              {busy ? (
                <div className="inline-flex items-center gap-2 text-sky-600 dark:text-sky-400">
                  <Loader2 className="size-4 animate-spin" />
                  <span>{zh ? "正在提取时间序列…" : "Extracting time series…"}</span>
                </div>
              ) : (
                <>
                  <TrendingUp className="size-4 opacity-60 text-sky-500" />
                  <span className="text-[11px] font-medium text-foreground/85">
                    {mode === "point"
                      ? zh
                        ? "点击球面、平面地图或体渲染任意海域，或输入经纬度提取"
                        : "Click Sphere, Flat Map, or Volume — or enter lat/lon"
                      : zh
                        ? "点击右上角「提取」绘制面积加权区域演化曲线"
                        : "Click Extract to plot cos(lat) area-weighted evolution"}
                  </span>
                  <span className="text-[10px]">
                    {zh
                      ? `支持单点 / 全球 / 海盆 / 框选同图叠加对比 · ${cap.timeLen} 步`
                      : `Overlay points, global, basins & boxes together · ${cap.timeLen} steps`}
                  </span>
                </>
              )}
            </div>
          ) : (
            <>
              <svg
                ref={svgRef}
                data-chart="time-series"
                viewBox={`0 0 ${W} ${H}`}
                width={W}
                height={H}
                className="w-full h-full block rounded-xl border border-border/60 bg-background/70"
                onMouseMove={(e) => {
                  if (!refSt || refSt.xValues.length === 0) return;
                  const svgRect = e.currentTarget.getBoundingClientRect();
                  const frac = (((e.clientX - svgRect.left) / svgRect.width) * W - pL) / plotW;
                  if (frac < -0.02 || frac > 1.02) {
                    setHoverIdx(null);
                    return;
                  }
                  const targetX = xMin + Math.max(0, Math.min(1, frac)) * xSpan;
                  const best = findNearestIndexByX(refSt.xValues, targetX);
                  setHoverIdx(best >= 0 ? best : null);
                }}
                onMouseLeave={() => setHoverIdx(null)}
              >
                {/* Y-axis gridlines & labels */}
                {yTickFracs.map((f) => {
                  const y = pT + f * plotH;
                  const yv = yMax - f * (yMax - yMin);
                  return (
                    <g key={`y-${f}`}>
                      <line
                        x1={pL}
                        x2={pL + plotW}
                        y1={y}
                        y2={y}
                        stroke="currentColor"
                        strokeOpacity={0.12}
                        strokeDasharray={f === 1 ? undefined : "3 3"}
                      />
                      <text
                        x={pL - 6}
                        y={y + 3.5}
                        textAnchor="end"
                        fontSize={10}
                        fontWeight={500}
                        className="fill-foreground/85 font-mono"
                      >
                        {fmtVal(yv, 2)}
                      </text>
                    </g>
                  );
                })}

                {/* X-axis ticks & date labels */}
                {xTickIndices.map((idx) => {
                  const x = toX(refSt.xValues[idx]);
                  const lbl = refSt.labels[idx] ?? "";
                  const anchor = idx === 0 ? "start" : idx === nLabels - 1 ? "end" : "middle";
                  return (
                    <g key={`x-${idx}`}>
                      <line x1={x} x2={x} y1={pT} y2={pT + plotH} stroke="currentColor" strokeOpacity={0.08} />
                      <line x1={x} x2={x} y1={pT + plotH} y2={pT + plotH + 4} stroke="currentColor" strokeOpacity={0.45} />
                      <text
                        x={x}
                        y={pT + plotH + 15}
                        textAnchor={anchor}
                        fontSize={10}
                        fontWeight={500}
                        className="fill-foreground/85 font-mono"
                      >
                        {lbl}
                      </text>
                    </g>
                  );
                })}

                {/* Axes border lines */}
                <line x1={pL} x2={pL} y1={pT} y2={pT + plotH} stroke="currentColor" strokeOpacity={0.35} />
                <line x1={pL} x2={pL + plotW} y1={pT + plotH} y2={pT + plotH} stroke="currentColor" strokeOpacity={0.35} />

                {/* Axis Titles */}
                <text
                  x={12}
                  y={pT + plotH / 2}
                  textAnchor="middle"
                  fontSize={10}
                  fontWeight={600}
                  transform={`rotate(-90 12 ${pT + plotH / 2})`}
                  className="fill-foreground/90"
                >
                  {`${variable ?? ""}${dispUnit ? ` [${dispUnit}]` : ""}`}
                </text>
                <text
                  x={pL + plotW / 2}
                  y={H - 4}
                  textAnchor="middle"
                  fontSize={9.5}
                  fontWeight={600}
                  className="fill-foreground/75"
                >
                  {zh ? "时间 (Time)" : "Time"}
                </text>

                {/* Curves & optional OLS trend lines */}
                {stations.map((st) => {
                  let dPath = "";
                  let pen = false;
                  for (let i = 0; i < st.values.length; i++) {
                    const v = st.values[i];
                    if (v === null || !Number.isFinite(v)) {
                      pen = false;
                      continue;
                    }
                    dPath += `${pen ? "L" : "M"}${toX(st.xValues[i]).toFixed(1)},${toY(conv(v)).toFixed(1)}`;
                    pen = true;
                  }
                  const stSpanYr =
                    st.xValues.length >= 2 ? Math.abs(st.xValues[st.xValues.length - 1] - st.xValues[0]) : 0;
                  return (
                    <g key={st.id}>
                      <path d={dPath} fill="none" stroke={st.color} strokeWidth={1.9} strokeLinejoin="round" />
                      {st.values.length <= 28 &&
                        st.values.map((v, i) =>
                          v !== null && Number.isFinite(v) ? (
                            <circle key={i} cx={toX(st.xValues[i])} cy={toY(conv(v))} r={2.4} fill={st.color} />
                          ) : null
                        )}
                      {showTrend && st.trend && stSpanYr >= 2 && (
                        <line
                          x1={toX(st.xValues[0])}
                          y1={toY(conv(st.trend.intercept + st.trend.slopePerYear * st.xValues[0]))}
                          x2={toX(st.xValues[st.xValues.length - 1])}
                          y2={toY(conv(st.trend.intercept + st.trend.slopePerYear * st.xValues[st.xValues.length - 1]))}
                          stroke={st.color}
                          strokeOpacity={0.75}
                          strokeWidth={1.4}
                          strokeDasharray="5 4"
                        />
                      )}
                    </g>
                  );
                })}

                {/* Interactive hover crosshair */}
                {hoverIdx !== null && refSt && hoverXVal !== undefined && (
                  <g>
                    <line
                      x1={hoverPixelX}
                      x2={hoverPixelX}
                      y1={pT}
                      y2={pT + plotH}
                      stroke="#38bdf8"
                      strokeOpacity={0.75}
                      strokeDasharray="3 2"
                    />
                    {stations.map((st) => {
                      const si = st === refSt ? hoverIdx : findNearestIndexByX(st.xValues, hoverXVal);
                      const v = si >= 0 ? st.values[si] : null;
                      if (v === null || v === undefined || !Number.isFinite(v)) return null;
                      return (
                        <circle
                          key={`hv-${st.id}`}
                          cx={toX(st.xValues[si])}
                          cy={toY(conv(v))}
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

              {/* Clamped floating multi-curve hover tooltip */}
              {hoverIdx !== null && refSt && hoverXVal !== undefined && (
                <div
                  style={{ left: tipLeft, top: 8, maxWidth: Math.max(150, W - 16) }}
                  className="pointer-events-none absolute rounded-lg border border-border/75 bg-popover/95 backdrop-blur-md px-2 py-1 shadow-lg text-[10px] font-mono tabular-nums space-y-0.5 z-10"
                >
                  <div className="font-semibold text-foreground">{refSt.labels[hoverIdx]}</div>
                  {stations.map((st) => {
                    const si = st === refSt ? hoverIdx : findNearestIndexByX(st.xValues, hoverXVal);
                    const v = si >= 0 ? st.values[si] : null;
                    return (
                      <div key={`tip-${st.id}`} className="flex items-center gap-1.5 whitespace-nowrap">
                        <span className="size-1.5 rounded-full shrink-0" style={{ backgroundColor: st.color }} />
                        <span className="text-muted-foreground truncate max-w-[110px]">{st.label}:</span>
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

        {/* Compact Summary Statistics Strip for focused/latest curve */}
        {activeStats && refSt && (
          <div className="shrink-0 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 px-2 py-0.5 rounded-md bg-muted/35 border border-border/45 text-[9.5px] font-mono tabular-nums text-muted-foreground">
            <span className="inline-flex items-center gap-1 font-medium text-foreground/90">
              <span className="size-1.5 rounded-full" style={{ backgroundColor: refSt.color }} />
              {refSt.label}
            </span>
            <span>
              {zh ? "均值" : "Mean"} <b className="text-foreground">{fmtVal(activeStats.mean, 2)}</b>
            </span>
            <span>
              {zh ? "标准差" : "Std"} <b className="text-foreground">{fmtVal(activeStats.std, 2)}</b>
            </span>
            <span>
              {zh ? "最小" : "Min"} <b className="text-foreground">{fmtVal(activeStats.min, 2)}</b>
            </span>
            <span>
              {zh ? "最大" : "Max"} <b className="text-foreground">{fmtVal(activeStats.max, 2)}</b>
            </span>
            <span>
              N=<b className="text-foreground">{activeStats.n}</b>
            </span>
            {refSt.cellCount !== undefined && refSt.cellCount > 1 && (
              <span>
                {refSt.cellCount.toLocaleString()} {zh ? "格" : "cells"}
              </span>
            )}
          </div>
        )}

        {/* Station & region chips with trend summary */}
        {stations.length > 0 && (
          <div className="shrink-0 flex flex-wrap items-center gap-1 max-h-[54px] overflow-y-auto">
            {stations.map((st) => {
              const spanYr = st.xValues.length >= 2 ? Math.abs(st.xValues[st.xValues.length - 1] - st.xValues[0]) : 0;
              const isFocused = refSt?.id === st.id;
              return (
                <div
                  key={st.id}
                  onClick={() => setFocusedStationId(st.id)}
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[9.5px] font-mono tabular-nums cursor-pointer transition-colors ${
                    isFocused
                      ? "border-sky-500/50 bg-sky-500/12"
                      : "border-border/70 bg-muted/45 hover:bg-muted/70"
                  }`}
                >
                  <span className="size-1.5 rounded-full shrink-0" style={{ backgroundColor: st.color }} />
                  <span className="font-medium text-foreground">{st.label}</span>
                  {st.depth !== null && (
                    <span className="text-muted-foreground">
                      @{Number(st.depth).toFixed(0)}
                      {shortDepthUnit(st.depthUnit)}
                    </span>
                  )}
                  {st.trend && spanYr >= 2 ? (
                    <span className="text-orange-600 dark:text-orange-400">
                      {convDelta(st.trend.slopePerDecade) >= 0 ? "+" : ""}
                      {fmtVal(convDelta(st.trend.slopePerDecade), 3)}/10yr (
                      {st.trend.pValue < 0.001 ? "p<0.001" : `p=${st.trend.pValue.toFixed(3)}`})
                    </span>
                  ) : st.trend ? (
                    <span className="text-muted-foreground">{zh ? "单年内" : "intra-yr"}</span>
                  ) : null}
                  <button
                    type="button"
                    aria-label={zh ? "移除曲线" : "Remove curve"}
                    onClick={(e) => {
                      e.stopPropagation();
                      setStations((prev) => prev.filter((x) => x.id !== st.id));
                      if (focusedStationId === st.id) setFocusedStationId(null);
                    }}
                    className="ml-0.5 text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    <X className="size-2.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Interactive Resize Handles (edges + bottom corners) */}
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
