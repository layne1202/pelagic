"use client";

import React, { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { RiCloseLargeLine } from "react-icons/ri";
import { Check, Copy, Download } from "lucide-react";
import { Button } from "@/components/ui/button-enhanced";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useAxisIndices, useValueScales } from "@/hooks";
import { useLanguageStore } from "@/lib/i18n";
import { generatePythonPlotScript } from "@/lib/pythonScriptExport";
import { notifyStarPromptMilestone } from "@/lib/starPrompt";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { BASIN_BY_ID } from "@/lib/oceanBasins";
import { getDisplayUnitOpts } from "./colorbarUtils";

export const PythonExportModal = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const open = usePlotStore((s) => s.showPythonExportModal);
  const setOpen = usePlotStore((s) => s.setShowPythonExportModal);
  const {
    activeFilePaths, centralLon, destCRS, animProg, sliceZPos, plotType, showSliceZ,
    cScale, cOffset, unitConversion, selectedBasinId, temporalMode, diffMeta,
    exportBbox, exportGridStep,
  } = usePlotStore();
  const { variable, units, dimNames, dimArrays, dataShape, scalingFactors, zMeta } = useGlobalStore();
  const { ndSlices, axisMapping, zSlice, coarsen, kernelDepth } = useZarrStore();
  const { analysisMode, analysisDepthRange, analysisInfo } = useAnalysisStore();
  const { colormapName, flipColormap } = useColormapStore();
  const { xIdx, yIdx, zIdx } = useAxisIndices();
  const valueScales = useValueScales();
  const [copied, setCopied] = useState(false);

  const script = useMemo(() => {
    if (!open) return "";
    const unitOpts = getDisplayUnitOpts(temporalMode, diffMeta?.op);
    const isCorrelationOp = Boolean(
      analysisMode && /correlation/i.test(String(analysisInfo?.operation ?? ""))
    );
    const skipConv = Boolean(unitOpts.isPercent || unitOpts.bypassConversion || isCorrelationOp);
    const suppressOffset = Boolean(unitOpts.isDelta || unitOpts.disableOffset || skipConv);
    const sf = Math.pow(10, scalingFactors?.[0] ?? 0);
    const origMin = valueScales?.minVal ?? 0;
    const origMax = valueScales?.maxVal ?? 1;
    const origSpan = origMax - origMin;
    const safeScale = Number.isFinite(cScale) && cScale > 0 ? cScale : 1;
    const safeOffset = Number.isFinite(cOffset) ? cOffset : 0;
    const dispSpan = origSpan / safeScale;
    const physMin = (origMin - safeOffset * dispSpan) * sf;
    const physMax = physMin + dispSpan * sf;
    const vmin = skipConv ? physMin : applyDisplayUnitConversion(physMin, unitConversion, unitOpts);
    const vmax = skipConv ? physMax : applyDisplayUnitConversion(physMax, unitConversion, unitOpts);

    const meta = (zMeta as any[])?.find((m) => m?.name === variable);
    const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
    const rank = Math.max(fullShape.length, dimNames.length);

    const nz = dataShape.length >= 3 ? dataShape[0] : 1;
    const fracZ = plotType === "volume" && showSliceZ ? sliceZPos : animProg;
    const localZ = Math.max(0, Math.min(nz - 1, Math.round(fracZ * Math.max(nz - 1, 1))));
    const zSliceStart =
      analysisMode && analysisDepthRange
        ? Math.max(0, Math.floor(analysisDepthRange[0]))
        : Math.max(0, Math.floor(zSlice?.[0] ?? 0));
    const zStep = coarsen ? Math.max(1, Math.floor(kernelDepth || 1)) : 1;
    const rawZLen = (zIdx >= 0 ? (fullShape[zIdx] ?? dimArrays[zIdx]?.length) : undefined) ?? nz;
    const zIndex = Math.max(0, Math.min(Math.max(0, rawZLen - 1), zSliceStart + localZ * zStep));

    // Build extraIsel for 4D / multi-file collapsed dimensions (from ndSlices)
    const extraIsel: Record<string, number> = {};
    if (rank >= 3) {
      const mapped = [axisMapping.x, axisMapping.y, axisMapping.z].map((v) =>
        Number.isInteger(v) && v >= 0 && v < rank ? v : -1
      );
      const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter((i) => !mapped.includes(i));
      const active = mapped.map((m) => (m >= 0 ? m : free.shift() ?? -1));
      for (let d = 0; d < rank; d++) {
        if (active.includes(d)) continue;
        const len = fullShape[d] ?? dimArrays[d]?.length ?? 0;
        if (len <= 1) continue;
        const sl = ndSlices?.[d];
        const idx = Array.isArray(sl) ? (sl[0] ?? 0) : typeof sl === "number" ? sl : 0;
        const dName = dimNames[d];
        if (dName) extraIsel[dName] = Math.max(0, Math.min(len - 1, idx));
      }
    }

    const basinDef = selectedBasinId !== 0 ? BASIN_BY_ID[selectedBasinId] : undefined;
    const transposeLatLon = xIdx >= 0 && yIdx >= 0 && xIdx < yIdx;
    return generatePythonPlotScript({
      filePath: activeFilePaths[0],
      filePaths: activeFilePaths,
      variable: variable ?? undefined,
      originalUnit: units?.[0],
      convertedUnit: isCorrelationOp ? "R" : formatDisplayUnit(units?.[0], unitConversion, unitOpts),
      convScale: skipConv ? 1 : unitConversion.scale,
      convOffset: suppressOffset ? 0 : unitConversion.offset,
      zDimName: dataShape.length >= 3 ? dimNames[zIdx] : undefined,
      zIndex,
      extraIsel: Object.keys(extraIsel).length > 0 ? extraIsel : undefined,
      lonDimName: dimNames[xIdx] ?? "lon",
      latDimName: dimNames[yIdx] ?? "lat",
      transposeLatLon,
      colormap: colormapName === "Default" ? "Spectral" : colormapName,
      flipColormap,
      vmin,
      vmax,
      centralLon,
      projection: destCRS,
      bbox: exportBbox,
      gridStepDeg: exportGridStep,
      basinName: basinDef ? basinDef.nameEn : undefined,
      temporalMode: temporalMode !== "raw" ? temporalMode : undefined,
      diffOp: diffMeta?.op ?? null,
      analysisOperation: analysisMode ? (analysisInfo?.operation ?? null) : null,
    });
  }, [
    open, activeFilePaths, variable, units, unitConversion, dataShape, dimNames, dimArrays, zMeta,
    ndSlices, axisMapping, zSlice, coarsen, kernelDepth, analysisMode, analysisDepthRange, analysisInfo,
    xIdx, yIdx, zIdx, animProg, sliceZPos, plotType, showSliceZ,
    cScale, cOffset, selectedBasinId, temporalMode, diffMeta,
    colormapName, flipColormap, valueScales, scalingFactors, centralLon, destCRS, exportBbox, exportGridStep,
  ]);

  if (!open || typeof document === "undefined") return null;

  const handleCopy = () => {
    navigator.clipboard?.writeText(script).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };
  const handleDownload = () => {
    const blob = new Blob([script], { type: "text/x-python;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `plot_${(variable ?? "field").replace(/[^a-zA-Z0-9_-]/g, "_")}.py`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notifyStarPromptMilestone("export");
  };

  return createPortal(
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/55 backdrop-blur-xs p-4" onClick={() => setOpen(false)}>
      <div
        className="w-[min(760px,94vw)] max-h-[84vh] flex flex-col rounded-2xl border border-border bg-popover text-popover-foreground shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-border/70">
          <div>
            <h3 className="text-sm font-semibold">{zh ? "导出可复现 Python 绘图脚本" : "Export Reproducible Python Script"}</h3>
            <p className="text-[11px] text-muted-foreground">xarray + matplotlib + cartopy {zh ? "· 已同步当前投影、区域裁剪、色标与单位换算" : "· synced with projection, bbox, colormap & units"}</p>
          </div>
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="secondary" className="h-7 text-xs gap-1 cursor-pointer" onClick={handleCopy}>
              {copied ? <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3.5" />}
              {copied ? (zh ? "已复制" : "Copied") : (zh ? "复制" : "Copy")}
            </Button>
            <Button size="sm" variant="default" className="h-7 text-xs gap-1 cursor-pointer" onClick={handleDownload}>
              <Download className="size-3.5" /> .py
            </Button>
            <Button size="icon" variant="ghost" className="size-7 rounded-full cursor-pointer" onClick={() => setOpen(false)}>
              <RiCloseLargeLine className="size-3.5" />
            </Button>
          </div>
        </div>
        <pre className="flex-1 overflow-auto p-4 text-[11.5px] leading-relaxed font-mono bg-muted/35 select-text">
          <code>{script}</code>
        </pre>
      </div>
    </div>,
    document.body
  );
};
