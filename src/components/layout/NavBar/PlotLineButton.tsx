"use client";

import React, { useEffect, useMemo } from "react";
import { VscGraphLine } from "react-icons/vsc";
import { DepthProfileIcon } from "@/components/widgets/Icons";
import { usePlotStore } from "@/stores/PlotStore";
import { useShallow } from "zustand/shallow";
import "../css/PlotLineButton.css";
import { Button } from "@/components/ui/button-enhanced";
import { useGlobalStore } from "@/stores/GlobalStore";
import { QuickTip } from "@/components/widgets/QuickTip";
import { useT } from "@/lib/i18n";
import { useAxisIndices } from "@/hooks";
import { getToolSeriesCapabilities } from "@/lib/axisOrientation";
import { prepareCleanToolMode } from "@/lib/resetState";
import { cn } from "@/lib/utils";

/**
 * Left toolbar 1D extraction pair:
 * 1) Time Series (horizontal) — strictly shown when timeLen >= 2 (single-file 3D/4D or multi-file merged).
 * 2) Depth Profile (vertical) — strictly shown when depthLen >= 2 (hidden when dataset has no depth axis).
 */
const PlotLineButton = () => {
  const { t } = useT();
  const zh = t.plot === "绘图";
  const {
    selectTS,
    selectProfile,
    displaceFaces,
    plotType,
    multiFileInfo,
    setSelectTS,
    setSelectProfile,
  } = usePlotStore(
    useShallow((s) => ({
      selectTS: s.selectTS,
      selectProfile: s.selectProfile,
      displaceFaces: s.displaceFaces,
      plotType: s.plotType,
      multiFileInfo: s.multiFileInfo,
      setSelectTS: s.setSelectTS,
      setSelectProfile: s.setSelectProfile,
    }))
  );
  const { plotOn, dataShape, dimNames, dimUnits, zMeta, variable } = useGlobalStore(
    useShallow((s) => ({
      plotOn: s.plotOn,
      dataShape: s.dataShape,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      zMeta: s.zMeta,
      variable: s.variable,
    }))
  );
  const { zIdx } = useAxisIndices();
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

  const instanced = ["sphere", "flat"].includes(plotType) && displaceFaces;

  useEffect(() => {
    if ((!cap.hasTimeSeries || instanced) && selectTS) {
      setSelectTS(false);
    }
  }, [cap.hasTimeSeries, instanced, selectTS, setSelectTS]);

  useEffect(() => {
    if ((!cap.hasDepthProfile || instanced) && selectProfile) {
      setSelectProfile(false);
    }
  }, [cap.hasDepthProfile, instanced, selectProfile, setSelectProfile]);

  if (!plotOn) return null;

  return (
    <>
      {cap.hasTimeSeries && (
        <QuickTip
          message={
            instanced
              ? t.transectInstancedWarn
              : zh
                ? `时间序列（共 ${cap.timeLen} 个时间步；${selectTS ? "再次点击隐藏" : "点击展开并采样"}）`
                : `Time Series (${cap.timeLen} timesteps; ${selectTS ? "click again to hide" : "click to open & sample"})`
          }
        >
          <div>
            <Button
              variant="ghost"
              size="icon"
              disabled={instanced}
              aria-label={zh ? "时间序列" : "Time Series"}
              aria-pressed={selectTS}
              className={cn(
                "size-10 cursor-pointer rounded-xl transition-all",
                selectTS && "bg-sky-500/15 ring-1 ring-sky-400/40"
              )}
              onClick={() => {
                if (instanced) return;
                const next = !selectTS;
                if (next) prepareCleanToolMode("series");
                setSelectTS(next);
              }}
            >
              <VscGraphLine
                className="size-5"
                style={{
                  color: selectTS ? "#38bdf8" : "var(--text-plot)",
                }}
              />
            </Button>
          </div>
        </QuickTip>
      )}

      {cap.hasDepthProfile && (
        <QuickTip
          message={
            instanced
              ? t.transectInstancedWarn
              : zh
                ? `深度廓线（共 ${cap.depthLen} 层；${selectProfile ? "再次点击隐藏" : "点击展开并采样"}）`
                : `Depth Profile (${cap.depthLen} levels; ${selectProfile ? "click again to hide" : "click to open & sample"})`
          }
        >
          <div>
            <Button
              variant="ghost"
              size="icon"
              disabled={instanced}
              aria-label={zh ? "深度廓线" : "Depth Profile"}
              aria-pressed={selectProfile}
              className={cn(
                "size-10 cursor-pointer rounded-xl transition-all",
                selectProfile && "bg-emerald-500/15 ring-1 ring-emerald-400/40"
              )}
              onClick={() => {
                if (instanced) return;
                const next = !selectProfile;
                if (next) prepareCleanToolMode("profile");
                setSelectProfile(next);
              }}
            >
              <DepthProfileIcon
                className="size-5"
                style={{
                  color: selectProfile ? "#10b981" : "var(--text-plot)",
                }}
              />
            </Button>
          </div>
        </QuickTip>
      )}
    </>
  );
};

export default PlotLineButton;
