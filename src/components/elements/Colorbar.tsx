"use client";
import { FaPlus, FaMinus } from "react-icons/fa";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useShallow } from "zustand/shallow";
import "../layout/css/Colorbar.css";
import Metadata from "../layout/MetaData";
import { LuSettings } from "react-icons/lu";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import ColorAdjuster from "./ColorAdjuster";
import { Button } from "@/components/ui";
import { PiSwap } from "react-icons/pi";
import { UnivariateColorbar, ColorbarRangeEditor } from "./UnivariateColorbar";
import { getDisplayUnitOpts, getOperationLabel } from "./colorbarUtils";
import { BivariateColorbar } from "./BivariateColorbar";
import { useIsMobile } from "@/hooks";
import { useColormapStore } from "@/stores/ColormapStore";
import {
  formatDisplayUnit,
  IDENTITY_CONVERSION,
  UNIT_PRESETS,
  UNIT_CATEGORY_LABELS,
  suggestConversionsForUnit,
  createCustomConversion,
  withSeawaterDensity,
  type UnitCategory,
} from "@/lib/unitConversion";
import { isCvdSafeColormap } from "@/lib/colormapAdvisor";
import { useLanguageStore } from "@/lib/i18n";
import { BASIN_BY_ID } from "@/lib/oceanBasins";
import { beautifyScientificText } from "@/lib/figureExport";
import { X } from "lucide-react";
import { createDataTexture } from "@/gpu/textures";
import { safeInvalidate as invalidate } from "@/lib/safeInvalidate";
import { showToast } from "@/lib/toast";

