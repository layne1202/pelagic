"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  Bookmark,
  BookmarkPlus,
  Download,
  Loader2,
  MousePointerClick,
  Scissors,
  Trash2,
  TrendingUp,
  X,
} from "lucide-react";
import { DepthProfileIcon } from "@/components/widgets/Icons";
import { Button } from "@/components/ui/button-enhanced";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useLanguageStore } from "@/lib/i18n";
import { useAxisIndices, useGeoDimAxis } from "@/hooks";
import { exportSeriesToCsv, isLonInBox } from "@/lib/oceanAnalytics";
import {
  detectVolumeAxisLayout,
  getToolSeriesCapabilities,
  resolveRegionSliceIndices,
} from "@/lib/axisOrientation";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { alignCoordToLength, computeLatAreaWeights } from "@/lib/verticalDiagnostics";
import { unwrapLonAxis } from "@/lib/lonWrap";
import { GetCurrentArray } from "@/lib/helpers";
import { getDisplayUnitOpts } from "./colorbarUtils";
import { showToast } from "@/lib/toast";
import type { NativeNetCDFClient } from "@/data/loaders/loadNativeNetCDF";

export const CUSTOM_REGIONS_STORAGE_KEY = "pelagic-custom-regions-v1";

export interface SavedRegionBookmark {
  id: string;
  name: string;
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

const PRESETS: {
  id: string;
  zh: string;
  en: string;
  lat: [number, number];
  lon: [number, number];
}[] = [
  { id: "nino34", zh: "Niño3.4", en: "Niño3.4", lat: [-5, 5], lon: [-170, -120] },
  { id: "scs", zh: "南海", en: "S. China Sea", lat: [3, 24], lon: [105, 122] },
  { id: "ecs", zh: "东海", en: "E. China Sea", lat: [24, 34], lon: [118, 130] },
  { id: "kuroshio_ext", zh: "黑潮延伸体", en: "Kuroshio Ext.", lat: [28, 42], lon: [140, 175] },
  { id: "med", zh: "地中海", en: "Mediterranean", lat: [30, 46], lon: [-6, 37] },
  { id: "arabian", zh: "阿拉伯海", en: "Arabian Sea", lat: [5, 26], lon: [50, 77] },
  { id: "natl", zh: "北大西洋", en: "N. Atlantic", lat: [10, 65], lon: [-80, 0] },
];

function loadSavedBookmarks(): SavedRegionBookmark[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(CUSTOM_REGIONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (b): b is SavedRegionBookmark =>
        b &&
        typeof b.id === "string" &&
        typeof b.name === "string" &&
        [b.latMin, b.latMax, b.lonMin, b.lonMax].every((v) => typeof v === "number" && Number.isFinite(v))
    );
  } catch {
    return [];
  }
}

