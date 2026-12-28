"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Download, Loader2, BarChart3, Scissors, TrendingUp, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button-enhanced";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useLanguageStore } from "@/lib/i18n";
import { useAxisIndices, useGeoDimAxis } from "@/hooks";
import { exportSeriesToCsv } from "@/lib/oceanAnalytics";
import { detectVolumeAxisLayout, getToolSeriesCapabilities, resolveRegionSliceIndices } from "@/lib/axisOrientation";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { GetCurrentArray } from "@/lib/helpers";
import { getDisplayUnitOpts } from "./colorbarUtils";
import { showToast } from "@/lib/toast";
import type { NativeNetCDFClient } from "@/data/loaders/loadNativeNetCDF";

const PRESETS: { id: string; zh: string; en: string; lat: [number, number]; lon: [number, number] }[] = [
  { id: "nino34", zh: "Niño3.4", en: "Niño3.4", lat: [-5, 5], lon: [-170, -120] },
  { id: "china_seas", zh: "中国近海", en: "China Seas", lat: [5, 42], lon: [105, 135] },
  { id: "kuroshio", zh: "黑潮", en: "Kuroshio", lat: [20, 42], lon: [120, 155] },
  { id: "natl", zh: "北大西洋", en: "N. Atlantic", lat: [10, 65], lon: [-80, 0] },
];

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

function normLon180(lon: number): number {
  let v = (((lon + 180) % 360) + 360) % 360 - 180;
  if (v === -180 && lon > 0) v = 180;
  return v;
}

