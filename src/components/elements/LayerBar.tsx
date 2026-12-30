"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { ChevronLeft, ChevronRight, Clock, Layers, Pause, Play, Files, Settings2 } from "lucide-react";
import { safeInvalidate as invalidate } from "@/lib/safeInvalidate";
import { Slider } from "@/components/ui";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices } from "@/hooks";
import { useLanguageStore } from "@/lib/i18n";
import { detectVolumeAxisLayout } from "@/lib/axisOrientation";
import { computeTemporalField, decodeCFTime, getTimeCalendarFromMeta } from "@/lib/oceanAnalytics";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { ArrayToTexture, createDataTexture } from "@/gpu/textures";
import { GetCurrentArray } from "@/lib/helpers";
import { coarsenFlatArray, parseLoc } from "@/lib/helpers";
import {
  preload2DPlaneSeries,
  preloadMultiFileSeries,
  shouldRecenterPreloadAnchor,
  startPersistentVolumePreloader,
  type PersistentVolumePreloaderHandle,
  type PreloadSeriesProgress,
} from "@/data/zarr/GetArray";
import { exitSparseCompositeIfActive } from "@/lib/sparseComposite";
import { withSuppressedPrefsSave } from "@/lib/persistPrefs";
import { showToast } from "@/lib/toast";
import { PlaybackStatusPill } from "./PlaybackStatusPill";

function formatStepLabel(
  value: number | undefined,
  unit: string | undefined,
  isTime: boolean,
  isDepth: boolean,
  idx: number,
  calendar?: string
): string {
  if (value === undefined || !Number.isFinite(value)) return `#${idx + 1}`;
  if (isTime && (unit ?? "").toLowerCase().includes("since")) {
    const decoded = decodeCFTime([value], unit, calendar)?.[0];
    if (decoded?.label) return decoded.label;
  }
  if (isDepth) {
    const absV = Math.abs(value);
    const numStr = absV >= 100 ? value.toFixed(0) : absV >= 10 ? value.toFixed(1) : value.toFixed(2);
    const rawUnit = (unit ?? "").trim();
    const low = rawUnit.toLowerCase();
    const cleanUnit =
      !rawUnit || low.includes("since")
        ? "m"
        : /^met(re|er)s?$/.test(low)
          ? "m"
          : /^centimet(re|er)s?$/.test(low)
            ? "cm"
            : /^millimet(re|er)s?$/.test(low)
              ? "mm"
              : rawUnit;
    return `${numStr} ${cleanUnit}`;
  }
  return parseLoc(value, unit, true);
}

/**
 * Sleek macOS-style floating bottom Layer / Time / Depth / Multi-file scrubber.
 * - On Flat & Sphere views: scrubs the active 3D GPU texture slice instantly (0 refetch, 60 FPS).
 * - On 4D datasets & Multi-file merged time series: provides lazy single-step switching for
 *   collapsed dimensions (e.g. time across 120 merged NetCDF files) without loading all files into RAM.
 */
