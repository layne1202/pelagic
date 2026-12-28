"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import {
  Activity,
  Download,
  Layers,
  Loader2,
  RotateCcw,
  SlidersHorizontal,
  Waves,
} from "lucide-react";
import { Button } from "@/components/ui/button-enhanced";
import { InfoTip } from "./InfoTip";
import { ScientificHeatmapChart, ScientificLineBandChart } from "./Scientific2DChart";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAxisIndices, useGeoDimAxis } from "@/hooks";
import { useLanguageStore } from "@/lib/i18n";
import { GetCurrentArray, coarsenFlatArray } from "@/lib/helpers";
import {
  detectVolumeAxisLayout,
  getToolSeriesCapabilities,
  resolveRegionSliceIndices,
} from "@/lib/axisOrientation";
import { BASIN_BY_ID, OCEAN_BASINS } from "@/lib/oceanBasins";
import {
  applyDisplayUnitConversion,
  formatDisplayUnit,
  inverseDisplayUnitConversion,
  type UnitConversion,
} from "@/lib/unitConversion";
import { getDisplayUnitOpts } from "./colorbarUtils";
import {
  computeVerticalDiagnosticField,
  computeZonalMeridionalMean,
  normalizeDepthAxis,
  type IsoCompare,
  type MeanAxis,
  type RegionScope,
  type VerticalMetric,
} from "@/lib/verticalDiagnostics";
import type { TemporalMode } from "@/lib/oceanAnalytics";
import type {
  NativeNetCDFClient,
  OmzVolumeSeriesResult,
} from "@/data/loaders/loadNativeNetCDF";

export interface VerticalDerivedPayload {
  data: Float32Array;
  shape: [number, number];
  minVal: number;
  maxVal: number;
  temporalMode: TemporalMode;
  opLabel: string;
  unitSuffix?: string;
  diverging?: boolean;
}

export interface VerticalDiagTabProps {
  onApplyDerivedField: (payload: VerticalDerivedPayload) => void;
  onRestoreOriginal: () => void;
  onExportDerivedNc?: () => void;
  exportBusy?: boolean;
  onChartPresenceChange?: (has2DChart: boolean) => void;
  showInlineActionStrip?: boolean;
}

type VerticalSubMode = "integral" | "iso" | "section";

interface SectionChartState {
  is3D: boolean;
  axis: MeanAxis;
  scopeLabel: string;
  title: string;
  subtitle: string;
  unit: string;
  // 3D heatmap fields
  matrix?: (number | null)[][];
  xValues?: (number | null)[];
  yValues?: (number | null)[];
  // 2D 1D line-band fields
  lineX?: number[];
  lineValues?: (number | null)[];
  lineStds?: (number | null)[];
}

function fmtSmart(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a >= 1e5) return v.toExponential(2);
  if (a >= 1000) return v.toFixed(0);
  if (a >= 10) return v.toFixed(Math.min(digits, 1));
  return v.toFixed(digits);
}

