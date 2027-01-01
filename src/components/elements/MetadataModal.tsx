"use client";
import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/shallow";
import { RiCloseLargeLine } from "react-icons/ri";
import { Check, Copy, Download } from "lucide-react";
import { Button } from "@/components/ui/button-enhanced";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { GetCurrentArray } from "@/lib/helpers";
import { isCurrentArrayFresh, ensureFreshCurrentArray } from "@/data/zarr/GetArray";
import { useLanguageStore } from "@/lib/i18n";

function fmtVal(val: any): string {
  if (val === null || val === undefined) return "—";
  if (Array.isArray(val)) return val.length === 1 ? String(val[0]) : `[${val.join(", ")}]`;
  if (typeof val === "object") {
    try { return JSON.stringify(val); } catch { return String(val); }
  }
  return String(val);
}

export type MetadataTab = "structure" | "vars" | "allvars" | "global";

export function getDefaultMetadataTab(variable?: string | null): MetadataTab {
  return variable && variable !== "Default" ? "vars" : "structure";
}

export const MetadataModal = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const { showMetaModal, setShowMetaModal } = usePlotStore(
    useShallow((s) => ({ showMetaModal: s.showMetaModal, setShowMetaModal: s.setShowMetaModal }))
  );
  const { variable, variables, dataShape, dimNames, dimUnits, dimArrays, units, metadata, zMeta, scalingFactors, initStore, gear1ActivePlane, volumeFastFrameActive, dataVersion } = useGlobalStore(
    useShallow((s) => ({
      variable: s.variable,
      variables: s.variables,
      dataShape: s.dataShape,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      dimArrays: s.dimArrays,
      units: s.units,
      metadata: s.metadata,
      zMeta: s.zMeta,
      scalingFactors: s.scalingFactors,
      initStore: s.initStore,
      gear1ActivePlane: s.gear1ActivePlane,
      volumeFastFrameActive: s.volumeFastFrameActive,
      dataVersion: s.dataVersion,
    }))
  );
  const { ncModule, ndSlices } = useZarrStore(
    useShallow((s) => ({ ncModule: s.ncModule, ndSlices: s.ndSlices }))
  );
  const { analysisMode, analysisArray } = useAnalysisStore(
    useShallow((s) => ({ analysisMode: s.analysisMode, analysisArray: s.analysisArray }))
  );

  const hasActiveVar = Boolean(variable && variable !== "Default");
  const [tab, setTab] = useState<MetadataTab>(() => getDefaultMetadataTab(variable));
  const [globalAttrs, setGlobalAttrs] = useState<Record<string, any> | null>(null);
  const [copied, setCopied] = useState(false);
  const [hydratedRaw, setHydratedRaw] = useState<ArrayLike<number> | null>(null);
  const [hydratingStats, setHydratingStats] = useState(false);

  useEffect(() => {
    if (!showMetaModal) {
      setHydratedRaw(null);
      setHydratingStats(false);
      return;
    }
    if (analysisMode && analysisArray.length > 1) {
      setHydratedRaw(null);
      setHydratingStats(false);
      return;
    }
    // 2D Gear-1 active plane already holds exact Float32 values for the current frame
    const is2DPlaneMatch =
      dataShape.length <= 2 &&
      Boolean(gear1ActivePlane?.data && gear1ActivePlane.data.length > 0);
    const zs = useZarrStore.getState();
    const isStaticMem =
      !volumeFastFrameActive &&
      !gear1ActivePlane &&
      !zs.cachedSliceSignature &&
      !zs.ncModule &&
      !zs.useNC &&
      Boolean(GetCurrentArray()?.length);
    if (is2DPlaneMatch || isCurrentArrayFresh() || isStaticMem) {
      setHydratedRaw(null);
      setHydratingStats(false);
      return;
    }
    const ac = new AbortController();
    let cancelled = false;
    setHydratingStats(true);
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
        if (!cancelled) setHydratingStats(false);
      }
    })();
    return () => {
      cancelled = true;
      try { ac.abort(); } catch {}
    };
  }, [showMetaModal, analysisMode, analysisArray.length, dataShape.length, gear1ActivePlane, volumeFastFrameActive, dataVersion, ndSlices, variable]);

  useEffect(() => {
    if (!showMetaModal) return;
    // Default to the currently plotted variable's full details; fall back to structure only when no variable is selected
    setTab(getDefaultMetadataTab(variable));
  }, [showMetaModal, variable]);

  useEffect(() => {
    if (!showMetaModal) return;
    let cancelled = false;
    if (ncModule && typeof ncModule.getGlobalAttributes === "function") {
      Promise.resolve(ncModule.getGlobalAttributes())
        .then((res) => { if (!cancelled) setGlobalAttrs(res && typeof res === "object" ? res : {}); })
        .catch(() => { if (!cancelled) setGlobalAttrs({}); });
    } else {
      setGlobalAttrs(metadata?.globalAttributes ?? null);
    }
    return () => { cancelled = true; };
  }, [showMetaModal, ncModule, metadata]);

  const stats = useMemo(() => {
    if (!showMetaModal || hydratingStats) return null;
    const useAnalysis = analysisMode && analysisArray.length > 1;
    const useGear1Plane =
      !useAnalysis &&
      dataShape.length <= 2 &&
      Boolean(gear1ActivePlane?.data && gear1ActivePlane.data.length > 0);
    const raw = useAnalysis
      ? analysisArray
      : useGear1Plane
        ? gear1ActivePlane!.data
        : hydratedRaw ?? (isCurrentArrayFresh() ? GetCurrentArray() : null);
    if (!raw || raw.length === 0) return null;
    const sf = useGear1Plane ? 1 : Math.pow(10, scalingFactors?.[0] ?? 0);
    let min = Infinity, max = -Infinity, sum = 0, valid = 0, nans = 0;
    const stride = Math.max(1, Math.floor(raw.length / 250000));
    for (let i = 0; i < raw.length; i += stride) {
      const v = raw[i];
      if (!Number.isFinite(v)) { nans++; continue; }
      const pv = v * sf;
      if (pv < min) min = pv;
      if (pv > max) max = pv;
      sum += pv;
      valid++;
    }
    if (valid === 0) return { min: NaN, max: NaN, mean: NaN, nanPct: 100, count: raw.length, sampled: stride > 1 };
    return {
      min,
      max,
      mean: sum / valid,
      nanPct: (nans / (valid + nans)) * 100,
      count: raw.length,
      sampled: stride > 1,
    };
  }, [showMetaModal, hydratingStats, analysisMode, analysisArray, dataShape.length, gear1ActivePlane, hydratedRaw, scalingFactors, dataVersion, ndSlices]);

  const currentVarAttrs = useMemo(() => {
    const zEntry = Array.isArray(zMeta) ? (zMeta as any[]).find((m) => m?.name === variable) : null;
    const attrObj = zEntry?.attributes ?? (metadata?.[variable ?? ""]?.attributes) ?? metadata?.attributes ?? metadata;
    if (!attrObj || typeof attrObj !== "object") return [];
    return Object.entries(attrObj).filter(([k, v]) => k !== "globalAttributes" && v !== undefined && typeof v !== "function");
  }, [zMeta, metadata, variable]);

  const allVarRows = useMemo(() => {
    if (Array.isArray(zMeta) && zMeta.length > 0) {
      return (zMeta as any[]).map((m) => ({
        name: String(m?.name ?? ""),
        dims: Array.isArray(m?.dimensions)
          ? m.dimensions.map((d: any) => (typeof d === "string" ? d : d?.name)).filter(Boolean)
          : Array.isArray(m?.dims)
            ? m.dims.map((d: any) => d?.name).filter(Boolean)
            : [],
        dimsMeta: Array.isArray(m?.dims) ? m.dims : [],
        shape: Array.isArray(m?.shape) ? m.shape.map(Number) : [],
        dtype: String(m?.dtype ?? ""),
        units: fmtVal(m?.attributes?.units ?? ""),
        longName: fmtVal(m?.attributes?.long_name ?? ""),
        chunked: Boolean(m?.chunked),
        chunks: Array.isArray(m?.chunks) ? m.chunks : [],
        attributes: m?.attributes && typeof m.attributes === "object" ? Object.entries(m.attributes) : [],
      }));
    }
    return variables.map((v) => ({
      name: v,
      dims: [] as string[],
      dimsMeta: [] as any[],
      shape: [] as number[],
      dtype: "",
      units: "",
      longName: "",
      chunked: false,
      chunks: [] as number[],
      attributes: [] as [string, any][],
    }));
  }, [zMeta, variables]);

  const activeVarRow = useMemo(() => {
    if (!hasActiveVar) return null;
    return allVarRows.find((r) => r.name === variable) ?? null;
  }, [allVarRows, hasActiveVar, variable]);

  const activeLongName = useMemo(() => {
    const raw =
      (activeVarRow?.longName && activeVarRow.longName !== "—" ? activeVarRow.longName : "") ||
      fmtVal(
        currentVarAttrs.find(([k]) => k === "long_name")?.[1] ??
          currentVarAttrs.find(([k]) => k === "standard_name")?.[1] ??
          ""
      );
    return raw && raw !== "—" ? raw : "";
  }, [activeVarRow, currentVarAttrs]);

  const activeUnits = useMemo(() => {
    if (units?.[0]) return units[0];
    if (activeVarRow?.units && activeVarRow.units !== "—") return activeVarRow.units;
    const uAttr = currentVarAttrs.find(([k]) => k === "units")?.[1];
    return uAttr ? fmtVal(uAttr) : "";
  }, [units, activeVarRow, currentVarAttrs]);

  const uniqueDimensions = useMemo(() => {
    const map = new Map<string, { name: string; len: number; unlimited: boolean | null }>();
    for (const row of allVarRows) {
      if (row.dimsMeta.length > 0) {
        for (const d of row.dimsMeta) {
          if (!d?.name) continue;
          if (!map.has(d.name)) {
            map.set(d.name, {
              name: String(d.name),
              len: Number(d.len ?? 0),
              unlimited: typeof d.unlimited === "boolean" ? d.unlimited : null,
            });
          }
        }
      } else {
        row.dims.forEach((dname: string, idx: number) => {
          if (!map.has(dname)) {
            map.set(dname, { name: dname, len: row.shape[idx] ?? 0, unlimited: null });
          }
        });
      }
    }
    return Array.from(map.values());
  }, [allVarRows]);

  const globalEntries = useMemo(() => {
    if (!globalAttrs || typeof globalAttrs !== "object") return [];
    return Object.entries(globalAttrs);
  }, [globalAttrs]);

  const orderedTabs = useMemo((): ReadonlyArray<readonly [MetadataTab, string]> => {
    const varsTab: readonly [MetadataTab, string] = [
      "vars",
      hasActiveVar
        ? zh
          ? `当前变量 (${variable})`
          : `Current (${variable})`
        : zh
          ? "当前变量"
          : "Active Variable",
    ];
    const structureTab: readonly [MetadataTab, string] = ["structure", zh ? "文件结构" : "Structure"];
    const allVarsTab: readonly [MetadataTab, string] = [
      "allvars",
      zh ? `全部变量 (${allVarRows.length})` : `All Variables (${allVarRows.length})`,
    ];
    const globalTab: readonly [MetadataTab, string] = [
      "global",
      zh ? `全局属性 (${globalEntries.length})` : `Global (${globalEntries.length})`,
    ];
    return hasActiveVar
      ? [varsTab, structureTab, allVarsTab, globalTab]
      : [structureTab, allVarsTab, globalTab, varsTab];
  }, [hasActiveVar, variable, zh, allVarRows.length, globalEntries.length]);

  // Exact plain-text structure dump matching Python netCDF4 inspection output
  const structureText = useMemo(() => {
    const label = initStore?.replace(/^local:/, "") || "dataset";
    const sep = "=".repeat(50);
    const lines: string[] = [];
    lines.push(sep);
    lines.push(`${zh ? "文件结构" : "File Structure"}: ${label}`);
    lines.push(sep);

    lines.push("");
    lines.push(zh ? "全局属性:" : "Global Attributes:");
    if (globalEntries.length === 0) {
      lines.push(zh ? "  (无)" : "  (none)");
    } else {
      for (const [k, v] of globalEntries) {
        lines.push(`  ${k}: ${fmtVal(v)}`);
      }
    }

    lines.push("");
    lines.push(zh ? "维度:" : "Dimensions:");
    if (uniqueDimensions.length === 0) {
      lines.push(zh ? "  (无)" : "  (none)");
    } else {
      for (const d of uniqueDimensions) {
        const unlim = d.unlimited === null ? (zh ? "未知" : "unknown") : d.unlimited ? (zh ? "是" : "True") : (zh ? "否" : "False");
        lines.push(`  ${d.name}: ${d.len} (${zh ? "无限" : "unlimited"}: ${unlim})`);
      }
    }

    lines.push("");
    lines.push(zh ? "变量:" : "Variables:");
    for (const v of allVarRows) {
      lines.push(`  ${v.name}:`);
      lines.push(`     ${zh ? "类型" : "dtype"}: ${v.dtype || "—"}`);
      lines.push(`     ${zh ? "维度" : "dimensions"}: (${v.dims.map((d: string) => `'${d}'`).join(", ")}${v.dims.length === 1 ? "," : ""})`);
      lines.push(`     ${zh ? "形状" : "shape"}: (${v.shape.join(", ")}${v.shape.length === 1 ? "," : ""})`);
      if (v.chunked && v.chunks.length > 0) {
        lines.push(`     ${zh ? "分块" : "chunks"}: (${v.chunks.join(", ")})`);
      }
      lines.push(`     ${zh ? "属性" : "attributes"}:`);
      if (v.attributes.length === 0) {
        lines.push(`        ${zh ? "(无)" : "(none)"}`);
      } else {
        for (const [ak, av] of v.attributes) {
          lines.push(`        ${ak}: ${fmtVal(av)}`);
        }
      }
    }
    return lines.join("\n");
  }, [initStore, globalEntries, uniqueDimensions, allVarRows, zh]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(structureText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Fallback textarea copy
      const ta = document.createElement("textarea");
      ta.value = structureText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  };

  const handleDownloadTxt = () => {
    const base = (initStore?.replace(/^local:/, "") || "dataset").replace(/\.[^.]+$/, "");
    const blob = new Blob([structureText], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${base}_structure.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (!showMetaModal) return null;

  const modalNode = (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/55 backdrop-blur-sm p-4"
      onClick={() => setShowMetaModal(false)}
    >
      <div
        className="w-full max-w-[780px] max-h-[84vh] flex flex-col rounded-2xl border border-border bg-popover text-popover-foreground shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-border/80">
          <div className="flex items-center gap-2.5 min-w-0">
            <h2 className="text-sm font-semibold tracking-tight truncate">
              {zh ? "文件结构与元数据" : "Dataset Structure & Metadata"}
            </h2>
            {variable && (
              <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20 shrink-0">
                {variable}{units?.[0] ? ` · ${units[0]}` : ""}
              </span>
            )}
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 rounded-full cursor-pointer text-muted-foreground hover:text-foreground shrink-0"
            onClick={() => setShowMetaModal(false)}
            aria-label={zh ? "关闭" : "Close"}
          >
            <RiCloseLargeLine className="size-3.5" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-5 pt-3.5">
          <div role="tablist" className="inline-flex flex-wrap items-center rounded-xl bg-muted/65 p-1 gap-0.5">
            {orderedTabs.map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                data-tab={key}
                aria-selected={tab === key}
                onClick={() => setTab(key)}
                className={`h-7 px-3 rounded-lg text-xs font-medium cursor-pointer transition-all ${
                  tab === key
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {tab === "structure" && (
            <div className="flex items-center gap-1.5">
              <Button size="sm" variant="secondary" className="h-7 px-2.5 text-xs cursor-pointer gap-1.5" onClick={handleCopy}>
                {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                {copied ? (zh ? "已复制" : "Copied") : (zh ? "复制" : "Copy")}
              </Button>
              <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs cursor-pointer gap-1.5" onClick={handleDownloadTxt}>
                <Download className="size-3.5" />
                TXT
              </Button>
            </div>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4 text-xs">
          {tab === "structure" && (
            <pre className="rounded-xl border border-border/80 bg-muted/40 p-4 font-mono text-[11.5px] leading-relaxed text-foreground whitespace-pre overflow-x-auto select-text">
              {structureText}
            </pre>
          )}

          {tab === "vars" && (
            !hasActiveVar ? (
              <div className="rounded-xl border border-border/70 bg-muted/30 p-6 text-center text-muted-foreground space-y-2">
                <div>{zh ? "尚未选择绘图变量" : "No active variable loaded"}</div>
                <div className="text-[11px]">
                  {zh
                    ? "请先在右侧变量列表中选择变量，或切换到「文件结构」查看完整文件信息。"
                    : "Select a variable from the Variables menu, or switch to Structure to inspect the dataset."}
                </div>
              </div>
            ) : (
            <>
              {/* Active Variable Overview Card */}
              <div className="rounded-xl border border-primary/20 bg-primary/[0.04] px-4 py-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-sm font-semibold text-foreground">{variable}</span>
                      {activeUnits && (
                        <span className="px-2 py-0.5 rounded-md bg-background/90 border border-border/80 font-mono text-[10.5px] text-primary">
                          {activeUnits}
                        </span>
                      )}
                      {activeVarRow?.dtype && (
                        <span className="px-2 py-0.5 rounded-md bg-muted/80 border border-border/60 font-mono text-[10.5px] text-muted-foreground">
                          {activeVarRow.dtype}
                        </span>
                      )}
                    </div>
                    {activeLongName && (
                      <div className="text-[11.5px] text-muted-foreground mt-1 leading-snug">
                        {activeLongName}
                      </div>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 border-t border-border/50">
                  <div>
                    <div className="text-[10px] text-muted-foreground">{zh ? "完整形状" : "Shape"}</div>
                    <div className="font-mono text-[11px] font-medium text-foreground tabular-nums mt-0.5">
                      {(activeVarRow?.shape.length ? activeVarRow.shape : dataShape).join(" × ") || "—"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-muted-foreground">{zh ? "维度" : "Dimensions"}</div>
                    <div className="font-mono text-[11px] font-medium text-foreground mt-0.5 truncate" title={(activeVarRow?.dims.length ? activeVarRow.dims : dimNames).join(", ")}>
                      {(activeVarRow?.dims.length ? activeVarRow.dims : dimNames).join(", ") || "—"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-muted-foreground">{zh ? "数据类型" : "Dtype"}</div>
                    <div className="font-mono text-[11px] font-medium text-foreground mt-0.5">
                      {activeVarRow?.dtype || "—"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-muted-foreground">{zh ? "分块 (Chunks)" : "Chunks"}</div>
                    <div className="font-mono text-[11px] font-medium text-foreground tabular-nums mt-0.5">
                      {activeVarRow?.chunked && activeVarRow.chunks.length > 0
                        ? `(${activeVarRow.chunks.join(", ")})`
                        : zh
                          ? "未分块"
                          : "Contiguous"}
                    </div>
                  </div>
                </div>
              </div>

              {stats && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  {[
                    { label: zh ? "最小值" : "Min", val: Number.isFinite(stats.min) ? stats.min.toPrecision(5) : "NaN" },
                    { label: zh ? "最大值" : "Max", val: Number.isFinite(stats.max) ? stats.max.toPrecision(5) : "NaN" },
                    { label: zh ? "均值" : "Mean", val: Number.isFinite(stats.mean) ? stats.mean.toPrecision(5) : "NaN" },
                    { label: zh ? "缺测占比" : "NaN %", val: `${stats.nanPct.toFixed(1)}%` },
                  ].map((item) => (
                    <div key={item.label} className="rounded-xl border border-border/70 bg-muted/40 px-3 py-2.5">
                      <div className="text-[10px] font-medium text-muted-foreground">{item.label}</div>
                      <div className="font-mono text-sm font-semibold text-foreground mt-0.5 tabular-nums">{item.val}</div>
                    </div>
                  ))}
                </div>
              )}

              <div className="rounded-xl border border-border/70 bg-muted/30 px-3.5 py-3 space-y-2">
                <div className="font-medium text-foreground">{zh ? "当前切片维度" : "Active Dimensions"}</div>
                <div className="flex flex-wrap gap-1.5">
                  {dimNames.map((name, i) => {
                    const rowDimIdx = activeVarRow?.dims?.indexOf(name) ?? -1;
                    const lenFromRow = rowDimIdx >= 0 ? activeVarRow?.shape?.[rowDimIdx] : undefined;
                    const lenFromCoord = Array.isArray(dimArrays?.[i]) ? dimArrays[i].length : undefined;
                    const lenFromSlice = dimNames.length === dataShape.length ? dataShape[i] : undefined;
                    const dimLen = lenFromCoord ?? lenFromRow ?? lenFromSlice ?? "?";
                    return (
                      <span key={name + i} className="px-2 py-0.5 rounded-md bg-background border border-border/80 font-mono text-[11px] tabular-nums">
                        {name}: {dimLen}{dimUnits[i] ? ` (${dimUnits[i]})` : ""}
                      </span>
                    );
                  })}
                </div>
                <div className="text-[11px] text-muted-foreground tabular-nums">
                  {zh ? `总像元数：${(stats?.count ?? 0).toLocaleString()}` : `Total elements: ${(stats?.count ?? 0).toLocaleString()}`}
                  {stats?.sampled ? (zh ? "（等距抽样统计）" : " (sampled)") : ""}
                </div>
              </div>

              <div className="rounded-xl border border-border/70 overflow-hidden">
                <div className="bg-muted/50 px-3.5 py-2 font-medium border-b border-border/60">
                  {zh ? "变量属性" : "Variable Attributes"}
                </div>
                {currentVarAttrs.length === 0 ? (
                  <div className="p-3.5 text-muted-foreground">{zh ? "未读取到额外变量属性" : "No variable attributes found"}</div>
                ) : (
                  <table className="w-full text-[11px]">
                    <tbody>
                      {currentVarAttrs.map(([k, v]) => (
                        <tr key={k} className="border-t border-border/40 first:border-t-0 hover:bg-muted/30 transition-colors">
                          <td className="px-3.5 py-2 font-mono font-medium text-primary align-top whitespace-nowrap w-[160px]">{k}</td>
                          <td className="px-3.5 py-2 text-foreground break-all">{fmtVal(v)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </>
            )
          )}

          {tab === "allvars" && (
            <div className="rounded-xl border border-border/70 overflow-x-auto">
              <table className="w-full text-[11px]">
                <thead className="bg-muted/55 text-muted-foreground border-b border-border/60">
                  <tr>
                    <th className="text-left font-medium px-3 py-2">{zh ? "变量名" : "Name"}</th>
                    <th className="text-left font-medium px-3 py-2">{zh ? "维度" : "Dims"}</th>
                    <th className="text-left font-medium px-3 py-2">{zh ? "形状" : "Shape"}</th>
                    <th className="text-left font-medium px-3 py-2">{zh ? "类型" : "Type"}</th>
                    <th className="text-left font-medium px-3 py-2">{zh ? "单位" : "Units"}</th>
                    <th className="text-left font-medium px-3 py-2">{zh ? "说明" : "Long Name"}</th>
                  </tr>
                </thead>
                <tbody>
                  {allVarRows.map((row) => (
                    <tr
                      key={row.name}
                      className={`border-t border-border/40 hover:bg-muted/30 transition-colors ${row.name === variable ? "bg-primary/5" : ""}`}
                    >
                      <td className="px-3 py-2 font-mono font-medium text-primary whitespace-nowrap">{row.name}</td>
                      <td className="px-3 py-2 font-mono text-muted-foreground whitespace-nowrap">{row.dims.join(", ") || "—"}</td>
                      <td className="px-3 py-2 font-mono whitespace-nowrap tabular-nums">{row.shape.join(" × ") || "—"}</td>
                      <td className="px-3 py-2 font-mono whitespace-nowrap">{row.dtype || "—"}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{row.units || "—"}</td>
                      <td className="px-3 py-2 text-muted-foreground">{row.longName || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {tab === "global" && (
            <div className="rounded-xl border border-border/70 overflow-hidden">
              {globalEntries.length === 0 ? (
                <div className="p-6 text-muted-foreground text-center">
                  {zh ? "当前数据源未提供全局属性" : "No global attributes available"}
                </div>
              ) : (
                <table className="w-full text-[11px]">
                  <tbody>
                    {globalEntries.map(([k, v]) => (
                      <tr key={k} className="border-t border-border/40 first:border-t-0 hover:bg-muted/30 transition-colors">
                        <td className="px-3.5 py-2 font-mono font-medium text-primary align-top whitespace-nowrap w-[180px]">{k}</td>
                        <td className="px-3.5 py-2 text-foreground break-all">{fmtVal(v)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode;
};
