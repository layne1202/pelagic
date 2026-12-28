"use client";

import React, { useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { RiCloseLargeLine } from "react-icons/ri";
import { Download, GripHorizontal, AlertTriangle, RotateCcw, Loader2, Files, TrendingUp } from "lucide-react";
import { DepthProfileIcon } from "@/components/widgets/Icons";
import { Button } from "@/components/ui/button-enhanced";
import { InfoTip } from "./InfoTip";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices, useGeoDimAxis, useValueScales } from "@/hooks";
import { invalidate } from "@react-three/fiber";
import { GetCurrentArray } from "@/lib/helpers";
import { ArrayToTexture, createDataTexture } from "@/gpu/textures";
import { useLanguageStore } from "@/lib/i18n";
import {
  OCEAN_BASINS,
  BASIN_BY_ID,
  applyBasinMaskToArray,
} from "@/lib/oceanBasins";
import {
  computeAreaWeightedSeries,
  computeQCStats,
  computeTemporalField,
  exportSeriesToCsv,
  TemporalMode,
} from "@/lib/oceanAnalytics";
import { detectVolumeAxisLayout, getSeriesAxisCapability, getToolSeriesCapabilities } from "@/lib/axisOrientation";
import { prepareCleanToolMode } from "@/lib/resetState";
import { lonToSphereDir } from "@/data/geo/projectionPresets";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { exitSparseCompositeIfActive } from "@/lib/sparseComposite";
import { withSuppressedPrefsSave } from "@/lib/persistPrefs";
import { getDisplayUnitOpts } from "./colorbarUtils";
import { RegionBoxTab } from "./RegionBoxTab";

const fmtNum = (v: number | null | undefined, digits = 2): string => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (Math.abs(v) >= 1000) return v.toFixed(0);
  if (Math.abs(v) >= 10) return v.toFixed(digits);
  return v.toFixed(Math.max(digits, 3));
};

