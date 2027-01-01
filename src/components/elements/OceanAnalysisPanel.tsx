"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { RiCloseLargeLine } from "react-icons/ri";
import {
  AlertTriangle,
  Crosshair,
  Download,
  Files,
  GripHorizontal,
  Loader2,
  MapPin,
  RotateCcw,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import { DepthProfileIcon } from "@/components/widgets/Icons";
import { Button } from "@/components/ui/button-enhanced";
import { InfoTip } from "./InfoTip";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore, type OceanPanelTab } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices, useGeoDimAxis, useValueScales } from "@/hooks";
import { invalidate } from "@react-three/fiber";
import { GetCurrentArray, coarsenFlatArray } from "@/lib/helpers";
import { ArrayToTexture } from "@/gpu/textures";
import { exitAnalysisMode } from "@/lib/exitAnalysisMode";
import { useLanguageStore } from "@/lib/i18n";
import { notifyStarPromptMilestone } from "@/lib/starPrompt";
import {
  OCEAN_BASINS,
  BASIN_BY_ID,
  buildGridBasinMask,
} from "@/lib/oceanBasins";
import {
  computeQCStatsScoped,
  computeTemporalField,
  decodeCFTime,
  getTimeCalendarFromMeta,
  type TemporalMode,
  type TrendMethod,
} from "@/lib/oceanAnalytics";
import {
  detectVolumeAxisLayout,
  getSeriesAxisCapability,
  getToolSeriesCapabilities,
} from "@/lib/axisOrientation";
import { lonToSphereDir } from "@/data/geo/projectionPresets";
import { applyDisplayUnitConversion } from "@/lib/unitConversion";
import { exitSparseCompositeIfActive } from "@/lib/sparseComposite";
import { withSuppressedPrefsSave } from "@/lib/persistPrefs";
import { showToast } from "@/lib/toast";
import { getDisplayUnitOpts, normalizeDiffOpKey } from "./colorbarUtils";
import { RegionBoxTab } from "./RegionBoxTab";
import { VerticalDiagTab, type VerticalDerivedPayload } from "./VerticalDiagTab";
import { HovmollerPanel } from "./HovmollerPanel";
import type { NativeNetCDFClient } from "@/data/loaders/loadNativeNetCDF";
import {
  workspaceSnapshotRegistry,
  type WorkspaceOceanPanelSnapshot,
} from "@/lib/workspaceSnapshotRegistry";

const fmtNum = (v: number | null | undefined, digits = 2): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  if (abs > 0 && (abs < 1e-3 || abs >= 1e6)) return v.toExponential(2);
  if (abs >= 1000) return v.toFixed(0);
  if (abs >= 10) return v.toFixed(digits);
  return v.toFixed(Math.max(digits, 3));
};

const fmtCoord = (v: number, pos: string, neg: string) => {
  if (!Number.isFinite(v)) return "—";
  if (Math.abs(v) < 0.05) return "0°";
  return `${Math.abs(v).toFixed(1)}°${v >= 0 ? pos : neg}`;
};

const SEASONAL_FULL_CADENCE_MODES = new Set<TemporalMode>([
  "djf",
  "mam",
  "jja",
  "son",
  "climatology",
  "anomaly",
]);

function alignCoordAxis(
  arr: ArrayLike<number> | undefined,
  targetLen: number,
  coarsenFactor?: number
): number[] {
  if (!arr || arr.length === 0 || targetLen <= 0) return [];
  if (arr.length === targetLen) return Array.from(arr, Number);
  if (coarsenFactor && coarsenFactor > 1) {
    const c = coarsenFlatArray(Array.from(arr, Number), coarsenFactor);
    if (c.length === targetLen) return c;
  }
  if (targetLen === 1) return [Number(arr[0])];
  const out = new Array<number>(targetLen);
  const maxSrc = arr.length - 1;
  for (let i = 0; i < targetLen; i++) {
    out[i] = Number(arr[Math.round((i / (targetLen - 1)) * maxSrc)]);
  }
  return out;
}

type ResizeDir = "e" | "s" | "se";