/**
 * Computes cos(lat)-weighted spatial summary statistics (mean, median, std, min, max, P5, P95, histogram)
 * over the active 2D slice (or 3D depth volume when active 3D analysis field is shown).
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
}): Omit<SpatialRegionSummary, "variable" | "unit" | "latMin" | "latMax" | "lonMin" | "lonMax" | "activeOpLabel"> {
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
  const loLon = normLon180(lonMin);
  const hiLon = normLon180(lonMax);
  const crossesDateline = lonMin > lonMax || loLon > hiLon;

  const latIndices: number[] = [];
  const latWeights: number[] = [];
  for (let y = 0; y < ny && y < rawYArray.length; y++) {
    const lat = Number(rawYArray[y]);
    if (Number.isFinite(lat) && lat >= loLat && lat <= hiLat) {
      latIndices.push(y);
      latWeights.push(Math.max(1e-6, Math.cos((lat * Math.PI) / 180)));
    }
  }
  const lonIndices: number[] = [];
  for (let x = 0; x < nx && x < xArray.length; x++) {
    const lx = normLon180(Number(xArray[x]));
    if (!Number.isFinite(lx)) continue;
    const inside = crossesDateline ? lx >= loLon || lx <= hiLon : lx >= loLon && lx <= hiLon;
    if (inside) lonIndices.push(x);
  }

  const zStart = sliceIdx !== null && is3D ? Math.max(0, Math.min(nz - 1, sliceIdx)) : 0;
  const zEnd = sliceIdx !== null && is3D ? zStart + 1 : nz;
  const zCount = Math.max(0, zEnd - zStart);
  const totalCount = zCount * latIndices.length * lonIndices.length;

  let totalW = 0;
  let sumW = 0;
  let sumSqW = 0;
  let minV = Infinity;
  let maxV = -Infinity;
  let validCount = 0;
  const samples: number[] = [];
  const sampleStep = totalCount > 120000 ? Math.ceil(totalCount / 120000) : 1;
  let seen = 0;

  for (let z = zStart; z < zEnd; z++) {
    const zOff = z * stride;
    for (let yi = 0; yi < latIndices.length; yi++) {
      const rowOff = zOff + latIndices[yi] * nx;
      const w = latWeights[yi];
      for (let xi = 0; xi < lonIndices.length; xi++) {
        const raw = Number(data[rowOff + lonIndices[xi]]);
        if (!Number.isFinite(raw)) continue;
        const v = raw * scaleFactor;
        validCount++;
        totalW += w;
        sumW += w * v;
        sumSqW += w * v * v;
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
  const variance = mean !== null && totalW > 0 ? Math.max(0, sumSqW / totalW - mean * mean) : null;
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

  // Bidirectional sync from PlotStore.customRegionBox -> inputs (preserving in-progress decimal typing)
  useEffect(() => {
    if (!customRegionBox) return;
    setLatMin((cur) => (Number(cur) === customRegionBox.latMin ? cur : String(customRegionBox.latMin)));
    setLatMax((cur) => (Number(cur) === customRegionBox.latMax ? cur : String(customRegionBox.latMax)));
    setLonMin((cur) => (Number(cur) === customRegionBox.lonMin ? cur : String(customRegionBox.lonMin)));
    setLonMax((cur) => (Number(cur) === customRegionBox.lonMax ? cur : String(customRegionBox.lonMax)));
  }, [customRegionBox]);

  const hasActiveAnalysisField = Boolean(analysisMode && analysisArray.length > 1 && analysisShape.length >= 2);
  const isDepthZ = detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === "depth";
  const unitOpts = getDisplayUnitOpts(temporalMode, diffMeta?.op);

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
  const convDelta = (v: number | null | undefined) =>
    v === null || v === undefined || !Number.isFinite(v)
      ? v
      : applyDisplayUnitConversion(v, unitConversion, { isDelta: true, isPercent: unitOpts.isPercent });
  const dispUnit = formatDisplayUnit(res?.unit || units[0], unitConversion, unitOpts);

  const isNative = Boolean(ncModule && (ncModule as any).isNative && typeof ncModule.getRegionStats === "function");

  const getBounds = () => ({
    latMin: Number(latMin),
    latMax: Number(latMax),
    lonMin: Number(lonMin),
    lonMax: Number(lonMax),
  });

  const syncBoundsToStore = (la0s: string, la1s: string, lo0s: string, lo1s: string) => {
    const la0 = Number(la0s);
    const la1 = Number(la1s);
    const lo0 = Number(lo0s);
    const lo1 = Number(lo1s);
    if ([la0, la1, lo0, lo1].every(Number.isFinite)) {
      setCustomRegionBox({
        latMin: Math.min(la0, la1),
        latMax: Math.max(la0, la1),
        lonMin: lo0,
        lonMax: lo1,
      });
    }
  };

  const handleCompute = async () => {
    if (!variable) return;
    const b = getBounds();
    if (![b.latMin, b.latMax, b.lonMin, b.lonMax].every(Number.isFinite)) {
      setErr(zh ? "请输入有效的经纬度数值" : "Enter valid numeric lat/lon bounds.");
      return;
    }
    if (b.latMin === b.latMax || b.lonMin === b.lonMax) {
      setErr(zh ? "经纬度上下界不能相同" : "Latitude/longitude min and max must differ.");
      return;
    }
    const normLatMin = Math.min(b.latMin, b.latMax);
    const normLatMax = Math.max(b.latMin, b.latMax);
    if (normLatMin !== b.latMin) {
      setLatMin(String(normLatMin));
      setLatMax(String(normLatMax));
    }
    setCustomRegionBox({ latMin: normLatMin, latMax: normLatMax, lonMin: b.lonMin, lonMax: b.lonMax });
    setErr(null);
    setMsg(null);

    // Fast in-memory spatial distribution (works for active analysis fields AND active loaded slices!)
    const activeData = hasActiveAnalysisField ? analysisArray : GetCurrentArray();
    const activeShape = hasActiveAnalysisField ? analysisShape : dataShape;
    if (activeData && activeData.length > 0 && activeShape.length >= 2 && rawYArray?.length && xArray?.length) {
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

      const dist = computeSpatialBoxDistribution({
        data: activeData,
        shape: activeShape,
        rawYArray,
        xArray,
        latMin: normLatMin,
        latMax: normLatMax,
        lonMin: b.lonMin,
        lonMax: b.lonMax,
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
        latMin: normLatMin,
        latMax: normLatMax,
        lonMin: b.lonMin,
        lonMax: b.lonMax,
        ...dist,
        activeOpLabel: hasActiveAnalysisField ? analysisInfo?.operation || temporalMode.toUpperCase() : undefined,
      });
      return;
    }

    // Fallback to native NetCDF backend if active array is unavailable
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
        latMin: normLatMin,
        latMax: normLatMax,
        lonMin: b.lonMin,
        lonMax: b.lonMax,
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
    const b = getBounds();
    if (![b.latMin, b.latMax, b.lonMin, b.lonMax].every(Number.isFinite)) {
      setErr(zh ? "请输入有效的经纬度数值" : "Enter valid numeric lat/lon bounds.");
      return;
    }
    if (b.latMin === b.latMax || b.lonMin === b.lonMax) {
      setErr(zh ? "经纬度上下界不能相同" : "Latitude/longitude min and max must differ.");
      return;
    }
    const normBox = {
      latMin: Math.min(b.latMin, b.latMax),
      latMax: Math.max(b.latMin, b.latMax),
      lonMin: b.lonMin,
      lonMax: b.lonMax,
    };
    setCustomRegionBox(normBox);
    window.dispatchEvent(new CustomEvent("pelagic:plot-region-timeseries", { detail: normBox }));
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
    exportSeriesToCsv(`${res.variable}_box_spatial_stats.csv`, "metric", dispUnit || "value", labels, values);
    showToast(zh ? "已导出区域空间统计 CSV" : "Exported spatial stats CSV", "success");
  };

  const handleCropNc = async () => {
    if (!variable || !isNative || !ncModule) return;
    const b = getBounds();
    if (![b.latMin, b.latMax, b.lonMin, b.lonMax].every(Number.isFinite)) {
      setErr(zh ? "请输入有效的经纬度数值" : "Enter valid numeric lat/lon bounds.");
      return;
    }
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
        latMin: Math.min(b.latMin, b.latMax),
        latMax: Math.max(b.latMin, b.latMax),
        lonMin: b.lonMin,
        lonMax: b.lonMax,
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
    const h = 58;
    const padX = 6;
    const padY = 5;
    const barW = (w - padX * 2) / res.histCounts.length;
    return (
      <div className="space-y-0.5">
        <div className="flex items-center justify-between text-[9.5px] text-muted-foreground font-mono">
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
                fill="#38bdf8"
                fillOpacity={0.78}
              />
            );
          })}
        </svg>
      </div>
    );
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap gap-1">
        {PRESETS.map((pr) => (
          <button
            key={pr.id}
            type="button"
            onClick={() => {
              setLatMin(String(pr.lat[0]));
              setLatMax(String(pr.lat[1]));
              setLonMin(String(pr.lon[0]));
              setLonMax(String(pr.lon[1]));
              setCustomRegionBox({
                latMin: pr.lat[0],
                latMax: pr.lat[1],
                lonMin: pr.lon[0],
                lonMax: pr.lon[1],
              });
              setErr(null);
              setMsg(null);
            }}
            className="h-6 px-2 rounded-md border border-border/60 bg-background/60 hover:bg-muted text-[10.5px] cursor-pointer"
          >
            {zh ? pr.zh : pr.en}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-2 gap-2 text-[11px]">
        <label className="space-y-0.5">
          <span className="text-muted-foreground">{zh ? "南纬 (Lat Min)" : "Lat Min"}</span>
          <input
            value={latMin}
            onChange={(e) => {
              setLatMin(e.target.value);
              syncBoundsToStore(e.target.value, latMax, lonMin, lonMax);
              setErr(null);
              setMsg(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleCompute();
            }}
            className="w-full h-7 rounded-md border border-input bg-background/70 px-2 font-mono text-[11px]"
          />
        </label>
        <label className="space-y-0.5">
          <span className="text-muted-foreground">{zh ? "北纬 (Lat Max)" : "Lat Max"}</span>
          <input
            value={latMax}
            onChange={(e) => {
              setLatMax(e.target.value);
              syncBoundsToStore(latMin, e.target.value, lonMin, lonMax);
              setErr(null);
              setMsg(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleCompute();
            }}
            className="w-full h-7 rounded-md border border-input bg-background/70 px-2 font-mono text-[11px]"
          />
        </label>
        <label className="space-y-0.5">
          <span className="text-muted-foreground">{zh ? "西经 (Lon Min)" : "Lon Min"}</span>
          <input
            value={lonMin}
            onChange={(e) => {
              setLonMin(e.target.value);
              syncBoundsToStore(latMin, latMax, e.target.value, lonMax);
              setErr(null);
              setMsg(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleCompute();
            }}
            className="w-full h-7 rounded-md border border-input bg-background/70 px-2 font-mono text-[11px]"
          />
        </label>
        <label className="space-y-0.5">
          <span className="text-muted-foreground">{zh ? "东经 (Lon Max)" : "Lon Max"}</span>
          <input
            value={lonMax}
            onChange={(e) => {
              setLonMax(e.target.value);
              syncBoundsToStore(latMin, latMax, lonMin, e.target.value);
              setErr(null);
              setMsg(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleCompute();
            }}
            className="w-full h-7 rounded-md border border-input bg-background/70 px-2 font-mono text-[11px]"
          />
        </label>
      </div>

      <div className="flex items-center gap-1.5">
        <Button size="sm" variant="default" className="flex-1 h-7 text-[11px] cursor-pointer" onClick={handleCompute} disabled={busy || !variable}>
          {busy ? <Loader2 className="size-3.5 animate-spin mr-1" /> : <BarChart3 className="size-3.5 mr-1" />}
          {zh ? "空间区域统计" : "Spatial Stats"}
        </Button>
        <Button size="sm" variant="outline" className="h-7 text-[11px] cursor-pointer px-2.5" onClick={handleCropNc} disabled={cropBusy || !isNative || !variable}>
          {cropBusy ? <Loader2 className="size-3.5 animate-spin mr-1" /> : <Scissors className="size-3.5 mr-1" />}
          {zh ? "裁剪 .nc" : "Crop .nc"}
        </Button>
      </div>

      {/* Unified one-click bridge to TimeSeriesDrawer (replaces duplicate mini time series) */}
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
              ? "同步该经纬度框到时间序列窗口并绘制面积加权演化曲线"
              : "Open this region box in the Time Series drawer and plot its evolution"
        }
        onClick={handleOpenInTimeSeries}
        className="w-full h-7 text-[11px] justify-between px-2.5 border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 cursor-pointer"
      >
        <span className="inline-flex items-center gap-1.5 truncate">
          <TrendingUp className="size-3.5 shrink-0" />
          <span className="truncate">{zh ? "在时间序列窗口绘制该区域演化" : "Plot Region Evolution in Time Series"}</span>
        </span>
        <ArrowRight className="size-3.5 shrink-0" />
      </Button>

      {err && <div className="text-[11px] text-rose-700 dark:text-rose-400 bg-rose-500/10 border border-rose-500/25 rounded-md px-2 py-1">{err}</div>}
      {msg && <div className="text-[11px] text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/25 rounded-md px-2 py-1">{msg}</div>}

      {res && (
        <div className="space-y-2 rounded-xl border border-border/60 bg-background/40 p-2.5">
          {res.activeOpLabel && (
            <div className="flex items-center justify-between text-[10px] text-sky-700 dark:text-sky-400 font-medium">
              <span className="truncate">{zh ? `当前统计场 · ${res.activeOpLabel}` : `Active · ${res.activeOpLabel}`}</span>
            </div>
          )}
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] tabular-nums">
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
          <Button size="sm" variant="ghost" className="w-full h-6 text-[10.5px] cursor-pointer" onClick={handleExportCsv}>
            <Download className="size-3 mr-1" />
            {zh ? "导出空间统计 CSV" : "Export Spatial Stats CSV"}
          </Button>
        </div>
      )}
    </div>
  );
};