export const LayerBar: React.FC = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const {
    plotOn, dataShape, dimArrays, dimNames, dimUnits, axisDimArrays, variable, zMeta, metadata, initStore,
    valueScales, scalingFactors, useF16Textures,
  } =
    useGlobalStore(
      useShallow((s) => ({
        plotOn: s.plotOn,
        dataShape: s.dataShape,
        dimArrays: s.dimArrays,
        dimNames: s.dimNames,
        dimUnits: s.dimUnits,
        axisDimArrays: s.axisDimArrays,
        variable: s.variable,
        zMeta: s.zMeta,
        metadata: s.metadata,
        initStore: s.initStore,
        valueScales: s.valueScales,
        scalingFactors: s.scalingFactors,
        useF16Textures: s.useF16Textures,
      }))
    );

  const {
    plotType, animProg, zSlice, coarsen, kernel, animate, activeFilePaths, multiFileInfo,
    sparseInfo, sparseViewMode, temporalMode, playingCollapsedDim,
    showIsoSurface, showCrossSection, showOceanPanel,
    setAnimProg, setAnimate, setPlayingCollapsedDim,
  } = usePlotStore(
    useShallow((s) => ({
      plotType: s.plotType,
      animProg: s.animProg,
      zSlice: s.zSlice,
      coarsen: s.coarsen,
      kernel: s.kernel,
      animate: s.animate,
      activeFilePaths: s.activeFilePaths,
      multiFileInfo: s.multiFileInfo,
      sparseInfo: s.sparseInfo,
      sparseViewMode: s.sparseViewMode,
      temporalMode: s.temporalMode,
      playingCollapsedDim: s.playingCollapsedDim,
      showIsoSurface: s.showIsoSurface,
      showCrossSection: s.showCrossSection,
      showOceanPanel: s.showOceanPanel,
      setAnimProg: s.setAnimProg,
      setAnimate: s.setAnimate,
      setPlayingCollapsedDim: s.setPlayingCollapsedDim,
    }))
  );

  const { ndSlices, axisMapping, isSilentFetching, isNativeBackend } = useZarrStore(
    useShallow((s) => ({
      ndSlices: s.ndSlices,
      axisMapping: s.axisMapping,
      isSilentFetching: s.isSilentFetching,
      isNativeBackend: Boolean(s.ncModule?.isNative),
    }))
  );

  const { analysisMode, analysisShape, analysisDepthRange, showAnalysisPanel } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      analysisShape: s.analysisShape,
      analysisDepthRange: s.analysisDepthRange,
      showAnalysisPanel: s.showAnalysisPanel,
    }))
  );

  const { zIdx } = useAxisIndices();
  const [fps, setFps] = useState(4);
  const [scrubMap, setScrubMap] = useState<Record<number, number | null>>({});
  const [preloadState, setPreloadState] = useState<PreloadSeriesProgress | null>(null);
  const [preloadAnchor, setPreloadAnchor] = useState(0);
  const preloadAnchorRef = useRef(0);
  const preloadTargetRef = useRef(0);
  const preloadMetaRef = useRef<{ complete: boolean; capped: boolean; target: number }>({
    complete: false,
    capped: false,
    target: 0,
  });
  const volumePreloaderRef = useRef<PersistentVolumePreloaderHandle | null>(null);
  const playDirRef = useRef<1 | -1>(1);
  const isPlayingCollapsedRef = useRef(false);
  isPlayingCollapsedRef.current = playingCollapsedDim !== null;
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const mfTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stepRef = useRef(0);

  // Active loaded 3D Z axis (instant GPU switching on Flat/Sphere; tracks 3D analysis depth range when active)
  const zValues = useMemo(() => {
    const raw = axisDimArrays[zIdx] ?? dimArrays[zIdx];
    if (!raw || raw.length === 0) return [];
    if (analysisMode && analysisDepthRange) {
      const s = Math.max(0, Math.min(raw.length - 1, analysisDepthRange[0]));
      const e = Math.max(s, Math.min(raw.length - 1, analysisDepthRange[1]));
      return Array.from(raw).slice(s, e + 1);
    }
    const sliced = Array.from(raw).slice(zSlice[0], zSlice[1] ?? undefined);
    if (coarsen && kernel?.kernelDepth > 1) {
      return Array.from(coarsenFlatArray(sliced, kernel.kernelDepth));
    }
    return sliced;
  }, [axisDimArrays, dimArrays, zIdx, zSlice, coarsen, kernel?.kernelDepth, analysisMode, analysisDepthRange]);

  const zDimName = dimNames[zIdx] ?? "";
  const zDimUnit = dimUnits[zIdx] ?? "";
  const zLayout = detectVolumeAxisLayout(zDimName, zDimUnit);
  const isZTime = zLayout === "time";
  const isZDepth = zLayout === "depth";
  const loadedZCount =
    analysisMode && analysisShape.length >= 3
      ? analysisShape[0]
      : dataShape.length >= 3
        ? dataShape[0]
        : 1;
  const hasZLayers =
    plotType !== "volume" &&
    sparseViewMode !== "composite" &&
    (analysisMode ? analysisShape.length >= 3 : dataShape.length >= 3) &&
    loadedZCount > 1 &&
    zValues.length > 1;

  // Collapsed 4D / Multi-file dimensions (not currently mapped to x, y, z and length > 1)
  const collapsedDims = useMemo(() => {
    const meta = (zMeta as any[])?.find((m) => m?.name === variable);
    const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
    const rank = fullShape.length || dimNames.length;
    if (rank < 3) return [];

    // Resolve active x, y, z indices exactly like GetArray.ts
    const mapped = [axisMapping.x, axisMapping.y, axisMapping.z].map((v) =>
      Number.isInteger(v) && v >= 0 && v < rank ? v : -1
    );
    const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter(
      (i) => !mapped.includes(i)
    );
    const active = mapped.map((m) => (m >= 0 ? m : free.shift() ?? -1));

    const extras: {
      dimIdx: number;
      name: string;
      unit: string;
      length: number;
      values: ArrayLike<number>;
      curIdx: number;
      isTime: boolean;
      isDepth: boolean;
    }[] = [];

    for (let d = 0; d < rank; d++) {
      if (active.includes(d)) continue;
      const len = fullShape[d] ?? dimArrays[d]?.length ?? 0;
      if (len <= 1) continue;
      const name = dimNames[d] ?? `dim${d}`;
      const unit = dimUnits[d] ?? "";
      const layout = detectVolumeAxisLayout(name, unit);
      const sl = ndSlices?.[d];
      const curIdx = Array.isArray(sl)
        ? Math.max(0, Math.min(len - 1, sl[0] ?? 0))
        : typeof sl === "number"
          ? Math.max(0, Math.min(len - 1, sl))
          : 0;
      extras.push({
        dimIdx: d,
        name,
        unit,
        length: len,
        values: dimArrays[d] ?? [],
        curIdx,
        isTime: layout === "time",
        isDepth: layout === "depth",
      });
    }
    return extras;
  }, [zMeta, variable, dimNames, dimUnits, dimArrays, axisMapping, ndSlices]);

  const isMultiFile = activeFilePaths.length > 1;
  // When displaying a temporal statistical field (e.g. single-layer annual mean or 3D multi-depth mean/trend),
  // hide collapsed time playback bars so users aren't presented with meaningless time scrubbing.
  // Single-layer means have hasZLayers=false AND visibleCollapsedDims=[], hiding LayerBar completely;
  // 3D multi-depth means retain the depth scrubber cleanly when viewed in Flat or Sphere.
  const isStaticTemporalOverlay = Boolean(analysisMode && temporalMode !== "raw");
  const isDepthIntegratedOverlay = Boolean(
    analysisMode &&
      (temporalMode === "vertical_mean" ||
        temporalMode === "column_inventory" ||
        temporalMode === "iso_depth" ||
        temporalMode === "iso_thickness")
  );
  const visibleCollapsedDims = useMemo(() => {
    if (!isStaticTemporalOverlay) return collapsedDims;
    return collapsedDims.filter((d) => !d.isTime && !(isDepthIntegratedOverlay && d.isDepth));
  }, [collapsedDims, isStaticTemporalOverlay, isDepthIntegratedOverlay]);
  const visible = plotOn && (hasZLayers || visibleCollapsedDims.length > 0);

  // Stop collapsed-time (or depth-integrated) playback immediately if a static derived field becomes active
  useEffect(() => {
    if (!isStaticTemporalOverlay || playingCollapsedDim === null) return;
    const playingDim = collapsedDims.find((d) => d.dimIdx === playingCollapsedDim);
    if (playingDim?.isTime || (isDepthIntegratedOverlay && playingDim?.isDepth)) {
      setPlayingCollapsedDim(null);
    }
  }, [isStaticTemporalOverlay, isDepthIntegratedOverlay, playingCollapsedDim, collapsedDims, setPlayingCollapsedDim]);

  // Primary merged time dimension eligible for eager full-series background preloading
  const primaryPreloadDim = useMemo(() => {
    if (!isMultiFile || collapsedDims.length === 0) return null;
    return collapsedDims.find((d) => d.isTime) ?? collapsedDims[0];
  }, [isMultiFile, collapsedDims]);

  // Normalized fingerprint of all slices EXCEPT the preloaded time dimension, resolving
  // missing/undefined ndSlices entries against fullShape so initial `ndSlices=[]` and
  // post-step `ndSlices=[[t,t+1],[0,nz],[0,ny],[0,nx]]` produce the EXACT same key.
  const nonTimeSliceKey = useMemo(() => {
    if (!primaryPreloadDim) return "";
    const meta = (zMeta as any[])?.find((m) => m?.name === variable);
    const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
    const rank = Math.max(fullShape.length, dimNames.length, (ndSlices || []).length);
    return Array.from({ length: rank }, (_, i) => {
      if (i === primaryPreloadDim.dimIdx) return "*";
      const sl = ndSlices?.[i];
      if (Array.isArray(sl)) return `${sl[0] ?? 0}-${sl[1] ?? fullShape[i] ?? ""}`;
      if (typeof sl === "number") return `${sl}-${sl + 1}`;
      return `0-${fullShape[i] ?? ""}`;
    }).join("|");
  }, [ndSlices, primaryPreloadDim, zMeta, variable, dimNames.length]);

  // Active depth sample index for 4D Flat/Sphere lightweight 2D-plane preloading
  const activeZCount = dataShape.length >= 3 ? dataShape[0] : 1;
  const activeZSample =
    activeZCount > 1 ? Math.min(activeZCount - 1, Math.max(0, Math.floor(animProg * activeZCount))) : 0;

  // Flat/Sphere view on 4D native datasets prioritizes lightweight 2D-plane batch preloading at active zSample
  // instead of eagerly pulling 100-depth 3D cubes; Volume view uses a bounded 3D sliding window around playhead.
  const is4DFlatSpherePreload =
    isNativeBackend &&
    (plotType === "flat" || plotType === "sphere") &&
    hasZLayers &&
    !coarsen;

  const sc0 = valueScales?.[0];
  const volumeScaleKey =
    sc0 && Number.isFinite(sc0.minVal) && Number.isFinite(sc0.maxVal)
      ? `${sc0.minVal}|${sc0.maxVal}|${scalingFactors?.[0] ?? 0}|${useF16Textures ? 1 : 0}`
      : "";

  const is4DVolumeFastPreload =
    isNativeBackend &&
    plotType === "volume" &&
    !coarsen &&
    !showOceanPanel &&
    !showAnalysisPanel &&
    !analysisMode &&
    temporalMode === "raw" &&
    dataShape.length === 3 &&
    activeZCount > 1 &&
    Boolean(volumeScaleKey);

  // Re-sync preload anchor cleanly whenever dataset/variable/dimension changes
  useEffect(() => {
    const initialIdx = primaryPreloadDim?.curIdx ?? 0;
    preloadAnchorRef.current = initialIdx;
    preloadTargetRef.current = 0;
    preloadMetaRef.current = { complete: false, capped: false, target: 0 };
    playDirRef.current = 1;
    setPreloadAnchor(initialIdx);
  }, [initStore, variable, primaryPreloadDim?.dimIdx]);

  // Persistent, non-aborting 3D Volume preloader (`volumeFrameCache` + `/api/nc/volume_frame`).
  // Intentionally omits `preloadAnchor` from deps so stepping/playing updates the anchor in-place
  // via `volumePreloaderRef.current.updateAnchor(...)` without cancelling in-flight frames or resetting progress!
  useEffect(() => {
    if (
      !plotOn ||
      !isMultiFile ||
      !is4DVolumeFastPreload ||
      !primaryPreloadDim ||
      primaryPreloadDim.length <= 1 ||
      !variable ||
      !initStore
    ) {
      volumePreloaderRef.current?.stop();
      volumePreloaderRef.current = null;
      return;
    }
    let active = true;
    const targetDimIdx = primaryPreloadDim.dimIdx;
    const targetLen = primaryPreloadDim.length;
    const startStep = Math.max(0, Math.min(targetLen - 1, primaryPreloadDim.curIdx));
    const direction = playDirRef.current;

    const handleProgress = (p: PreloadSeriesProgress) => {
      if (!active) return;
      preloadTargetRef.current = p.target;
      preloadMetaRef.current = { complete: p.complete, capped: p.capped, target: p.target };
      setPreloadState(p);
      const psNow = usePlotStore.getState();
      const zsNow = useZarrStore.getState();
      if (!zsNow.isSilentFetching) {
        if (p.complete) {
          psNow.setPlaybackStatus(null);
        } else if (psNow.playingCollapsedDim === null && p.target > 1) {
          psNow.setPlaybackStatus({
            loading: true,
            label: p.capped
              ? (zh ? "后台预缓存热窗口…" : "Caching volume window…")
              : (zh ? "后台预缓存体渲染帧…" : "Caching volume frames…"),
            cached: p.done,
            total: p.target,
          });
        } else if (psNow.playingCollapsedDim !== null && psNow.playbackStatus?.cached !== undefined) {
          psNow.setPlaybackStatus(null);
        }
      }
    };

    const kickoff = setTimeout(() => {
      if (!active) return;
      const handle = startPersistentVolumePreloader({
        dimIdx: targetDimIdx,
        length: targetLen,
        initialAnchor: startStep,
        initialDirection: direction,
        initialForwardBias: isPlayingCollapsedRef.current,
        onProgress: handleProgress,
      });
      volumePreloaderRef.current = handle;
    }, 80);

    return () => {
      active = false;
      clearTimeout(kickoff);
      volumePreloaderRef.current?.stop();
      volumePreloaderRef.current = null;
      usePlotStore.getState().setPlaybackStatus(null);
    };
  }, [
    plotOn,
    isMultiFile,
    is4DVolumeFastPreload,
    initStore,
    variable,
    primaryPreloadDim?.dimIdx,
    primaryPreloadDim?.length,
    axisMapping.x,
    axisMapping.y,
    axisMapping.z,
    nonTimeSliceKey,
    volumeScaleKey,
    zh,
  ]);

  // Playhead-centered bidirectional silent preloader for Flat/Sphere 2D planes and fallback 3D datasets:
  // - Flat/Sphere 4D: batches 8-16 lightweight 2D planes into plane2dCache (~256-1344 MB LRU, <0.2 ms hits)
  // - Fallback (coarsen / isosurface / non-native): bounded 3D sliding window in CacheStore
  const preloadZDep = is4DFlatSpherePreload ? activeZSample : -1;

  useEffect(() => {
    if (is4DVolumeFastPreload) {
      return;
    }
    if (
      !plotOn ||
      !isMultiFile ||
      !primaryPreloadDim ||
      primaryPreloadDim.length <= 1 ||
      !variable ||
      !initStore
    ) {
      setPreloadState(null);
      return;
    }
    const controller = new AbortController();
    const targetDimIdx = primaryPreloadDim.dimIdx;
    const targetLen = primaryPreloadDim.length;
    const startStep = Math.max(0, Math.min(targetLen - 1, preloadAnchor));
    const direction = playDirRef.current;

    const handleProgress = (p: PreloadSeriesProgress) => {
      if (controller.signal.aborted) return;
      preloadTargetRef.current = p.target;
      preloadMetaRef.current = { complete: p.complete, capped: p.capped, target: p.target };
      setPreloadState(p);
      const psNow = usePlotStore.getState();
      const zsNow = useZarrStore.getState();
      if (!zsNow.isSilentFetching) {
        if (p.complete) {
          psNow.setPlaybackStatus(null);
        } else if (psNow.playingCollapsedDim === null && p.target > 1) {
          psNow.setPlaybackStatus({
            loading: true,
            label: p.capped
              ? (zh ? "后台预缓存滑动窗口…" : "Caching sliding window…")
              : (zh ? "后台预缓存时间步…" : "Caching frames…"),
            cached: p.done,
            total: p.target,
          });
        } else if (psNow.playingCollapsedDim !== null && psNow.playbackStatus?.cached !== undefined) {
          psNow.setPlaybackStatus(null);
        }
      }
    };

    const kickoff = setTimeout(() => {
      if (controller.signal.aborted) return;
      const forwardBias = isPlayingCollapsedRef.current;
      if (is4DFlatSpherePreload) {
        void preload2DPlaneSeries(targetDimIdx, activeZSample, startStep, targetLen, {
          direction,
          forwardBias,
          signal: controller.signal,
          onProgress: handleProgress,
        });
      } else {
        void preloadMultiFileSeries(targetDimIdx, startStep, targetLen, {
          direction,
          forwardBias,
          signal: controller.signal,
          onProgress: handleProgress,
        });
      }
    }, 120);

    return () => {
      clearTimeout(kickoff);
      controller.abort();
      usePlotStore.getState().setPlaybackStatus(null);
    };
  }, [
    plotOn,
    isMultiFile,
    is4DVolumeFastPreload,
    initStore,
    variable,
    primaryPreloadDim?.dimIdx,
    primaryPreloadDim?.length,
    preloadAnchor,
    is4DFlatSpherePreload,
    preloadZDep,
    axisMapping.x,
    axisMapping.y,
    axisMapping.z,
    coarsen,
    kernel?.kernelDepth,
    kernel?.kernelSize,
    nonTimeSliceKey,
    zh,
  ]);

  // Keep persistent Volume preloader synced with Play/Pause transitions and freshly completed foreground loads;
  // also dismiss any stale idle background-caching pill the instant active playback begins.
  useEffect(() => {
    if (!isSilentFetching && playingCollapsedDim !== null) {
      const psNow = usePlotStore.getState();
      if (psNow.playbackStatus?.cached !== undefined) {
        psNow.setPlaybackStatus(null);
      }
    }
    if (!volumePreloaderRef.current) return;
    if (!isSilentFetching) {
      volumePreloaderRef.current.updateAnchor(
        preloadAnchorRef.current,
        playDirRef.current,
        playingCollapsedDim !== null
      );
    }
  }, [playingCollapsedDim, isSilentFetching]);

  // Publish visibility so PointProbe cleanly stacks above LayerBar
  useEffect(() => {
    usePlotStore.setState({ layerBarVisible: visible });
    return () => {
      usePlotStore.setState({ layerBarVisible: false });
    };
  }, [visible]);

  const maxZIdx = Math.max(0, zValues.length - 1);
  const curZIdx = Math.max(0, Math.min(maxZIdx, Math.round(animProg * maxZIdx)));
  stepRef.current = curZIdx;

  // Lightweight playback loop when user clicks Play on LayerBar
  useEffect(() => {
    if (!animate || !hasZLayers) {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      return;
    }
    const ms = Math.max(80, Math.round(1000 / fps));
    timerRef.current = setInterval(() => {
      const next = (stepRef.current + 1) % Math.max(1, maxZIdx + 1);
      stepRef.current = next;
      setAnimProg(maxZIdx > 0 ? next / maxZIdx : 0);
      invalidate();
    }, ms);
    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [animate, hasZLayers, maxZIdx, fps, setAnimProg]);

  const setZIdx = (idx: number) => {
    const clamped = Math.max(0, Math.min(maxZIdx, idx));
    stepRef.current = clamped;
    setAnimProg(maxZIdx > 0 ? clamped / maxZIdx : 0);
    invalidate();
  };

  const setCollapsedStep = (dimIdx: number, nextIdx: number, length: number, stopPlayback = true) => {
    const clamped = Math.max(0, Math.min(length - 1, nextIdx));
    const prevSlice = ndSlices[dimIdx];
    const prevIdx = Array.isArray(prevSlice) ? (prevSlice[0] ?? 0) : typeof prevSlice === "number" ? prevSlice : 0;
    const meta = (zMeta as any[])?.find((m) => m?.name === variable);
    const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
    const rank = Math.max(fullShape.length, dimNames.length, ndSlices.length);
    const nextSlices: [number, number][] = Array.from({ length: rank }, (_, i) => {
      const existing = ndSlices[i];
      if (Array.isArray(existing)) return [existing[0], existing[1]];
      if (typeof existing === "number") return [existing, existing + 1];
      return [0, fullShape[i] ?? 1];
    });
    nextSlices[dimIdx] = [clamped, clamped + 1];
    if (stopPlayback) {
      setAnimate(false);
      setPlayingCollapsedDim(null);
    }

    // Track playback/scrub direction & update persistent Volume preloader in-place (zero aborts!)
    // or re-center legacy Flat/Sphere/fallback preloader only when genuinely needed.
    if (primaryPreloadDim && dimIdx === primaryPreloadDim.dimIdx) {
      const nextDir: 1 | -1 = !stopPlayback ? 1 : clamped < prevIdx ? -1 : 1;
      playDirRef.current = nextDir;
      if (volumePreloaderRef.current) {
        preloadAnchorRef.current = clamped;
        volumePreloaderRef.current.updateAnchor(clamped, nextDir, !stopPlayback);
      } else {
        const metaNow = preloadMetaRef.current;
        if (
          shouldRecenterPreloadAnchor({
            clamped,
            anchor: preloadAnchorRef.current,
            length,
            target: metaNow.target || preloadTargetRef.current,
            capped: metaNow.capped,
            complete: metaNow.complete,
            stopPlayback,
          })
        ) {
          preloadAnchorRef.current = clamped;
          setPreloadAnchor(clamped);
        }
      }
    }
    // Restore raw field metadata cleanly before stepping if any overlay (sparse composite / temporal / diff / GPU analysis) is active
    exitSparseCompositeIfActive();
    const psNow = usePlotStore.getState();
    const asNow = useAnalysisStore.getState();
    if (asNow.analysisMode || psNow.temporalMode !== "raw" || psNow.diffMeta) {
      const origMeta = psNow.origFieldMeta;
      const diffMeta = psNow.diffMeta;
      const cm = useColormapStore.getState();
      if (origMeta) {
        useGlobalStore.setState({
          valueScales: [{ minVal: origMeta.minVal, maxVal: origMeta.maxVal }],
          scalingFactors: [origMeta.scaling],
        });
        cm.setFlipColormap(origMeta.flipColormap);
        cm.setColormapName(origMeta.colormapName);
        if (origMeta.plotType) {
          psNow.setPlotType(origMeta.plotType);
          if (origMeta.useOrtho !== undefined) psNow.setUseOrtho(origMeta.useOrtho);
        }
      } else if (diffMeta) {
        useGlobalStore.setState({
          valueScales: [{ minVal: diffMeta.origMin, maxVal: diffMeta.origMax }],
          scalingFactors: [diffMeta.origScaling],
        });
        if (diffMeta.origColormapName) {
          cm.setFlipColormap(Boolean(diffMeta.origFlipColormap));
          cm.setColormapName(diffMeta.origColormapName);
        }
      }
      useAnalysisStore.setState({
        analysisMode: false,
        analysisArray: new Uint8Array(1),
        analysisShape: [],
        analysisDepthRange: null,
        analysisDim: null,
        analysisInfo: undefined,
      });
      usePlotStore.setState({
        temporalMode: "raw",
        temporalSigMask: null,
        origFieldMeta: null,
        diffMeta: null,
        cScale: 1,
        cOffset: 0,
      });
    }
    // Commit ndSlices + isSilentFetching=true + silentReFetchNonce atomically so LayerBar never double-triggers effects
    useZarrStore.setState((s) => ({
      ndSlices: nextSlices,
      isSilentFetching: true,
      silentReFetchNonce: s.silentReFetchNonce + 1,
    }));
    // Warm backend RAM cache ahead of non-primary collapsed dims (e.g. 4D single-file non-multi-file).
    // For primary multi-file time dimensions, preload2DPlaneSeries / preloadMultiFileSeries already
    // owns lookahead prefetching — avoiding monolithic 3D cube double-reads & binSliceCache thrashing.
    const handledByMainPreloader = Boolean(isMultiFile && primaryPreloadDim && dimIdx === primaryPreloadDim.dimIdx);
    const ncMod = useZarrStore.getState().ncModule;
    if (!handledByMainPreloader && ncMod?.isNative && typeof ncMod.prefetchSlices === "function" && variable && length > 1 && fullShape.length >= 3) {
      const psPref = usePlotStore.getState();
      const fastSingle =
        (psPref.plotType === "flat" || psPref.plotType === "sphere") &&
        hasZLayers &&
        !psPref.coarsen;
      const aheadCount = fastSingle ? 12 : 6;
      const rankP = fullShape.length;
      const mappedP = [axisMapping.x, axisMapping.y, axisMapping.z].map((v) =>
        Number.isInteger(v) && v >= 0 && v < rankP ? v : -1
      );
      const freeP = Array.from({ length: rankP }, (_, i) => rankP - 1 - i).filter((i) => !mappedP.includes(i));
      const [_xD, _yD, zDimP] = mappedP.map((m) => (m >= 0 ? m : freeP.shift() ?? -1));
      const nzCur = dataShape.length >= 3 ? dataShape[0] : 1;
      const zSampleCur = Math.min(Math.max(0, nzCur - 1), Math.max(0, Math.floor(psPref.animProg * nzCur)));
      const dirStep = playDirRef.current;
      const slicesReq: { starts: number[]; counts: number[] }[] = [];
      for (let k = 1; k <= Math.min(aheadCount, length - 1); k++) {
        const tNext = ((clamped + dirStep * k) % length + length) % length;
        const st = nextSlices.map((sl, i) => {
          if (i === dimIdx) return tNext;
          if (fastSingle && i === zDimP) return (sl[0] ?? 0) + zSampleCur;
          return sl[0] ?? 0;
        });
        const cnt = nextSlices.map((sl, i) => {
          if (i === dimIdx) return 1;
          if (fastSingle && i === zDimP) return 1;
          return Math.max(1, (sl[1] ?? fullShape[i] ?? 1) - (sl[0] ?? 0));
        });
        slicesReq.push({ starts: st, counts: cnt });
      }
      if (slicesReq.length > 0) {
        void ncMod.prefetchSlices(variable, slicesReq, { replaceQueue: stopPlayback });
      }
    }
  };

  // Sequential async playback loop for multi-file merged time (works in Flat, Sphere & Volume!)
  // Waits for each GPU upload to finish before advancing so requests never pile up.
  useEffect(() => {
    if (!plotOn) {
      if (playingCollapsedDim !== null) setPlayingCollapsedDim(null);
      if (mfTimerRef.current) {
        clearTimeout(mfTimerRef.current);
        mfTimerRef.current = null;
      }
      return;
    }
    if (playingCollapsedDim === null) {
      if (mfTimerRef.current) {
        clearTimeout(mfTimerRef.current);
        mfTimerRef.current = null;
      }
      return;
    }
    if (isSilentFetching) return;
    const dim = collapsedDims.find((d) => d.dimIdx === playingCollapsedDim);
    if (!dim || dim.length <= 1) {
      setPlayingCollapsedDim(null);
      return;
    }
    let cancelled = false;
    const delayMs = Math.max(40, Math.round(1000 / Math.max(1, fps)));
    mfTimerRef.current = setTimeout(() => {
      if (cancelled) return;
      const next = (dim.curIdx + 1) % dim.length;
      setCollapsedStep(dim.dimIdx, next, dim.length, false);
    }, delayMs);
    return () => {
      cancelled = true;
      if (mfTimerRef.current) {
        clearTimeout(mfTimerRef.current);
        mfTimerRef.current = null;
      }
    };
  }, [plotOn, playingCollapsedDim, isSilentFetching, collapsedDims, fps, plotType, hasZLayers, setPlayingCollapsedDim]);

  const zCalendar = useMemo(
    () =>
      getTimeCalendarFromMeta(zMeta as any, zDimName) ??
      getTimeCalendarFromMeta(metadata, zDimName) ??
      getTimeCalendarFromMeta(multiFileInfo as any, zDimName),
    [zMeta, metadata, multiFileInfo, zDimName]
  );

  if (!visible) return <PlaybackStatusPill />;

  const zLabel = formatStepLabel(zValues[curZIdx], zDimUnit, isZTime, isZDepth, curZIdx, zCalendar);
  const zKindText = isZTime ? (zh ? "时间" : "Time") : isZDepth ? (zh ? "深度" : "Depth") : zDimName || (zh ? "层" : "Layer");

  const showCoverageStrip =
    hasZLayers &&
    Boolean(sparseInfo) &&
    sparseInfo!.validCounts.length > 4 &&
    sparseInfo!.validCounts.length === zValues.length;
  const maxCov = showCoverageStrip
    ? Math.max(1, ...sparseInfo!.validCounts)
    : 1;

  return (
    <>
    <div
      className="fixed bottom-[56px] left-1/2 -translate-x-1/2 z-[56] flex flex-col items-center gap-1 max-w-[calc(100vw-268px)] select-none"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Mini observation coverage sparkline for sparse datasets (e.g. SOCATv2025 660 months) */}
      {showCoverageStrip && (
        <div
          className="flex items-end gap-px h-[18px] w-[min(420px,62vw)] px-2 py-0.5 rounded-t-xl rounded-b-sm border border-[var(--glass-border)] bg-[var(--glass-bg)] backdrop-blur-xl cursor-pointer shadow-sm"
          title={zh ? `观测覆盖率时间条（共 ${sparseInfo!.emptyCount} 个空月；点击任意位置跳转）` : `Observation coverage (${sparseInfo!.emptyCount} empty slices; click to jump)`}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
            setAnimate(false);
            setZIdx(Math.round(frac * maxZIdx));
          }}
        >
          {(() => {
            const counts = sparseInfo!.validCounts;
            const n = counts.length;
            const bins = Math.min(n, 132);
            return Array.from({ length: bins }, (_, bi) => {
              const i0 = Math.floor((bi * n) / bins);
              const i1 = Math.max(i0 + 1, Math.floor(((bi + 1) * n) / bins));
              let best = 0;
              let hasCur = false;
              let hasPeak = false;
              for (let k = i0; k < i1; k++) {
                if (counts[k] > best) best = counts[k];
                if (k === curZIdx) hasCur = true;
                if (k === sparseInfo!.peakIdx) hasPeak = true;
              }
              const hPct = best > 0 ? Math.max(18, Math.round((best / maxCov) * 100)) : 0;
              return (
                <div
                  key={bi}
                  className={`flex-1 rounded-[1px] transition-colors ${
                    hasCur
                      ? "bg-slate-900 dark:bg-white"
                      : best === 0
                        ? "bg-rose-500/20 h-[2px]"
                        : hasPeak
                          ? "bg-amber-400/90"
                          : "bg-sky-400/75"
                  }`}
                  style={best > 0 || hasCur ? { height: `${Math.max(hasCur ? 100 : hPct, 18)}%` } : undefined}
                />
              );
            });
          })()}
        </div>
      )}
    <div
      className="flex items-center gap-2.5 max-w-full overflow-x-auto no-scrollbar rounded-full border border-[var(--glass-border)] bg-[var(--glass-bg)] backdrop-blur-2xl px-3 py-1.5 text-[11px] text-popover-foreground shadow-[0_8px_24px_var(--glass-shadow)] transition-all duration-200"
    >
      {/* Active GPU Z-layer scrubber (instant 60 FPS on Flat & Sphere) */}
      {hasZLayers && (
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1 text-muted-foreground font-medium shrink-0">
            {isZTime ? <Clock className="size-3.5 text-sky-600 dark:text-sky-400" /> : <Layers className="size-3.5 text-sky-600 dark:text-sky-400" />}
            <span className="hidden sm:inline">{zKindText}</span>
          </span>

          <div className="inline-flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={() => { setAnimate(false); setZIdx(curZIdx - 1); }}
              disabled={curZIdx <= 0}
              className="size-6 rounded-full inline-flex items-center justify-center hover:bg-muted disabled:opacity-35 cursor-pointer transition-colors"
              title={zh ? "上一层" : "Previous layer"}
            >
              <ChevronLeft className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setAnimate(!animate)}
              className="size-6 rounded-full inline-flex items-center justify-center bg-primary/15 hover:bg-primary/25 text-primary cursor-pointer transition-colors"
              title={animate ? (zh ? "暂停" : "Pause") : (zh ? "播放" : "Play")}
            >
              {animate ? <Pause className="size-3" /> : <Play className="size-3 translate-x-[0.5px]" />}
            </button>
            <button
              type="button"
              onClick={() => { setAnimate(false); setZIdx(curZIdx + 1); }}
              disabled={curZIdx >= maxZIdx}
              className="size-6 rounded-full inline-flex items-center justify-center hover:bg-muted disabled:opacity-35 cursor-pointer transition-colors"
              title={zh ? "下一层" : "Next layer"}
            >
              <ChevronRight className="size-3.5" />
            </button>
          </div>

          <Slider
            value={[curZIdx]}
            min={0}
            max={maxZIdx}
            step={1}
            className="w-28 sm:w-44 md:w-52 shrink-0"
            onValueChange={(vals: number[]) => {
              const v = Array.isArray(vals) ? vals[0] : 0;
              setAnimate(false);
              setZIdx(v);
            }}
          />

          <span className="font-mono tabular-nums font-semibold text-foreground whitespace-nowrap">
            {zLabel}
          </span>
          <span className="font-mono tabular-nums text-[10px] text-muted-foreground whitespace-nowrap">
            {curZIdx + 1}/{zValues.length}
          </span>
        </div>
      )}

      {/* Collapsed 4D / Multi-file merged time dimension (lazy single-step loader) */}
      {visibleCollapsedDims.map((d, idx) => {
        const previewIdx = scrubMap[d.dimIdx] ?? d.curIdx;
        const dCal =
          getTimeCalendarFromMeta(zMeta as any, d.name) ??
          getTimeCalendarFromMeta(metadata, d.name) ??
          getTimeCalendarFromMeta(multiFileInfo as any, d.name);
        const label = formatStepLabel(d.values[previewIdx], d.unit, d.isTime, d.isDepth, previewIdx, dCal);
        const kind = d.isTime ? (zh ? "时间" : "Time") : d.isDepth ? (zh ? "深度" : "Depth") : d.name;
        const showMultiBadge = isMultiFile && (d.isTime || idx === 0);
        const skippedCount = multiFileInfo?.skippedFiles?.length ?? 0;
        const fileCountDisp = multiFileInfo?.fileCount ?? activeFilePaths.length;
        const useSlider = d.length > 24;
        return (
          <React.Fragment key={d.dimIdx}>
            {(hasZLayers || idx > 0) && <span className="h-4 w-px bg-border/70 shrink-0" />}
            <div
              className="flex items-center gap-1.5 shrink-0"
              title={
                showMultiBadge
                  ? zh
                    ? `多文件虚拟合并（${fileCountDisp} 个文件${multiFileInfo?.dateStart && multiFileInfo?.dateEnd ? `，${multiFileInfo.dateStart} ~ ${multiFileInfo.dateEnd}` : ""}）${skippedCount > 0 ? `\n已自动跳过 ${skippedCount} 个异构文件：${multiFileInfo!.skippedFiles.slice(0, 3).join("、")}` : ""}${
                        preloadState
                          ? preloadState.complete
                            ? preloadState.capped
                              ? `\n后台已预缓存 ${preloadState.target}/${preloadState.total} 步（受内存上限保护）`
                              : `\n全部 ${preloadState.total} 个时间步已后台缓存至内存，播放零卡顿`
                            : `\n后台静默预加载中：${preloadState.done}/${preloadState.target} 步`
                          : ""
                      }`
                    : `Virtual multi-file merge (${fileCountDisp} files)${skippedCount > 0 ? ` · skipped ${skippedCount} mismatched file(s)` : ""}${
                        preloadState
                          ? preloadState.complete
                            ? preloadState.capped
                              ? ` · Preloaded ${preloadState.target}/${preloadState.total} steps (RAM-capped)`
                              : ` · All ${preloadState.total} steps cached in RAM`
                            : ` · Background caching ${preloadState.done}/${preloadState.target}`
                          : ""
                      }`
                  : undefined
              }
            >
              {showMultiBadge && (
                <button
                  type="button"
                  onClick={() => {
                    if (isNativeBackend) usePlotStore.getState().setShowDiskCacheModal(true);
                  }}
                  className={`inline-flex items-center gap-1 rounded-full bg-sky-500/15 border border-sky-500/30 px-2 py-0.5 text-[10px] font-mono tabular-nums font-medium text-sky-700 dark:text-sky-400 whitespace-nowrap ${
                    isNativeBackend ? "hover:bg-sky-500/25 cursor-pointer transition-colors" : "cursor-default"
                  }`}
                  title={isNativeBackend ? (zh ? "点击管理本地 SSD 二级缓存" : "Click to configure Local SSD Disk L2 Cache") : undefined}
                >
                  <Files className="size-3" />
                  {fileCountDisp}
                  {skippedCount > 0 && (
                    <span className="text-amber-700 dark:text-amber-400">-{skippedCount}</span>
                  )}
                  {preloadState && preloadState.target > 1 && (
                    preloadState.complete ? (
                      <span
                        className="ml-0.5 text-emerald-600 dark:text-emerald-400 font-semibold"
                        title={
                          preloadState.capped
                            ? (zh
                                ? `内存热窗口已缓存 ${preloadState.target}/${preloadState.total} 步（其余由本地 SSD 二级缓存加速）`
                                : `Hot RAM window ready (${preloadState.target}/${preloadState.total}; SSD Disk L2 accelerates remaining steps)`)
                            : (zh ? "全部时间步已后台缓存完毕" : "All steps cached in RAM")
                        }
                      >
                        {preloadState.capped ? `${preloadState.target}✓` : "✓"}
                      </span>
                    ) : (
                      <span className="ml-0.5 inline-flex items-center gap-1 text-[9.5px] text-sky-600 dark:text-sky-300">
                        <span className="size-1.5 rounded-full bg-sky-400 animate-pulse" />
                        {preloadState.done}/{preloadState.target}
                      </span>
                    )
                  )}
                </button>
              )}
              <span className="text-muted-foreground font-medium whitespace-nowrap">{kind}</span>
              <button
                type="button"
                onClick={() => setCollapsedStep(d.dimIdx, d.curIdx - 1, d.length)}
                disabled={d.curIdx <= 0}
                className="size-6 rounded-full inline-flex items-center justify-center hover:bg-muted disabled:opacity-35 cursor-pointer transition-colors"
                title={zh ? "上一步（无缝切换）" : "Previous step"}
              >
                <ChevronLeft className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setPlayingCollapsedDim(playingCollapsedDim === d.dimIdx ? null : d.dimIdx)}
                className="size-6 rounded-full inline-flex items-center justify-center bg-primary/15 hover:bg-primary/25 text-primary cursor-pointer transition-colors"
                title={
                  playingCollapsedDim === d.dimIdx
                    ? (zh ? "暂停多文件时间播放" : "Pause time playback")
                    : (zh ? "按时间播放（保留当前深度层 / 体渲染 OMZ 裁剪）" : "Play across merged time (preserves depth & OMZ clip)")
                }
              >
                {playingCollapsedDim === d.dimIdx ? <Pause className="size-3" /> : <Play className="size-3 translate-x-[0.5px]" />}
              </button>
              {useSlider ? (
                <>
                  <Slider
                    value={[previewIdx]}
                    min={0}
                    max={Math.max(0, d.length - 1)}
                    step={1}
                    className="w-24 sm:w-32 shrink-0"
                    onValueChange={(vals: number[]) => {
                      const v = Array.isArray(vals) ? vals[0] : 0;
                      setScrubMap((prev) => ({ ...prev, [d.dimIdx]: v }));
                    }}
                    onValueCommit={(vals: number[]) => {
                      const v = Array.isArray(vals) ? vals[0] : 0;
                      setScrubMap((prev) => ({ ...prev, [d.dimIdx]: null }));
                      if (v !== d.curIdx) setCollapsedStep(d.dimIdx, v, d.length);
                    }}
                  />
                  <span className="font-mono tabular-nums font-semibold text-foreground whitespace-nowrap">
                    {label}
                  </span>
                </>
              ) : (
                <select
                  value={d.curIdx}
                  onChange={(e) => setCollapsedStep(d.dimIdx, Number(e.target.value), d.length)}
                  className="h-6 rounded-full bg-muted/70 border border-border/50 px-2 text-[10.5px] font-mono tabular-nums text-foreground outline-none cursor-pointer max-w-[130px]"
                  aria-label={kind}
                >
                  {Array.from({ length: d.length }, (_, k) => (
                    <option key={k} value={k}>
                      {formatStepLabel(d.values[k], d.unit, d.isTime, d.isDepth, k, dCal)}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                onClick={() => setCollapsedStep(d.dimIdx, d.curIdx + 1, d.length)}
                disabled={d.curIdx >= d.length - 1}
                className="size-6 rounded-full inline-flex items-center justify-center hover:bg-muted disabled:opacity-35 cursor-pointer transition-colors"
                title={zh ? "下一步（懒加载）" : "Next step"}
              >
                <ChevronRight className="size-3.5" />
              </button>
              <span className="font-mono tabular-nums text-[10px] text-muted-foreground whitespace-nowrap">
                {previewIdx + 1}/{d.length}
              </span>
            </div>
          </React.Fragment>
        );
      })}

      {/* One-click Raw / Anomaly / Detrended residual toggle for 3D time data */}
      {isZTime && zValues.length >= 6 && (
        <>
          <span className="h-4 w-px bg-border/70 shrink-0" />
          <div className="flex items-center gap-0.5 rounded-full bg-muted/60 p-0.5 shrink-0" title={zh ? "一键切换原始值 / 月距平 / 去趋势残差（自动使用对称发散色标）" : "Quick toggle Raw / Anomaly / Detrended"}>
            {([
              ["raw", zh ? "原始" : "Raw"],
              ["anomaly", zh ? "距平" : "Anom"],
              ["detrended", zh ? "去趋势" : "Detr"],
            ] as const).map(([mKey, mLbl]) => {
              const active = temporalMode === mKey;
              return (
                <button
                  key={mKey}
                  type="button"
                  onClick={() => {
                    exitSparseCompositeIfActive();
                    const p = usePlotStore.getState();
                    const g = useGlobalStore.getState();
                    const cm = useColormapStore.getState();
                    if (mKey === "raw") {
                      p.setTemporalMode("raw");
                      p.setTemporalSigMask(null);
                      if (p.origFieldMeta) {
                        useGlobalStore.setState({
                          valueScales: [{ minVal: p.origFieldMeta.minVal, maxVal: p.origFieldMeta.maxVal }],
                          scalingFactors: [p.origFieldMeta.scaling],
                        });
                        cm.setFlipColormap(p.origFieldMeta.flipColormap);
                        cm.setColormapName(p.origFieldMeta.colormapName);
                        if (p.origFieldMeta.plotType) {
                          p.setPlotType(p.origFieldMeta.plotType);
                          if (p.origFieldMeta.useOrtho !== undefined) p.setUseOrtho(p.origFieldMeta.useOrtho);
                        }
                        p.setOrigFieldMeta(null);
                      } else if (p.diffMeta) {
                        useGlobalStore.setState({
                          valueScales: [{ minVal: p.diffMeta.origMin, maxVal: p.diffMeta.origMax }],
                          scalingFactors: [p.diffMeta.origScaling],
                        });
                        if (p.diffMeta.origColormapName) {
                          cm.setFlipColormap(Boolean(p.diffMeta.origFlipColormap));
                          cm.setColormapName(p.diffMeta.origColormapName);
                        }
                      }
                      p.setDiffMeta(null);
                      useAnalysisStore.setState({
                        analysisMode: false,
                        analysisArray: new Uint8Array(1),
                        analysisShape: [],
                        analysisDepthRange: null,
                        analysisInfo: { operation: undefined, kernelOp: undefined } as any,
                      });
                      p.setCScale(1);
                      p.setCOffset(0);
                      createDataTexture();
                      invalidate();
                      showToast(zh ? "已恢复原始场" : "Restored raw field", "info");
                      return;
                    }
                    // If coming from Diff mode, restore original field metadata and clear diffMeta BEFORE saving origFieldMeta
                    if (p.diffMeta) {
                      const dm = p.diffMeta;
                      useGlobalStore.setState({
                        valueScales: [{ minVal: dm.origMin, maxVal: dm.origMax }],
                        scalingFactors: [dm.origScaling],
                      });
                      if (dm.origColormapName) {
                        cm.setFlipColormap(Boolean(dm.origFlipColormap));
                        cm.setColormapName(dm.origColormapName);
                      }
                      p.setDiffMeta(null);
                    }
                    const gFresh = useGlobalStore.getState();
                    const cmFresh = useColormapStore.getState();
                    let raw: ArrayLike<number> | null = null;
                    try { raw = GetCurrentArray(); } catch { raw = null; }
                    if (!raw || gFresh.dataShape.length !== 3) return;
                    if (!usePlotStore.getState().origFieldMeta) {
                      p.setOrigFieldMeta({
                        minVal: gFresh.valueScales[0]?.minVal ?? 0,
                        maxVal: gFresh.valueScales[0]?.maxVal ?? 1,
                        scaling: gFresh.scalingFactors[0] ?? 0,
                        colormapName: cmFresh.colormapName,
                        flipColormap: cmFresh.flipColormap,
                        plotType: p.plotType,
                        useOrtho: p.useOrtho,
                      });
                    }
                    const rawTimeArr = gFresh.dimArrays[zIdx] ?? [];
                    const zSl = p.zSlice;
                    const slicedTimeArr = Array.from(rawTimeArr).slice(zSl[0] ?? 0, zSl[1] ?? undefined);
                    const activeTimeArr =
                      p.coarsen && p.kernel?.kernelDepth > 1
                        ? Array.from(coarsenFlatArray(slicedTimeArr, p.kernel.kernelDepth))
                        : slicedTimeArr;
                    const tCal =
                      getTimeCalendarFromMeta(gFresh.zMeta as any, gFresh.dimNames[zIdx]) ??
                      getTimeCalendarFromMeta(gFresh.metadata, gFresh.dimNames[zIdx]) ??
                      getTimeCalendarFromMeta(p.multiFileInfo as any, gFresh.dimNames[zIdx]);
                    const res = computeTemporalField(
                      raw,
                      gFresh.dataShape,
                      activeTimeArr,
                      gFresh.dimUnits[zIdx],
                      mKey,
                      tCal ? { calendar: tCal } : undefined
                    );
                    if (!res) {
                      showToast(zh ? "当前时间序列不足以计算该场" : "Insufficient time steps for this mode", "warn");
                      return;
                    }
                    const targetShape = res.shape.length === 2 ? [1, res.shape[0], res.shape[1]] : [...res.shape];
                    const sym = Math.max(Math.abs(res.minVal), Math.abs(res.maxVal)) || 1;
                    const origScaling = usePlotStore.getState().origFieldMeta?.scaling ?? (gFresh.scalingFactors[0] ?? 0);
                    p.setTemporalMode(mKey);
                    p.setTemporalSigMask(null);
                    useAnalysisStore.setState({
                      analysisMode: true,
                      analysisArray: res.data,
                      analysisShape: targetShape,
                      analysisDepthRange: null,
                      analysisInfo: { operation: zh ? res.labelZh : res.labelEn, kernelOp: undefined } as any,
                    });
                    useGlobalStore.setState({
                      valueScales: [{ minVal: -sym, maxVal: sym }],
                      scalingFactors: [origScaling],
                    });
                    withSuppressedPrefsSave(() => {
                      cm.setColormapName("balance");
                    });
                    p.setCScale(1);
                    p.setCOffset(0);
                    const tex = ArrayToTexture({ data: res.data, shape: targetShape }, { minVal: -sym, maxVal: sym }, gFresh.useF16Textures);
                    if (tex) gFresh.setMainTextures(tex);
                    invalidate();
                    showToast(zh ? `已切换至${res.labelZh}` : `Switched to ${res.labelEn}`, "success");
                  }}
                  className={`h-5 px-2 rounded-full text-[10px] font-medium cursor-pointer transition-all ${
                    active ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {mLbl}
                </button>
              );
            })}
          </div>
        </>
      )}

      {/* Unified playback speed settings popover (replaces redundant right-rail PlayButton) */}
      <span className="h-4 w-px bg-border/70 shrink-0" />
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="size-6 rounded-full inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/70 cursor-pointer transition-colors shrink-0"
            title={zh ? "播放速度设置" : "Playback speed"}
          >
            <Settings2 className="size-3.5" />
          </button>
        </PopoverTrigger>
        <PopoverContent side="top" align="end" sideOffset={8} className="w-[180px] p-2.5 text-[11px] space-y-2 rounded-xl border border-border bg-popover shadow-xl z-[70]">
          <div className="flex items-center justify-between font-medium">
            <span>{zh ? "播放帧率" : "Speed (FPS)"}</span>
            <span className="font-mono text-primary">{fps} fps</span>
          </div>
          <div className="grid grid-cols-6 gap-1">
            {[1, 2, 4, 6, 10, 15].map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setFps(v)}
                className={`h-6 rounded font-mono text-[10.5px] cursor-pointer transition-colors ${
                  fps === v ? "bg-primary text-primary-foreground" : "bg-muted/60 hover:bg-muted text-foreground"
                }`}
              >
                {v}
              </button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </div>
    </div>
    <PlaybackStatusPill />
    </>
  );
};