export const OceanAnalysisPanel = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const {
    showOceanPanel,
    oceanPanelTab,
    selectedBasinId,
    temporalMode,
    temporalSigMask,
    showSignificanceStippling,
    diffMeta,
    unitConversion,
    abortTemporalNonce,
    cScale,
    cOffset,
    plotType,
    animProg,
    zSlice,
    ySlice,
    xSlice,
    coarsen,
    kernel,
    multiFileInfo,
    restoredWorkspaceUI,
    setShowOceanPanel,
    setOceanPanelTab,
    setSelectedBasinId,
    setTemporalMode,
    setTemporalSigMask,
    setShowSignificanceStippling,
    setQcOutlierMarkers,
    setCScale,
    setCOffset,
    setCameraPreset,
    setPlotType,
    setUseOrtho,
    setAnimProg,
  } = usePlotStore(
    useShallow((s) => ({
      showOceanPanel: s.showOceanPanel,
      oceanPanelTab: s.oceanPanelTab,
      selectedBasinId: s.selectedBasinId,
      temporalMode: s.temporalMode,
      temporalSigMask: s.temporalSigMask,
      showSignificanceStippling: s.showSignificanceStippling,
      diffMeta: s.diffMeta,
      unitConversion: s.unitConversion,
      abortTemporalNonce: s.abortTemporalNonce,
      cScale: s.cScale,
      cOffset: s.cOffset,
      plotType: s.plotType,
      animProg: s.animProg,
      zSlice: s.zSlice,
      ySlice: s.ySlice,
      xSlice: s.xSlice,
      coarsen: s.coarsen,
      kernel: s.kernel,
      multiFileInfo: s.multiFileInfo,
      restoredWorkspaceUI: s.restoredWorkspaceUI,
      setShowOceanPanel: s.setShowOceanPanel,
      setOceanPanelTab: s.setOceanPanelTab,
      setSelectedBasinId: s.setSelectedBasinId,
      setTemporalMode: s.setTemporalMode,
      setTemporalSigMask: s.setTemporalSigMask,
      setShowSignificanceStippling: s.setShowSignificanceStippling,
      setQcOutlierMarkers: s.setQcOutlierMarkers,
      setCScale: s.setCScale,
      setCOffset: s.setCOffset,
      setCameraPreset: s.setCameraPreset,
      setPlotType: s.setPlotType,
      setUseOrtho: s.setUseOrtho,
      setAnimProg: s.setAnimProg,
    }))
  );

  const {
    dataShape,
    dimNames,
    dimUnits,
    variable,
    units,
    scalingFactors,
    isFlat,
    zMeta,
    initStore,
    useF16Textures,
    setMainTextures,
    mainTextures,
    dataVersion,
    dimArrays,
  } = useGlobalStore(
    useShallow((s) => ({
      dataShape: s.dataShape,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      variable: s.variable,
      units: s.units,
      scalingFactors: s.scalingFactors,
      isFlat: s.isFlat,
      zMeta: s.zMeta,
      initStore: s.initStore,
      useF16Textures: s.useF16Textures,
      setMainTextures: s.setMainTextures,
      mainTextures: s.mainTextures,
      dataVersion: s.dataVersion,
      dimArrays: s.dimArrays,
    }))
  );

  const {
    analysisMode,
    analysisArray,
    analysisShape,
    analysisDim,
    analysisDepthRange,
    analysisInfo,
  } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      analysisArray: s.analysisArray,
      analysisShape: s.analysisShape,
      analysisDim: s.analysisDim,
      analysisDepthRange: s.analysisDepthRange,
      analysisInfo: s.analysisInfo,
    }))
  );

  const ncModule = useZarrStore((s) => s.ncModule) as NativeNetCDFClient | null;
  const ndSlices = useZarrStore((s) => s.ndSlices);
  const valueScales = useValueScales();
  const { zIdx, yIdx, xIdx } = useAxisIndices();
  const { xArray, rawYArray, zArray } = useGeoDimAxis();

  // Backward-compatible tab normalization ('box' -> 'basins')
  const activeTab: Exclude<OceanPanelTab, "box"> =
    oceanPanelTab === "box" ? "basins" : oceanPanelTab;

  // Draggable + Resizable geometry state
  const [panelPos, setPanelPos] = useState<{ x: number; y: number } | null>(null);
  const [panelSize, setPanelSize] = useState<{ w: number; h: number | null }>({
    w: 404,
    h: null,
  });
  const userResizedRef = useRef(false);
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const resizeRef = useRef<{
    dir: ResizeDir;
    sx: number;
    sy: number;
    ow: number;
    oh: number;
  } | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const histDragRef = useRef<"min" | "max" | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  // Track whether a 2D Section or Hovmöller chart is visible for gentle auto-widening
  const [hasVertical2DChart, setHasVertical2DChart] = useState(false);
  const [hasHovmollerChart, setHasHovmollerChart] = useState(false);

  // Temporal computation state
  const [busyTemporal, setBusyTemporal] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [temporalProgress, setTemporalProgress] = useState<{
    done: number;
    total: number;
    pct: number;
    currentLabel: string;
    elapsedMs: number;
    etaMs: number | null;
    cached: boolean;
  } | null>(null);
  const temporalAbortRef = useRef<AbortController | null>(null);
  const applySeqRef = useRef(0);
  const applyRafRef = useRef<number | null>(null);
  const [sigPct, setSigPct] = useState<number | null>(null);
  const [temporalMsg, setTemporalMsg] = useState<string | null>(null);
  const [temporalErr, setTemporalErr] = useState<string | null>(null);
  const [backendOverlapWarn, setBackendOverlapWarn] = useState<string | null>(null);
  const [mkVarianceNote, setMkVarianceNote] = useState<string | null>(null);

  // Multi-file streaming controls
  const [mfYearStart, setMfYearStart] = useState<number>(2015);
  const [mfYearEnd, setMfYearEnd] = useState<number>(2024);
  const [mfStride, setMfStride] = useState<number>(1);
  const [mfMonth, setMfMonth] = useState<number>(1);
  const [mfDepthIdx, setMfDepthIdx] = useState<number>(0);
  const [mfDepthScope, setMfDepthScope] = useState<"single" | "range">("single");
  const [mfDepthStart, setMfDepthStart] = useState<number>(0);
  const [mfDepthEnd, setMfDepthEnd] = useState<number>(0);
  const [anomalyTargetMode, setAnomalyTargetMode] = useState<"period" | "step">("step");

  // Enhanced Temporal options: Custom Baseline, Two-Epoch Diff, Robust Trend
  const [useCustomBaseline, setUseCustomBaseline] = useState(false);
  const [baselineStart, setBaselineStart] = useState<number>(1981);
  const [baselineEnd, setBaselineEnd] = useState<number>(2010);
  const [showEpochPanel, setShowEpochPanel] = useState(false);
  const [epochAStart, setEpochAStart] = useState<number>(1981);
  const [epochAEnd, setEpochAEnd] = useState<number>(2000);
  const [epochBStart, setEpochBStart] = useState<number>(2001);
  const [epochBEnd, setEpochBEnd] = useState<number>(2020);
  const [deseasonalizeTrend, setDeseasonalizeTrend] = useState<boolean>(false);
  const [trendMethod, setTrendMethod] = useState<TrendMethod>("ols");

  // QC Tab: Scope + Outlier highlighting toggle
  const [qcScope, setQcScope] = useState<"current_layer" | "full_3d">("current_layer");
  const [highlightOutliers, setHighlightOutliers] = useState<boolean>(false);

  // Expose live OceanAnalysisPanel state for `.bzproj` save & hydrate cleanly on restore
  const opSnapRef = useRef<() => WorkspaceOceanPanelSnapshot>(() => ({}));
  opSnapRef.current = () => ({
    panelPos,
    panelSize,
    userResized: userResizedRef.current,
    qcScope,
    highlightOutliers,
    mfYearStart,
    mfYearEnd,
    mfStride,
    mfMonth,
    mfDepthIdx,
    mfDepthScope,
    mfDepthStart,
    mfDepthEnd,
    anomalyTargetMode,
    useCustomBaseline,
    baselineStart,
    baselineEnd,
    showEpochPanel,
    epochAStart,
    epochAEnd,
    epochBStart,
    epochBEnd,
    deseasonalizeTrend,
    trendMethod,
    sigPct,
    temporalMsg,
  });
  useEffect(() => {
    workspaceSnapshotRegistry.captureOceanPanel = () => opSnapRef.current();
    return () => {
      workspaceSnapshotRegistry.captureOceanPanel = null;
    };
  }, []);

  const activeAnalysisOp = analysisMode
    ? analysisInfo?.operation === "Convolution"
      ? analysisInfo?.kernelOp
      : analysisInfo?.operation
    : undefined;
  const unitOpts = useMemo(
    () => getDisplayUnitOpts(temporalMode, diffMeta?.op, activeAnalysisOp),
    [temporalMode, diffMeta?.op, activeAnalysisOp]
  );
  const convActive = (v: number) =>
    applyDisplayUnitConversion(v, unitConversion, unitOpts);
  const convActiveDelta = (v: number) => {
    const out = applyDisplayUnitConversion(v, unitConversion, {
      ...unitOpts,
      isDelta: true,
      isPercent: unitOpts.isPercent,
      bypassConversion: unitOpts.bypassConversion,
      disableOffset: unitOpts.disableOffset,
    });
    return v >= 0 ? Math.abs(out) : out;
  };

  // Gentle auto-widen when 2D charts are displayed unless user manually resized
  const has2DChart =
    (activeTab === "vertical" && hasVertical2DChart) ||
    (activeTab === "temporal" && hasHovmollerChart);

  useEffect(() => {
    if (userResizedRef.current) return;
    setPanelSize((prev) => ({
      ...prev,
      w: has2DChart ? 540 : 404,
    }));
  }, [has2DChart]);

  // Abort in-flight temporal jobs & clear transient state on dataset/variable switch or reset
  useEffect(() => {
    applySeqRef.current++;
    if (applyRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(applyRafRef.current);
      applyRafRef.current = null;
    }
    temporalAbortRef.current?.abort();
    temporalAbortRef.current = null;
    setBusyTemporal(false);
    setTemporalProgress(null);
    setSigPct(null);
    setTemporalMsg(null);
    setTemporalErr(null);
    setBackendOverlapWarn(null);
    setMkVarianceNote(null);
    setHighlightOutliers(false);
    setShowEpochPanel(false);
  }, [initStore, variable, abortTemporalNonce]);

  useEffect(() => {
    return () => {
      applySeqRef.current++;
      if (applyRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(applyRafRef.current);
        applyRafRef.current = null;
      }
      temporalAbortRef.current?.abort();
    };
  }, []);

  const isDepth = useMemo(
    () => detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === "depth",
    [dimNames, dimUnits, zIdx]
  );
  const timeCalendar = useMemo(
    () => getTimeCalendarFromMeta(zMeta as Record<string, any> | undefined, dimNames[zIdx]),
    [zMeta, dimNames, zIdx]
  );
  const seriesCap = useMemo(
    () =>
      getSeriesAxisCapability({
        dataShape,
        isFlat,
        zDimName: dimNames[zIdx],
        zDimUnit: dimUnits[zIdx],
        zAxisIdx: zIdx,
        zMeta,
        variable,
      }),
    [dataShape, isFlat, dimNames, dimUnits, zIdx, zMeta, variable]
  );
  const toolCap = useMemo(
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

  const fullZArray = useMemo(
    () => dimArrays[zIdx]?.slice(zSlice[0], zSlice[1] ?? undefined),
    [dimArrays, zIdx, zSlice]
  );
  const isMultiTimeMerged = Boolean(
    ncModule?.isNative &&
      multiFileInfo &&
      multiFileInfo.fileCount > 1 &&
      multiFileInfo.timeDim
  );
  const isAnnualCadence = multiFileInfo?.cadence === "annual";
  const isNonSpatialAnalysis = Boolean(analysisMode && (analysisDim === 1 || analysisDim === 2));

  const decodedTimeZ = useMemo(() => {
    if (isDepth || !zArray?.length) return null;
    return decodeCFTime(zArray, dimUnits[zIdx], timeCalendar);
  }, [isDepth, zArray, dimUnits, zIdx, timeCalendar]);

  const dataYearBounds = useMemo<{ min: number; max: number } | null>(() => {
    if (multiFileInfo?.yearMin != null && multiFileInfo?.yearMax != null) {
      return { min: multiFileInfo.yearMin, max: multiFileInfo.yearMax };
    }
    if (decodedTimeZ && decodedTimeZ.length > 0) {
      const yrs = decodedTimeZ.map((d) => d.year).filter(Number.isFinite);
      if (yrs.length > 0) {
        return { min: Math.min(...yrs), max: Math.max(...yrs) };
      }
    }
    return null;
  }, [multiFileInfo?.yearMin, multiFileInfo?.yearMax, decodedTimeZ]);

  const epochValidation = useMemo(() => {
    const nums = [epochAStart, epochAEnd, epochBStart, epochBEnd];
    if (!nums.every(Number.isFinite)) {
      return {
        valid: false,
        overlaps: false,
        error: zh ? "请输入有效的时期 A / B 年份范围" : "Enter valid numeric start/end years for Epoch A and B.",
      };
    }
    if (epochAStart > epochAEnd) {
      return {
        valid: false,
        overlaps: false,
        error: zh ? "时期 A 起始年不能大于结束年" : "Epoch A start year cannot exceed end year.",
      };
    }
    if (epochBStart > epochBEnd) {
      return {
        valid: false,
        overlaps: false,
        error: zh ? "时期 B 起始年不能大于结束年" : "Epoch B start year cannot exceed end year.",
      };
    }
    if (dataYearBounds) {
      if (epochAEnd < dataYearBounds.min || epochAStart > dataYearBounds.max) {
        return {
          valid: false,
          overlaps: false,
          error: zh
            ? `时期 A (${epochAStart}–${epochAEnd}) 超出数据年份范围 (${dataYearBounds.min}–${dataYearBounds.max})`
            : `Epoch A (${epochAStart}–${epochAEnd}) has no data in ${dataYearBounds.min}–${dataYearBounds.max}.`,
        };
      }
      if (epochBEnd < dataYearBounds.min || epochBStart > dataYearBounds.max) {
        return {
          valid: false,
          overlaps: false,
          error: zh
            ? `时期 B (${epochBStart}–${epochBEnd}) 超出数据年份范围 (${dataYearBounds.min}–${dataYearBounds.max})`
            : `Epoch B (${epochBStart}–${epochBEnd}) has no data in ${dataYearBounds.min}–${dataYearBounds.max}.`,
        };
      }
    }
    const overlaps = Math.max(epochAStart, epochBStart) <= Math.min(epochAEnd, epochBEnd);
    return { valid: true, overlaps, error: null as string | null };
  }, [epochAStart, epochAEnd, epochBStart, epochBEnd, dataYearBounds, zh]);

  // Seed year bounds for multi-file OR local CF-time datasets
  useEffect(() => {
    const yMin: number | null = dataYearBounds?.min ?? null;
    const yMax: number | null = dataYearBounds?.max ?? null;
    if (yMin !== null && yMax !== null && yMax >= yMin) {
      setMfYearEnd(yMax);
      setMfYearStart(yMax - yMin <= 20 ? yMin : Math.max(yMin, yMax - 9));
      const mid = Math.floor((yMin + yMax) / 2);
      setEpochAStart(yMin);
      setEpochAEnd(mid);
      setEpochBStart(Math.min(yMax, mid + 1));
      setEpochBEnd(yMax);
      setBaselineStart(yMin <= 1981 && yMax >= 2010 ? 1981 : yMin);
      setBaselineEnd(yMin <= 1981 && yMax >= 2010 ? 2010 : Math.min(yMax, yMin + 29));
    }
    if (multiFileInfo) {
      // Never auto-set mfStride = 3; keep full cadence (stride = 1) so seasonal/climatology modes never lose months
      setMfStride(1);
      if (multiFileInfo.availableMonths && multiFileInfo.availableMonths.length > 0) {
        setMfMonth(multiFileInfo.availableMonths[0]);
      } else {
        setMfMonth(1);
      }
    }
  }, [
    multiFileInfo?.dateStart,
    multiFileInfo?.dateEnd,
    multiFileInfo?.yearMin,
    multiFileInfo?.yearMax,
    multiFileInfo?.cadence,
    multiFileInfo?.fileCount,
    dataYearBounds?.min,
    dataYearBounds?.max,
    variable,
  ]);

  useEffect(() => {
    if (!isDepth || !fullZArray || fullZArray.length === 0) return;
    setMfDepthStart(0);
    setMfDepthEnd(fullZArray.length - 1);
  }, [initStore, variable, isDepth, fullZArray?.length]);

  useEffect(() => {
    if (!isDepth || !fullZArray || fullZArray.length === 0 || analysisMode) return;
    const idx = Math.max(
      0,
      Math.min(fullZArray.length - 1, Math.round(animProg * (fullZArray.length - 1)))
    );
    setMfDepthIdx(idx);
  }, [animProg, isDepth, fullZArray?.length, analysisMode]);

  // Hydrate `.bzproj` panel state strictly AFTER dataset year-bound & depth-range seed effects
  const lastRestoredOpNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!restoredWorkspaceUI || restoredWorkspaceUI.nonce === lastRestoredOpNonceRef.current) return;
    lastRestoredOpNonceRef.current = restoredWorkspaceUI.nonce;
    const snap = restoredWorkspaceUI.uiState?.oceanPanel;
    if (!snap) return;
    if (snap.panelPos === null) {
      setPanelPos(null);
    } else if (snap.panelPos && Number.isFinite(snap.panelPos.x) && Number.isFinite(snap.panelPos.y)) {
      setPanelPos({ x: snap.panelPos.x, y: snap.panelPos.y });
    }
    if (snap.panelSize && typeof snap.panelSize.w === "number" && Number.isFinite(snap.panelSize.w)) {
      userResizedRef.current = Boolean(snap.userResized ?? true);
      setPanelSize({
        w: Math.max(320, Math.min(960, Math.round(snap.panelSize.w))),
        h: typeof snap.panelSize.h === "number" && Number.isFinite(snap.panelSize.h) ? Math.round(snap.panelSize.h) : null,
      });
    }
    if (snap.qcScope === "current_layer" || snap.qcScope === "full_3d") setQcScope(snap.qcScope);
    if (typeof snap.highlightOutliers === "boolean") setHighlightOutliers(snap.highlightOutliers);
    if (typeof snap.mfYearStart === "number" && Number.isFinite(snap.mfYearStart)) setMfYearStart(snap.mfYearStart);
    if (typeof snap.mfYearEnd === "number" && Number.isFinite(snap.mfYearEnd)) setMfYearEnd(snap.mfYearEnd);
    if (typeof snap.mfStride === "number" && Number.isFinite(snap.mfStride)) setMfStride(snap.mfStride);
    if (typeof snap.mfMonth === "number" && Number.isFinite(snap.mfMonth)) setMfMonth(snap.mfMonth);
    if (typeof snap.mfDepthIdx === "number" && Number.isFinite(snap.mfDepthIdx)) setMfDepthIdx(snap.mfDepthIdx);
    if (snap.mfDepthScope === "single" || snap.mfDepthScope === "range") setMfDepthScope(snap.mfDepthScope);
    if (typeof snap.mfDepthStart === "number" && Number.isFinite(snap.mfDepthStart)) setMfDepthStart(snap.mfDepthStart);
    if (typeof snap.mfDepthEnd === "number" && Number.isFinite(snap.mfDepthEnd)) setMfDepthEnd(snap.mfDepthEnd);
    if (snap.anomalyTargetMode === "period" || snap.anomalyTargetMode === "step") setAnomalyTargetMode(snap.anomalyTargetMode);
    if (typeof snap.useCustomBaseline === "boolean") setUseCustomBaseline(snap.useCustomBaseline);
    if (typeof snap.baselineStart === "number" && Number.isFinite(snap.baselineStart)) setBaselineStart(snap.baselineStart);
    if (typeof snap.baselineEnd === "number" && Number.isFinite(snap.baselineEnd)) setBaselineEnd(snap.baselineEnd);
    if (typeof snap.showEpochPanel === "boolean") setShowEpochPanel(snap.showEpochPanel);
    if (typeof snap.epochAStart === "number" && Number.isFinite(snap.epochAStart)) setEpochAStart(snap.epochAStart);
    if (typeof snap.epochAEnd === "number" && Number.isFinite(snap.epochAEnd)) setEpochAEnd(snap.epochAEnd);
    if (typeof snap.epochBStart === "number" && Number.isFinite(snap.epochBStart)) setEpochBStart(snap.epochBStart);
    if (typeof snap.epochBEnd === "number" && Number.isFinite(snap.epochBEnd)) setEpochBEnd(snap.epochBEnd);
    if (typeof snap.deseasonalizeTrend === "boolean") setDeseasonalizeTrend(snap.deseasonalizeTrend);
    if (snap.trendMethod === "ols" || snap.trendMethod === "ols_ar1" || snap.trendMethod === "theil_sen") {
      setTrendMethod(snap.trendMethod);
    }
    if (snap.sigPct === null || typeof snap.sigPct === "number") setSigPct(snap.sigPct);
    if (snap.temporalMsg === null || typeof snap.temporalMsg === "string") setTemporalMsg(snap.temporalMsg);
  }, [restoredWorkspaceUI]);

  const sf = Math.pow(10, scalingFactors[0] ?? 0);
  const rawBase = useMemo(() => {
    if (!showOceanPanel) return null;
    try {
      return GetCurrentArray();
    } catch {
      return null;
    }
  }, [showOceanPanel, initStore, variable, dataShape, temporalMode, dataVersion, mainTextures]);

  const activeData = analysisMode && analysisArray.length > 1 ? analysisArray : rawBase;
  const activeShape = analysisMode && analysisShape.length >= 2 ? analysisShape : dataShape;
  const activeIs3D = Boolean(activeShape.length >= 3 && activeShape[0] > 1);
  const curLayerIdx = activeIs3D
    ? Math.max(0, Math.min(activeShape[0] - 1, Math.round(animProg * (activeShape[0] - 1))))
    : 0;

  const activeZKind: "depth" | "month" | "time" =
    analysisMode && temporalMode === "climatology" && activeShape[0] === 12
      ? "month"
      : isDepth
        ? "depth"
        : "time";

  const activeNy = activeShape.length >= 2 ? activeShape[activeShape.length - 2] : 0;
  const activeNx = activeShape.length >= 1 ? activeShape[activeShape.length - 1] : 0;

  const qcYCoords = useMemo(() => {
    if (activeNy <= 0) return undefined;
    const kSize = !analysisMode && coarsen && kernel?.kernelSize > 1 ? kernel.kernelSize : undefined;
    const src =
      dimArrays[yIdx]?.length === activeNy ? dimArrays[yIdx] : rawYArray;
    if (!src?.length) return undefined;
    return alignCoordAxis(src, activeNy, kSize);
  }, [dimArrays, yIdx, rawYArray, activeNy, analysisMode, coarsen, kernel?.kernelSize]);

  const qcXCoords = useMemo(() => {
    if (activeNx <= 0) return undefined;
    const kSize = !analysisMode && coarsen && kernel?.kernelSize > 1 ? kernel.kernelSize : undefined;
    const src =
      dimArrays[xIdx]?.length === activeNx ? dimArrays[xIdx] : xArray;
    if (!src?.length) return undefined;
    return alignCoordAxis(src, activeNx, kSize);
  }, [dimArrays, xIdx, xArray, activeNx, analysisMode, coarsen, kernel?.kernelSize]);

  const qcZCoords = useMemo(() => {
    if (!activeIs3D) return undefined;
    const nz = activeShape[0];
    if (activeZKind === "month") return Array.from({ length: nz }, (_, i) => i + 1);
    const kDepth = !analysisMode && coarsen && kernel?.kernelDepth > 1 ? kernel.kernelDepth : undefined;
    if (!zArray?.length) return undefined;
    return alignCoordAxis(zArray, nz, kDepth);
  }, [activeIs3D, activeShape, activeZKind, zArray, analysisMode, coarsen, kernel?.kernelDepth]);

  // Cache 2D basin mask independently of curLayerIdx so scrubbing layers never rebuilds mask or copies 3D volume
  const cachedBasinMask2D = useMemo(() => {
    if (selectedBasinId === 0 || !qcYCoords || !qcXCoords) return null;
    if (qcYCoords.length !== activeNy || qcXCoords.length !== activeNx) return null;
    return buildGridBasinMask(selectedBasinId, qcYCoords, qcXCoords);
  }, [selectedBasinId, qcYCoords, qcXCoords, activeNy, activeNx]);

  // Full-3D QC statistics memoized WITHOUT curLayerIdx dependency
  const full3DQcStats = useMemo(() => {
    if (
      !showOceanPanel ||
      activeTab !== "qc" ||
      !activeData ||
      !activeIs3D ||
      qcScope !== "full_3d" ||
      activeShape.length < 3
    ) {
      return null;
    }
    let dataForQc: ArrayLike<number> = activeData;
    if (cachedBasinMask2D) {
      const nz = activeShape.slice(0, -2).reduce((a, b) => a * b, 1);
      const stride = activeNy * activeNx;
      const masked = new Float32Array(activeData.length);
      for (let z = 0; z < nz; z++) {
        const off = z * stride;
        if (off + stride > activeData.length) break;
        for (let i = 0; i < stride; i++) {
          masked[off + i] = cachedBasinMask2D[i] ? Number(activeData[off + i]) : NaN;
        }
      }
      dataForQc = masked;
    }
    return computeQCStatsScoped({
      arr: dataForQc,
      shape: activeShape,
      yArray: qcYCoords,
      xArray: qcXCoords,
      zArray: qcZCoords,
      scope: "full_3d",
      layerIdx: 0,
      bins: 48,
      zThreshold: 4,
      maxOutliers: 25,
    });
  }, [
    showOceanPanel,
    activeTab,
    activeData,
    activeShape,
    activeIs3D,
    activeNy,
    activeNx,
    qcScope,
    cachedBasinMask2D,
    qcYCoords,
    qcXCoords,
    qcZCoords,
  ]);

  // Current-layer QC statistics: slices ONLY the active 2D layer (zero 3D volume copy!)
  const currentLayerQcStats = useMemo(() => {
    if (
      !showOceanPanel ||
      activeTab !== "qc" ||
      !activeData ||
      activeShape.length < 2 ||
      (activeIs3D && qcScope === "full_3d")
    ) {
      return null;
    }
    if (!cachedBasinMask2D) {
      return computeQCStatsScoped({
        arr: activeData,
        shape: activeShape,
        yArray: qcYCoords,
        xArray: qcXCoords,
        zArray: qcZCoords,
        scope: "current_layer",
        layerIdx: curLayerIdx,
        bins: 48,
        zThreshold: 4,
        maxOutliers: 25,
      });
    }
    const stride = activeNy * activeNx;
    const layerOff = activeIs3D ? curLayerIdx * stride : 0;
    if (stride <= 0 || layerOff >= activeData.length) return null;
    const sliceLen = Math.min(stride, activeData.length - layerOff);
    const layerBuf = new Float32Array(sliceLen);
    for (let i = 0; i < sliceLen; i++) {
      layerBuf[i] = cachedBasinMask2D[i] ? Number(activeData[layerOff + i]) : NaN;
    }
    const base = computeQCStatsScoped({
      arr: layerBuf,
      shape: [activeNy, activeNx],
      yArray: qcYCoords,
      xArray: qcXCoords,
      scope: "current_layer",
      layerIdx: 0,
      bins: 48,
      zThreshold: 4,
      maxOutliers: 25,
    });
    if (!base) return null;
    if (!activeIs3D) return base;
    const layerDepthVal =
      qcZCoords && curLayerIdx < qcZCoords.length ? Number(qcZCoords[curLayerIdx]) : undefined;
    return {
      ...base,
      layerIdx: curLayerIdx,
      outliers: base.outliers.map((o) => ({
        ...o,
        depthIdx: curLayerIdx,
        ...(layerDepthVal !== undefined && Number.isFinite(layerDepthVal)
          ? { depth: layerDepthVal }
          : {}),
        flatIndex: layerOff + o.flatIndex,
      })),
    };
  }, [
    showOceanPanel,
    activeTab,
    activeData,
    activeShape,
    activeIs3D,
    activeNy,
    activeNx,
    qcScope,
    curLayerIdx,
    cachedBasinMask2D,
    qcYCoords,
    qcXCoords,
    qcZCoords,
  ]);

  const qcStats = activeIs3D && qcScope === "full_3d" ? full3DQcStats : currentLayerQcStats;

  // Sync outlier markers to PlotStore whenever highlight toggle or active QC outliers change
  useEffect(() => {
    if (!highlightOutliers) return;
    if (!qcStats || qcStats.outliers.length === 0) {
      setQcOutlierMarkers([]);
      return;
    }
    setQcOutlierMarkers(
      qcStats.outliers.map((o, idx) => ({
        id: `qc_${o.flatIndex}_${idx}`,
        lat: o.lat,
        lon: o.lon,
        depth: o.depth,
        value: convActive(o.value * sf),
        zScore: o.zScore,
      }))
    );
    try {
      invalidate();
    } catch {}
  }, [highlightOutliers, qcStats, sf, unitConversion, temporalMode, diffMeta?.op, setQcOutlierMarkers]);

  const toggleHighlightOutliers = () => {
    const next = !highlightOutliers;
    setHighlightOutliers(next);
    if (!next) {
      setQcOutlierMarkers([]);
      try {
        invalidate();
      } catch {}
    } else if (qcStats) {
      setQcOutlierMarkers(
        qcStats.outliers.map((o, idx) => ({
          id: `qc_${o.flatIndex}_${idx}`,
          lat: o.lat,
          lon: o.lon,
          depth: o.depth,
          value: convActive(o.value * sf),
          zScore: o.zScore,
        }))
      );
      try {
        invalidate();
      } catch {}
    }
  };

  const saveOrigMetaOnce = useCallback(() => {
    const p = usePlotStore.getState();
    if (p.origFieldMeta) return;
    const g = useGlobalStore.getState();
    const cm = useColormapStore.getState();
    p.setOrigFieldMeta({
      minVal: g.valueScales[0]?.minVal ?? 0,
      maxVal: g.valueScales[0]?.maxVal ?? 1,
      scaling: g.scalingFactors[0] ?? 0,
      colormapName: cm.colormapName,
      flipColormap: cm.flipColormap,
      plotType: p.plotType,
      useOrtho: p.useOrtho,
    });
  }, []);

  /**
   * Copies true pre-diff metadata (`diffMeta.orig*`) into `origFieldMeta` (if not already saved)
   * and restores pre-diff colormap/scales BEFORE clearing `diffMeta`, so exiting analysis
   * restores the genuine pre-diff original field rather than the intermediate difference field.
   */
  const preservePreDiffMetaAndClearDiff = useCallback(() => {
    const p = usePlotStore.getState();
    const dm = p.diffMeta;
    if (!dm) return;
    const cm = useColormapStore.getState();
    if (!p.origFieldMeta) {
      p.setOrigFieldMeta({
        minVal: dm.origMin,
        maxVal: dm.origMax,
        scaling: dm.origScaling,
        colormapName: dm.origColormapName ?? cm.colormapName,
        flipColormap: dm.origFlipColormap ?? cm.flipColormap,
        plotType: p.plotType,
        useOrtho: p.useOrtho,
      });
    }
    useGlobalStore.setState({
      valueScales: [{ minVal: dm.origMin, maxVal: dm.origMax }],
      scalingFactors: [dm.origScaling],
    });
    if (dm.origColormapName) {
      cm.setFlipColormap(Boolean(dm.origFlipColormap));
      cm.setColormapName(dm.origColormapName);
    }
    usePlotStore.setState({ diffMeta: null });
  }, []);

  const handleRestoreOriginalField = useCallback(() => {
    applySeqRef.current++;
    if (applyRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(applyRafRef.current);
      applyRafRef.current = null;
    }
    temporalAbortRef.current?.abort();
    temporalAbortRef.current = null;
    setBusyTemporal(false);
    setTemporalProgress(null);
    setTemporalMsg(null);
    setTemporalErr(null);
    setBackendOverlapWarn(null);
    setMkVarianceNote(null);
    setSigPct(null);
    exitAnalysisMode({
      invalidate: () => {
        try {
          invalidate();
        } catch {}
      },
    });
  }, []);

  // Shared helper used by VerticalDiagTab to push derived 2D fields cleanly onto main canvas
  const handleApplyVerticalField = useCallback(
    (payload: VerticalDerivedPayload) => {
      applySeqRef.current++;
      if (applyRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(applyRafRef.current);
        applyRafRef.current = null;
      }
      exitSparseCompositeIfActive();
      preservePreDiffMetaAndClearDiff();
      saveOrigMetaOnce();
      const origMeta = usePlotStore.getState().origFieldMeta;
      if (origMeta?.colormapName) {
        const cm = useColormapStore.getState();
        if (cm.colormapName !== origMeta.colormapName || cm.flipColormap !== Boolean(origMeta.flipColormap)) {
          withSuppressedPrefsSave(() => {
            cm.setFlipColormap(Boolean(origMeta.flipColormap));
            cm.setColormapName(origMeta.colormapName);
          });
        }
      }
      const targetShape = [1, payload.shape[0], payload.shape[1]];
      useAnalysisStore.setState({
        analysisMode: true,
        analysisArray: payload.data,
        analysisShape: targetShape,
        analysisDepthRange: null,
        analysisDim: null,
        analysisInfo: { operation: payload.opLabel, kernelOp: undefined } as any,
      });
      useGlobalStore.setState({
        valueScales: [{ minVal: payload.minVal, maxVal: payload.maxVal }],
        scalingFactors: [0],
      });
      setTemporalMode(payload.temporalMode);
      setTemporalSigMask(null);
      setSigPct(null);
      usePlotStore.getState().setProbePinned(false);
      usePlotStore.getState().setProbeInfo(null);
      setCScale(1);
      setCOffset(0);
      const tex = ArrayToTexture(
        { data: payload.data, shape: targetShape },
        { minVal: payload.minVal, maxVal: payload.maxVal },
        useF16Textures
      );
      if (tex) setMainTextures(tex);
      usePlotStore.getState().closeCrossSection();
      usePlotStore.setState({ animate: false, playingCollapsedDim: null });
      setPlotType("flat");
      setUseOrtho(true);
      try {
        invalidate();
      } catch {}
    },
    [
      preservePreDiffMetaAndClearDiff,
      saveOrigMetaOnce,
      setCScale,
      setCOffset,
      setMainTextures,
      setPlotType,
      setTemporalMode,
      setTemporalSigMask,
      setUseOrtho,
      useF16Textures,
    ]
  );

  // 1-Click Export Derived NetCDF (.nc) for any active spatial derived field (Temporal / Vertical)
  const handleExportDerivedNc = useCallback(async () => {
    if (isNonSpatialAnalysis) {
      showToast(
        zh
          ? "当前为非经纬度维度的 GPU 降维结果，暂不支持空间 NetCDF 导出"
          : "Spatial .nc export is unavailable for non-spatial GPU dimension reductions.",
        "warn"
      );
      return;
    }
    if (!variable || !analysisMode || analysisArray.length <= 1 || analysisShape.length < 2) return;
    if (!ncModule?.isNative || typeof ncModule.exportDerivedNetCDF !== "function") {
      showToast(
        zh ? "导出衍生 NetCDF (.nc) 需在桌面端运行" : "Exporting derived .nc requires Desktop mode",
        "warn"
      );
      return;
    }
    const bridge = (window as any).browzarrDesktop;
    if (!bridge?.saveFileDialog) {
      showToast(
        zh ? "当前环境不支持本地保存对话框" : "Native save dialog unavailable in web mode",
        "warn"
      );
      return;
    }
    setExportBusy(true);
    try {
      const opSlug = (temporalMode || "derived").replace(/[^a-z0-9_]+/gi, "_");
      const picked = await bridge.saveFileDialog({
        title: zh ? "保存衍生分析 NetCDF 文件" : "Save Derived NetCDF",
        defaultPath: `${variable}_${opSlug}.nc`,
        filters: [{ name: "NetCDF4", extensions: ["nc"] }],
        skipWrite: true,
      });
      const outPath = typeof picked === "string" ? picked : picked?.filePath || "";
      if (!outPath) return;

      // Collapse singleton leading dim [1, ny, nx] -> [ny, nx] for clean CF 2D output
      const exportShape =
        analysisShape.length === 3 && analysisShape[0] === 1
          ? [analysisShape[1], analysisShape[2]]
          : [...analysisShape];

      const curSf = Math.pow(10, scalingFactors[0] ?? 0);
      let exportData: Float32Array;
      if (analysisArray instanceof Float32Array && curSf === 1) {
        exportData = analysisArray;
      } else {
        exportData = new Float32Array(analysisArray.length);
        for (let i = 0; i < analysisArray.length; i++) {
          const v = Number(analysisArray[i]);
          exportData[i] = Number.isFinite(v) ? v * curSf : NaN;
        }
      }

      const exportUnitOpts = getDisplayUnitOpts(temporalMode, diffMeta?.op, activeAnalysisOp);
      const exportUnit =
        exportUnitOpts.overrideUnit === "1"
          ? "1"
          : normalizeDiffOpKey(diffMeta?.op) === "pct"
            ? "%"
            : temporalMode === "iso_depth" || temporalMode === "iso_thickness"
              ? "m"
              : temporalMode === "column_inventory"
                ? units[0]
                  ? `${units[0]}·m`
                  : "m"
                : temporalMode === "trend"
                  ? units[0]
                    ? `${units[0]}/10yr`
                    : "1/10yr"
                  : units[0] || "";

      const isActive3DDepthAnalysis = Boolean(
        isDepth && analysisMode && exportShape.length === 3 && exportShape[0] >= 2
      );
      const leadingAxis: "depth" | "month" | "time" | undefined =
        exportShape.length === 3
          ? analysisDepthRange || isActive3DDepthAnalysis
            ? "depth"
            : temporalMode === "climatology"
              ? "month"
              : temporalMode === "anomaly" || temporalMode === "detrended"
                ? "time"
                : "depth"
          : undefined;

      // Build effective coordinate vectors matching exportShape (accounting for coarsen, slices, depthRange)
      const expNy = exportShape[exportShape.length - 2];
      const expNx = exportShape[exportShape.length - 1];
      const expNz = exportShape.length === 3 ? exportShape[0] : 0;
      const kSize = coarsen && kernel?.kernelSize > 1 ? kernel.kernelSize : undefined;
      const kDepth = coarsen && kernel?.kernelDepth > 1 ? kernel.kernelDepth : undefined;

      const fullLat = dimArrays[yIdx];
      const fullLon = dimArrays[xIdx];
      const latSource =
        fullLat && fullLat.length === expNy
          ? fullLat
          : rawYArray && rawYArray.length > 0
            ? rawYArray
            : fullLat;
      const lonSource =
        fullLon && fullLon.length === expNx
          ? fullLon
          : xArray && xArray.length > 0
            ? xArray
            : fullLon;
      const latVals = latSource?.length ? alignCoordAxis(latSource, expNy, kSize) : undefined;
      const lonVals = lonSource?.length ? alignCoordAxis(lonSource, expNx, kSize) : undefined;

      let zVals: number[] | undefined;
      let effDepthStart: number | null = analysisDepthRange ? analysisDepthRange[0] : null;
      let effDepthEnd: number | null = analysisDepthRange ? analysisDepthRange[1] : null;
      if (exportShape.length === 3 && expNz >= 2) {
        if (leadingAxis === "depth") {
          if (analysisDepthRange && dimArrays[zIdx]?.length) {
            const s = Math.max(0, Math.min(dimArrays[zIdx].length - 1, analysisDepthRange[0]));
            const e = Math.max(s, Math.min(dimArrays[zIdx].length - 1, analysisDepthRange[1]));
            zVals = alignCoordAxis(dimArrays[zIdx].slice(s, e + 1), expNz, kDepth);
          } else if (fullZArray?.length) {
            zVals = alignCoordAxis(fullZArray, expNz, kDepth);
            effDepthStart = Math.max(0, Math.floor(zSlice[0] ?? 0));
            effDepthEnd =
              zSlice[1] !== null && zSlice[1] !== undefined
                ? Math.max(effDepthStart, Math.floor(zSlice[1]) - 1)
                : effDepthStart + expNz - 1;
          }
        } else if (leadingAxis === "time" && fullZArray?.length) {
          zVals = alignCoordAxis(fullZArray, expNz, kDepth);
        }
      }

      const saved = await ncModule.exportDerivedNetCDF({
        variable,
        outPath,
        data: exportData,
        shape: exportShape,
        sigMask: temporalSigMask ?? null,
        dataByteLength: exportData.byteLength,
        sigMaskByteLength: temporalSigMask ? temporalSigMask.byteLength : 0,
        operation: temporalMode,
        title: analysisInfo?.operation ?? temporalMode,
        unit: exportUnit,
        depthStartIdx: effDepthStart,
        depthEndIdx: effDepthEnd,
        depthStart: effDepthStart,
        depthEnd: effDepthEnd,
        ...(latVals && latVals.length === expNy ? { latVals } : {}),
        ...(lonVals && lonVals.length === expNx ? { lonVals } : {}),
        ...(zVals && zVals.length === expNz ? { zVals } : {}),
        ...(leadingAxis ? { leadingAxis } : {}),
      } as any);
      showToast(
        zh
          ? `已导出衍生 .nc（[${saved.shape.join("×")}] · ${(saved.bytesWritten / 1024).toFixed(1)} KB${saved.hasSigMask ? " · 含显著性掩膜" : ""}）`
          : `Exported derived .nc ([${saved.shape.join("×")}] · ${(saved.bytesWritten / 1024).toFixed(1)} KB${saved.hasSigMask ? " · +sig mask" : ""})`,
        "success"
      );
      notifyStarPromptMilestone("export");
    } catch (e: any) {
      showToast(
        zh ? `导出失败：${e?.message ?? e}` : `Export failed: ${e?.message ?? e}`,
        "warn"
      );
    } finally {
      setExportBusy(false);
    }
  }, [
    isNonSpatialAnalysis,
    variable,
    analysisMode,
    analysisArray,
    analysisShape,
    analysisDepthRange,
    analysisInfo?.operation,
    activeAnalysisOp,
    diffMeta?.op,
    isDepth,
    ncModule,
    scalingFactors,
    temporalMode,
    temporalSigMask,
    units,
    dimArrays,
    yIdx,
    xIdx,
    zIdx,
    rawYArray,
    xArray,
    fullZArray,
    zSlice,
    coarsen,
    kernel?.kernelSize,
    kernel?.kernelDepth,
    zh,
  ]);

  // Apply local 3D temporal transformation
  const applyCombinedField = (
    mode: TemporalMode,
    overrideOpts?: { deseasonalize?: boolean; trendMethod?: TrendMethod }
  ) => {
    setTemporalErr(null);
    setBackendOverlapWarn(null);
    setMkVarianceNote(null);
    if (mode === "epoch_diff" && !epochValidation.valid) {
      const msg = epochValidation.error ?? (zh ? "时期范围无效" : "Invalid epoch range.");
      setTemporalErr(msg);
      showToast(msg, "warn");
      return;
    }
    if (
      mode === "anomaly" &&
      anomalyTargetMode === "period" &&
      (!useCustomBaseline || (baselineStart === mfYearStart && baselineEnd === mfYearEnd))
    ) {
      if (!useCustomBaseline) setUseCustomBaseline(true);
      const msg = zh
        ? "目标时段均值与基准期完全一致，距平将恒为 0。请设置不同的独立基准期或切换至「当前时间步」。"
        : "Target period equals baseline period (anomaly would be identically 0). Set a distinct custom baseline or switch to Current Step.";
      setTemporalErr(msg);
      showToast(msg, "warn");
      return;
    }

    const seq = ++applySeqRef.current;
    if (applyRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(applyRafRef.current);
      applyRafRef.current = null;
    }

    exitSparseCompositeIfActive();
    const curShape = useGlobalStore.getState().dataShape;
    const effectiveMode: TemporalMode = isDepth || curShape.length < 3 ? "raw" : mode;
    if (effectiveMode === "raw") {
      handleRestoreOriginalField();
      return;
    }
    if (!rawBase || curShape.length < 2) return;

    const run = () => {
      if (seq !== applySeqRef.current) return;
      const opts = {
        calendar: timeCalendar,
        ...(useCustomBaseline && (effectiveMode === "anomaly" || effectiveMode === "climatology")
          ? { baselineYearStart: baselineStart, baselineYearEnd: baselineEnd }
          : {}),
        ...(effectiveMode === "epoch_diff"
          ? { epochAStart, epochAEnd, epochBStart, epochBEnd }
          : {}),
        ...(effectiveMode === "trend"
          ? {
              deseasonalize: overrideOpts?.deseasonalize ?? deseasonalizeTrend,
              trendMethod: overrideOpts?.trendMethod ?? trendMethod,
            }
          : {}),
      };
      const kDepth = coarsen && kernel?.kernelDepth > 1 ? kernel.kernelDepth : undefined;
      const alignedZ = curShape.length >= 3 ? alignCoordAxis(zArray, curShape[0], kDepth) : [];
      const res = computeTemporalField(
        rawBase,
        curShape,
        alignedZ,
        dimUnits[zIdx],
        effectiveMode,
        opts
      );
      if (seq !== applySeqRef.current || !res) return;
      preservePreDiffMetaAndClearDiff();
      saveOrigMetaOnce();
      setTemporalMode(effectiveMode);
      setSigPct(null);
      usePlotStore.getState().setProbePinned(false);
      usePlotStore.getState().setProbeInfo(null);
      if (res.overlapWarning) {
        setBackendOverlapWarn(
          res.notice ??
            (zh
              ? "时期 A 与时期 B 存在年份重叠"
              : "Epoch A and Epoch B overlap.")
        );
      }
      if (
        res.effectiveSampledCount !== undefined &&
        curShape.length >= 3 &&
        res.effectiveSampledCount < curShape[0]
      ) {
        setTemporalMsg(
          zh
            ? `有效采样 ${res.effectiveSampledCount}/${curShape[0]} 步`
            : `Sampled ${res.effectiveSampledCount}/${curShape[0]} steps`
        );
      }
      const targetShape = res.shape.length === 2 ? [1, res.shape[0], res.shape[1]] : [...res.shape];
      const finalData = res.data;
      const minV = res.minVal;
      const maxV = res.maxVal;
      const opLabel = zh ? res.labelZh : res.labelEn;
      useAnalysisStore.setState({
        analysisMode: true,
        analysisArray: finalData,
        analysisShape: targetShape,
        analysisDepthRange: null,
        analysisDim: null,
        analysisInfo: { operation: opLabel, kernelOp: undefined } as any,
      });
      const origMeta = usePlotStore.getState().origFieldMeta;
      const temporalScaling = origMeta?.scaling ?? (scalingFactors[0] ?? 0);
      useGlobalStore.setState({
        valueScales: [{ minVal: minV, maxVal: maxV }],
        scalingFactors: [temporalScaling],
      });
      if (
        effectiveMode === "anomaly" ||
        effectiveMode === "detrended" ||
        effectiveMode === "trend" ||
        effectiveMode === "epoch_diff"
      ) {
        withSuppressedPrefsSave(() => {
          useColormapStore.getState().setColormapName("balance");
        });
        const sym = Math.max(Math.abs(minV), Math.abs(maxV));
        const span = maxV - minV;
        if (sym > 0 && span > 0) {
          setCScale(span / (2 * sym));
          setCOffset(-(-sym - minV) / (2 * sym));
        }
      } else {
        if (origMeta?.colormapName) {
          const cm = useColormapStore.getState();
          if (cm.colormapName !== origMeta.colormapName || cm.flipColormap !== Boolean(origMeta.flipColormap)) {
            withSuppressedPrefsSave(() => {
              cm.setFlipColormap(Boolean(origMeta.flipColormap));
              cm.setColormapName(origMeta.colormapName);
            });
          }
        }
        setCScale(1);
        setCOffset(0);
      }
      if (res.sigMask) {
        setTemporalSigMask(res.sigMask);
        let sig = 0;
        let fin = 0;
        for (let i = 0; i < res.sigMask.length; i++) {
          if (Number.isFinite(finalData[i])) {
            fin++;
            if (res.sigMask[i]) sig++;
          }
        }
        setSigPct(fin > 0 ? (sig / fin) * 100 : 0);
      } else {
        setTemporalSigMask(null);
      }
      const tex = ArrayToTexture(
        { data: finalData, shape: targetShape },
        { minVal: minV, maxVal: maxV },
        useF16Textures
      );
      if (tex) setMainTextures(tex);
      if (res.shape.length === 2) {
        usePlotStore.getState().closeCrossSection();
        usePlotStore.setState({ animate: false, playingCollapsedDim: null });
        setPlotType("flat");
        setUseOrtho(true);
      }
      try {
        invalidate();
      } catch {}
    };

    setBusyTemporal(true);
    applyRafRef.current = requestAnimationFrame(() => {
      applyRafRef.current = null;
      if (seq !== applySeqRef.current) return;
      try {
        run();
      } catch (e: any) {
        if (seq === applySeqRef.current) {
          const errText = zh ? `计算失败：${e?.message ?? e}` : `Error: ${e?.message ?? e}`;
          setTemporalErr(errText);
          showToast(errText, "warn");
        }
      } finally {
        if (seq === applySeqRef.current) {
          setBusyTemporal(false);
        }
      }
    });
  };

  // Multi-file streaming temporal transformation
  const handleMultiTemporalMode = async (
    mode: TemporalMode,
    overrideOpts?: { deseasonalize?: boolean; trendMethod?: TrendMethod }
  ) => {
    if (mode === "raw") {
      handleRestoreOriginalField();
      return;
    }
    if (mode === "epoch_diff" && !epochValidation.valid) {
      const msg = epochValidation.error ?? (zh ? "时期范围无效" : "Invalid epoch range.");
      setTemporalErr(msg);
      showToast(msg, "warn");
      return;
    }
    if (
      mode === "anomaly" &&
      anomalyTargetMode === "period" &&
      (!useCustomBaseline || (baselineStart === mfYearStart && baselineEnd === mfYearEnd))
    ) {
      if (!useCustomBaseline) setUseCustomBaseline(true);
      const msg = zh
        ? "目标时段均值与基准期完全一致，距平将恒为 0。请设置不同的独立基准期或切换至「当前时间步」。"
        : "Target period equals baseline period (anomaly would be identically 0). Set a distinct custom baseline or switch to Current Step.";
      setTemporalErr(msg);
      showToast(msg, "warn");
      return;
    }
    if (!ncModule?.getTemporalField || !variable) return;
    applySeqRef.current++;
    if (applyRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(applyRafRef.current);
      applyRafRef.current = null;
    }
    temporalAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    temporalAbortRef.current = abortCtrl;
    setBusyTemporal(true);
    setTemporalProgress({
      done: 0,
      total: 0,
      pct: 0,
      currentLabel: "",
      elapsedMs: 0,
      etaMs: null,
      cached: false,
    });
    setTemporalMsg(null);
    setTemporalErr(null);
    setBackendOverlapWarn(null);
    setMkVarianceNote(null);
    setSigPct(null);
    try {
      exitSparseCompositeIfActive();
      const tDimIdx = dimNames.findIndex(
        (n, i) => detectVolumeAxisLayout(n, dimUnits[i]) === "time"
      );
      const activeTimeAxis = tDimIdx >= 0 ? tDimIdx : 0;
      const tSlice = ndSlices?.[activeTimeAxis];
      const curTimeIdx = Array.isArray(tSlice)
        ? tSlice[0] ?? 0
        : typeof tSlice === "number"
          ? tSlice
          : 0;
      const maxDepthIdx = Math.max(0, (fullZArray?.length ?? (dataShape[0] ?? 1)) - 1);
      const zOffset = Math.max(0, Math.floor(zSlice[0] ?? 0));
      let reqDepthStart: number | null = null;
      let reqDepthEnd: number | null = null;
      if (isDepth && (fullZArray?.length ?? 0) > 0) {
        if (mfDepthScope === "range" && (fullZArray?.length ?? 0) > 1) {
          const dA = Math.max(0, Math.min(maxDepthIdx, mfDepthStart));
          const dB = Math.max(0, Math.min(maxDepthIdx, mfDepthEnd));
          reqDepthStart = zOffset + Math.min(dA, dB);
          reqDepthEnd = zOffset + Math.max(dA, dB);
        } else {
          const di = Math.max(0, Math.min(maxDepthIdx, mfDepthIdx));
          reqDepthStart = zOffset + di;
          reqDepthEnd = zOffset + di;
        }
      }
      // Force stride = 1 on seasonal / climatology / anomaly modes so calendar months are never skipped
      const effectiveStride = SEASONAL_FULL_CADENCE_MODES.has(mode)
        ? 1
        : Math.max(1, mfStride);
      const useTargetPeriodAnomaly = mode === "anomaly" && anomalyTargetMode === "period";
      const { data: arrOut, sigMask, meta } = await ncModule.getTemporalField(
        {
          variable,
          mode,
          depthIdx: reqDepthStart,
          depthStart: reqDepthStart,
          depthEnd: reqDepthEnd,
          targetMonth: mode === "climatology" ? mfMonth : null,
          targetTimeIdx:
            mode === "detrended" || (mode === "anomaly" && !useTargetPeriodAnomaly)
              ? curTimeIdx
              : null,
          targetYearStart: useTargetPeriodAnomaly ? mfYearStart || null : null,
          targetYearEnd: useTargetPeriodAnomaly ? mfYearEnd || null : null,
          yearStart: mfYearStart || null,
          yearEnd: mfYearEnd || null,
          stride: effectiveStride,
          baselineYearStart:
            useCustomBaseline && (mode === "anomaly" || mode === "climatology")
              ? baselineStart
              : null,
          baselineYearEnd:
            useCustomBaseline && (mode === "anomaly" || mode === "climatology")
              ? baselineEnd
              : null,
          epochAStart: mode === "epoch_diff" ? epochAStart : null,
          epochAEnd: mode === "epoch_diff" ? epochAEnd : null,
          epochBStart: mode === "epoch_diff" ? epochBStart : null,
          epochBEnd: mode === "epoch_diff" ? epochBEnd : null,
          deseasonalize:
            mode === "trend" ? (overrideOpts?.deseasonalize ?? deseasonalizeTrend) : undefined,
          trendMethod:
            mode === "trend" ? (overrideOpts?.trendMethod ?? trendMethod) : undefined,
        },
        {
          signal: abortCtrl.signal,
          onProgress: (p) => setTemporalProgress(p),
        }
      );
      if (abortCtrl.signal.aborted) return;

      // Guard against silent all-NaN backend responses
      let finiteCount = 0;
      for (let i = 0; i < arrOut.length; i++) {
        if (Number.isFinite(arrOut[i])) {
          finiteCount++;
          break;
        }
      }
      if (finiteCount === 0) {
        const emptyMsg = zh
          ? "当前时间段/基准期下无有效计算结果（全为 NaN），请检查年份或深度范围"
          : "No valid ocean cells returned (all NaN). Check year range, baseline, or depth bounds.";
        setTemporalErr(emptyMsg);
        showToast(emptyMsg, "warn");
        return;
      }

      preservePreDiffMetaAndClearDiff();
      saveOrigMetaOnce();

      const metaShape: number[] = Array.isArray(meta.shape) ? meta.shape.map(Number) : [];
      const isResult3D = Boolean(meta.is3D && metaShape.length === 3 && metaShape[0] >= 2);
      const targetShape = isResult3D
        ? [metaShape[0], metaShape[1], metaShape[2]]
        : [
            1,
            Number(metaShape[metaShape.length - 2] ?? dataShape[dataShape.length - 2] ?? 1),
            Number(metaShape[metaShape.length - 1] ?? dataShape[dataShape.length - 1] ?? 1),
          ];
      const depRange: [number, number] | null =
        meta.depthStartIdx !== null &&
        meta.depthStartIdx !== undefined &&
        meta.depthEndIdx !== null &&
        meta.depthEndIdx !== undefined
          ? [Number(meta.depthStartIdx), Number(meta.depthEndIdx)]
          : null;
      const minV = Number(meta.minVal ?? 0);
      const maxV = Number(meta.maxVal ?? 1);
      setTemporalMode(mode);
      usePlotStore.getState().setProbePinned(false);
      usePlotStore.getState().setProbeInfo(null);
      useAnalysisStore.setState({
        analysisMode: true,
        analysisArray: arrOut,
        analysisShape: targetShape,
        analysisDepthRange: depRange,
        analysisDim: null,
        analysisInfo: { operation: zh ? meta.labelZh : meta.labelEn, kernelOp: undefined } as any,
      });
      useGlobalStore.setState({
        valueScales: [{ minVal: minV, maxVal: maxV }],
        scalingFactors: [0],
        timeSeries: {},
        dimCoords: {},
      });
      if (
        mode === "anomaly" ||
        mode === "detrended" ||
        mode === "trend" ||
        mode === "epoch_diff"
      ) {
        withSuppressedPrefsSave(() => {
          useColormapStore.getState().setColormapName("balance");
        });
        const sym = Math.max(Math.abs(minV), Math.abs(maxV));
        const span = maxV - minV;
        if (sym > 0 && span > 0) {
          setCScale(span / (2 * sym));
          setCOffset(-(-sym - minV) / (2 * sym));
        }
      } else {
        const origMeta = usePlotStore.getState().origFieldMeta;
        if (origMeta?.colormapName) {
          const cm = useColormapStore.getState();
          if (cm.colormapName !== origMeta.colormapName || cm.flipColormap !== Boolean(origMeta.flipColormap)) {
            withSuppressedPrefsSave(() => {
              cm.setFlipColormap(Boolean(origMeta.flipColormap));
              cm.setColormapName(origMeta.colormapName);
            });
          }
        }
        setCScale(1);
        setCOffset(0);
      }
      setTemporalSigMask(sigMask);
      if (meta.sigPct !== null && meta.sigPct !== undefined) setSigPct(Number(meta.sigPct));
      if (meta.overlapWarning) {
        setBackendOverlapWarn(
          typeof meta.overlapWarning === "string"
            ? meta.overlapWarning
            : zh
              ? "时期 A 与时期 B 存在年份重叠"
              : "Epoch A and Epoch B overlap."
        );
      }
      if (meta.mkVarianceMethod) {
        setMkVarianceNote(String(meta.mkVarianceMethod));
      }
      const totalFilesCount = Number(
        meta.totalFiles ?? meta.totalCount ?? meta.sampledCount ?? multiFileInfo?.fileCount ?? 0
      );
      const effSampled =
        meta.effectiveSampledCount !== undefined && meta.effectiveSampledCount !== null
          ? Number(meta.effectiveSampledCount)
          : Number(meta.sampledCount ?? 0);
      const sampledStr =
        totalFilesCount > 0 && effSampled > 0 && effSampled < totalFilesCount
          ? `${effSampled}/${totalFilesCount}`
          : `${effSampled || meta.sampledCount}`;
      setTemporalMsg(
        zh
          ? `${meta.cached ? "命中缓存 · " : "流式完成 · "}${sampledStr} 步 · ${(meta.elapsedMs / 1000).toFixed(2)}s`
          : `${meta.cached ? "Cached · " : "Done · "}${sampledStr} steps · ${(meta.elapsedMs / 1000).toFixed(2)}s`
      );
      const tex = ArrayToTexture(
        { data: arrOut, shape: targetShape },
        { minVal: minV, maxVal: maxV },
        useF16Textures
      );
      if (tex) setMainTextures(tex);
      usePlotStore.setState({ animate: false, playingCollapsedDim: null });
      if (isResult3D) {
        useGlobalStore.getState().setRemapTexture(undefined);
        useGlobalStore.getState().setRemapBorders(undefined);
        usePlotStore.setState({
          nativeCRS: undefined,
          destCRS: undefined,
          zRange: [-1, 1],
          animProg: 0,
        });
        setPlotType("volume");
        setUseOrtho(false);
      } else {
        usePlotStore.getState().closeCrossSection();
        setPlotType("flat");
        setUseOrtho(true);
      }
      try {
        invalidate();
      } catch {}
    } catch (e: any) {
      if (e?.name === "AbortError") {
        setTemporalMsg(zh ? "已取消计算" : "Cancelled");
      } else {
        const errText = zh ? `计算失败：${e?.message ?? e}` : `Error: ${e?.message ?? e}`;
        setTemporalErr(errText);
        setTemporalMsg(errText);
        showToast(errText, "warn");
      }
    } finally {
      if (temporalAbortRef.current === abortCtrl) {
        temporalAbortRef.current = null;
        setBusyTemporal(false);
        setTemporalProgress(null);
      }
    }
  };

  const handleTemporalMode = (
    mode: TemporalMode,
    overrideOpts?: { deseasonalize?: boolean; trendMethod?: TrendMethod }
  ) => {
    if (mode === "epoch_diff") {
      setShowEpochPanel(true);
    }
    if (isMultiTimeMerged) {
      void handleMultiTemporalMode(mode, overrideOpts);
      return;
    }
    applyCombinedField(mode, overrideOpts);
  };

  // Instant GPU basin isolation + Sphere focus
  const handleSelectBasin = (basinId: number) => {
    setSelectedBasinId(basinId);
    const def = BASIN_BY_ID[basinId];
    if (def && plotType === "sphere") {
      const [dx, , dz] = lonToSphereDir(def.centerLon);
      const latRad = (def.centerLat * Math.PI) / 180;
      setCameraPreset([
        dx * Math.cos(latRad),
        Math.sin(latRad) * 0.65,
        dz * Math.cos(latRad),
      ]);
    }
    try {
      invalidate();
    } catch {}
  };

  // Deep-link selected basin/global into TimeSeriesDrawer or DepthProfileDrawer
  const dispatchBasinDeepLink = (eventName: "pelagic:open-timeseries" | "pelagic:open-depth-profile") => {
    window.dispatchEvent(
      new CustomEvent(eventName, {
        detail: {
          mode: selectedBasinId === 0 ? "global" : "basin",
          basinId: selectedBasinId,
          autoExtract: true,
        },
      })
    );
  };

  // Focus camera (Sphere / Flat / Volume) & depth/time layer on clicked QC outlier via unified setFocusLonLat
  const handleFocusOutlier = (o: { lat: number; lon: number; depthIdx?: number }) => {
    if (Number.isFinite(o.lat) && Number.isFinite(o.lon)) {
      usePlotStore.getState().setFocusLonLat({
        lon: o.lon,
        lat: o.lat,
        depthIdx: o.depthIdx,
      });
    }
    if (activeIs3D && o.depthIdx !== undefined && activeShape[0] > 1) {
      const nextProg = Math.max(0, Math.min(1, o.depthIdx / (activeShape[0] - 1)));
      setAnimProg(nextProg);
    }
    try {
      invalidate();
    } catch {}
  };

  // Draggable header handlers
  const onHeaderDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button")) return;
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: rect.left, oy: rect.top };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const onHeaderMove = (e: React.PointerEvent) => {
    if (!dragRef.current) return;
    const x = Math.max(
      8,
      Math.min(window.innerWidth - 140, dragRef.current.ox + (e.clientX - dragRef.current.sx))
    );
    const y = Math.max(
      8,
      Math.min(window.innerHeight - 80, dragRef.current.oy + (e.clientY - dragRef.current.sy))
    );
    setPanelPos({ x, y });
  };
  const onHeaderUp = () => {
    dragRef.current = null;
  };

  // Smooth resize handlers (368..700px width, 420px..88vh height)
  const onResizeDown = (dir: ResizeDir) => (e: React.PointerEvent) => {
    e.stopPropagation();
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    userResizedRef.current = true;
    resizeRef.current = { dir, sx: e.clientX, sy: e.clientY, ow: rect.width, oh: rect.height };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const onResizeMove = (e: React.PointerEvent) => {
    const r = resizeRef.current;
    if (!r) return;
    const dx = e.clientX - r.sx;
    const dy = e.clientY - r.sy;
    const maxW = Math.min(700, Math.max(368, window.innerWidth - 24));
    const maxH = Math.max(420, Math.floor(window.innerHeight * 0.88));
    setPanelSize((prev) => ({
      w: r.dir === "e" || r.dir === "se" ? Math.max(368, Math.min(maxW, Math.round(r.ow + dx))) : prev.w,
      h: r.dir === "s" || r.dir === "se" ? Math.max(420, Math.min(maxH, Math.round(r.oh + dy))) : prev.h,
    }));
  };
  const onResizeUp = () => {
    resizeRef.current = null;
  };

  // Histogram clipper math
  const origMin = valueScales.minVal;
  const origMax = valueScales.maxVal;
  const origSpan = origMax - origMin;
  const curSpan = cScale > 0 ? origSpan / cScale : origSpan;
  const curMin = origMin - cOffset * curSpan;
  const curMax = curMin + curSpan;

  const updateHistFromPointer = (e: React.PointerEvent, which: "min" | "max") => {
    if (!qcStats || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const histSpan = qcStats.histMax - qcStats.histMin;
    if (!Number.isFinite(histSpan) || histSpan <= 0) return;
    const minGap = histSpan * 0.01;
    const val = qcStats.histMin + frac * histSpan;
    const nMin = which === "min" ? Math.min(val, curMax - minGap) : curMin;
    const nMax = which === "max" ? Math.max(val, curMin + minGap) : curMax;
    if (nMax <= nMin) return;
    const nSpan = nMax - nMin;
    if (origSpan <= 0 || nSpan <= 0) return;
    setCScale(origSpan / nSpan);
    setCOffset(-(nMin - origMin) / nSpan);
  };

  // Strictly AFTER all React hooks
  if (!showOceanPanel) return null;

  const currentLayerDepthText = (() => {
    if (!activeIs3D) return `#${curLayerIdx + 1}`;
    if (activeZKind === "month") {
      return zh ? `${curLayerIdx + 1}月` : `Month ${curLayerIdx + 1}`;
    }
    if (activeZKind === "time") {
      const dec = decodedTimeZ?.[curLayerIdx];
      if (dec && dec.label && dec.label !== "NaN") return dec.label;
      if (qcZCoords && curLayerIdx < qcZCoords.length) {
        return `${fmtNum(qcZCoords[curLayerIdx], 1)}`;
      }
      return `#${curLayerIdx + 1}`;
    }
    if (qcZCoords && curLayerIdx < qcZCoords.length) {
      return `${Number(qcZCoords[curLayerIdx]).toFixed(1)} ${dimUnits[zIdx] || "m"}`.trim();
    }
    return `#${curLayerIdx + 1}`;
  })();

  return (
    <div
      ref={panelRef}
      style={{
        ...(panelPos ? { left: panelPos.x, top: panelPos.y } : { left: 68, top: 82 }),
        width: `min(${panelSize.w}px, calc(100vw - 24px))`,
        ...(panelSize.h
          ? { height: `${panelSize.h}px` }
          : { maxHeight: "min(84vh, calc(100vh - 168px))" }),
      }}
      className="fixed z-[62] flex flex-col rounded-2xl border border-border/70 bg-popover/90 backdrop-blur-2xl text-popover-foreground shadow-2xl overflow-hidden text-xs select-none transition-[width] duration-150"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Draggable header */}
      <div
        className="shrink-0 flex items-center justify-between px-3.5 py-2.5 border-b border-border/55 cursor-move bg-muted/25"
        onPointerDown={onHeaderDown}
        onPointerMove={onHeaderMove}
        onPointerUp={onHeaderUp}
        onPointerCancel={onHeaderUp}
      >
        <div className="flex items-center gap-2 min-w-0">
          <GripHorizontal className="size-3.5 text-muted-foreground/70 shrink-0" />
          <span className="font-semibold text-xs tracking-tight text-foreground">
            {zh ? "分析工作台" : "Analytics Workbench"}
          </span>
          {variable && (
            <span className="font-mono tabular-nums text-[10px] px-1.5 py-0.5 rounded-md bg-sky-500/12 border border-sky-500/25 text-sky-700 dark:text-sky-300 truncate max-w-[130px]">
              {variable}
            </span>
          )}
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6 rounded-full cursor-pointer shrink-0"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            setShowOceanPanel(false);
          }}
          aria-label={zh ? "关闭面板" : "Close panel"}
        >
          <RiCloseLargeLine className="size-3" />
        </Button>
      </div>

      {/* 4-Tab Segmented Navigation */}
      <div className="shrink-0 px-3.5 pt-2.5 pb-2 border-b border-border/45">
        <div role="tablist" className="grid grid-cols-4 gap-1 rounded-xl bg-muted/60 p-0.5">
          {([
            ["basins", zh ? "区域" : "Region"],
            ["vertical", zh ? "垂向" : "Vertical"],
            ["temporal", zh ? "时空" : "Temporal"],
            ["qc", zh ? "质检" : "QC"],
          ] as const).map(([key, label]) => {
            const selected = activeTab === key;
            return (
              <button
                key={key}
                role="tab"
                aria-selected={selected}
                data-tab={key}
                type="button"
                onClick={() => setOceanPanelTab(key)}
                className={`h-7 rounded-lg text-[11px] font-medium cursor-pointer transition-all ${
                  selected
                    ? key === "vertical"
                      ? "bg-background text-emerald-700 dark:text-emerald-300 shadow-sm font-semibold"
                      : "bg-background text-sky-700 dark:text-sky-300 shadow-sm font-semibold"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Shared Derived-Field Banner (pinned cleanly when any derived field is active) */}
      {analysisMode && (
        <div className="shrink-0 mx-3.5 mt-2.5 flex items-center gap-1.5 rounded-xl border border-sky-500/35 bg-sky-500/10 px-2.5 py-1.5">
          <span className="h-2 w-2 rounded-full bg-sky-500 shrink-0" />
          <span
            title={analysisInfo?.operation ?? temporalMode}
            className="flex-1 min-w-0 truncate text-[10.5px] font-medium text-sky-800 dark:text-sky-200"
          >
            {analysisInfo?.operation ?? temporalMode}
          </span>
          {!isNonSpatialAnalysis && (
            <button
              type="button"
              disabled={exportBusy}
              onClick={() => void handleExportDerivedNc()}
              className="h-6 px-2 rounded-md border border-sky-500/35 bg-background/80 hover:bg-background text-[10px] font-medium text-sky-700 dark:text-sky-300 cursor-pointer inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
            >
              {exportBusy ? <Loader2 className="size-3 animate-spin" /> : <Download className="size-3" />}
              <span>{zh ? "导出 .nc" : "Export .nc"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleRestoreOriginalField}
            className="h-6 px-2 rounded-md border border-border/60 bg-background/80 hover:bg-muted text-[10px] font-medium text-foreground cursor-pointer inline-flex items-center gap-1 shrink-0"
          >
            <RotateCcw className="size-3" />
            <span>{zh ? "恢复原始场" : "Restore"}</span>
          </button>
        </div>
      )}

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
        {/* TAB 1: UNIFIED REGION (Ocean Basins + Marginal Seas / Region Box) */}
        {activeTab === "basins" && (
          <div className="space-y-3">
            <div className="rounded-xl border border-border/60 bg-muted/25 p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <span>{zh ? "大洋海盆" : "Ocean Basins"}</span>
                  <InfoTip
                    content={
                      zh
                        ? "基于 Fay & McKinley (2014) 大洋生物区，沿赤道细分为南北太平洋与南北大西洋，实现毫秒级 GPU 海盆隔离。"
                        : "Fay & McKinley (2014) ocean biomes split along the equator for instant GPU basin isolation."
                    }
                  />
                </span>
                {selectedBasinId !== 0 && (
                  <button
                    type="button"
                    onClick={() => handleSelectBasin(0)}
                    className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-300 hover:underline cursor-pointer text-[10.5px] font-medium"
                  >
                    <RotateCcw className="size-3" />
                    {zh ? "重置全球" : "Global"}
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                {OCEAN_BASINS.map((b) => {
                  const active = selectedBasinId === b.id;
                  const label = zh ? b.shortZh : b.nameEn;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      title={label}
                      onClick={() => handleSelectBasin(b.id)}
                      className={`h-8 px-2.5 rounded-xl border text-[11px] font-medium cursor-pointer transition-all flex items-center justify-start gap-2 whitespace-nowrap ${
                        active
                          ? "border-sky-500 bg-sky-600 text-white shadow-sm ring-2 ring-sky-500/25 font-semibold"
                          : "border-border/65 bg-background/70 hover:bg-muted/80 hover:border-border text-foreground"
                      }`}
                    >
                      <span
                        className="w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: active ? "#ffffff" : b.color }}
                      />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>

              {/* Clean 1-click deep-links to TimeSeries & DepthProfile */}
              <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!variable || !toolCap.hasTimeSeries}
                  onClick={() => dispatchBasinDeepLink("pelagic:open-timeseries")}
                  className="h-7 text-[10.5px] px-2 border border-sky-500/30 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 cursor-pointer"
                >
                  <TrendingUp className="size-3 mr-1 shrink-0" />
                  <span className="truncate">{zh ? "时间序列对比" : "Time Series Compare"}</span>
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!variable || !toolCap.hasDepthProfile}
                  onClick={() => dispatchBasinDeepLink("pelagic:open-depth-profile")}
                  className="h-7 text-[10.5px] px-2 border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 cursor-pointer"
                >
                  <DepthProfileIcon className="size-3.5 mr-1 shrink-0" />
                  <span className="truncate">{zh ? "深度廓线对比" : "Depth Profile Compare"}</span>
                </Button>
              </div>
            </div>

            <div className="border-t border-border/55" />

            <RegionBoxTab />
          </div>
        )}

        {/* TAB 2: VERTICAL DIAGNOSTICS */}
        {activeTab === "vertical" && (
          <VerticalDiagTab
            onApplyDerivedField={handleApplyVerticalField}
            onRestoreOriginal={handleRestoreOriginalField}
            onExportDerivedNc={handleExportDerivedNc}
            exportBusy={exportBusy}
            onChartPresenceChange={setHasVertical2DChart}
            showInlineActionStrip={false}
          />
        )}

        {/* TAB 3: TEMPORAL STATS + HOVMÖLLER */}
        {activeTab === "temporal" && (
          <div className="space-y-3">
            {!seriesCap.canPlotTimeSeries && !isMultiTimeMerged ? (
              <div className="rounded-xl border border-dashed border-border/70 bg-muted/25 py-6 px-3 text-center text-muted-foreground text-xs inline-flex items-center justify-center gap-1.5 w-full">
                <span>{zh ? "当前变量无多期时间维" : "No Multi-Step Time Axis"}</span>
                <InfoTip
                  content={
                    seriesCap.seriesKind === "profile"
                      ? zh
                        ? "当前变量为单期深度三维场；气候态、距平、时期差值与趋势分析需时间步 ≥ 2。"
                        : "Single-step 3D depth field. Temporal analytics require ≥ 2 timesteps."
                      : zh
                        ? `仅含 ${seriesCap.timeDimLength ?? seriesCap.zLength} 个时间步，无法计算时空统计。`
                        : `Only ${seriesCap.timeDimLength ?? seriesCap.zLength} step available.`
                  }
                />
              </div>
            ) : (
              <div className="rounded-xl border border-border/60 bg-muted/25 p-3 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-foreground inline-flex items-center gap-1.5">
                    <span>{zh ? "时空场统计与显著性检验" : "Temporal Field & Significance"}</span>
                    <InfoTip
                      content={
                        zh
                          ? "支持自定义基准期距平、两时期 Welch t 检验差值，以及去季节循环 OLS / AR(1) 有效自由度 / Theil-Sen + Mann-Kendall 趋势分析。"
                          : "Supports custom baseline anomaly, two-epoch Welch t-test diff, and deseasonalized OLS / AR(1) / Theil-Sen + Mann-Kendall trends."
                      }
                    />
                  </span>
                </div>

                {/* Multi-file streaming controls */}
                {isMultiTimeMerged && (
                  <div className="rounded-xl border border-sky-500/25 bg-sky-500/10 p-2.5 space-y-2">
                    <div className="flex items-center justify-between text-[10.5px]">
                      <span className="inline-flex items-center gap-1 font-medium text-sky-700 dark:text-sky-300">
                        <Files className="size-3.5" />
                        {zh
                          ? `多文件流式 · ${multiFileInfo!.fileCount} 文件 (${multiFileInfo?.yearMin ?? ""}–${multiFileInfo?.yearMax ?? ""})`
                          : `Streaming · ${multiFileInfo!.fileCount} files (${multiFileInfo?.yearMin ?? ""}–${multiFileInfo?.yearMax ?? ""})`}
                      </span>
                      <span className="px-1.5 py-0 rounded bg-background/75 border border-border/60 text-[9.5px] font-mono text-muted-foreground">
                        {isAnnualCadence
                          ? zh
                            ? "逐年"
                            : "Annual"
                          : multiFileInfo?.cadence === "daily"
                            ? zh
                              ? "逐日"
                              : "Daily"
                            : zh
                              ? "逐月"
                              : "Monthly"}
                      </span>
                    </div>
                    <div className={`grid gap-1.5 text-[10px] ${isAnnualCadence ? "grid-cols-3" : "grid-cols-4"}`}>
                      <label className="flex flex-col gap-0.5">
                        <span className="text-muted-foreground">{zh ? "起始年" : "Start"}</span>
                        <input
                          type="number"
                          value={mfYearStart}
                          min={multiFileInfo?.yearMin ?? 1800}
                          max={mfYearEnd}
                          onChange={(e) => setMfYearStart(Number(e.target.value))}
                          className="h-6 rounded border border-border bg-background px-1 font-mono tabular-nums"
                        />
                      </label>
                      <label className="flex flex-col gap-0.5">
                        <span className="text-muted-foreground">{zh ? "结束年" : "End"}</span>
                        <input
                          type="number"
                          value={mfYearEnd}
                          min={mfYearStart}
                          max={multiFileInfo?.yearMax ?? 2100}
                          onChange={(e) => setMfYearEnd(Number(e.target.value))}
                          className="h-6 rounded border border-border bg-background px-1 font-mono tabular-nums"
                        />
                      </label>
                      {!(SEASONAL_FULL_CADENCE_MODES.has(temporalMode) && !isAnnualCadence) ? (
                        <label className="flex flex-col gap-0.5">
                          <span className="text-muted-foreground">{zh ? "步长" : "Stride"}</span>
                          <select
                            value={mfStride}
                            onChange={(e) => setMfStride(Number(e.target.value))}
                            className="h-6 rounded border border-border bg-background px-1 font-mono"
                          >
                            {isAnnualCadence ? (
                              <>
                                <option value={1}>{zh ? "1年" : "1yr"}</option>
                                <option value={2}>{zh ? "2年" : "2yr"}</option>
                                <option value={5}>{zh ? "5年" : "5yr"}</option>
                              </>
                            ) : (
                              <>
                                <option value={1}>1m</option>
                                <option value={3}>3m</option>
                                <option value={6}>6m</option>
                                <option value={12}>12m</option>
                              </>
                            )}
                          </select>
                        </label>
                      ) : (
                        <div className="flex flex-col gap-0.5">
                          <span className="text-muted-foreground">{zh ? "步长" : "Stride"}</span>
                          <span
                            title={
                              zh
                                ? "季节均值、月气候态与去季节距平自动锁定步长为 1（全月采样），防止遗漏季节月份"
                                : "Seasonal, climatology, and anomaly modes lock stride = 1 so no calendar months are dropped."
                            }
                            className="h-6 rounded border border-border/60 bg-muted/50 px-1.5 font-mono text-muted-foreground inline-flex items-center"
                          >
                            {zh ? "1m(全月)" : "1m (all)"}
                          </span>
                        </div>
                      )}
                      {!isAnnualCadence && (
                        <label className="flex flex-col gap-0.5">
                          <span className="text-muted-foreground">{zh ? "气候态月" : "Month"}</span>
                          <select
                            value={mfMonth}
                            onChange={(e) => setMfMonth(Number(e.target.value))}
                            className="h-6 rounded border border-border bg-background px-1 font-mono"
                          >
                            {Array.from({ length: 12 }, (_, m) => (
                              <option key={m + 1} value={m + 1}>
                                {m + 1}
                                {zh ? "月" : ""}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>

                    {isDepth && fullZArray && fullZArray.length > 0 && (
                      <div className="space-y-1 text-[10px]">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-muted-foreground">{zh ? "计算深度" : "Depth"}</span>
                          {fullZArray.length > 1 && (
                            <div className="inline-flex rounded-md bg-background/75 border border-border/70 p-0.5 text-[9.5px]">
                              <button
                                type="button"
                                onClick={() => setMfDepthScope("single")}
                                className={`px-1.5 py-0.5 rounded cursor-pointer ${
                                  mfDepthScope === "single"
                                    ? "bg-sky-600 text-white font-medium"
                                    : "text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                {zh ? "单层 2D" : "Single 2D"}
                              </button>
                              <button
                                type="button"
                                onClick={() => setMfDepthScope("range")}
                                className={`px-1.5 py-0.5 rounded cursor-pointer ${
                                  mfDepthScope === "range"
                                    ? "bg-sky-600 text-white font-medium"
                                    : "text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                {zh ? "范围 3D" : "Range 3D"}
                              </button>
                            </div>
                          )}
                        </div>
                        {mfDepthScope === "single" || fullZArray.length <= 1 ? (
                          <select
                            value={mfDepthIdx}
                            onChange={(e) => setMfDepthIdx(Number(e.target.value))}
                            className="h-6 w-full rounded border border-border bg-background px-1.5 font-mono tabular-nums"
                          >
                            {Array.from(fullZArray).map((zv, zi) => (
                              <option key={zi} value={zi}>
                                #{zi + 1} · {Number(zv).toFixed(1)} {dimUnits[zIdx] || "m"}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <div className="grid grid-cols-2 gap-1.5">
                            <select
                              value={mfDepthStart}
                              onChange={(e) => {
                                const v = Number(e.target.value);
                                setMfDepthStart(v);
                                if (v > mfDepthEnd) setMfDepthEnd(v);
                              }}
                              className="h-6 rounded border border-border bg-background px-1 font-mono tabular-nums"
                            >
                              {Array.from(fullZArray).map((zv, zi) => (
                                <option key={zi} value={zi}>
                                  #{zi + 1} · {Number(zv).toFixed(1)}
                                </option>
                              ))}
                            </select>
                            <select
                              value={mfDepthEnd}
                              onChange={(e) => {
                                const v = Number(e.target.value);
                                setMfDepthEnd(v);
                                if (v < mfDepthStart) setMfDepthStart(v);
                              }}
                              className="h-6 rounded border border-border bg-background px-1 font-mono tabular-nums"
                            >
                              {Array.from(fullZArray).map((zv, zi) => (
                                <option key={zi} value={zi}>
                                  #{zi + 1} · {Number(zv).toFixed(1)}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Temporal Mode Grid */}
                <div className="grid grid-cols-3 gap-1.5">
                  {([
                    ["raw", zh ? "原始场" : "Raw", true, ""],
                    [
                      "climatology",
                      zh ? "月气候态" : "Climatology",
                      isMultiTimeMerged ? !isAnnualCadence : seriesCap.canComputeClimatology,
                      isAnnualCadence ? (zh ? "逐年数据不含月分辨率" : "Annual cadence lacks months") : "",
                    ],
                    [
                      "anomaly",
                      zh ? "去季节距平" : "Anomaly",
                      isMultiTimeMerged || seriesCap.canComputeClimatology,
                      "",
                    ],
                    [
                      "detrended",
                      zh ? "去趋势残差" : "Detrended",
                      isMultiTimeMerged || seriesCap.canComputeClimatology,
                      "",
                    ],
                    [
                      "annual",
                      zh ? "多年平均" : "Annual Mean",
                      isMultiTimeMerged || seriesCap.canComputeAnnualMean,
                      "",
                    ],
                    [
                      "djf",
                      zh ? "DJF 冬季" : "DJF Winter",
                      isMultiTimeMerged ? !isAnnualCadence : seriesCap.canComputeClimatology,
                      "",
                    ],
                    [
                      "mam",
                      zh ? "MAM 春季" : "MAM Spring",
                      isMultiTimeMerged ? !isAnnualCadence : seriesCap.canComputeClimatology,
                      "",
                    ],
                    [
                      "jja",
                      zh ? "JJA 夏季" : "JJA Summer",
                      isMultiTimeMerged ? !isAnnualCadence : seriesCap.canComputeClimatology,
                      "",
                    ],
                    [
                      "son",
                      zh ? "SON 秋季" : "SON Autumn",
                      isMultiTimeMerged ? !isAnnualCadence : seriesCap.canComputeClimatology,
                      "",
                    ],
                    [
                      "trend",
                      zh ? "线性趋势/10yr" : "Trend /10yr",
                      isMultiTimeMerged || seriesCap.canComputeTrend,
                      "",
                    ],
                    [
                      "epoch_diff",
                      zh ? "时期对比 (B−A)" : "Epoch Diff",
                      isMultiTimeMerged || seriesCap.canComputeAnnualMean,
                      "",
                    ],
                  ] as [TemporalMode, string, boolean, string][]).map(([m, label, enabled, tip]) => (
                    <button
                      key={m}
                      type="button"
                      disabled={busyTemporal || !enabled}
                      title={!enabled && tip ? tip : undefined}
                      onClick={() => {
                        if (m === "epoch_diff") {
                          setShowEpochPanel(true);
                          handleTemporalMode("epoch_diff");
                        } else {
                          handleTemporalMode(m);
                        }
                      }}
                      className={`h-8 rounded-lg border text-[10.5px] font-medium cursor-pointer transition-all disabled:opacity-40 disabled:cursor-not-allowed px-1 ${
                        temporalMode === m
                          ? m === "trend" || m === "epoch_diff"
                            ? "border-orange-500 bg-orange-600 text-white shadow-sm font-semibold"
                            : "border-sky-500 bg-sky-600 text-white shadow-sm font-semibold"
                          : "border-border/65 bg-background/70 hover:bg-muted text-foreground"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {/* Custom Baseline Period + Multi-file Anomaly Target Strip */}
                <div className="rounded-lg border border-border/55 bg-background/55 px-2.5 py-1.5 space-y-1.5">
                  {isMultiTimeMerged && (
                    <div className="flex items-center justify-between gap-2 text-[10px]">
                      <span className="text-muted-foreground">
                        {zh ? "距平目标" : "Anomaly Target"}
                      </span>
                      <div className="inline-flex rounded-md bg-muted/70 p-0.5 border border-border/50 text-[9.5px]">
                        <button
                          type="button"
                          onClick={() => {
                            setAnomalyTargetMode("period");
                            if (!useCustomBaseline) setUseCustomBaseline(true);
                          }}
                          className={`px-1.5 py-0.5 rounded cursor-pointer transition-colors ${
                            anomalyTargetMode === "period"
                              ? "bg-background text-sky-700 dark:text-sky-300 font-semibold shadow-xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {zh ? "目标时段均值" : "Target Period"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setAnomalyTargetMode("step")}
                          className={`px-1.5 py-0.5 rounded cursor-pointer transition-colors ${
                            anomalyTargetMode === "step"
                              ? "bg-background text-sky-700 dark:text-sky-300 font-semibold shadow-xs"
                              : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {zh ? "当前时间步" : "Current Step"}
                        </button>
                      </div>
                    </div>
                  )}
                  {isMultiTimeMerged &&
                    anomalyTargetMode === "period" &&
                    (!useCustomBaseline || (baselineStart === mfYearStart && baselineEnd === mfYearEnd)) && (
                      <div
                        role="alert"
                        className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[10px] leading-snug text-amber-800 dark:text-amber-200"
                      >
                        {zh
                          ? "目标时段与基准期完全一致，距平将恒为 0。请设置不同的独立基准期或切换至「当前时间步」。"
                          : "Target period equals baseline period (anomaly would be identically 0). Set a distinct custom baseline or switch to Current Step."}
                      </div>
                    )}
                  <label className="flex items-center justify-between text-[10.5px] cursor-pointer">
                    <span className="text-foreground font-medium">
                      {zh ? "使用独立基准期（气候态 / 距平）" : "Custom Baseline Period (Anomaly / Clim)"}
                    </span>
                    <input
                      type="checkbox"
                      checked={useCustomBaseline}
                      onChange={(e) => setUseCustomBaseline(e.target.checked)}
                      className="accent-sky-600 cursor-pointer"
                    />
                  </label>
                  {useCustomBaseline && (
                    <div className="flex items-center gap-1.5 text-[10px]">
                      <input
                        type="number"
                        value={baselineStart}
                        onChange={(e) => setBaselineStart(Number(e.target.value))}
                        aria-label={zh ? "基准起始年" : "Baseline Start Year"}
                        className="w-20 h-6 rounded border border-input bg-background px-1.5 font-mono tabular-nums"
                      />
                      <span className="text-muted-foreground">–</span>
                      <input
                        type="number"
                        value={baselineEnd}
                        onChange={(e) => setBaselineEnd(Number(e.target.value))}
                        aria-label={zh ? "基准结束年" : "Baseline End Year"}
                        className="w-20 h-6 rounded border border-input bg-background px-1.5 font-mono tabular-nums"
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyTemporal}
                        onClick={() =>
                          handleTemporalMode(
                            temporalMode === "climatology" ? "climatology" : "anomaly"
                          )
                        }
                        className="h-6 px-2 text-[10px] ml-auto cursor-pointer"
                      >
                        {zh ? "应用距平" : "Apply"}
                      </Button>
                    </div>
                  )}
                </div>

                {/* Two-Epoch Diff Controls (Period B - Period A + Welch t-test) */}
                {(showEpochPanel || temporalMode === "epoch_diff") && (
                  <div className="rounded-lg border border-orange-500/35 bg-orange-500/[0.07] p-2.5 space-y-2">
                    <div className="flex items-center justify-between text-[10.5px]">
                      <span className="font-semibold text-orange-700 dark:text-orange-300">
                        {zh ? "两时期差值 (时期 B − 时期 A · Welch t)" : "Two-Epoch Diff (B − A · Welch t)"}
                      </span>
                    </div>
                    <div className="space-y-1.5 text-[10px]">
                      <div className="flex items-center gap-1.5">
                        <span className="w-12 text-muted-foreground shrink-0">
                          {zh ? "时期 A" : "Epoch A"}
                        </span>
                        <input
                          type="number"
                          value={epochAStart}
                          onChange={(e) => setEpochAStart(Number(e.target.value))}
                          className="flex-1 h-6 rounded border border-input bg-background px-1.5 font-mono tabular-nums"
                        />
                        <span className="text-muted-foreground">–</span>
                        <input
                          type="number"
                          value={epochAEnd}
                          onChange={(e) => setEpochAEnd(Number(e.target.value))}
                          className="flex-1 h-6 rounded border border-input bg-background px-1.5 font-mono tabular-nums"
                        />
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="w-12 text-muted-foreground shrink-0">
                          {zh ? "时期 B" : "Epoch B"}
                        </span>
                        <input
                          type="number"
                          value={epochBStart}
                          onChange={(e) => setEpochBStart(Number(e.target.value))}
                          className="flex-1 h-6 rounded border border-input bg-background px-1.5 font-mono tabular-nums"
                        />
                        <span className="text-muted-foreground">–</span>
                        <input
                          type="number"
                          value={epochBEnd}
                          onChange={(e) => setEpochBEnd(Number(e.target.value))}
                          className="flex-1 h-6 rounded border border-input bg-background px-1.5 font-mono tabular-nums"
                        />
                      </div>
                    </div>
                    {!epochValidation.valid && epochValidation.error && (
                      <div className="flex items-center gap-1.5 rounded-md border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-[10px] text-rose-700 dark:text-rose-300">
                        <AlertTriangle className="size-3 shrink-0" />
                        <span>{epochValidation.error}</span>
                      </div>
                    )}
                    {(epochValidation.overlaps || backendOverlapWarn) && epochValidation.valid && (
                      <div className="flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-[10px] text-amber-800 dark:text-amber-300">
                        <AlertTriangle className="size-3 shrink-0" />
                        <span>
                          {backendOverlapWarn ??
                            (zh
                              ? "注意：时期 A 与时期 B 存在年份重叠，Welch 独立样本 t 检验显著性仅供参考"
                              : "Warning: Epoch A and Epoch B overlap, violating Welch independent-sample assumptions.")}
                        </span>
                      </div>
                    )}
                    <Button
                      size="sm"
                      variant="default"
                      disabled={busyTemporal || !epochValidation.valid}
                      onClick={() => handleTemporalMode("epoch_diff")}
                      className="w-full h-7 text-[10.5px] cursor-pointer bg-orange-600 hover:bg-orange-700 text-white disabled:opacity-45"
                    >
                      {zh ? "计算时期差 (B − A)" : "Compute Epoch Diff (B − A)"}
                    </Button>
                  </div>
                )}

                {/* Robust Trend Options Strip (Deseasonalized + OLS / AR(1) / Theil-Sen) */}
                <div className="rounded-lg border border-border/55 bg-background/55 p-2 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-[10.5px]">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer text-foreground font-medium">
                      <input
                        type="checkbox"
                        checked={deseasonalizeTrend}
                        onChange={(e) => {
                          const v = e.target.checked;
                          setDeseasonalizeTrend(v);
                          if (temporalMode === "trend" && !isMultiTimeMerged) {
                            handleTemporalMode("trend", { deseasonalize: v });
                          }
                        }}
                        className="accent-orange-600 cursor-pointer"
                      />
                      <span>{zh ? "趋势去季节循环" : "Deseasonalize Trend"}</span>
                    </label>
                    <div className="inline-flex items-center gap-1">
                      <div className="inline-flex rounded-md bg-muted/70 p-0.5 border border-border/50 text-[9.5px] font-mono">
                        {([
                          ["ols", "OLS", zh ? "普通最小二乘线性趋势与 t 检验" : "Ordinary Least Squares trend + Student-t test"],
                          ["ols_ar1", "AR(1)", zh ? "Santer et al. (2000) 残差 AR(1) 有效自由度校正" : "Santer et al. (2000) AR(1) effective DOF correction"],
                          [
                            "theil_sen",
                            "Theil-Sen",
                            zh
                              ? "Theil-Sen 中位斜率 + Mann-Kendall 检验；去季节模式采用 Hirsch-Slack-Smith (1982) 独立月份方差近似"
                              : "Theil-Sen median slope + Mann-Kendall test; deseasonalized mode uses independent-month Seasonal MK variance approximation.",
                          ],
                        ] as const).map(([method, lbl, tip]) => (
                          <button
                            key={method}
                            type="button"
                            title={tip}
                            onClick={() => {
                              setTrendMethod(method);
                              if (temporalMode === "trend" && !isMultiTimeMerged) {
                                handleTemporalMode("trend", { trendMethod: method });
                              }
                            }}
                            className={`px-1.5 py-0.5 rounded cursor-pointer transition-colors ${
                              trendMethod === method
                                ? "bg-background text-orange-700 dark:text-orange-300 font-semibold shadow-xs"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                      {trendMethod === "theil_sen" && (
                        <InfoTip
                          content={
                            mkVarianceNote
                              ? `${mkVarianceNote}`
                              : zh
                                ? "Theil-Sen 抗离群值中位斜率 + Mann-Kendall 检验。去季节模式采用 Hirsch-Slack-Smith (1982) 独立月份方差近似（未计跨月自相关），大规模多文件将均匀子采样并如实报告有效步数。"
                                : "Outlier-resistant Theil-Sen median slope + Mann-Kendall test. Deseasonalized mode uses Hirsch-Slack-Smith (1982) independent-month variance approximation (no cross-month covariance)."
                          }
                        />
                      )}
                    </div>
                  </div>
                </div>

                {/* Significance Stippling Switch + Progress / Export Strip */}
                <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] pt-0.5">
                  <div className="flex items-center gap-1.5">
                    {temporalSigMask && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowSignificanceStippling(!showSignificanceStippling);
                          try {
                            invalidate();
                          } catch {}
                        }}
                        className={`h-6.5 px-2 rounded-lg border text-[10px] font-medium cursor-pointer inline-flex items-center gap-1 transition-colors ${
                          showSignificanceStippling
                            ? "border-orange-500/55 bg-orange-500/15 text-orange-700 dark:text-orange-300"
                            : "border-border/60 bg-background/70 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <Sparkles className="size-3" />
                        <span>{zh ? "p < 0.05 打点" : "p < 0.05 Stippling"}</span>
                      </button>
                    )}
                    {sigPct !== null && (
                      <span className="px-1.5 py-0.5 rounded-md bg-orange-500/15 text-orange-700 dark:text-orange-300 font-mono tabular-nums text-[10px]">
                        {sigPct.toFixed(1)}% {zh ? "显著" : "sig"}
                      </span>
                    )}
                  </div>

                  {busyTemporal ? (
                    <span className="inline-flex items-center gap-1.5 text-sky-700 dark:text-sky-300">
                      <Loader2 className="size-3 animate-spin" />
                      <span className="font-mono tabular-nums text-[10px]">
                        {temporalProgress && temporalProgress.total > 0
                          ? `${temporalProgress.done}/${temporalProgress.total} · ${temporalProgress.pct}%`
                          : zh
                            ? "计算中…"
                            : "Running…"}
                      </span>
                      <button
                        type="button"
                        onClick={() => temporalAbortRef.current?.abort()}
                        className="px-1.5 py-0.5 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-700 dark:text-rose-300 text-[10px] font-medium cursor-pointer"
                      >
                        {zh ? "取消" : "Cancel"}
                      </button>
                    </span>
                  ) : analysisMode && !isNonSpatialAnalysis ? (
                    <button
                      type="button"
                      disabled={exportBusy}
                      onClick={() => void handleExportDerivedNc()}
                      className="h-6.5 px-2 rounded-lg border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 text-[10px] font-medium cursor-pointer inline-flex items-center gap-1"
                    >
                      {exportBusy ? <Loader2 className="size-3 animate-spin" /> : <Download className="size-3" />}
                      <span>{zh ? "导出分析结果 .nc" : "Export Derived .nc"}</span>
                    </button>
                  ) : null}
                </div>

                {temporalMsg && !temporalErr && !busyTemporal && (
                  <div className="text-[10px] font-mono text-muted-foreground truncate">
                    {temporalMsg}
                  </div>
                )}

                {temporalErr && (
                  <div className="flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[10.5px] text-rose-700 dark:text-rose-300">
                    <AlertTriangle className="size-3.5 shrink-0" />
                    <span>{temporalErr}</span>
                  </div>
                )}

                {busyTemporal && (
                  <div className="space-y-1">
                    <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-sky-500 to-cyan-400 transition-all duration-200"
                        style={{ width: `${Math.max(4, Math.min(100, temporalProgress?.pct ?? 0))}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[9.5px] font-mono tabular-nums text-muted-foreground">
                      <span className="truncate">
                        {temporalProgress?.currentLabel
                          ? `${zh ? "正在读取" : "Reading"} ${temporalProgress.currentLabel}`
                          : zh
                            ? "正在初始化流式任务…"
                            : "Initializing stream…"}
                      </span>
                      {temporalProgress?.etaMs && temporalProgress.etaMs > 0 ? (
                        <span className="shrink-0 ml-2">
                          {zh ? "剩余约" : "ETA"} {(temporalProgress.etaMs / 1000).toFixed(0)}s
                        </span>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="border-t border-border/55" />

            {/* Embedded Hovmöller Diagram Card */}
            <HovmollerPanel
              yearStart={mfYearStart}
              yearEnd={mfYearEnd}
              stride={mfStride}
              onChartPresenceChange={setHasHovmollerChart}
            />
          </div>
        )}

        {/* TAB 4: QUALITY CONTROL (Layer-Scoped + Outlier Locator) */}
        {activeTab === "qc" && (
          <div className="space-y-3">
            {/* Scope Toggle (only shown when 3D) */}
            {activeIs3D && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-border/60 bg-muted/25 px-3 py-2">
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold text-foreground">
                    {zh ? "质检统计范围" : "QC Scope"}
                  </div>
                  <div className="text-[10px] font-mono tabular-nums text-muted-foreground truncate">
                    {qcScope === "current_layer"
                      ? zh
                        ? `当前层 · ${currentLayerDepthText}`
                        : `Layer · ${currentLayerDepthText}`
                      : zh
                        ? `全部 ${activeShape[0]} 层三维体积`
                        : `Full ${activeShape[0]}-layer 3D volume`}
                  </div>
                </div>
                <div className="inline-flex rounded-lg bg-muted/70 p-0.5 border border-border/55 shrink-0 text-[10.5px]">
                    <button
                      type="button"
                      onClick={() => setQcScope("current_layer")}
                      className={`px-2 py-1 rounded-md cursor-pointer transition-colors ${
                        qcScope === "current_layer"
                          ? "bg-background text-sky-700 dark:text-sky-300 font-semibold shadow-xs"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {activeZKind === "depth"
                        ? zh
                          ? "仅当前深度层"
                          : "Current Depth"
                        : activeZKind === "month"
                          ? zh
                            ? "仅当前月份"
                            : "Current Month"
                          : zh
                            ? "仅当前时间步"
                            : "Current Time"}
                    </button>
                  <button
                    type="button"
                    onClick={() => setQcScope("full_3d")}
                    className={`px-2 py-1 rounded-md cursor-pointer transition-colors ${
                      qcScope === "full_3d"
                        ? "bg-background text-sky-700 dark:text-sky-300 font-semibold shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {zh ? "全 3D 体积" : "Full 3D Volume"}
                  </button>
                </div>
              </div>
            )}

            {qcStats ? (
              <>
                {/* 8-KPI Cards */}
                <div className="grid grid-cols-4 gap-1.5 font-mono tabular-nums text-[10.5px]">
                  {[
                    [zh ? "最小" : "Min", fmtNum(convActive(qcStats.min * sf))],
                    [zh ? "最大" : "Max", fmtNum(convActive(qcStats.max * sf))],
                    [zh ? "均值" : "Mean", fmtNum(convActive(qcStats.mean * sf))],
                    [zh ? "标准差" : "Std", fmtNum(convActiveDelta(qcStats.std * sf))],
                    ["P1", fmtNum(convActive(qcStats.p1 * sf))],
                    ["P5", fmtNum(convActive(qcStats.p5 * sf))],
                    ["P95", fmtNum(convActive(qcStats.p95 * sf))],
                    ["P99", fmtNum(convActive(qcStats.p99 * sf))],
                  ].map(([k, v]) => (
                    <div
                      key={k}
                      className="rounded-xl border border-border/60 bg-muted/30 px-2 py-1.5"
                    >
                      <div className="text-[9.5px] text-muted-foreground">{k}</div>
                      <div className="font-semibold text-foreground mt-0.5 truncate">{v}</div>
                    </div>
                  ))}
                </div>

                {/* Valid / NaN / Outlier Summary Strip */}
                <div className="flex items-center justify-between text-[10.5px] font-mono tabular-nums text-muted-foreground px-0.5">
                  <span>
                    {zh
                      ? `有效 ${(100 - qcStats.nanPct).toFixed(1)}%`
                      : `Valid ${(100 - qcStats.nanPct).toFixed(1)}%`}
                    {selectedBasinId !== 0 && (
                      <span className="ml-1.5 text-sky-700 dark:text-sky-300">
                        · {zh ? BASIN_BY_ID[selectedBasinId]?.shortZh : BASIN_BY_ID[selectedBasinId]?.nameEn}
                      </span>
                    )}
                  </span>
                  <span className="flex items-center gap-2">
                    {qcStats.outlierCount > 0 && (
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-500/15 text-amber-700 dark:text-amber-400 text-[10px]">
                        <AlertTriangle className="size-3" />
                        {zh
                          ? `离群 ${qcStats.outlierCount.toLocaleString()}`
                          : `${qcStats.outlierCount.toLocaleString()} outliers`}
                      </span>
                    )}
                    <span>NaN {qcStats.nanPct.toFixed(1)}%</span>
                  </span>
                </div>

                {/* Interactive Draggable Histogram Clippers */}
                <div className="rounded-xl border border-border/60 bg-muted/25 p-2.5 space-y-1.5">
                  <div className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                    <span className="inline-flex items-center gap-1 font-medium text-foreground">
                      {zh ? "分布直方图（拖动裁剪色标）" : "Distribution (Drag to Clip)"}
                      <InfoTip
                        content={
                          zh
                            ? "拖动蓝线（下限）或橙线（上限）可实时裁剪主图色标区间。"
                            : "Drag blue (min) or orange (max) handles to clip colorbar range live."
                        }
                      />
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setCScale(1);
                        setCOffset(0);
                      }}
                      className="text-sky-700 dark:text-sky-300 hover:underline cursor-pointer text-[10.5px]"
                    >
                      {zh ? "复位" : "Reset"}
                    </button>
                  </div>
                  {(() => {
                    const maxC = Math.max(1, ...qcStats.histCounts);
                    const span = qcStats.histMax - qcStats.histMin || 1;
                    const rawXMin = Math.max(
                      0,
                      Math.min(100, ((curMin - qcStats.histMin) / span) * 100)
                    );
                    const rawXMax = Math.max(
                      0,
                      Math.min(100, ((curMax - qcStats.histMin) / span) * 100)
                    );
                    const xMin = Math.min(rawXMin, Math.max(0, rawXMax - 0.8));
                    const xMax = Math.max(rawXMax, Math.min(100, xMin + 0.8));
                    const minHandleX = Math.max(0, Math.min(94.2, xMin - 1.4));
                    const maxHandleX = Math.max(minHandleX + 2.9, Math.min(97.2, xMax - 1.4));
                    return (
                      <svg
                        ref={svgRef}
                        viewBox="0 0 100 42"
                        preserveAspectRatio="none"
                        className="w-full h-[88px] rounded-lg border border-border/60 bg-background/60 touch-none cursor-ew-resize"
                        onPointerMove={(e) => {
                          if (histDragRef.current) updateHistFromPointer(e, histDragRef.current);
                        }}
                        onPointerUp={() => {
                          histDragRef.current = null;
                        }}
                        onPointerCancel={() => {
                          histDragRef.current = null;
                        }}
                        onPointerLeave={() => {
                          histDragRef.current = null;
                        }}
                      >
                        {qcStats.histCounts.map((c, i) => {
                          const bw = 100 / qcStats.histCounts.length;
                          const bh = (c / maxC) * 36;
                          const bx = i * bw;
                          const inside = bx + bw * 0.5 >= xMin && bx + bw * 0.5 <= xMax;
                          return (
                            <rect
                              key={i}
                              x={bx + 0.15}
                              y={40 - bh}
                              width={Math.max(0.2, bw - 0.3)}
                              height={bh}
                              rx={0.3}
                              fill={inside ? "#0ea5e9" : "#64748b"}
                              opacity={inside ? 0.85 : 0.3}
                            />
                          );
                        })}
                        <g
                          className="cursor-ew-resize"
                          onPointerDown={(e) => {
                            histDragRef.current = "min";
                            (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
                          }}
                        >
                          <line x1={xMin} x2={xMin} y1={0} y2={42} stroke="transparent" strokeWidth={8} />
                          <line x1={xMin} x2={xMin} y1={0} y2={42} stroke="#0284c7" strokeWidth={1.3} />
                          <rect
                            x={minHandleX}
                            y={1.5}
                            width={2.8}
                            height={6}
                            rx={1}
                            fill="#0284c7"
                          />
                        </g>
                        <g
                          className="cursor-ew-resize"
                          onPointerDown={(e) => {
                            histDragRef.current = "max";
                            (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
                          }}
                        >
                          <line x1={xMax} x2={xMax} y1={0} y2={42} stroke="transparent" strokeWidth={8} />
                          <line x1={xMax} x2={xMax} y1={0} y2={42} stroke="#f97316" strokeWidth={1.3} />
                          <rect
                            x={maxHandleX}
                            y={1.5}
                            width={2.8}
                            height={6}
                            rx={1}
                            fill="#f97316"
                          />
                        </g>
                      </svg>
                    );
                  })()}
                </div>

                {/* Outlier Locator (|z| > 4σ) */}
                <div className="rounded-xl border border-border/60 bg-muted/25 p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground inline-flex items-center gap-1.5">
                      <AlertTriangle className="size-3.5 text-amber-500" />
                      <span>
                        {zh
                          ? `极端离群点定位 (|z| > 4σ)`
                          : `Outlier Locator (|z| > 4σ)`}
                      </span>
                    </span>
                    <button
                      type="button"
                      disabled={qcStats.outliers.length === 0}
                      onClick={toggleHighlightOutliers}
                      className={`h-6.5 px-2 rounded-lg border text-[10px] font-medium cursor-pointer inline-flex items-center gap-1 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                        highlightOutliers
                          ? "border-amber-500 bg-amber-500/20 text-amber-800 dark:text-amber-300 font-semibold"
                          : "border-border/60 bg-background/75 text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <MapPin className="size-3" />
                      <span>{zh ? "主图高亮离群点" : "Highlight on Map"}</span>
                    </button>
                  </div>

                  {qcStats.outliers.length === 0 ? (
                    <div className="text-[10.5px] text-muted-foreground py-2 text-center">
                      {zh
                        ? "当前统计范围内未检测到 |z| > 4σ 的极端离群点。"
                        : "No extreme outliers (|z| > 4σ) detected in the active scope."}
                    </div>
                  ) : (
                    <div className="max-h-[172px] overflow-y-auto rounded-lg border border-border/55 bg-background/60 divide-y divide-border/45">
                      <div className="grid grid-cols-12 gap-1 px-2 py-1 text-[9.5px] font-medium text-muted-foreground bg-muted/40 sticky top-0">
                        <span className={activeIs3D ? "col-span-4" : "col-span-5"}>
                          {zh ? "经纬度" : "Lat / Lon"}
                        </span>
                        {activeIs3D && (
                          <span className="col-span-2">
                            {activeZKind === "depth"
                              ? zh
                                ? "深度"
                                : "Depth"
                              : activeZKind === "month"
                                ? zh
                                  ? "月份"
                                  : "Month"
                                : zh
                                  ? "时间"
                                  : "Time"}
                          </span>
                        )}
                        <span className="col-span-3 text-right">{zh ? "数值" : "Value"}</span>
                        <span className={activeIs3D ? "col-span-3 text-right" : "col-span-4 text-right"}>
                          z-score
                        </span>
                      </div>
                      {qcStats.outliers.map((o, idx) => (
                        <button
                          key={`${o.flatIndex}-${idx}`}
                          type="button"
                          onClick={() => handleFocusOutlier(o)}
                          title={zh ? "点击在主图定位该离群点" : "Click to focus camera on outlier"}
                          className="w-full grid grid-cols-12 gap-1 px-2 py-1.5 text-[10px] font-mono tabular-nums hover:bg-amber-500/10 cursor-pointer transition-colors text-left items-center"
                        >
                          <span
                            className={`${activeIs3D ? "col-span-4" : "col-span-5"} inline-flex items-center gap-1 text-foreground truncate`}
                          >
                            <Crosshair className="size-2.5 text-amber-500 shrink-0" />
                            <span>
                              {fmtCoord(o.lat, "N", "S")} {fmtCoord(o.lon, "E", "W")}
                            </span>
                          </span>
                          {activeIs3D && (
                            <span className="col-span-2 text-muted-foreground truncate">
                              {o.depth !== undefined ? `${fmtNum(o.depth, 0)}` : `#${(o.depthIdx ?? 0) + 1}`}
                            </span>
                          )}
                          <span className="col-span-3 text-right font-semibold text-foreground truncate">
                            {fmtNum(convActive(o.value * sf), 2)}
                          </span>
                          <span
                            className={`${activeIs3D ? "col-span-3" : "col-span-4"} text-right font-semibold ${
                              Math.abs(o.zScore) >= 6
                                ? "text-rose-600 dark:text-rose-400"
                                : "text-amber-700 dark:text-amber-400"
                            }`}
                          >
                            {o.zScore >= 0 ? "+" : ""}
                            {o.zScore.toFixed(1)}σ
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="py-6 text-center text-xs text-muted-foreground">
                {zh ? "当前无可用于质检的网格数据" : "No gridded field available for QC."}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Smooth Resize Handles (right, bottom, bottom-right corner) */}
      <div
        onPointerDown={onResizeDown("e")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
        className="absolute top-3 bottom-3 right-0 w-1.5 cursor-ew-resize z-30"
        aria-hidden="true"
      />
      <div
        onPointerDown={onResizeDown("s")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
        className="absolute left-3 right-3 bottom-0 h-1.5 cursor-ns-resize z-30"
        aria-hidden="true"
      />
      <div
        onPointerDown={onResizeDown("se")}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
        title={zh ? "拖拽调整面板大小" : "Drag to resize panel"}
        className="absolute right-0.5 bottom-0.5 w-3.5 h-3.5 cursor-nwse-resize z-40 flex items-end justify-end p-0.5 text-muted-foreground/50 hover:text-foreground"
        aria-hidden="true"
      >
        <svg viewBox="0 0 10 10" className="w-2.5 h-2.5">
          <path d="M9 1L1 9M9 5L5 9" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      </div>
    </div>
  );
};
