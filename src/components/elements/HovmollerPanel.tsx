"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { ChevronDown, ChevronRight, Grid2x2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button-enhanced";
import { ScientificHeatmapChart } from "./Scientific2DChart";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices, useGeoDimAxis } from "@/hooks";
import { useLanguageStore } from "@/lib/i18n";
import { GetCurrentArray, coarsenFlatArray } from "@/lib/helpers";
import { detectVolumeAxisLayout, getToolSeriesCapabilities } from "@/lib/axisOrientation";
import { BASIN_BY_ID, OCEAN_BASINS } from "@/lib/oceanBasins";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { getTimeCalendarFromMeta } from "@/lib/oceanAnalytics";
import { computeLocalHovmoller } from "@/lib/verticalDiagnostics";
import type { HovmollerResult, NativeNetCDFClient } from "@/data/loaders/loadNativeNetCDF";

function alignCoordAxis(
  arr: ArrayLike<number> | undefined,
  targetLen: number,
  coarsenFactor?: number
): number[] {
  if (!arr || arr.length === 0 || targetLen <= 0) return [];
  if (arr.length === targetLen) return Array.from(arr, Number);
  if (coarsenFactor && coarsenFactor > 1) {
    const c = coarsenFlatArray(Array.from(arr, Number), coarsenFactor);
    if (c.length === targetLen) return c;
  }
  if (targetLen === 1) return [Number(arr[0])];
  const out = new Array<number>(targetLen);
  const maxSrc = arr.length - 1;
  for (let i = 0; i < targetLen; i++) {
    out[i] = Number(arr[Math.round((i / (targetLen - 1)) * maxSrc)]);
  }
  return out;
}

export interface HovmollerPanelProps {
  yearStart?: number;
  yearEnd?: number;
  stride?: number;
  onChartPresenceChange?: (hasChart: boolean) => void;
}

type HovKind = "depth_time" | "lon_time" | "lat_time";
type DepthScope = "point" | "global" | "basin" | "bbox";

const LAT_BAND_PRESETS: Array<{ zh: string; en: string; min: number; max: number }> = [
  { zh: "赤道 5°S–5°N", en: "Eq 5°S–5°N", min: -5, max: 5 },
  { zh: "中纬 30°N–45°N", en: "Mid 30°–45°N", min: 30, max: 45 },
  { zh: "南大洋 60°S–45°S", en: "SO 60°–45°S", min: -60, max: -45 },
];

const LON_BAND_PRESETS: Array<{ zh: string; en: string; min: number; max: number }> = [
  { zh: "太平洋 150°E–120°W", en: "Pac 150°E–120°W", min: 150, max: -120 },
  { zh: "大西洋 60°W–15°W", en: "Atl 60°W–15°W", min: -60, max: -15 },
  { zh: "全球", en: "Global", min: -180, max: 180 },
];