const Colorbar = ({ metadata }: { metadata: Record<string, any> }) => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const { variable, variable2, bivariate, units: unitList } = useGlobalStore(
    useShallow((s) => ({
      variable: s.variable,
      variable2: s.variable2,
      bivariate: s.bivariate,
      units: s.units,
    }))
  );
  const colorScale = usePlotStore((s) => s.colorScale);
  const selectedBasinId = usePlotStore((s) => s.selectedBasinId);
  const temporalMode = usePlotStore((s) => s.temporalMode);
  const diffMeta = usePlotStore((s) => s.diffMeta);
  const unitConversion = usePlotStore((s) => s.unitConversion);
  const setUnitConversion = usePlotStore((s) => s.setUnitConversion);
  const colormapName = useColormapStore((s) => s.colormapName);
  const { variable2: analysisVar2, analysisMode, analysisInfo, execute } = useAnalysisStore(
    useShallow((s) => s)
  );
  const { operation, kernelOp } = analysisInfo ?? {
    operation: undefined,
    kernelOp: undefined,
  };
  const [bivariateSelection, setBivariateSelection] = useState(0);
  const thisVariable = [variable, variable2][bivariateSelection];
  const rawUnits = unitList[bivariateSelection];
  const prettyRawUnits = useMemo(() => beautifyScientificText(rawUnits), [rawUnits]);
  const unitOpts = useMemo(
    () => getDisplayUnitOpts(temporalMode, diffMeta?.op),
    [temporalMode, diffMeta?.op]
  );
  const displayUnit = formatDisplayUnit(rawUnits, unitConversion, unitOpts);
  const cvdSafe = useMemo(
    () => isCvdSafeColormap(colormapName === "Default" ? "Spectral" : colormapName),
    [colormapName]
  );

  const [unitOpen, setUnitOpen] = useState(false);
  const [customScale, setCustomScale] = useState("1");
  const [customOffset, setCustomOffset] = useState("0");
  const [customUnit, setCustomUnit] = useState("");
  const [density, setDensity] = useState("1025");
  const suggestedUnits = useMemo(
    () => suggestConversionsForUnit(rawUnits, thisVariable ?? undefined),
    [rawUnits, thisVariable]
  );

  // --- Tick State --- //
  const [tickCount, setTickCount] = useState<number>(5);
  // --- Title States --- //
  const colorString = colorScale ? `(${colorScale?.slice(0, -1)})` : "";
  const basinBadge =
    selectedBasinId !== 0
      ? (zh ? BASIN_BY_ID[selectedBasinId]?.shortZh : BASIN_BY_ID[selectedBasinId]?.nameEn)
      : undefined;
  const analysisSuffix = useMemo(() => {
    if (analysisMode) {
      const twoVar = Boolean(analysisVar2);
      const thisOperation = operation === "Convolution" ? kernelOp : operation;
      const theseUnits = getOperationLabel(thisOperation, zh);
      return twoVar
        ? `+ ${analysisVar2}${theseUnits ? ` · ${theseUnits}` : ""}`
        : `${theseUnits ? `${theseUnits}` : ""}`;
    }
    return "";
  }, [analysisMode, execute, kernelOp, operation, analysisVar2, zh]);
  const showUnitButton =
    !bivariate &&
    !unitOpts.isPercent &&
    !(analysisMode && Boolean(analysisVar2)) &&
    temporalMode !== "iso_depth" &&
    temporalMode !== "iso_thickness";

  const handleExitAnalysis = () => {
    const p = usePlotStore.getState();
    const meta = p.origFieldMeta;
    const cm = useColormapStore.getState();
    if (meta) {
      useGlobalStore.setState({
        valueScales: [{ minVal: meta.minVal, maxVal: meta.maxVal }],
        scalingFactors: [meta.scaling],
      });
      cm.setFlipColormap(meta.flipColormap);
      cm.setColormapName(meta.colormapName);
      if (meta.plotType) {
        p.setPlotType(meta.plotType);
        if (meta.useOrtho !== undefined) p.setUseOrtho(meta.useOrtho);
      }
      p.setOrigFieldMeta(null);
    } else {
      const a = useAnalysisStore.getState();
      if (a.originalScalingFactor !== null) {
        useGlobalStore.setState({ scalingFactors: [a.originalScalingFactor] });
      }
    }
    usePlotStore.setState({
      temporalMode: "raw",
      temporalSigMask: null,
      cScale: 1,
      cOffset: 0,
      zRange: [-1, 1],
      probePinned: false,
      probeInfo: null,
    });
    useAnalysisStore.setState({
      analysisMode: false,
      analysisArray: new Uint8Array(1),
      analysisShape: [],
      analysisDepthRange: null,
      analysisDim: null,
      analysisInfo: { operation: undefined, kernelOp: undefined } as any,
    });
    const curDataShape = useGlobalStore.getState().dataShape;
    useGlobalStore.getState().setIsFlat(curDataShape.filter((v) => v !== 1).length <= 2);
    createDataTexture();
    invalidate();
    showToast(zh ? "已恢复原始场" : "Restored raw field", "info");
  };

  const isMobile = useIsMobile();
  const thisWidth = isMobile ? 200 : 512;

  const prevVarKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const nextKey = `${variable ?? ""}::${variable2 ?? ""}::${bivariate ? 1 : 0}`;
    if (prevVarKeyRef.current === null) {
      prevVarKeyRef.current = nextKey;
      return;
    }
    if (prevVarKeyRef.current === nextKey) return;
    prevVarKeyRef.current = nextKey;
    // Reset color & variable-scoped overlay states when switching variable or bivariate mode
    useAnalysisStore.setState({ analysisDepthRange: null });
    usePlotStore.setState({
      cScale: 1,
      cOffset: 0,
      colorScale: undefined,
      unitConversion: IDENTITY_CONVERSION,
      selectedBasinId: 0,
      temporalMode: "raw",
      temporalSigMask: null,
      origFieldMeta: null,
      diffMeta: null,
      probePinned: false,
      probeInfo: null,
    });
  }, [variable, variable2, bivariate]);

  return (
    <>
      <div className="colorbar place-items-center">
        <div
          className="colorbar-title flex items-center justify-center gap-1 min-w-0"
          style={{
            position: "absolute",
            top: "-28px",
            left: isMobile ? "50%" : "calc(50% + 36px)",
            transform: "translateX(-50%)",
            whiteSpace: "nowrap",
            maxWidth: isMobile ? "94%" : "calc(100% - 196px)",
            overflow: "hidden",
          }}
        >
          {bivariate && (
            <Button
              className="p-0 py-0 my-0"
              onClick={() => setBivariateSelection((x) => (x + 1) % 2)}
              variant="ghost"
              size="sm"
            >
              <PiSwap className="m-0 p-0" />
            </Button>
          )}
          <span className="font-semibold flex items-center">
            <Metadata data={metadata} variable={thisVariable} isMobile={true} />
          </span>

          {showUnitButton ? (
            <Popover open={unitOpen} onOpenChange={setUnitOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  title={zh ? "点击切换显示单位" : "Click to convert display units"}
                  className="inline-flex items-center px-1.5 py-0 rounded-md border border-transparent border-b-dashed border-b-muted-foreground/40 hover:border-border/70 hover:bg-accent/70 text-[13px] font-medium cursor-pointer transition-colors"
                >
                  {displayUnit ? `[${displayUnit}]` : zh ? "[单位]" : "[unit]"}
                </button>
              </PopoverTrigger>
              <PopoverContent
                align="center"
                sideOffset={44}
                className="w-[264px] p-3 rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl space-y-2.5 text-[11px] z-[80]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-xs">
                    {zh ? "单位换算" : "Unit Conversion"}
                  </span>
                  {unitConversion.id !== "none" && (
                    <button
                      type="button"
                      onClick={() => {
                        setUnitConversion(IDENTITY_CONVERSION);
                        setUnitOpen(false);
                      }}
                      className="text-[10.5px] text-primary hover:underline cursor-pointer"
                    >
                      {zh ? "恢复原始" : "Reset"}
                    </button>
                  )}
                </div>

                <div className="text-[10.5px] text-muted-foreground">
                  {zh ? `原始单位：${prettyRawUnits || "无"}` : `Source: ${prettyRawUnits || "none"}`}
                </div>
                {(unitOpts.isDelta || unitOpts.disableOffset) && (
                  <div className="rounded-md bg-sky-500/10 border border-sky-500/25 px-2 py-1 text-[10px] leading-snug text-sky-800 dark:text-sky-300">
                    {unitOpts.isDelta
                      ? zh
                        ? "距平 / 趋势 / 差值场仅应用比例缩放，自动忽略零点偏移（如 −273.15）。"
                        : "Delta / trend / diff fields apply scale factor only; zero-point offset (e.g. −273.15) is omitted."
                      : zh
                        ? "垂向柱积分场仅应用比例缩放，不施加零点偏移（如 K → °C 的 −273.15）。"
                        : "Column-integrated fields apply scale factor only; additive zero-point offsets (e.g. −273.15) are disabled."}
                  </div>
                )}

                <select
                  value={unitConversion.id}
                  onChange={(e) => {
                    const id = e.target.value;
                    if (id === "none") {
                      setUnitConversion(IDENTITY_CONVERSION);
                      setUnitOpen(false);
                      return;
                    }
                    if (id === "custom") {
                      setUnitConversion(
                        createCustomConversion(
                          Number(customScale) || 1,
                          Number(customOffset) || 0,
                          customUnit
                        )
                      );
                      return;
                    }
                    const p = suggestedUnits.find((x) => x.id === id) ?? UNIT_PRESETS.find((x) => x.id === id);
                    if (p) {
                      setUnitConversion(
                        p.densityRef
                          ? withSeawaterDensity(p, Number(density) || 1025)
                          : p
                      );
                      if (!p.densityRef) setUnitOpen(false);
                    }
                  }}
                  className="w-full h-7 rounded-md border border-input bg-background px-1.5 text-[11px]"
                >
                  <option value="none">
                    {zh
                      ? `原始单位${prettyRawUnits ? ` (${prettyRawUnits})` : ""}`
                      : `Original${prettyRawUnits ? ` (${prettyRawUnits})` : ""}`}
                  </option>
                  {suggestedUnits.length > 0 && (
                    <optgroup label={zh ? "★ 推荐换算" : "★ Recommended"}>
                      {suggestedUnits.map((p) => (
                        <option key={`sug-${p.id}`} value={p.id}>
                          {zh ? p.labelZh : p.label}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {(Object.keys(UNIT_CATEGORY_LABELS) as UnitCategory[]).map((cat) => {
                    const suggestedIds = new Set(suggestedUnits.map((s) => s.id));
                    const items = UNIT_PRESETS.filter(
                      (p) => p.category === cat && !suggestedIds.has(p.id)
                    );
                    if (items.length === 0) return null;
                    const lbl = UNIT_CATEGORY_LABELS[cat];
                    return (
                      <optgroup key={cat} label={zh ? lbl.zh : lbl.en}>
                        {items.map((p) => (
                          <option key={p.id} value={p.id}>
                            {zh ? p.labelZh : p.label}
                          </option>
                        ))}
                      </optgroup>
                    );
                  })}
                  <option value="custom">
                    {zh ? "自定义 (a·x + b)" : "Custom (a·x + b)"}
                  </option>
                </select>

                {unitConversion.densityRef !== undefined && (
                  <label className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
                    <span>{zh ? "海水密度 ρ (kg/m³)" : "Density ρ (kg/m³)"}</span>
                    <input
                      type="number"
                      value={density}
                      onChange={(e) => {
                        setDensity(e.target.value);
                        const d = Number(e.target.value);
                        if (d > 900 && d < 1200) {
                          setUnitConversion(withSeawaterDensity(unitConversion, d));
                        }
                      }}
                      className="w-20 h-6 rounded border border-input bg-background px-1.5 font-mono text-right text-foreground"
                    />
                  </label>
                )}

                {unitConversion.id === "custom" && (
                  <div className="grid grid-cols-3 gap-1.5">
                    <input
                      type="number"
                      step="any"
                      placeholder="a"
                      value={customScale}
                      onChange={(e) => {
                        setCustomScale(e.target.value);
                        setUnitConversion(
                          createCustomConversion(
                            Number(e.target.value) || 1,
                            Number(customOffset) || 0,
                            customUnit
                          )
                        );
                      }}
                      className="h-6 rounded border border-input bg-background px-1.5 font-mono text-[10.5px] text-foreground"
                    />
                    <input
                      type="number"
                      step="any"
                      placeholder="b"
                      value={customOffset}
                      onChange={(e) => {
                        setCustomOffset(e.target.value);
                        setUnitConversion(
                          createCustomConversion(
                            Number(customScale) || 1,
                            Number(e.target.value) || 0,
                            customUnit
                          )
                        );
                      }}
                      className="h-6 rounded border border-input bg-background px-1.5 font-mono text-[10.5px] text-foreground"
                    />
                    <input
                      type="text"
                      placeholder={zh ? "目标单位" : "unit"}
                      value={customUnit}
                      onChange={(e) => {
                        setCustomUnit(e.target.value);
                        setUnitConversion(
                          createCustomConversion(
                            Number(customScale) || 1,
                            Number(customOffset) || 0,
                            e.target.value
                          )
                        );
                      }}
                      className="h-6 rounded border border-input bg-background px-1.5 text-[10.5px] text-foreground"
                    />
                  </div>
                )}
              </PopoverContent>
            </Popover>
          ) : (
            displayUnit && <span>[{displayUnit}]</span>
          )}

          {basinBadge && (
            <span className="text-[11px] font-medium text-sky-700 dark:text-sky-400/90 ml-0.5">
              · {basinBadge}
            </span>
          )}
          {analysisSuffix && (
            <span className="inline-flex items-center gap-1 text-[11px] font-normal text-muted-foreground ml-0.5 min-w-0">
              <span className="truncate max-w-[140px]" title={analysisSuffix}>· {analysisSuffix}</span>
              {!diffMeta && (
                <button
                  type="button"
                  onClick={handleExitAnalysis}
                  title={zh ? "退出当前统计/运算场，恢复原始数据" : "Exit statistical/computed overlay and restore raw field"}
                  className="inline-flex items-center justify-center size-4 shrink-0 rounded-full bg-muted/70 hover:bg-rose-500/20 hover:text-rose-600 dark:hover:text-rose-400 text-muted-foreground cursor-pointer transition-colors"
                >
                  <X className="size-2.5" />
                </button>
              )}
            </span>
          )}
          {colorString && <span className="text-[11px] text-muted-foreground">{colorString}</span>}
          {!bivariate && cvdSafe && (
            <span
              title={
                zh
                  ? "感知均匀 / 色盲友好色标（CVD-safe）"
                  : "Colorblind-friendly (CVD-safe) colormap"
              }
              className="ml-1 inline-flex items-center px-1.5 py-0 rounded-full text-[9.5px] font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border border-emerald-500/30"
            >
              CVD ✓
            </span>
          )}
        </div>

        {bivariate ? (
          <BivariateColorbar
            width={thisWidth}
            height={24}
            bivariateSelection={bivariateSelection}
            tickCount={tickCount}
          />
        ) : (
          <UnivariateColorbar
            width={thisWidth}
            height={24}
            tickCount={tickCount}
            displayUnit={displayUnit}
          />
        )}
        <div
          className="opacity-55 hover:opacity-100 transition-opacity"
          style={{
            position: "absolute",
            right: "0%",
            bottom: "112%",
            display: "flex",
            width: "36px",
            justifyContent: "space-between",
          }}
        >
          <FaMinus
            size={10}
            className="cursor-pointer"
            title={zh ? "减少刻度" : "Fewer ticks"}
            onClick={() => setTickCount(Math.max(tickCount - 1, 2))}
          />
          <FaPlus
            size={10}
            className="cursor-pointer"
            title={zh ? "增加刻度" : "More ticks"}
            onClick={() => setTickCount(Math.min(tickCount + 1, 10))}
          />
        </div>
        {!bivariate && (
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label={zh ? "色标范围、变换与精度" : "Colorbar range, scale & precision"}
                title={zh ? "色标范围、变换与精度" : "Colorbar range, scale & precision"}
                className="opacity-60 hover:opacity-100 transition-opacity inline-flex items-center justify-center bg-transparent border-0 p-0 cursor-pointer"
                style={{
                  position: "absolute",
                  right: "102%",
                  bottom: "50%",
                  transform: "translateY(50%)",
                }}
              >
                <LuSettings size={16} />
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              sideOffset={10}
              className="w-[276px] p-3 rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl z-[80]"
            >
              <ColorbarRangeEditor displayUnit={displayUnit} />
              <div className="my-3 border-t border-border/60" />
              <ColorAdjuster />
            </PopoverContent>
          </Popover>
        )}
      </div>
    </>
  );
};

export default React.memo(Colorbar);
