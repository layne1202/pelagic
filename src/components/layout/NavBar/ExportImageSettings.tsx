"use client";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IoImage } from "react-icons/io5";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Input, Hider, Button, Switcher, QuickTip } from "@/components/ui";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useShallow } from "zustand/shallow";
import {
  ChevronRight,
  Clock,
  Compass,
  Film,
  Layers,
  Loader2,
  MoveHorizontal,
  Orbit,
  RefreshCw,
  Scan,
  Video,
  X,
} from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { BsBoxArrowRight } from "react-icons/bs";
import { FaLongArrowAltRight } from "react-icons/fa";
import {
  FieldLabel,
  Section,
  CollapsibleSection,
  Group,
  Field,
  SwitchField,
} from "@/components/widgets/SettingFields";
import { useT } from "@/lib/i18n";
import { beautifyScientificText } from "@/lib/figureExport";
import { getToolSeriesCapabilities } from "@/lib/axisOrientation";
import { decodeCFTime } from "@/lib/oceanAnalytics";
import {
  computeStepSchedule,
  getAvailableAnimModes,
  normalizeCameraViewKind,
  resolveEffectiveAnimMode,
  type ConcreteAnimMode,
} from "@/lib/cinematicCamera";
import type { AnimLayoutMode, AnimResolution } from "@/stores/ImageExportStore";

const capitalize = (str: string) => str.charAt(0).toUpperCase() + str.slice(1);

const StackedInput = ({
  id,
  label,
  ...props
}: { id: string; label: string } & React.ComponentProps<typeof Input>) => (
  <div className="flex flex-col gap-1">
    <FieldLabel htmlFor={id}>{label}</FieldLabel>
    <Input id={id} className="h-8" {...props} />
  </div>
);

function formatAxisOptionLabel(
  val: number | undefined,
  unit: string | undefined,
  isTime: boolean,
  isDepth: boolean,
  idx: number
): string {
  if (val === undefined || !Number.isFinite(val)) return `#${idx + 1}`;
  if (isTime && (unit ?? "").toLowerCase().includes("since")) {
    const cf = decodeCFTime([val], unit)?.[0]?.label;
    if (cf) return cf;
  }
  if (isDepth) {
    const absV = Math.abs(val);
    const numStr = absV >= 100 ? val.toFixed(0) : Number.isInteger(val) ? String(val) : val.toFixed(1);
    const cleanU = beautifyScientificText(unit) || "m";
    return `${numStr} ${cleanU}`;
  }
  return Number.isInteger(val) ? String(val) : val.toFixed(1);
}

function buildSelectableIndices(totalLen: number, keepA: number, keepB: number, maxOptions = 400): number[] {
  if (totalLen <= 0) return [];
  if (totalLen <= maxOptions) {
    return Array.from({ length: totalLen }, (_, i) => i);
  }
  const set = new Set<number>([0, totalLen - 1]);
  if (keepA >= 0 && keepA < totalLen) set.add(keepA);
  if (keepB >= 0 && keepB < totalLen) set.add(keepB);
  const step = (totalLen - 1) / Math.max(1, maxOptions - 1);
  for (let i = 0; i < maxOptions; i++) {
    set.add(Math.min(totalLen - 1, Math.round(i * step)));
  }
  return Array.from(set).sort((a, b) => a - b);
}

function renderModeIcon(id: ConcreteAnimMode) {
  const cls = "size-3 shrink-0 opacity-85";
  switch (id) {
    case "time":
      return <Clock className={cls} />;
    case "depth":
      return <Layers className={cls} />;
    case "orbit":
      return <Orbit className={cls} />;
    case "orbit_sweep":
      return <RefreshCw className={cls} />;
    case "depth_orbit":
      return <Layers className={cls} />;
    case "cinematic_flyover":
      return <Video className={cls} />;
    case "polar_spiral":
      return <Compass className={cls} />;
    case "pendulum_showcase":
      return <MoveHorizontal className={cls} />;
    case "pan_zoom_tour":
      return <Scan className={cls} />;
    default:
      return <Film className={cls} />;
  }
}