export const OceanAnalysisPanel = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const {
    showOceanPanel,
    oceanPanelTab,
    selectedBasinId,
    temporalMode,
    diffMeta,
    unitConversion,
    abortTemporalNonce,
    cScale,
    cOffset,
    plotType,
    animProg,
    zSlice,
    selectTS,
    selectProfile,
    multiFileInfo,
    setShowOceanPanel,
    setOceanPanelTab,
    setSelectedBasinId,
    setTemporalMode,
    setTemporalSigMask,
    setCScale,
    setCOffset,
    setCameraPreset,
    setPlotType,
    setUseOrtho,
  } = usePlotStore(
    useShallow((s) => ({
      showOceanPanel: s.showOceanPanel,
      oceanPanelTab: s.oceanPanelTab,
      selectedBasinId: s.selectedBasinId,
      temporalMode: s.temporalMode,
      diffMeta: s.diffMeta,
      unitConversion: s.unitConversion,
      abortTemporalNonce: s.abortTemporalNonce,
      cScale: s.cScale,
      cOffset: s.cOffset,
      plotType: s.plotType,
      animProg: s.animProg,
      zSlice: s.zSlice,
      selectTS: s.selectTS,
      selectProfile: s.selectProfile,
      multiFileInfo: s.multiFileInfo,
      setShowOceanPanel: s.setShowOceanPanel,
      setOceanPanelTab: s.setOceanPanelTab,
      setSelectedBasinId: s.setSelectedBasinId,
      setTemporalMode: s.setTemporalMode,
      setTemporalSigMask: s.setTemporalSigMask,
      setCScale: s.setCScale,
      setCOffset: s.setCOffset,
      setCameraPreset: s.setCameraPreset,
      setPlotType: s.setPlotType,
      setUseOrtho: s.setUseOrtho,
    }))
  );
  const {
    dataShape,
    dimNames,
    dimUnits,
    variable,
    units,
    scalingFactors,
    flipY,
    isFlat,
    borderCompatible,
    zMeta,
    initStore,
    useF16Textures,
    setMainTextures,
  } = useGlobalStore(
    useShallow((s) => ({
      dataShape: s.dataShape,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      variable: s.variable,
      units: s.units,
      scalingFactors: s.scalingFactors,
      flipY: s.flipY,
      isFlat: s.isFlat,
      borderCompatible: s.borderCompatible,
      zMeta: s.zMeta,
      initStore: s.initStore,
      useF16Textures: s.useF16Textures,
      setMainTextures: s.setMainTextures,
    }))
  );
  const { analysisMode, analysisArray, analysisShape, analysisInfo } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      analysisArray: s.analysisArray,
      analysisShape: s.analysisShape,
      analysisInfo: s.analysisInfo,
    }))
  );
  const valueScales = useValueScales();
  const { xIdx, yIdx, zIdx } = useAxisIndices();
  // Always read geographic dimArrays (degrees matching dataShape), never reprojected axisDimArrays (meters).
  const { xArray, rawYArray, zArray } = useGeoDimAxis();

  const [panelPos, setPanelPos] = useState<{ x: number; y: number } | null>(null);
  const [busyTemporal, setBusyTemporal] = useState(false);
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
  const [sigPct, setSigPct] = useState<number | null>(null);
  const [temporalMsg, setTemporalMsg] = useState<string | null>(null);
  // Multi-file streaming climatology / anomaly / trend controls
  const [mfYearStart, setMfYearStart] = useState<number>(2015);
  const [mfYearEnd, setMfYearEnd] = useState<number>(2024);
  const [mfStride, setMfStride] = useState<number>(1);
  const [mfMonth, setMfMonth] = useState<number>(1);
  const [mfDepthIdx, setMfDepthIdx] = useState<number>(0);
  const [mfDepthScope, setMfDepthScope] = useState<"single" | "range">("single");
  const [mfDepthStart, setMfDepthStart] = useState<number>(0);
  const [mfDepthEnd, setMfDepthEnd] = useState<number>(0);
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const histDragRef = useRef<"min" | "max" | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const unitOpts = useMemo(
    () => getDisplayUnitOpts(temporalMode, diffMeta?.op),
    [temporalMode, diffMeta?.op]
  );
  const convRaw = (v: number) =>
    applyDisplayUnitConversion(v, unitConversion, { isDelta: false, isPercent: false });
  const convRawDelta = (v: number) =>
    applyDisplayUnitConversion(v, unitConversion, { isDelta: true, isPercent: false });
  const convActive = (v: number) =>
    applyDisplayUnitConversion(v, unitConversion, unitOpts);
  const convActiveDelta = (v: number) =>
    applyDisplayUnitConversion(v, unitConversion, { isDelta: true, isPercent: unitOpts.isPercent });
  const rawDispUnit = formatDisplayUnit(units[0], unitConversion, { isDelta: false, isPercent: false });

  // Abort any in-flight backend temporal jobs and clear stale results on file/variable switch or full reset
  React.useEffect(() => {
    temporalAbortRef.current?.abort();
    temporalAbortRef.current = null;
    setBusyTemporal(false);
    setTemporalProgress(null);
    setSigPct(null);
    setTemporalMsg(null);
  }, [initStore, variable, abortTemporalNonce]);

  const isDepth = useMemo(
    () => detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === "depth",
    [dimNames, dimUnits, zIdx]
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
  const sf = Math.pow(10, scalingFactors[0] ?? 0);
  const rawScaling =
    usePlotStore.getState().origFieldMeta?.scaling ??
    useAnalysisStore.getState().originalScalingFactor ??
    (scalingFactors[0] ?? 0);
  const rawSf = Math.pow(10, rawScaling);
  const rawBase = useMemo(() => {
    if (!showOceanPanel) return null;
    try {
      return GetCurrentArray();
    } catch {
      return null;
    }
  }, [showOceanPanel, initStore, variable, dataShape, temporalMode]);

  const activeData = analysisMode && analysisArray.length > 1 ? analysisArray : rawBase;
  // When a 3D multi-depth statistical field (e.g. 3D annual mean / 3D trend / 3D seasonal / 3D anomaly)
  // is active, Basin Mean Profile and Point Depth Profile stack directly on top of that 3D statistical field!
  const isActive3DDepthAnalysis = Boolean(
    isDepth &&
    analysisMode &&
    analysisArray.length > 1 &&
    analysisShape.length === 3 &&
    analysisShape[0] >= 2
  );
  const seriesUsesActiveField = isActive3DDepthAnalysis;
  const activeDispUnit = formatDisplayUnit(units[0], unitConversion, unitOpts);

  const series = useMemo(() => {
    if (!showOceanPanel || oceanPanelTab !== "basins" || !seriesCap.canPlotAny1DSeries) return null;
    if (isActive3DDepthAnalysis) {
      return computeAreaWeightedSeries(
        analysisArray,
        analysisShape,
        zArray ?? [],
        rawYArray ?? [],
        xArray ?? [],
        dimUnits[zIdx],
        selectedBasinId,
        true
      );
    }
    if (!rawBase) return null;
    return computeAreaWeightedSeries(
      rawBase,
      dataShape,
      zArray ?? [],
      rawYArray ?? [],
      xArray ?? [],
      dimUnits[zIdx],
      selectedBasinId,
      isDepth
    );
  }, [
    showOceanPanel, oceanPanelTab, isActive3DDepthAnalysis, analysisArray, analysisShape,
    rawBase, seriesCap.canPlotAny1DSeries, dataShape, zArray, rawYArray, xArray,
    dimUnits, zIdx, selectedBasinId, isDepth,
  ]);

  const qcStats = useMemo(() => {
    if (!showOceanPanel || oceanPanelTab !== "qc" || !activeData) return null;
    const activeShape = analysisMode && analysisShape.length >= 2 ? analysisShape : dataShape;
    const dataForQc =
      selectedBasinId !== 0 && rawYArray && xArray && activeShape.length >= 2
        ? applyBasinMaskToArray(activeData, activeShape, selectedBasinId, rawYArray, xArray)
        : activeData;
    return computeQCStats(dataForQc, 48);
  }, [showOceanPanel, oceanPanelTab, activeData, analysisMode, analysisShape, dataShape, selectedBasinId, rawYArray, xArray]);

  const saveOrigMetaOnce = () => {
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
  };

  const restoreOrigMeta = () => {
    const p = usePlotStore.getState();
    const meta = p.origFieldMeta;
    if (meta) {
      useGlobalStore.setState({
        valueScales: [{ minVal: meta.minVal, maxVal: meta.maxVal }],
        scalingFactors: [meta.scaling],
      });
      const cm = useColormapStore.getState();
      cm.setFlipColormap(meta.flipColormap);
      cm.setColormapName(meta.colormapName);
      if (meta.plotType) {
        p.setPlotType(meta.plotType);
        if (meta.useOrtho !== undefined) p.setUseOrtho(meta.useOrtho);
      }
      p.setOrigFieldMeta(null);
    }
    usePlotStore.setState({ zRange: [-1, 1] });
    useAnalysisStore.setState({
      analysisMode: false,
      analysisArray: new Uint8Array(1),
      analysisShape: [],
      analysisDepthRange: null,
      analysisInfo: { operation: undefined, kernelOp: undefined } as any,
    });
  };

  // Apply temporal transformation cleanly on CPU without baking any basin mask into the texture;
  // GPU basinMaskTexture isolates basins instantly (<0.2ms) on top of raw, temporal, and diff fields.
  const applyCombinedField = (_basinId: number, mode: TemporalMode) => {
    exitSparseCompositeIfActive();
    const curShape = useGlobalStore.getState().dataShape;
    const effectiveMode: TemporalMode = isDepth || curShape.length < 3 ? "raw" : mode;
    setTemporalMode(effectiveMode);
    setSigPct(null);
    if (usePlotStore.getState().diffMeta) {
      const dm = usePlotStore.getState().diffMeta!;
      useGlobalStore.setState({
        valueScales: [{ minVal: dm.origMin, maxVal: dm.origMax }],
        scalingFactors: [dm.origScaling],
      });
      if (dm.origColormapName) {
        const cm = useColormapStore.getState();
        cm.setFlipColormap(Boolean(dm.origFlipColormap));
        cm.setColormapName(dm.origColormapName);
      }
      usePlotStore.setState({ diffMeta: null });
    }
    if (!rawBase || curShape.length < 2) return;

    if (effectiveMode === "raw") {
      setTemporalSigMask(null);
      restoreOrigMeta();
      setCScale(1);
      setCOffset(0);
      createDataTexture();
      return;
    }

    saveOrigMetaOnce();
    const run = () => {
      const res = computeTemporalField(rawBase, curShape, zArray ?? [], dimUnits[zIdx], effectiveMode);
      if (!res) return;
      const targetShape = res.shape.length === 2 ? [1, res.shape[0], res.shape[1]] : [...res.shape];
      const finalData = res.data;
      const minV = res.minVal;
      const maxV = res.maxVal;
      const opLabel = zh ? res.labelZh : res.labelEn;
      useAnalysisStore.setState({
        analysisMode: true,
        analysisArray: finalData,
        analysisShape: targetShape,
        analysisInfo: { operation: opLabel, kernelOp: undefined } as any,
      });
      const origMeta = usePlotStore.getState().origFieldMeta;
      const temporalScaling = origMeta?.scaling ?? (scalingFactors[0] ?? 0);
      useGlobalStore.setState({
        valueScales: [{ minVal: minV, maxVal: maxV }],
        scalingFactors: [temporalScaling],
      });
      if (effectiveMode === "anomaly" || effectiveMode === "detrended" || effectiveMode === "trend") {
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
        setCScale(1);
        setCOffset(0);
      }
      if (res.sigMask) {
        setTemporalSigMask(res.sigMask);
        let sig = 0, fin = 0;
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
      // Single-layer static temporal summary (2D annual/seasonal/climatology/trend):
      // stop playback and auto-switch to Flat view for crisp 2D inspection.
      if (res.shape.length === 2) {
        usePlotStore.setState({ animate: false, playingCollapsedDim: null });
        setPlotType("flat");
        setUseOrtho(true);
      }
      try { invalidate(); } catch {}
    };

    setBusyTemporal(true);
    requestAnimationFrame(() => {
      try {
        run();
      } finally {
        setBusyTemporal(false);
      }
    });
  };

  // Instant (<0.2ms) GPU ocean basin isolation across Sphere, Flat Map, 3D Volume,
  // Temporal Modes & Multi-file datasets — without mutating user's centralLon meridian.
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
    try { invalidate(); } catch {}
  };

  const ncModule = useZarrStore((s) => s.ncModule);
  const ndSlices = useZarrStore((s) => s.ndSlices);
  const allDimArrays = useGlobalStore((s) => s.dimArrays);
  // Full un-subsetted depth array for multi-file depth selectors (unaffected by analysisDepthRange)
  const fullZArray = useMemo(
    () => allDimArrays[zIdx]?.slice(zSlice[0], zSlice[1] ?? undefined),
    [allDimArrays, zIdx, zSlice]
  );
  const isMultiTimeMerged = Boolean(
    ncModule?.isNative &&
    multiFileInfo &&
    multiFileInfo.fileCount > 1 &&
    multiFileInfo.timeDim
  );
  const isAnnualCadence = multiFileInfo?.cadence === "annual";

  // Sync default year range, stride & climatology month whenever a new multi-file dataset is opened
  React.useEffect(() => {
    if (!multiFileInfo) return;
    const yMax = multiFileInfo.yearMax ?? 2024;
    const yMin = multiFileInfo.yearMin ?? Math.max(1900, yMax - 9);
    setMfYearEnd(yMax);
    setMfYearStart(yMax - yMin <= 20 ? yMin : Math.max(yMin, yMax - 9));
    setMfStride(multiFileInfo.cadence === "annual" ? 1 : multiFileInfo.fileCount > 180 ? 3 : 1);
    if (multiFileInfo.availableMonths && multiFileInfo.availableMonths.length > 0) {
      setMfMonth(multiFileInfo.availableMonths[0]);
    } else {
      setMfMonth(1);
    }
  }, [multiFileInfo?.dateStart, multiFileInfo?.dateEnd, multiFileInfo?.yearMin, multiFileInfo?.yearMax, multiFileInfo?.cadence, multiFileInfo?.fileCount, variable]);

  React.useEffect(() => {
    if (!isDepth || !fullZArray || fullZArray.length === 0) return;
    setMfDepthStart(0);
    setMfDepthEnd(fullZArray.length - 1);
  }, [initStore, variable, isDepth, fullZArray?.length]);

  React.useEffect(() => {
    if (!isDepth || !fullZArray || fullZArray.length === 0 || analysisMode) return;
    const idx = Math.max(0, Math.min(fullZArray.length - 1, Math.round(animProg * (fullZArray.length - 1))));
    setMfDepthIdx(idx);
  }, [animProg, isDepth, fullZArray?.length, analysisMode]);

  const handleMultiTemporalMode = async (mode: TemporalMode) => {
    if (mode === "raw") {
      setTemporalMsg(null);
      setSigPct(null);
      setTemporalMode("raw");
      setTemporalSigMask(null);
      restoreOrigMeta();
      setCScale(1);
      setCOffset(0);
      createDataTexture();
      return;
    }
    if (!ncModule?.getTemporalField || !variable) return;
    temporalAbortRef.current?.abort();
    const abortCtrl = new AbortController();
    temporalAbortRef.current = abortCtrl;
    setBusyTemporal(true);
    setTemporalProgress({ done: 0, total: 0, pct: 0, currentLabel: "", elapsedMs: 0, etaMs: null, cached: false });
    setTemporalMsg(null);
    setSigPct(null);
    try {
      exitSparseCompositeIfActive();
      if (usePlotStore.getState().diffMeta) {
        const dm = usePlotStore.getState().diffMeta!;
        useGlobalStore.setState({
          valueScales: [{ minVal: dm.origMin, maxVal: dm.origMax }],
          scalingFactors: [dm.origScaling],
        });
        if (dm.origColormapName) {
          const cm = useColormapStore.getState();
          cm.setFlipColormap(Boolean(dm.origFlipColormap));
          cm.setColormapName(dm.origColormapName);
        }
        usePlotStore.setState({ diffMeta: null });
      }
      saveOrigMetaOnce();
      // Resolve actual merged time dimension index (never hardcode axis 0)
      const tDimIdx = dimNames.findIndex((n, i) => detectVolumeAxisLayout(n, dimUnits[i]) === "time");
      const activeTimeAxis = tDimIdx >= 0 ? tDimIdx : 0;
      const tSlice = ndSlices?.[activeTimeAxis];
      const curTimeIdx = Array.isArray(tSlice) ? (tSlice[0] ?? 0) : typeof tSlice === "number" ? tSlice : 0;
      const maxDepthIdx = Math.max(0, (fullZArray?.length ?? (dataShape[0] ?? 1)) - 1);
      let reqDepthStart: number | null = null;
      let reqDepthEnd: number | null = null;
      if (isDepth && (fullZArray?.length ?? 0) > 0) {
        if (mfDepthScope === "range" && (fullZArray?.length ?? 0) > 1) {
          const dA = Math.max(0, Math.min(maxDepthIdx, mfDepthStart));
          const dB = Math.max(0, Math.min(maxDepthIdx, mfDepthEnd));
          reqDepthStart = Math.min(dA, dB);
          reqDepthEnd = Math.max(dA, dB);
        } else {
          const di = Math.max(0, Math.min(maxDepthIdx, mfDepthIdx));
          reqDepthStart = di;
          reqDepthEnd = di;
        }
      }
      const { data: arrOut, sigMask, meta } = await ncModule.getTemporalField(
        {
          variable,
          mode,
          depthIdx: reqDepthStart,
          depthStart: reqDepthStart,
          depthEnd: reqDepthEnd,
          targetMonth: mode === "climatology" ? mfMonth : null,
          targetTimeIdx: mode === "anomaly" || mode === "detrended" ? curTimeIdx : null,
          yearStart: mfYearStart || null,
          yearEnd: mfYearEnd || null,
          stride: mfStride,
        },
        {
          signal: abortCtrl.signal,
          onProgress: (p: {
            done: number;
            total: number;
            pct: number;
            currentLabel: string;
            elapsedMs: number;
            etaMs: number | null;
            cached: boolean;
          }) => setTemporalProgress(p),
        }
      );
      if (abortCtrl.signal.aborted) return;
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
      const finalData = arrOut;
      const minV = Number(meta.minVal ?? 0);
      const maxV = Number(meta.maxVal ?? 1);
      setTemporalMode(mode);
      useAnalysisStore.setState({
        analysisMode: true,
        analysisArray: finalData,
        analysisShape: targetShape,
        analysisDepthRange: depRange,
        analysisInfo: { operation: zh ? meta.labelZh : meta.labelEn, kernelOp: undefined } as any,
      });
      // Streaming backend returns physical float32 values (scaling = 0)
      useGlobalStore.setState({
        valueScales: [{ minVal: minV, maxVal: maxV }],
        scalingFactors: [0],
        timeSeries: {},
        dimCoords: {},
      });
      if (mode === "anomaly" || mode === "detrended" || mode === "trend") {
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
        setCScale(1);
        setCOffset(0);
      }
      setTemporalSigMask(sigMask);
      if (meta.sigPct !== null && meta.sigPct !== undefined) setSigPct(Number(meta.sigPct));
      const depthMsgZh = isResult3D
        ? ` · ${targetShape[0]}层体渲染`
        : meta.depth !== null && meta.depth !== undefined
          ? ` · depth=${Number(meta.depth).toFixed(1)}`
          : "";
      const depthMsgEn = isResult3D
        ? ` · ${targetShape[0]} lvls 3D`
        : meta.depth !== null && meta.depth !== undefined
          ? ` · depth=${Number(meta.depth).toFixed(1)}`
          : "";
      setTemporalMsg(
        zh
          ? `${meta.cached ? "命中缓存 · " : "流式计算完成 · "}${meta.sampledCount} 步 · ${(meta.elapsedMs / 1000).toFixed(2)}s · ${meta.yearStart ?? ""}–${meta.yearEnd ?? ""}${depthMsgZh}`
          : `${meta.cached ? "Cached · " : "Complete · "}${meta.sampledCount} steps · ${(meta.elapsedMs / 1000).toFixed(2)}s${depthMsgEn}`
      );
      const tex = ArrayToTexture(
        { data: finalData, shape: targetShape },
        { minVal: minV, maxVal: maxV },
        useF16Textures
      );
      if (tex) setMainTextures(tex);
      // Stop any active time/layer playback immediately once a temporal statistic is displayed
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
        // Single-layer temporal statistic (2D map): always switch to Flat view cleanly
        // (LayerBar automatically hides redundant time & depth playback bars).
        setPlotType("flat");
        setUseOrtho(true);
      }
      try { invalidate(); } catch {}
    } catch (e: any) {
      if (e?.name === "AbortError") {
        setTemporalMsg(zh ? "已取消计算" : "Cancelled");
      } else {
        setTemporalMsg(zh ? `计算失败：${e?.message ?? e}` : `Error: ${e?.message ?? e}`);
      }
    } finally {
      if (temporalAbortRef.current === abortCtrl) {
        temporalAbortRef.current = null;
        setBusyTemporal(false);
        setTemporalProgress(null);
      }
    }
  };

  // Apply Item 3 temporal transformation (preserving active basin mask)
  const handleTemporalMode = (mode: TemporalMode) => {
    if (isMultiTimeMerged) {
      void handleMultiTemporalMode(mode);
      return;
    }
    applyCombinedField(selectedBasinId, mode);
  };

  // Drag panel header (never capture pointer when clicking buttons like Close ×)
  const onHeaderDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button")) return;
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: rect.left, oy: rect.top };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onHeaderMove = (e: React.PointerEvent) => {
    if (!dragRef.current) return;
    const x = Math.max(8, Math.min(window.innerWidth - 120, dragRef.current.ox + (e.clientX - dragRef.current.sx)));
    const y = Math.max(8, Math.min(window.innerHeight - 80, dragRef.current.oy + (e.clientY - dragRef.current.sy)));
    setPanelPos({ x, y });
  };
  const onHeaderUp = () => { dragRef.current = null; };

  // Histogram interactive drag logic
  const origMin = valueScales.minVal;
  const origMax = valueScales.maxVal;
  const origSpan = origMax - origMin;
  const curSpan = cScale > 0 ? origSpan / cScale : origSpan;
  const curMin = origMin - cOffset * curSpan;
  const curMax = curMin + curSpan;

  const updateHistFromPointer = (e: React.PointerEvent, which: "min" | "max") => {
    if (!qcStats || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const val = qcStats.histMin + frac * (qcStats.histMax - qcStats.histMin);
    let nMin = which === "min" ? val : curMin;
    let nMax = which === "max" ? val : curMax;
    if (nMax <= nMin) return;
    const nSpan = nMax - nMin;
    if (origSpan <= 0 || nSpan <= 0) return;
    setCScale(origSpan / nSpan);
    setCOffset(-(nMin - origMin) / nSpan);
  };

  // Series chart SVG path
  const renderSeriesSvg = () => {
    if (!series || series.values.length < 2) return null;
    const w = 410, h = 138, pL = 42, pR = 12, pT = 10, pB = 22;
    const plotW = w - pL - pR;
    const plotH = h - pT - pB;
    const finite = series.values.filter(Number.isFinite);
    if (finite.length === 0) return null;
    let yMin = Math.min(...finite);
    let yMax = Math.max(...finite);
    if (yMax === yMin) { yMin -= 1; yMax += 1; }
    const pad = (yMax - yMin) * 0.08;
    yMin -= pad; yMax += pad;
    const xMin = Math.min(...series.xValues);
    const xMax = Math.max(...series.xValues);
    const xSpan = xMax - xMin || 1;
    const toX = (x: number) => pL + ((x - xMin) / xSpan) * plotW;
    const toY = (y: number) => pT + (1 - (y - yMin) / (yMax - yMin)) * plotH;

    let d = "";
    let pen = false;
    for (let i = 0; i < series.values.length; i++) {
      const v = series.values[i];
      if (!Number.isFinite(v)) { pen = false; continue; }
      d += `${pen ? "L" : "M"}${toX(series.xValues[i]).toFixed(1)},${toY(v).toFixed(1)}`;
      pen = true;
    }

    return (
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-[138px] rounded-lg bg-muted/30 border border-border/60">
        {[0, 0.5, 1].map((f) => {
          const y = pT + f * plotH;
          const rawAxisV = yMax - f * (yMax - yMin);
          const v = seriesUsesActiveField ? convActive(rawAxisV * sf) : convRaw(rawAxisV * rawSf);
          return (
            <g key={f}>
              <line x1={pL} x2={pL + plotW} y1={y} y2={y} stroke="currentColor" strokeOpacity={0.1} />
              <text x={pL - 5} y={y + 3} textAnchor="end" fontSize={9} className="fill-muted-foreground font-mono">
                {fmtNum(v, 1)}
              </text>
            </g>
          );
        })}
        <path d={d} fill="none" stroke="#38bdf8" strokeWidth={1.6} />
        {series.trend && (
          <line
            x1={toX(xMin)}
            y1={toY(series.trend.intercept + series.trend.slope * xMin)}
            x2={toX(xMax)}
            y2={toY(series.trend.intercept + series.trend.slope * xMax)}
            stroke="#f97316"
            strokeWidth={1.4}
            strokeDasharray="4 3"
          />
        )}
        <text x={pL} y={h - 6} fontSize={9} className="fill-muted-foreground font-mono">
          {series.labels[0]}
        </text>
        <text x={pL + plotW} y={h - 6} textAnchor="end" fontSize={9} className="fill-muted-foreground font-mono">
          {series.labels[series.labels.length - 1]}
        </text>
      </svg>
    );
  };

  // Early return strictly AFTER all React hooks (prevents Error #310 crash when opening panel)
  if (!showOceanPanel) return null;

  return (
    <div
      ref={panelRef}
      style={panelPos ? { left: panelPos.x, top: panelPos.y } : { left: 68, top: 84 }}
      className="fixed z-[62] w-[min(352px,calc(100vw-152px))] max-h-[calc(100vh-254px)] flex flex-col rounded-2xl border border-border/70 bg-popover/85 backdrop-blur-2xl text-popover-foreground shadow-2xl overflow-hidden text-xs select-none"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Draggable header */}
      <div
        className="shrink-0 flex items-center justify-between px-3 py-2 border-b border-border/60 cursor-move bg-muted/20"
        onPointerDown={onHeaderDown}
        onPointerMove={onHeaderMove}
        onPointerUp={onHeaderUp}
      >
        <div className="flex items-center gap-1.5">
          <GripHorizontal className="size-3.5 text-muted-foreground/70" />
          <span className="font-semibold text-xs">
            {zh ? "分析" : "Analytics"}
          </span>
          {variable && (
            <span className="font-mono text-[10px] px-1.5 py-0 rounded-md bg-muted/70 text-muted-foreground">
              {variable}
            </span>
          )}
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6 rounded-full cursor-pointer"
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

      {/* Segmented tabs */}
      <div className="shrink-0 px-3.5 pt-2.5">
        <div className="grid grid-cols-4 gap-1 rounded-xl bg-muted/60 p-0.5">
          {([
            ["basins", zh ? "海盆" : "Basins"],
            ["box", zh ? "框选" : "Region"],
            ["temporal", zh ? "距平/趋势" : "Temporal"],
            ["qc", zh ? "质检" : "QC"],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setOceanPanelTab(key)}
              className={`h-7 rounded-lg text-[11px] font-medium cursor-pointer transition-all ${
                oceanPanelTab === key
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
        {oceanPanelTab === "basins" && (
          <>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span className="inline-flex items-center gap-1 font-medium">
                  {zh ? "海盆" : "Basin"}
                  <InfoTip
                    content={
                      zh
                        ? "基于 Fay & McKinley (2014) 大洋生物区，并沿赤道进一步区分南北太平洋与南北大西洋。"
                        : "Fay & McKinley (2014) ocean biomes, split along the equator for North/South Pacific & Atlantic."
                    }
                  />
                </span>
                {selectedBasinId !== 0 && (
                  <button
                    type="button"
                    onClick={() => handleSelectBasin(0)}
                    className="inline-flex items-center gap-1 text-primary hover:underline cursor-pointer text-[10.5px]"
                  >
                    <RotateCcw className="size-3" />
                    {zh ? "全球" : "Global"}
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
                      className={`h-8 px-2.5 rounded-xl border text-[11.5px] font-medium cursor-pointer transition-all flex items-center justify-start gap-2 whitespace-nowrap ${
                        active
                          ? "border-primary bg-primary text-primary-foreground shadow-sm ring-2 ring-primary/25 font-semibold"
                          : "border-border/70 bg-background/60 hover:bg-muted/80 hover:border-border text-foreground"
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
            </div>

            {(toolCap.hasTimeSeries || toolCap.hasDepthProfile) && (
              <div className="flex items-center gap-1.5">
                {toolCap.hasTimeSeries && (
                  <button
                    type="button"
                    onClick={() => {
                      const next = !selectTS;
                      if (next) {
                        prepareCleanToolMode("series");
                        usePlotStore.getState().setSelectTS(true);
                      } else {
                        usePlotStore.getState().setSelectTS(false);
                      }
                    }}
                    className={`flex-1 h-7 px-2 rounded-lg border text-[10.5px] font-medium cursor-pointer transition-all inline-flex items-center justify-center gap-1.5 ${
                      selectTS
                        ? "border-sky-500/50 bg-sky-500/15 text-sky-700 dark:text-sky-300"
                        : "border-border/70 bg-background/60 hover:bg-muted text-foreground"
                    }`}
                  >
                    <TrendingUp className="size-3 text-sky-500" />
                    <span>{zh ? "时间序列选点" : "Pick Time Series"}</span>
                  </button>
                )}
                {toolCap.hasDepthProfile && (
                  <button
                    type="button"
                    onClick={() => {
                      const next = !selectProfile;
                      if (next) {
                        prepareCleanToolMode("profile");
                        usePlotStore.getState().setSelectProfile(true);
                      } else {
                        usePlotStore.getState().setSelectProfile(false);
                      }
                    }}
                    className={`flex-1 h-7 px-2 rounded-lg border text-[10.5px] font-medium cursor-pointer transition-all inline-flex items-center justify-center gap-1.5 ${
                      selectProfile
                        ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                        : "border-border/70 bg-background/60 hover:bg-muted text-foreground"
                    }`}
                  >
                    <DepthProfileIcon className="size-3.5 text-emerald-500" />
                    <span>{zh ? "深度廓线选点" : "Pick Profile"}</span>
                  </button>
                )}
              </div>
            )}

            {seriesCap.canPlotAny1DSeries ? (
              <>
                <div className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <span>
                      {seriesCap.seriesKind === "profile"
                        ? (zh ? "均值廓线" : "Mean Profile")
                        : (zh ? "均值序列" : "Mean Series")}
                    </span>
                    {seriesCap.seriesKind === "profile" && (
                      <span className="font-mono text-[9.5px] text-muted-foreground font-normal">
                        {dimNames[zIdx] ?? "depth"}{dimUnits[zIdx] ? ` · ${dimUnits[zIdx]}` : ""}
                      </span>
                    )}
                    <InfoTip
                      content={
                        zh
                          ? "按 cos(纬度) 面积加权计算当前选中海盆的区域平均值。"
                          : "cos(lat) area-weighted mean over the selected basin."
                      }
                    />
                  </span>
                  {seriesUsesActiveField ? (
                    <span
                      title={analysisInfo?.operation}
                      className="px-1.5 py-0.5 rounded-md bg-sky-500/15 text-sky-700 dark:text-sky-400 text-[9.5px] font-medium truncate max-w-[160px]"
                    >
                      {analysisInfo?.operation ?? temporalMode}
                    </span>
                  ) : seriesCap.seriesKind === "profile" && seriesCap.isSingleTimestep && !isMultiTimeMerged && (
                    <span
                      title={zh ? "文件仅含 1 个时间步，无时间序列" : "Single timestep — no time series"}
                      className="px-1.5 py-0.5 rounded-md bg-muted/70 text-muted-foreground text-[9.5px] font-medium"
                    >
                      {zh ? "单期" : "1 step"}
                    </span>
                  )}
                </div>
                {renderSeriesSvg()}
              </>
            ) : (
              <div className="rounded-xl border border-dashed border-border/70 bg-muted/20 px-3 py-3 text-center text-[11px] text-muted-foreground inline-flex items-center justify-center gap-1.5 w-full">
                <span>{zh ? "单期数据" : "Single Step"}</span>
                <InfoTip
                  content={
                    zh
                      ? `仅含 ${seriesCap.timeDimLength ?? seriesCap.zLength} 个时间步/层级，无法绘制曲线；上方海盆空间隔离仍正常可用。`
                      : `Only ${seriesCap.timeDimLength ?? seriesCap.zLength} step available; curve disabled, basin masking stays active.`
                  }
                />
              </div>
            )}

            {series && (
              <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono tabular-nums text-muted-foreground">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span>{zh ? "像元" : "Cells"}: {series.validPixels.toLocaleString()}</span>
                  {series.areaKm2 > 0 && (
                    <span>{zh ? "面积" : "Area"}: {(series.areaKm2 / 1e6).toFixed(1)}×10⁶ km²</span>
                  )}
                  {seriesCap.canComputeTrend && series.trend && (
                    <span className="text-orange-700 dark:text-orange-400 font-semibold">
                      {zh ? "趋势" : "Trend"}: {convRawDelta((series.slopePerDecade ?? 0) * rawSf).toFixed(3)}/10yr · R²={series.trend.r2.toFixed(2)} · p={series.trend.pValue < 0.001 ? "<0.001" : series.trend.pValue.toFixed(3)}
                    </span>
                  )}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-6 px-2 text-[10.5px] gap-1 shrink-0 cursor-pointer"
                  onClick={() =>
                    exportSeriesToCsv(
                      `${variable ?? "var"}_${seriesUsesActiveField ? temporalMode : seriesCap.seriesKind}_${BASIN_BY_ID[selectedBasinId]?.key ?? "global"}.csv`,
                      isDepth ? (dimNames[zIdx] ?? "depth") : "time",
                      `${variable ?? "value"}${(seriesUsesActiveField ? activeDispUnit : rawDispUnit) ? `_${seriesUsesActiveField ? activeDispUnit : rawDispUnit}` : ""}`,
                      series.labels,
                      series.values.map((v) => seriesUsesActiveField ? convActive(v * sf) : convRaw(v * rawSf))
                    )
                  }
                >
                  <Download className="size-3" />
                  CSV
                </Button>
              </div>
            )}
          </>
        )}

        {oceanPanelTab === "temporal" && (
          <div className="space-y-3">
            {!seriesCap.canPlotTimeSeries && !isMultiTimeMerged ? (
              <div className="py-6 px-3 text-center text-muted-foreground text-xs inline-flex items-center justify-center gap-1.5 w-full">
                <span>{zh ? "无多期时间维" : "No Time Series"}</span>
                <InfoTip
                  content={
                    seriesCap.seriesKind === "profile"
                      ? (zh
                        ? "当前变量为深度维三维场且仅含 1 个时间步；气候态 / 距平 / 趋势需时间步 ≥ 2。"
                        : "3D depth-only field (1 timestep). Climatology / anomaly / trend require ≥ 2 steps.")
                      : (zh
                        ? `仅含 ${seriesCap.timeDimLength ?? seriesCap.zLength} 个时间步/层级，无法计算气候态、距平或线性趋势。`
                        : `Only ${seriesCap.timeDimLength ?? seriesCap.zLength} step available.`)
                  }
                />
              </div>
            ) : (
              <>
                {isMultiTimeMerged && (
                  <div className="rounded-xl border border-sky-500/25 bg-sky-500/10 p-2.5 space-y-2">
                    <div className="flex items-center justify-between text-[10.5px]">
                      <span className="inline-flex items-center gap-1 font-medium text-sky-700 dark:text-sky-400">
                        <Files className="size-3.5" />
                        {zh
                          ? `多文件流式 · ${multiFileInfo!.fileCount} 文件（${multiFileInfo?.yearMin ?? ""}–${multiFileInfo?.yearMax ?? ""}）`
                          : `Streaming · ${multiFileInfo!.fileCount} files (${multiFileInfo?.yearMin ?? ""}–${multiFileInfo?.yearMax ?? ""})`}
                      </span>
                      <span className="px-1.5 py-0 rounded bg-background/70 border border-border/60 text-[9.5px] font-medium text-muted-foreground">
                        {isAnnualCadence
                          ? (zh ? "逐年" : "Annual")
                          : multiFileInfo?.cadence === "daily"
                            ? (zh ? "逐日" : "Daily")
                            : (zh ? "逐月" : "Monthly")}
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
                      {!isAnnualCadence && (
                        <label className="flex flex-col gap-0.5">
                          <span className="text-muted-foreground">{zh ? "气候态月" : "Month"}</span>
                          <select
                            value={mfMonth}
                            onChange={(e) => setMfMonth(Number(e.target.value))}
                            className="h-6 rounded border border-border bg-background px-1 font-mono"
                          >
                            {Array.from({ length: 12 }, (_, m) => (
                              <option key={m + 1} value={m + 1}>{m + 1}{zh ? "月" : ""}</option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>
                    {mfYearEnd - mfYearStart < 2 && (
                      <div className="flex items-center gap-1 text-[9.5px] text-amber-700 dark:text-amber-400 bg-amber-500/10 border border-amber-500/25 rounded px-2 py-0.5">
                        <AlertTriangle className="size-3 shrink-0" />
                        <span>
                          {zh
                            ? "时间跨度不足 2 年：线性趋势将混入年内季节信号，距平自动改用全期均值"
                            : "Span < 2 yrs: linear trend aliases seasonal cycle; anomaly uses period mean"}
                        </span>
                      </div>
                    )}
                    {isDepth && fullZArray && fullZArray.length > 0 && (
                      <div className="space-y-1.5 text-[10px]">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-muted-foreground shrink-0">{zh ? "计算深度" : "Depth"}</span>
                          {fullZArray.length > 1 && (
                            <div className="inline-flex rounded-md bg-background/70 border border-border/70 p-0.5 text-[9.5px]">
                              <button
                                type="button"
                                onClick={() => setMfDepthScope("single")}
                                className={`px-1.5 py-0.5 rounded cursor-pointer transition-colors ${
                                  mfDepthScope === "single"
                                    ? "bg-primary text-primary-foreground font-medium"
                                    : "text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                {zh ? "单层 (2D)" : "Single (2D)"}
                              </button>
                              <button
                                type="button"
                                onClick={() => setMfDepthScope("range")}
                                className={`px-1.5 py-0.5 rounded cursor-pointer transition-colors ${
                                  mfDepthScope === "range"
                                    ? "bg-primary text-primary-foreground font-medium"
                                    : "text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                {zh ? "范围 (3D体渲染)" : "Range (3D Vol)"}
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
                          <div className="space-y-1">
                            <div className="grid grid-cols-2 gap-1.5">
                              <label className="flex flex-col gap-0.5">
                                <span className="text-[9.5px] text-muted-foreground">{zh ? "起始层" : "From"}</span>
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
                              </label>
                              <label className="flex flex-col gap-0.5">
                                <span className="text-[9.5px] text-muted-foreground">{zh ? "结束层" : "To"}</span>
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
                              </label>
                            </div>
                            <div className="flex items-center justify-between gap-1 text-[9.5px]">
                              <div className="flex items-center gap-1 flex-wrap">
                                <button
                                  type="button"
                                  onClick={() => { setMfDepthStart(0); setMfDepthEnd(fullZArray.length - 1); }}
                                  className="px-1.5 py-0.5 rounded bg-background/80 hover:bg-background border border-border/70 text-muted-foreground hover:text-foreground cursor-pointer"
                                >
                                  {zh ? "全深度" : "All"}
                                </button>
                                {(() => {
                                  const rawUnit = (dimUnits[zIdx] || "").trim().toLowerCase();
                                  const unitToMeters = /^(centimet(re|er)s?|cm)$/.test(rawUnit)
                                    ? 100
                                    : /^(millimet(re|er)s?|mm)$/.test(rawUnit)
                                      ? 1000
                                      : 1;
                                  const maxAbs = Math.max(...Array.from(fullZArray, (v) => Math.abs(Number(v)) || 0));
                                  const findIdxAt = (limitMeters: number) => {
                                    const lim = limitMeters * unitToMeters;
                                    let best = 0;
                                    for (let k = 0; k < fullZArray.length; k++) {
                                      if (Math.abs(Number(fullZArray[k])) <= lim) best = k;
                                    }
                                    return Math.max(1, best);
                                  };
                                  return (
                                    <>
                                      {maxAbs > 600 * unitToMeters && (
                                        <button
                                          type="button"
                                          onClick={() => { setMfDepthStart(0); setMfDepthEnd(findIdxAt(500)); }}
                                          className="px-1.5 py-0.5 rounded bg-background/80 hover:bg-background border border-border/70 text-muted-foreground hover:text-foreground cursor-pointer"
                                        >
                                          ≤500m
                                        </button>
                                      )}
                                      {maxAbs > 1200 * unitToMeters && (
                                        <button
                                          type="button"
                                          onClick={() => { setMfDepthStart(0); setMfDepthEnd(findIdxAt(1000)); }}
                                          className="px-1.5 py-0.5 rounded bg-background/80 hover:bg-background border border-border/70 text-muted-foreground hover:text-foreground cursor-pointer"
                                        >
                                          ≤1000m
                                        </button>
                                      )}
                                    </>
                                  );
                                })()}
                              </div>
                              <span className="font-mono text-sky-700 dark:text-sky-400 shrink-0">
                                {zh
                                  ? `共 ${Math.abs(mfDepthEnd - mfDepthStart) + 1} 层`
                                  : `${Math.abs(mfDepthEnd - mfDepthStart) + 1} lvls`}
                              </span>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-3 gap-1.5">
                  {([
                    ["raw", zh ? "原始场" : "Raw", true, ""],
                    ["climatology", zh ? "月气候态" : "Climatology", isMultiTimeMerged ? !isAnnualCadence : seriesCap.canComputeClimatology, isAnnualCadence ? (zh ? "逐年数据不含月分辨率" : "Annual cadence lacks monthly steps") : ""],
                    ["anomaly", zh ? "去季节距平" : "Anomaly", isMultiTimeMerged || seriesCap.canComputeClimatology, ""],
                    ["detrended", zh ? "去趋势残差" : "Detrended", isMultiTimeMerged || seriesCap.canComputeClimatology, ""],
                    ["annual", zh ? "多年平均" : "Annual Mean", isMultiTimeMerged || seriesCap.canComputeAnnualMean, ""],
                    ["djf", zh ? "DJF 冬季" : "DJF Winter", isMultiTimeMerged ? !isAnnualCadence : seriesCap.canComputeClimatology, isAnnualCadence ? (zh ? "逐年数据不含季节分辨率" : "Annual cadence lacks seasonal steps") : ""],
                    ["mam", zh ? "MAM 春季" : "MAM Spring", isMultiTimeMerged ? !isAnnualCadence : seriesCap.canComputeClimatology, isAnnualCadence ? (zh ? "逐年数据不含季节分辨率" : "Annual cadence lacks seasonal steps") : ""],
                    ["jja", zh ? "JJA 夏季" : "JJA Summer", isMultiTimeMerged ? !isAnnualCadence : seriesCap.canComputeClimatology, isAnnualCadence ? (zh ? "逐年数据不含季节分辨率" : "Annual cadence lacks seasonal steps") : ""],
                    ["son", zh ? "SON 秋季" : "SON Autumn", isMultiTimeMerged ? !isAnnualCadence : seriesCap.canComputeClimatology, isAnnualCadence ? (zh ? "逐年数据不含季节分辨率" : "Annual cadence lacks seasonal steps") : ""],
                    ["trend", zh ? "线性趋势/10yr" : "Trend /10yr", isMultiTimeMerged || seriesCap.canComputeTrend, ""],
                  ] as [TemporalMode, string, boolean, string][]).map(([m, label, enabled, disabledTip]) => (
                    <button
                      key={m}
                      type="button"
                      disabled={busyTemporal || !enabled}
                      title={!enabled && disabledTip ? disabledTip : undefined}
                      onClick={() => handleTemporalMode(m)}
                      className={`h-8 rounded-lg border text-[11px] font-medium cursor-pointer transition-all disabled:opacity-40 disabled:cursor-not-allowed ${
                        temporalMode === m
                          ? "border-primary bg-primary text-primary-foreground shadow-sm"
                          : "border-border/70 bg-background/60 hover:bg-muted text-foreground"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="flex items-center justify-between text-[10.5px] text-muted-foreground px-0.5">
                  <span className="inline-flex items-center gap-1">
                    {zh ? "统计模式" : "Mode"}
                    <InfoTip
                      content={
                        zh
                          ? "按文件名与 CF 日历解析月份；距平与趋势自动切换 balance 零对称色标。趋势已采用中心化 OLS 提高数值精度，但未扣除月度季节循环与时间自相关（p < 0.05 仅供参考）。"
                          : "Decodes CF/filename months. Anomaly & trend use diverging balance palette. Trend uses centered OLS; monthly seasonality & autocorrelation are not removed (p < 0.05 is indicative)."
                      }
                    />
                  </span>
                  {busyTemporal ? (
                    <span className="inline-flex items-center gap-1.5 text-sky-700 dark:text-sky-400">
                      <Loader2 className="size-3 animate-spin" />
                      <span className="font-mono tabular-nums text-[10px]">
                        {temporalProgress && temporalProgress.total > 0
                          ? `${temporalProgress.done}/${temporalProgress.total} · ${temporalProgress.pct}%`
                          : (zh ? "准备中…" : "Starting…")}
                      </span>
                      <button
                        type="button"
                        onClick={() => temporalAbortRef.current?.abort()}
                        className="px-1.5 py-0.5 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-700 dark:text-rose-400 text-[10px] font-medium cursor-pointer transition-colors"
                      >
                        {zh ? "取消" : "Cancel"}
                      </button>
                    </span>
                  ) : sigPct !== null ? (
                    <span
                      title={temporalMsg ?? (zh ? "显著格点占比（OLS 双尾检验）" : "Significant grid cells (OLS two-tailed)")}
                      className="px-1.5 py-0.5 rounded-md bg-orange-500/15 text-orange-700 dark:text-orange-400 font-mono tabular-nums text-[10px]"
                    >
                      p&lt;0.05: {sigPct.toFixed(1)}%
                    </span>
                  ) : temporalMsg ? (
                    <span
                      title={temporalMsg}
                      className="px-1.5 py-0.5 rounded-md bg-muted/70 text-foreground font-mono text-[10px] truncate max-w-[210px]"
                    >
                      {temporalMsg}
                    </span>
                  ) : null}
                </div>
                {busyTemporal && (
                  <div className="space-y-1 px-0.5">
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
                          : (zh ? "正在初始化流式任务…" : "Initializing stream…")}
                      </span>
                      <span className="shrink-0 ml-2">
                        {temporalProgress?.etaMs && temporalProgress.etaMs > 0
                          ? `${zh ? "剩余约" : "ETA"} ${(temporalProgress.etaMs / 1000).toFixed(0)}s`
                          : ""}
                      </span>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {oceanPanelTab === "qc" && qcStats && (
          <div className="space-y-3">
            {/* KPI grid */}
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
                <div key={k} className="rounded-lg border border-border/60 bg-muted/35 px-2 py-1.5">
                  <div className="text-[9.5px] text-muted-foreground">{k}</div>
                  <div className="font-semibold text-foreground mt-0.5">{v}</div>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-between text-[10.5px] font-mono tabular-nums text-muted-foreground">
              <span>
                {zh ? `有效 ${(100 - qcStats.nanPct).toFixed(1)}%` : `Valid ${(100 - qcStats.nanPct).toFixed(1)}%`}
                {selectedBasinId !== 0 && (
                  <span className="ml-1.5 text-sky-700 dark:text-sky-400">
                    · {zh ? BASIN_BY_ID[selectedBasinId]?.shortZh : BASIN_BY_ID[selectedBasinId]?.nameEn}
                  </span>
                )}
              </span>
              <span className="flex items-center gap-2">
                {qcStats.outlierCount > 0 && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-500/15 text-amber-700 dark:text-amber-500 text-[10px]">
                    <AlertTriangle className="size-3" />
                    {zh ? `离群 ${qcStats.outlierCount.toLocaleString()}` : `${qcStats.outlierCount.toLocaleString()} outliers`}
                    <InfoTip
                      iconSize={11}
                      content={
                        zh
                          ? "检测到 |z| > 4σ 的极端离群点，可拖动下方蓝/橙竖线实时裁剪色标范围。"
                          : "Extreme outliers (|z| > 4σ) detected. Drag blue/orange handles below to clip range."
                      }
                    />
                  </span>
                )}
                <span>NaN {qcStats.nanPct.toFixed(1)}%</span>
              </span>
            </div>

            {/* Interactive Histogram with draggable min/max handles */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                <span className="inline-flex items-center gap-1">
                  {zh ? "分布直方图" : "Distribution"}
                  <InfoTip
                    content={
                      zh
                        ? "拖动蓝线（下限）或橙线（上限）可实时裁剪色标区间。"
                        : "Drag blue (min) or orange (max) handles to clip colorbar range live."
                    }
                  />
                </span>
                <button
                  type="button"
                  onClick={() => { setCScale(1); setCOffset(0); }}
                  className="text-primary hover:underline cursor-pointer"
                >
                  {zh ? "复位" : "Reset"}
                </button>
              </div>
              {(() => {
                const maxC = Math.max(1, ...qcStats.histCounts);
                const span = qcStats.histMax - qcStats.histMin || 1;
                const xMin = Math.max(0, Math.min(100, ((curMin - qcStats.histMin) / span) * 100));
                const xMax = Math.max(0, Math.min(100, ((curMax - qcStats.histMin) / span) * 100));
                return (
                  <svg
                    ref={svgRef}
                    viewBox="0 0 100 42"
                    preserveAspectRatio="none"
                    className="w-full h-[88px] rounded-lg border border-border/60 bg-muted/25 touch-none cursor-ew-resize"
                    onPointerMove={(e) => {
                      if (histDragRef.current) updateHistFromPointer(e, histDragRef.current);
                    }}
                    onPointerUp={() => { histDragRef.current = null; }}
                    onPointerLeave={() => { histDragRef.current = null; }}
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
                          fill={inside ? "#38bdf8" : "#64748b"}
                          opacity={inside ? 0.85 : 0.3}
                        />
                      );
                    })}
                    {/* Min handle (wide 8-unit invisible hit area + visible line & grip pill) */}
                    <g
                      className="cursor-ew-resize"
                      onPointerDown={(e) => {
                        histDragRef.current = "min";
                        (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
                      }}
                    >
                      <line x1={xMin} x2={xMin} y1={0} y2={42} stroke="transparent" strokeWidth={8} />
                      <line x1={xMin} x2={xMin} y1={0} y2={42} stroke="#2563eb" strokeWidth={1.3} />
                      <rect x={Math.max(0, Math.min(97.2, xMin - 1.4))} y={1.5} width={2.8} height={6} rx={1} fill="#2563eb" />
                    </g>
                    {/* Max handle (wide 8-unit invisible hit area + visible line & grip pill) */}
                    <g
                      className="cursor-ew-resize"
                      onPointerDown={(e) => {
                        histDragRef.current = "max";
                        (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
                      }}
                    >
                      <line x1={xMax} x2={xMax} y1={0} y2={42} stroke="transparent" strokeWidth={8} />
                      <line x1={xMax} x2={xMax} y1={0} y2={42} stroke="#f97316" strokeWidth={1.3} />
                      <rect x={Math.max(0, Math.min(97.2, xMax - 1.4))} y={1.5} width={2.8} height={6} rx={1} fill="#f97316" />
                    </g>
                  </svg>
                );
              })()}
            </div>
          </div>
        )}

        {oceanPanelTab === "box" && <RegionBoxTab />}
      </div>
    </div>
  );
};
