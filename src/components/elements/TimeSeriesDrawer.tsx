"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { Download, GripHorizontal, Image as ImageIcon, Loader2, Trash2, TrendingUp, X } from "lucide-react";
import { Button } from "@/components/ui/button-enhanced";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices, useGeoDimAxis } from "@/hooks";
import { useLanguageStore } from "@/lib/i18n";
import { decodeCFTime, computeOLS, exportSeriesToCsv } from "@/lib/oceanAnalytics";
import { detectVolumeAxisLayout, getToolSeriesCapabilities } from "@/lib/axisOrientation";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { GetCurrentArray } from "@/lib/helpers";
import { showToast } from "@/lib/toast";

const STATION_COLORS = ["#38bdf8", "#f97316", "#10b981", "#a78bfa", "#f43f5e", "#eab308"];

export interface TimeSeriesStation {
  id: string;
  color: string;
  lat: number;
  lon: number;
  depth: number | null;
  depthUnit: string;
  unit: string;
  labels: string[];
  xValues: number[];
  values: (number | null)[];
  trend: { slopePerYear: number; slopePerDecade: number; intercept: number; r2: number; pValue: number; n: number } | null;
}

const fmtVal = (v: number | null | undefined, digits = 2): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (Math.abs(v) >= 1000) return v.toFixed(0);
  if (Math.abs(v) >= 10) return v.toFixed(digits);
  return v.toFixed(Math.max(digits, 3));
};

const fmtCoord = (lat: number, lon: number, isGeo: boolean): string => {
  if (!isGeo) return `(${Math.round(lon)}, ${Math.round(lat)})`;
  const latStr = `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? "N" : "S"}`;
  const normLon = ((lon + 180) % 360 + 360) % 360 - 180;
  const lonStr = `${Math.abs(normLon).toFixed(1)}°${normLon >= 0 ? "E" : "W"}`;
  return `${latStr}, ${lonStr}`;
};

