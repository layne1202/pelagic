"use client";

import React, { useMemo } from 'react'
import '../css/MainPanel.css'
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore, isActiveField3D } from '@/stores/PlotStore';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useShallow } from 'zustand/shallow';
import { PiSphereThin, PiCubeLight } from "react-icons/pi";
import { CgMenuGridO } from "react-icons/cg";
import { MdOutlineSquare } from "react-icons/md";
import { AlertTriangle } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import { Button } from "@/components/ui/button-enhanced"
import { QuickTip } from "@/components/widgets/QuickTip"
import { PanelButton, usePanelSide } from './PanelButton';
import { useT } from '@/lib/i18n';

const plotTypes = ['volume', 'point-cloud', 'sphere', 'flat'] as const;
type PlotTypeKey = (typeof plotTypes)[number];

const plotTriggerIcons: Record<PlotTypeKey, React.ReactNode> = {
  'volume': <PiCubeLight className="size-7" />,
  'point-cloud': <CgMenuGridO className="size-7" />,
  'sphere': <PiSphereThin className="size-7" />,
  'flat': <MdOutlineSquare className="size-7" />,
};

const plotOptionIcons: Record<PlotTypeKey, React.ReactNode> = {
  'volume': <PiCubeLight className="size-5 shrink-0" />,
  'point-cloud': <CgMenuGridO className="size-5 shrink-0" />,
  'sphere': <PiSphereThin className="size-5 shrink-0" />,
  'flat': <MdOutlineSquare className="size-5 shrink-0" />,
};

const PlotType = () => {
  const { t } = useT();
  const zh = t.plot === '绘图';
  const plotTypeLabel: Record<PlotTypeKey, string> = {
    'volume': t.plotType_volume,
    'point-cloud': t.plotType_pointCloud,
    'sphere': t.plotType_sphere,
    'flat': t.plotType_flat,
  };
  const { plotType, setPlotType, setUseOrtho } = usePlotStore(useShallow(s => ({
    plotType: s.plotType, setPlotType: s.setPlotType, setUseOrtho: s.setUseOrtho
  })));
  const { isFlat, variable, dataShape, is4D, borderCompatible } = useGlobalStore(useShallow(s => ({
    isFlat: s.isFlat, variable: s.variable, dataShape: s.dataShape, is4D: s.is4D, borderCompatible: s.borderCompatible
  })));
  const { analysisMode, analysisShape } = useAnalysisStore(useShallow(s => ({
    analysisMode: s.analysisMode, analysisShape: s.analysisShape
  })));
  const activeIs3D = isActiveField3D(isFlat, analysisMode, analysisShape);
  const popoverSide = usePanelSide();
  const dataSize = useMemo(() => {
    const product = dataShape.reduce((accum, val) => accum * val, 1);
    return is4D ? product / (dataShape[0] || 1) : product;
  }, [dataShape, is4D]);

  const activeIcon = plotTriggerIcons[plotType as PlotTypeKey] ?? plotTriggerIcons['sphere'];

  return (
    <Popover>
      <PopoverTrigger asChild>
        <PanelButton
          icon={activeIcon}
          tooltip={t.changePlotType}
          disabled={variable === 'Default'}
        />
      </PopoverTrigger>
      <PopoverContent
        side={popoverSide}
        className="w-[164px] p-2 rounded-xl border border-border/80 shadow-xl"
      >
        <div className="px-2 pb-1.5 mb-1.5 border-b border-border/60 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
          {zh ? '视图模式' : 'Plot Type'}
        </div>
        <div className="flex flex-col gap-1">
          {plotTypes.map((val, idx) => {
            if (idx < 2 && isFlat) return null; // Volume/point-cloud unavailable for natively flat data
            if (val === 'sphere' && !borderCompatible) return null; // Hide Earth globe for non-geographic datasets
            const disabledFor2DDerived = idx < 2 && !activeIs3D;
            const isActive = plotType === val && !disabledFor2DDerived;
            const isLargePointCloud = val === 'point-cloud' && dataSize > 30e6 && !disabledFor2DDerived;
            const label = plotTypeLabel[val] ?? val;

            const button = (
              <Button
                key={val}
                variant={isActive ? "default" : "ghost"}
                size="sm"
                disabled={disabledFor2DDerived}
                className={`w-full h-9 px-2.5 justify-start gap-2.5 rounded-lg text-xs font-medium transition-all ${
                  disabledFor2DDerived
                    ? 'opacity-45 cursor-not-allowed text-muted-foreground'
                    : isActive
                      ? 'cursor-pointer shadow-sm'
                      : isLargePointCloud
                        ? 'cursor-pointer text-amber-600 dark:text-amber-400 hover:bg-amber-500/10'
                        : 'cursor-pointer text-foreground/85 hover:bg-muted/80 hover:text-foreground'
                }`}
                onClick={() => {
                  if (disabledFor2DDerived) return;
                  const gsNow = useGlobalStore.getState();
                  const asNow = useAnalysisStore.getState();
                  if (idx < 2 && !isActiveField3D(gsNow.isFlat, asNow.analysisMode, asNow.analysisShape)) {
                    return;
                  }
                  setPlotType(val);
                  if (val === "flat" || val === "sphere") {
                    setUseOrtho(true);
                  } else {
                    setUseOrtho(false);
                  }
                }}
                aria-label={label}
                aria-pressed={isActive}
                title={
                  disabledFor2DDerived
                    ? (zh ? '当前 2D 衍生场仅支持平面/球面视图（恢复 3D 场后可用）' : 'Unavailable for 2D derived field (restore 3D field first)')
                    : label
                }
              >
                {plotOptionIcons[val]}
                <span className="truncate flex-1 text-left">{label}</span>
                {isLargePointCloud && (
                  <AlertTriangle className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
                )}
              </Button>
            );

            if (disabledFor2DDerived) {
              return (
                <QuickTip
                  key={`${val}-2d-tip`}
                  message={zh ? '当前 2D 衍生场不支持 3D 体渲染/点云（请先恢复原始 3D 场）' : '3D Volume / Point-Cloud unavailable for 2D derived field (restore 3D field first)'}
                  side="left"
                >
                  <div>{button}</div>
                </QuickTip>
              );
            }
            if (!isLargePointCloud) return button;
            return (
              <QuickTip key="pc-warning" message={t.poorPerfWarn} side="left">
                <div>{button}</div>
              </QuickTip>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
};

export default PlotType