export const RecordingStudioHud: React.FC<{
  zh: boolean;
  modeLabel: string;
  resolution: AnimResolution;
  fps: number;
}> = ({ zh, modeLabel, resolution, fps }) => {
  const { isExportingVideo, frozenBackdropUrl, exportVideoProgress, requestCancelExport } = useImageExportStore(
    useShallow((s) => ({
      isExportingVideo: s.isExportingVideo,
      frozenBackdropUrl: s.frozenBackdropUrl,
      exportVideoProgress: s.exportVideoProgress,
      requestCancelExport: s.requestCancelExport,
    }))
  );

  useEffect(() => {
    if (!isExportingVideo) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        requestCancelExport();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isExportingVideo, requestCancelExport]);

  if (!isExportingVideo || typeof document === "undefined") return null;

  const current = exportVideoProgress?.current ?? 0;
  const total = Math.max(1, exportVideoProgress?.total ?? 1);
  const pct = Math.max(0, Math.min(100, Math.round((current / total) * 100)));
  const stage = exportVideoProgress?.stage || (zh ? "正在准备录制…" : "Preparing recording…");
  const previewUrl = exportVideoProgress?.previewDataUrl;

  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-[#e6edf5] dark:bg-[#080d18] p-4 select-none overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-label={zh ? "MP4 动画录制工作室" : "MP4 Recording Studio"}
      data-testid="recording-studio-veil"
    >
      {frozenBackdropUrl && (
        <img
          src={frozenBackdropUrl}
          alt=""
          aria-hidden="true"
          className="absolute inset-0 w-full h-full object-cover scale-105 blur-xl opacity-45 dark:opacity-35 pointer-events-none select-none"
        />
      )}
      <div
        aria-hidden="true"
        className="absolute inset-0 pointer-events-none bg-[radial-gradient(ellipse_at_center,rgba(230,237,245,0.12)_22%,rgba(203,213,225,0.72)_100%)] dark:bg-[radial-gradient(ellipse_at_center,rgba(8,13,24,0.18)_20%,rgba(4,7,15,0.84)_100%)]"
      />
      <div className="relative z-10 w-[min(468px,calc(100vw-32px))] rounded-2xl border border-border/80 bg-popover/96 text-popover-foreground shadow-2xl overflow-hidden">
        {/* Studio Header */}
        <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border/60 bg-muted/30">
          <div className="flex items-center gap-2 min-w-0">
            <span className="relative flex size-2.5 shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-500 opacity-70" />
              <span className="relative inline-flex rounded-full size-2.5 bg-rose-500" />
            </span>
            <span className="text-xs font-semibold tracking-tight truncate">
              {zh ? "Pelagic Studio · 录制中" : "Pelagic Studio · Recording"}
            </span>
            <span className="px-1.5 py-0.5 rounded-md bg-muted text-[10px] font-mono text-muted-foreground shrink-0">
              {modeLabel}
            </span>
          </div>
          <button
            type="button"
            onClick={() => requestCancelExport()}
            title={zh ? "取消录制 (Esc)" : "Cancel recording (Esc)"}
            aria-label={zh ? "取消录制" : "Cancel recording"}
            className="size-6 rounded-lg inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer shrink-0"
          >
            <X className="size-3.5" />
          </button>
        </div>

        {/* Live 16:9 Cinema Monitor Preview */}
        <div className="p-4 pb-3">
          <div className="relative aspect-video w-full rounded-xl overflow-hidden border border-border/70 bg-muted/50 shadow-inner flex items-center justify-center">
            {previewUrl ? (
              <img
                src={previewUrl}
                alt={zh ? "录制帧实时预览" : "Live rendered frame preview"}
                className="w-full h-full object-contain"
              />
            ) : (
              <div className="flex flex-col items-center gap-2 text-muted-foreground">
                <Loader2 className="size-5 animate-spin opacity-75" />
                <span className="text-[11px] font-medium">
                  {zh ? "正在初始化高清渲染画布…" : "Initializing studio frame canvas…"}
                </span>
              </div>
            )}
            <div className="absolute top-2 right-2 px-2 py-0.5 rounded-full bg-background/80 backdrop-blur-sm border border-border/60 text-[10px] font-mono tabular-nums text-foreground/90">
              {resolution === "1080p" ? "1920×1080" : "1280×720"} · {fps} fps
            </div>
          </div>

          {/* Progress Bar & Status */}
          <div className="mt-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate font-medium text-foreground/90">{stage}</span>
              <span className="shrink-0 font-mono tabular-nums text-[11px] text-muted-foreground">
                {zh ? `帧 ${current} / ${total}` : `Frame ${current} / ${total}`} · {pct}%
              </span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-sky-500 via-blue-500 to-indigo-500 transition-[width] duration-200 ease-out"
                style={{ width: `${Math.max(2, pct)}%` }}
              />
            </div>
          </div>
        </div>

        {/* Footer Controls */}
        <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-t border-border/60 bg-muted/20">
          <span className="text-[10.5px] text-muted-foreground truncate">
            {zh ? "主视口已防抖动锁定 · Esc 随时取消" : "Viewport locked · Press Esc anytime to cancel"}
          </span>
          <Button
            variant="destructive"
            size="sm"
            className="h-7 px-3 text-[11px] font-semibold cursor-pointer shrink-0"
            onClick={() => requestCancelExport()}
          >
            <X className="size-3 mr-1" />
            {zh ? "取消录制" : "Cancel"}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
};

const ExportImageSettings = () => {
  const { t } = useT();
  const zh = t.plot === "绘图";
  const {
    backdrop,
    includeColorbar,
    includeTitle,
    exportScale,
    includeWatermark,
    includeSubtitle,
    subtitle,
    includeGraticule,
    cbarLoc,
    cbarNum,
    useCustomRes,
    customRes,
    includeAxis,
    mainTitle,
    cbarLabels,
    cbarUnits,
    animate,
    animMode,
    animLayout,
    animResolution,
    animTimeRange,
    animDepthRange,
    isExportingVideo,
    frames,
    frameRate,
    orbitDeg,
    orbitDir,
    preview,
    pingpong,
    ExportImg,
    EnableExport,
    setBackdrop,
    setIncludeColorbar,
    setIncludeTitle,
    setExportScale,
    triggerExportSvg,
    triggerExportPdf,
    setIncludeWatermark,
    setIncludeSubtitle,
    setSubtitle,
    setIncludeGraticule,
    setCbarLoc,
    setCbarNum,
    setUseCustomRes,
    setCustomRes,
    setIncludeAxis,
    setMainTitle,
    setCbarLabels,
    setAnimate,
    setAnimMode,
    setAnimLayout,
    setAnimResolution,
    setAnimTimeRange,
    setAnimDepthRange,
    setFrames,
    setFrameRate,
    setKeyFrameEditor,
    setCbarUnits,
    setPingpong,
    setPreview,
    setPreviewExtent,
    setOrbitDeg,
  } = useImageExportStore(useShallow((s) => s));

  const isExportingStatic = Boolean(
    useImageExportStore((s) => (s as { isExportingStatic?: boolean }).isExportingStatic)
  );
  const isAnyExporting = isExportingVideo || isExportingStatic;

  const { plotType, zSlice, multiFileInfo, exportBbox, exportGridStep, temporalMode, setExportBbox, setExportGridStep } = usePlotStore(
    useShallow((s) => ({
      plotType: s.plotType,
      zSlice: s.zSlice,
      multiFileInfo: s.multiFileInfo,
      exportBbox: s.exportBbox,
      exportGridStep: s.exportGridStep,
      temporalMode: s.temporalMode,
      setExportBbox: s.setExportBbox,
      setExportGridStep: s.setExportGridStep,
    }))
  );
  const { variable, variable2, dataShape, dimArrays, dimNames, dimUnits, zMeta, bivariate, units, isFlat } = useGlobalStore(
    useShallow((s) => ({
      variable: s.variable,
      variable2: s.variable2,
      dataShape: s.dataShape,
      dimArrays: s.dimArrays,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      zMeta: s.zMeta,
      bivariate: s.bivariate,
      units: s.units,
      isFlat: s.isFlat,
    }))
  );
  const { analysisMode, analysisShape } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      analysisShape: s.analysisShape,
    }))
  );
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [showAdvancedAnim, setShowAdvancedAnim] = useState(false);
  const prevVarRef = useRef<string | undefined>(variable);
  const userEditedFramesRef = useRef(false);
  const prevSliceKeyRef = useRef<string>("");

  const BBOX_DEFAULTS: [number, number, number, number] = [-180, 180, -90, 90];
  const [bboxDraft, setBboxDraft] = useState<[string, string, string, string]>(() =>
    exportBbox
      ? [String(exportBbox[0]), String(exportBbox[1]), String(exportBbox[2]), String(exportBbox[3])]
      : ["", "", "", ""]
  );
  const lastCommittedBboxRef = useRef<[number, number, number, number] | null>(exportBbox);

  useEffect(() => {
    const prev = lastCommittedBboxRef.current;
    const same =
      prev === exportBbox ||
      (prev !== null &&
        exportBbox !== null &&
        prev[0] === exportBbox[0] &&
        prev[1] === exportBbox[1] &&
        prev[2] === exportBbox[2] &&
        prev[3] === exportBbox[3]);
    if (!same) {
      lastCommittedBboxRef.current = exportBbox;
      setBboxDraft(
        exportBbox
          ? [String(exportBbox[0]), String(exportBbox[1]), String(exportBbox[2]), String(exportBbox[3])]
          : ["", "", "", ""]
      );
    }
  }, [exportBbox]);

  const axisMapping = useZarrStore((s) => s.axisMapping);
  const zAxisIdx = axisMapping?.z >= 0 ? axisMapping.z : Math.max(0, (dimArrays?.length || 3) - 3);
  const seriesCap = getToolSeriesCapabilities({
    dataShape,
    dimNames,
    dimUnits,
    zIdx: zAxisIdx,
    zMeta,
    variable,
    multiFileInfo,
  });

  // Disable time/depth evolution modes on static 2D datasets and static 2D derived analysis fields
  const isStatic2DDerived = Boolean(
    analysisMode &&
      analysisShape &&
      analysisShape.length > 0 &&
      (analysisShape.length < 3 || analysisShape[0] <= 1)
  );
  const isStatic2DDataset = Boolean(
    isFlat &&
      dataShape.length <= 2 &&
      !seriesCap.hasTimeSeries &&
      !seriesCap.hasDepthProfile
  );
  const isDerivedCollapsedTime = Boolean(analysisMode && temporalMode && temporalMode !== "raw");
  const canSweepTime = !isStatic2DDerived && !isStatic2DDataset && !isDerivedCollapsedTime && seriesCap.hasTimeSeries;
  const canSweepDepth = !isStatic2DDerived && !isStatic2DDataset && seriesCap.hasDepthProfile;

  const viewKind = normalizeCameraViewKind(plotType);
  const availableModes = useMemo(
    () =>
      getAvailableAnimModes(viewKind, {
        hasTime: canSweepTime,
        hasDepth: canSweepDepth,
      }),
    [viewKind, canSweepTime, canSweepDepth]
  );

  const effectiveAnimMode = useMemo(
    () =>
      resolveEffectiveAnimMode(animMode, viewKind, {
        hasTime: canSweepTime,
        hasDepth: canSweepDepth,
      }),
    [animMode, viewKind, canSweepTime, canSweepDepth]
  );

  const activeModeMeta = useMemo(
    () => availableModes.find((m) => m.id === effectiveAnimMode) ?? availableModes[0],
    [availableModes, effectiveAnimMode]
  );

  const noAvailableAnimModes = availableModes.length === 0;

  // Automatically fall back to a valid mode when switching views (volume / sphere / flat)
  useEffect(() => {
    if (availableModes.length === 0) return;
    if (animMode !== "auto" && !availableModes.some((m) => m.id === animMode)) {
      setAnimMode(effectiveAnimMode);
    }
  }, [animMode, availableModes, effectiveAnimMode, setAnimMode]);

  // Reset custom ranges cleanly when variable changes or indices fall out of bounds
  useEffect(() => {
    if (prevVarRef.current !== variable) {
      prevVarRef.current = variable;
      userEditedFramesRef.current = false;
      setAnimTimeRange(null);
      setAnimDepthRange(null);
      return;
    }
    if (
      animTimeRange &&
      (seriesCap.timeLen < 2 ||
        animTimeRange[0] < 0 ||
        animTimeRange[1] >= seriesCap.timeLen ||
        animTimeRange[0] > animTimeRange[1])
    ) {
      setAnimTimeRange(null);
    }
    if (
      animDepthRange &&
      (seriesCap.depthLen < 2 ||
        animDepthRange[0] < 0 ||
        animDepthRange[1] >= seriesCap.depthLen ||
        animDepthRange[0] > animDepthRange[1])
    ) {
      setAnimDepthRange(null);
    }
  }, [variable, seriesCap.timeLen, seriesCap.depthLen, animTimeRange, animDepthRange, setAnimTimeRange, setAnimDepthRange]);

  const canOrbit = viewKind !== "flat";
  const showTimeRange = Boolean(canSweepTime && activeModeMeta?.usesTime && seriesCap.timeLen >= 2);
  const showDepthRange = Boolean(canSweepDepth && activeModeMeta?.usesDepth && seriesCap.depthLen >= 2);
  const allowPingpong =
    !noAvailableAnimModes && (effectiveAnimMode === "time" || effectiveAnimMode === "depth");

  const clampedTimeStart = animTimeRange ? Math.max(0, Math.min(seriesCap.timeLen - 1, animTimeRange[0])) : 0;
  const clampedTimeEnd = animTimeRange
    ? Math.max(clampedTimeStart, Math.min(seriesCap.timeLen - 1, animTimeRange[1]))
    : Math.max(0, seriesCap.timeLen - 1);

  const clampedDepthStart = animDepthRange ? Math.max(0, Math.min(seriesCap.depthLen - 1, animDepthRange[0])) : 0;
  const clampedDepthEnd = animDepthRange
    ? Math.max(clampedDepthStart, Math.min(seriesCap.depthLen - 1, animDepthRange[1]))
    : Math.max(0, seriesCap.depthLen - 1);

  const timeOptions = useMemo(() => {
    if (!showTimeRange) return [];
    const arr = seriesCap.timeDimIdx >= 0 ? dimArrays[seriesCap.timeDimIdx] : undefined;
    const unit = seriesCap.timeDimIdx >= 0 ? dimUnits[seriesCap.timeDimIdx] : "";
    return buildSelectableIndices(seriesCap.timeLen, clampedTimeStart, clampedTimeEnd).map((idx) => ({
      idx,
      label: formatAxisOptionLabel(arr?.[idx] !== undefined ? Number(arr[idx]) : undefined, unit, true, false, idx),
    }));
  }, [showTimeRange, seriesCap.timeLen, seriesCap.timeDimIdx, dimArrays, dimUnits, clampedTimeStart, clampedTimeEnd]);

  const depthOptions = useMemo(() => {
    if (!showDepthRange) return [];
    const arr = seriesCap.depthDimIdx >= 0 ? dimArrays[seriesCap.depthDimIdx] : undefined;
    const unit = seriesCap.depthDimIdx >= 0 ? dimUnits[seriesCap.depthDimIdx] : "";
    return buildSelectableIndices(seriesCap.depthLen, clampedDepthStart, clampedDepthEnd).map((idx) => ({
      idx,
      label: formatAxisOptionLabel(arr?.[idx] !== undefined ? Number(arr[idx]) : undefined, unit, false, true, idx),
    }));
  }, [showDepthRange, seriesCap.depthLen, seriesCap.depthDimIdx, dimArrays, dimUnits, clampedDepthStart, clampedDepthEnd]);

  // Estimate frame count & duration matching ExportCanvas scheduling
  const totalAnimFrames = useMemo(() => {
    const isVolView = viewKind === "volume" || viewKind === "point-cloud";
    if (showTimeRange) {
      const sched = computeStepSchedule({
        totalLen: seriesCap.timeLen,
        range: animTimeRange,
        maxSteps: 160,
        pingpong: pingpong && allowPingpong,
      });
      return Math.max(2, sched.stepIndices.length);
    }
    if (showDepthRange) {
      const sched = computeStepSchedule({
        totalLen: seriesCap.depthLen,
        range: animDepthRange,
        maxSteps: 160,
        pingpong: pingpong && allowPingpong,
      });
      if (isVolView && seriesCap.isDepthActiveZ) {
        const span = Math.max(1, sched.endIdx - sched.startIdx + 1);
        const minSmooth =
          effectiveAnimMode === "depth_orbit" || effectiveAnimMode === "orbit_sweep"
            ? Math.max(48, Math.min(120, frames >= 24 ? frames : frameRate * 5))
            : Math.max(32, Math.min(120, span));
        if (span < minSmooth && sched.endIdx > sched.startIdx) {
          return pingpong && effectiveAnimMode === "depth" ? minSmooth * 2 - 2 : minSmooth;
        }
      }
      return Math.max(2, sched.stepIndices.length);
    }
    const defN = activeModeMeta?.defaultFrames ?? 60;
    return Math.max(24, Math.min(180, frames >= 24 && frames !== 60 ? frames : Math.max(defN, frameRate * 4)));
  }, [
    viewKind,
    showTimeRange,
    showDepthRange,
    seriesCap.timeLen,
    seriesCap.depthLen,
    seriesCap.isDepthActiveZ,
    animTimeRange,
    animDepthRange,
    pingpong,
    allowPingpong,
    effectiveAnimMode,
    frames,
    frameRate,
    activeModeMeta,
  ]);

  const estDurationSec = (totalAnimFrames / Math.max(1, frameRate)).toFixed(1);

  const cbarLocList = bivariate
    ? ["bottomLeft", "bottomRight", "topLeft", "topRight"]
    : ["bottom", "right", "top", "left"];

  const locLabels: Record<string, string> = {
    left: t.loc_left,
    right: t.loc_right,
    top: t.loc_top,
    bottom: t.loc_bottom,
    bottomLeft: t.loc_bottomLeft,
    bottomRight: t.loc_bottomRight,
    topLeft: t.loc_topLeft,
    topRight: t.loc_topRight,
  };

  useEffect(() => {
    if (userEditedFramesRef.current) return;
    const shapeLength = dimArrays?.length || 3;
    const zIdx = axisMapping?.z >= 0 ? axisMapping.z : Math.max(0, shapeLength - 3);
    const zArray = dimArrays[zIdx];
    const zLength = zArray?.length || 1;
    const sliceDist = zSlice[1] ? zSlice[1] - zSlice[0] : zLength - zSlice[0];
    const sliceKey = `${variable ?? ""}:${zIdx}:${zSlice[0]}:${zSlice[1] ?? ""}:${zLength}`;
    if (sliceKey === prevSliceKeyRef.current) return;
    prevSliceKeyRef.current = sliceKey;
    if (sliceDist >= 2) {
      setFrames(Math.max(2, Math.min(240, sliceDist)));
    }
  }, [variable, zSlice, dimArrays, axisMapping, setFrames]);

  const updateCbarLabels =
    (idx: number) =>
    (e: React.ChangeEvent<HTMLInputElement>): void => {
      const next = [...cbarLabels];
      next[idx] = e.target.value;
      setCbarLabels(next);
    };
  const updateCbarUnits =
    (idx: number) =>
    (e: React.ChangeEvent<HTMLInputElement>): void => {
      const next = [...cbarUnits];
      next[idx] = e.target.value;
      setCbarUnits(next);
    };

  const prettyVar = beautifyScientificText(variable);
  const prettyUnit = beautifyScientificText(units[0]);

  const handlePrimaryExport = () => {
    const st = useImageExportStore.getState() as ReturnType<typeof useImageExportStore.getState> & {
      isExportingStatic?: boolean;
    };
    if (st.isExportingVideo || st.isExportingStatic) return;
    if (animate && noAvailableAnimModes) return;
    if (animate) {
      setPopoverOpen(false);
    }
    EnableExport();
    ExportImg();
  };

  return (
    <>
      <RecordingStudioHud
        zh={zh}
        modeLabel={zh ? (activeModeMeta?.labelZh ?? "动画") : (activeModeMeta?.labelEn ?? "Video")}
        resolution={animResolution}
        fps={frameRate}
      />
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <PopoverTrigger asChild>
          <QuickTip message={t.exportImgTooltip}>
            <div>
              <Button
                variant="ghost"
                size="icon"
                className="cursor-pointer"
                onClick={() => EnableExport()}
              >
                <IoImage className="size-8" />
              </Button>
            </div>
          </QuickTip>
        </PopoverTrigger>
        <PopoverContent
          side="right"
          className="w-[276px] max-h-[90vh] p-0 flex flex-col overflow-hidden select-none"
        >
          <div className="flex-1 overflow-y-auto [&::-webkit-scrollbar]:hidden p-4 flex flex-col gap-3">
            <CollapsibleSection title={zh ? "出图外观" : "Style"} defaultOpen>
              <div className="flex items-center justify-between gap-2">
                <FieldLabel>{zh ? "背景" : "Backdrop"}</FieldLabel>
                <div className="flex items-center gap-0.5 rounded-lg bg-muted/65 p-0.5">
                  {(
                    [
                      ["paper", zh ? "浅白" : "Paper"],
                      ["dark", zh ? "深空" : "Dark"],
                      ["transparent", zh ? "透明" : "Clear"],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setBackdrop(k)}
                      className={`h-6 px-2 rounded-md text-[11px] font-medium cursor-pointer transition-all ${
                        backdrop === k
                          ? "bg-background text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>

              <SwitchField
                id="use-custom-res"
                label={t.customRes}
                checked={useCustomRes}
                onChange={setUseCustomRes}
              />
              <Hider show={useCustomRes}>
                <Group>
                  <div className="grid grid-cols-2 gap-2">
                    <StackedInput
                      id="res-width"
                      label={t.width}
                      type="number"
                      value={customRes[0]}
                      onChange={(e) =>
                        setCustomRes([parseInt(e.target.value) || 1600, customRes[1]])
                      }
                    />
                    <StackedInput
                      id="res-height"
                      label={t.height}
                      type="number"
                      value={customRes[1]}
                      onChange={(e) =>
                        setCustomRes([customRes[0], parseInt(e.target.value) || 1000])
                      }
                    />
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disableRipple
                    onPointerEnter={() => setPreviewExtent(true)}
                    onPointerLeave={() => setPreviewExtent(false)}
                  >
                    {t.hoverPreviewExtent}
                  </Button>
                </Group>
              </Hider>
              <Hider show={!useCustomRes}>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel>{zh ? "清晰度" : "Scale"}</FieldLabel>
                  <div className="flex items-center gap-1">
                    {([1, 2, 3] as const).map((s) => (
                      <Button
                        key={s}
                        size="sm"
                        variant={exportScale === s ? "default" : "outline"}
                        className="h-6 px-2.5 text-[11px] cursor-pointer tabular-nums"
                        onClick={() => setExportScale(s)}
                      >
                        {s}×
                      </Button>
                    ))}
                  </div>
                </div>
              </Hider>
            </CollapsibleSection>

            <CollapsibleSection title={zh ? "地图与色标" : "Axes & Colorbar"} defaultOpen>
              {plotType === "flat" ? (
                <>
                  <SwitchField
                    id="include-axis"
                    label={zh ? "经纬刻度与边框" : "Ticks & frame"}
                    checked={includeAxis}
                    onChange={setIncludeAxis}
                  />
                  <SwitchField
                    id="include-graticule"
                    label={zh ? "精细经纬网格" : "Graticule lines"}
                    checked={includeGraticule}
                    onChange={setIncludeGraticule}
                  />
                </>
              ) : plotType !== "sphere" ? (
                <SwitchField
                  id="include-axis-3d"
                  label={zh ? "显示三维坐标轴" : "Show 3D axes"}
                  checked={includeAxis}
                  onChange={setIncludeAxis}
                />
              ) : null}
              <SwitchField
                id="include-cbar"
                label={t.colorbar}
                checked={includeColorbar}
                onChange={setIncludeColorbar}
              />
              <Hider show={includeColorbar}>
                <Group>
                  <Field label={t.location}>
                    <Select value={cbarLoc} onValueChange={setCbarLoc}>
                      <SelectTrigger className="h-7 w-full">
                        <SelectValue placeholder={locLabels[cbarLoc] ?? cbarLoc} />
                      </SelectTrigger>
                      <SelectContent>
                        {cbarLocList.map((val) => (
                          <SelectItem key={val} value={val}>
                            {locLabels[val] ?? capitalize(val)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label={t.ticks} htmlFor="cbar-num">
                    <Input
                      className="h-7"
                      id="cbar-num"
                      type="number"
                      min={2}
                      max={12}
                      step={1}
                      value={cbarNum}
                      onChange={(e) => setCbarNum(Math.max(2, Math.min(12, parseInt(e.target.value) || 6)))}
                    />
                  </Field>
                </Group>
              </Hider>
            </CollapsibleSection>

            <CollapsibleSection title={animate ? (zh ? "色标文字与水印" : "Labels & Watermark") : t.titles}>
              {!animate && (
                <>
                  <SwitchField
                    id="include-title"
                    label={zh ? "显示主标题" : "Show title"}
                    checked={includeTitle}
                    onChange={setIncludeTitle}
                  />
                  <Hider show={includeTitle}>
                    <StackedInput
                      id="main-title"
                      label={zh ? "主标题（留空自动）" : "Title (blank = auto)"}
                      placeholder={prettyVar || "Variable"}
                      value={mainTitle ?? ""}
                      onChange={(e) => setMainTitle(e.target.value || undefined)}
                    />
                  </Hider>
                  <SwitchField
                    id="include-subtitle"
                    label={zh ? "显示副标题" : "Show subtitle"}
                    checked={includeSubtitle}
                    onChange={setIncludeSubtitle}
                  />
                  <Hider show={includeSubtitle}>
                    <StackedInput
                      id="export-subtitle"
                      label={zh ? "副标题（留空自动）" : "Subtitle (blank = auto)"}
                      placeholder={zh ? "自动识别日期 / 深度 / 区域" : "Auto date / depth / region"}
                      value={subtitle ?? ""}
                      onChange={(e) => setSubtitle(e.target.value || undefined)}
                    />
                  </Hider>
                </>
              )}
              <Hider show={includeColorbar}>
                <Group>
                  <div className="flex flex-col gap-1">
                    <FieldLabel htmlFor="cbar-title">
                      {bivariate ? t.colorbarLabels : t.colorbarLabel}
                    </FieldLabel>
                    <Input
                      id="cbar-title"
                      className="h-8"
                      placeholder={prettyVar || variable}
                      value={cbarLabels[0] ?? ""}
                      onChange={updateCbarLabels(0)}
                    />
                    {bivariate && (
                      <Input
                        id="cbar-title2"
                        className="h-8"
                        placeholder={variable2}
                        value={cbarLabels[1] ?? ""}
                        onChange={updateCbarLabels(1)}
                      />
                    )}
                  </div>
                  <div className="flex flex-col gap-1">
                    <FieldLabel htmlFor="cbar-units">{t.colorbarUnits}</FieldLabel>
                    <Input
                      id="cbar-units"
                      className="h-8"
                      placeholder={prettyUnit || units[0] || "—"}
                      value={cbarUnits[0] ?? ""}
                      onChange={updateCbarUnits(0)}
                    />
                    {bivariate && (
                      <Input
                        id="cbar-units2"
                        className="h-8"
                        placeholder={units[1] ?? "—"}
                        value={cbarUnits[1] ?? ""}
                        onChange={updateCbarUnits(1)}
                      />
                    )}
                  </div>
                </Group>
              </Hider>
              <SwitchField
                id="include-watermark"
                label={zh ? "角标水印" : "Watermark"}
                checked={includeWatermark}
                onChange={setIncludeWatermark}
              />
            </CollapsibleSection>

            {animate && (
              <Section title={zh ? "MP4 动画配置" : "MP4 Animation"}>
                {noAvailableAnimModes ? (
                  <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200">
                    {zh
                      ? "当前平面图仅含单层单时次，无时间/深度维可演化；请切换图片模式导出或打开多时次/多深度数据。"
                      : "Static 2D map has no time or depth axis to animate; switch to Image export or load multi-step data."}
                  </div>
                ) : (
                <div className="space-y-2.5 text-[11px]">
                  {/* View-adaptive camera & animation mode selector */}
                  <div className="grid grid-cols-2 gap-1">
                    {availableModes.map((m) => {
                      const active = effectiveAnimMode === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          title={zh ? m.descZh : m.descEn}
                          onClick={() => setAnimMode(m.id)}
                          className={`h-7 px-2 rounded-md border text-[11px] font-medium cursor-pointer transition-all inline-flex items-center justify-center gap-1 min-w-0 ${
                            active
                              ? "border-primary bg-primary text-primary-foreground shadow-sm"
                              : "border-border/70 bg-background/60 hover:bg-muted text-foreground"
                          }`}
                        >
                          {renderModeIcon(m.id)}
                          <span className="truncate">{zh ? m.labelZh : m.labelEn}</span>
                        </button>
                      );
                    })}
                  </div>

                  {activeModeMeta && (
                    <p className="text-[10px] leading-snug text-muted-foreground px-0.5">
                      {zh ? activeModeMeta.descZh : activeModeMeta.descEn}
                    </p>
                  )}

                  {/* Always-visible 3D stage layout switcher (Plan B Compact default / Plan A Side / Plan C Cinema) */}
                  {viewKind !== "flat" && (
                    <div className="space-y-1">
                      <FieldLabel>{zh ? "画面布局" : "Layout"}</FieldLabel>
                      <div className="grid grid-cols-3 gap-0.5 rounded-lg bg-muted/65 p-0.5">
                        {(
                          [
                            [
                              "compact",
                              zh ? "紧凑居中" : "Compact",
                              zh ? "居中三维主体 + 紧凑比例色标，均衡耐看" : "Centered 3D subject with compact bottom colorbar",
                            ],
                            [
                              "side",
                              zh ? "宽屏侧置" : "Side Stage",
                              zh ? "宽幅三维舞台 + 右侧独立竖置色标" : "Wide 3D stage with dedicated right-hand colorbar",
                            ],
                            [
                              "cinema",
                              zh ? "沉浸宽幅" : "Cinema",
                              zh ? "极窄边距最大化主体占比，适合汇报演示" : "Minimal margins maximizing 3D subject fill",
                            ],
                          ] as [AnimLayoutMode, string, string][]
                        ).map(([k, lbl, tip]) => (
                          <button
                            key={k}
                            type="button"
                            title={tip}
                            onClick={() => setAnimLayout(k)}
                            className={`h-6 px-1 rounded-md text-[10.5px] font-medium cursor-pointer transition-all truncate ${
                              (animLayout ?? "compact") === k
                                ? "bg-background text-foreground shadow-sm"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Promoted always-visible Title & Dynamic Subtitle controls (synced 1:1 with ImageExportStore) */}
                  <div className="rounded-lg border border-border/65 bg-muted/25 p-2 space-y-1.5">
                    <div className="text-[10.5px] font-medium text-foreground/90">
                      {zh ? "标题与动态标签" : "Title & Dynamic Label"}
                    </div>
                    <SwitchField
                      id="anim-include-title"
                      label={zh ? "显示主标题" : "Show title"}
                      checked={includeTitle}
                      onChange={setIncludeTitle}
                    />
                    <Hider show={includeTitle}>
                      <Input
                        id="anim-main-title"
                        aria-label={zh ? "主标题" : "Main title"}
                        className="h-7 text-[11px] bg-background"
                        placeholder={prettyVar || "OXY"}
                        value={mainTitle ?? ""}
                        onChange={(e) => setMainTitle(e.target.value || undefined)}
                      />
                    </Hider>
                    <SwitchField
                      id="anim-include-subtitle"
                      label={zh ? "显示时间/深度标签" : "Show time/depth label"}
                      checked={includeSubtitle}
                      onChange={setIncludeSubtitle}
                    />
                    <Hider show={includeSubtitle}>
                      <Input
                        id="anim-subtitle"
                        aria-label={zh ? "自定义副标题或前缀" : "Custom subtitle or prefix"}
                        className="h-7 text-[11px] bg-background"
                        placeholder={zh ? "留空自动（填前缀可拼接）" : "Auto (or prefix)"}
                        value={subtitle ?? ""}
                        onChange={(e) => setSubtitle(e.target.value || undefined)}
                      />
                    </Hider>
                  </div>

                  {/* Custom Time Range Picker (Item #16) */}
                  {showTimeRange && timeOptions.length >= 2 && (
                    <div className="rounded-lg border border-border/65 bg-muted/25 p-2 space-y-1.5">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[10.5px] font-medium text-foreground/90">
                          {zh ? "时间范围" : "Time Range"}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <span className="text-[10px] font-mono tabular-nums text-muted-foreground">
                            {clampedTimeEnd - clampedTimeStart + 1}/{seriesCap.timeLen}
                          </span>
                          {animTimeRange && (
                            <button
                              type="button"
                              onClick={() => setAnimTimeRange(null)}
                              className="text-[10px] text-sky-600 dark:text-sky-400 hover:underline cursor-pointer"
                            >
                              {zh ? "全部" : "All"}
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[9.5px] text-muted-foreground">
                            {zh ? "起始时间" : "Start"}
                          </span>
                          <select
                            aria-label={zh ? "起始时间" : "Start time"}
                            value={clampedTimeStart}
                            onChange={(e) => {
                              const nextStart = Math.max(0, Math.min(seriesCap.timeLen - 1, Number(e.target.value)));
                              const nextEnd = Math.max(nextStart, clampedTimeEnd);
                              setAnimTimeRange(
                                nextStart === 0 && nextEnd === seriesCap.timeLen - 1 ? null : [nextStart, nextEnd]
                              );
                            }}
                            className="h-6 w-full rounded border border-input bg-background px-1 font-mono text-[10px]"
                          >
                            {timeOptions.map((o) => (
                              <option key={o.idx} value={o.idx}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[9.5px] text-muted-foreground">
                            {zh ? "结束时间" : "End"}
                          </span>
                          <select
                            aria-label={zh ? "结束时间" : "End time"}
                            value={clampedTimeEnd}
                            onChange={(e) => {
                              const nextEnd = Math.max(0, Math.min(seriesCap.timeLen - 1, Number(e.target.value)));
                              const nextStart = Math.min(clampedTimeStart, nextEnd);
                              setAnimTimeRange(
                                nextStart === 0 && nextEnd === seriesCap.timeLen - 1 ? null : [nextStart, nextEnd]
                              );
                            }}
                            className="h-6 w-full rounded border border-input bg-background px-1 font-mono text-[10px]"
                          >
                            {timeOptions.map((o) => (
                              <option key={o.idx} value={o.idx}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    </div>
                  )}

                  {/* Custom Depth Range Picker (Item #16) */}
                  {showDepthRange && depthOptions.length >= 2 && (
                    <div className="rounded-lg border border-border/65 bg-muted/25 p-2 space-y-1.5">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[10.5px] font-medium text-foreground/90">
                          {zh ? "深度范围" : "Depth Range"}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <span className="text-[10px] font-mono tabular-nums text-muted-foreground">
                            {clampedDepthEnd - clampedDepthStart + 1}/{seriesCap.depthLen}
                          </span>
                          {animDepthRange && (
                            <button
                              type="button"
                              onClick={() => setAnimDepthRange(null)}
                              className="text-[10px] text-sky-600 dark:text-sky-400 hover:underline cursor-pointer"
                            >
                              {zh ? "全部" : "All"}
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[9.5px] text-muted-foreground">
                            {zh ? "起始深度" : "Start"}
                          </span>
                          <select
                            aria-label={zh ? "起始深度" : "Start depth"}
                            value={clampedDepthStart}
                            onChange={(e) => {
                              const nextStart = Math.max(0, Math.min(seriesCap.depthLen - 1, Number(e.target.value)));
                              const nextEnd = Math.max(nextStart, clampedDepthEnd);
                              setAnimDepthRange(
                                nextStart === 0 && nextEnd === seriesCap.depthLen - 1 ? null : [nextStart, nextEnd]
                              );
                            }}
                            className="h-6 w-full rounded border border-input bg-background px-1 font-mono text-[10px]"
                          >
                            {depthOptions.map((o) => (
                              <option key={o.idx} value={o.idx}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="flex flex-col gap-0.5">
                          <span className="text-[9.5px] text-muted-foreground">
                            {zh ? "结束深度" : "End"}
                          </span>
                          <select
                            aria-label={zh ? "结束深度" : "End depth"}
                            value={clampedDepthEnd}
                            onChange={(e) => {
                              const nextEnd = Math.max(0, Math.min(seriesCap.depthLen - 1, Number(e.target.value)));
                              const nextStart = Math.min(clampedDepthStart, nextEnd);
                              setAnimDepthRange(
                                nextStart === 0 && nextEnd === seriesCap.depthLen - 1 ? null : [nextStart, nextEnd]
                              );
                            }}
                            className="h-6 w-full rounded border border-input bg-background px-1 font-mono text-[10px]"
                          >
                            {depthOptions.map((o) => (
                              <option key={o.idx} value={o.idx}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2">
                    <FieldLabel>{zh ? "帧率" : "FPS"}</FieldLabel>
                    <div className="flex items-center gap-1">
                      {[4, 8, 12, 24].map((fpsVal) => (
                        <button
                          key={fpsVal}
                          type="button"
                          onClick={() => setFrameRate(fpsVal)}
                          className={`h-6 px-2 rounded-md border text-[10.5px] font-mono tabular-nums cursor-pointer transition-colors ${
                            frameRate === fpsVal
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-border/70 bg-background/60 hover:bg-muted text-foreground"
                          }`}
                        >
                          {fpsVal}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <FieldLabel>{zh ? "分辨率" : "Size"}</FieldLabel>
                    <div className="flex items-center gap-1 rounded-lg bg-muted/65 p-0.5">
                      {(
                        [
                          ["720p", "720p"],
                          ["1080p", "1080p"],
                        ] as [AnimResolution, string][]
                      ).map(([k, lbl]) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => setAnimResolution(k)}
                          className={`h-6 px-2.5 rounded-md text-[10.5px] font-mono cursor-pointer transition-all ${
                            animResolution === k
                              ? "bg-background text-foreground shadow-sm font-medium"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>

                  {allowPingpong && (
                    <SwitchField
                      id="anim-pingpong"
                      label={zh ? "往返循环播放" : "Ping-pong loop"}
                      checked={pingpong}
                      onChange={setPingpong}
                    />
                  )}

                  <div className="rounded-lg bg-sky-500/10 border border-sky-500/25 px-2.5 py-1.5 text-[10px] font-mono tabular-nums text-sky-700 dark:text-sky-300">
                    {zh
                      ? `共 ${totalAnimFrames} 帧 · ${estDurationSec}s · ${animResolution === "1080p" ? "1920×1080" : "1280×720"} H.264 MP4`
                      : `${totalAnimFrames} frames · ${estDurationSec}s · ${animResolution === "1080p" ? "1920×1080" : "1280×720"} H.264 MP4`}
                  </div>

                  <button
                    type="button"
                    onClick={() => setShowAdvancedAnim((v) => !v)}
                    className="w-full flex items-center justify-between text-[10.5px] text-muted-foreground hover:text-foreground cursor-pointer pt-0.5"
                  >
                    <span>{zh ? "高级选项（旋转角 / 帧数 / 关键帧）" : "Advanced (orbit angle / frames / keyframes)"}</span>
                    <ChevronRight className={`size-3.5 transition-transform ${showAdvancedAnim ? "rotate-90" : ""}`} />
                  </button>
                  {showAdvancedAnim && (
                    <div className="space-y-2 pt-1 border-t border-border/50">
                      {canOrbit && (
                        <div className="grid grid-cols-2 gap-1.5">
                          <Field label={t.degrees} htmlFor="orbit-deg">
                            <Input
                              className="h-7"
                              id="orbit-deg"
                              type="number"
                              step={15}
                              value={orbitDeg}
                              onChange={(e) => setOrbitDeg(parseInt(e.target.value) || 360)}
                            />
                          </Field>
                          <Field label={t.direction} htmlFor="orbit-dir">
                            <Button
                              id="orbit-dir"
                              variant="outline"
                              size="sm"
                              className="h-7 w-full cursor-pointer"
                              onClick={() => useImageExportStore.getState().flipOrbitDir()}
                            >
                              <FaLongArrowAltRight
                                style={{ transform: orbitDir ? "rotate(180deg)" : "", transition: ".25s" }}
                              />
                            </Button>
                          </Field>
                        </div>
                      )}
                      <Field label={t.frames} htmlFor="frames-adv">
                        <Input
                          className="h-7"
                          id="frames-adv"
                          type="number"
                          min={2}
                          max={240}
                          step={1}
                          value={frames}
                          onChange={(e) => {
                            userEditedFramesRef.current = true;
                            setFrames(Math.max(2, Math.min(240, parseInt(e.target.value) || 24)));
                          }}
                        />
                      </Field>
                      <SwitchField
                        id="anim-fast-preview"
                        label={zh ? "快速压缩（文件更小）" : "Fast encode (smaller file)"}
                        checked={preview}
                        onChange={setPreview}
                      />
                      <Button variant="outline" size="sm" className="w-full h-7 text-[11px] cursor-pointer" onClick={() => setKeyFrameEditor(true)}>
                        {t.keyframeEditor} <BsBoxArrowRight />
                      </Button>
                    </div>
                  )}
                </div>
                )}
              </Section>
            )}
          </div>

          <div className="shrink-0 px-4 py-3 bg-popover border-t border-border/70 flex flex-col gap-2">
            {/* Python / Cartopy Script Region BBox & Gridline Step (applied to .py script export) */}
            <div className="rounded-lg border border-border/60 bg-muted/25 p-2 space-y-1.5 text-[10.5px]">
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1 min-w-0">
                  <span className="px-1 py-0 rounded bg-sky-500/15 text-sky-700 dark:text-sky-400 font-mono text-[9px] shrink-0">
                    .py
                  </span>
                  <span className="font-medium text-muted-foreground truncate" title={zh ? "仅用于导出 Python / Cartopy 脚本的区域范围与经纬网格间距" : "Applies to exported Python / Cartopy script extent & gridlines"}>
                    {zh ? "Python / Cartopy 裁剪与网格" : "Python / Cartopy Crop & Grid"}
                  </span>
                </div>
                <select
                  value={exportGridStep}
                  onChange={(e) => setExportGridStep(Number(e.target.value) || 30)}
                  className="h-6 rounded border border-input bg-background px-1 font-mono text-[10.5px] shrink-0"
                  title={zh ? "Python / Cartopy 经纬网格间隔（°）" : "Python / Cartopy graticule spacing (°)"}
                >
                  {[5, 10, 15, 20, 30, 45, 60].map((d) => <option key={d} value={d}>{d}°</option>)}
                </select>
              </div>
              <div className="grid grid-cols-4 gap-1 font-mono">
                {([0, 1, 2, 3] as const).map((idx) => {
                  const ph = (zh ? ["西经 W", "东经 E", "南纬 S", "北纬 N"] : ["W lon", "E lon", "S lat", "N lat"])[idx];
                  const val = bboxDraft[idx];
                  return (
                    <input
                      key={idx}
                      type="number"
                      placeholder={ph}
                      value={val}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const nextDraft: [string, string, string, string] = [...bboxDraft] as [string, string, string, string];
                        nextDraft[idx] = raw;
                        setBboxDraft(nextDraft);
                        if (nextDraft.every((s) => s.trim() === "")) {
                          lastCommittedBboxRef.current = null;
                          setExportBbox(null);
                          return;
                        }
                        const nextBbox: [number, number, number, number] = [0, 1, 2, 3].map((k) => {
                          const s = nextDraft[k].trim();
                          if (s === "") return BBOX_DEFAULTS[k];
                          const parsed = Number(s);
                          return Number.isFinite(parsed) ? parsed : BBOX_DEFAULTS[k];
                        }) as [number, number, number, number];
                        lastCommittedBboxRef.current = nextBbox;
                        setExportBbox(nextBbox);
                      }}
                      className="h-6 rounded border border-input bg-background px-1 text-[10px]"
                    />
                  );
                })}
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <FieldLabel help={t.exportAsHelp}>{t.exportAs}</FieldLabel>
              <Switcher
                className="!mb-0"
                leftText={t.image}
                rightText={t.animation}
                state={!animate}
                onClick={() => setAnimate(!animate)}
              />
            </div>
            <div className="flex gap-1.5">
              <Button
                variant="default"
                disabled={isAnyExporting || (animate && noAvailableAnimModes)}
                className="cursor-pointer flex-1 h-8 text-xs font-semibold"
                onClick={handlePrimaryExport}
              >
                {isAnyExporting ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin mr-1.5" />
                    {zh ? "正在导出…" : "Exporting…"}
                  </>
                ) : animate ? (
                  zh ? "导出 MP4" : "Export MP4"
                ) : zh ? (
                  "导出 PNG"
                ) : (
                  "Export PNG"
                )}
              </Button>
              {!animate && (
                <>
                  <Button
                    variant="outline"
                    disabled={isAnyExporting}
                    className="cursor-pointer h-8 px-2.5 text-xs font-mono font-semibold"
                    title={zh ? "导出矢量 SVG（文字、网格与色标无损可编辑）" : "Export vector SVG (editable text, graticule & colorbar)"}
                    onClick={() => {
                      const st = useImageExportStore.getState() as ReturnType<typeof useImageExportStore.getState> & {
                        isExportingStatic?: boolean;
                      };
                      if (st.isExportingVideo || st.isExportingStatic) return;
                      EnableExport();
                      triggerExportSvg();
                    }}
                  >
                    SVG
                  </Button>
                  <Button
                    variant="outline"
                    disabled={isAnyExporting}
                    className="cursor-pointer h-8 px-2.5 text-xs font-mono font-semibold"
                    title={zh ? "导出高清出版级 PDF（支持浅白/深空背景）" : "Export publication-grade PDF (Paper & Dark backdrop)"}
                    onClick={() => {
                      const st = useImageExportStore.getState() as ReturnType<typeof useImageExportStore.getState> & {
                        isExportingStatic?: boolean;
                      };
                      if (st.isExportingVideo || st.isExportingStatic) return;
                      EnableExport();
                      triggerExportPdf();
                    }}
                  >
                    PDF
                  </Button>
                </>
              )}
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
};

export default ExportImageSettings;