function persistBookmarks(items: SavedRegionBookmark[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(CUSTOM_REGIONS_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

export interface SpatialRegionSummary {
  variable: string;
  unit: string;
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
  mean: number | null;
  median: number | null;
  std: number | null;
  min: number | null;
  max: number | null;
  p5: number | null;
  p95: number | null;
  validCount: number;
  totalCount: number;
  histCounts: number[];
  activeOpLabel?: string;
}

/**
 * Computes spherical cell-area-weighted (`cos(lat) * |dLat| * |dLon|`) spatial summary statistics
 * (mean, median, std, min, max, P5, P95, histogram) over the active 2D slice (or 3D depth volume
 * when active 3D analysis field is shown). Automatically resamples coordinates proportionally when
 * the grid is coarsened (`rawYArray.length !== ny` or `xArray.length !== nx`).
 */
export function computeSpatialBoxDistribution(params: {
  data: ArrayLike<number>;
  shape: number[];
  rawYArray: ArrayLike<number>;
  xArray: ArrayLike<number>;
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
  scaleFactor?: number;
  sliceIdx?: number | null;
  bins?: number;
}): Omit<
  SpatialRegionSummary,
  "variable" | "unit" | "latMin" | "latMax" | "lonMin" | "lonMax" | "activeOpLabel"
> {
  const {
    data,
    shape,
    rawYArray,
    xArray,
    latMin,
    latMax,
    lonMin,
    lonMax,
    scaleFactor = 1,
    sliceIdx = null,
    bins = 24,
  } = params;
  const is3D = shape.length >= 3;
  const nz = is3D ? shape[0] : 1;
  const ny = shape[shape.length - 2] ?? 0;
  const nx = shape[shape.length - 1] ?? 0;
  const stride = ny * nx;

  const loLat = Math.min(latMin, latMax);
  const hiLat = Math.max(latMin, latMax);

  // Align coordinates proportionally to the active (possibly coarsened) grid shape [ny, nx]
  const alignedY = alignCoordToLength(rawYArray, ny);
  const alignedX = alignCoordToLength(xArray, nx, true);
  const fullLatWeights = computeLatAreaWeights(alignedY);
  const unwrappedLons = unwrapLonAxis(alignedX).values;
  const fullLonWeights = new Float64Array(nx);
  if (nx === 1) {
    fullLonWeights[0] = 1;
  } else {
    for (let x = 0; x < nx; x++) {
      let dLon: number;
      if (x === 0) {
        dLon = Math.abs(unwrappedLons[1] - unwrappedLons[0]);
      } else if (x === nx - 1) {
        dLon = Math.abs(unwrappedLons[nx - 1] - unwrappedLons[nx - 2]);
      } else {
        const dPrev = Math.abs(unwrappedLons[x] - unwrappedLons[x - 1]);
        const dNext = Math.abs(unwrappedLons[x + 1] - unwrappedLons[x]);
        dLon =
          Number.isFinite(dPrev) && Number.isFinite(dNext)
            ? 0.5 * (dPrev + dNext)
            : Number.isFinite(dPrev)
              ? dPrev
              : Number.isFinite(dNext)
                ? dNext
                : 1;
      }
      fullLonWeights[x] = Number.isFinite(dLon) && dLon > 0 ? dLon : 1;
    }
  }

  const latIndices: number[] = [];
  const latWeights: number[] = [];
  for (let y = 0; y < ny; y++) {
    const lat = Number(alignedY[y]);
    if (Number.isFinite(lat) && lat >= loLat && lat <= hiLat) {
      latIndices.push(y);
      latWeights.push(Math.max(1e-9, fullLatWeights[y]));
    }
  }
  const lonIndices: number[] = [];
  const lonWeights: number[] = [];
  for (let x = 0; x < nx; x++) {
    const lx = Number(alignedX[x]);
    if (!Number.isFinite(lx)) continue;
    if (isLonInBox(lx, lonMin, lonMax)) {
      lonIndices.push(x);
      lonWeights.push(Math.max(1e-9, fullLonWeights[x]));
    }
  }

  const zStart = sliceIdx !== null && is3D ? Math.max(0, Math.min(nz - 1, sliceIdx)) : 0;
  const zEnd = sliceIdx !== null && is3D ? zStart + 1 : nz;
  const zCount = Math.max(0, zEnd - zStart);
  const totalCount = zCount * latIndices.length * lonIndices.length;

  let totalW = 0;
  let sumW = 0;
  let minV = Infinity;
  let maxV = -Infinity;
  let validCount = 0;
  const samples: number[] = [];
  const sampleStep = totalCount > 120000 ? Math.ceil(totalCount / 120000) : 1;
  let seen = 0;

  // Pass 1: cos(lat)*|dLat|*|dLon|-weighted mean, min/max, and stratified samples
  for (let z = zStart; z < zEnd; z++) {
    const zOff = z * stride;
    for (let yi = 0; yi < latIndices.length; yi++) {
      const rowOff = zOff + latIndices[yi] * nx;
      const wLat = latWeights[yi];
      for (let xi = 0; xi < lonIndices.length; xi++) {
        const raw = Number(data[rowOff + lonIndices[xi]]);
        if (!Number.isFinite(raw)) continue;
        const v = raw * scaleFactor;
        const w = wLat * lonWeights[xi];
        validCount++;
        totalW += w;
        sumW += w * v;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
        if (seen % sampleStep === 0) samples.push(v);
        seen++;
      }
    }
  }

  if (validCount === 0 || samples.length === 0) {
    return {
      mean: null,
      median: null,
      std: null,
      min: null,
      max: null,
      p5: null,
      p95: null,
      validCount: 0,
      totalCount,
      histCounts: [],
    };
  }

  const mean = totalW > 0 ? sumW / totalW : null;

  // Pass 2: centered two-pass weighted variance (immune to catastrophic cancellation)
  let variance: number | null = null;
  if (mean !== null && totalW > 0) {
    let sumDiffSqW = 0;
    for (let z = zStart; z < zEnd; z++) {
      const zOff = z * stride;
      for (let yi = 0; yi < latIndices.length; yi++) {
        const rowOff = zOff + latIndices[yi] * nx;
        const wLat = latWeights[yi];
        for (let xi = 0; xi < lonIndices.length; xi++) {
          const raw = Number(data[rowOff + lonIndices[xi]]);
          if (!Number.isFinite(raw)) continue;
          const w = wLat * lonWeights[xi];
          const d = raw * scaleFactor - mean;
          sumDiffSqW += w * d * d;
        }
      }
    }
    variance = Math.max(0, sumDiffSqW / totalW);
  }
  samples.sort((a, b) => a - b);
  const q = (p: number) =>
    samples[Math.max(0, Math.min(samples.length - 1, Math.floor(p * (samples.length - 1))))];

  const histCounts = new Array<number>(bins).fill(0);
  const span = maxV - minV;
  const invSpan = span > 0 ? bins / span : 0;
  for (let i = 0; i < samples.length; i++) {
    const b = span > 0 ? Math.max(0, Math.min(bins - 1, Math.floor((samples[i] - minV) * invSpan))) : 0;
    histCounts[b]++;
  }

  return {
    mean,
    median: q(0.5),
    std: variance !== null ? Math.sqrt(variance) : null,
    min: minV,
    max: maxV,
    p5: q(0.05),
    p95: q(0.95),
    validCount,
    totalCount,
    histCounts,
  };
}

const fmt = (v: number | null | undefined, d = 3) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (Math.abs(v) >= 1000) return v.toFixed(1);
  if (Math.abs(v) >= 10) return v.toFixed(2);
  return v.toFixed(d);
};

export const RegionBoxTab: React.FC = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const initStore = useGlobalStore((s) => s.initStore);
  const variable = useGlobalStore((s) => s.variable);
  const units = useGlobalStore((s) => s.units);
  const dataShape = useGlobalStore((s) => s.dataShape);
  const dimNames = useGlobalStore((s) => s.dimNames);
  const dimUnits = useGlobalStore((s) => s.dimUnits);
  const zMeta = useGlobalStore((s) => s.zMeta);
  const scalingFactors = useGlobalStore((s) => s.scalingFactors);
  const ncModule = useZarrStore((s) => s.ncModule) as NativeNetCDFClient | null;
  const ndSlices = useZarrStore((s) => s.ndSlices);
  const axisMapping = useZarrStore((s) => s.axisMapping);
  const animProg = usePlotStore((s) => s.animProg);
  const unitConversion = usePlotStore((s) => s.unitConversion);
  const temporalMode = usePlotStore((s) => s.temporalMode);
  const diffMeta = usePlotStore((s) => s.diffMeta);
  const multiFileInfo = usePlotStore((s) => s.multiFileInfo);
  const customRegionBox = usePlotStore((s) => s.customRegionBox);
  const setCustomRegionBox = usePlotStore((s) => s.setCustomRegionBox);
  const boxDrawMode = usePlotStore((s) => s.boxDrawMode);
  const setBoxDrawMode = usePlotStore((s) => s.setBoxDrawMode);
  const analysisMode = useAnalysisStore((s) => s.analysisMode);
  const analysisArray = useAnalysisStore((s) => s.analysisArray);
  const analysisShape = useAnalysisStore((s) => s.analysisShape);
  const analysisInfo = useAnalysisStore((s) => s.analysisInfo);
  const { zIdx } = useAxisIndices();
  const { xArray, rawYArray } = useGeoDimAxis();
  const reqIdRef = useRef(0);

  const [latMin, setLatMin] = useState(() => String(customRegionBox?.latMin ?? -5));
  const [latMax, setLatMax] = useState(() => String(customRegionBox?.latMax ?? 5));
  const [lonMin, setLonMin] = useState(() => String(customRegionBox?.lonMin ?? -170));
  const [lonMax, setLonMax] = useState(() => String(customRegionBox?.lonMax ?? -120));
  const [bookmarks, setBookmarks] = useState<SavedRegionBookmark[]>(() => loadSavedBookmarks());
  const [addingBookmark, setAddingBookmark] = useState(false);
  const [bookmarkName, setBookmarkName] = useState("");
  const [busy, setBusy] = useState(false);
  const [cropBusy, setCropBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [res, setRes] = useState<SpatialRegionSummary | null>(null);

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

  // Sync external PlotStore.customRegionBox changes (e.g. map drag-draw or preset) into local draft inputs
  useEffect(() => {
    if (!customRegionBox) return;
    setLatMin(String(customRegionBox.latMin));
    setLatMax(String(customRegionBox.latMax));
    setLonMin(String(customRegionBox.lonMin));
    setLonMax(String(customRegionBox.lonMax));
  }, [customRegionBox]);

  const hasActiveAnalysisField = Boolean(
    analysisMode && analysisArray.length > 1 && analysisShape.length >= 2
  );
  const coarsen = usePlotStore((s) => s.coarsen);
  const activeAnalysisOp = analysisMode
    ? analysisInfo?.operation === "Convolution"
      ? analysisInfo?.kernelOp
      : analysisInfo?.operation
    : undefined;
  const isDepthZ = detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === "depth";
  const unitOpts = getDisplayUnitOpts(temporalMode, diffMeta?.op, activeAnalysisOp);

  useEffect(() => {
    reqIdRef.current++;
    setRes(null);
    setErr(null);
    setMsg(null);
    setBusy(false);
  }, [initStore, variable, analysisMode, temporalMode, analysisShape.length, analysisShape[0]]);

  const convAbs = (v: number | null | undefined) =>
    v === null || v === undefined || !Number.isFinite(v)
      ? v
      : applyDisplayUnitConversion(v, unitConversion, unitOpts);
  const convDelta = (v: number | null | undefined) => {
    if (v === null || v === undefined || !Number.isFinite(v)) return v;
    const out = applyDisplayUnitConversion(v, unitConversion, {
      ...unitOpts,
      isDelta: true,
      isPercent: unitOpts.isPercent,
      bypassConversion: unitOpts.bypassConversion,
      disableOffset: unitOpts.disableOffset,
    });
    return v >= 0 ? Math.abs(out) : out;
  };
  const dispUnit = formatDisplayUnit(res?.unit || units[0], unitConversion, unitOpts);

  const isNative = Boolean(
    ncModule && (ncModule as any).isNative && typeof ncModule.getRegionStats === "function"
  );

  const parseDraftNum = (raw: string): number => {
    const trimmed = raw.trim();
    if (!trimmed) return NaN;
    return Number(trimmed);
  };

  const getBounds = () => ({
    latMin: parseDraftNum(latMin),
    latMax: parseDraftNum(latMax),
    lonMin: parseDraftNum(lonMin),
    lonMax: parseDraftNum(lonMax),
  });

  const validateAndNormalizeBounds = () => {
    const b = getBounds();
    if (![b.latMin, b.latMax, b.lonMin, b.lonMax].every(Number.isFinite)) {
      setErr(zh ? "请输入有效的经纬度数值" : "Enter valid numeric lat/lon bounds.");
      return null;
    }
    if (b.latMin === b.latMax || b.lonMin === b.lonMax) {
      setErr(zh ? "经纬度上下界不能相同" : "Latitude/longitude min and max must differ.");
      return null;
    }
    const normLatMin = Math.min(b.latMin, b.latMax);
    const normLatMax = Math.max(b.latMin, b.latMax);
    if (normLatMin !== b.latMin) {
      setLatMin(String(normLatMin));
      setLatMax(String(normLatMax));
    }
    return { latMin: normLatMin, latMax: normLatMax, lonMin: b.lonMin, lonMax: b.lonMax };
  };

  const commitDraftBounds = (la0s: string, la1s: string, lo0s: string, lo1s: string) => {
    const la0 = parseDraftNum(la0s);
    const la1 = parseDraftNum(la1s);
    const lo0 = parseDraftNum(lo0s);
    const lo1 = parseDraftNum(lo1s);
    if (![la0, la1, lo0, lo1].every(Number.isFinite)) return;
    if (la0 === la1 || lo0 === lo1) return;
    const nLa0 = Math.min(la0, la1);
    const nLa1 = Math.max(la0, la1);
    setLatMin(String(nLa0));
    setLatMax(String(nLa1));
    setLonMin(String(lo0));
    setLonMax(String(lo1));
    setCustomRegionBox({
      latMin: nLa0,
      latMax: nLa1,
      lonMin: lo0,
      lonMax: lo1,
    });
  };

  const applyBoxCoords = (la0: number, la1: number, lo0: number, lo1: number) => {
    const nLa0 = Math.min(la0, la1);
    const nLa1 = Math.max(la0, la1);
    setLatMin(String(nLa0));
    setLatMax(String(nLa1));
    setLonMin(String(lo0));
    setLonMax(String(lo1));
    setCustomRegionBox({ latMin: nLa0, latMax: nLa1, lonMin: lo0, lonMax: lo1 });
    setErr(null);
    setMsg(null);
  };

  const handleSaveBookmark = () => {
    const trimmed = bookmarkName.trim();
    if (!trimmed) {
      setErr(zh ? "请输入自定义区域名称" : "Enter a bookmark name.");
      return;
    }
    const norm = validateAndNormalizeBounds();
    if (!norm) return;
    const item: SavedRegionBookmark = {
      id: `bm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: trimmed,
      ...norm,
    };
    const next = [...bookmarks, item];
    setBookmarks(next);
    persistBookmarks(next);
    setBookmarkName("");
    setAddingBookmark(false);
    setErr(null);
    showToast(zh ? `已收藏区域「${trimmed}」` : `Saved bookmark "${trimmed}"`, "success");
  };

  const handleDeleteBookmark = (id: string) => {
    const next = bookmarks.filter((b) => b.id !== id);
    setBookmarks(next);
    persistBookmarks(next);
  };

  const handleCompute = async () => {
    if (!variable) return;
    const norm = validateAndNormalizeBounds();
    if (!norm) return;
    setCustomRegionBox(norm);
    setErr(null);
    setMsg(null);

    const activeData = hasActiveAnalysisField ? analysisArray : GetCurrentArray();
    const activeShape = hasActiveAnalysisField ? analysisShape : dataShape;
    if (
      activeData &&
      activeData.length > 0 &&
      activeShape.length >= 2 &&
      rawYArray?.length &&
      xArray?.length
    ) {
      const sf = Math.pow(10, scalingFactors[0] ?? 0);
      const is3D = activeShape.length >= 3 && activeShape[0] >= 2;
      const curSliceIdx =
        is3D && !hasActiveAnalysisField
          ? Math.max(0, Math.min(activeShape[0] - 1, Math.round(animProg * (activeShape[0] - 1))))
          : is3D && isDepthZ
            ? null
            : is3D
              ? Math.max(0, Math.min(activeShape[0] - 1, Math.round(animProg * (activeShape[0] - 1))))
              : null;

      const activeNy = activeShape[activeShape.length - 2] ?? 0;
      const activeNx = activeShape[activeShape.length - 1] ?? 0;
      const effYArray =
        coarsen || rawYArray.length !== activeNy
          ? alignCoordToLength(rawYArray, activeNy)
          : rawYArray;
      const effXArray =
        coarsen || xArray.length !== activeNx
          ? alignCoordToLength(xArray, activeNx, true)
          : xArray;

      const dist = computeSpatialBoxDistribution({
        data: activeData,
        shape: activeShape,
        rawYArray: effYArray,
        xArray: effXArray,
        latMin: norm.latMin,
        latMax: norm.latMax,
        lonMin: norm.lonMin,
        lonMax: norm.lonMax,
        scaleFactor: sf,
        sliceIdx: curSliceIdx,
        bins: 24,
      });
      if (dist.validCount === 0) {
        setErr(zh ? "框选范围内无有效像元" : "No valid ocean cells in selected box.");
        setRes(null);
        return;
      }
      setRes({
        variable,
        unit: units[0] || "",
        ...norm,
        ...dist,
        activeOpLabel: hasActiveAnalysisField
          ? analysisInfo?.operation || temporalMode.toUpperCase()
          : undefined,
      });
      return;
    }

    if (!isNative || !ncModule) {
      setErr(zh ? "当前字段不可用于空间框选统计" : "Spatial box statistics unavailable for this source.");
      return;
    }
    const reqId = ++reqIdRef.current;
    setBusy(true);
    try {
      const metaEntry = (Array.isArray(zMeta) ? zMeta.find((m: any) => m?.name === variable) : null) as {
        shape?: number[];
      } | null;
      const { depthIdx, timeIdx } = resolveRegionSliceIndices({
        dimNames,
        dimUnits,
        zIdx,
        dataShape,
        animProg,
        axisMapping,
        ndSlices,
        fullShape: Array.isArray(metaEntry?.shape) ? metaEntry.shape : undefined,
      });
      const data = await ncModule.getRegionStats({
        variable,
        latMin: norm.latMin,
        latMax: norm.latMax,
        lonMin: norm.lonMin,
        lonMax: norm.lonMax,
        depthIdx,
        timeIdx,
      });
      if (reqId !== reqIdRef.current) return;
      setRes({
        variable: data.variable,
        unit: data.unit,
        latMin: data.latMin,
        latMax: data.latMax,
        lonMin: data.lonMin,
        lonMax: data.lonMax,
        mean: data.mean,
        median: null,
        std: data.std,
        min: data.min,
        max: data.max,
        p5: null,
        p95: null,
        validCount: data.validCount,
        totalCount: data.totalCount,
        histCounts: [],
      });
    } catch (e) {
      if (reqId !== reqIdRef.current) return;
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (reqId === reqIdRef.current) setBusy(false);
    }
  };

  const handleOpenInTimeSeries = () => {
    const normBox = validateAndNormalizeBounds();
    if (!normBox) return;
    setCustomRegionBox(normBox);
    setBoxDrawMode(false);
    window.dispatchEvent(
      new CustomEvent("pelagic:open-timeseries", {
        detail: {
          mode: "bbox",
          bbox: [normBox.latMin, normBox.latMax, normBox.lonMin, normBox.lonMax],
          ...normBox,
          autoExtract: true,
        },
      })
    );
  };

  const handleOpenInDepthProfile = () => {
    const normBox = validateAndNormalizeBounds();
    if (!normBox) return;
    setCustomRegionBox(normBox);
    setBoxDrawMode(false);
    window.dispatchEvent(
      new CustomEvent("pelagic:open-depth-profile", {
        detail: {
          mode: "bbox",
          bbox: [normBox.latMin, normBox.latMax, normBox.lonMin, normBox.lonMax],
          ...normBox,
          autoExtract: true,
        },
      })
    );
  };

  const handleExportCsv = () => {
    if (!res) return;
    const labels = ["mean", "median", "std", "min", "p5", "p95", "max", "validCount", "totalCount"];
    const values = [
      convAbs(res.mean) ?? NaN,
      convAbs(res.median) ?? NaN,
      convDelta(res.std) ?? NaN,
      convAbs(res.min) ?? NaN,
      convAbs(res.p5) ?? NaN,
      convAbs(res.p95) ?? NaN,
      convAbs(res.max) ?? NaN,
      res.validCount,
      res.totalCount,
    ];
    exportSeriesToCsv(
      `${res.variable}_box_spatial_stats.csv`,
      "metric",
      dispUnit || "value",
      labels,
      values
    );
    showToast(zh ? "已导出区域空间统计 CSV" : "Exported spatial stats CSV", "success");
  };

  const handleCropNc = async () => {
    if (!variable || !isNative || !ncModule) return;
    const norm = validateAndNormalizeBounds();
    if (!norm) return;
    const bridge = (window as any).browzarrDesktop;
    setCropBusy(true);
    setErr(null);
    setMsg(null);
    try {
      let outPath = "";
      if (bridge?.saveFileDialog) {
        const picked = await bridge.saveFileDialog({
          title: zh ? "保存裁剪后的 NetCDF 文件" : "Save Cropped NetCDF",
          defaultPath: `${variable}_crop.nc`,
          filters: [{ name: "NetCDF4", extensions: ["nc"] }],
          skipWrite: true,
        });
        outPath = typeof picked === "string" ? picked : picked?.filePath || "";
      }
      if (!outPath) {
        setCropBusy(false);
        return;
      }
      const saved = await ncModule.cropExportNetCDF({
        variable,
        latMin: norm.latMin,
        latMax: norm.latMax,
        lonMin: norm.lonMin,
        lonMax: norm.lonMax,
        outPath,
      });
      const doneText = zh
        ? `已导出裁剪 .nc（[${saved.shape.join("×")}] · ${(saved.bytesWritten / 1024).toFixed(1)} KB）`
        : `Saved cropped .nc ([${saved.shape.join("×")}] · ${(saved.bytesWritten / 1024).toFixed(1)} KB)`;
      setMsg(doneText);
      showToast(doneText, "success");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setCropBusy(false);
    }
  };

  const renderHistogram = () => {
    if (!res || res.histCounts.length === 0) return null;
    const maxCnt = Math.max(1, ...res.histCounts);
    const w = 310;
    const h = 56;
    const padX = 6;
    const padY = 5;
    const barW = (w - padX * 2) / res.histCounts.length;
    return (
      <div className="space-y-0.5">
        <div className="flex items-center justify-between text-[9.5px] text-muted-foreground font-mono tabular-nums">
          <span>{zh ? "空间分布直方图" : "Spatial Distribution"}</span>
          <span>
            {fmt(convAbs(res.min), 2)} – {fmt(convAbs(res.max), 2)} {dispUnit}
          </span>
        </div>
        <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-14 rounded-lg border border-border/50 bg-muted/30">
          {res.histCounts.map((cnt, i) => {
            const bh = (cnt / maxCnt) * (h - padY * 2);
            const x = padX + i * barW;
            const y = h - padY - bh;
            return (
              <rect
                key={i}
                x={x + 0.6}
                y={y}
                width={Math.max(1, barW - 1.2)}
                height={Math.max(0.5, bh)}
                rx={1}
                fill="#0ea5e9"
                fillOpacity={0.8}
              />
            );
          })}
        </svg>
      </div>
    );
  };

  return (
    <div className="rounded-xl border border-border/60 bg-muted/25 p-3 space-y-2.5">
      {/* Header + Interactive Map Draw / Clear buttons */}
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground">
          {zh ? "边缘海 & 框选研究区" : "Marginal Seas & Region Box"}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setAddingBookmark((v) => !v)}
            title={zh ? "收藏当前经纬度范围" : "Save current coordinates as bookmark"}
            className="h-6 px-2 rounded-md border border-border/60 bg-background/70 hover:bg-muted text-[10px] text-muted-foreground hover:text-foreground cursor-pointer inline-flex items-center gap-1 transition-colors"
          >
            <BookmarkPlus className="size-3" />
            <span>{zh ? "收藏" : "Save"}</span>
          </button>
          {(customRegionBox || boxDrawMode) && (
            <button
              type="button"
              onClick={() => {
                setBoxDrawMode(false);
                setCustomRegionBox(null);
              }}
              className="h-6 px-2 rounded-md border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 text-[10px] text-rose-700 dark:text-rose-300 cursor-pointer inline-flex items-center gap-1 transition-colors"
            >
              <X className="size-3" />
              <span>{zh ? "清除选区" : "Clear Box"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Prominent interactive map-draw toggle */}
      <button
        type="button"
        onClick={() => setBoxDrawMode(!boxDrawMode)}
        className={`w-full h-8 px-3 rounded-xl border text-[11px] font-medium cursor-pointer transition-all inline-flex items-center justify-center gap-2 ${
          boxDrawMode
            ? "border-sky-500 bg-sky-500/15 text-sky-700 dark:text-sky-300 ring-2 ring-sky-500/35 shadow-sm"
            : "border-sky-500/35 bg-sky-500/[0.08] hover:bg-sky-500/15 text-sky-700 dark:text-sky-300"
        }`}
      >
        <span className="relative inline-flex items-center justify-center">
          <MousePointerClick className="size-3.5" />
          {boxDrawMode && (
            <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-sky-500 animate-ping" />
          )}
        </span>
        <span>
          {boxDrawMode
            ? zh
              ? "正在主图拉框（拖拽绘制 · 点击退出）"
              : "Drawing on Map (Drag to select · Click to exit)"
            : zh
              ? "在主图拉框"
              : "Draw on Map"}
        </span>
      </button>

      {/* Marginal seas & research region presets */}
      <div className="flex flex-wrap gap-1">
        {PRESETS.map((pr) => (
          <button
            key={pr.id}
            type="button"
            onClick={() => applyBoxCoords(pr.lat[0], pr.lat[1], pr.lon[0], pr.lon[1])}
            className="h-6 px-2 rounded-md border border-border/60 bg-background/70 hover:bg-muted text-[10.5px] text-foreground cursor-pointer transition-colors"
          >
            {zh ? pr.zh : pr.en}
          </button>
        ))}
      </div>

      {/* Inline bookmark creation bar */}
      {addingBookmark && (
        <div className="flex items-center gap-1.5 rounded-lg border border-sky-500/35 bg-background/80 p-1.5">
          <input
            type="text"
            value={bookmarkName}
            onChange={(e) => setBookmarkName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleSaveBookmark();
              if (e.key === "Escape") setAddingBookmark(false);
            }}
            placeholder={zh ? "输入研究区名称，如 东太平洋OMZ…" : "Bookmark name…"}
            className="flex-1 h-6 bg-transparent px-1.5 text-[11px] outline-none"
          />
          <button
            type="button"
            onClick={handleSaveBookmark}
            className="h-6 px-2 rounded-md bg-sky-600 hover:bg-sky-700 text-white text-[10.5px] font-medium cursor-pointer"
          >
            {zh ? "保存" : "Save"}
          </button>
        </div>
      )}

      {/* Saved user bookmarks */}
      {bookmarks.length > 0 && (
        <div className="flex flex-wrap gap-1 items-center">
          <Bookmark className="size-3 text-amber-500 shrink-0 mr-0.5" />
          {bookmarks.map((bm) => (
            <span
              key={bm.id}
              className="inline-flex items-center rounded-md border border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300 text-[10px] overflow-hidden"
            >
              <button
                type="button"
                onClick={() => applyBoxCoords(bm.latMin, bm.latMax, bm.lonMin, bm.lonMax)}
                className="h-5.5 px-1.5 hover:bg-amber-500/20 cursor-pointer font-medium"
                title={`Lat [${bm.latMin}, ${bm.latMax}], Lon [${bm.lonMin}, ${bm.lonMax}]`}
              >
                {bm.name}
              </button>
              <button
                type="button"
                aria-label={`Delete ${bm.name}`}
                onClick={() => handleDeleteBookmark(bm.id)}
                className="h-5.5 px-1 hover:bg-rose-500/20 hover:text-rose-600 dark:hover:text-rose-300 cursor-pointer"
              >
                <Trash2 className="size-2.5" />
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Clean 2-row 4-input coordinate grid (local drafts commit & normalize on blur or Enter) */}
      <div className="grid grid-cols-2 gap-2 text-[11px]">
        <label className="space-y-0.5">
          <span className="text-[10px] text-muted-foreground">{zh ? "南纬 (Lat Min)" : "Lat Min"}</span>
          <input
            aria-label={zh ? "南纬 (Lat Min)" : "Lat Min"}
            value={latMin}
            onChange={(e) => {
              setLatMin(e.target.value);
              setErr(null);
              setMsg(null);
            }}
            onBlur={() => commitDraftBounds(latMin, latMax, lonMin, lonMax)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commitDraftBounds(latMin, latMax, lonMin, lonMax);
                void handleCompute();
              }
            }}
            className="w-full h-7 rounded-lg border border-input bg-background/80 px-2 font-mono tabular-nums text-[11px]"
          />
        </label>
        <label className="space-y-0.5">
          <span className="text-[10px] text-muted-foreground">{zh ? "北纬 (Lat Max)" : "Lat Max"}</span>
          <input
            aria-label={zh ? "北纬 (Lat Max)" : "Lat Max"}
            value={latMax}
            onChange={(e) => {
              setLatMax(e.target.value);
              setErr(null);
              setMsg(null);
            }}
            onBlur={() => commitDraftBounds(latMin, latMax, lonMin, lonMax)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commitDraftBounds(latMin, latMax, lonMin, lonMax);
                void handleCompute();
              }
            }}
            className="w-full h-7 rounded-lg border border-input bg-background/80 px-2 font-mono tabular-nums text-[11px]"
          />
        </label>
        <label className="space-y-0.5">
          <span className="text-[10px] text-muted-foreground">{zh ? "西经 (Lon Min)" : "Lon Min"}</span>
          <input
            aria-label={zh ? "西经 (Lon Min)" : "Lon Min"}
            value={lonMin}
            onChange={(e) => {
              setLonMin(e.target.value);
              setErr(null);
              setMsg(null);
            }}
            onBlur={() => commitDraftBounds(latMin, latMax, lonMin, lonMax)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commitDraftBounds(latMin, latMax, lonMin, lonMax);
                void handleCompute();
              }
            }}
            className="w-full h-7 rounded-lg border border-input bg-background/80 px-2 font-mono tabular-nums text-[11px]"
          />
        </label>
        <label className="space-y-0.5">
          <span className="text-[10px] text-muted-foreground">{zh ? "东经 (Lon Max)" : "Lon Max"}</span>
          <input
            aria-label={zh ? "东经 (Lon Max)" : "Lon Max"}
            value={lonMax}
            onChange={(e) => {
              setLonMax(e.target.value);
              setErr(null);
              setMsg(null);
            }}
            onBlur={() => commitDraftBounds(latMin, latMax, lonMin, lonMax)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commitDraftBounds(latMin, latMax, lonMin, lonMax);
                void handleCompute();
              }
            }}
            className="w-full h-7 rounded-lg border border-input bg-background/80 px-2 font-mono tabular-nums text-[11px]"
          />
        </label>
      </div>

      {/* Primary Box Stats + Crop .nc row */}
      <div className="flex items-center gap-1.5">
        <Button
          size="sm"
          variant="default"
          className="flex-1 h-7.5 text-[11px] cursor-pointer bg-sky-600 hover:bg-sky-700 text-white"
          onClick={handleCompute}
          disabled={busy || !variable}
        >
          {busy ? <Loader2 className="size-3.5 animate-spin mr-1" /> : <BarChart3 className="size-3.5 mr-1" />}
          {zh ? "空间区域统计" : "Spatial Stats"}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-7.5 text-[11px] cursor-pointer px-2.5"
          onClick={handleCropNc}
          disabled={cropBusy || !isNative || !variable}
        >
          {cropBusy ? <Loader2 className="size-3.5 animate-spin mr-1" /> : <Scissors className="size-3.5 mr-1" />}
          {zh ? "裁剪 .nc" : "Crop .nc"}
        </Button>
      </div>

      {/* Deep-links to TimeSeries & DepthProfile */}
      <div className="grid grid-cols-2 gap-1.5">
        <Button
          size="sm"
          variant="secondary"
          disabled={!variable || !cap.hasTimeSeries}
          title={
            !cap.hasTimeSeries
              ? zh
                ? "当前变量无时间维度"
                : "Current variable has no time dimension"
              : zh
                ? "将该框选区域送入时间序列窗口绘制演化曲线"
                : "Send region box to Time Series drawer"
          }
          onClick={handleOpenInTimeSeries}
          className="h-7 text-[10.5px] px-2 border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 cursor-pointer"
        >
          <TrendingUp className="size-3 mr-1 shrink-0" />
          <span className="truncate">{zh ? "送入时间序列" : "To Time Series"}</span>
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={!variable || !cap.hasDepthProfile}
          title={
            !cap.hasDepthProfile
              ? zh
                ? "当前变量无深度维度"
                : "Current variable has no depth dimension"
              : zh
                ? "将该框选区域送入深度廓线窗口绘制垂向均值廓线"
                : "Send region box to Depth Profile drawer"
          }
          onClick={handleOpenInDepthProfile}
          className="h-7 text-[10.5px] px-2 border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 cursor-pointer"
        >
          <DepthProfileIcon className="size-3.5 mr-1 shrink-0" />
          <span className="truncate">{zh ? "送入深度廓线" : "To Depth Profile"}</span>
        </Button>
      </div>

      {err && (
        <div className="text-[10.5px] text-rose-700 dark:text-rose-400 bg-rose-500/10 border border-rose-500/25 rounded-md px-2 py-1">
          {err}
        </div>
      )}
      {msg && (
        <div className="text-[10.5px] text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/25 rounded-md px-2 py-1">
          {msg}
        </div>
      )}

      {res && (
        <div className="space-y-2 rounded-xl border border-border/60 bg-background/60 p-2.5">
          {res.activeOpLabel && (
            <div className="text-[10px] text-sky-700 dark:text-sky-400 font-medium truncate">
              {zh ? `当前统计场 · ${res.activeOpLabel}` : `Active · ${res.activeOpLabel}`}
            </div>
          )}
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[10.5px] tabular-nums">
            <div className="flex justify-between">
              <span className="text-muted-foreground">{zh ? "加权均值" : "Mean"}</span>
              <span className="font-mono font-semibold">
                {fmt(convAbs(res.mean))} {dispUnit}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">{zh ? "中位数" : "Median"}</span>
              <span className="font-mono">{fmt(convAbs(res.median))}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">{zh ? "标准差" : "Std"}</span>
              <span className="font-mono">{fmt(convDelta(res.std))}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">{zh ? "有效格点" : "Valid"}</span>
              <span className="font-mono">
                {res.validCount}/{res.totalCount}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">{zh ? "最小" : "Min"}</span>
              <span className="font-mono">{fmt(convAbs(res.min))}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">{zh ? "最大" : "Max"}</span>
              <span className="font-mono">{fmt(convAbs(res.max))}</span>
            </div>
            {res.p5 !== null && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">P5</span>
                <span className="font-mono">{fmt(convAbs(res.p5))}</span>
              </div>
            )}
            {res.p95 !== null && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">P95</span>
                <span className="font-mono">{fmt(convAbs(res.p95))}</span>
              </div>
            )}
          </div>
          {renderHistogram()}
          <Button
            size="sm"
            variant="ghost"
            className="w-full h-6 text-[10.5px] cursor-pointer"
            onClick={handleExportCsv}
          >
            <Download className="size-3 mr-1" />
            {zh ? "导出空间统计 CSV" : "Export Spatial Stats CSV"}
          </Button>
        </div>
      )}
    </div>
  );
};