export const HovmollerPanel: React.FC<HovmollerPanelProps> = ({
  yearStart: propYearStart,
  yearEnd: propYearEnd,
  stride: propStride,
  onChartPresenceChange,
}) => {
  const zh = useLanguageStore((s) => s.language === "zh");

  const {
    initStore,
    variable,
    units,
    dataShape,
    dimNames,
    dimUnits,
    dimArrays,
    scalingFactors,
    zMeta,
  } = useGlobalStore(
    useShallow((s) => ({
      initStore: s.initStore,
      variable: s.variable,
      units: s.units,
      dataShape: s.dataShape,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      dimArrays: s.dimArrays,
      scalingFactors: s.scalingFactors,
      zMeta: s.zMeta,
    }))
  );

  const {
    multiFileInfo,
    selectedBasinId,
    customRegionBox,
    probeInfo,
    unitConversion,
    zSlice,
    coarsen,
    kernel,
  } = usePlotStore(
    useShallow((s) => ({
      multiFileInfo: s.multiFileInfo,
      selectedBasinId: s.selectedBasinId,
      customRegionBox: s.customRegionBox,
      probeInfo: s.probeInfo,
      unitConversion: s.unitConversion,
      zSlice: s.zSlice,
      coarsen: s.coarsen,
      kernel: s.kernel,
    }))
  );

  const ncModule = useZarrStore((s) => s.ncModule) as NativeNetCDFClient | null;
  const { zIdx } = useAxisIndices();
  const { xArray, rawYArray, zArray } = useGeoDimAxis();

  const fullZArray = useMemo(
    () => dimArrays[zIdx]?.slice(zSlice[0], zSlice[1] ?? undefined) ?? zArray,
    [dimArrays, zIdx, zSlice, zArray]
  );
  const isDepth = useMemo(
    () => detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === "depth",
    [dimNames, dimUnits, zIdx]
  );
  const toolCap = useMemo(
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
  const isMultiTimeMerged = Boolean(
    ncModule?.isNative &&
      multiFileInfo &&
      multiFileInfo.fileCount > 1 &&
      multiFileInfo.timeDim
  );
  const has4DBackend = Boolean(
    ncModule?.isNative &&
      typeof ncModule?.getHovmoller === "function" &&
      isDepth &&
      toolCap.hasTimeSeries
  );
  const hasLocalTime3D = Boolean(!isDepth && dataShape.length === 3 && dataShape[0] >= 2);
  const canDepthTime = Boolean(
    isDepth && (isMultiTimeMerged || has4DBackend) && typeof ncModule?.getHovmoller === "function"
  );
  const canAnyHov = Boolean(canDepthTime || isMultiTimeMerged || hasLocalTime3D);

  const [open, setOpen] = useState(true);
  const [kind, setKind] = useState<HovKind>(() => (canDepthTime ? "depth_time" : "lon_time"));
  const [depthScope, setDepthScope] = useState<DepthScope>("point");
  const [ptLat, setPtLat] = useState<string>("0");
  const [ptLon, setPtLon] = useState<string>("-140");
  const [basinId, setBasinId] = useState<number>(selectedBasinId || 2);
  const [latBandMin, setLatBandMin] = useState<string>("-5");
  const [latBandMax, setLatBandMax] = useState<string>("5");
  const [lonBandMin, setLonBandMin] = useState<string>("150");
  const [lonBandMax, setLonBandMax] = useState<string>("-120");
  const [depthIdx, setDepthIdx] = useState<number>(0);
  const [yStart, setYStart] = useState<number>(propYearStart ?? multiFileInfo?.yearMin ?? 2015);
  const [yEnd, setYEnd] = useState<number>(propYearEnd ?? multiFileInfo?.yearMax ?? 2024);
  const [stride, setStride] = useState<number>(propStride ?? 1);

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<HovmollerResult | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    abortRef.current?.abort();
    setResult(null);
    setErr(null);
    setBusy(false);
    setKind(canDepthTime ? "depth_time" : "lon_time");
    setDepthIdx(0);
  }, [initStore, variable, canDepthTime]);

  useEffect(() => {
    if (propYearStart !== undefined) setYStart(propYearStart);
    if (propYearEnd !== undefined) setYEnd(propYearEnd);
    if (propStride !== undefined) setStride(propStride);
  }, [propYearStart, propYearEnd, propStride]);

  useEffect(() => {
    if (selectedBasinId !== 0) setBasinId(selectedBasinId);
  }, [selectedBasinId]);

  useEffect(() => {
    if (probeInfo && Number.isFinite(probeInfo.lat) && Number.isFinite(probeInfo.lon)) {
      setPtLat(probeInfo.lat.toFixed(1));
      setPtLon(probeInfo.lon.toFixed(1));
    }
  }, [probeInfo?.lat, probeInfo?.lon]);

  useEffect(() => {
    onChartPresenceChange?.(Boolean(result));
  }, [result, onChartPresenceChange]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      onChartPresenceChange?.(false);
    };
  }, [onChartPresenceChange]);

  const dispUnit = formatDisplayUnit(result?.unit || units[0], unitConversion, {
    isDelta: false,
    isPercent: false,
  });

  // Live display-unit conversion applied at render time so switching K -> °C updates values & unit together
  const displayData = useMemo(() => {
    if (!result) return null;
    const conv = (v: number | null) =>
      v === null || !Number.isFinite(v)
        ? null
        : applyDisplayUnitConversion(v, unitConversion, { isDelta: false, isPercent: false });
    return result.data.map((row) => row.map(conv));
  }, [result, unitConversion]);

  const handleGenerate = async () => {
    if (!variable) return;
    setErr(null);
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    // Path A: Native backend streaming Hovmöller (multi-file OR single-file 4D)
    if ((isMultiTimeMerged || has4DBackend) && typeof ncModule?.getHovmoller === "function") {
      let mode: DepthScope = "global";
      let lat: number | null = null;
      let lon: number | null = null;
      let bbox: [number, number, number, number] | undefined;

      if (kind === "depth_time") {
        mode = depthScope;
        if (depthScope === "point") {
          lat = Number(ptLat);
          lon = Number(ptLon);
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
            setErr(zh ? "请输入有效的单点经纬度" : "Enter valid point lat/lon.");
            return;
          }
        } else if (depthScope === "bbox") {
          if (!customRegionBox) {
            setErr(zh ? "请先在「区域」标签框选区域" : "Define a region box first.");
            return;
          }
          bbox = [
            customRegionBox.latMin,
            customRegionBox.latMax,
            customRegionBox.lonMin,
            customRegionBox.lonMax,
          ];
        }
      } else if (kind === "lon_time") {
        const la0 = Number(latBandMin);
        const la1 = Number(latBandMax);
        if (!Number.isFinite(la0) || !Number.isFinite(la1)) {
          setErr(zh ? "请输入有效的纬度带范围" : "Enter valid latitude band.");
          return;
        }
        mode = "bbox";
        bbox = [Math.min(la0, la1), Math.max(la0, la1), -180, 180];
      } else {
        const lo0 = Number(lonBandMin);
        const lo1 = Number(lonBandMax);
        if (!Number.isFinite(lo0) || !Number.isFinite(lo1)) {
          setErr(zh ? "请输入有效的经度带范围" : "Enter valid longitude band.");
          return;
        }
        mode = "bbox";
        bbox = [-90, 90, lo0, lo1];
      }

      const zOffset = Math.max(0, Math.floor(zSlice[0] ?? 0));
      setBusy(true);
      try {
        const res = await ncModule.getHovmoller(
          {
            variable,
            kind,
            mode,
            lat,
            lon,
            basinId: mode === "basin" ? basinId : undefined,
            bbox,
            depthIdx: kind !== "depth_time" && isDepth ? zOffset + depthIdx : undefined,
            yearStart: isMultiTimeMerged ? yStart || null : null,
            yearEnd: isMultiTimeMerged ? yEnd || null : null,
            stride: Math.max(1, stride),
          },
          { signal: ctrl.signal }
        );
        if (ctrl.signal.aborted) return;

        // Store raw physical values; display-unit conversion is applied live via useMemo
        setResult(res);
      } catch (e: any) {
        if (e?.name !== "AbortError") {
          setErr(e?.message ?? String(e));
        }
      } finally {
        if (abortRef.current === ctrl) setBusy(false);
      }
      return;
    }

    // Path B: Local single-file 3D [time, lat, lon] Hovmöller
    if (kind === "depth_time") {
      setErr(
        zh
          ? "深度–时间霍夫莫勒图需要多期四维（含深度与时间）数据集"
          : "Depth–Time Hovmöller requires a multi-step 4D (depth + time) dataset."
      );
      return;
    }

    let rawData: ArrayLike<number> | null = null;
    try {
      rawData = GetCurrentArray();
    } catch {
      rawData = null;
    }
    if (!rawData || !rawYArray?.length || !xArray?.length || dataShape.length !== 3) {
      setErr(zh ? "当前数据缺少三维时间网格" : "Local 3D time grid is unavailable.");
      return;
    }

    // Read original raw scaling factor when an analysis overlay is active
    const rawScaling =
      usePlotStore.getState().origFieldMeta?.scaling ??
      useAnalysisStore.getState().originalScalingFactor ??
      (scalingFactors[0] ?? 0);
    const sf = Math.pow(10, rawScaling);
    const bbox =
      kind === "lon_time"
        ? {
            latMin: Math.min(Number(latBandMin), Number(latBandMax)),
            latMax: Math.max(Number(latBandMin), Number(latBandMax)),
            lonMin: -180,
            lonMax: 180,
          }
        : {
            latMin: -90,
            latMax: 90,
            lonMin: Number(lonBandMin),
            lonMax: Number(lonBandMax),
          };
    if (![bbox.latMin, bbox.latMax, bbox.lonMin, bbox.lonMax].every(Number.isFinite)) {
      setErr(zh ? "请输入有效的经纬度带数值" : "Enter valid band bounds.");
      return;
    }

    const kDepth = coarsen && kernel?.kernelDepth > 1 ? kernel.kernelDepth : undefined;
    const kSize = coarsen && kernel?.kernelSize > 1 ? kernel.kernelSize : undefined;
    const tCoords = alignCoordAxis(fullZArray ?? zArray ?? [], dataShape[0], kDepth);
    const yCoords = alignCoordAxis(rawYArray, dataShape[1], kSize);
    const xCoords = alignCoordAxis(xArray, dataShape[2], kSize);

    const tCalendar =
      getTimeCalendarFromMeta(zMeta as Record<string, any> | undefined, dimNames[zIdx]) ??
      getTimeCalendarFromMeta(multiFileInfo as Record<string, any> | null, dimNames[zIdx]);

    const local = computeLocalHovmoller({
      data: rawData,
      shape: dataShape,
      tArray: tCoords,
      tUnit: dimUnits[zIdx],
      tCalendar,
      yArray: yCoords,
      xArray: xCoords,
      axis: kind,
      regionType: "bbox",
      bbox,
    });
    if (!local) {
      setErr(zh ? "霍夫莫勒矩阵计算失败" : "Failed to compute Hovmöller diagram.");
      return;
    }

    const [nt, nSpace] = local.shape;
    const scaleRaw = (v: number) => v * sf;

    const spaceOrder = local.spaceCoords
      .map((c, idx) => ({ c, idx }))
      .filter((o) => Number.isFinite(o.c))
      .sort((a, b) => a.c - b.c);

    if (kind === "lon_time") {
      // X = longitude, Y = time ([nt, nLon]) matching backend convention (stored in raw physical units)
      const matrix: (number | null)[][] = [];
      for (let t = 0; t < nt; t++) {
        const row: (number | null)[] = [];
        const off = t * nSpace;
        for (let ci = 0; ci < spaceOrder.length; ci++) {
          const v = local.values[off + spaceOrder[ci].idx];
          row.push(Number.isFinite(v) ? scaleRaw(v) : null);
        }
        matrix.push(row);
      }
      setResult({
        kind: "lon_time",
        mode: "bbox",
        label: `Lat [${bbox.latMin}°, ${bbox.latMax}°]`,
        xAxisName: "longitude",
        yAxisName: "time",
        xUnit: "degrees_east",
        yUnit: "year",
        xValues: spaceOrder.map((o) => o.c),
        xLabels: spaceOrder.map((o) => `${o.c.toFixed(1)}°`),
        yValues: local.timeValues,
        yLabels: local.timeLabels,
        data: matrix,
        minVal: Number.isFinite(local.minVal) ? scaleRaw(local.minVal) : null,
        maxVal: Number.isFinite(local.maxVal) ? scaleRaw(local.maxVal) : null,
        unit: units[0] || "",
        elapsedMs: 0,
      });
    } else {
      // lat_time: X = time, Y = latitude ([nLat, nt]) matching backend convention (stored in raw physical units)
      const matrix: (number | null)[][] = [];
      for (let ri = 0; ri < spaceOrder.length; ri++) {
        const sIdx = spaceOrder[ri].idx;
        const row: (number | null)[] = [];
        for (let t = 0; t < nt; t++) {
          const v = local.values[t * nSpace + sIdx];
          row.push(Number.isFinite(v) ? scaleRaw(v) : null);
        }
        matrix.push(row);
      }
      setResult({
        kind: "lat_time",
        mode: "bbox",
        label: `Lon [${bbox.lonMin}°, ${bbox.lonMax}°]`,
        xAxisName: "time",
        yAxisName: "latitude",
        xUnit: "year",
        yUnit: "degrees_north",
        xValues: local.timeValues,
        xLabels: local.timeLabels,
        yValues: spaceOrder.map((o) => o.c),
        yLabels: spaceOrder.map((o) => `${o.c.toFixed(1)}°`),
        data: matrix,
        minVal: Number.isFinite(local.minVal) ? scaleRaw(local.minVal) : null,
        maxVal: Number.isFinite(local.maxVal) ? scaleRaw(local.maxVal) : null,
        unit: units[0] || "",
        elapsedMs: 0,
      });
    }
  };

  if (!canAnyHov) return null;

  return (
    <div className="rounded-xl border border-border/60 bg-muted/25 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between px-3 py-2 hover:bg-muted/40 transition-colors cursor-pointer"
      >
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Grid2x2 className="size-3.5 text-sky-500" />
          <span>{zh ? "霍夫莫勒图 (Hovmöller)" : "Hovmöller Diagram"}</span>
        </span>
        {open ? (
          <ChevronDown className="size-3.5 text-muted-foreground" />
        ) : (
          <ChevronRight className="size-3.5 text-muted-foreground" />
        )}
      </button>

      {open && (
        <div className="px-3 pb-3 pt-1 space-y-2.5 border-t border-border/50">
          {/* Kind pills */}
          <div className="grid grid-cols-3 gap-1">
            {([
              ["depth_time", zh ? "深度–时间" : "Depth–Time", canDepthTime],
              ["lon_time", zh ? "经度–时间" : "Lon–Time", true],
              ["lat_time", zh ? "纬度–时间" : "Lat–Time", true],
            ] as const).map(([k, lbl, enabled]) => (
              <button
                key={k}
                type="button"
                disabled={!enabled}
                title={
                  !enabled
                    ? zh
                      ? "需要含深度与多期时间步的四维数据集"
                      : "Requires depth-resolved multi-time dataset"
                    : undefined
                }
                onClick={() => {
                  setKind(k);
                  setErr(null);
                }}
                className={`h-7 rounded-lg border text-[10.5px] font-medium cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                  kind === k
                    ? "border-sky-500/60 bg-sky-500/15 text-sky-700 dark:text-sky-300 font-semibold"
                    : "border-border/60 bg-background/70 text-muted-foreground hover:text-foreground"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          {/* Depth-Time scope controls */}
          {kind === "depth_time" && (
            <div className="space-y-2">
              <div className="grid grid-cols-4 gap-1">
                {([
                  ["point", zh ? "单点" : "Point"],
                  ["global", zh ? "全球" : "Global"],
                  ["basin", zh ? "海盆" : "Basin"],
                  ["bbox", zh ? "框选" : "Box"],
                ] as const).map(([sc, lbl]) => (
                  <button
                    key={sc}
                    type="button"
                    disabled={sc === "bbox" && !customRegionBox}
                    onClick={() => setDepthScope(sc)}
                    className={`h-6.5 rounded-md border text-[10px] font-medium cursor-pointer transition-colors disabled:opacity-40 ${
                      depthScope === sc
                        ? "border-sky-500/60 bg-sky-500/15 text-sky-700 dark:text-sky-300 font-semibold"
                        : "border-border/60 bg-background/70 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {depthScope === "point" && (
                <div className="grid grid-cols-2 gap-1.5 text-[10.5px]">
                  <label className="space-y-0.5">
                    <span className="text-[10px] text-muted-foreground">{zh ? "纬度 (Lat)" : "Lat"}</span>
                    <input
                      type="number"
                      step="any"
                      value={ptLat}
                      onChange={(e) => setPtLat(e.target.value)}
                      className="w-full h-6.5 rounded-md border border-input bg-background/80 px-2 font-mono tabular-nums"
                    />
                  </label>
                  <label className="space-y-0.5">
                    <span className="text-[10px] text-muted-foreground">{zh ? "经度 (Lon)" : "Lon"}</span>
                    <input
                      type="number"
                      step="any"
                      value={ptLon}
                      onChange={(e) => setPtLon(e.target.value)}
                      className="w-full h-6.5 rounded-md border border-input bg-background/80 px-2 font-mono tabular-nums"
                    />
                  </label>
                </div>
              )}

              {depthScope === "basin" && (
                <select
                  value={basinId}
                  onChange={(e) => setBasinId(Number(e.target.value))}
                  className="w-full h-7 rounded-md border border-border bg-background/80 px-2 text-[10.5px]"
                >
                  {OCEAN_BASINS.filter((b) => b.id !== 0).map((b) => (
                    <option key={b.id} value={b.id}>
                      {zh ? b.nameZh : b.nameEn}
                    </option>
                  ))}
                </select>
              )}

              {depthScope === "bbox" && customRegionBox && (
                <div className="text-[10px] font-mono tabular-nums text-muted-foreground bg-background/60 rounded-md px-2 py-1 border border-border/50">
                  Lat [{customRegionBox.latMin}°, {customRegionBox.latMax}°] · Lon [{customRegionBox.lonMin}°, {customRegionBox.lonMax}°]
                </div>
              )}
            </div>
          )}

          {/* Lon-Time band controls */}
          {kind === "lon_time" && (
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-1">
                {LAT_BAND_PRESETS.map((pr) => (
                  <button
                    key={pr.en}
                    type="button"
                    onClick={() => {
                      setLatBandMin(String(pr.min));
                      setLatBandMax(String(pr.max));
                    }}
                    className="h-5.5 px-1.5 rounded-md border border-border/60 bg-background/70 hover:bg-muted text-[9.5px] font-mono text-foreground cursor-pointer"
                  >
                    {zh ? pr.zh : pr.en}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-1.5 text-[10.5px]">
                <label className="space-y-0.5">
                  <span className="text-[10px] text-muted-foreground">{zh ? "南纬 (Lat Min)" : "Lat Min"}</span>
                  <input
                    type="number"
                    value={latBandMin}
                    onChange={(e) => setLatBandMin(e.target.value)}
                    className="w-full h-6.5 rounded-md border border-input bg-background/80 px-2 font-mono tabular-nums"
                  />
                </label>
                <label className="space-y-0.5">
                  <span className="text-[10px] text-muted-foreground">{zh ? "北纬 (Lat Max)" : "Lat Max"}</span>
                  <input
                    type="number"
                    value={latBandMax}
                    onChange={(e) => setLatBandMax(e.target.value)}
                    className="w-full h-6.5 rounded-md border border-input bg-background/80 px-2 font-mono tabular-nums"
                  />
                </label>
              </div>
            </div>
          )}

          {/* Lat-Time band controls */}
          {kind === "lat_time" && (
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-1">
                {LON_BAND_PRESETS.map((pr) => (
                  <button
                    key={pr.en}
                    type="button"
                    onClick={() => {
                      setLonBandMin(String(pr.min));
                      setLonBandMax(String(pr.max));
                    }}
                    className="h-5.5 px-1.5 rounded-md border border-border/60 bg-background/70 hover:bg-muted text-[9.5px] font-mono text-foreground cursor-pointer"
                  >
                    {zh ? pr.zh : pr.en}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-1.5 text-[10.5px]">
                <label className="space-y-0.5">
                  <span className="text-[10px] text-muted-foreground">{zh ? "西经 (Lon Min)" : "Lon Min"}</span>
                  <input
                    type="number"
                    value={lonBandMin}
                    onChange={(e) => setLonBandMin(e.target.value)}
                    className="w-full h-6.5 rounded-md border border-input bg-background/80 px-2 font-mono tabular-nums"
                  />
                </label>
                <label className="space-y-0.5">
                  <span className="text-[10px] text-muted-foreground">{zh ? "东经 (Lon Max)" : "Lon Max"}</span>
                  <input
                    type="number"
                    value={lonBandMax}
                    onChange={(e) => setLonBandMax(e.target.value)}
                    className="w-full h-6.5 rounded-md border border-input bg-background/80 px-2 font-mono tabular-nums"
                  />
                </label>
              </div>
            </div>
          )}

          {/* Depth level selector when 4D lon_time / lat_time */}
          {kind !== "depth_time" && isDepth && fullZArray && fullZArray.length > 0 && (
            <label className="block space-y-0.5 text-[10px]">
              <span className="text-muted-foreground">{zh ? "深度层" : "Depth Level"}</span>
              <select
                value={depthIdx}
                onChange={(e) => setDepthIdx(Number(e.target.value))}
                className="w-full h-6.5 rounded-md border border-border bg-background/80 px-1.5 font-mono tabular-nums"
              >
                {Array.from(fullZArray).map((zv, zi) => (
                  <option key={zi} value={zi}>
                    #{zi + 1} · {Number(zv).toFixed(1)} {dimUnits[zIdx] || "m"}
                  </option>
                ))}
              </select>
            </label>
          )}

          {/* Multi-file year range & stride */}
          {isMultiTimeMerged && (
            <div className="grid grid-cols-3 gap-1.5 text-[10px]">
              <label className="flex flex-col gap-0.5">
                <span className="text-muted-foreground">{zh ? "起始年" : "Start"}</span>
                <input
                  type="number"
                  value={yStart}
                  onChange={(e) => setYStart(Number(e.target.value))}
                  className="h-6 rounded border border-border bg-background px-1.5 font-mono tabular-nums"
                />
              </label>
              <label className="flex flex-col gap-0.5">
                <span className="text-muted-foreground">{zh ? "结束年" : "End"}</span>
                <input
                  type="number"
                  value={yEnd}
                  onChange={(e) => setYEnd(Number(e.target.value))}
                  className="h-6 rounded border border-border bg-background px-1.5 font-mono tabular-nums"
                />
              </label>
              <label className="flex flex-col gap-0.5">
                <span className="text-muted-foreground">{zh ? "步长" : "Stride"}</span>
                <input
                  type="number"
                  min={1}
                  value={stride}
                  onChange={(e) => setStride(Math.max(1, Number(e.target.value)))}
                  className="h-6 rounded border border-border bg-background px-1.5 font-mono tabular-nums"
                />
              </label>
            </div>
          )}

          <Button
            size="sm"
            variant="default"
            disabled={busy || !variable}
            onClick={handleGenerate}
            className="w-full h-7.5 text-[11px] font-medium cursor-pointer bg-sky-600 hover:bg-sky-700 text-white"
          >
            {busy ? <Loader2 className="size-3.5 animate-spin mr-1.5" /> : <Grid2x2 className="size-3.5 mr-1.5" />}
            {zh ? "生成霍夫莫勒图" : "Generate Hovmöller"}
          </Button>

          {err && (
            <div className="text-[10.5px] text-rose-700 dark:text-rose-400 bg-rose-500/10 border border-rose-500/25 rounded-md px-2 py-1">
              {err}
            </div>
          )}

          {result && displayData && displayData.length > 0 && (
            <ScientificHeatmapChart
              title={
                result.kind === "depth_time"
                  ? zh
                    ? `${variable ?? ""} 深度–时间霍夫莫勒图`
                    : `${variable ?? ""} Depth–Time Hovmöller`
                  : result.kind === "lon_time"
                    ? zh
                      ? `${variable ?? ""} 经度–时间霍夫莫勒图`
                      : `${variable ?? ""} Lon–Time Hovmöller`
                    : zh
                      ? `${variable ?? ""} 纬度–时间霍夫莫勒图`
                      : `${variable ?? ""} Lat–Time Hovmöller`
              }
              subtitle={`${result.label}${result.mode === "basin" && BASIN_BY_ID[basinId] ? "" : ""} · ${displayData.length}×${displayData[0]?.length ?? 0}`}
              data={displayData}
              xValues={result.xValues}
              xLabels={result.xLabels}
              yValues={result.yValues}
              yLabels={result.yLabels}
              xAxisLabel={
                result.xAxisName === "longitude"
                  ? zh
                    ? "经度 (Lon)"
                    : "Longitude"
                  : zh
                    ? "时间 (Time)"
                    : "Time"
              }
              yAxisLabel={
                result.yAxisName === "depth"
                  ? zh
                    ? `深度 (${result.yUnit || "m"})`
                    : `Depth (${result.yUnit || "m"})`
                  : result.yAxisName === "latitude"
                    ? zh
                      ? "纬度 (Lat)"
                      : "Latitude"
                    : zh
                      ? "时间 (Time)"
                      : "Time"
              }
              unit={dispUnit}
              invertY={result.kind === "depth_time"}
              defaultContours={true}
              filePrefix={`${variable ?? "var"}_hovmoller_${result.kind}`}
            />
          )}
        </div>
      )}
    </div>
  );
};
