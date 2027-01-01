"use client";

import React, { useState } from "react";
import { useShallow } from "zustand/shallow";
import { Copy, Check, Pin, X, TrendingUp } from "lucide-react";
import { DepthProfileIcon } from "@/components/widgets/Icons";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useLanguageStore } from "@/lib/i18n";
import { getBasinLabel } from "@/lib/oceanBasins";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { getDisplayUnitOpts } from "./colorbarUtils";
import { getToolSeriesCapabilities } from "@/lib/axisOrientation";
import { useAxisIndices } from "@/hooks";
import { showToast } from "@/lib/toast";

function fmtDeg(val: number, pos: string, neg: string): string {
  const dir = val >= 0 ? pos : neg;
  return `${Math.abs(val).toFixed(2)}°${dir}`;
}

export function formatProbeValue(v: number): string {
  const abs = Math.abs(v);
  if (abs > 0 && (abs < 1e-3 || abs >= 1e6)) return v.toExponential(2);
  return abs >= 100 ? v.toFixed(2) : v.toFixed(3);
}

function fmtDimLabel(label: string): string {
  return label.replace(/(-?\d+\.\d{3,})/g, (m) => {
    const n = Number(m);
    if (!Number.isFinite(n)) return m;
    return Math.abs(n) >= 100 ? n.toFixed(1) : n.toFixed(2);
  });
}

