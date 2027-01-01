"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RiCloseLargeLine } from "react-icons/ri";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button-enhanced";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices, useGeoDimAxis } from "@/hooks";
import { GetCurrentArray } from "@/lib/helpers";
import { isCurrentArrayFresh, ensureFreshCurrentArray } from "@/data/zarr/GetArray";
import { useLanguageStore } from "@/lib/i18n";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { alignCoordToLength } from "@/lib/verticalDiagnostics";
import { BASIN_BY_ID, buildGridBasinMask } from "@/lib/oceanBasins";
import { getDisplayUnitOpts, shouldFlipFlatY } from "./colorbarUtils";

const ROW_H = 26;
const COL_W = 82;
const IDX_W = 72;
const HDR_H = 30;
const OVERSCAN_R = 5;
const OVERSCAN_C = 3;

export const ArrayGridModal = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const open = usePlotStore((s) => s.showArrayGrid);
  const setOpen = usePlotStore((s) => s.setShowArrayGrid);
  const unitConv = usePlotStore((s) => s.unitConversion);
  const temporalMode = usePlotStore((s) => s.temporalMode);
  const diffMeta = usePlotStore((s) => s.diffMeta);
  const selectedBasinId = usePlotStore((s) => s.selectedBasinId);
  const sliceZPos = usePlotStore((s) => s.sliceZPos);
  const { dataShape, variable, units, dimNames, scalingFactors, flipY, gear1ActivePlane, volumeFastFrameActive, dataVersion } = useGlobalStore();
  const { analysisMode, analysisArray, analysisShape, analysisInfo, analysisDim } = useAnalysisStore();
  const ndSlices = useZarrStore((s) => s.ndSlices);
  const { xArray, yArray, rawYArray, zArray } = useGeoDimAxis();
  const { xIdx, yIdx, zIdx } = useAxisIndices();
  const hasAnalysisField = Boolean(
    analysisMode && analysisArray && analysisArray.length > 1 && analysisShape.length >= 2
  );
  const activeAnalysisOp = hasAnalysisField
    ? analysisInfo?.operation === "Convolution"
      ? analysisInfo?.kernelOp
      : analysisInfo?.operation
    : undefined;
  const unitOpts = useMemo(
    () => getDisplayUnitOpts(temporalMode, diffMeta?.op, activeAnalysisOp),
    [temporalMode, diffMeta?.op, activeAnalysisOp]
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewSize, setViewSize] = useState({ w: 980, h: 520 });
  const [zLevel, setZLevel] = useState<number | null>(null);
  const [jumpR, setJumpR] = useState("0");
  const [jumpC, setJumpC] = useState("0");
  const [hydratedRaw, setHydratedRaw] = useState<ArrayLike<number> | null>(null);
  const [hydrating, setHydrating] = useState(false);

  const activeShape = hasAnalysisField ? analysisShape : dataShape;
  const is3D = activeShape.length >= 3 && activeShape[0] > 1;
  const nz = activeShape.length >= 3 ? activeShape[0] : 1;
  const ny = activeShape.length >= 3 ? activeShape[1] : (activeShape[0] ?? 1);
  const nx = activeShape.length >= 3 ? activeShape[2] : (activeShape[1] ?? 1);
  const isNonSpatialAnalysis = Boolean(hasAnalysisField && (analysisDim === 1 || analysisDim === 2));
  const effFlipY = shouldFlipFlatY(hasAnalysisField, analysisDim, flipY);

  const alignedX = useMemo(() => (xArray?.length ? alignCoordToLength(xArray, nx, true) : undefined), [xArray, nx]);
  const alignedY = useMemo(() => (yArray?.length ? alignCoordToLength(yArray, ny) : undefined), [yArray, ny]);
  const alignedRawY = useMemo(() => (rawYArray?.length ? alignCoordToLength(rawYArray, ny) : undefined), [rawYArray, ny]);
  const alignedZ = useMemo(() => (zArray?.length ? alignCoordToLength(zArray, nz) : undefined), [zArray, nz]);

  useEffect(() => {
    setZLevel(null);
    setScrollTop(0);
    setScrollLeft(0);
    setJumpR("0");
    setJumpC("0");
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
      scrollRef.current.scrollLeft = 0;
    }
  }, [variable, nz, ny, nx, hasAnalysisField]);
  const safeZ = Math.max(
    0,
    Math.min(nz - 1, zLevel ?? Math.round(sliceZPos * Math.max(nz - 1, 1)))
  );
  const displayUnit = formatDisplayUnit(units?.[0], unitConv, unitOpts);

  // Hydrate CacheStore when stale under Gear-1 (4D) / Gear-1.5 (3D Volume) so Frame 0 is never shown for Frame k
  const canUseGear1Direct =
    !hasAnalysisField &&
    Boolean(
      gear1ActivePlane?.data &&
        gear1ActivePlane.data.length === ny * nx &&
        (!is3D || safeZ === gear1ActivePlane.zIndex)
    );

  useEffect(() => {
    const zs = useZarrStore.getState();
    const isStaticMem =
      !volumeFastFrameActive &&
      !gear1ActivePlane &&
      !zs.cachedSliceSignature &&
      !zs.ncModule &&
      !zs.useNC &&
      Boolean(GetCurrentArray()?.length);
    if (!open || hasAnalysisField || canUseGear1Direct || isCurrentArrayFresh() || isStaticMem) {
      setHydratedRaw(null);
      setHydrating(false);
      return;
    }
    const ac = new AbortController();
    let cancelled = false;
    setHydrating(true);
    void (async () => {
      try {
        const res = (await ensureFreshCurrentArray(undefined, ac.signal)) as unknown;
        if (cancelled) return;
        const arr =
          res &&
          typeof (res as ArrayLike<number>).length === "number" &&
          (res as ArrayLike<number>).length > 0
            ? (res as ArrayLike<number>)
            : GetCurrentArray();
        setHydratedRaw(arr ?? null);
      } catch {
        // Ignore abort / transient hydration error
      } finally {
        if (!cancelled) setHydrating(false);
      }
    })();
    return () => {
      cancelled = true;
      try { ac.abort(); } catch {}
    };
  }, [open, hasAnalysisField, canUseGear1Direct, variable, volumeFastFrameActive, dataVersion, ndSlices]);

  const basinMask = useMemo(() => {
    if (isNonSpatialAnalysis || selectedBasinId === 0 || !alignedRawY || !alignedX || alignedRawY.length !== ny || alignedX.length !== nx) {
      return null;
    }
    return buildGridBasinMask(selectedBasinId, alignedRawY, alignedX);
  }, [isNonSpatialAnalysis, selectedBasinId, alignedRawY, alignedX, ny, nx]);

  const basinBadge =
    selectedBasinId !== 0 && !isNonSpatialAnalysis
      ? (zh ? BASIN_BY_ID[selectedBasinId]?.nameZh : BASIN_BY_ID[selectedBasinId]?.nameEn)
      : null;

  const sliceData = useMemo(() => {
    if (!open || typeof document === "undefined" || hydrating) return null;
    let raw: ArrayLike<number> | null = null;
    let sf = Math.pow(10, scalingFactors?.[0] ?? 0);
    let sliceOffset = is3D ? safeZ * ny * nx : 0;
    if (hasAnalysisField) {
      raw = analysisArray;
    } else if (canUseGear1Direct && gear1ActivePlane?.data) {
      raw = gear1ActivePlane.data;
      sf = 1;
      sliceOffset = 0;
    } else {
      try {
        raw = hydratedRaw ?? (isCurrentArrayFresh() ? GetCurrentArray() : null);
      } catch {
        return null;
      }
    }
    if (!raw || raw.length === 0) return null;
    let minV = Infinity;
    let maxV = -Infinity;
    let sum = 0;
    let valid = 0;
    let nanCount = 0;
    const total = ny * nx;
    for (let i = 0; i < total; i++) {
      if (basinMask && !basinMask[i]) {
        nanCount++;
        continue;
      }
      const idx = sliceOffset + i;
      const v0 = idx < raw.length ? Number(raw[idx]) : NaN;
      if (!Number.isFinite(v0)) {
        nanCount++;
        continue;
      }
      const v = applyDisplayUnitConversion(v0 * sf, unitConv, unitOpts);
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
      sum += v;
      valid++;
    }
    return {
      raw,
      sf,
      sliceOffset,
      minV: Number.isFinite(minV) ? minV : null,
      maxV: Number.isFinite(maxV) ? maxV : null,
      meanV: valid > 0 ? sum / valid : null,
      nanCount,
    };
  }, [open, hydrating, hasAnalysisField, analysisArray, canUseGear1Direct, gear1ActivePlane, hydratedRaw, safeZ, ny, nx, is3D, scalingFactors, unitConv, unitOpts, basinMask, dataVersion, ndSlices]);

  if (!open || typeof document === "undefined") return null;

  const rStart = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN_R);
  const rEnd = Math.min(ny, Math.ceil((scrollTop + viewSize.h) / ROW_H) + OVERSCAN_R);
  const cStart = Math.max(0, Math.floor(scrollLeft / COL_W) - OVERSCAN_C);
  const cEnd = Math.min(nx, Math.ceil((scrollLeft + viewSize.w) / COL_W) + OVERSCAN_C);

  const visibleRows = Array.from({ length: Math.max(0, rEnd - rStart) }, (_, i) => rStart + i);
  const visibleCols = Array.from({ length: Math.max(0, cEnd - cStart) }, (_, i) => cStart + i);

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    setScrollTop(el.scrollTop);
    setScrollLeft(el.scrollLeft);
    if (el.clientWidth !== viewSize.w || el.clientHeight !== viewSize.h) {
      setViewSize({ w: el.clientWidth, h: el.clientHeight });
    }
  };

  const jumpTo = (r: number, c: number) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({
      top: Math.max(0, Math.min(ny - 1, r)) * ROW_H,
      left: Math.max(0, Math.min(nx - 1, c)) * COL_W,
      behavior: "smooth",
    });
  };

  const exportCsv = () => {
    if (!sliceData) return;
    const cList = Array.from({ length: nx }, (_, c) => c);
    const header = [
      "coord",
      ...cList.map((c) => {
        const xv = alignedX?.[c];
        return Number.isFinite(xv) ? Number(xv).toFixed(2) : String(c);
      }),
    ];
    const lines = [header.join(",")];
    for (let r = 0; r < ny; r++) {
      const rawR = effFlipY ? ny - 1 - r : r;
      const yv = alignedY?.[r];
      const lbl = Number.isFinite(yv) ? Number(yv).toFixed(2) : String(r);
      const vals = cList.map((c) => {
        const idx2d = rawR * nx + c;
        if (basinMask && !basinMask[idx2d]) return "NaN";
        const idx = sliceData.sliceOffset + idx2d;
        const v0 = idx < sliceData.raw.length ? Number(sliceData.raw[idx]) : NaN;
        if (!Number.isFinite(v0)) return "NaN";
        return applyDisplayUnitConversion(v0 * sliceData.sf, unitConv, unitOpts).toPrecision(6);
      });
      lines.push([lbl, ...vals].join(","));
    }
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${variable ?? "grid"}_z${safeZ}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/55 backdrop-blur-xs p-4"
      onClick={() => setOpen(false)}
    >
      <div
        className="w-[min(1080px,96vw)] h-[min(760px,88vh)] flex flex-col rounded-2xl border border-border bg-popover text-popover-foreground shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-border/70">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold truncate flex items-center gap-2">
              <span>{zh ? "数组表格" : "Array Grid"} — {variable ?? "—"} {displayUnit ? `[${displayUnit}]` : ""}</span>
              {hasAnalysisField && activeAnalysisOp && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/25 shrink-0">
                  {activeAnalysisOp}
                </span>
              )}
              {basinBadge && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-sky-500/15 text-sky-700 dark:text-sky-400 border border-sky-500/25 shrink-0">
                  {basinBadge}
                </span>
              )}
            </h3>
            {sliceData && (
              <p className="text-[11px] font-mono text-muted-foreground tabular-nums mt-0.5">
                {ny}×{nx}
                {is3D ? ` · z=${safeZ}/${nz - 1}${alignedZ?.[safeZ] !== undefined ? ` (${Number(alignedZ[safeZ]).toFixed(1)})` : ""}` : ""}
                {" · "}NaN {sliceData.nanCount} · min {sliceData.minV?.toPrecision(5) ?? "—"} · max {sliceData.maxV?.toPrecision(5) ?? "—"} · mean {sliceData.meanV?.toPrecision(5) ?? "—"}
              </p>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button size="sm" variant="secondary" className="h-7 text-xs gap-1 cursor-pointer" onClick={exportCsv}>
              <Download className="size-3.5" /> CSV
            </Button>
            <Button size="icon" variant="ghost" className="size-7 rounded-full cursor-pointer" onClick={() => setOpen(false)}>
              <RiCloseLargeLine className="size-3.5" />
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 px-4 py-2 border-b border-border/60 bg-muted/25 text-xs">
          {is3D && (
            <label className="inline-flex items-center gap-1.5">
              <span className="text-muted-foreground">{dimNames[zIdx] ?? "Z"}</span>
              <input
                type="number"
                min={0}
                max={Math.max(0, nz - 1)}
                value={safeZ}
                onChange={(e) => setZLevel(Math.max(0, Math.min(nz - 1, Number(e.target.value) || 0)))}
                className="w-16 h-6 rounded border border-input bg-background px-1.5 font-mono text-xs"
              />
            </label>
          )}
          <label className="inline-flex items-center gap-1.5">
            <span className="text-muted-foreground">{dimNames[yIdx] ?? "Row"}</span>
            <input
              type="number"
              min={0}
              max={Math.max(0, ny - 1)}
              value={jumpR}
              onChange={(e) => setJumpR(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") jumpTo(Number(jumpR) || 0, Number(jumpC) || 0); }}
              className="w-16 h-6 rounded border border-input bg-background px-1.5 font-mono text-xs"
            />
          </label>
          <label className="inline-flex items-center gap-1.5">
            <span className="text-muted-foreground">{dimNames[xIdx] ?? "Col"}</span>
            <input
              type="number"
              min={0}
              max={Math.max(0, nx - 1)}
              value={jumpC}
              onChange={(e) => setJumpC(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") jumpTo(Number(jumpR) || 0, Number(jumpC) || 0); }}
              className="w-16 h-6 rounded border border-input bg-background px-1.5 font-mono text-xs"
            />
          </label>
          <button
            type="button"
            onClick={() => jumpTo(Number(jumpR) || 0, Number(jumpC) || 0)}
            className="h-6 px-2 rounded bg-muted hover:bg-accent text-[11px] font-medium cursor-pointer"
          >
            {zh ? "跳转" : "Go"}
          </button>
          <span className="ml-auto text-[11px] text-muted-foreground">
            {zh ? "滚轮上下 / Shift+滚轮左右滑动" : "Wheel vertically / Shift+Wheel horizontally"}
          </span>
        </div>

        {/* Virtualized 2D scrollable grid */}
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="flex-1 overflow-auto relative font-mono text-[11px] tabular-nums"
        >
          {sliceData ? (
            <div style={{ width: IDX_W + nx * COL_W, height: HDR_H + ny * ROW_H, position: "relative" }}>
              {/* Sticky corner */}
              <div
                style={{ width: IDX_W, height: HDR_H }}
                className="sticky top-0 left-0 z-30 flex items-center px-2 bg-muted border-r border-b border-border/60 text-muted-foreground text-[10px] truncate"
              >
                {dimNames[yIdx] ?? "y"}\{dimNames[xIdx] ?? "x"}
              </div>

              {/* Sticky column headers */}
              <div
                style={{ position: "sticky", top: 0, zIndex: 20, marginTop: -HDR_H, height: HDR_H, marginLeft: IDX_W }}
                className="bg-muted/95 backdrop-blur-sm border-b border-border/60"
              >
                <div style={{ position: "relative", width: nx * COL_W, height: HDR_H }}>
                  {visibleCols.map((c) => {
                    const xv = alignedX?.[c];
                    return (
                      <div
                        key={c}
                        style={{ position: "absolute", left: c * COL_W, top: 0, width: COL_W, height: HDR_H }}
                        className="flex items-center justify-end px-2 border-r border-border/40 text-muted-foreground whitespace-nowrap"
                      >
                        {Number.isFinite(xv) ? Number(xv).toFixed(1) : c}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Visible body rows */}
              {visibleRows.map((r) => {
                const rawR = effFlipY ? ny - 1 - r : r;
                const yv = alignedY?.[r];
                const top = HDR_H + r * ROW_H;
                return (
                  <div
                    key={r}
                    style={{ position: "absolute", left: 0, top, width: IDX_W + nx * COL_W, height: ROW_H }}
                    className="border-b border-border/30"
                  >
                    <div
                      style={{ position: "sticky", left: 0, width: IDX_W, height: ROW_H, zIndex: 10 }}
                      className="flex items-center px-2 bg-popover border-r border-border/50 text-muted-foreground font-medium whitespace-nowrap"
                    >
                      {Number.isFinite(yv) ? Number(yv).toFixed(1) : r}
                    </div>
                    {visibleCols.map((c) => {
                      const idx2d = rawR * nx + c;
                      const idx = sliceData.sliceOffset + idx2d;
                      const masked = Boolean(basinMask && !basinMask[idx2d]);
                      const v0 = !masked && idx < sliceData.raw.length ? Number(sliceData.raw[idx]) : NaN;
                      const v = Number.isFinite(v0) ? applyDisplayUnitConversion(v0 * sliceData.sf, unitConv, unitOpts) : null;
                      const isMax = v !== null && sliceData.maxV !== null && Math.abs(v - sliceData.maxV) < 1e-9;
                      const isMin = v !== null && sliceData.minV !== null && Math.abs(v - sliceData.minV) < 1e-9;
                      return (
                        <div
                          key={c}
                          style={{ position: "absolute", left: IDX_W + c * COL_W, top: 0, width: COL_W, height: ROW_H }}
                          className={`flex items-center justify-end px-2 border-r border-border/25 whitespace-nowrap ${
                            v === null
                              ? "text-muted-foreground/45 bg-muted/15"
                              : isMax
                                ? "text-rose-700 dark:text-rose-400 font-semibold bg-rose-500/10"
                                : isMin
                                  ? "text-sky-700 dark:text-sky-400 font-semibold bg-sky-500/10"
                                  : ""
                          }`}
                        >
                          {v === null ? "NaN" : Math.abs(v) >= 1000 ? v.toFixed(1) : v.toPrecision(5)}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="py-16 text-center text-xs text-muted-foreground">
              {hydrating
                ? zh ? "正在同步当前时间步数据…" : "Loading active timestep array…"
                : zh ? "无已加载的数组数据" : "No numeric array loaded"}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
