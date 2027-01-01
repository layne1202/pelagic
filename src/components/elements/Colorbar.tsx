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
  getApplicableConversionsForUnit,
  createCustomConversion,
  withSeawaterDensity,
} from "@/lib/unitConversion";
import { isCvdSafeColormap } from "@/lib/colormapAdvisor";
import { useLanguageStore } from "@/lib/i18n";
import { BASIN_BY_ID } from "@/lib/oceanBasins";
import { beautifyScientificText } from "@/lib/figureExport";
import { X } from "lucide-react";
import { exitAnalysisMode } from "@/lib/exitAnalysisMode";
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
  const activeBivSel = bivariate ? bivariateSelection : 0;
  const thisVariable = [variable, variable2][activeBivSel];
  const rawUnits = unitList[activeBivSel];
  const prettyRawUnits = useMemo(() => beautifyScientificText(rawUnits), [rawUnits]);
  const activeAnalysisOp = analysisMode
    ? operation === "Convolution"
      ? kernelOp
      : operation
    : undefined;
  const unitOpts = useMemo(
    () => getDisplayUnitOpts(temporalMode, diffMeta?.op, activeAnalysisOp),
    [temporalMode, diffMeta?.op, activeAnalysisOp]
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
  const applicableUnits = useMemo(
    () => getApplicableConversionsForUnit(rawUnits, thisVariable ?? undefined, unitOpts),
    [rawUnits, thisVariable, unitOpts]
  );

  // Sync local density / custom input fields when unitConversion changes externally (e.g. .bzproj restore)
  useEffect(() => {
    if (unitConversion.densityRef !== undefined && Number.isFinite(unitConversion.densityRef)) {
      setDensity(String(unitConversion.densityRef));
    }
    if (unitConversion.id === "custom") {
      setCustomScale(String(unitConversion.scale));
      setCustomOffset(String(unitConversion.offset));
      setCustomUnit(unitConversion.targetUnit ?? "");
    }
  }, [unitConversion.id, unitConversion.densityRef, unitConversion.scale, unitConversion.offset, unitConversion.targetUnit]);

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
    !unitOpts.bypassConversion &&
    !(analysisMode && Boolean(analysisVar2)) &&
    temporalMode !== "iso_depth" &&
    temporalMode !== "iso_thickness";

  const handleExitAnalysis = () => {
    exitAnalysisMode({ invalidate });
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
    setBivariateSelection(0);
    useColormapStore.getState().setBivariateSelection(0);
    useGlobalStore.setState({ transferFunc: (x: number) => x });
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
              onClick={() =>
                setBivariateSelection((x) => {
                  const next = (x + 1) % 2;
                  useColormapStore.getState().setBivariateSelection(next);
                  return next;
                })
              }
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
                  value={
                    unitOpts.disableOffset && Math.abs(unitConversion.offset) >= 1e-12
                      ? "none"
                      : unitConversion.id
                  }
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
                    const p = applicableUnits.find((x) => x.id === id);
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
                  {applicableUnits.map((p) => (
                    <option key={p.id} value={p.id}>
                      {zh ? p.labelZh : p.label}
                    </option>
                  ))}
                  {unitConversion.id !== "none" &&
                    unitConversion.id !== "custom" &&
                    !(unitOpts.disableOffset && Math.abs(unitConversion.offset) >= 1e-12) &&
                    !applicableUnits.some((p) => p.id === unitConversion.id) && (
                      <option value={unitConversion.id}>
                        {zh ? unitConversion.labelZh : unitConversion.label}
                      </option>
                    )}
                  <option value="custom">
                    {zh ? "自定义 (a·x + b)" : "Custom (a·x + b)"}
                  </option>
                </select>
                {applicableUnits.length === 0 && (
                  <div className="text-[10px] text-muted-foreground/85 leading-snug">
                    {zh
                      ? "当前单位暂无适用内置换算，可使用「自定义 (a·x + b)」。"
                      : "No built-in conversions apply to this unit; use Custom (a·x + b)."}
                  </div>
                )}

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