export const PointProbe = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const { borderCompatible, dimNames, dimUnits, dataShape, zMeta, variable } = useGlobalStore(
    useShallow((s) => ({
      borderCompatible: s.borderCompatible,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      dataShape: s.dataShape,
      zMeta: s.zMeta,
      variable: s.variable,
    }))
  );
  const { zIdx } = useAxisIndices();
  const { probeInfo, probePinned, selectedBasinId, unitConversion, temporalMode, diffMeta, layerBarVisible, multiFileInfo, sparseInfo, sparseViewMode, setProbePinned, setProbeInfo } = usePlotStore(
    useShallow((s) => ({
      probeInfo: s.probeInfo,
      probePinned: s.probePinned,
      selectedBasinId: s.selectedBasinId,
      unitConversion: s.unitConversion,
      temporalMode: s.temporalMode,
      diffMeta: s.diffMeta,
      layerBarVisible: s.layerBarVisible,
      multiFileInfo: s.multiFileInfo,
      sparseInfo: s.sparseInfo,
      sparseViewMode: s.sparseViewMode,
      setProbePinned: s.setProbePinned,
      setProbeInfo: s.setProbeInfo,
    }))
  );
  const toolCap = getToolSeriesCapabilities({
    dataShape,
    dimNames,
    dimUnits,
    zIdx,
    zMeta,
    variable,
    multiFileInfo,
  });
  const canQuickTs = toolCap.hasTimeSeries;
  const canQuickProf = toolCap.hasDepthProfile;
  const [copied, setCopied] = useState(false);

  const openGridMode = (mode: "multiTs" | "pointProfile") => {
    if (!probeInfo) return;
    window.dispatchEvent(
      new CustomEvent(mode === "multiTs" ? "pelagic:pick-timeseries" : "pelagic:pick-depth-profile", {
        detail: { lat: probeInfo.lat, lon: probeInfo.lon, force: true },
      })
    );
  };

  if (!probeInfo) return null;

  const isGeo = borderCompatible && Math.abs(probeInfo.lat) <= 90.5 && Number.isFinite(probeInfo.lon);
  const coordStr = isGeo
    ? `${fmtDeg(probeInfo.lat, "N", "S")}, ${fmtDeg(probeInfo.lon, "E", "W")}`
    : `x=${Math.round(probeInfo.lon)}, y=${Math.round(probeInfo.lat)}`;
  const basinName = isGeo ? getBasinLabel(probeInfo.basinId, zh) : null;
  const valValid = probeInfo.value !== null && Number.isFinite(probeInfo.value);
  const baseUnitOpts = getDisplayUnitOpts(temporalMode, diffMeta?.op);
  const unitOpts =
    temporalMode === "trend" && !baseUnitOpts.unitSuffix && !baseUnitOpts.overrideUnit
      ? { ...baseUnitOpts, unitSuffix: "/10yr" }
      : baseUnitOpts;
  const convVal = valValid ? applyDisplayUnitConversion(probeInfo.value!, unitConversion, unitOpts) : NaN;
  const convUnit = formatDisplayUnit(probeInfo.unit, unitConversion, unitOpts);
  const isMaskedOutsideBasin =
    !valValid && isGeo && selectedBasinId !== 0 && probeInfo.basinId !== 0 && probeInfo.basinId !== selectedBasinId;
  const valStr = valValid
    ? `${formatProbeValue(convVal)}${convUnit ? ` ${convUnit}` : ""}`
    : isMaskedOutsideBasin
      ? (zh ? "海域外 / 已掩膜" : "Outside Basin")
      : isGeo
        ? (zh ? "NaN / 陆地" : "NaN / Land")
        : "NaN";

  const handleCopy = () => {
    const text = isGeo
      ? `${probeInfo.lat.toFixed(3)}, ${probeInfo.lon.toFixed(3)}, ${valValid ? convVal.toPrecision(6) : "NaN"}${convUnit ? ` ${convUnit}` : ""} (${basinName})`
      : `${Math.round(probeInfo.lon)}, ${Math.round(probeInfo.lat)}, ${valValid ? convVal.toPrecision(6) : "NaN"}${convUnit ? ` ${convUnit}` : ""}`;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(true);
    showToast(zh ? "已复制坐标与数值" : "Copied coordinates & value", "success");
    setTimeout(() => setCopied(false), 1200);
  };

  const hasSparseStrip = Boolean(sparseInfo && sparseViewMode !== "composite" && sparseInfo.validCounts.length > 4);
  const posClass = layerBarVisible
    ? hasSparseStrip
      ? "bottom-[124px] left-[136px] max-w-[calc(100vw-160px)]"
      : "bottom-[104px] left-[136px] max-w-[calc(100vw-160px)]"
    : "bottom-[58px] left-[136px] max-w-[calc(100vw-160px)]";

  return (
    <div
      className={`fixed z-[64] flex flex-wrap items-center gap-x-2 gap-y-1 rounded-2xl border border-border/65 bg-popover/88 backdrop-blur-2xl px-3 py-1.5 text-[11px] text-popover-foreground shadow-xl select-none transition-all duration-200 ${posClass}`}
      onClick={(e) => e.stopPropagation()}
    >
      <span className={`inline-flex items-center gap-1 font-mono tabular-nums font-medium shrink-0 whitespace-nowrap ${probePinned ? "text-primary" : "text-foreground"}`}>
        {probePinned && <Pin className="size-3 fill-primary/30 shrink-0" />}
        {coordStr}
      </span>
      {basinName && (
        <>
          <span className="h-3 w-px bg-border/80 shrink-0" />
          <span className="text-muted-foreground font-medium shrink-0 whitespace-nowrap">{basinName}</span>
        </>
      )}
      {probeInfo.dimLabel && (
        <>
          <span className="h-3 w-px bg-border/80 shrink-0" />
          <span className="font-mono text-muted-foreground tabular-nums shrink-0 whitespace-nowrap">{fmtDimLabel(probeInfo.dimLabel)}</span>
        </>
      )}
      <span className="h-3 w-px bg-border/80 shrink-0" />
      <span className={`font-mono font-semibold tabular-nums shrink-0 whitespace-nowrap ${valValid ? "text-foreground" : "text-muted-foreground italic"}`}>
        {valStr}
      </span>
      {!probePinned && (
        <span className="hidden xl:inline text-[10px] text-muted-foreground/75 shrink-0 whitespace-nowrap">
          {zh ? "· 点击地图固定" : "· Click map to pin"}
        </span>
      )}
      <div className="inline-flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={handleCopy}
          title={zh ? "复制坐标与数值" : "Copy coords & value"}
          className="ml-0.5 inline-flex items-center justify-center size-5 rounded-full hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer transition-colors shrink-0"
        >
          {copied ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
        </button>
        {probePinned && (canQuickTs || canQuickProf) && (
          <>
            <span className="h-3 w-px bg-border/80 shrink-0" />
            {canQuickTs && (
              <button
                type="button"
                onClick={() => openGridMode("multiTs")}
                title={zh ? "提取当前格点与深度层的时间序列" : "Extract time series at this grid point"}
                className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 hover:bg-sky-500/25 text-sky-700 dark:text-sky-400 px-2 py-0.5 text-[10px] font-medium cursor-pointer transition-colors shrink-0 whitespace-nowrap"
              >
                <TrendingUp className="size-3 shrink-0" />
                {zh ? "序列" : "TS"}
              </button>
            )}
            {canQuickProf && (
              <button
                type="button"
                onClick={() => openGridMode("pointProfile")}
                title={zh ? "提取当前格点与时间步的垂直深度廓线" : "Extract depth profile at this grid point"}
                className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-400 px-2 py-0.5 text-[10px] font-medium cursor-pointer transition-colors shrink-0 whitespace-nowrap"
              >
                <DepthProfileIcon className="size-3.5 shrink-0" />
                {zh ? "廓线" : "Profile"}
              </button>
            )}
          </>
        )}
        {probePinned && (
          <button
            type="button"
            onClick={() => { setProbePinned(false); setProbeInfo(null); }}
            title={zh ? "取消固定" : "Unpin probe"}
            className="inline-flex items-center justify-center size-5 rounded-full hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer transition-colors shrink-0"
          >
            <X className="size-3" />
          </button>
        )}
      </div>
    </div>
  );
};