function exportSvgAsPng(svgEl: SVGSVGElement | null, fileName: string) {
  if (!svgEl) return;
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  const vb = svgEl.viewBox.baseVal;
  const w = vb.width || 720;
  const h = vb.height || 230;
  clone.setAttribute("width", String(w * 2));
  clone.setAttribute("height", String(h * 2));
  clone.style.background = "#ffffff";
  // Ensure legible dark text/lines on pure white export background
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

export const TimeSeriesDrawer: React.FC = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const {
    selectTS,
    multiFileInfo,
    unitConversion,
    animProg,
    zSlice,
    setSelectTS,
  } = usePlotStore(
    useShallow((s) => ({
      selectTS: s.selectTS,
      multiFileInfo: s.multiFileInfo,
      unitConversion: s.unitConversion,
      animProg: s.animProg,
      zSlice: s.zSlice,
      setSelectTS: s.setSelectTS,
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
  const ncModule = useZarrStore((s) => s.ncModule);
  const { zIdx } = useAxisIndices();
  const { xArray, rawYArray } = useGeoDimAxis();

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
  const fullDepthArray = useMemo(() => {
    if (cap.depthDimIdx < 0) return [];
    const raw = dimArrays[cap.depthDimIdx];
    if (!raw?.length) return [];
    return cap.depthDimIdx === zIdx ? Array.from(raw).slice(zSlice[0], zSlice[1] ?? undefined) : Array.from(raw);
  }, [cap.depthDimIdx, dimArrays, zIdx, zSlice]);
  const depthUnit = cap.depthDimIdx >= 0 ? (dimUnits[cap.depthDimIdx] || "m") : "";

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [stations, setStations] = useState<TimeSeriesStation[]>([]);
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
  const [panelPos, setPanelPos] = useState<{ x: number; y: number } | null>(null);

  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const reqIdRef = useRef(0);
  const colorCursorRef = useRef(0);

  // Open drawer automatically when selectTS turns ON
  useEffect(() => {
    if (selectTS && cap.hasTimeSeries) setDrawerOpen(true);
  }, [selectTS, cap.hasTimeSeries]);

  // Clear stations on dataset / variable change
  useEffect(() => {
    reqIdRef.current++;
    setStations([]);
    setErr(null);
    setBusy(false);
    setHoverIdx(null);
    colorCursorRef.current = 0;
    if (!cap.hasTimeSeries) setDrawerOpen(false);
  }, [initStore, variable, cap.hasTimeSeries]);

  // Sync default year range when multi-file metadata updates
  useEffect(() => {
    if (multiFileInfo?.yearMin && multiFileInfo?.yearMax) {
      setYearStart(multiFileInfo.yearMin);
      setYearEnd(multiFileInfo.yearMax);
      setStride(multiFileInfo.fileCount > 180 ? 3 : 1);
    } else {
      setYearStart("");
      setYearEnd("");
      setStride(1);
    }
  }, [multiFileInfo?.yearMin, multiFileInfo?.yearMax, multiFileInfo?.fileCount, variable]);

  // Keep depth selector aligned to active LayerBar depth before stations are picked
  useEffect(() => {
    if (!isDepthZ || !fullDepthArray.length || stations.length > 0) return;
    const idx = Math.max(0, Math.min(fullDepthArray.length - 1, Math.round(animProg * (fullDepthArray.length - 1))));
    setDepthIdx(idx);
  }, [animProg, isDepthZ, fullDepthArray.length, stations.length]);

  const conv = (v: number) => applyDisplayUnitConversion(v, unitConversion, { isDelta: false, isPercent: false });
  const convDelta = (v: number) => applyDisplayUnitConversion(v, unitConversion, { isDelta: true, isPercent: false });
  const dispUnit = formatDisplayUnit(stations[0]?.unit || units[0], unitConversion, { isDelta: false, isPercent: false });

  const nearestIdx = (arr: ArrayLike<number> | undefined, target: number): number => {
    if (!arr || arr.length === 0) return 0;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < arr.length; i++) {
      const d = Math.abs(Number(arr[i]) - target);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  };

  const extractAt = useCallback(
    async (lat: number, lon: number, overrideDepth?: number) => {
      if (!variable || !cap.hasTimeSeries) return;
      if (!rawYArray?.length || !xArray?.length) return;
      const reqId = ++reqIdRef.current;
      setDrawerOpen(true);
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
      const useDepth = cap.depthLen >= 2 ? Math.max(0, Math.min(cap.depthLen - 1, overrideDepth ?? depthIdx)) : null;

      // Fast path 1: Active 3D in-memory array IS the time dimension (works for Zarr, WASM, AND Native NetCDF!)
      if (cap.isTimeActiveZ && !(multiFileInfo && multiFileInfo.fileCount > 1)) {
        try {
          const rawArr = GetCurrentArray();
          const nz = dataShape[0] ?? 0;
          const ny = dataShape[1] ?? rawYArray.length;
          const nx = dataShape[2] ?? xArray.length;
          if (rawArr && nz >= 2 && ny > 0 && nx > 0) {
            const sf = Math.pow(10, scalingFactors[0] ?? 0);
            const tArr = dimArrays[cap.timeDimIdx >= 0 ? cap.timeDimIdx : zIdx] ?? [];
            const tUnit = dimUnits[cap.timeDimIdx >= 0 ? cap.timeDimIdx : zIdx] ?? "";
            const decoded = tUnit.toLowerCase().includes("since") ? decodeCFTime(tArr, tUnit) : null;
            const stride2d = ny * nx;
            const labels: string[] = [];
            const xValues: number[] = [];
            const values: (number | null)[] = [];
            const vx: number[] = [];
            const vy: number[] = [];
            for (let t = 0; t < nz; t++) {
              const rawV = Number(rawArr[t * stride2d + li * nx + lo]);
              const phys = Number.isFinite(rawV) ? rawV * sf : null;
              const lbl = decoded?.[t]?.label ?? (tArr[t] !== undefined ? String(Number(tArr[t]).toFixed(1)) : `#${t + 1}`);
              const xv = decoded?.[t]?.yearFrac ?? Number(tArr[t] ?? t);
              labels.push(lbl);
              xValues.push(xv);
              values.push(phys);
              if (phys !== null) { vx.push(xv); vy.push(phys); }
            }
            if (vx.length < 2) {
              setErr(zh ? "该像元为陆地或有效时间步不足" : "Land / insufficient valid timesteps at this cell");
              return;
            }
            const ols = vx.length >= 4 ? computeOLS(vx, vy) : null;
            const trend = ols ? {
              slopePerYear: ols.slope,
              slopePerDecade: ols.slope * 10,
              intercept: ols.intercept,
              r2: ols.r2,
              pValue: ols.pValue,
              n: vx.length,
            } : null;
            const latReal = Number(rawYArray[li] ?? lat);
            const lonReal = Number(xArray[lo] ?? lon);
            const id = `${latReal.toFixed(2)}_${lonReal.toFixed(2)}_d-1`;
            setInputLat(latReal.toFixed(2));
            setInputLon(lonReal.toFixed(2));
            setStations((prev) => {
              const existing = prev.find((s) => s.id === id);
              const color = existing?.color ?? STATION_COLORS[colorCursorRef.current++ % STATION_COLORS.length];
              const nextItem: TimeSeriesStation = {
                id,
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

      // Path 2: Native NetCDF backend (supports multi-file merged AND single-file 4D time×depth×lat×lon!)
      if (!ncModule?.getPointTimeSeries) {
        setErr(zh ? "当前数据源不支持跨文件/四维时间序列提取" : "Backend time series extraction unavailable for this source.");
        return;
      }
      setBusy(true);
      try {
        const res = await ncModule.getPointTimeSeries({
          variable,
          latIdx: li,
          lonIdx: lo,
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
        const id = `${res.lat.toFixed(2)}_${res.lon.toFixed(2)}_d${useDepth ?? -1}`;
        setInputLat(res.lat.toFixed(2));
        setInputLon(res.lon.toFixed(2));
        setStations((prev) => {
          const existing = prev.find((s) => s.id === id);
          const color = existing?.color ?? STATION_COLORS[colorCursorRef.current++ % STATION_COLORS.length];
          const nextItem: TimeSeriesStation = {
            id,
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
    [variable, cap, rawYArray, xArray, depthIdx, multiFileInfo, dataShape, scalingFactors, dimArrays, dimUnits, zIdx, units, ncModule, yearStart, yearEnd, stride, depthUnit, zh]
  );

  // Listen for map/globe/volume/PointProbe time-series pick events
  const extractRef = useRef(extractAt);
  extractRef.current = extractAt;
  useEffect(() => {
    const onPick = (ev: Event) => {
      const detail = (ev as CustomEvent<{ lat: number; lon: number; depthIdx?: number }>).detail;
      if (!detail || !Number.isFinite(detail.lat) || !Number.isFinite(detail.lon)) return;
      void extractRef.current(detail.lat, detail.lon, detail.depthIdx);
    };
    window.addEventListener("pelagic:pick-timeseries", onPick);
    return () => window.removeEventListener("pelagic:pick-timeseries", onPick);
  }, []);

  if (!plotOn || !cap.hasTimeSeries || (!drawerOpen && !selectTS)) return null;

  const onHeaderDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button, input, select")) return;
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: rect.left, oy: rect.top };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onHeaderMove = (e: React.PointerEvent) => {
    if (!dragRef.current) return;
    const x = Math.max(8, Math.min(window.innerWidth - 220, dragRef.current.ox + (e.clientX - dragRef.current.sx)));
    const y = Math.max(36, Math.min(window.innerHeight - 120, dragRef.current.oy + (e.clientY - dragRef.current.sy)));
    setPanelPos({ x, y });
  };
  const onHeaderUp = () => { dragRef.current = null; };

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
    setDrawerOpen(false);
    setSelectTS(false);
  };

  // Build unified SVG geometry across all stations
  const W = 720, H = 224, pL = 62, pR = 20, pT = 18, pB = 40;
  const plotW = W - pL - pR;
  const plotH = H - pT - pB;

  let yMin0 = Infinity, yMax0 = -Infinity, xMin = Infinity, xMax = -Infinity;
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
  if (!Number.isFinite(yMin0)) { yMin0 = 0; yMax0 = 1; }
  if (yMax0 === yMin0) { yMin0 -= 0.5; yMax0 += 0.5; }
  const yPad = (yMax0 - yMin0) * 0.08;
  const yMin = yMin0 - yPad;
  const yMax = yMax0 + yPad;
  if (!Number.isFinite(xMin) || !Number.isFinite(xMax) || xMax === xMin) { xMin = 0; xMax = 1; }
  const xSpan = xMax - xMin || 1;
  const toX = (x: number) => pL + ((x - xMin) / xSpan) * plotW;
  const toY = (y: number) => pT + (1 - (y - yMin) / (yMax - yMin || 1)) * plotH;

  const refSt = stations[stations.length - 1];
  const nLabels = refSt?.labels.length ?? 0;
  const xTickIndices = (() => {
    if (nLabels <= 1) return nLabels === 1 ? [0] : [];
    const targetTicks = Math.min(7, nLabels);
    const set = new Set<number>([0, nLabels - 1]);
    for (let k = 1; k < targetTicks - 1; k++) {
      set.add(Math.round((k / (targetTicks - 1)) * (nLabels - 1)));
    }
    return Array.from(set).sort((a, b) => a - b);
  })();

  const handleExportCsv = () => {
    if (!stations.length) return;
    const base = stations[0];
    if (stations.length === 1) {
      exportSeriesToCsv(
        `${variable ?? "var"}_timeseries_${base.lat.toFixed(1)}_${base.lon.toFixed(1)}.csv`,
        "time",
        `${variable ?? "value"}${dispUnit ? `_${dispUnit}` : ""}`,
        base.labels,
        base.values.map((v) => (v === null ? NaN : conv(v)))
      );
    } else {
      const header = ["time", ...stations.map((s) => `${variable}_${s.lat.toFixed(1)}_${s.lon.toFixed(1)}`)].join(",");
      const rows = [header];
      for (let i = 0; i < base.labels.length; i++) {
        const vals = stations.map((s) => {
          const v = s.values[i];
          return v !== null && Number.isFinite(v) ? String(conv(v)) : "";
        });
        rows.push([base.labels[i], ...vals].join(","));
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
      style={
        panelPos
          ? { left: panelPos.x, top: panelPos.y }
          : { left: "50%", bottom: 96, transform: "translateX(-50%)" }
      }
      className="fixed z-[66] w-[min(780px,calc(100vw-160px))] rounded-2xl border border-border/75 bg-popover/90 backdrop-blur-2xl text-popover-foreground shadow-2xl overflow-hidden text-xs select-none"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Header */}
      <div
        className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-border/60 bg-muted/25 cursor-move"
        onPointerDown={onHeaderDown}
        onPointerMove={onHeaderMove}
        onPointerUp={onHeaderUp}
      >
        <div className="flex items-center gap-2 min-w-0">
          <GripHorizontal className="size-3.5 text-muted-foreground shrink-0" />
          <TrendingUp className="size-3.5 text-sky-500 shrink-0" />
          <span className="font-semibold text-xs truncate">
            {zh ? "时间序列" : "Time Series"}
          </span>
          {variable && (
            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-muted/80 text-muted-foreground truncate">
              {variable}{dispUnit ? ` [${dispUnit}]` : ""}
            </span>
          )}
          <span className="hidden sm:inline text-[10px] text-sky-600 dark:text-sky-400 font-medium">
            {selectTS ? (zh ? "· 点击地图/球面/体渲染采样" : "· Click map/globe/volume to sample") : ""}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {stations.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => setShowTrend((v) => !v)}
                className={`h-6 px-2 rounded-md border text-[10px] font-medium cursor-pointer transition-colors ${
                  showTrend
                    ? "border-orange-500/40 bg-orange-500/15 text-orange-700 dark:text-orange-400"
                    : "border-border/70 text-muted-foreground hover:text-foreground"
                }`}
              >
                {zh ? "趋势线" : "Trend"}
              </button>
              <Button variant="ghost" size="sm" className="h-6 px-1.5 text-[10px] gap-1 cursor-pointer" onClick={handleExportCsv}>
                <Download className="size-3" />
                CSV
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-[10px] gap-1 cursor-pointer"
                onClick={() => {
                  exportSvgAsPng(svgRef.current, `${variable ?? "var"}_timeseries.png`);
                  showToast(zh ? "已导出时间序列 PNG" : "Exported time series PNG", "success");
                }}
              >
                <ImageIcon className="size-3" />
                PNG
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 rounded-md text-muted-foreground hover:text-rose-500 cursor-pointer"
                title={zh ? "清空曲线" : "Clear curves"}
                onClick={() => { setStations([]); setHoverIdx(null); colorCursorRef.current = 0; }}
              >
                <Trash2 className="size-3" />
              </Button>
            </>
          )}
          <Button variant="ghost" size="icon" className="h-6 w-6 rounded-full cursor-pointer" onClick={handleClose}>
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Controls bar */}
      <div className="flex flex-wrap items-center gap-2 px-3.5 py-2 border-b border-border/45 bg-muted/10 text-[10.5px]">
        {fullDepthArray.length > 0 && (
          <label className="inline-flex items-center gap-1">
            <span className="text-muted-foreground">{zh ? "深度层" : "Depth"}</span>
            <select
              value={depthIdx}
              onChange={(e) => {
                const next = Number(e.target.value);
                setDepthIdx(next);
                if (stations.length > 0) {
                  const last = stations[stations.length - 1];
                  void extractAt(last.lat, last.lon, next);
                }
              }}
              className="h-6 max-w-[145px] rounded border border-border bg-background px-1 font-mono tabular-nums text-[10.5px]"
            >
              {fullDepthArray.map((dv, i) => (
                <option key={i} value={i}>
                  #{i + 1} · {Number(dv).toFixed(1)} {depthUnit}
                </option>
              ))}
            </select>
          </label>
        )}

        {multiFileInfo && multiFileInfo.fileCount > 1 && (
          <>
            <label className="inline-flex items-center gap-1">
              <span className="text-muted-foreground">{zh ? "年份" : "Years"}</span>
              <input
                type="number"
                value={yearStart}
                onChange={(e) => setYearStart(e.target.value === "" ? "" : Number(e.target.value))}
                className="h-6 w-14 rounded border border-border bg-background px-1 font-mono tabular-nums"
              />
              <span className="text-muted-foreground">–</span>
              <input
                type="number"
                value={yearEnd}
                onChange={(e) => setYearEnd(e.target.value === "" ? "" : Number(e.target.value))}
                className="h-6 w-14 rounded border border-border bg-background px-1 font-mono tabular-nums"
              />
            </label>
            <select
              value={stride}
              onChange={(e) => setStride(Number(e.target.value))}
              className="h-6 rounded border border-border bg-background px-1 font-mono text-[10.5px]"
            >
              {multiFileInfo.cadence === "annual" ? (
                <>
                  <option value={1}>{zh ? "逐年" : "1 yr"}</option>
                  <option value={2}>{zh ? "每2年" : "2 yr"}</option>
                  <option value={5}>{zh ? "每5年" : "5 yr"}</option>
                </>
              ) : (
                <>
                  <option value={1}>{zh ? "逐月" : "1 mo"}</option>
                  <option value={3}>{zh ? "逐季" : "3 mo"}</option>
                  <option value={6}>{zh ? "半年" : "6 mo"}</option>
                  <option value={12}>{zh ? "逐年" : "12 mo"}</option>
                </>
              )}
            </select>
          </>
        )}

        <div className="inline-flex items-center gap-1 ml-auto">
          <span className="text-muted-foreground">{zh ? "纬" : "Lat"}</span>
          <input
            type="text"
            value={inputLat}
            placeholder="0.0"
            onChange={(e) => setInputLat(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") handleManualExtract(); }}
            className="h-6 w-14 rounded border border-border bg-background px-1 font-mono tabular-nums"
          />
          <span className="text-muted-foreground">{zh ? "经" : "Lon"}</span>
          <input
            type="text"
            value={inputLon}
            placeholder="-150.0"
            onChange={(e) => setInputLon(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") handleManualExtract(); }}
            className="h-6 w-14 rounded border border-border bg-background px-1 font-mono tabular-nums"
          />
          <Button size="sm" disabled={busy} onClick={handleManualExtract} className="h-6 px-2 text-[10.5px] gap-1 cursor-pointer">
            {busy && <Loader2 className="size-3 animate-spin" />}
            {zh ? "提取" : "Plot"}
          </Button>
        </div>
      </div>

      {/* Chart body */}
      <div className="p-3 space-y-2">
        {err && (
          <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[10.5px] text-rose-700 dark:text-rose-400">
            {err}
          </div>
        )}

        {stations.length === 0 ? (
          <div className="h-[175px] rounded-xl border border-dashed border-border/70 bg-muted/20 flex flex-col items-center justify-center gap-1.5 text-muted-foreground">
            {busy ? (
              <div className="inline-flex items-center gap-2 text-sky-600 dark:text-sky-400">
                <Loader2 className="size-4 animate-spin" />
                <span>{zh ? "正在提取时间序列…" : "Extracting time series…"}</span>
              </div>
            ) : (
              <>
                <TrendingUp className="size-5 opacity-60" />
                <span className="text-xs font-medium text-foreground/80">
                  {zh ? "点击球面、平面地图或体渲染中的任意点位绘制时间序列" : "Click any point on Sphere, Flat Map, or 3D Volume to plot Time Series"}
                </span>
                <span className="text-[10.5px]">
                  {zh ? `支持连续点选多站点叠加对比 · 共 ${cap.timeLen} 个时间步` : `Click multiple points to compare · ${cap.timeLen} timesteps`}
                </span>
              </>
            )}
          </div>
        ) : (
          <div className="relative">
            <svg
              ref={svgRef}
              viewBox={`0 0 ${W} ${H}`}
              className="w-full h-[224px] rounded-xl border border-border/60 bg-background/70"
              onMouseMove={(e) => {
                if (!refSt || refSt.xValues.length === 0) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const frac = ((e.clientX - rect.left) / rect.width * W - pL) / plotW;
                if (frac < -0.02 || frac > 1.02) { setHoverIdx(null); return; }
                const targetX = xMin + Math.max(0, Math.min(1, frac)) * xSpan;
                let best = 0, bestD = Infinity;
                for (let i = 0; i < refSt.xValues.length; i++) {
                  const d = Math.abs(refSt.xValues[i] - targetX);
                  if (d < bestD) { bestD = d; best = i; }
                }
                setHoverIdx(best);
              }}
              onMouseLeave={() => setHoverIdx(null)}
            >
              {/* Y-axis gridlines & clear labels */}
              {[0, 0.25, 0.5, 0.75, 1].map((f) => {
                const y = pT + f * plotH;
                const yv = yMax - f * (yMax - yMin);
                return (
                  <g key={`y-${f}`}>
                    <line x1={pL} x2={pL + plotW} y1={y} y2={y} stroke="currentColor" strokeOpacity={0.12} strokeDasharray={f === 1 ? undefined : "3 3"} />
                    <text x={pL - 8} y={y + 3.5} textAnchor="end" fontSize={10.5} fontWeight={500} className="fill-foreground/85 font-mono">
                      {fmtVal(yv, 2)}
                    </text>
                  </g>
                );
              })}

              {/* X-axis ticks & clear date/year labels */}
              {xTickIndices.map((idx) => {
                const x = toX(refSt.xValues[idx]);
                const lbl = refSt.labels[idx] ?? "";
                const anchor = idx === 0 ? "start" : idx === nLabels - 1 ? "end" : "middle";
                return (
                  <g key={`x-${idx}`}>
                    <line x1={x} x2={x} y1={pT} y2={pT + plotH} stroke="currentColor" strokeOpacity={0.08} />
                    <line x1={x} x2={x} y1={pT + plotH} y2={pT + plotH + 4} stroke="currentColor" strokeOpacity={0.45} />
                    <text x={x} y={pT + plotH + 17} textAnchor={anchor} fontSize={10.5} fontWeight={500} className="fill-foreground/85 font-mono">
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
                x={14}
                y={pT + plotH / 2}
                textAnchor="middle"
                fontSize={10.5}
                fontWeight={600}
                transform={`rotate(-90 14 ${pT + plotH / 2})`}
                className="fill-foreground/90"
              >
                {`${variable ?? ""}${dispUnit ? ` [${dispUnit}]` : ""}`}
              </text>
              <text
                x={pL + plotW / 2}
                y={H - 4}
                textAnchor="middle"
                fontSize={10.5}
                fontWeight={600}
                className="fill-foreground/80"
              >
                {zh ? "时间 (Time)" : "Time"}
              </text>

              {/* Curves & optional OLS trend lines */}
              {stations.map((st) => {
                let dPath = "";
                let pen = false;
                for (let i = 0; i < st.values.length; i++) {
                  const v = st.values[i];
                  if (v === null || !Number.isFinite(v)) { pen = false; continue; }
                  dPath += `${pen ? "L" : "M"}${toX(st.xValues[i]).toFixed(1)},${toY(conv(v)).toFixed(1)}`;
                  pen = true;
                }
                const stSpanYr = st.xValues.length >= 2 ? Math.abs(st.xValues[st.xValues.length - 1] - st.xValues[0]) : 0;
                return (
                  <g key={st.id}>
                    <path d={dPath} fill="none" stroke={st.color} strokeWidth={2.0} strokeLinejoin="round" />
                    {st.values.length <= 28 &&
                      st.values.map((v, i) =>
                        v !== null && Number.isFinite(v) ? (
                          <circle key={i} cx={toX(st.xValues[i])} cy={toY(conv(v))} r={2.6} fill={st.color} />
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
                        strokeWidth={1.5}
                        strokeDasharray="5 4"
                      />
                    )}
                  </g>
                );
              })}

              {/* Interactive hover crosshair */}
              {hoverIdx !== null && refSt && refSt.xValues[hoverIdx] !== undefined && (
                <g>
                  <line
                    x1={toX(refSt.xValues[hoverIdx])}
                    x2={toX(refSt.xValues[hoverIdx])}
                    y1={pT}
                    y2={pT + plotH}
                    stroke="#38bdf8"
                    strokeOpacity={0.7}
                    strokeDasharray="3 2"
                  />
                  {stations.map((st) => {
                    const v = st.values[hoverIdx];
                    if (v === null || v === undefined || !Number.isFinite(v)) return null;
                    return (
                      <circle
                        key={`hv-${st.id}`}
                        cx={toX(st.xValues[hoverIdx])}
                        cy={toY(conv(v))}
                        r={4.2}
                        fill={st.color}
                        stroke="#ffffff"
                        strokeWidth={1.5}
                      />
                    );
                  })}
                </g>
              )}
            </svg>

            {/* Hover floating readout */}
            {hoverIdx !== null && refSt && (
              <div className="pointer-events-none absolute top-2 right-3 rounded-lg border border-border/75 bg-popover/95 backdrop-blur-md px-2.5 py-1.5 shadow-lg text-[10.5px] font-mono tabular-nums space-y-0.5">
                <div className="font-semibold text-foreground">{refSt.labels[hoverIdx]}</div>
                {stations.map((st) => {
                  const v = st.values[hoverIdx];
                  return (
                    <div key={`tip-${st.id}`} className="flex items-center gap-1.5">
                      <span className="size-2 rounded-full shrink-0" style={{ backgroundColor: st.color }} />
                      <span className="text-muted-foreground">{fmtCoord(st.lat, st.lon, borderCompatible)}:</span>
                      <span className="font-semibold text-foreground">
                        {v !== null && v !== undefined && Number.isFinite(v) ? `${fmtVal(conv(v), 3)} ${dispUnit}` : "NaN"}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Station chips with trend summary */}
        {stations.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {stations.map((st) => {
              const spanYr = st.xValues.length >= 2 ? Math.abs(st.xValues[st.xValues.length - 1] - st.xValues[0]) : 0;
              return (
                <div
                  key={st.id}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-muted/45 px-2.5 py-0.5 text-[10px] font-mono tabular-nums"
                >
                  <span className="size-2 rounded-full shrink-0" style={{ backgroundColor: st.color }} />
                  <span className="font-medium text-foreground">{fmtCoord(st.lat, st.lon, borderCompatible)}</span>
                  {st.depth !== null && (
                    <span className="text-muted-foreground">
                      @{Number(st.depth).toFixed(0)}{st.depthUnit ? ` ${st.depthUnit}` : "m"}
                    </span>
                  )}
                  {st.trend && spanYr >= 2 ? (
                    <span className="text-orange-600 dark:text-orange-400">
                      {convDelta(st.trend.slopePerDecade) >= 0 ? "+" : ""}
                      {convDelta(st.trend.slopePerDecade).toFixed(3)}/10yr (p={st.trend.pValue < 0.001 ? "<0.001" : st.trend.pValue.toFixed(3)})
                    </span>
                  ) : st.trend ? (
                    <span className="text-muted-foreground">{zh ? "单年内变化" : "intra-annual"}</span>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setStations((prev) => prev.filter((x) => x.id !== st.id))}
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
    </div>
  );
};