function normalizeUnitHint(rawUnit?: string): string {
  return (rawUnit ?? "")
    .toLowerCase()
    .replace(/⁻/g, "-")
    .replace(/³/g, "3")
    .replace(/²/g, "2")
    .replace(/¹/g, "1")
    .replace(/μ/g, "µ")
    .replace(/\*\*/g, "^")
    .replace(/[−–]/g, "-")
    .replace(/\^/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function alignCoordsToLength(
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

/**
 * Unit- and bounds-aware smart threshold estimator for Isosurface / OMZ diagnostics.
 * Selects a physically meaningful default in native units (e.g. O₂: 0.06 mol/m³, 1.34 mL/L,
 * 1.92 mg/L, 60 µmol/kg; Temp: 293.15 K, 20 °C), validates it against actual data min/max
 * (falling back to data median when out of bounds), and converts to active display units.
 */
export function guessSmartThreshold(
  variable: string | undefined,
  rawArr: ArrayLike<number> | null,
  scaleFactor: number,
  nativeUnit?: string,
  unitConversion?: UnitConversion | null
): number {
  let dataMin = Infinity;
  let dataMax = -Infinity;
  let dataMed: number | null = null;
  if (rawArr && rawArr.length > 0) {
    const stride = Math.max(1, Math.floor(rawArr.length / 2048));
    const samples: number[] = [];
    for (let i = 0; i < rawArr.length; i += stride) {
      const v = Number(rawArr[i]) * scaleFactor;
      if (Number.isFinite(v)) {
        samples.push(v);
        if (v < dataMin) dataMin = v;
        if (v > dataMax) dataMax = v;
      }
    }
    if (samples.length > 0) {
      samples.sort((a, b) => a - b);
      dataMed = samples[Math.floor(samples.length / 2)];
    }
  }

  const vn = (variable ?? "").toLowerCase();
  const u = normalizeUnitHint(nativeUnit);
  let nativeDefault: number | null = null;

  if (/(^|[^a-z])(o2|oxy|do|doxy|dissolved.?oxygen|o_an|o_mn)([^a-z]|$)/.test(vn)) {
    const hasPerM3 = u.includes("m-3") || u.includes("/m3");
    const hasPerKg = u.includes("kg-1") || u.includes("/kg");
    const hasPerL = u.includes("l-1") || u.includes("/l");
    const isMicroOrMilliMol = u.includes("mmol") || u.includes("umol") || u.includes("µmol") || u.includes("micromol");
    if (!isMicroOrMilliMol && /(?:^|[\s/])mol(?:\b|[\s/-])/.test(u) && hasPerM3) {
      nativeDefault = 0.06;
    } else if (!isMicroOrMilliMol && /(?:^|[\s/])mol(?:\b|[\s/-])/.test(u) && hasPerKg) {
      nativeDefault = 6e-5;
    } else if (u.includes("ml") && hasPerL) {
      nativeDefault = 1.34;
    } else if (u.includes("mg") && hasPerL) {
      nativeDefault = 1.92;
    } else {
      nativeDefault = 60;
    }
  } else if (/(temp|sst|thetao|tos|t_an|t_mn)/.test(vn)) {
    if (u === "k" || u === "degk" || u === "deg_k" || u.includes("kelvin")) {
      nativeDefault = 293.15;
    } else if (u === "f" || u === "°f" || u === "degf" || u.includes("fahrenheit")) {
      nativeDefault = 68;
    } else {
      nativeDefault = 20;
    }
  }

  let chosenNative: number;
  const hasBounds = Number.isFinite(dataMin) && Number.isFinite(dataMax);
  if (nativeDefault !== null && (!hasBounds || (nativeDefault >= dataMin && nativeDefault <= dataMax))) {
    chosenNative = nativeDefault;
  } else if (dataMed !== null && Number.isFinite(dataMed)) {
    chosenNative = Number(dataMed.toPrecision(3));
  } else if (nativeDefault !== null) {
    chosenNative = nativeDefault;
  } else {
    chosenNative = 0;
  }

  const disp = applyDisplayUnitConversion(chosenNative, unitConversion, {
    isDelta: false,
    isPercent: false,
  });
  if (!Number.isFinite(disp)) return 0;
  if (Math.abs(disp) < 1e-12) return 0;
  return Number(disp.toPrecision(5));
}

function normLon180Local(lon: number): number {
  let v = (((lon + 180) % 360) + 360) % 360 - 180;
  if (v === -180 && lon > 0) v = 180;
  return v;
}

/**
 * Orders spatial coordinates ascending, unwraps antimeridian-crossing longitude domains
 * (so e.g. 150°E..120°W plots continuously as 150..240 instead of splitting across ±180°),
 * and trims all-NaN outer margins on regional sections.
 */
export function orderAndTrimSectionCoords(params: {
  coords: number[];
  hasFiniteAtIndex: boolean[];
  isLongitude: boolean;
}): Array<{ c: number; idx: number }> {
  const { coords, hasFiniteAtIndex, isLongitude } = params;
  const base = coords
    .map((c, idx) => ({ c, idx, valid: Boolean(hasFiniteAtIndex[idx]) }))
    .filter((o) => Number.isFinite(o.c));
  if (base.length === 0) return [];

  if (isLongitude) {
    const validOnly = base
      .filter((o) => o.valid)
      .map((o) => ({ ...o, lon180: normLon180Local(o.c) }))
      .sort((a, b) => a.lon180 - b.lon180);

    if (validOnly.length >= 2) {
      // Find largest empty longitude gap on the circle [-180, 180)
      let maxGap = -1;
      let maxGapIdx = -1; // gap between validOnly[k] and validOnly[(k+1)%m]
      const m = validOnly.length;
      for (let k = 0; k < m; k++) {
        const cur = validOnly[k].lon180;
        const nxt = k + 1 < m ? validOnly[k + 1].lon180 : validOnly[0].lon180 + 360;
        const gap = nxt - cur;
        if (gap > maxGap) {
          maxGap = gap;
          maxGapIdx = k;
        }
      }
      // If largest empty gap is strictly interior (not the wrap-around gap across ±180°) and sizable (> 15°),
      // the valid region crosses ±180° -> unwrap longitudes <= gapLeft by +360°!
      if (maxGapIdx >= 0 && maxGapIdx < m - 1 && maxGap > 15) {
        const gapLeft = validOnly[maxGapIdx].lon180;
        const unwrapped = base
          .map((o) => {
            const l = normLon180Local(o.c);
            return { c: l <= gapLeft + 1e-6 ? l + 360 : l, idx: o.idx, valid: o.valid };
          })
          .sort((a, b) => a.c - b.c);
        const firstV = unwrapped.findIndex((o) => o.valid);
        let lastV = unwrapped.length - 1;
        while (lastV >= 0 && !unwrapped[lastV].valid) lastV--;
        if (firstV >= 0 && lastV >= firstV) {
          return unwrapped.slice(firstV, lastV + 1).map(({ c, idx }) => ({ c, idx }));
        }
        return unwrapped.map(({ c, idx }) => ({ c, idx }));
      }
    }
  }

  const sorted = [...base].sort((a, b) => a.c - b.c);
  const firstValid = sorted.findIndex((o) => o.valid);
  if (firstValid < 0) {
    return sorted.map(({ c, idx }) => ({ c, idx }));
  }
  let lastValid = sorted.length - 1;
  while (lastValid >= 0 && !sorted[lastValid].valid) lastValid--;
  return sorted.slice(firstValid, lastValid + 1).map(({ c, idx }) => ({ c, idx }));
}

export const VerticalDiagTab: React.FC<VerticalDiagTabProps> = ({
  onApplyDerivedField,
  onRestoreOriginal,
  onExportDerivedNc,
  exportBusy = false,
  onChartPresenceChange,
  showInlineActionStrip = true,
}) => {
  const zh = useLanguageStore((s) => s.language === "zh");

  const {
    initStore,
    variable,
    units,
    dataShape,
    dimNames,
    dimUnits,
    scalingFactors,
    dimArrays,
    zMeta,
  } = useGlobalStore(
    useShallow((s) => ({
      initStore: s.initStore,
      variable: s.variable,
      units: s.units,
      dataShape: s.dataShape,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      scalingFactors: s.scalingFactors,
      dimArrays: s.dimArrays,
      zMeta: s.zMeta,
    }))
  );

  const {
    selectedBasinId,
    customRegionBox,
    multiFileInfo,
    unitConversion,
    zSlice,
    temporalMode,
    diffMeta,
    coarsen,
    kernel,
    animProg,
  } = usePlotStore(
    useShallow((s) => ({
      selectedBasinId: s.selectedBasinId,
      customRegionBox: s.customRegionBox,
      multiFileInfo: s.multiFileInfo,
      unitConversion: s.unitConversion,
      zSlice: s.zSlice,
      temporalMode: s.temporalMode,
      diffMeta: s.diffMeta,
      coarsen: s.coarsen,
      kernel: s.kernel,
      animProg: s.animProg,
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

  const ncModule = useZarrStore((s) => s.ncModule) as NativeNetCDFClient | null;
  const ndSlices = useZarrStore((s) => s.ndSlices);
  const axisMapping = useZarrStore((s) => s.axisMapping);
  const { zIdx } = useAxisIndices();
  const { xArray, rawYArray, zArray } = useGeoDimAxis();

  const fullZArray = useMemo(
    () => dimArrays[zIdx]?.slice(zSlice[0], zSlice[1] ?? undefined) ?? zArray,
    [dimArrays, zIdx, zSlice, zArray]
  );

  const isDepth = useMemo(
    () => detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === "depth",
    [dimNames, dimUnits, zIdx]
  );
  const isDepth3D = Boolean(isDepth && dataShape.length >= 3 && dataShape[0] >= 2);
  const isTime3D = Boolean(!isDepth && dataShape.length >= 3 && dataShape[0] >= 2);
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
  const isMultiTimeMerged = Boolean(
    ncModule?.isNative &&
      multiFileInfo &&
      multiFileInfo.fileCount > 1 &&
      multiFileInfo.timeDim
  );
  const canOmzSeries = Boolean(
    ncModule?.isNative &&
      typeof ncModule.getOmzVolumeSeries === "function" &&
      isDepth3D &&
      (isMultiTimeMerged || toolCap.hasTimeSeries)
  );

  const normZ = useMemo(() => {
    if (!isDepth || !fullZArray || fullZArray.length === 0) return null;
    return normalizeDepthAxis(fullZArray, dimUnits[zIdx]);
  }, [isDepth, fullZArray, dimUnits, zIdx]);

  const colMinD = normZ && normZ.depthsM.length > 0 ? normZ.depthsM[0] : 0;
  const colMaxD =
    normZ && normZ.depthsM.length > 0 ? normZ.depthsM[normZ.depthsM.length - 1] : 5000;

  const rawScaling =
    usePlotStore.getState().origFieldMeta?.scaling ??
    useAnalysisStore.getState().originalScalingFactor ??
    (scalingFactors[0] ?? 0);
  const rawSf = Math.pow(10, rawScaling);
  const nativeUnit = units[0] || "";
  const displayNativeUnit = formatDisplayUnit(nativeUnit, unitConversion, {
    isDelta: false,
    isPercent: false,
  });

  // Sub-mode switcher
  const [subMode, setSubMode] = useState<VerticalSubMode>(() =>
    isDepth3D ? "integral" : "section"
  );

  // Sub-mode 1: Integral / Vertical Mean
  const [intMetric, setIntMetric] = useState<"vertical_mean" | "column_inventory">(
    "vertical_mean"
  );
  const [depthMinStr, setDepthMinStr] = useState(() => String(Math.round(colMinD)));
  const [depthMaxStr, setDepthMaxStr] = useState(() =>
    String(Math.round(Math.min(colMaxD, 1000)))
  );
  const [useMultiAvg, setUseMultiAvg] = useState(false);
  const [mfYearStart, setMfYearStart] = useState<string>(() =>
    multiFileInfo?.yearMin !== null && multiFileInfo?.yearMin !== undefined
      ? String(multiFileInfo.yearMin)
      : ""
  );
  const [mfYearEnd, setMfYearEnd] = useState<string>(() =>
    multiFileInfo?.yearMax !== null && multiFileInfo?.yearMax !== undefined
      ? String(multiFileInfo.yearMax)
      : ""
  );
  const [mfStride, setMfStride] = useState<number>(1);

  // Sub-mode 2: Isosurface / OMZ
  const [isoMetric, setIsoMetric] = useState<
    "iso_upper_depth" | "iso_lower_depth" | "iso_thickness" | "min_depth" | "max_depth"
  >("iso_upper_depth");
  const [thresholdStr, setThresholdStr] = useState<string>("60");
  const prevUnitConvRef = useRef<UnitConversion>(unitConversion);
  const [compare, setCompare] = useState<IsoCompare>("le");
  const [isoDepthMinStr, setIsoDepthMinStr] = useState(() => String(Math.round(colMinD)));
  const [isoDepthMaxStr, setIsoDepthMaxStr] = useState(() => String(Math.round(colMaxD)));

  // Multi-file / 4D OMZ volume evolution state
  const [omzScope, setOmzScope] = useState<RegionScope>("global");
  const [omzBasinId, setOmzBasinId] = useState<number>(selectedBasinId || 2);
  const [omzChartMetric, setOmzChartMetric] = useState<"volume" | "area">("volume");
  const [omzBusy, setOmzBusy] = useState(false);
  const [omzRes, setOmzRes] = useState<OmzVolumeSeriesResult | null>(null);
  const [omzErr, setOmzErr] = useState<string | null>(null);
  const omzAbortRef = useRef<AbortController | null>(null);
  const omzReqIdRef = useRef(0);

  // Sub-mode 3: Zonal / Meridional Section
  const [sectionAxis, setSectionAxis] = useState<MeanAxis>("zonal");
  const [sectionScope, setSectionScope] = useState<RegionScope>("global");
  const [sectionChart, setSectionChart] = useState<SectionChartState | null>(null);

  // Shared status
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Reset & re-seed smart defaults on dataset/variable switch
  useEffect(() => {
    abortRef.current?.abort();
    omzAbortRef.current?.abort();
    omzReqIdRef.current++;
    setOmzBusy(false);
    setErr(null);
    setStatusMsg(null);
    setOmzRes(null);
    setOmzErr(null);
    setSectionChart(null);
    setSubMode(isDepth3D ? "integral" : "section");

    let rawArr: ArrayLike<number> | null = null;
    try {
      rawArr = GetCurrentArray();
    } catch {
      rawArr = null;
    }
    const smartT = guessSmartThreshold(variable, rawArr, rawSf, nativeUnit, unitConversion);
    prevUnitConvRef.current = unitConversion;
    setThresholdStr(String(smartT));
  }, [initStore, variable, isDepth3D, nativeUnit]);

  // Seamlessly re-express threshold input when display unit conversion changes (e.g. K -> °C or mol/m³ -> µmol/kg)
  useEffect(() => {
    const prev = prevUnitConvRef.current;
    if (
      prev.id === unitConversion.id &&
      prev.scale === unitConversion.scale &&
      prev.offset === unitConversion.offset
    ) {
      return;
    }
    prevUnitConvRef.current = unitConversion;
    setThresholdStr((cur) => {
      const parsed = Number(cur);
      if (!cur.trim() || !Number.isFinite(parsed)) return cur;
      const nativeVal = inverseDisplayUnitConversion(parsed, prev, {
        isDelta: false,
        isPercent: false,
      });
      const nextDisp = applyDisplayUnitConversion(nativeVal, unitConversion, {
        isDelta: false,
        isPercent: false,
      });
      if (!Number.isFinite(nextDisp)) return cur;
      return String(Math.abs(nextDisp) < 1e-12 ? 0 : Number(nextDisp.toPrecision(5)));
    });
  }, [unitConversion]);

  useEffect(() => {
    if (!normZ || normZ.depthsM.length === 0) return;
    const lo = Math.round(normZ.depthsM[0]);
    const hi = Math.round(normZ.depthsM[normZ.depthsM.length - 1]);
    setDepthMinStr(String(lo));
    setDepthMaxStr(String(Math.min(hi, Math.max(lo, 1000))));
    setIsoDepthMinStr(String(lo));
    setIsoDepthMaxStr(String(hi));
  }, [normZ?.depthsM.length, colMinD, colMaxD]);

  useEffect(() => {
    if (!multiFileInfo) {
      setMfYearStart("");
      setMfYearEnd("");
      setMfStride(1);
      return;
    }
    const yMax = multiFileInfo.yearMax ?? 2024;
    const yMin = multiFileInfo.yearMin ?? Math.max(1900, yMax - 9);
    setMfYearEnd(String(yMax));
    setMfYearStart(String(yMax - yMin <= 20 ? yMin : Math.max(yMin, yMax - 9)));
    setMfStride(1);
  }, [multiFileInfo?.yearMin, multiFileInfo?.yearMax, multiFileInfo?.fileCount, multiFileInfo?.cadence]);

  useEffect(() => {
    if (selectedBasinId !== 0) setOmzBasinId(selectedBasinId);
  }, [selectedBasinId]);

  // Notify parent panel whenever a 2D heatmap chart is visible so panel can widen gracefully
  useEffect(() => {
    onChartPresenceChange?.(Boolean(sectionChart?.is3D));
  }, [sectionChart?.is3D, onChartPresenceChange]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      omzAbortRef.current?.abort();
      omzReqIdRef.current++;
      onChartPresenceChange?.(false);
    };
  }, [onChartPresenceChange]);

  const isVerticalFieldActive =
    analysisMode &&
    (temporalMode === "vertical_mean" ||
      temporalMode === "column_inventory" ||
      temporalMode === "iso_depth" ||
      temporalMode === "iso_thickness");

  const getPhysicalSource3D = (): {
    data: Float32Array;
    shape: number[];
    zArr: ArrayLike<number>;
  } | null => {
    const isActive3D =
      isDepth &&
      analysisMode &&
      analysisArray.length > 1 &&
      analysisShape.length === 3 &&
      analysisShape[0] >= 2;
    const srcArr = isActive3D ? analysisArray : (() => {
      try {
        return GetCurrentArray();
      } catch {
        return null;
      }
    })();
    const srcShape = isActive3D ? analysisShape : dataShape;
    const srcSf = isActive3D ? Math.pow(10, scalingFactors[0] ?? 0) : rawSf;
    const rawZ = isActive3D ? zArray : fullZArray;
    if (!srcArr || srcShape.length !== 3 || !rawZ || rawZ.length < 2) return null;

    const kDepth = !isActive3D && coarsen && kernel?.kernelDepth > 1 ? kernel.kernelDepth : undefined;
    const zUse = rawZ.length === srcShape[0] ? rawZ : alignCoordsToLength(rawZ, srcShape[0], kDepth);
    if (zUse.length < 2) return null;

    if (srcSf === 1 && srcArr instanceof Float32Array) {
      return { data: srcArr, shape: srcShape, zArr: zUse };
    }
    const phys = new Float32Array(srcArr.length);
    for (let i = 0; i < srcArr.length; i++) {
      const v = Number(srcArr[i]);
      phys[i] = Number.isFinite(v) ? v * srcSf : NaN;
    }
    return { data: phys, shape: srcShape, zArr: zUse };
  };

  const parseOptionalYear = (raw: string): number | null => {
    const t = raw.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };

  const runVerticalDiagnostic = async (
    metric: VerticalMetric,
    dMinNum: number,
    dMaxNum: number,
    threshNative?: number,
    cmp: IsoCompare = "le"
  ) => {
    if (!variable || !isDepth3D) return;
    setErr(null);
    setStatusMsg(null);
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    const mappedMode: TemporalMode =
      metric === "vertical_mean"
        ? "vertical_mean"
        : metric === "column_inventory"
          ? "column_inventory"
          : metric === "iso_thickness"
            ? "iso_thickness"
            : "iso_depth";

    const isCoarsenedGrid = Boolean(
      coarsen ||
        (fullZArray && dataShape.length >= 3 && fullZArray.length !== dataShape[0]) ||
        (rawYArray && dataShape.length >= 2 && rawYArray.length !== dataShape[dataShape.length - 2]) ||
        (xArray && dataShape.length >= 2 && xArray.length !== dataShape[dataShape.length - 1])
    );
    const preferBackendFullRes = Boolean(
      ncModule?.isNative &&
        typeof ncModule.getVerticalDiag === "function" &&
        !analysisMode &&
        ((isMultiTimeMerged && subMode === "integral" && useMultiAvg) || isCoarsenedGrid)
    );

    if (preferBackendFullRes && ncModule?.getVerticalDiag) {
      setBusy(true);
      try {
        const metaEntry = (Array.isArray(zMeta) ? zMeta.find((m: any) => m?.name === variable) : null) as {
          shape?: number[];
        } | null;
        const { timeIdx } = resolveRegionSliceIndices({
          dimNames,
          dimUnits,
          zIdx,
          dataShape,
          animProg,
          axisMapping,
          ndSlices,
          fullShape: Array.isArray(metaEntry?.shape) ? metaEntry.shape : undefined,
        });
        const useEpochRange = Boolean(isMultiTimeMerged && subMode === "integral" && useMultiAvg);
        const res = await ncModule.getVerticalDiag(
          {
            variable,
            metric,
            depthMin: Number.isFinite(dMinNum) ? dMinNum : null,
            depthMax: Number.isFinite(dMaxNum) ? dMaxNum : null,
            threshold:
              threshNative !== undefined && Number.isFinite(threshNative) ? threshNative : null,
            compare: cmp,
            timeIdx: useEpochRange ? null : timeIdx,
            yearStart: useEpochRange ? parseOptionalYear(mfYearStart) : null,
            yearEnd: useEpochRange ? parseOptionalYear(mfYearEnd) : null,
            stride: useEpochRange ? Math.max(1, mfStride) : 1,
          },
          { signal: ctrl.signal }
        );
        if (ctrl.signal.aborted) return;
        const opLabel = zh ? res.meta.labelZh : res.meta.labelEn;
        onApplyDerivedField({
          data: res.data,
          shape: res.meta.shape,
          minVal: res.meta.minVal,
          maxVal: res.meta.maxVal,
          temporalMode: mappedMode,
          opLabel,
          unitSuffix: res.meta.unit,
        });
        setStatusMsg(
          zh
            ? `已生成 ${opLabel}（${res.meta.stepCount} 步 · ${(res.meta.elapsedMs / 1000).toFixed(2)}s）`
            : `Generated ${opLabel} (${res.meta.stepCount} steps · ${(res.meta.elapsedMs / 1000).toFixed(2)}s)`
        );
      } catch (e: any) {
        if (e?.name !== "AbortError") {
          setErr(e?.message ?? String(e));
        }
      } finally {
        if (abortRef.current === ctrl) setBusy(false);
      }
      return;
    }

    // Instant CPU path on loaded 3D array
    const src = getPhysicalSource3D();
    if (!src) {
      setErr(zh ? "当前变量缺少三维深度数据" : "Active variable lacks a 3D depth cube.");
      return;
    }
    const res = computeVerticalDiagnosticField({
      data: src.data,
      shape: src.shape,
      zArray: src.zArr,
      zUnit: dimUnits[zIdx],
      metric,
      depthMin: Number.isFinite(dMinNum) ? dMinNum : undefined,
      depthMax: Number.isFinite(dMaxNum) ? dMaxNum : undefined,
      threshold: threshNative,
      compare: cmp,
      varUnit: nativeUnit,
    });
    if (!res || res.validPixels === 0 || !Number.isFinite(res.minVal) || !Number.isFinite(res.maxVal)) {
      setErr(
        zh
          ? "指定深度区间或阈值下无有效海洋像元，请调整阈值或深度窗口"
          : "No valid ocean cells matched this depth window or threshold."
      );
      return;
    }
    const opLabel = zh ? res.labelZh : res.labelEn;
    onApplyDerivedField({
      data: res.data,
      shape: res.shape,
      minVal: res.minVal,
      maxVal: res.maxVal,
      temporalMode: mappedMode,
      opLabel,
      unitSuffix: res.unitSuffix,
    });
    setStatusMsg(
      zh
        ? `已生成 ${opLabel} · 有效格点 ${res.validPixels.toLocaleString()} · 范围 ${fmtSmart(res.minVal)}–${fmtSmart(res.maxVal)} ${res.unitSuffix}`
        : `Generated ${opLabel} · ${res.validPixels.toLocaleString()} cells · ${fmtSmart(res.minVal)}–${fmtSmart(res.maxVal)} ${res.unitSuffix}`
    );
  };

  const handleRunIntegral = () => {
    const d0 = Number(depthMinStr);
    const d1 = Number(depthMaxStr);
    if (!Number.isFinite(d0) || !Number.isFinite(d1)) {
      setErr(zh ? "请输入有效的起止深度（m）" : "Enter valid depth min/max (m).");
      return;
    }
    void runVerticalDiagnostic(intMetric, Math.min(d0, d1), Math.max(d0, d1));
  };

  const handleRunIso = () => {
    const d0 = Number(isoDepthMinStr);
    const d1 = Number(isoDepthMaxStr);
    const thDisplay = Number(thresholdStr);
    const needsThresh =
      isoMetric === "iso_upper_depth" ||
      isoMetric === "iso_lower_depth" ||
      isoMetric === "iso_thickness";
    if (needsThresh && (!thresholdStr.trim() || !Number.isFinite(thDisplay))) {
      setErr(zh ? "请输入有效的等值面物理阈值" : "Enter a valid physical threshold.");
      return;
    }
    if (!Number.isFinite(d0) || !Number.isFinite(d1)) {
      setErr(zh ? "请输入有效的深度搜索窗口" : "Enter valid depth bounds.");
      return;
    }
    // Convert user display-unit threshold back to native physical units before backend/CPU diagnostics
    const thNative = needsThresh
      ? inverseDisplayUnitConversion(thDisplay, unitConversion, {
          isDelta: false,
          isPercent: false,
        })
      : undefined;
    void runVerticalDiagnostic(
      isoMetric,
      Math.min(d0, d1),
      Math.max(d0, d1),
      thNative,
      compare
    );
  };

  const handleComputeOmzSeries = async () => {
    if (!ncModule?.getOmzVolumeSeries || !variable) return;
    const thDisplay = Number(thresholdStr);
    if (!thresholdStr.trim() || !Number.isFinite(thDisplay)) {
      setOmzErr(zh ? "请输入有效的阈值" : "Enter a valid threshold.");
      return;
    }
    if (omzScope === "bbox" && !customRegionBox) {
      setOmzErr(zh ? "请先在「区域」标签框选区域" : "Define a region box in Region tab first.");
      return;
    }
    const thNative = inverseDisplayUnitConversion(thDisplay, unitConversion, {
      isDelta: false,
      isPercent: false,
    });
    const d0 = Number(isoDepthMinStr);
    const d1 = Number(isoDepthMaxStr);
    omzAbortRef.current?.abort();
    const ctrl = new AbortController();
    omzAbortRef.current = ctrl;
    const reqId = ++omzReqIdRef.current;
    setOmzBusy(true);
    setOmzErr(null);
    try {
      const res = await ncModule.getOmzVolumeSeries(
        {
          variable,
          threshold: thNative,
          compare: compare === "ge" ? "ge" : "le",
          mode: omzScope,
          basinId: omzScope === "basin" ? omzBasinId : undefined,
          bbox:
            omzScope === "bbox" && customRegionBox
              ? [
                  customRegionBox.latMin,
                  customRegionBox.latMax,
                  customRegionBox.lonMin,
                  customRegionBox.lonMax,
                ]
              : undefined,
          depthMin: Number.isFinite(d0) ? Math.min(d0, d1) : null,
          depthMax: Number.isFinite(d1) ? Math.max(d0, d1) : null,
          yearStart: parseOptionalYear(mfYearStart),
          yearEnd: parseOptionalYear(mfYearEnd),
          stride: Math.max(1, mfStride),
        },
        { signal: ctrl.signal }
      );
      if (ctrl.signal.aborted || reqId !== omzReqIdRef.current) return;
      setOmzRes(res);
    } catch (e: any) {
      if (e?.name === "AbortError" || reqId !== omzReqIdRef.current) return;
      setOmzErr(e?.message ?? String(e));
    } finally {
      if (reqId === omzReqIdRef.current) {
        omzAbortRef.current = null;
        setOmzBusy(false);
      }
    }
  };

  const handleComputeSection = () => {
    setErr(null);
    setStatusMsg(null);
    if (sectionScope === "bbox" && !customRegionBox) {
      setErr(zh ? "请先在「区域」标签中框选区域" : "Please define a region box first.");
      return;
    }
    if (!rawYArray?.length || !xArray?.length) {
      setErr(zh ? "缺少经纬度网格坐标" : "Missing geographic grid coordinates.");
      return;
    }

    // Prefer active 3D statistical depth volume when available; if active analysis is a collapsed 2D vertical
    // summary on a 3D depth dataset, compute the Lat×Depth / Lon×Depth section from the full 3D depth cube.
    const useActive3D = Boolean(
      isDepth &&
        analysisMode &&
        analysisArray.length > 1 &&
        analysisShape.length === 3 &&
        analysisShape[0] >= 2
    );
    const useActive2D = Boolean(
      !isDepth3D &&
        analysisMode &&
        analysisArray.length > 1 &&
        analysisShape.length >= 2
    );
    const useActive = useActive3D || useActive2D;
    const rawDataFull = useActive
      ? analysisArray
      : (() => {
          try {
            return GetCurrentArray();
          } catch {
            return null;
          }
        })();
    const srcShapeFull = useActive ? analysisShape : dataShape;
    const srcSf = useActive ? Math.pow(10, scalingFactors[0] ?? 0) : rawSf;
    if (!rawDataFull || srcShapeFull.length < 2) {
      setErr(zh ? "当前变量无可计算网格数据" : "No gridded field available.");
      return;
    }

    // On pure 3D time cubes (Z axis is NOT depth/height), slice only the active timestep so we compute
    // a true 1D Zonal/Meridional Mean (±1σ) instead of mislabeling time steps as "Lat × Depth".
    let rawData: ArrayLike<number> = rawDataFull;
    let srcShape: number[] = srcShapeFull;
    if (!isDepth && srcShapeFull.length >= 3 && srcShapeFull[0] >= 2) {
      const nt = srcShapeFull[0];
      const nyT = srcShapeFull[srcShapeFull.length - 2];
      const nxT = srcShapeFull[srcShapeFull.length - 1];
      const strideT = nyT * nxT;
      const curT = Math.max(0, Math.min(nt - 1, Math.round(animProg * (nt - 1))));
      const startOff = curT * strideT;
      const slice2d = new Float32Array(strideT);
      for (let i = 0; i < strideT; i++) {
        slice2d[i] = Number(rawDataFull[startOff + i]);
      }
      rawData = slice2d;
      srcShape = [nyT, nxT];
    }

    const ny = srcShape[srcShape.length - 2];
    const nx = srcShape[srcShape.length - 1];
    const nz = srcShape.length >= 3 ? srcShape[0] : 1;
    const kSize = !useActive && coarsen && kernel?.kernelSize > 1 ? kernel.kernelSize : undefined;
    const kDepth = !useActive && coarsen && kernel?.kernelDepth > 1 ? kernel.kernelDepth : undefined;
    const yAligned = alignCoordsToLength(rawYArray, ny, kSize);
    const xAligned = alignCoordsToLength(xArray, nx, kSize);
    const rawZSrc = isDepth ? (useActive ? zArray : fullZArray) : zArray;
    const zAligned =
      srcShape.length >= 3 && rawZSrc?.length
        ? alignCoordsToLength(rawZSrc, nz, kDepth)
        : rawZSrc;

    const effectiveBasin = sectionScope === "basin" ? selectedBasinId : 0;
    const res = computeZonalMeridionalMean({
      data: rawData,
      shape: srcShape,
      yArray: yAligned,
      xArray: xAligned,
      zArray: zAligned,
      zUnit: dimUnits[zIdx],
      axis: sectionAxis,
      regionType: sectionScope === "basin" && effectiveBasin === 0 ? "global" : sectionScope,
      basinId: effectiveBasin,
      bbox: sectionScope === "bbox" ? customRegionBox : null,
    });
    if (!res) {
      setErr(zh ? "剖面计算失败" : "Failed to compute mean section.");
      return;
    }

    const scopeLabel =
      sectionScope === "bbox" && customRegionBox
        ? `[${customRegionBox.latMin}°..${customRegionBox.latMax}°, ${customRegionBox.lonMin}°..${customRegionBox.lonMax}°]`
        : sectionScope === "basin" && selectedBasinId !== 0
          ? zh
            ? BASIN_BY_ID[selectedBasinId]?.shortZh ?? "海盆"
            : BASIN_BY_ID[selectedBasinId]?.nameEn ?? "Basin"
          : zh
            ? "全球海洋"
            : "Global Ocean";

    const sectionUnitOpts = getDisplayUnitOpts(useActive ? temporalMode : "raw", diffMeta?.op);
    const sectionUnit = formatDisplayUnit(units[0], unitConversion, sectionUnitOpts);

    const convVal = (raw: number) =>
      applyDisplayUnitConversion(raw * srcSf, unitConversion, sectionUnitOpts);
    const convStd = (raw: number) =>
      applyDisplayUnitConversion(raw * srcSf, unitConversion, {
        ...sectionUnitOpts,
        isDelta: true,
      });

    if (res.is3D && res.zCoords && isDepth) {
      const [nzOut, nCoord] = res.shape;
      const zOrder = normalizeDepthAxis(res.zCoords, dimUnits[zIdx]);
      const rowIndices = Array.from(zOrder.origIndices);
      const yVals = Array.from(zOrder.depthsM);

      const hasFiniteAtCoord = new Array<boolean>(nCoord).fill(false);
      for (let ri = 0; ri < rowIndices.length; ri++) {
        const rowOff = rowIndices[ri] * nCoord;
        for (let ci = 0; ci < nCoord; ci++) {
          if (Number.isFinite(res.values[rowOff + ci])) {
            hasFiniteAtCoord[ci] = true;
          }
        }
      }
      const coordOrder = orderAndTrimSectionCoords({
        coords: res.coords,
        hasFiniteAtIndex: hasFiniteAtCoord,
        isLongitude: sectionAxis === "meridional",
      });

      const matrix: (number | null)[][] = [];
      for (let ri = 0; ri < rowIndices.length; ri++) {
        const origZ = rowIndices[ri];
        const rowOff = origZ * nCoord;
        const row: (number | null)[] = [];
        for (let ci = 0; ci < coordOrder.length; ci++) {
          const v = res.values[rowOff + coordOrder[ci].idx];
          row.push(Number.isFinite(v) ? convVal(v) : null);
        }
        matrix.push(row);
      }

      setSectionChart({
        is3D: true,
        axis: sectionAxis,
        scopeLabel,
        title:
          sectionAxis === "zonal"
            ? zh
              ? `${variable ?? ""} 纬向平均剖面 (Lat × Depth)`
              : `${variable ?? ""} Zonal Mean Section`
            : zh
              ? `${variable ?? ""} 经向平均剖面 (Lon × Depth)`
              : `${variable ?? ""} Meridional Mean Section`,
        subtitle: `${scopeLabel} · ${rowIndices.length} × ${coordOrder.length}`,
        unit: sectionUnit,
        matrix,
        xValues: coordOrder.map((o) => o.c),
        yValues: yVals,
      });
    } else {
      const hasFiniteAtCoord = res.coords.map((_, idx) => Number.isFinite(res.values[idx]));
      const coordOrder = orderAndTrimSectionCoords({
        coords: res.coords,
        hasFiniteAtIndex: hasFiniteAtCoord,
        isLongitude: sectionAxis === "meridional",
      });
      const lineX = coordOrder.map((o) => o.c);
      const lineValues = coordOrder.map((o) => {
        const v = res.values[o.idx];
        return Number.isFinite(v) ? convVal(v) : null;
      });
      const lineStds = coordOrder.map((o) => {
        const s = res.stds[o.idx];
        return Number.isFinite(s) ? convStd(s) : null;
      });

      setSectionChart({
        is3D: false,
        axis: sectionAxis,
        scopeLabel,
        title:
          sectionAxis === "zonal"
            ? zh
              ? `${variable ?? ""} 纬向平均 (±1σ)`
              : `${variable ?? ""} Zonal Mean (±1σ)`
            : zh
              ? `${variable ?? ""} 经向平均 (±1σ)`
              : `${variable ?? ""} Meridional Mean (±1σ)`,
        subtitle: `${scopeLabel} · ${coordOrder.length} pts`,
        unit: sectionUnit,
        lineX,
        lineValues,
        lineStds,
      });
    }
  };

  const depthPresets: Array<{ label: string; d0: number; d1: number }> = useMemo(() => {
    const out: Array<{ label: string; d0: number; d1: number }> = [];
    if (colMaxD >= 180) out.push({ label: "0–200m", d0: Math.max(colMinD, 0), d1: Math.min(colMaxD, 200) });
    if (colMaxD >= 800) out.push({ label: "0–1000m", d0: Math.max(colMinD, 0), d1: Math.min(colMaxD, 1000) });
    if (colMaxD >= 1800) out.push({ label: "0–2000m", d0: Math.max(colMinD, 0), d1: Math.min(colMaxD, 2000) });
    out.push({ label: zh ? "全水柱" : "Full Col", d0: colMinD, d1: colMaxD });
    return out;
  }, [colMinD, colMaxD, zh]);

  const omzSummary = useMemo(() => {
    if (!omzRes) return null;
    const arr = omzChartMetric === "volume" ? omzRes.volumeKm3 : omzRes.areaKm2;
    const finite = arr.filter((v): v is number => v !== null && Number.isFinite(v));
    const mean = finite.length > 0 ? finite.reduce((a, b) => a + b, 0) / finite.length : null;
    const tr = omzChartMetric === "volume" ? omzRes.volumeTrend : omzRes.areaTrend;
    return { arr, mean, trend: tr };
  }, [omzRes, omzChartMetric]);

  return (
    <div className="space-y-3">
      {/* Sub-mode segmented switcher */}
      <div className="grid grid-cols-3 gap-1 rounded-xl bg-muted/60 p-0.5 border border-border/50">
        {([
          ["integral", zh ? "垂向积分" : "Integral", Layers],
          ["iso", zh ? "等值面 / OMZ" : "Iso / OMZ", Waves],
          ["section", zh ? "纬/经向剖面" : "Section", Activity],
        ] as const).map(([key, label, Icon]) => {
          const active = subMode === key;
          return (
            <button
              key={key}
              type="button"
              onClick={() => {
                setSubMode(key);
                setErr(null);
              }}
              className={`h-7 rounded-lg text-[10.5px] font-medium cursor-pointer transition-all inline-flex items-center justify-center gap-1 px-1.5 ${
                active
                  ? "bg-background text-emerald-700 dark:text-emerald-300 shadow-sm font-semibold"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Icon className="size-3 shrink-0" />
              <span className="truncate">{label}</span>
            </button>
          );
        })}
      </div>

      {/* Friendly empty-state hint when active field lacks a depth/height Z axis */}
      {!isDepth3D && subMode !== "section" && (
        <div className="rounded-xl border border-dashed border-border/70 bg-muted/25 p-3.5 text-center space-y-2">
          <div className="text-[11.5px] font-medium text-foreground">
            {isTime3D
              ? zh
                ? "当前三维场第三维为时间（非深度/高度维）"
                : "Active 3D cube varies along Time (not Depth/Height)"
              : zh
                ? "当前变量为二维平面场（无深度维）"
                : "Active field is 2D (no depth axis)"}
          </div>
          <p className="text-[10.5px] text-muted-foreground leading-relaxed">
            {isTime3D
              ? zh
                ? "垂向积分、柱积分与等值面/OMZ 诊断仅适用于含深度/高度维的三维海洋或大气数据；您可在「纬/经向剖面」查看当前时间步的一维均值曲线 (±1σ)，或前往「时空」绘制霍夫莫勒图。"
                : "Vertical integrals and isosurface/OMZ diagnostics require a depth/height axis. Switch to Section for 1D Zonal/Meridional means (±1σ) of the active timestep, or use Hovmöller in Temporal."
              : zh
                ? "垂向平均、柱积分与等值面/OMZ 诊断需要含深度层的三维海洋数据；您仍可切换到「纬/经向剖面」绘制二维纬向/经向均值曲线 (±1σ)。"
                : "Vertical integrals and isosurface/OMZ metrics require 3D depth-resolved data. You can still plot 1D Zonal/Meridional mean curves (±1σ) in the Section view."}
          </p>
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-[11px] cursor-pointer"
            onClick={() => setSubMode("section")}
          >
            {zh ? "前往纬/经向剖面" : "Open Zonal / Meridional Mean"}
          </Button>
        </div>
      )}

      {/* SUB-MODE 1: Vertical Mean & Column Inventory */}
      {subMode === "integral" && isDepth3D && (
        <div className="rounded-xl border border-border/60 bg-muted/25 p-3 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-foreground inline-flex items-center gap-1.5">
              <span>{zh ? "垂向平均 & 柱积分" : "Vertical Mean & Column Inventory"}</span>
              <InfoTip
                content={
                  zh
                    ? "采用分段线性梯形积分（含精确子网格边界插值）计算指定深度窗口内的垂向均值或柱积分 ∫C dz。"
                    : "Piecewise-linear trapezoidal integration with exact sub-grid boundary interpolation over [depthMin, depthMax]."
                }
              />
            </span>
            <span className="text-[10px] font-mono tabular-nums text-muted-foreground">
              {Math.round(colMinD)}–{Math.round(colMaxD)} m
            </span>
          </div>

          {/* Metric toggle */}
          <div className="grid grid-cols-2 gap-1.5">
            {([
              ["vertical_mean", zh ? "垂向平均 (Mean)" : "Vertical Mean"],
              ["column_inventory", zh ? "柱积分 (∫C dz)" : "Column Inventory (∫C dz)"],
            ] as const).map(([m, label]) => (
              <button
                key={m}
                type="button"
                onClick={() => setIntMetric(m)}
                className={`h-7.5 rounded-lg border text-[11px] font-medium cursor-pointer transition-all ${
                  intMetric === m
                    ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold"
                    : "border-border/60 bg-background/60 hover:bg-muted text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Quick presets */}
          <div className="flex flex-wrap gap-1">
            {depthPresets.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => {
                  setDepthMinStr(String(Math.round(p.d0)));
                  setDepthMaxStr(String(Math.round(p.d1)));
                }}
                className="h-6 px-2 rounded-md border border-border/60 bg-background/70 hover:bg-muted text-[10px] font-mono tabular-nums text-foreground cursor-pointer transition-colors"
              >
                {p.label}
              </button>
            ))}
          </div>

          {/* Depth window inputs */}
          <div className="grid grid-cols-2 gap-2 text-[11px]">
            <label className="space-y-0.5">
              <span className="text-[10.5px] text-muted-foreground">
                {zh ? "起始深度 (m)" : "Depth Min (m)"}
              </span>
              <input
                type="number"
                value={depthMinStr}
                onChange={(e) => setDepthMinStr(e.target.value)}
                className="w-full h-7 rounded-lg border border-input bg-background/80 px-2 font-mono tabular-nums text-[11px]"
              />
            </label>
            <label className="space-y-0.5">
              <span className="text-[10.5px] text-muted-foreground">
                {zh ? "结束深度 (m)" : "Depth Max (m)"}
              </span>
              <input
                type="number"
                value={depthMaxStr}
                onChange={(e) => setDepthMaxStr(e.target.value)}
                className="w-full h-7 rounded-lg border border-input bg-background/80 px-2 font-mono tabular-nums text-[11px]"
              />
            </label>
          </div>

          {/* Optional multi-file year-range averaging */}
          {isMultiTimeMerged && (
            <div className="rounded-lg border border-sky-500/25 bg-sky-500/10 p-2 space-y-1.5">
              <label className="flex items-center justify-between gap-2 text-[10.5px] cursor-pointer">
                <span className="font-medium text-sky-700 dark:text-sky-300">
                  {zh ? "多文件多年时间平均" : "Multi-file Year-Range Average"}
                </span>
                <input
                  type="checkbox"
                  checked={useMultiAvg}
                  onChange={(e) => setUseMultiAvg(e.target.checked)}
                  className="accent-sky-600 cursor-pointer"
                />
              </label>
              {useMultiAvg && (
                <div className="grid grid-cols-3 gap-1.5 text-[10px]">
                  <label className="flex flex-col gap-0.5">
                    <span className="text-muted-foreground">{zh ? "起始年" : "Start"}</span>
                    <input
                      type="number"
                      value={mfYearStart}
                      onChange={(e) => setMfYearStart(e.target.value)}
                      className="h-6 rounded border border-border bg-background px-1 font-mono tabular-nums"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-muted-foreground">{zh ? "结束年" : "End"}</span>
                    <input
                      type="number"
                      value={mfYearEnd}
                      onChange={(e) => setMfYearEnd(e.target.value)}
                      className="h-6 rounded border border-border bg-background px-1 font-mono tabular-nums"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="text-muted-foreground">{zh ? "步长" : "Stride"}</span>
                    <input
                      type="number"
                      min={1}
                      value={mfStride}
                      onChange={(e) => setMfStride(Math.max(1, Number(e.target.value)))}
                      className="h-6 rounded border border-border bg-background px-1 font-mono tabular-nums"
                    />
                  </label>
                </div>
              )}
            </div>
          )}

          <Button
            size="sm"
            variant="default"
            disabled={busy || !variable}
            onClick={handleRunIntegral}
            className="w-full h-8 text-[11px] font-medium cursor-pointer bg-emerald-600 hover:bg-emerald-700 text-white"
          >
            {busy ? <Loader2 className="size-3.5 animate-spin mr-1.5" /> : <Layers className="size-3.5 mr-1.5" />}
            {zh ? "生成二维空间场" : "Generate 2D Spatial Field"}
          </Button>
        </div>
      )}

      {/* SUB-MODE 2: Isosurface / OMZ Depth, Thickness & Volume Evolution */}
      {subMode === "iso" && isDepth3D && (
        <div className="space-y-3">
          <div className="rounded-xl border border-border/60 bg-muted/25 p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-foreground inline-flex items-center gap-1.5">
                <span>{zh ? "等值面深度 & OMZ 厚度" : "Isosurface Depth & OMZ Thickness"}</span>
                <InfoTip
                  content={
                    zh
                      ? "按物理阈值（如 O₂ ≤ 60 µmol/kg 低氧区或 20°C 等温面 D20）线性插值求解水柱等值面上/下界深度与总厚度（单位：m）。"
                      : "Linearly interpolates isosurface upper/lower crossing depths and layer thickness (meters) for physical thresholds (e.g. OMZ ≤ 60 µmol/kg or D20 isotherm)."
                  }
                />
              </span>
              {displayNativeUnit && (
                <span className="text-[10px] font-mono text-muted-foreground">{displayNativeUnit}</span>
              )}
            </div>

            {/* Threshold + Compare */}
            <div className="grid grid-cols-5 gap-1.5 items-end">
              <label className="col-span-2 space-y-0.5">
                <span className="text-[10.5px] text-muted-foreground truncate block">
                  {zh ? "物理阈值" : "Threshold"}
                  {displayNativeUnit ? ` (${displayNativeUnit})` : ""}
                </span>
                <input
                  type="number"
                  step="any"
                  value={thresholdStr}
                  onChange={(e) => setThresholdStr(e.target.value)}
                  className="w-full h-7 rounded-lg border border-input bg-background/80 px-2 font-mono tabular-nums text-[11px]"
                />
              </label>
              <div className="col-span-3 space-y-0.5">
                <span className="text-[10.5px] text-muted-foreground block">
                  {zh ? "比较条件" : "Condition"}
                </span>
                <div className="grid grid-cols-3 gap-1">
                  {([
                    ["le", zh ? "≤ 阈值" : "≤ Thr"],
                    ["ge", zh ? "≥ 阈值" : "≥ Thr"],
                    ["eq", zh ? "= 等值" : "= Iso"],
                  ] as const).map(([c, lbl]) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setCompare(c)}
                      className={`h-7 rounded-md border text-[10.5px] font-mono cursor-pointer transition-colors ${
                        compare === c
                          ? "border-sky-500/60 bg-sky-500/15 text-sky-700 dark:text-sky-300 font-semibold"
                          : "border-border/60 bg-background/70 text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Metric pills */}
            <div className="grid grid-cols-3 gap-1">
              {([
                ["iso_upper_depth", zh ? "上界深度" : "Upper Depth"],
                ["iso_lower_depth", zh ? "下界深度" : "Lower Depth"],
                ["iso_thickness", zh ? "层厚度" : "Thickness"],
                ["min_depth", zh ? "极小值深度" : "Min Depth"],
                ["max_depth", zh ? "极大值深度" : "Max Depth"],
              ] as const).map(([m, lbl]) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setIsoMetric(m)}
                  className={`h-7 rounded-lg border text-[10.5px] font-medium cursor-pointer transition-all px-1.5 ${
                    isoMetric === m
                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold"
                      : "border-border/60 bg-background/60 hover:bg-muted text-foreground"
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>

            {/* Search depth bounds */}
            <div className="grid grid-cols-2 gap-2 text-[11px]">
              <label className="space-y-0.5">
                <span className="text-[10.5px] text-muted-foreground">
                  {zh ? "搜索起深 (m)" : "Search Min (m)"}
                </span>
                <input
                  type="number"
                  value={isoDepthMinStr}
                  onChange={(e) => setIsoDepthMinStr(e.target.value)}
                  className="w-full h-7 rounded-lg border border-input bg-background/80 px-2 font-mono tabular-nums text-[11px]"
                />
              </label>
              <label className="space-y-0.5">
                <span className="text-[10.5px] text-muted-foreground">
                  {zh ? "搜索止深 (m)" : "Search Max (m)"}
                </span>
                <input
                  type="number"
                  value={isoDepthMaxStr}
                  onChange={(e) => setIsoDepthMaxStr(e.target.value)}
                  className="w-full h-7 rounded-lg border border-input bg-background/80 px-2 font-mono tabular-nums text-[11px]"
                />
              </label>
            </div>

            <Button
              size="sm"
              variant="default"
              disabled={busy || !variable}
              onClick={handleRunIso}
              className="w-full h-8 text-[11px] font-medium cursor-pointer bg-emerald-600 hover:bg-emerald-700 text-white"
            >
              {busy ? <Loader2 className="size-3.5 animate-spin mr-1.5" /> : <Waves className="size-3.5 mr-1.5" />}
              {zh ? "生成空间分布图" : "Generate Spatial Map"}
            </Button>
          </div>

          {/* Multi-file OR Single-file 4D OMZ / Layer Volume Evolution Card */}
          {canOmzSeries && (
            <div className="rounded-xl border border-sky-500/30 bg-sky-500/[0.06] p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-sky-700 dark:text-sky-300">
                  {zh ? "多期 OMZ / 等值层体积演化" : "OMZ / Layer Volume Evolution"}
                </span>
                <span className="text-[10px] font-mono text-muted-foreground">km³ · km²</span>
              </div>

              <div className="grid grid-cols-3 gap-1">
                {([
                  ["global", zh ? "全球" : "Global"],
                  ["basin", zh ? "海盆" : "Basin"],
                  ["bbox", zh ? "框选区" : "Box"],
                ] as const).map(([sc, lbl]) => (
                  <button
                    key={sc}
                    type="button"
                    onClick={() => setOmzScope(sc)}
                    className={`h-6.5 rounded-md border text-[10.5px] font-medium cursor-pointer transition-colors ${
                      omzScope === sc
                        ? "border-sky-500/60 bg-sky-500/15 text-sky-700 dark:text-sky-300 font-semibold"
                        : "border-border/60 bg-background/70 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {omzScope === "basin" && (
                <select
                  value={omzBasinId}
                  onChange={(e) => setOmzBasinId(Number(e.target.value))}
                  className="w-full h-7 rounded-lg border border-border bg-background/80 px-2 text-[11px]"
                >
                  {OCEAN_BASINS.filter((b) => b.id !== 0).map((b) => (
                    <option key={b.id} value={b.id}>
                      {zh ? b.nameZh : b.nameEn}
                    </option>
                  ))}
                </select>
              )}

              <div className="grid grid-cols-3 gap-1.5 text-[10px]">
                <label className="flex flex-col gap-0.5">
                  <span className="text-muted-foreground">{zh ? "起始年" : "Start"}</span>
                  <input
                    type="number"
                    placeholder={zh ? "全部" : "All"}
                    value={mfYearStart}
                    onChange={(e) => setMfYearStart(e.target.value)}
                    className="h-6 rounded border border-border bg-background px-1.5 font-mono tabular-nums"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-muted-foreground">{zh ? "结束年" : "End"}</span>
                  <input
                    type="number"
                    placeholder={zh ? "全部" : "All"}
                    value={mfYearEnd}
                    onChange={(e) => setMfYearEnd(e.target.value)}
                    className="h-6 rounded border border-border bg-background px-1.5 font-mono tabular-nums"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="text-muted-foreground">{zh ? "步长" : "Stride"}</span>
                  <input
                    type="number"
                    min={1}
                    value={mfStride}
                    onChange={(e) => setMfStride(Math.max(1, Number(e.target.value)))}
                    className="h-6 rounded border border-border bg-background px-1.5 font-mono tabular-nums"
                  />
                </label>
              </div>

              <Button
                size="sm"
                variant="secondary"
                disabled={omzBusy || !variable}
                onClick={handleComputeOmzSeries}
                className="w-full h-7.5 text-[11px] cursor-pointer border border-sky-500/35 bg-sky-500/15 hover:bg-sky-500/25 text-sky-700 dark:text-sky-300"
              >
                {omzBusy ? <Loader2 className="size-3.5 animate-spin mr-1.5" /> : <Activity className="size-3.5 mr-1.5" />}
                {zh ? "统计总体积 (km³) & 面积 (km²)" : "Compute Volume (km³) & Area (km²)"}
              </Button>

              {omzErr && (
                <div className="text-[10.5px] text-rose-700 dark:text-rose-400 bg-rose-500/10 border border-rose-500/25 rounded-md px-2 py-1">
                  {omzErr}
                </div>
              )}

              {omzRes && omzSummary && (
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="inline-flex rounded-lg bg-muted/70 p-0.5 border border-border/50">
                      <button
                        type="button"
                        onClick={() => setOmzChartMetric("volume")}
                        className={`px-2 py-0.5 rounded-md text-[10px] font-medium cursor-pointer ${
                          omzChartMetric === "volume"
                            ? "bg-background text-sky-700 dark:text-sky-300 shadow-xs"
                            : "text-muted-foreground"
                        }`}
                      >
                        {zh ? "体积 (km³)" : "Volume (km³)"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setOmzChartMetric("area")}
                        className={`px-2 py-0.5 rounded-md text-[10px] font-medium cursor-pointer ${
                          omzChartMetric === "area"
                            ? "bg-background text-emerald-700 dark:text-emerald-300 shadow-xs"
                            : "text-muted-foreground"
                        }`}
                      >
                        {zh ? "面积 (km²)" : "Area (km²)"}
                      </button>
                    </div>
                    <span className="text-[9.5px] font-mono text-muted-foreground">
                      {omzRes.validCount} pts
                    </span>
                  </div>

                  {/* 3-KPI strip */}
                  <div className="grid grid-cols-3 gap-1.5 font-mono tabular-nums text-[10px]">
                    <div className="rounded-lg border border-border/60 bg-background/70 px-2 py-1">
                      <div className="text-[9px] text-muted-foreground">{zh ? "均值" : "Mean"}</div>
                      <div className="font-semibold text-foreground">{fmtSmart(omzSummary.mean)}</div>
                    </div>
                    <div className="rounded-lg border border-border/60 bg-background/70 px-2 py-1">
                      <div className="text-[9px] text-muted-foreground">
                        {zh ? "趋势/10yr" : "Trend/10yr"}
                      </div>
                      <div className="font-semibold text-orange-700 dark:text-orange-400">
                        {omzSummary.trend ? fmtSmart(omzSummary.trend.slopePerDecade) : "—"}
                      </div>
                    </div>
                    <div className="rounded-lg border border-border/60 bg-background/70 px-2 py-1">
                      <div className="text-[9px] text-muted-foreground">p-value</div>
                      <div
                        className={`font-semibold ${
                          omzSummary.trend && omzSummary.trend.pValue < 0.05
                            ? "text-orange-700 dark:text-orange-400"
                            : "text-foreground"
                        }`}
                      >
                        {omzSummary.trend
                          ? omzSummary.trend.pValue < 0.001
                            ? "<0.001"
                            : omzSummary.trend.pValue.toFixed(3)
                          : "—"}
                      </div>
                    </div>
                  </div>

                  <ScientificLineBandChart
                    title={(() => {
                      const thrDisp = applyDisplayUnitConversion(omzRes.threshold, unitConversion, {
                        isDelta: false,
                        isPercent: false,
                      });
                      const thrLbl = `${fmtSmart(thrDisp)}${displayNativeUnit ? ` ${displayNativeUnit}` : ""}`;
                      return omzChartMetric === "volume"
                        ? zh
                          ? `${omzRes.label} · 体积演化 (${omzRes.compare === "le" ? "≤" : "≥"} ${thrLbl})`
                          : `${omzRes.label} Volume (${omzRes.compare === "le" ? "≤" : "≥"} ${thrLbl})`
                        : zh
                          ? `${omzRes.label} · 覆盖面积演化`
                          : `${omzRes.label} Area Evolution`;
                    })()}
                    subtitle={`${omzRes.labels[0] ?? ""} – ${omzRes.labels[omzRes.labels.length - 1] ?? ""}`}
                    xValues={omzRes.xValues}
                    xLabels={omzRes.labels}
                    values={omzSummary.arr}
                    xAxisLabel={zh ? "时间 (Year)" : "Time (Year)"}
                    yAxisLabel={
                      omzChartMetric === "volume"
                        ? zh
                          ? "体积"
                          : "Volume"
                        : zh
                          ? "面积"
                          : "Area"
                    }
                    unit={omzChartMetric === "volume" ? "km³" : "km²"}
                    accentColor={omzChartMetric === "volume" ? "#0ea5e9" : "#10b981"}
                    trend={
                      omzSummary.trend
                        ? {
                            slope: omzSummary.trend.slopePerYear,
                            intercept: omzSummary.trend.intercept,
                            label: `${zh ? "趋势" : "Trend"}: ${fmtSmart(omzSummary.trend.slopePerDecade)} ${omzChartMetric === "volume" ? "km³" : "km²"}/10yr · p=${omzSummary.trend.pValue < 0.001 ? "<0.001" : omzSummary.trend.pValue.toFixed(3)}`,
                          }
                        : null
                    }
                    filePrefix={`${variable ?? "var"}_omz_${omzChartMetric}`}
                  />
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* SUB-MODE 3: Zonal / Meridional Mean Section */}
      {subMode === "section" && (
        <div className="space-y-3">
          <div className="rounded-xl border border-border/60 bg-muted/25 p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-foreground inline-flex items-center gap-1.5">
                <SlidersHorizontal className="size-3.5 text-emerald-500" />
                <span>{zh ? "纬向 / 经向平均剖面" : "Zonal / Meridional Mean Section"}</span>
              </span>
              <span className="text-[10px] font-mono text-muted-foreground">
                {isDepth3D ? "2D Section" : "1D ±1σ"}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => setSectionAxis("zonal")}
                className={`h-7.5 rounded-lg border text-[11px] font-medium cursor-pointer transition-all ${
                  sectionAxis === "zonal"
                    ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold"
                    : "border-border/60 bg-background/60 hover:bg-muted text-foreground"
                }`}
              >
                {isDepth3D
                  ? zh
                    ? "纬向平均 (Lat×Depth)"
                    : "Zonal (Lat×Depth)"
                  : zh
                    ? "纬向平均 (Lat)"
                    : "Zonal Mean (Lat)"}
              </button>
              <button
                type="button"
                onClick={() => setSectionAxis("meridional")}
                className={`h-7.5 rounded-lg border text-[11px] font-medium cursor-pointer transition-all ${
                  sectionAxis === "meridional"
                    ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold"
                    : "border-border/60 bg-background/60 hover:bg-muted text-foreground"
                }`}
              >
                {isDepth3D
                  ? zh
                    ? "经向平均 (Lon×Depth)"
                    : "Merid. (Lon×Depth)"
                  : zh
                    ? "经向平均 (Lon)"
                    : "Merid. Mean (Lon)"}
              </button>
            </div>

            <div className="grid grid-cols-3 gap-1">
              {([
                ["global", zh ? "全球" : "Global"],
                [
                  "basin",
                  selectedBasinId !== 0
                    ? zh
                      ? BASIN_BY_ID[selectedBasinId]?.shortZh ?? "当前海盆"
                      : BASIN_BY_ID[selectedBasinId]?.nameEn ?? "Basin"
                    : zh
                      ? "当前海盆"
                      : "Active Basin",
                ],
                ["bbox", zh ? "框选区" : "Region Box"],
              ] as const).map(([sc, lbl]) => {
                const disabled = sc === "bbox" && !customRegionBox;
                return (
                  <button
                    key={sc}
                    type="button"
                    disabled={disabled}
                    title={disabled ? (zh ? "请先在「区域」中框选范围" : "Select a region box first") : undefined}
                    onClick={() => setSectionScope(sc)}
                    className={`h-6.5 rounded-md border text-[10.5px] font-medium cursor-pointer transition-colors truncate px-1.5 disabled:opacity-40 disabled:cursor-not-allowed ${
                      sectionScope === sc
                        ? "border-sky-500/60 bg-sky-500/15 text-sky-700 dark:text-sky-300 font-semibold"
                        : "border-border/60 bg-background/70 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {lbl}
                  </button>
                );
              })}
            </div>

            <Button
              size="sm"
              variant="default"
              disabled={!variable}
              onClick={handleComputeSection}
              className="w-full h-8 text-[11px] font-medium cursor-pointer bg-sky-600 hover:bg-sky-700 text-white"
            >
              <Activity className="size-3.5 mr-1.5" />
              {zh ? "绘制剖面" : "Plot Mean Section"}
            </Button>
          </div>

          {sectionChart &&
            (sectionChart.is3D && sectionChart.matrix && sectionChart.xValues && sectionChart.yValues ? (
              <ScientificHeatmapChart
                title={sectionChart.title}
                subtitle={sectionChart.subtitle}
                data={sectionChart.matrix}
                xValues={sectionChart.xValues}
                yValues={sectionChart.yValues}
                xAxisLabel={
                  sectionChart.axis === "zonal"
                    ? zh
                      ? "纬度 (Latitude)"
                      : "Latitude"
                    : zh
                      ? "经度 (Longitude)"
                      : "Longitude"
                }
                yAxisLabel={isDepth ? (zh ? "深度 (m)" : "Depth (m)") : dimNames[zIdx] || "Z"}
                unit={sectionChart.unit}
                invertY={isDepth}
                defaultContours={true}
                filePrefix={`${variable ?? "var"}_${sectionChart.axis}_section`}
              />
            ) : sectionChart.lineX && sectionChart.lineValues ? (
              <ScientificLineBandChart
                title={sectionChart.title}
                subtitle={sectionChart.subtitle}
                xValues={sectionChart.lineX}
                values={sectionChart.lineValues}
                stdValues={sectionChart.lineStds}
                xAxisLabel={
                  sectionChart.axis === "zonal"
                    ? zh
                      ? "纬度 (Latitude)"
                      : "Latitude"
                    : zh
                      ? "经度 (Longitude)"
                      : "Longitude"
                }
                yAxisLabel={variable ?? "Value"}
                unit={sectionChart.unit}
                accentColor="#10b981"
                filePrefix={`${variable ?? "var"}_${sectionChart.axis}_mean`}
              />
            ) : null)}
        </div>
      )}

      {/* Feedback & inline export/restore strip for vertical derived fields */}
      {err && (
        <div className="text-[11px] text-rose-700 dark:text-rose-400 bg-rose-500/10 border border-rose-500/25 rounded-lg px-2.5 py-1.5">
          {err}
        </div>
      )}
      {statusMsg && (
        <div className="text-[10.5px] font-mono text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 rounded-lg px-2.5 py-1.5">
          {statusMsg}
        </div>
      )}

      {showInlineActionStrip && isVerticalFieldActive && (
        <div className="flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2">
          <span className="flex-1 min-w-0 truncate text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
            {analysisInfo?.operation ?? temporalMode}
          </span>
          {onExportDerivedNc && (
            <Button
              size="sm"
              variant="outline"
              disabled={exportBusy}
              onClick={onExportDerivedNc}
              className="h-6.5 px-2 text-[10px] cursor-pointer shrink-0"
            >
              {exportBusy ? <Loader2 className="size-3 animate-spin mr-1" /> : <Download className="size-3 mr-1" />}
              {zh ? "导出当前分析场 .nc" : "Export .nc"}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={onRestoreOriginal}
            className="h-6.5 px-2 text-[10px] cursor-pointer text-muted-foreground hover:text-foreground shrink-0"
          >
            <RotateCcw className="size-3 mr-1" />
            {zh ? "恢复原始场" : "Restore"}
          </Button>
        </div>
      )}
    </div>
  );
};
