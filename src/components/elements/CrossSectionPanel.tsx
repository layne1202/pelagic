"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { useShallow } from "zustand/shallow";
import { RiCloseLargeLine } from "react-icons/ri";
import { Download, GripHorizontal, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button-enhanced";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore, isActiveField3D } from "@/stores/PlotStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { useAxisIndices, useGeoDimAxis, useValueScales } from "@/hooks";
import { GetCurrentArray, parseLoc } from "@/lib/helpers";
import { ensureFreshCurrentArray } from "@/data/zarr/GetArray";
import { unwrapLonAxis } from "@/lib/lonWrap";
import { sampleColormap } from "@/gpu/textures/colormap";
import { useLanguageStore } from "@/lib/i18n";
import useCSSVariable from "@/hooks/useCSSVariable";
import {
  buildGreatCirclePath,
  sampleTransect3D,
  sampleTransect3DFn,
  computeSmartContourLevels,
  parseCustomContourValues,
  formatContourLabel,
  computeContours,
  evalPchip1D,
} from "@/lib/transect";
import {
  buildCrossSectionExactKey,
  createVolumeTextureDecoder,
  getCachedCrossSectionExact,
  setCachedCrossSectionExact,
} from "@/lib/volumeFastDecode";
import {
  defaultShowContoursForLayout,
  detectVolumeAxisLayout,
  detectVolumeVerticalDomain,
  zIndexToDisplayFrac,
} from "@/lib/axisOrientation";
import { decodeCFTime, getTimeCalendarFromMeta } from "@/lib/oceanAnalytics";
import { beautifyScientificText, computeNiceLinearTicks } from "@/lib/figureExport";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { normalizeDepthToMeters, normalizeTempToC, sigmaTheta } from "@/lib/seawater";
import { buildGridBasinMask, lookupBasinId } from "@/lib/oceanBasins";
import { getDisplayUnitOpts } from "./colorbarUtils";
import { showToast } from "@/lib/toast";
import { computeVolumeLonShift, shiftedColToRawCol } from "@/data/geo/projectionPresets";
import {
  workspaceSnapshotRegistry,
  type WorkspaceCrossSectionSnapshot,
} from "@/lib/workspaceSnapshotRegistry";

const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint32Array([0x12345678]).buffer)[0] === 0x78;

function packRgbaU32(r: number, g: number, b: number, a = 255): number {
  return IS_LITTLE_ENDIAN
    ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0
    : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

const _tmpSrgbColor = new THREE.Color();
function sampleColormapSrgbBytes(t: number, cmap: THREE.DataTexture): [number, number, number] {
  const [lr, lg, lb] = sampleColormap(t, cmap);
  _tmpSrgbColor.setRGB(lr, lg, lb).convertLinearToSRGB();
  return [
    Math.round(Math.max(0, Math.min(1, _tmpSrgbColor.r)) * 255),
    Math.round(Math.max(0, Math.min(1, _tmpSrgbColor.g)) * 255),
    Math.round(Math.max(0, Math.min(1, _tmpSrgbColor.b)) * 255),
  ];
}

/**
 * Builds a 256-entry packed ABGR/RGBA Uint32Array LUT directly from `colormap.source.data`
 * (zero per-pixel sRGB<->linear Math.pow conversions), falling back to `sampleColormap`
 * only when raw image bytes are absent.
 */
function buildColormapAbgrLut(cmap: THREE.DataTexture): Uint32Array {
  const lut = new Uint32Array(256);
  const srcData = (cmap?.source?.data ?? null) as
    | { width?: number; data?: ArrayLike<number> }
    | null;
  if (srcData?.data && (srcData.width ?? 0) >= 2) {
    const width = srcData.width!;
    const data = srcData.data;
    const maxLo = width - 2;
    for (let i = 0; i < 256; i++) {
      const t = i / 255;
      const fac = t * (width - 1);
      const facIdx = Math.min(Math.floor(fac), maxLo);
      const mixVal = fac - facIdx;
      const lo = facIdx * 4;
      const hi = lo + 4;
      const r = Math.round(data[lo] + (data[hi] - data[lo]) * mixVal);
      const g = Math.round(data[lo + 1] + (data[hi + 1] - data[lo + 1]) * mixVal);
      const b = Math.round(data[lo + 2] + (data[hi + 2] - data[lo + 2]) * mixVal);
      lut[i] = packRgbaU32(r, g, b, 255);
    }
    return lut;
  }
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = sampleColormapSrgbBytes(i / 255, cmap);
    lut[i] = packRgbaU32(r, g, b, 255);
  }
  return lut;
}

function lutEntryToRgbCss(packed: number): string {
  if (IS_LITTLE_ENDIAN) {
    return `rgb(${packed & 255},${(packed >>> 8) & 255},${(packed >>> 16) & 255})`;
  }
  return `rgb(${(packed >>> 24) & 255},${(packed >>> 16) & 255},${(packed >>> 8) & 255})`;
}

/** Formats section values with scientific notation for small/huge magnitudes so 1e-7 never collapses to 0.000. */
export function formatCrossSectionValue(v: number): string {
  if (!Number.isFinite(v)) return "NaN";
  const abs = Math.abs(v);
  if (abs > 0 && (abs < 1e-3 || abs >= 1e6)) return v.toExponential(2);
  return abs >= 100 ? v.toFixed(2) : v.toFixed(3);
}

/** Strict oxygen variable matcher (prevents false-matching nutrients/carbon like no3/po4/dic in µmol/kg). */
export function isOxygenVariable(variable?: string | null): boolean {
  const vn = (variable ?? "").trim().toLowerCase();
  if (!vn) return false;
  return /(^|[^a-z])(o2|oxy|do|doxy|dissolved.?oxygen|oxygen|o_an|o_mn)([^a-z]|$)/i.test(vn);
}

/**
 * Converts standard OMZ oxygen thresholds (20 & 60 µmol/kg) into the dataset's native oxygen unit
 * (matching VerticalDiagTab.tsx), before applying any active display unit conversion.
 */
export function computeOmzNativeLevels(nativeUnit?: string | null): [number, number] {
  const u = (nativeUnit ?? "")
    .trim()
    .toLowerCase()
    .replace(/⁻¹/g, "-1")
    .replace(/⁻³/g, "-3")
    .replace(/μ/g, "µ")
    .replace(/\s+/g, " ");
  const hasPerM3 = u.includes("m-3") || u.includes("/m3") || u.includes("m^-3") || u.includes("m**-3");
  const hasPerKg = u.includes("kg-1") || u.includes("/kg") || u.includes("kg^-1") || u.includes("kg**-1");
  const hasPerL = u.includes("l-1") || u.includes("/l") || u.includes("l^-1") || u.includes("l**-1");
  const isMicroOrMilliMol =
    u.includes("mmol") || u.includes("umol") || u.includes("µmol") || u.includes("micromol") || u.includes("millimol");

  if (!isMicroOrMilliMol && /(?:^|[\s/])mol(?:\b|[\s/-])/.test(u) && hasPerM3) {
    return [0.02, 0.06];
  }
  if (!isMicroOrMilliMol && /(?:^|[\s/])mol(?:\b|[\s/-])/.test(u) && hasPerKg) {
    return [2e-5, 6e-5];
  }
  if (u.includes("ml") && hasPerL) {
    return [0.45, 1.34];
  }
  if (u.includes("mg") && hasPerL) {
    return [0.64, 1.92];
  }
  return [20, 60];
}

const DEPTH_NAME_RE = /^(depth|depth_std|depth_level|depth_t|depth_w|deptht|depthu|depthv|std_depth|dep|dep_\w+|lev|level|olevel|st_ocean|sw_ocean|z|z_t|z_t_\w+|z_w|z_w_\w+|zt|zw|zlev|moc_z|plev|pres|pressure|altitude|alt|sigma|eta|s_rho|s_w|rho_level)$/i;
const DEPTH_UNIT_RE = /^(m|meters?|metres?|cm|centimeters?|centimetres?|mm|millimeters?|millimetres?|km|dbar|decibars?|hpa|pa|mbar)$/i;

type DepthScaleMode = "index" | "linear" | "log";

function isDepthAxis(name?: string, unit?: string): boolean {
  if (name && DEPTH_NAME_RE.test(name.trim())) return true;
  if (unit && DEPTH_UNIT_RE.test(unit.trim())) return true;
  return false;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return [216, 220, 226];
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export interface DepthLogMetrics {
  zMin: number;
  zMax: number;
  zLogMin: number;
  zLogMax: number;
  zLogShift: number;
  isNonUniform: boolean;
}

/**
 * Computes depth scale bounds with surface-preserving shifted log mapping when `zMin <= 0`
 * (`log10(z + shift)` with `shift = Math.max(1, minPos * 0.5)`) so `z = 0 m` maps cleanly to `f = 0`.
 */
export function computeDepthLogMetrics(arr: ArrayLike<number>): DepthLogMetrics {
  const nz = arr.length;
  let zMin = Infinity;
  let zMax = -Infinity;
  let minPos = Infinity;
  for (let i = 0; i < nz; i++) {
    const v = Number(arr[i]);
    if (!Number.isFinite(v)) continue;
    if (v < zMin) zMin = v;
    if (v > zMax) zMax = v;
    if (v > 0 && v < minPos) minPos = v;
  }
  if (!Number.isFinite(zMin)) {
    zMin = 0;
    zMax = Math.max(1, nz - 1);
  }
  let zLogShift = 0;
  let zLogMin: number;
  let zLogMax: number;
  if (zMin <= 0) {
    const baseShift = Math.max(1, Number.isFinite(minPos) ? minPos * 0.5 : 1);
    zLogShift = zMin < 0 ? Math.max(baseShift, -zMin + 1) : baseShift;
    const minShifted = zMin + zLogShift;
    zLogMin = Math.log10(Math.max(minShifted, 1e-3));
    zLogMax = Math.log10(Math.max(zMax + zLogShift, minShifted * 1.1));
  } else {
    zLogMin = Math.log10(Math.max(zMin, 1e-3));
    zLogMax = Math.log10(Math.max(zMax, zMin * 1.1));
  }
  const isNonUniform = nz > 2 && Math.abs(Number(arr[nz - 1]) - Number(arr[0])) > 0;
  return { zMin, zMax, zLogMin, zLogMax, zLogShift, isNonUniform };
}

export function mapDepthToFrac(
  zVal: number,
  zMin: number,
  zMax: number,
  mode: DepthScaleMode,
  zLogMin: number,
  zLogMax: number,
  zLogShift = 0
): number {
  if (mode === "log") {
    const floorVal = Math.pow(10, zLogMin);
    const lv = Math.log10(Math.max(zVal + zLogShift, floorVal));
    const span = zLogMax - zLogMin;
    return span > 0 ? Math.max(0, Math.min(1, (lv - zLogMin) / span)) : 0;
  }
  const span = zMax - zMin;
  return span > 0 ? Math.max(0, Math.min(1, (zVal - zMin) / span)) : 0;
}

export function fracToZIndex(
  f: number,
  zArr: ArrayLike<number>,
  mode: DepthScaleMode,
  zMin: number,
  zMax: number,
  zLogMin: number,
  zLogMax: number,
  zLogShift = 0
): number {
  const n = zArr.length;
  if (n <= 1) return 0;
  if (mode === "index") return Math.max(0, Math.min(n - 1, f * (n - 1)));
  const target =
    mode === "log"
      ? Math.pow(10, zLogMin + f * (zLogMax - zLogMin)) - zLogShift
      : zMin + f * (zMax - zMin);
  const asc = zArr[0] <= zArr[n - 1];
  let lo = 0;
  let hi = n - 1;
  if (asc ? target <= zArr[0] : target >= zArr[0]) return 0;
  if (asc ? target >= zArr[n - 1] : target <= zArr[n - 1]) return n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (asc ? zArr[mid] < target : zArr[mid] > target) lo = mid;
    else hi = mid;
  }
  const d = zArr[hi] - zArr[lo];
  return Math.abs(d) < 1e-12 ? lo : lo + (target - zArr[lo]) / d;
}

function fmtCleanTick(val: number | undefined, unit?: string, calendar?: string): string {
  if (val === undefined || !Number.isFinite(val)) return "";
  const u = (unit ?? "").toLowerCase();
  if (u.includes("since")) {
    const d = decodeCFTime([val], unit, calendar)?.[0];
    return d ? d.label : parseLoc(val, unit, true);
  }
  const isDeg = u.includes("deg") || u.includes("°") || u.includes("north") || u.includes("south") || u.includes("east") || u.includes("west");
  if (isDeg) {
    // Only snap ±0.5° cell-center boundaries near 0°, ±90°, ±180° to crisp integers
    const nearest = Math.round(val);
    if (Math.abs(val - nearest) < 0.05) return `${nearest}°`;
    for (const edge of [-180, -90, 0, 90, 180]) {
      if (Math.abs(val - edge) <= 0.55) return `${edge}°`;
    }
    return `${val.toFixed(1)}°`;
  }
  if (Math.abs(val) >= 1000) return `${Math.round(val)}`;
  if (Math.abs(val - Math.round(val)) < 0.05) return `${Math.round(val)}`;
  return parseLoc(val, unit, true);
}

function fmtCoordWithUnit(val: number | undefined, unit?: string, calendar?: string): string {
  if (val === undefined || !Number.isFinite(val)) return "—";
  const base = fmtCleanTick(val, unit, calendar);
  const trimmedUnit = (unit ?? "").trim();
  const uLow = trimmedUnit.toLowerCase();
  if (!trimmedUnit || uLow.includes("since") || base.includes("°")) return base;
  if (uLow.includes("deg") || uLow.includes("north") || uLow.includes("south") || uLow.includes("east") || uLow.includes("west")) return base;
  if (base.endsWith(trimmedUnit)) return base;
  return `${base} ${trimmedUnit}`;
}

function alignAxisToCount(arr: ArrayLike<number> | undefined, count: number): number[] | undefined {
  if (!arr || arr.length === 0 || count <= 0) return undefined;
  if (arr.length === count) return Array.from(arr, Number);
  if (count === 1) return [Number(arr[0])];
  const out = new Array<number>(count);
  const maxSrc = arr.length - 1;
  for (let i = 0; i < count; i++) {
    out[i] = Number(arr[Math.round((i / (count - 1)) * maxSrc)]);
  }
  return out;
}

function parseUserCoordInput(raw: string): number {
  const s = raw.trim().replace(/[°\s]/g, "").toUpperCase().replace(/(METERS?|METRES?|DBAR|M|KM|HPA|PA)$/i, "");
  if (!s) return NaN;
  const negDir = s.endsWith("W") || s.endsWith("S");
  const posDir = s.endsWith("E") || s.endsWith("N");
  const core = (negDir || posDir) ? s.slice(0, -1) : s;
  const num = parseFloat(core);
  if (!Number.isFinite(num)) return NaN;
  return negDir ? -Math.abs(num) : num;
}

function fmtGeo(lon: number, lat: number): string {
  const ns = lat >= 0 ? "N" : "S";
  const ew = lon >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(1)}°${ns}, ${Math.abs(lon).toFixed(1)}°${ew}`;
}

function resolveSliceStart(
  ndEntry: number | [number, number] | null | undefined,
  zarrSl: [number, number | null] | undefined,
  plotSl: [number, number | null] | undefined
): number {
  const sPlot = plotSl && Number.isFinite(plotSl[0]) ? Math.floor(plotSl[0]) : 0;
  if (sPlot > 0) return sPlot;
  const sZarr = zarrSl && Number.isFinite(zarrSl[0]) ? Math.floor(zarrSl[0]) : 0;
  if (sZarr > 0) return sZarr;
  const sNd = Array.isArray(ndEntry)
    ? Number(ndEntry[0] ?? 0)
    : typeof ndEntry === "number"
      ? ndEntry
      : 0;
  return Number.isFinite(sNd) && sNd > 0 ? Math.floor(sNd) : 0;
}

function buildGuardedCompanionReq(params: {
  axis: "x" | "y";
  targetShape: number[] | undefined;
  nz: number;
  ny: number;
  nx: number;
  sliceIndex: number;
  ndSlices?: Record<number, number | [number, number] | null | undefined> | null;
  axisMapping?: { x?: number; y?: number; z?: number };
  zarrSlices: { z: [number, number | null]; y: [number, number | null]; x: [number, number | null] };
  plotSlices: { z: [number, number | null]; y: [number, number | null]; x: [number, number | null] };
}): { starts: number[]; counts: number[]; rows: number; cols: number } | null {
  const { axis, targetShape, nz, ny, nx, sliceIndex, ndSlices, axisMapping, zarrSlices, plotSlices } = params;
  if (!Array.isArray(targetShape) || targetShape.length < 3 || nz < 2 || ny < 1 || nx < 1) return null;
  const rank = targetShape.length;
  const mapped = [axisMapping?.z ?? -1, axisMapping?.y ?? -1, axisMapping?.x ?? -1];
  const active = mapped.map((v) => (Number.isInteger(v) && v >= 0 && v < rank ? v : -1));
  const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter((i) => !active.includes(i));
  for (let i = 2; i >= 0; i--) {
    if (active[i] < 0) active[i] = free.shift() ?? -1;
  }
  const [dZ, dY, dX] = active;
  // Guard against non-standard dimension ordering (must be canonical z < y < x for 2D slice reshaping)
  if (dZ < 0 || dY < 0 || dX < 0 || !(dZ < dY && dY < dX)) return null;

  const zOff = resolveSliceStart(ndSlices?.[dZ], zarrSlices.z, plotSlices.z);
  const yOff = resolveSliceStart(ndSlices?.[dY], zarrSlices.y, plotSlices.y);
  const xOff = resolveSliceStart(ndSlices?.[dX], zarrSlices.x, plotSlices.x);

  // Verify sub-slice fits cleanly within companion variable's targetShape
  if (zOff + nz > targetShape[dZ] || yOff + ny > targetShape[dY] || xOff + nx > targetShape[dX]) {
    return null;
  }

  const starts = new Array<number>(rank).fill(0);
  const counts = new Array<number>(rank).fill(1);
  for (let d = 0; d < rank; d++) {
    if (d === dZ || d === dY || d === dX) continue;
    const sl = ndSlices?.[d];
    const idx = Array.isArray(sl) ? sl[0] : typeof sl === "number" ? sl : 0;
    starts[d] = Number.isFinite(idx) ? Math.max(0, Math.min(targetShape[d] - 1, Math.floor(Number(idx)))) : 0;
    counts[d] = 1;
  }
  starts[dZ] = zOff;
  counts[dZ] = nz;
  if (axis === "x") {
    const safeCol = Math.max(0, Math.min(nx - 1, Math.round(sliceIndex)));
    starts[dY] = yOff;
    counts[dY] = ny;
    starts[dX] = xOff + safeCol;
    counts[dX] = 1;
  } else {
    const safeRow = Math.max(0, Math.min(ny - 1, Math.round(sliceIndex)));
    starts[dY] = yOff + safeRow;
    counts[dY] = 1;
    starts[dX] = xOff;
    counts[dX] = nx;
  }
  return {
    starts,
    counts,
    rows: nz,
    cols: axis === "x" ? ny : nx,
  };
}

export const CrossSectionPanel = () => {
  const zh = useLanguageStore((s) => s.language === "zh");
  const {
    showCrossSection,
    crossSectionAxis,
    sliceXPos,
    sliceYPos,
    sliceZPos,
    nanColor,
    cScale,
    cOffset,
    is360Deg,
    centralLon,
    transectMode,
    transectPoints,
    depthInterpMode,
    unitConversion,
    selectedBasinId,
    temporalMode,
    diffMeta,
    layerBarVisible,
    sparseInfo,
    sparseViewMode,
    restoredWorkspaceUI,
    playingCollapsedDim,
    plotZSlice,
    plotYSlice,
    plotXSlice,
    coarsen,
    setShowCrossSection,
    setCrossSectionAxis,
    selectCrossSectionAxis,
    closeCrossSection,
    setSliceXPos,
    setSliceYPos,
    setSliceZPos,
    setShowSliceX,
    setShowSliceY,
    setShowSliceZ,
    setTransectMode,
    clearTransectPoints,
    setDepthInterpMode,
  } = usePlotStore(
    useShallow((s) => ({
      showCrossSection: s.showCrossSection,
      crossSectionAxis: s.crossSectionAxis,
      sliceXPos: s.sliceXPos,
      sliceYPos: s.sliceYPos,
      sliceZPos: s.sliceZPos,
      nanColor: s.nanColor,
      cScale: s.cScale,
      cOffset: s.cOffset,
      is360Deg: s.is360Deg,
      centralLon: s.centralLon,
      transectMode: s.transectMode,
      transectPoints: s.transectPoints,
      depthInterpMode: s.depthInterpMode,
      unitConversion: s.unitConversion,
      selectedBasinId: s.selectedBasinId,
      temporalMode: s.temporalMode,
      diffMeta: s.diffMeta,
      layerBarVisible: s.layerBarVisible,
      sparseInfo: s.sparseInfo,
      sparseViewMode: s.sparseViewMode,
      restoredWorkspaceUI: s.restoredWorkspaceUI,
      playingCollapsedDim: s.playingCollapsedDim,
      plotZSlice: s.zSlice,
      plotYSlice: s.ySlice,
      plotXSlice: s.xSlice,
      coarsen: s.coarsen,
      setShowCrossSection: s.setShowCrossSection,
      setCrossSectionAxis: s.setCrossSectionAxis,
      selectCrossSectionAxis: s.selectCrossSectionAxis,
      closeCrossSection: s.closeCrossSection,
      setSliceXPos: s.setSliceXPos,
      setSliceYPos: s.setSliceYPos,
      setSliceZPos: s.setSliceZPos,
      setShowSliceX: s.setShowSliceX,
      setShowSliceY: s.setShowSliceY,
      setShowSliceZ: s.setShowSliceZ,
      setTransectMode: s.setTransectMode,
      clearTransectPoints: s.clearTransectPoints,
      setDepthInterpMode: s.setDepthInterpMode,
    }))
  );

  const {
    dataShape,
    dimNames,
    dimUnits,
    variable,
    variables,
    units,
    isFlat,
    plotOn,
    scalingFactors,
    flipY,
    mainTextures,
    zMeta,
    metadata,
    initStore,
    dataVersion,
    volumeFastFrameActive,
    useF16Textures,
  } = useGlobalStore(
    useShallow((s) => ({
      dataShape: s.dataShape,
      dimNames: s.dimNames,
      dimUnits: s.dimUnits,
      variable: s.variable,
      variables: s.variables,
      units: s.units,
      isFlat: s.isFlat,
      plotOn: s.plotOn,
      scalingFactors: s.scalingFactors,
      flipY: s.flipY,
      mainTextures: s.mainTextures,
      zMeta: s.zMeta,
      metadata: s.metadata,
      initStore: s.initStore,
      dataVersion: s.dataVersion,
      volumeFastFrameActive: s.volumeFastFrameActive,
      useF16Textures: s.useF16Textures,
    }))
  );
  const { ndSlices, axisMapping, ncModule, zarrZSlice, zarrYSlice, zarrXSlice } = useZarrStore(
    useShallow((s) => ({
      ndSlices: s.ndSlices,
      axisMapping: s.axisMapping,
      ncModule: s.ncModule,
      zarrZSlice: s.zSlice,
      zarrYSlice: s.ySlice,
      zarrXSlice: s.xSlice,
    }))
  );
  const isExportingVideo = useImageExportStore((s) => s.isExportingVideo);

  const { colormap, colormapName, flipColormap } = useColormapStore(
    useShallow((s) => ({
      colormap: s.colormap,
      colormapName: s.colormapName,
      flipColormap: s.flipColormap,
    }))
  );
  const cmapLut = useMemo(
    () => buildColormapAbgrLut(colormap),
    [colormap, colormapName, flipColormap]
  );
  const { analysisMode, analysisArray, analysisShape, operation, kernelOp } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      analysisArray: s.analysisArray,
      analysisShape: s.analysisShape,
      operation: s.analysisInfo?.operation,
      kernelOp: s.analysisInfo?.kernelOp,
    }))
  );
  const { xIdx, yIdx, zIdx } = useAxisIndices();
  const { xArray, yArray, zArray } = useGeoDimAxis();
  const valueScales = useValueScales();
  const bgVar = useCSSVariable("--background");
  const isLightTheme = (bgVar ?? "").trim().toLowerCase() === "white" || (bgVar ?? "").includes("255, 255, 255");

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mappedGridRef = useRef<Float32Array | null>(null);
  const offscreenImageDataRef = useRef<ImageData | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [exactSliceNonce, setExactSliceNonce] = useState(0);

  const [smooth, setSmooth] = useState(true);
  const [showContours, setShowContours] = useState(() =>
    defaultShowContoursForLayout(detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]))
  );
  const [showOmzLines, setShowOmzLines] = useState(false);
  const [showSigma0, setShowSigma0] = useState(false);
  const [showMldLine, setShowMldLine] = useState(false);
  const [sigmaGrid, setSigmaGrid] = useState<{ data: Float32Array; rows: number; cols: number } | null>(null);
  const [mldCurve, setMldCurve] = useState<(number | null)[] | null>(null);

  const activeAnalysisOp = analysisMode
    ? operation === "Convolution"
      ? kernelOp
      : operation
    : undefined;
  const unitOpts = useMemo(
    () => getDisplayUnitOpts(temporalMode, diffMeta?.op, activeAnalysisOp),
    [temporalMode, diffMeta?.op, activeAnalysisOp]
  );

  const isOxygenVar = useMemo(() => isOxygenVariable(variable), [variable]);

  const omzLevels = useMemo(() => {
    const [nativeLo, nativeHi] = computeOmzNativeLevels(units[0]);
    const lo = applyDisplayUnitConversion(nativeLo, unitConversion, unitOpts);
    const hi = applyDisplayUnitConversion(nativeHi, unitConversion, unitOpts);
    return [lo, hi] as const;
  }, [units, unitConversion, unitOpts]);

  const companionTS = useMemo(() => {
    const vars = variables || [];
    const tName = vars.find((v) => /^(thetao|temp|temperature|t_an|to|t)$/i.test(v)) ?? null;
    const sName = vars.find((v) => /^(so|sal|salinity|s_an|psal|s)$/i.test(v)) ?? null;
    return { tName, sName };
  }, [variables]);

  const lonShift = useMemo(() => {
    if (isFlat || !xArray || xArray.length < 2) return 0;
    const unwrapped = unwrapLonAxis(xArray);
    return computeVolumeLonShift({
      lonMinDeg: unwrapped.min,
      lonMaxDeg: unwrapped.max,
      is360Deg,
      centralLon,
    });
  }, [isFlat, xArray, is360Deg, centralLon]);

  // Fetch matching 2D slice of companion T/S on demand for σ₀ isopycnals & MLD line
  // Guarded against analysisMode overlays, coarsened grids, sub-slice crops, and non-standard dim order
  useEffect(() => {
    const zLayout = detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]);
    const active3D = isActiveField3D(isFlat, analysisMode, analysisShape);
    if (
      !active3D ||
      analysisMode ||
      coarsen ||
      (!showSigma0 && !showMldLine) ||
      !showCrossSection ||
      crossSectionAxis === "z" ||
      crossSectionAxis === "transect" ||
      zLayout !== "depth"
    ) {
      setSigmaGrid(null);
      setMldCurve(null);
      return;
    }
    const { tName, sName } = companionTS;
    const ncMod = useZarrStore.getState().ncModule as any;
    if (!tName || !sName || !ncMod?.getSlicedVariableArray) {
      setSigmaGrid(null);
      setMldCurve(null);
      return;
    }
    const activeNz = dataShape[0] ?? 1;
    const ny = dataShape[1] ?? 1;
    const nx = dataShape[2] ?? 1;
    if (activeNz < 2 || dataShape.length < 3) return;
    const sliceIdx =
      crossSectionAxis === "x"
        ? shiftedColToRawCol(Math.max(0, Math.min(nx - 1, Math.round(sliceXPos * (nx - 1)))), nx, lonShift)
        : Math.max(0, Math.min(ny - 1, Math.round(sliceYPos * (ny - 1))));
    let cancelled = false;
    (async () => {
      try {
        const [tMeta, sMeta] = await Promise.all([
          ncMod.getVariableInfo?.(tName),
          ncMod.getVariableInfo?.(sName),
        ]);
        if (cancelled) return;
        const reqT = buildGuardedCompanionReq({
          axis: crossSectionAxis,
          targetShape: tMeta?.shape,
          nz: activeNz,
          ny,
          nx,
          sliceIndex: sliceIdx,
          ndSlices,
          axisMapping,
          zarrSlices: { z: zarrZSlice, y: zarrYSlice, x: zarrXSlice },
          plotSlices: { z: plotZSlice, y: plotYSlice, x: plotXSlice },
        });
        const reqS = buildGuardedCompanionReq({
          axis: crossSectionAxis,
          targetShape: sMeta?.shape,
          nz: activeNz,
          ny,
          nx,
          sliceIndex: sliceIdx,
          ndSlices,
          axisMapping,
          zarrSlices: { z: zarrZSlice, y: zarrYSlice, x: zarrXSlice },
          plotSlices: { z: plotZSlice, y: plotYSlice, x: plotXSlice },
        });
        if (!reqT || !reqS || reqT.rows !== reqS.rows || reqT.cols !== reqS.cols) {
          setSigmaGrid(null);
          setMldCurve(null);
          showToast(
            useLanguageStore.getState().language === "zh"
              ? "伴随 T/S 变量维度、顺序或子切片与当前截面不匹配，无法叠加 σ₀ / MLD"
              : "Companion T/S grid shape, axis order, or sub-slice does not match active section",
            "warn"
          );
          return;
        }
        const [tArr, sArr] = await Promise.all([
          ncMod.getSlicedVariableArray(tName, reqT.starts, reqT.counts) as Promise<Float32Array>,
          ncMod.getSlicedVariableArray(sName, reqS.starts, reqS.counts) as Promise<Float32Array>,
        ]);
        if (cancelled) return;
        const { rows, cols } = reqT;
        if (!tArr || !sArr || tArr.length < rows * cols || sArr.length < rows * cols) {
          setSigmaGrid(null);
          setMldCurve(null);
          return;
        }
        const tUnit = String(tMeta?.attributes?.units ?? "");
        const sig = new Float32Array(rows * cols);
        const yRawForMask = alignAxisToCount(yArray, ny);
        const rawYMaskArr = flipY && yRawForMask ? [...yRawForMask].reverse() : yRawForMask;
        const xRawForMask = alignAxisToCount(xArray, nx);
        const sigBasinMask =
          selectedBasinId !== 0 && rawYMaskArr && xRawForMask && rawYMaskArr.length === ny && xRawForMask.length === nx
            ? buildGridBasinMask(selectedBasinId, rawYMaskArr, xRawForMask)
            : null;
        for (let r = 0; r < rows; r++) {
          const dstOff = r * cols;
          for (let c = 0; c < cols; c++) {
            const rawC = crossSectionAxis === "x"
              ? (flipY ? (cols - 1 - c) : c)
              : shiftedColToRawCol(c, cols, lonShift);
            const maskIdx2D = crossSectionAxis === "y" ? sliceIdx * nx + rawC : rawC * nx + sliceIdx;
            if (sigBasinMask && !sigBasinMask[maskIdx2D]) {
              sig[dstOff + c] = NaN;
              continue;
            }
            const srcIdx = dstOff + rawC;
            const tc = normalizeTempToC(Number(tArr[srcIdx]), tUnit);
            const sv = Number(sArr[srcIdx]);
            sig[dstOff + c] = sigmaTheta(sv, tc);
          }
        }
        setSigmaGrid({ data: sig, rows, cols });
        // Normalize depth coordinates to positive-down meters and sort shallow -> deep so MLD works
        // accurately for cm / km / negative / bottom-up depth axes (de Boyer Montégut 2004 ~10 m ref).
        const depthUnit = dimUnits[zIdx];
        const alignedZForMld = alignAxisToCount(zArray, rows) ?? Array.from({ length: rows }, (_, r) => r);
        const normDepths = alignedZForMld.map((v) => normalizeDepthToMeters(Number(v), depthUnit));
        const allNonPos = normDepths.length > 0 && normDepths.every((d) => !Number.isFinite(d) || d <= 0) && normDepths.some((d) => d < 0);
        const posDepths = allNonPos ? normDepths.map((d) => (Number.isFinite(d) ? Math.abs(d) : d)) : normDepths;
        const rowOrder = Array.from({ length: rows }, (_, r) => r).sort((a, b) => (posDepths[a] ?? a) - (posDepths[b] ?? b));

        const curve: (number | null)[] = new Array(cols).fill(null);
        for (let c = 0; c < cols; c++) {
          let refOrderIdx = -1;
          let bestDist10 = Infinity;
          let shallowestOrderIdx = -1;
          for (let oi = 0; oi < rowOrder.length; oi++) {
            const r = rowOrder[oi];
            const sv = sig[r * cols + c];
            if (!Number.isFinite(sv)) continue;
            if (shallowestOrderIdx < 0) shallowestOrderIdx = oi;
            const d = posDepths[r];
            if (Number.isFinite(d) && d <= 15) {
              const dist = Math.abs(d - 10);
              if (dist < bestDist10) {
                bestDist10 = dist;
                refOrderIdx = oi;
              }
            }
          }
          if (refOrderIdx < 0) refOrderIdx = shallowestOrderIdx;
          if (refOrderIdx < 0) continue;
          const refR = rowOrder[refOrderIdx];
          const refSig = sig[refR * cols + c];
          let prevR = refR;
          let prevSig = refSig;
          for (let oi = refOrderIdx + 1; oi < rowOrder.length; oi++) {
            const r = rowOrder[oi];
            const curSig = sig[r * cols + c];
            if (!Number.isFinite(curSig)) continue;
            if (curSig - refSig >= 0.03) {
              const frac = curSig > prevSig ? Math.max(0, Math.min(1, (refSig + 0.03 - prevSig) / (curSig - prevSig))) : 0;
              curve[c] = prevR + frac * (r - prevR);
              break;
            }
            prevR = r;
            prevSig = curSig;
          }
        }
        setMldCurve(curve);
      } catch {
        if (!cancelled) {
          setSigmaGrid(null);
          setMldCurve(null);
          showToast(
            useLanguageStore.getState().language === "zh"
              ? "读取伴随 T/S 切片失败，已隐藏 σ₀ / MLD"
              : "Failed to load companion T/S slice for σ₀ / MLD",
            "warn"
          );
        }
      }
    })();
    return () => { cancelled = true; };
  }, [showSigma0, showMldLine, showCrossSection, crossSectionAxis, sliceXPos, sliceYPos, companionTS, dataShape, dimNames, dimUnits, zIdx, zArray, xArray, yArray, selectedBasinId, ndSlices, axisMapping, flipY, dataVersion, lonShift, isFlat, analysisMode, analysisShape, coarsen, zarrZSlice, zarrYSlice, zarrXSlice, plotZSlice, plotYSlice, plotXSlice]);
  const [contourMode, setContourMode] = useState<"auto" | "step" | "values">("auto");
  const [contourCount, setContourCount] = useState<number>(8);
  const [contourRangeSrc, setContourRangeSrc] = useState<"slice" | "colorbar">("slice");
  const [contourStepInput, setContourStepInput] = useState<string>("");
  const [contourValuesInput, setContourValuesInput] = useState<string>("");
  const [contourShowLabels, setContourShowLabels] = useState<boolean>(true);
  const [contourDashNeg, setContourDashNeg] = useState<boolean>(true);
  const [contourColorMode, setContourColorMode] = useState<"dark" | "light">("dark");
  const [contourMeta, setContourMeta] = useState<{
    minV: number; maxV: number; step: number; count: number; suggested: number[]; activeLevels: number[];
  }>({ minV: 0, maxV: 0, step: 0, count: 0, suggested: [], activeLevels: [] });
  const [depthMode, setDepthMode] = useState<DepthScaleMode>("index");
  const [invertVert, setInvertVert] = useState<boolean | null>(null);
  const [hoverInfo, setHoverInfo] = useState<{ hLabel: string; vLabel: string; val: string } | null>(null);
  const [editingCoord, setEditingCoord] = useState(false);
  const [coordInputVal, setCoordInputVal] = useState("");
  const coordCommittedRef = useRef(false);

  // Draggable & resizable state (null pos = default bottom-right dock, clear of main plot, right toolbar & footer)
  const [panelWidth, setPanelWidth] = useState(() =>
    typeof window !== "undefined" ? Math.min(520, Math.max(360, window.innerWidth - 180)) : 520
  );
  const [panelPos, setPanelPos] = useState<{ x: number; y: number } | null>(null);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const resizeRef = useRef<{ startX: number; origW: number; fromLeft: boolean } | null>(null);

  const volLayout = useMemo(
    () => detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]),
    [dimNames, dimUnits, zIdx]
  );
  const isDepthVol = volLayout === "depth";
  const autoInvertVert = useMemo(() => {
    if (volLayout !== "depth") return false;
    const zName = dimNames[zIdx];
    const zMetaEntry = Array.isArray(zMeta)
      ? (zMeta as any[]).find((m) => m?.name === zName)
      : undefined;
    const positiveAttr = String(
      zMetaEntry?.attributes?.positive ?? zMetaEntry?.positive ?? ""
    )
      .trim()
      .toLowerCase();
    const zVals = zArray && zArray.length >= 2 ? zArray : undefined;
    const first = zVals ? Number(zVals[0]) : NaN;
    const last = zVals ? Number(zVals[zVals.length - 1]) : NaN;
    const validOrder = Number.isFinite(first) && Number.isFinite(last) && first !== last;
    if (positiveAttr === "up") {
      return validOrder ? first > last : false;
    }
    if (positiveAttr === "down") {
      return validOrder ? first < last : true;
    }
    return detectVolumeVerticalDomain({
      dimName: zName,
      dimUnit: dimUnits[zIdx],
      zArray: zVals,
      varName: variable,
    }).flipVerticalZ;
  }, [volLayout, dimNames, dimUnits, zIdx, zMeta, zArray, variable]);
  const lastRestoredContourNonceRef = useRef<number>(0);
  // Reset contour default whenever active variable or vertical axis layout changes:
  // depth sections -> ON, multi-time / Hovmöller sections -> OFF.
  // Compares against `restoredWorkspaceUI?.nonce` instead of a dangling boolean flag.
  useEffect(() => {
    if (!plotOn) return;
    const curRestored = usePlotStore.getState().restoredWorkspaceUI;
    if (
      curRestored &&
      curRestored.nonce !== lastRestoredContourNonceRef.current &&
      typeof curRestored.uiState?.crossSection?.showContours === "boolean"
    ) {
      lastRestoredContourNonceRef.current = curRestored.nonce;
      return;
    }
    setShowContours(defaultShowContoursForLayout(volLayout));
  }, [plotOn, variable, volLayout]);

  // Automatically close Cross-Section panel & 3D slice planes whenever user switches active variable/dataset
  // (skipped only when restoring a `.bzproj` project with `showCrossSection: true`).
  const prevVarKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const curKey = `${initStore ?? ""}::${variable ?? ""}`;
    if (prevVarKeyRef.current !== undefined && prevVarKeyRef.current !== curKey) {
      const ps = usePlotStore.getState();
      if (!ps.pendingProjectRestore && ps.showCrossSection) {
        closeCrossSection();
      }
    }
    prevVarKeyRef.current = curKey;
  }, [initStore, variable, closeCrossSection]);

  // Expose CrossSectionPanel local UI state for `.bzproj` save & hydrate cleanly on restore
  const csSnapRef = useRef<() => WorkspaceCrossSectionSnapshot>(() => ({
    smooth: true,
    showContours: true,
    showOmzLines: false,
    showSigma0: false,
    showMldLine: false,
    contourMode: "auto",
    contourCount: 8,
    contourRangeSrc: "slice",
    contourStepInput: "",
    contourValuesInput: "",
    contourShowLabels: true,
    contourDashNeg: true,
    contourColorMode: "dark",
    depthMode: "index",
    invertVert: null,
  }));
  csSnapRef.current = () => ({
    smooth,
    showContours,
    showOmzLines,
    showSigma0,
    showMldLine,
    contourMode,
    contourCount,
    contourRangeSrc,
    contourStepInput,
    contourValuesInput,
    contourShowLabels,
    contourDashNeg,
    contourColorMode,
    depthMode,
    invertVert,
    panelWidth,
    panelPos,
  });
  useEffect(() => {
    workspaceSnapshotRegistry.captureCrossSection = () => csSnapRef.current();
    return () => {
      workspaceSnapshotRegistry.captureCrossSection = null;
    };
  }, []);

  const lastRestoredCsNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!restoredWorkspaceUI || restoredWorkspaceUI.nonce === lastRestoredCsNonceRef.current) return;
    lastRestoredCsNonceRef.current = restoredWorkspaceUI.nonce;
    lastRestoredContourNonceRef.current = restoredWorkspaceUI.nonce;
    const snap = restoredWorkspaceUI.uiState?.crossSection;
    if (!snap) return;
    if (typeof snap.smooth === "boolean") setSmooth(snap.smooth);
    if (typeof snap.showContours === "boolean") setShowContours(snap.showContours);
    if (typeof snap.showOmzLines === "boolean") setShowOmzLines(snap.showOmzLines);
    if (typeof snap.showSigma0 === "boolean") setShowSigma0(snap.showSigma0);
    if (typeof snap.showMldLine === "boolean") setShowMldLine(snap.showMldLine);
    if (snap.contourMode === "auto" || snap.contourMode === "step" || snap.contourMode === "values") {
      setContourMode(snap.contourMode);
    }
    if (typeof snap.contourCount === "number" && Number.isFinite(snap.contourCount)) setContourCount(snap.contourCount);
    if (snap.contourRangeSrc === "slice" || snap.contourRangeSrc === "colorbar") setContourRangeSrc(snap.contourRangeSrc);
    if (typeof snap.contourStepInput === "string") setContourStepInput(snap.contourStepInput);
    if (typeof snap.contourValuesInput === "string") setContourValuesInput(snap.contourValuesInput);
    if (typeof snap.contourShowLabels === "boolean") setContourShowLabels(snap.contourShowLabels);
    if (typeof snap.contourDashNeg === "boolean") setContourDashNeg(snap.contourDashNeg);
    if (snap.contourColorMode === "dark" || snap.contourColorMode === "light") setContourColorMode(snap.contourColorMode);
    if (snap.depthMode === "index" || snap.depthMode === "linear" || snap.depthMode === "log") setDepthMode(snap.depthMode);
    if (snap.invertVert === null || typeof snap.invertVert === "boolean") setInvertVert(snap.invertVert);
    if (typeof snap.panelWidth === "number" && Number.isFinite(snap.panelWidth)) {
      setPanelWidth(Math.max(320, Math.min(960, Math.round(snap.panelWidth))));
    }
    if (snap.panelPos === null) {
      setPanelPos(null);
    } else if (snap.panelPos && Number.isFinite(snap.panelPos.x) && Number.isFinite(snap.panelPos.y)) {
      setPanelPos({ x: snap.panelPos.x, y: snap.panelPos.y });
    }
  }, [restoredWorkspaceUI]);
  const shouldInvertVert = invertVert ?? autoInvertVert;

  const activeVolShape = analysisMode && analysisShape.length === 3 ? analysisShape : dataShape;
  const is3D =
    isActiveField3D(isFlat, analysisMode, analysisShape) &&
    plotOn &&
    activeVolShape.length >= 3 &&
    activeVolShape[0] >= 2;
  const nz = is3D ? activeVolShape[0] : 1;
  const ny = is3D ? activeVolShape[1] : 1;
  const nx = is3D ? activeVolShape[2] : 1;

  // Automatically close cross-section & 3D slice planes if active field collapses to 2D
  useEffect(() => {
    if (!is3D && showCrossSection) {
      closeCrossSection();
    }
  }, [is3D, showCrossSection, closeCrossSection]);

  const zCalendar = useMemo(
    () =>
      getTimeCalendarFromMeta(zMeta as any, dimNames[zIdx]) ??
      getTimeCalendarFromMeta(metadata, dimNames[zIdx]),
    [zMeta, metadata, dimNames, zIdx]
  );

  // Always align coordinate arrays to the ACTIVE dataShape [nz, ny, nx] so coarsened or cropped grids
  // show full true lon/lat/depth coordinates and match the 3D slice frame position 1:1.
  const alignedXRaw = useMemo(() => alignAxisToCount(xArray, nx), [xArray, nx]);
  const alignedX = useMemo(() => {
    if (!alignedXRaw || !lonShift || alignedXRaw.length < 2) return alignedXRaw;
    const out: number[] = new Array(alignedXRaw.length);
    for (let i = 0; i < alignedXRaw.length; i++) {
      out[i] = alignedXRaw[shiftedColToRawCol(i, alignedXRaw.length, lonShift)];
    }
    return out;
  }, [alignedXRaw, lonShift]);
  const alignedY = useMemo(() => alignAxisToCount(yArray, ny), [yArray, ny]);
  const alignedZ = useMemo(() => alignAxisToCount(zArray, nz), [zArray, nz]);
  const alignedRawY = useMemo(
    () => (flipY && alignedY ? [...alignedY].reverse() : alignedY),
    [flipY, alignedY]
  );

  const zMetrics = useMemo(() => {
    const arr = alignedZ && alignedZ.length >= nz ? alignedZ : Array.from({ length: nz }, (_, i) => i);
    const metrics = computeDepthLogMetrics(arr);
    return { arr, ...metrics };
  }, [alignedZ, nz]);

  const effectiveDepthMode: DepthScaleMode =
    !isDepthVol
      ? "index"
      : depthMode === "log" && zMetrics.zMax <= 0
        ? "linear"
        : depthMode;

  const isHorizSlice = crossSectionAxis === "z";
  const pos = crossSectionAxis === "y" ? sliceYPos : crossSectionAxis === "z" ? sliceZPos : sliceXPos;
  const setPos = (val: number) => {
    const clamped = Math.max(0, Math.min(1, val));
    if (crossSectionAxis === "y") {
      setSliceYPos(clamped);
      selectCrossSectionAxis("y");
    } else if (crossSectionAxis === "z") {
      setSliceZPos(clamped);
      selectCrossSectionAxis("z");
    } else if (crossSectionAxis === "x") {
      setSliceXPos(clamped);
      selectCrossSectionAxis("x");
    }
  };

  const sliceLen = crossSectionAxis === "y" ? ny : crossSectionAxis === "z" ? nz : nx;
  const sliceIndex = useMemo(() => {
    return Math.max(0, Math.min(sliceLen - 1, Math.round(pos * Math.max(sliceLen - 1, 1))));
  }, [sliceLen, pos]);

  const fixedDimName =
    crossSectionAxis === "y" ? dimNames[yIdx] : crossSectionAxis === "z" ? dimNames[zIdx] : dimNames[xIdx];
  const fixedDimUnit =
    crossSectionAxis === "y" ? dimUnits[yIdx] : crossSectionAxis === "z" ? dimUnits[zIdx] : dimUnits[xIdx];
  // Matches DataCube.tsx: when flipY=true, raw row 0 is at sliceYPos=0 inside scale.y=-1 group
  const fixedCoordArr =
    crossSectionAxis === "y" ? alignedRawY : crossSectionAxis === "z" ? zMetrics.arr : alignedX;
  const fixedCoordLabel = fmtCoordWithUnit(
    Number(fixedCoordArr?.[sliceIndex]),
    fixedDimUnit,
    crossSectionAxis === "z" ? zCalendar : undefined
  );

  const horizArray = isHorizSlice || crossSectionAxis === "y" ? alignedX : alignedY;
  const horizName =
    crossSectionAxis === "transect"
      ? (zh ? "大圆距离" : "Distance")
      : isHorizSlice || crossSectionAxis === "y"
        ? dimNames[xIdx]
        : dimNames[yIdx];
  const horizUnit =
    crossSectionAxis === "transect"
      ? "km"
      : isHorizSlice || crossSectionAxis === "y"
        ? dimUnits[xIdx]
        : dimUnits[yIdx];
  const vertName = isHorizSlice ? (dimNames[yIdx] ?? (zh ? "纬度" : "Latitude")) : (dimNames[zIdx] ?? (zh ? "深度/层" : "Depth/Level"));
  const vertUnit = isHorizSlice ? (dimUnits[yIdx] ?? "") : (dimUnits[zIdx] ?? "");
  const isTimeVert = !isHorizSlice && (vertUnit ?? "").toLowerCase().includes("since");
  const yAsc = useMemo(() => {
    if (!yArray || yArray.length < 2) return true;
    return Number(yArray[0]) <= Number(yArray[yArray.length - 1]);
  }, [yArray]);

  const transectPath = useMemo(() => {
    if (crossSectionAxis !== "transect" || transectPoints.length < 2) return null;
    return buildGreatCirclePath(transectPoints[0], transectPoints[1], 120);
  }, [crossSectionAxis, transectPoints]);

  // Raw storage-order latitude array (matches GetCurrentArray() rows when flipY=true)
  const rawYArray = alignedRawY;

  // Build exact 2D Float32 slice request spec when rendering on a Gear-1.5 fast Volume frame
  // (during 4 FPS playback we decode instantaneously from the GPU texture buffer at <1 ms;
  //  when paused we transparently upgrade ONLY this tiny ~0.5 MB 2D slice from NVMe SSD in ~3-12 ms!).
  const exactSliceSpec = useMemo(() => {
    if (
      !showCrossSection ||
      !is3D ||
      analysisMode ||
      !volumeFastFrameActive ||
      crossSectionAxis === "transect" ||
      !ncModule?.isNative ||
      !variable
    ) {
      return null;
    }
    const meta = (zMeta as any[])?.find((m) => m?.name === variable);
    const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
    const rank = fullShape.length;
    if (rank < 4) return null;
    const mapped = [axisMapping.x, axisMapping.y, axisMapping.z].map((v) =>
      Number.isInteger(v) && v >= 0 && v < rank ? v : -1
    );
    const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter((i) => !mapped.includes(i));
    const [xDimIndex, yDimIndex, zDimIndex] = mapped.map((m) => (m >= 0 ? m : free.shift() ?? -1));
    if (zDimIndex < 0 || yDimIndex < 0 || xDimIndex < 0 || !(zDimIndex < yDimIndex && yDimIndex < xDimIndex)) {
      return null;
    }
    const zBase = resolveSliceStart(ndSlices?.[zDimIndex], zarrZSlice, plotZSlice);
    const yBase = resolveSliceStart(ndSlices?.[yDimIndex], zarrYSlice, plotYSlice);
    const xBase = resolveSliceStart(ndSlices?.[xDimIndex], zarrXSlice, plotXSlice);
    const rawSliceIdx =
      crossSectionAxis === "y"
        ? sliceIndex
        : crossSectionAxis === "x"
          ? shiftedColToRawCol(sliceIndex, nx, lonShift)
          : Math.min(nz - 1, sliceIndex);
    const starts = Array.from({ length: rank }, (_, d) => {
      if (d === zDimIndex) return crossSectionAxis === "z" ? zBase + rawSliceIdx : zBase;
      if (d === yDimIndex) return crossSectionAxis === "y" ? yBase + rawSliceIdx : yBase;
      if (d === xDimIndex) return crossSectionAxis === "x" ? xBase + rawSliceIdx : xBase;
      const s = ndSlices?.[d];
      return Array.isArray(s) ? (s[0] ?? 0) : typeof s === "number" ? s : 0;
    });
    const counts = Array.from({ length: rank }, (_, d) => {
      if (d === zDimIndex) return crossSectionAxis === "z" ? 1 : nz;
      if (d === yDimIndex) return crossSectionAxis === "y" ? 1 : ny;
      if (d === xDimIndex) return crossSectionAxis === "x" ? 1 : nx;
      return 1;
    });
    const expectedLen =
      crossSectionAxis === "y" ? nz * nx : crossSectionAxis === "x" ? nz * ny : ny * nx;
    const tKey = Array.from({ length: rank }, (_, d) =>
      d === zDimIndex || d === yDimIndex || d === xDimIndex ? "" : `${d}:${starts[d]}`
    )
      .filter(Boolean)
      .join(",");
    const sessionId =
      typeof ncModule.getSessionId === "function" ? ncModule.getSessionId() : initStore;
    const key = buildCrossSectionExactKey({
      sessionId,
      varPath: variable,
      tKey,
      axis: crossSectionAxis,
      rawSliceIdx,
      zSlice: [zBase, zBase + nz],
      ySlice: [yBase, yBase + ny],
      xSlice: [xBase, xBase + nx],
    });
    return { key, starts, counts, expectedLen };
  }, [
    showCrossSection,
    is3D,
    analysisMode,
    volumeFastFrameActive,
    crossSectionAxis,
    ncModule,
    variable,
    zMeta,
    axisMapping.x,
    axisMapping.y,
    axisMapping.z,
    ndSlices,
    zarrZSlice,
    zarrYSlice,
    zarrXSlice,
    plotZSlice,
    plotYSlice,
    plotXSlice,
    sliceIndex,
    nx,
    ny,
    nz,
    lonShift,
    initStore,
  ]);

  // Exact Float32 hydration spec for A→B great-circle transects on Gear-1.5 fast Volume frames
  const transectExactSpec = useMemo(() => {
    if (
      !showCrossSection ||
      !is3D ||
      analysisMode ||
      !volumeFastFrameActive ||
      crossSectionAxis !== "transect" ||
      !transectPath ||
      transectPath.length < 2 ||
      !variable
    ) {
      return null;
    }
    const meta = (zMeta as any[])?.find((m) => m?.name === variable);
    const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
    const rank = fullShape.length;
    let zDimIndex = -1;
    let yDimIndex = -1;
    let xDimIndex = -1;
    let zBase = resolveSliceStart(undefined, zarrZSlice, plotZSlice);
    let yBase = resolveSliceStart(undefined, zarrYSlice, plotYSlice);
    let xBase = resolveSliceStart(undefined, zarrXSlice, plotXSlice);
    let tKey = "0";
    if (rank >= 3) {
      const mapped = [axisMapping.x, axisMapping.y, axisMapping.z].map((v) =>
        Number.isInteger(v) && v >= 0 && v < rank ? v : -1
      );
      const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter((i) => !mapped.includes(i));
      const [dx, dy, dz] = mapped.map((m) => (m >= 0 ? m : free.shift() ?? -1));
      if (dz >= 0 && dy >= 0 && dx >= 0 && dz < dy && dy < dx) {
        zDimIndex = dz;
        yDimIndex = dy;
        xDimIndex = dx;
        zBase = resolveSliceStart(ndSlices?.[zDimIndex], zarrZSlice, plotZSlice);
        yBase = resolveSliceStart(ndSlices?.[yDimIndex], zarrYSlice, plotYSlice);
        xBase = resolveSliceStart(ndSlices?.[xDimIndex], zarrXSlice, plotXSlice);
        tKey = Array.from({ length: rank }, (_, d) => {
          if (d === zDimIndex || d === yDimIndex || d === xDimIndex) return "";
          const s = ndSlices?.[d];
          const v = Array.isArray(s) ? (s[0] ?? 0) : typeof s === "number" ? s : 0;
          return `${d}:${v}`;
        })
          .filter(Boolean)
          .join(",");
      }
    }
    const p0 = transectPath[0];
    const p1 = transectPath[transectPath.length - 1];
    const sessionId =
      ncModule && typeof ncModule.getSessionId === "function" ? ncModule.getSessionId() : initStore;
    const key = `${sessionId}|${variable}|t${tKey}|transect|${p0.lon.toFixed(3)},${p0.lat.toFixed(3)}-${p1.lon.toFixed(3)},${p1.lat.toFixed(3)}|n${transectPath.length}|z${zBase}-${zBase + nz}|y${yBase}-${yBase + ny}|x${xBase}-${xBase + nx}`;
    return {
      key,
      rank,
      zDimIndex,
      yDimIndex,
      xDimIndex,
      zBase,
      yBase,
      xBase,
      expectedLen: nz * transectPath.length,
    };
  }, [
    showCrossSection,
    is3D,
    analysisMode,
    volumeFastFrameActive,
    crossSectionAxis,
    transectPath,
    variable,
    zMeta,
    axisMapping.x,
    axisMapping.y,
    axisMapping.z,
    ndSlices,
    zarrZSlice,
    zarrYSlice,
    zarrXSlice,
    plotZSlice,
    plotYSlice,
    plotXSlice,
    nz,
    ny,
    nx,
    ncModule,
    initStore,
  ]);

  const fetchExactTransectFloat32 = useCallback(
    async (
      spec: NonNullable<typeof transectExactSpec>,
      signal?: AbortSignal
    ): Promise<Float32Array | null> => {
      if (!transectPath || !variable) return null;
      const cached = getCachedCrossSectionExact(spec.key);
      if (cached && cached.length === spec.expectedLen) return cached;

      // Fast minimal-bandwidth column batch fetch via native NetCDF backend (~100-250 KB instead of full 3D cube)
      if (
        ncModule?.isNative &&
        typeof ncModule.getSliceBatchBinary === "function" &&
        spec.rank >= 3 &&
        spec.zDimIndex >= 0 &&
        spec.yDimIndex >= 0 &&
        spec.xDimIndex >= 0 &&
        alignedXRaw?.length &&
        rawYArray?.length
      ) {
        try {
          const neededCols = new Set<number>();
          sampleTransect3DFn(
            (idx) => {
              neededCols.add(idx);
              return 0;
            },
            1,
            ny,
            nx,
            alignedXRaw,
            rawYArray,
            transectPath,
            1,
            is360Deg
          );
          const colIndices = Array.from(neededCols);
          if (colIndices.length > 0 && colIndices.length <= 1024) {
            const colMap = new Map<number, Float32Array>();
            const BATCH_SIZE = 128;
            for (let b = 0; b < colIndices.length; b += BATCH_SIZE) {
              if (signal?.aborted) return null;
              const chunk = colIndices.slice(b, b + BATCH_SIZE);
              const slices = chunk.map((colIdx) => {
                const cy = Math.floor(colIdx / nx);
                const cx = colIdx - cy * nx;
                const start = Array.from({ length: spec.rank }, (_, d) => {
                  if (d === spec.zDimIndex) return spec.zBase;
                  if (d === spec.yDimIndex) return spec.yBase + cy;
                  if (d === spec.xDimIndex) return spec.xBase + cx;
                  const s = ndSlices?.[d];
                  return Array.isArray(s) ? (s[0] ?? 0) : typeof s === "number" ? s : 0;
                });
                const count = Array.from({ length: spec.rank }, (_, d) =>
                  d === spec.zDimIndex ? nz : 1
                );
                return { start, count };
              });
              const items = await ncModule.getSliceBatchBinary(variable, slices, {
                priority: "foreground",
                signal,
              });
              if (signal?.aborted) return null;
              for (let i = 0; i < chunk.length; i++) {
                const d = items[i]?.data;
                if (d && d.length >= nz) {
                  colMap.set(chunk[i], d instanceof Float32Array ? d : new Float32Array(d));
                }
              }
            }
            if (colMap.size > 0) {
              const sliceStride = nx * ny;
              const values = sampleTransect3DFn(
                (idx) => {
                  const z = Math.floor(idx / sliceStride);
                  const col = colMap.get(idx - z * sliceStride);
                  return col ? col[z] : NaN;
                },
                nz,
                ny,
                nx,
                alignedXRaw,
                rawYArray,
                transectPath,
                1,
                is360Deg
              );
              setCachedCrossSectionExact(spec.key, values);
              return values;
            }
          }
        } catch {
          if (signal?.aborted) return null;
        }
      }

      // Fallback: hydrate full Float32 volume on demand via ensureFreshCurrentArray
      try {
        const hydrated = (await ensureFreshCurrentArray(undefined, signal)) as unknown;
        if (signal?.aborted) return null;
        const raw =
          hydrated &&
          typeof (hydrated as ArrayLike<number>).length === "number" &&
          (hydrated as ArrayLike<number>).length > 0
            ? (hydrated as ArrayLike<number>)
            : GetCurrentArray();
        if (!raw || raw.length < nz * ny * nx) return null;
        const sf = Math.pow(10, scalingFactors?.[0] ?? 0);
        const values = sampleTransect3D(
          raw,
          nz,
          ny,
          nx,
          alignedXRaw ?? [],
          rawYArray ?? [],
          transectPath,
          sf,
          is360Deg
        );
        setCachedCrossSectionExact(spec.key, values);
        return values;
      } catch {
        return null;
      }
    },
    [transectPath, variable, ncModule, alignedXRaw, rawYArray, ny, nx, nz, is360Deg, ndSlices, scalingFactors]
  );

  // When paused on a Gear-1.5 fast Volume frame, asynchronously hydrate ONLY the active 2D slice (~0.5 MB)
  // in exact IEEE-754 Float32 precision from NVMe SSD (~3-12 ms) so hover readouts & PNG exports stay exact.
  // Suppressed while MP4 video recording is active so CrossSection does not compete for I/O bandwidth.
  useEffect(() => {
    if (!exactSliceSpec || playingCollapsedDim !== null || isExportingVideo || !ncModule || !variable) return;
    if (getCachedCrossSectionExact(exactSliceSpec.key)?.length === exactSliceSpec.expectedLen) return;
    let cancelled = false;
    const ac = new AbortController();
    const timer = setTimeout(() => {
      if (cancelled || useImageExportStore.getState().isExportingVideo) return;
      void (async () => {
        try {
          const arr = await ncModule.getSlicedVariableArray(
            variable,
            exactSliceSpec.starts,
            exactSliceSpec.counts,
            { priority: "foreground", signal: ac.signal }
          );
          if (cancelled || !arr || arr.length !== exactSliceSpec.expectedLen) return;
          const f32 = arr instanceof Float32Array ? arr : new Float32Array(arr);
          setCachedCrossSectionExact(exactSliceSpec.key, f32);
          setExactSliceNonce((n) => n + 1);
        } catch {
          // Non-fatal: GPU-buffer decoded section remains cleanly rendered
        }
      })();
    }, 110);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      try {
        ac.abort();
      } catch {}
    };
  }, [exactSliceSpec, playingCollapsedDim, isExportingVideo, ncModule, variable]);

  // On-demand exact Float32 hydration for paused A→B transects under Gear-1.5 (suppressed during MP4 export)
  useEffect(() => {
    if (!transectExactSpec || playingCollapsedDim !== null || isExportingVideo) return;
    if (getCachedCrossSectionExact(transectExactSpec.key)?.length === transectExactSpec.expectedLen) return;
    let cancelled = false;
    const ac = new AbortController();
    const timer = setTimeout(() => {
      if (cancelled || useImageExportStore.getState().isExportingVideo) return;
      void (async () => {
        const vals = await fetchExactTransectFloat32(transectExactSpec, ac.signal);
        if (!cancelled && vals && vals.length === transectExactSpec.expectedLen) {
          setExactSliceNonce((n) => n + 1);
        }
      })();
    }, 140);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      try {
        ac.abort();
      } catch {}
    };
  }, [transectExactSpec, playingCollapsedDim, isExportingVideo, fetchExactTransectFloat32]);

  const buildSectionFromExact2D = useCallback(
    (exact2d: Float32Array) => {
      const sf = Math.pow(10, scalingFactors?.[0] ?? 0);
      const minV = applyDisplayUnitConversion((valueScales?.minVal ?? 0) * sf, unitConversion, unitOpts);
      const maxV = applyDisplayUnitConversion((valueScales?.maxVal ?? 1) * sf, unitConversion, unitOpts);
      const rangeV = maxV - minV || 1;
      const conv = (v: number) =>
        Number.isFinite(v) ? applyDisplayUnitConversion(v, unitConversion, unitOpts) : NaN;
      const basinMask =
        selectedBasinId !== 0 && rawYArray && alignedXRaw && rawYArray.length === ny && alignedXRaw.length === nx
          ? buildGridBasinMask(selectedBasinId, rawYArray, alignedXRaw)
          : null;
      if (crossSectionAxis === "z") {
        const cols = nx;
        const rows = ny;
        const values = new Float32Array(rows * cols);
        for (let r = 0; r < rows; r++) {
          const rawR = flipY ? rows - 1 - r : r;
          const dstOff = r * cols;
          const srcOff = rawR * nx;
          for (let c = 0; c < cols; c++) {
            const rawLonC = shiftedColToRawCol(c, nx, lonShift);
            if (basinMask && !basinMask[srcOff + rawLonC]) {
              values[dstOff + c] = NaN;
              continue;
            }
            const v = exact2d[srcOff + rawLonC];
            values[dstOff + c] = Number.isFinite(v) ? conv(v) : NaN;
          }
        }
        return { values, rows, cols, minV, maxV, rangeV, path: null };
      }
      const cols = crossSectionAxis === "y" ? nx : ny;
      const rows = nz;
      const values = new Float32Array(rows * cols);
      const rawSliceY = sliceIndex;
      const rawSliceX = shiftedColToRawCol(sliceIndex, nx, lonShift);
      const rowStride2d = crossSectionAxis === "y" ? nx : ny;
      for (let z = 0; z < nz; z++) {
        const srcZOff = z * rowStride2d;
        const dstZOff = z * cols;
        for (let c = 0; c < cols; c++) {
          const rawC =
            crossSectionAxis === "x"
              ? flipY
                ? ny - 1 - c
                : c
              : shiftedColToRawCol(c, nx, lonShift);
          const maskIdx2D = crossSectionAxis === "y" ? rawSliceY * nx + rawC : rawC * nx + rawSliceX;
          if (basinMask && !basinMask[maskIdx2D]) {
            values[dstZOff + c] = NaN;
            continue;
          }
          const v = exact2d[srcZOff + rawC];
          values[dstZOff + c] = Number.isFinite(v) ? conv(v) : NaN;
        }
      }
      return { values, rows, cols, minV, maxV, rangeV, path: null };
    },
    [
      scalingFactors,
      valueScales,
      unitConversion,
      unitOpts,
      selectedBasinId,
      rawYArray,
      alignedXRaw,
      ny,
      nx,
      nz,
      crossSectionAxis,
      flipY,
      lonShift,
      sliceIndex,
    ]
  );

  const buildSectionFromExactTransect = useCallback(
    (exactTransect: Float32Array) => {
      if (!transectPath) return null;
      const sf = Math.pow(10, scalingFactors?.[0] ?? 0);
      const minV = applyDisplayUnitConversion((valueScales?.minVal ?? 0) * sf, unitConversion, unitOpts);
      const maxV = applyDisplayUnitConversion((valueScales?.maxVal ?? 1) * sf, unitConversion, unitOpts);
      const rangeV = maxV - minV || 1;
      const conv = (v: number) =>
        Number.isFinite(v) ? applyDisplayUnitConversion(v, unitConversion, unitOpts) : NaN;
      const tCols = transectPath.length;
      const rows = Math.max(1, Math.min(nz, Math.floor(exactTransect.length / Math.max(1, tCols))));
      const values = new Float32Array(rows * tCols);
      if (selectedBasinId !== 0) {
        for (let c = 0; c < tCols; c++) {
          const inBasin = lookupBasinId(transectPath[c].lon, transectPath[c].lat) === selectedBasinId;
          for (let z = 0; z < rows; z++) {
            const idx = z * tCols + c;
            values[idx] = inBasin ? conv(exactTransect[idx]) : NaN;
          }
        }
      } else {
        for (let i = 0; i < values.length; i++) {
          values[i] = conv(exactTransect[i]);
        }
      }
      return { values, rows, cols: tCols, minV, maxV, rangeV, path: transectPath };
    },
    [transectPath, scalingFactors, valueScales, unitConversion, unitOpts, nz, selectedBasinId]
  );

  // Build 2D section data (cols = horiz, rows = vert)
  const section = useMemo(() => {
    if (!showCrossSection || !is3D) return null;
    const sf = Math.pow(10, scalingFactors?.[0] ?? 0);
    const minV = applyDisplayUnitConversion((valueScales?.minVal ?? 0) * sf, unitConversion, unitOpts);
    const maxV = applyDisplayUnitConversion((valueScales?.maxVal ?? 1) * sf, unitConversion, unitOpts);
    const rangeV = maxV - minV || 1;
    const conv = (v: number) => (Number.isFinite(v) ? applyDisplayUnitConversion(v, unitConversion, unitOpts) : NaN);
    const basinMask =
      selectedBasinId !== 0 && rawYArray && alignedXRaw && rawYArray.length === ny && alignedXRaw.length === nx
        ? buildGridBasinMask(selectedBasinId, rawYArray, alignedXRaw)
        : null;

    // Fast path for Gear-1.5 GPU volume frames:
    // 1) If exact Float32 2D slice or A→B transect is cached (paused/inspected), use full 32-bit float precision directly (0 ms).
    // 2) Otherwise decode the active 2D slice synchronously from `mainTextures[0].image.data` (<0.8 ms, 0 HTTP!).
    if (!analysisMode && volumeFastFrameActive) {
      if (crossSectionAxis === "transect" && transectExactSpec) {
        const exactTr = getCachedCrossSectionExact(transectExactSpec.key);
        if (exactTr && exactTr.length === transectExactSpec.expectedLen) {
          return buildSectionFromExactTransect(exactTr);
        }
      }
      const exact2d =
        exactSliceSpec && crossSectionAxis !== "transect"
          ? getCachedCrossSectionExact(exactSliceSpec.key)
          : undefined;
      if (exact2d && exact2d.length === exactSliceSpec!.expectedLen) {
        return buildSectionFromExact2D(exact2d);
      }

      const texBacking = (mainTextures?.[0] as any)?.image?.data as Uint8Array | Uint16Array | undefined;
      const sliceStride = nx * ny;
      if (texBacking && sliceStride > 0 && texBacking.length >= sliceStride) {
        const effNz = Math.max(1, Math.min(nz, Math.floor(texBacking.length / sliceStride)));
        const decoder = createVolumeTextureDecoder(
          texBacking,
          useF16Textures,
          valueScales?.minVal ?? 0,
          valueScales?.maxVal ?? 1
        );
        if (crossSectionAxis === "transect") {
          if (!transectPath) return null;
          const values = sampleTransect3DFn(
            decoder.at,
            effNz,
            ny,
            nx,
            alignedXRaw ?? [],
            rawYArray ?? [],
            transectPath,
            sf,
            is360Deg
          );
          const tCols = transectPath.length;
          if (selectedBasinId !== 0) {
            for (let c = 0; c < tCols; c++) {
              const inBasin = lookupBasinId(transectPath[c].lon, transectPath[c].lat) === selectedBasinId;
              for (let z = 0; z < effNz; z++) {
                const idx = z * tCols + c;
                values[idx] = inBasin ? conv(values[idx]) : NaN;
              }
            }
          } else {
            for (let i = 0; i < values.length; i++) values[i] = conv(values[i]);
          }
          return { values, rows: effNz, cols: tCols, minV, maxV, rangeV, path: transectPath };
        }
        if (crossSectionAxis === "z") {
          const cols = nx;
          const rows = ny;
          const values = new Float32Array(rows * cols);
          const safeZ = Math.min(effNz - 1, sliceIndex);
          const zOff = safeZ * sliceStride;
          for (let r = 0; r < rows; r++) {
            const rawR = flipY ? rows - 1 - r : r;
            const dstOff = r * cols;
            const srcOff = zOff + rawR * nx;
            const maskRowOff = rawR * nx;
            for (let c = 0; c < cols; c++) {
              const rawLonC = shiftedColToRawCol(c, nx, lonShift);
              if (basinMask && !basinMask[maskRowOff + rawLonC]) {
                values[dstOff + c] = NaN;
                continue;
              }
              const v = decoder.at(srcOff + rawLonC);
              values[dstOff + c] = Number.isFinite(v) ? conv(v * sf) : NaN;
            }
          }
          return { values, rows, cols, minV, maxV, rangeV, path: null };
        }
        const cols = crossSectionAxis === "y" ? nx : ny;
        const rows = effNz;
        const values = new Float32Array(rows * cols);
        const rawSliceY = sliceIndex;
        const rawSliceX = shiftedColToRawCol(sliceIndex, nx, lonShift);
        for (let z = 0; z < effNz; z++) {
          const zOff = z * sliceStride;
          const dstZOff = z * cols;
          for (let c = 0; c < cols; c++) {
            const rawC =
              crossSectionAxis === "x"
                ? flipY
                  ? ny - 1 - c
                  : c
                : shiftedColToRawCol(c, nx, lonShift);
            const maskIdx2D = crossSectionAxis === "y" ? rawSliceY * nx + rawC : rawC * nx + rawSliceX;
            if (basinMask && !basinMask[maskIdx2D]) {
              values[dstZOff + c] = NaN;
              continue;
            }
            const v = decoder.at(zOff + maskIdx2D);
            values[dstZOff + c] = Number.isFinite(v) ? conv(v * sf) : NaN;
          }
        }
        return { values, rows, cols, minV, maxV, rangeV, path: null };
      }
    }

    const raw = analysisMode && analysisArray.length > 1 ? analysisArray : GetCurrentArray();
    if (!raw || raw.length === 0) return null;
    const sliceStride = nx * ny;
    const effNz = sliceStride > 0 ? Math.max(1, Math.min(nz, Math.floor(raw.length / sliceStride))) : 1;

    if (crossSectionAxis === "transect") {
      if (!transectPath) return null;
      const values = sampleTransect3D(raw, effNz, ny, nx, alignedXRaw ?? [], rawYArray ?? [], transectPath, sf, is360Deg);
      const tCols = transectPath.length;
      if (selectedBasinId !== 0) {
        for (let c = 0; c < tCols; c++) {
          const inBasin = lookupBasinId(transectPath[c].lon, transectPath[c].lat) === selectedBasinId;
          for (let z = 0; z < effNz; z++) {
            const idx = z * tCols + c;
            values[idx] = inBasin ? conv(values[idx]) : NaN;
          }
        }
      } else {
        for (let i = 0; i < values.length; i++) values[i] = conv(values[i]);
      }
      return { values, rows: effNz, cols: tCols, minV, maxV, rangeV, path: transectPath };
    }

    if (crossSectionAxis === "z") {
      const cols = nx;
      const rows = ny;
      const values = new Float32Array(rows * cols);
      const safeZ = Math.min(effNz - 1, sliceIndex);
      const zOff = safeZ * sliceStride;
      for (let r = 0; r < rows; r++) {
        const rawR = flipY ? (rows - 1 - r) : r;
        const dstOff = r * cols;
        const srcOff = zOff + rawR * nx;
        const maskRowOff = rawR * nx;
        for (let c = 0; c < cols; c++) {
          const rawLonC = shiftedColToRawCol(c, nx, lonShift);
          if (basinMask && !basinMask[maskRowOff + rawLonC]) {
            values[dstOff + c] = NaN;
            continue;
          }
          const v = raw[srcOff + rawLonC];
          values[dstOff + c] = Number.isFinite(v) ? conv(v * sf) : NaN;
        }
      }
      return { values, rows, cols, minV, maxV, rangeV, path: null };
    }

    const cols = crossSectionAxis === "y" ? nx : ny;
    const rows = effNz;
    const values = new Float32Array(rows * cols);
    // Match DataCube.tsx sliceYPos directly to raw storage row index and sliceXPos via lonShift
    const rawSliceY = sliceIndex;
    const rawSliceX = shiftedColToRawCol(sliceIndex, nx, lonShift);
    for (let z = 0; z < effNz; z++) {
      const zOff = z * sliceStride;
      for (let c = 0; c < cols; c++) {
        const rawC = crossSectionAxis === "x"
          ? (flipY ? (ny - 1 - c) : c)
          : shiftedColToRawCol(c, nx, lonShift);
        const maskIdx2D = crossSectionAxis === "y" ? rawSliceY * nx + rawC : rawC * nx + rawSliceX;
        if (basinMask && !basinMask[maskIdx2D]) {
          values[z * cols + c] = NaN;
          continue;
        }
        const idx = zOff + maskIdx2D;
        const v = raw[idx];
        values[z * cols + c] = Number.isFinite(v) ? conv(v * sf) : NaN;
      }
    }
    return { values, rows, cols, minV, maxV, rangeV, path: null };
  }, [
    showCrossSection, is3D, analysisMode, analysisArray, crossSectionAxis,
    sliceIndex, nx, ny, nz, flipY, scalingFactors, valueScales, transectPath, alignedXRaw, rawYArray, is360Deg,
    unitConversion, unitOpts, selectedBasinId, mainTextures, dataVersion, lonShift,
    volumeFastFrameActive, useF16Textures, exactSliceSpec, transectExactSpec, exactSliceNonce,
    buildSectionFromExact2D, buildSectionFromExactTransect,
  ]);

  // Logical canvas coordinates (kept crisp at DPR)
  const cssW = 580;
  const cssH = 340;
  const padL = isTimeVert ? 78 : 62, padR = 76, padT = 36, padB = 46;
  const plotW = cssW - padL - padR;
  const plotH = cssH - padT - padB;

  const renderSectionToCanvas = useCallback((
    canvas: HTMLCanvasElement,
    dpr: number,
    opts: { forcePaperLight: boolean; updateMeta: boolean },
    sectionOverride?: typeof section
  ) => {
    const activeSec = sectionOverride ?? section;
    if (!activeSec) return;
    if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
      canvas.width = cssW * dpr;
      canvas.height = cssH * dpr;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const useLight = opts.forcePaperLight || isLightTheme;
    // Theme-matched journal canvas palette (Light/Export = white paper, Dark = refined slate)
    const cBg = useLight ? "#ffffff" : "#14161a";
    const cFrame = useLight ? "rgba(15, 23, 42, 0.42)" : "rgba(255, 255, 255, 0.28)";
    const cTitle = useLight ? "#0f172a" : "#f4f4f5";
    const cAxis = useLight ? "#1e293b" : "#e4e4e7";
    const cTick = useLight ? "#334155" : "#a1a1aa";
    const cSub = useLight ? "#475569" : "#a1a1aa";

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = cBg;
    ctx.fillRect(0, 0, cssW, cssH);

    // Precompute resampled grid mapped to uniform visual vertical coordinates
    // using real depth-axis interpolation for vertical sections, or direct lat-lon orientation (north UP) for depth layers
    const activeInterp = !isHorizSlice && isDepthVol ? depthInterpMode : "none";
    // For dense vertical grids (>=120 levels, e.g. 176-layer GLOBAL_DO) in uniform index mode,
    // stretching 176 -> 180 rows via PCHIP is visually indistinguishable yet costs 129k spline evals/frame.
    const directIndexCopy =
      !isHorizSlice &&
      effectiveDepthMode === "index" &&
      (activeInterp === "none" || activeSec.rows >= 120);
    const drawRows =
      isHorizSlice || directIndexCopy
        ? activeSec.rows
        : Math.max(activeSec.rows, 180);
    const drawCols = activeSec.cols;
    const totalGrid = drawRows * drawCols;
    let mappedGrid = mappedGridRef.current;
    if (!mappedGrid || mappedGrid.length !== totalGrid) {
      mappedGrid = new Float32Array(totalGrid);
      mappedGridRef.current = mappedGrid;
    }

    if (isHorizSlice) {
      for (let r = 0; r < drawRows; r++) {
        const srcR = yAsc ? drawRows - 1 - r : r;
        const srcOff = srcR * drawCols;
        const dstOff = r * drawCols;
        mappedGrid.set(activeSec.values.subarray(srcOff, srcOff + drawCols), dstOff);
      }
    } else if (directIndexCopy) {
      if (shouldInvertVert) {
        mappedGrid.set(activeSec.values.subarray(0, totalGrid));
      } else {
        for (let r = 0; r < drawRows; r++) {
          const srcOff = (drawRows - 1 - r) * drawCols;
          mappedGrid.set(activeSec.values.subarray(srcOff, srcOff + drawCols), r * drawCols);
        }
      }
    } else {
      for (let r = 0; r < drawRows; r++) {
        const f = drawRows > 1 ? r / (drawRows - 1) : 0;
        const vf = shouldInvertVert ? f : 1 - f;
        const fz = fracToZIndex(
          vf, zMetrics.arr, effectiveDepthMode,
          zMetrics.zMin, zMetrics.zMax, zMetrics.zLogMin, zMetrics.zLogMax, zMetrics.zLogShift
        );
        const z0 = Math.max(0, Math.min(activeSec.rows - 1, Math.floor(fz)));
        const z1 = Math.min(activeSec.rows - 1, z0 + 1);
        const zm1 = Math.max(0, z0 - 1);
        const zp2 = Math.min(activeSec.rows - 1, z1 + 1);
        const tz = fz - z0;
        for (let c = 0; c < drawCols; c++) {
          if (activeInterp === "none") {
            const zn = tz < 0.5 ? z0 : z1;
            mappedGrid[r * drawCols + c] = activeSec.values[zn * drawCols + c];
          } else if (activeInterp === "pchip" && activeSec.rows >= 4) {
            mappedGrid[r * drawCols + c] = evalPchip1D(
              activeSec.values[zm1 * drawCols + c],
              activeSec.values[z0 * drawCols + c],
              activeSec.values[z1 * drawCols + c],
              activeSec.values[zp2 * drawCols + c],
              tz
            );
          } else {
            const v0 = activeSec.values[z0 * drawCols + c];
            const v1 = activeSec.values[z1 * drawCols + c];
            if (!Number.isFinite(v0) && !Number.isFinite(v1)) {
              mappedGrid[r * drawCols + c] = NaN;
            } else if (!Number.isFinite(v0)) {
              mappedGrid[r * drawCols + c] = tz >= 0.5 ? v1 : NaN;
            } else if (!Number.isFinite(v1)) {
              mappedGrid[r * drawCols + c] = tz <= 0.5 ? v0 : NaN;
            } else {
              mappedGrid[r * drawCols + c] = v0 * (1 - tz) + v1 * tz;
            }
          }
        }
      }
    }

    // Reuse persistent offscreen canvas across renders (eliminates 60 DOM canvas allocs/sec while scrubbing)
    let off = offscreenCanvasRef.current;
    if (!off) {
      off = document.createElement("canvas");
      offscreenCanvasRef.current = off;
    }
    if (off.width !== drawCols || off.height !== drawRows) {
      off.width = drawCols;
      off.height = drawRows;
    }
    const octx = off.getContext("2d");
    if (!octx) return;
    let img = offscreenImageDataRef.current;
    if (!img || img.width !== drawCols || img.height !== drawRows) {
      img = octx.createImageData(drawCols, drawRows);
      offscreenImageDataRef.current = img;
    }
    const [nanR, nanG, nanB] = hexToRgb(nanColor);
    const px32 = new Uint32Array(img.data.buffer);
    const nanPacked = packRgbaU32(nanR, nanG, nanB, 255);
    const minV = activeSec.minV;
    const invRange = 1 / activeSec.rangeV;
    const totalPx = drawRows * drawCols;

    for (let i = 0; i < totalPx; i++) {
      const rawV = mappedGrid[i];
      if (!Number.isFinite(rawV)) {
        px32[i] = nanPacked;
      } else {
        let mapped = ((rawV - minV) * invRange) * cScale + cOffset;
        if (mapped < 0) mapped = 0;
        else if (mapped > 0.995) mapped = 0.995;
        px32[i] = cmapLut[(mapped * 255 + 0.5) | 0];
      }
    }
    octx.putImageData(img, 0, 0);

    // Time dimension must NEVER be smoothed/interpolated (keep discrete time steps crisp)
    ctx.imageSmoothingEnabled = isDepthVol ? smooth : false;
    ctx.drawImage(off, padL, padT, plotW, plotH);

    // Optional Adaptive / Custom Marching Squares Contour Overlay
    const span = activeSec.rangeV / Math.max(cScale, 1e-6);
    const cbMin = activeSec.minV - cOffset * span;
    const cbMax = cbMin + span;
    if (showContours) {
      // Measure actual finite range of THIS active 2D slice (much smarter than global colorbar extremes!)
      let sMin = Infinity;
      let sMax = -Infinity;
      for (let i = 0; i < mappedGrid.length; i++) {
        const v = mappedGrid[i];
        if (!Number.isFinite(v)) continue;
        if (v < sMin) sMin = v;
        if (v > sMax) sMax = v;
      }
      const useSlice = contourRangeSrc === "slice" && Number.isFinite(sMin) && Number.isFinite(sMax) && sMax > sMin;
      const rMin = useSlice ? sMin : cbMin;
      const rMax = useSlice ? sMax : cbMax;

      let levels: number[] = [];
      let activeStep = 0;
      let suggested: number[] = [];
      if (contourMode === "values") {
        levels = parseCustomContourValues(contourValuesInput);
        activeStep = levels.length >= 2 ? Math.abs(levels[1] - levels[0]) : Math.max(0, (rMax - rMin) / 8);
        suggested = computeSmartContourLevels(rMin, rMax, contourCount).suggestedSteps;
      } else {
        const parsedStep = contourMode === "step" ? parseFloat(contourStepInput) : undefined;
        const smart = computeSmartContourLevels(
          rMin,
          rMax,
          contourCount,
          parsedStep !== undefined && Number.isFinite(parsedStep) && parsedStep > 0 ? parsedStep : undefined
        );
        levels = smart.levels;
        activeStep = smart.step;
        suggested = smart.suggestedSteps;
      }
      if (opts.updateMeta) {
        const safeRMin = Number.isFinite(rMin) ? rMin : 0;
        const safeRMax = Number.isFinite(rMax) ? rMax : 0;
        const safeStep = Number.isFinite(activeStep) ? activeStep : 0;
        setContourMeta((prev) => {
          if (
            Math.abs(prev.minV - safeRMin) < 1e-9 &&
            Math.abs(prev.maxV - safeRMax) < 1e-9 &&
            Math.abs(prev.step - safeStep) < 1e-9 &&
            prev.count === levels.length
          ) {
            return prev;
          }
          return { minV: safeRMin, maxV: safeRMax, step: safeStep, count: levels.length, suggested, activeLevels: levels };
        });
      }

      const contours = computeContours(mappedGrid, drawRows, drawCols, levels);
      const sx = plotW / Math.max(drawCols - 1, 1);
      const sy = plotH / Math.max(drawRows - 1, 1);
      // Force crisp dark contours on pure-white archival PNG exports regardless of dark-theme setting
      const effectiveContourMode = opts.forcePaperLight ? "dark" : contourColorMode;
      const strokeBase = effectiveContourMode === "light" ? "rgba(255, 255, 255, 0.85)" : "rgba(15, 23, 42, 0.78)";
      const labelFill = effectiveContourMode === "light" ? "rgba(15, 23, 42, 0.96)" : "rgba(255, 255, 255, 0.96)";
      const labelHalo = effectiveContourMode === "light" ? "rgba(255, 255, 255, 0.88)" : "rgba(15, 23, 42, 0.84)";
      const placedLabels: [number, number][] = [];

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();
      for (const lvl of contours) {
        const isZero = Math.abs(lvl.level) < Math.max(1e-12, activeStep * 1e-6);
        const isNeg = lvl.level < -Math.max(1e-12, activeStep * 1e-6);
        ctx.strokeStyle = strokeBase;
        ctx.lineWidth = isZero ? 1.55 : 0.95;
        ctx.setLineDash(contourDashNeg && isNeg ? [4, 3] : []);
        ctx.beginPath();
        for (const seg of lvl.segments) {
          ctx.moveTo(padL + seg.x0 * sx, padT + seg.y0 * sy);
          ctx.lineTo(padL + seg.x1 * sx, padT + seg.y1 * sy);
        }
        ctx.stroke();

        // Pick interior segment closest to center of plot and prevent overlapping labels
        if (contourShowLabels && lvl.segments.length >= 2) {
          const cx = padL + plotW * 0.5;
          const cy = padT + plotH * 0.5;
          let bestPt: [number, number] | null = null;
          let bestScore = Infinity;
          const stepSample = Math.max(1, Math.floor(lvl.segments.length / 24));
          for (let i = 0; i < lvl.segments.length; i += stepSample) {
            const seg = lvl.segments[i];
            const px = padL + ((seg.x0 + seg.x1) * 0.5) * sx;
            const py = padT + ((seg.y0 + seg.y1) * 0.5) * sy;
            if (px < padL + 22 || px > padL + plotW - 22 || py < padT + 14 || py > padT + plotH - 14) continue;
            const collides = placedLabels.some(([ox, oy]) => Math.hypot(px - ox, py - oy) < 30);
            if (collides) continue;
            const score = Math.hypot(px - cx, py - cy);
            if (score < bestScore) {
              bestScore = score;
              bestPt = [px, py];
            }
          }
          if (bestPt) {
            placedLabels.push(bestPt);
            const lbl = formatContourLabel(lvl.level, activeStep);
            ctx.setLineDash([]);
            ctx.font = isZero ? "bold 9.5px system-ui, sans-serif" : "600 9px system-ui, sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.lineWidth = 2.8;
            ctx.lineJoin = "round";
            ctx.strokeStyle = labelHalo;
            ctx.strokeText(lbl, bestPt[0], bestPt[1]);
            ctx.fillStyle = labelFill;
            ctx.fillText(lbl, bestPt[0], bestPt[1]);
          }
        }
      }
      ctx.setLineDash([]);
      ctx.restore();
    }

    // OMZ (20 / 60 µmol/kg converted to active display units) — only for raw/absolute O₂ fields
    if (showOmzLines && isOxygenVar && !unitOpts.isDelta && !unitOpts.isPercent) {
      const [omzLow, omzHigh] = omzLevels;
      const omzContours = computeContours(mappedGrid, drawRows, drawCols, [omzLow, omzHigh]);
      const sxO = plotW / Math.max(drawCols - 1, 1);
      const syO = plotH / Math.max(drawRows - 1, 1);
      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();
      for (const lvl of omzContours) {
        const isLow = Math.abs(lvl.level - omzLow) <= Math.abs(lvl.level - omzHigh);
        ctx.strokeStyle = isLow
          ? (useLight ? "rgba(225, 29, 72, 0.95)" : "rgba(244, 63, 94, 0.95)")
          : (useLight ? "rgba(217, 119, 6, 0.95)" : "rgba(251, 191, 36, 0.95)");
        ctx.lineWidth = isLow ? 1.8 : 1.4;
        ctx.setLineDash(isLow ? [] : [5, 3]);
        ctx.beginPath();
        for (const seg of lvl.segments) {
          ctx.moveTo(padL + seg.x0 * sxO, padT + seg.y0 * syO);
          ctx.lineTo(padL + seg.x1 * sxO, padT + seg.y1 * syO);
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.restore();
    }

    // σ₀ isopycnal reference contours & MLD dashed curve (from companion T & S)
    // Uses zIndexToDisplayFrac so overlays stay locked to index / linear / log depth axes
    if ((showSigma0 || showMldLine) && sigmaGrid && crossSectionAxis !== "z" && crossSectionAxis !== "transect") {
      const { data: sd, rows: sr, cols: sc } = sigmaGrid;
      const sxS = plotW / Math.max(sc - 1, 1);
      const mapRowY = (rIdx: number) => {
        let f: number;
        if (effectiveDepthMode === "log" && zMetrics.zLogShift > 0) {
          const nZ = zMetrics.arr.length;
          if (nZ <= 1) {
            f = 0;
          } else {
            const clamped = Math.max(0, Math.min(nZ - 1, rIdx));
            const lo = Math.floor(clamped);
            const hi = Math.min(nZ - 1, lo + 1);
            const zVal = Number(zMetrics.arr[lo]) + (Number(zMetrics.arr[hi]) - Number(zMetrics.arr[lo])) * (clamped - lo);
            f = mapDepthToFrac(
              zVal,
              zMetrics.zMin,
              zMetrics.zMax,
              "log",
              zMetrics.zLogMin,
              zMetrics.zLogMax,
              zMetrics.zLogShift
            );
          }
        } else {
          f = zIndexToDisplayFrac(
            rIdx,
            zMetrics.arr,
            effectiveDepthMode,
            zMetrics.zMin,
            zMetrics.zMax,
            zMetrics.zLogMin,
            zMetrics.zLogMax
          );
        }
        return shouldInvertVert ? padT + f * plotH : padT + (1 - f) * plotH;
      };
      const sigStroke = useLight ? "rgba(15, 23, 42, 0.85)" : "rgba(255, 255, 255, 0.85)";
      const sigHalo = useLight ? "rgba(255, 255, 255, 0.9)" : "rgba(15, 23, 42, 0.85)";
      const sigText = useLight ? "#0f172a" : "#ffffff";
      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();
      if (showSigma0) {
        const sigLevels = [22, 23, 24, 24.5, 25, 25.5, 26, 26.5, 27, 27.5, 27.8];
        const sigContours = computeContours(sd, sr, sc, sigLevels);
        ctx.strokeStyle = sigStroke;
        ctx.lineWidth = 1.15;
        ctx.setLineDash([]);
        for (const lvl of sigContours) {
          ctx.beginPath();
          for (const seg of lvl.segments) {
            ctx.moveTo(padL + seg.x0 * sxS, mapRowY(seg.y0));
            ctx.lineTo(padL + seg.x1 * sxS, mapRowY(seg.y1));
          }
          ctx.stroke();
          if (lvl.segments.length >= 2) {
            const mid = lvl.segments[Math.floor(lvl.segments.length / 2)];
            const lx = padL + ((mid.x0 + mid.x1) * 0.5) * sxS;
            const ly = mapRowY((mid.y0 + mid.y1) * 0.5);
            ctx.font = "600 9px system-ui, sans-serif";
            ctx.strokeStyle = sigHalo;
            ctx.lineWidth = 2.6;
            ctx.strokeText(`σ₀ ${lvl.level}`, lx, ly);
            ctx.fillStyle = sigText;
            ctx.fillText(`σ₀ ${lvl.level}`, lx, ly);
            ctx.strokeStyle = sigStroke;
            ctx.lineWidth = 1.15;
          }
        }
      }
      if (showMldLine && mldCurve && mldCurve.length === sc) {
        ctx.strokeStyle = useLight ? "#d97706" : "#fbbf24";
        ctx.lineWidth = 1.8;
        ctx.setLineDash([6, 3]);
        ctx.beginPath();
        let pen = false;
        for (let c = 0; c < sc; c++) {
          const rVal = mldCurve[c];
          if (rVal === null) { pen = false; continue; }
          const px = padL + c * sxS;
          const py = mapRowY(rVal);
          if (!pen) { ctx.moveTo(px, py); pen = true; } else { ctx.lineTo(px, py); }
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
    }

    // Plot border frame
    ctx.strokeStyle = cFrame;
    ctx.lineWidth = 1;
    ctx.strokeRect(padL, padT, plotW, plotH);

    // Title (beautified chemical formulas & units, always preserving A→B lon/lat coords!)
    ctx.fillStyle = cTitle;
    ctx.font = "600 13px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    const prettyVar = beautifyScientificText(variable ?? "Var");
    let titleText: string;
    if (crossSectionAxis === "transect" && transectPoints.length >= 2) {
      const a = transectPoints[0];
      const b = transectPoints[1];
      titleText = `${prettyVar} — A(${fmtGeo(a.lon, a.lat)}) → B(${fmtGeo(b.lon, b.lat)})`;
    } else {
      const axisTitle = crossSectionAxis === "y"
        ? (isDepthVol ? (zh ? "沿纬线剖面" : "Zonal") : (zh ? "沿纬线时间剖面" : "Zonal Hovmöller"))
        : crossSectionAxis === "z"
          ? (zh ? "水平深度切片" : "Depth Layer")
          : (isDepthVol ? (zh ? "沿经线剖面" : "Meridional") : (zh ? "沿经线时间剖面" : "Merid. Hovmöller"));
      titleText = `${prettyVar} — ${axisTitle} (${fixedDimName} = ${fixedCoordLabel})`;
    }
    ctx.fillText(titleText, padL + plotW / 2, 22);

    // Horizontal ticks
    const hTicks = 5;
    ctx.strokeStyle = cFrame;
    ctx.font = "11px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = cTick;
    ctx.textAlign = "center";
    for (let i = 0; i < hTicks; i++) {
      const f = i / (hTicks - 1);
      const x = padL + f * plotW;
      const idx = Math.round(f * (activeSec.cols - 1));
      const label =
        crossSectionAxis === "transect" && activeSec.path
          ? `${activeSec.path[idx].distKm.toFixed(0)}`
          : fmtCleanTick(horizArray?.[idx], horizUnit);
      ctx.beginPath();
      ctx.moveTo(x, padT + plotH);
      ctx.lineTo(x, padT + plotH + 4);
      ctx.stroke();
      ctx.fillText(label, x, padT + plotH + 17);
    }
    ctx.fillStyle = cAxis;
    ctx.font = "500 11.5px system-ui, -apple-system, sans-serif";
    ctx.fillText(
      `${horizName ?? ""}${horizUnit && !(horizUnit.toLowerCase().includes("deg")) ? ` [${horizUnit}]` : ""}`,
      padL + plotW / 2,
      cssH - 10
    );

    // Vertical ticks obeying chosen scale mode (or latitude north-up for horizontal depth layers)
    const vTicks = 5;
    ctx.textAlign = "right";
    ctx.font = "11px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = cTick;
    for (let i = 0; i < vTicks; i++) {
      const f = i / (vTicks - 1);
      const y = padT + f * plotH;
      let label: string;
      if (isHorizSlice) {
        const srcIdx = Math.min(
          activeSec.rows - 1,
          Math.max(0, Math.round((yAsc ? 1 - f : f) * (activeSec.rows - 1)))
        );
        label = fmtCleanTick(alignedY?.[srcIdx], vertUnit);
      } else {
        const vf = shouldInvertVert ? f : 1 - f;
        let zLabelVal: number;
        if (effectiveDepthMode === "index") {
          const z = Math.min(activeSec.rows - 1, Math.max(0, Math.round(vf * (activeSec.rows - 1))));
          zLabelVal = zMetrics.arr[z];
        } else if (effectiveDepthMode === "log") {
          zLabelVal = Math.pow(10, zMetrics.zLogMin + vf * (zMetrics.zLogMax - zMetrics.zLogMin)) - zMetrics.zLogShift;
        } else {
          zLabelVal = zMetrics.zMin + vf * (zMetrics.zMax - zMetrics.zMin);
        }
        label = fmtCleanTick(zLabelVal, vertUnit, zCalendar);
      }
      ctx.beginPath();
      ctx.moveTo(padL - 4, y);
      ctx.lineTo(padL, y);
      ctx.stroke();
      ctx.fillText(label, padL - 8, y + 4);
    }
    ctx.save();
    ctx.translate(14, padT + plotH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = "center";
    ctx.fillStyle = cAxis;
    ctx.font = "500 11.5px system-ui, -apple-system, sans-serif";
    const scaleTag = !isHorizSlice && isDepthVol && effectiveDepthMode === "log" ? " (log)" : "";
    const cleanVertUnit =
      vertUnit && !vertUnit.toLowerCase().includes("since") && !vertUnit.toLowerCase().includes("deg")
        ? ` [${vertUnit}]`
        : "";
    ctx.fillText(`${vertName}${cleanVertUnit}${scaleTag}`, 0, 0);
    ctx.restore();

    // Right vertical colorbar (packed sRGB LUT matching main viewport)
    const cbX = padL + plotW + 14;
    const cbW = 14;
    for (let py = 0; py < plotH; py++) {
      const f = Math.max(0, Math.min(0.995, 1 - py / Math.max(plotH - 1, 1)));
      ctx.fillStyle = lutEntryToRgbCss(cmapLut[(f * 255 + 0.5) | 0]);
      ctx.fillRect(cbX, padT + py, cbW, 1.5);
    }
    ctx.strokeStyle = cFrame;
    ctx.lineWidth = 0.9;
    ctx.strokeRect(cbX, padT, cbW, plotH);
    ctx.textAlign = "left";
    ctx.fillStyle = cTick;
    ctx.font = "10.5px system-ui, -apple-system, sans-serif";
    const niceCbTicks = computeNiceLinearTicks(cbMin, cbMax, 5);
    for (const tk of niceCbTicks) {
      const ty = padT + (1 - tk.frac) * plotH;
      ctx.beginPath();
      ctx.moveTo(cbX + cbW, ty);
      ctx.lineTo(cbX + cbW + 3, ty);
      ctx.stroke();
      ctx.fillText(tk.label, cbX + cbW + 5, ty + 3.5);
    }
    const dispUnitStr = formatDisplayUnit(units?.[0], unitConversion, unitOpts);
    if (dispUnitStr) {
      ctx.fillStyle = cSub;
      ctx.font = "10px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(beautifyScientificText(dispUnitStr), cbX + cbW / 2, padT - 6);
    }
  }, [
    section, cmapLut, colormap, colormapName, flipColormap, nanColor, cScale, cOffset,
    smooth, showContours, showOmzLines, showSigma0, showMldLine, sigmaGrid, mldCurve, isOxygenVar, omzLevels,
    contourMode, contourCount, contourRangeSrc, contourStepInput, contourValuesInput, contourShowLabels, contourDashNeg, contourColorMode,
    shouldInvertVert, effectiveDepthMode, zMetrics,
    crossSectionAxis, isHorizSlice, yAsc, alignedY, fixedDimName, fixedCoordLabel, horizArray, horizName, horizUnit,
    vertName, vertUnit, variable, units, zh, transectPoints, isDepthVol, depthInterpMode, isLightTheme, unitConversion, unitOpts,
    padL, plotW, plotH,
  ]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !section) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // Avoid triggering a redundant second React re-render via setContourMeta on every 4 FPS playback frame
    renderSectionToCanvas(canvas, dpr, { forcePaperLight: false, updateMeta: playingCollapsedDim === null });
  }, [renderSectionToCanvas, section, playingCollapsedDim]);

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || !section) return;
    const rect = canvas.getBoundingClientRect();
    const cx = ((e.clientX - rect.left) / rect.width) * cssW;
    const cy = ((e.clientY - rect.top) / rect.height) * cssH;
    if (cx < padL || cx > padL + plotW || cy < padT || cy > padT + plotH) {
      setHoverInfo(null);
      usePlotStore.getState().setHoverCoord(null);
      return;
    }
    const fx = (cx - padL) / plotW;
    const fy = (cy - padT) / plotH;
    const col = Math.min(section.cols - 1, Math.max(0, Math.round(fx * (section.cols - 1))));
    const hLabel =
      crossSectionAxis === "transect" && section.path
        ? `${section.path[col].distKm.toFixed(0)} km`
        : fmtCoordWithUnit(horizArray?.[col], horizUnit);
    if (isHorizSlice) {
      const rowIdx = Math.min(section.rows - 1, Math.max(0, Math.round((yAsc ? 1 - fy : fy) * (section.rows - 1))));
      const physVal = section.values[rowIdx * section.cols + col];
      const dispUnit = formatDisplayUnit(units?.[0], unitConversion, unitOpts);
      const realVal = !Number.isFinite(physVal)
        ? "NaN"
        : `${formatCrossSectionValue(physVal)}${dispUnit ? ` ${dispUnit}` : ""}`;
      setHoverInfo({
        hLabel,
        vLabel: fmtCoordWithUnit(alignedY?.[rowIdx], vertUnit),
        val: realVal,
      });
      usePlotStore.getState().setHoverCoord({
        axis: "z",
        fracX: fx,
        fracY: yAsc ? 1 - fy : fy,
        fracZ: sliceZPos,
      });
      return;
    }
    const vf = shouldInvertVert ? fy : 1 - fy;
    const fz = fracToZIndex(vf, zMetrics.arr, effectiveDepthMode, zMetrics.zMin, zMetrics.zMax, zMetrics.zLogMin, zMetrics.zLogMax, zMetrics.zLogShift);
    const z = Math.min(section.rows - 1, Math.max(0, Math.round(fz)));
    const physVal = section.values[z * section.cols + col];
    const dispUnit = formatDisplayUnit(units?.[0], unitConversion, unitOpts);
    const realVal = !Number.isFinite(physVal)
      ? "NaN"
      : `${formatCrossSectionValue(physVal)}${dispUnit ? ` ${dispUnit}` : ""}`;
    setHoverInfo({
      hLabel,
      vLabel: fmtCoordWithUnit(Number(zMetrics.arr[z]), vertUnit, zCalendar),
      val: realVal,
    });
    if (crossSectionAxis === "y" || crossSectionAxis === "x") {
      usePlotStore.getState().setHoverCoord({
        axis: crossSectionAxis,
        fracX: crossSectionAxis === "y" ? fx : sliceXPos,
        fracY: crossSectionAxis === "x" ? fx : sliceYPos,
        fracZ: z / Math.max(1, section.rows - 1),
      });
    }
  };

  // Helper: ensure switching to lat/lon/depth cross-section always returns to 3D Volume mode
  const switchToVolSection = (axis: "x" | "y" | "z") => {
    const gsNow = useGlobalStore.getState();
    const asNow = useAnalysisStore.getState();
    if (!isActiveField3D(gsNow.isFlat, asNow.analysisMode, asNow.analysisShape)) {
      closeCrossSection();
      return;
    }
    const ps = usePlotStore.getState();
    ps.setTransectMode(false);
    if (ps.plotType !== "volume") {
      ps.setPlotType("volume");
      ps.setUseOrtho(false);
    }
    selectCrossSectionAxis(axis);
  };

  // Snap user-typed coordinate value (supports 120, -120, 120W, 60E, 30N, 45S, 500m) to nearest aligned grid index
  const commitCoordInput = () => {
    if (coordCommittedRef.current) return;
    coordCommittedRef.current = true;
    setEditingCoord(false);
    const num = parseUserCoordInput(coordInputVal);
    if (!Number.isFinite(num) || !fixedCoordArr || fixedCoordArr.length < 2) return;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < fixedCoordArr.length; i++) {
      const v = Number(fixedCoordArr[i]);
      let d = Math.abs(v - num);
      // Handle 0..360 vs -180..180 longitude wrap cleanly
      if (crossSectionAxis === "x") {
        const wrappedD = Math.abs((((v - num + 540) % 360) + 360) % 360 - 180);
        if (wrappedD < d) d = wrappedD;
      }
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const nextPos = fixedCoordArr.length > 1 ? bestIdx / (fixedCoordArr.length - 1) : 0;
    setPos(nextPos);
  };

  const handleExportPNG = async () => {
    if (!section) return;
    let exportSec = section;
    // Under Gear-1.5 fast frames, guarantee full Float32 precision before rendering publication PNG
    if (!analysisMode && volumeFastFrameActive) {
      if (crossSectionAxis === "transect" && transectExactSpec) {
        let exactTr = getCachedCrossSectionExact(transectExactSpec.key);
        if (!exactTr || exactTr.length !== transectExactSpec.expectedLen) {
          const fetched = await fetchExactTransectFloat32(transectExactSpec);
          if (fetched && fetched.length === transectExactSpec.expectedLen) {
            exactTr = fetched;
            setExactSliceNonce((n) => n + 1);
          }
        }
        if (exactTr && exactTr.length === transectExactSpec.expectedLen) {
          const built = buildSectionFromExactTransect(exactTr);
          if (built) exportSec = built;
        }
      } else if (exactSliceSpec && ncModule && variable) {
        let exact2d = getCachedCrossSectionExact(exactSliceSpec.key);
        if (!exact2d || exact2d.length !== exactSliceSpec.expectedLen) {
          try {
            const arr = await ncModule.getSlicedVariableArray(
              variable,
              exactSliceSpec.starts,
              exactSliceSpec.counts,
              { priority: "foreground" }
            );
            if (arr && arr.length === exactSliceSpec.expectedLen) {
              exact2d = arr instanceof Float32Array ? arr : new Float32Array(arr);
              setCachedCrossSectionExact(exactSliceSpec.key, exact2d);
              setExactSliceNonce((n) => n + 1);
            }
          } catch {
            // Fall back to active section if backend slice fetch fails
          }
        }
        if (exact2d && exact2d.length === exactSliceSpec.expectedLen) {
          exportSec = buildSectionFromExact2D(exact2d);
        }
      }
    }
    const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 2), 3);
    const out = document.createElement("canvas");
    // Render freshly in light-paper mode so contours, σ₀ isopycnals, MLD & A→B title are razor-sharp on white
    renderSectionToCanvas(out, dpr, { forcePaperLight: true, updateMeta: false }, exportSec);
    const link = document.createElement("a");
    link.download = `${variable ?? "section"}_${crossSectionAxis}_${crossSectionAxis === "transect" ? "AB" : sliceIndex}.png`;
    link.href = out.toDataURL("image/png");
    link.click();
  };

  // Drag handlers
  const onHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button")) return;
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: rect.left,
      origY: rect.top,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const maxX = Math.max(0, window.innerWidth - 160);
    const maxY = Math.max(0, window.innerHeight - 100);
    const nx = Math.max(0, Math.min(maxX, d.origX + (e.clientX - d.startX)));
    const ny = Math.max(0, Math.min(maxY, d.origY + (e.clientY - d.startY)));
    setPanelPos({ x: nx, y: ny });
  };
  const onHeaderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {}
    }
  };

  // Corner resize handlers (top-left when docked bottom-right, bottom-right when freely dragged)
  const onResizePointerDown = (fromLeft: boolean) => (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    resizeRef.current = { startX: e.clientX, origW: panelWidth, fromLeft };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = resizeRef.current;
    if (!r) return;
    const dx = e.clientX - r.startX;
    const maxW = r.fromLeft ? window.innerWidth - 148 : window.innerWidth - 32;
    const nextW = Math.max(360, Math.min(maxW, r.fromLeft ? r.origW - dx : r.origW + dx));
    setPanelWidth(nextW);
  };
  const onResizePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (resizeRef.current) {
      resizeRef.current = null;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {}
    }
  };

  if (!showCrossSection || !is3D) return null;

  const hasSparseStrip = Boolean(sparseInfo && sparseViewMode !== "composite" && sparseInfo.validCounts.length > 4);
  const dockedBottom = layerBarVisible ? (hasSparseStrip ? 124 : 108) : 60;
  const stylePos: React.CSSProperties = panelPos
    ? { left: panelPos.x, top: panelPos.y, width: `min(${panelWidth}px, calc(100vw - 32px))` }
    : { bottom: dockedBottom, right: 76, width: `min(${panelWidth}px, calc(100vw - 148px))` };

  return (
    <div
      ref={panelRef}
      className="fixed z-[60] rounded-2xl border border-border/60 bg-popover/88 backdrop-blur-2xl shadow-2xl p-3 text-popover-foreground select-none animate-in fade-in duration-150"
      style={stylePos}
    >
      {/* Draggable Apple-style segmented toolbar (double-click to re-dock bottom-right) */}
      <div
        className="flex items-center justify-between gap-1.5 mb-2.5 cursor-move flex-wrap sm:flex-nowrap"
        onPointerDown={onHeaderPointerDown}
        onPointerMove={onHeaderPointerMove}
        onPointerUp={onHeaderPointerUp}
        onPointerCancel={onHeaderPointerUp}
        onDoubleClick={() => setPanelPos(null)}
        title={zh ? "拖拽移动；双击停靠右下角" : "Drag to move; double-click to dock bottom-right"}
      >
        <div className="flex flex-wrap items-center gap-1 min-w-0 flex-1">
          <GripHorizontal className="size-3.5 text-muted-foreground mr-0.5 shrink-0" />
          {/* Axis mode group */}
          <div className="inline-flex items-center rounded-lg bg-muted/70 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => switchToVolSection("y")}
              className={`px-2 py-0.5 rounded-md font-medium cursor-pointer transition-all ${
                crossSectionAxis === "y" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {zh ? "纬线" : "Zonal"}
            </button>
            <button
              type="button"
              onClick={() => switchToVolSection("x")}
              className={`px-2 py-0.5 rounded-md font-medium cursor-pointer transition-all ${
                crossSectionAxis === "x" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {zh ? "经线" : "Merid."}
            </button>
            {isDepthVol && (
              <button
                type="button"
                onClick={() => switchToVolSection("z")}
                title={zh ? "固定深度层绘制水平分布图（联动 3D 蓝色 Z 切片面）" : "Horizontal depth-layer slice (linked to 3D Z plane)"}
                className={`px-2 py-0.5 rounded-md font-medium cursor-pointer transition-all ${
                  crossSectionAxis === "z" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {zh ? "深度" : "Depth"}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                selectCrossSectionAxis("transect");
                if (transectPoints.length >= 2) {
                  setTransectMode(false);
                } else {
                  const ps = usePlotStore.getState();
                  if (ps.plotType === "volume" || ps.plotType === "point-cloud") {
                    usePlotStore.setState({
                      transectReturnView: { plotType: ps.plotType, useOrtho: ps.useOrtho },
                      plotType: "flat",
                      useOrtho: true,
                    });
                  }
                  setTransectMode(true);
                }
              }}
              title={zh ? "在地球或平面地图上点选 A、B 两点绘制任意大圆断面（选完自动回到原视图）" : "Pick points A & B on map for great-circle transect (returns to previous view automatically)"}
              className={`px-2 py-0.5 rounded-md font-medium cursor-pointer transition-all ${
                crossSectionAxis === "transect" || transectMode ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {zh ? "A→B" : "A→B"}
            </button>
          </div>

          {!isHorizSlice && isDepthVol && (
            <>
              <span className="w-px h-4 bg-border/80" />

              {/* Depth scale group (depth axis ONLY — never shown on time axis!) */}
              <div className="inline-flex items-center rounded-lg bg-muted/70 p-0.5 text-[10.5px]">
                {(["index", "linear", "log"] as DepthScaleMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setDepthMode(m)}
                    title={
                      m === "index"
                        ? (zh ? "按层索引等距" : "Uniform index spacing")
                        : m === "linear"
                          ? (zh ? "按真实物理深度比例" : "True linear depth")
                          : (zh ? "对数深度（放大表层跃层）" : "Logarithmic depth")
                    }
                    className={`px-1.5 py-0.5 rounded-md font-medium cursor-pointer transition-all ${
                      effectiveDepthMode === m ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {m === "index" ? (zh ? "索引" : "Idx") : m === "linear" ? (zh ? "真实" : "Lin") : (zh ? "对数" : "Log")}
                  </button>
                ))}
              </div>

              {/* Depth-only vertical interpolation group */}
              {isDepthVol && (
                <div className="inline-flex items-center rounded-lg bg-muted/70 p-0.5 text-[10.5px]">
                  {(["none", "linear", "pchip"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setDepthInterpMode(m)}
                      title={
                        m === "none"
                          ? (zh ? "原始离散深度层" : "Raw discrete layers")
                          : m === "linear"
                            ? (zh ? "深度维线性插值（零过冲）" : "Linear depth interpolation")
                            : (zh ? "PCHIP 保形三次插值（C¹ 平滑、零过冲、无负氧）" : "Monotone PCHIP interpolation (zero overshoot)")
                      }
                      className={`px-1.5 py-0.5 rounded-md font-medium cursor-pointer transition-all ${
                        depthInterpMode === m ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {m === "none" ? (zh ? "原层" : "Raw") : m === "linear" ? (zh ? "线性" : "Lin") : "PCHIP"}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}

          <span className="w-px h-4 bg-border/80" />

          {/* Decluttered options popover (smoothing + physical reference overlays) */}
          <div className="inline-flex items-center gap-1">
            {(isDepthVol || isOxygenVar || (!analysisMode && !coarsen && companionTS.tName && companionTS.sName && crossSectionAxis !== "z" && crossSectionAxis !== "transect")) && (
              <Popover>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    title={zh ? "显示与物理参考线选项（平滑 / OMZ / σ₀ / MLD）" : "Display & reference overlays"}
                    className={`h-6 px-2 rounded-md text-[10.5px] font-medium border cursor-pointer transition-all inline-flex items-center gap-1 ${
                      (showOmzLines || showSigma0 || showMldLine || (isDepthVol && smooth))
                        ? "bg-primary/12 text-primary border-primary/30"
                        : "bg-transparent text-muted-foreground border-border/70 hover:text-foreground"
                    }`}
                  >
                    <SlidersHorizontal className="size-3" />
                    <span>{zh ? "选项" : "Opts"}</span>
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  align="end"
                  sideOffset={6}
                  className="w-[216px] p-2.5 rounded-xl border border-border bg-popover/95 backdrop-blur-xl text-popover-foreground shadow-2xl space-y-1.5 text-[11px] z-[80]"
                >
                  {isDepthVol && (
                    <button
                      type="button"
                      onClick={() => setSmooth((s) => !s)}
                      className={`w-full h-7 px-2.5 rounded-lg flex items-center justify-between cursor-pointer transition-colors ${smooth ? "bg-primary/15 text-primary" : "hover:bg-muted/60 text-foreground"}`}
                    >
                      <span>{zh ? "二维平滑抗锯齿" : "2D Smoothing"}</span>
                      <span className="font-mono text-[10px]">{smooth ? "ON" : "OFF"}</span>
                    </button>
                  )}
                  {isOxygenVar && !unitOpts.isDelta && !unitOpts.isPercent && (
                    <button
                      type="button"
                      onClick={() => setShowOmzLines((s) => !s)}
                      className={`w-full h-7 px-2.5 rounded-lg flex items-center justify-between cursor-pointer transition-colors ${showOmzLines ? "bg-rose-500/18 text-rose-700 dark:text-rose-300" : "hover:bg-muted/60 text-foreground"}`}
                    >
                      <span>
                        {zh
                          ? `OMZ 阈值线 (${formatContourLabel(omzLevels[0], omzLevels[1] - omzLevels[0])}/${formatContourLabel(omzLevels[1], omzLevels[1] - omzLevels[0])})`
                          : `OMZ Lines (${formatContourLabel(omzLevels[0], omzLevels[1] - omzLevels[0])}/${formatContourLabel(omzLevels[1], omzLevels[1] - omzLevels[0])})`}
                      </span>
                      <span className="font-mono text-[10px]">{showOmzLines ? "ON" : "OFF"}</span>
                    </button>
                  )}
                  {!analysisMode && !coarsen && companionTS.tName && companionTS.sName && crossSectionAxis !== "z" && crossSectionAxis !== "transect" && (
                    <>
                      <button
                        type="button"
                        onClick={() => setShowSigma0((s) => !s)}
                        className={`w-full h-7 px-2.5 rounded-lg flex items-center justify-between cursor-pointer transition-colors ${showSigma0 ? "bg-sky-500/18 text-sky-700 dark:text-sky-300" : "hover:bg-muted/60 text-foreground"}`}
                      >
                        <span>{zh ? "σ₀ 等密线 (T/S)" : "σ₀ Isopycnals"}</span>
                        <span className="font-mono text-[10px]">{showSigma0 ? "ON" : "OFF"}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowMldLine((s) => !s)}
                        className={`w-full h-7 px-2.5 rounded-lg flex items-center justify-between cursor-pointer transition-colors ${showMldLine ? "bg-amber-500/18 text-amber-700 dark:text-amber-300" : "hover:bg-muted/60 text-foreground"}`}
                      >
                        <span>{zh ? "MLD 混合层深度" : "MLD Depth"}</span>
                        <span className="font-mono text-[10px]">{showMldLine ? "ON" : "OFF"}</span>
                      </button>
                    </>
                  )}
                </PopoverContent>
              </Popover>
            )}
            <div className="inline-flex items-center">
              <button
                type="button"
                onClick={() => setShowContours((s) => !s)}
                className={`h-6 px-2 text-[10.5px] font-medium border cursor-pointer transition-all ${
                  showContours
                    ? "rounded-l-md bg-primary/10 text-primary border-primary/25 border-r-0"
                    : "rounded-md bg-transparent text-muted-foreground border-border/70 hover:text-foreground"
                }`}
              >
                {zh ? "等值线" : "Contour"}
              </button>
              {showContours && (
                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      title={zh ? "等值线设置（自动适配/自定义间距/阈值）" : "Contour settings (auto/step/values)"}
                      className="h-6 px-1.5 rounded-r-md border border-primary/25 bg-primary/10 text-primary hover:bg-primary/20 cursor-pointer transition-all inline-flex items-center"
                    >
                      <SlidersHorizontal className="size-3" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align="end"
                    sideOffset={6}
                    className="w-[272px] p-3 rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl space-y-2.5 text-[11px] z-[80]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-xs">{zh ? "等值线设置" : "Contour Settings"}</span>
                      <span className="text-[10px] font-mono text-muted-foreground tabular-nums">
                        {contourMeta.count > 0
                          ? (zh ? `步长 ${formatContourLabel(contourMeta.step, contourMeta.step)} · ${contourMeta.count} 条` : `step ${formatContourLabel(contourMeta.step, contourMeta.step)} · ${contourMeta.count}`)
                          : (zh ? "无有效线" : "No lines")}
                      </span>
                    </div>

                    {/* Current active range readout */}
                    {contourMeta.maxV > contourMeta.minV && (
                      <div className="text-[10px] font-mono text-muted-foreground bg-muted/50 rounded-md px-2 py-1 tabular-nums flex justify-between">
                        <span>{contourRangeSrc === "slice" ? (zh ? "当前剖面" : "Slice") : (zh ? "全局色标" : "Colorbar")}</span>
                        <span>{formatContourLabel(contourMeta.minV, contourMeta.step)} ~ {formatContourLabel(contourMeta.maxV, contourMeta.step)}</span>
                      </div>
                    )}

                    {/* Mode switch */}
                    <div className="grid grid-cols-3 gap-0.5 rounded-lg bg-muted/60 p-0.5">
                      {([
                        ["auto", zh ? "自动" : "Auto"],
                        ["step", zh ? "自定义间距" : "Step"],
                        ["values", zh ? "自定义值" : "Values"],
                      ] as const).map(([m, lbl]) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => setContourMode(m)}
                          className={`h-6 rounded-md font-medium cursor-pointer transition-all ${
                            contourMode === m ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>

                    {contourMode === "auto" && (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-muted-foreground shrink-0">{zh ? "密度" : "Density"}</span>
                          <div className="grid grid-cols-3 gap-1 flex-1">
                            {([
                              [5, zh ? "稀疏" : "Sparse"],
                              [8, zh ? "标准" : "Normal"],
                              [14, zh ? "密集" : "Dense"],
                            ] as const).map(([cnt, lbl]) => (
                              <button
                                key={cnt}
                                type="button"
                                onClick={() => setContourCount(cnt)}
                                className={`h-6 rounded-md border text-[10.5px] font-medium cursor-pointer transition-all ${
                                  contourCount === cnt
                                    ? "bg-primary text-primary-foreground border-primary"
                                    : "border-border/70 text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                {lbl}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-muted-foreground shrink-0">{zh ? "范围" : "Range"}</span>
                          <div className="grid grid-cols-2 gap-1 flex-1">
                            {([
                              ["slice", zh ? "当前剖面" : "Slice"],
                              ["colorbar", zh ? "全局色标" : "Colorbar"],
                            ] as const).map(([src, lbl]) => (
                              <button
                                key={src}
                                type="button"
                                onClick={() => setContourRangeSrc(src)}
                                className={`h-6 rounded-md border text-[10.5px] font-medium cursor-pointer transition-all ${
                                  contourRangeSrc === src
                                    ? "bg-primary/15 text-primary border-primary/40"
                                    : "border-border/70 text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                {lbl}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}

                    {contourMode === "step" && (
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1.5">
                          <span className="text-muted-foreground shrink-0">{zh ? "间距" : "Interval"}</span>
                          <input
                            type="number"
                            step="any"
                            min="0"
                            placeholder={contourMeta.suggested[1] ? String(contourMeta.suggested[1]) : "10"}
                            value={contourStepInput}
                            onChange={(e) => setContourStepInput(e.target.value)}
                            className="flex-1 h-7 rounded-md bg-background border border-input px-2 text-xs font-mono text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                          />
                        </div>
                        {contourMeta.suggested.length > 0 && (
                          <div className="flex items-center gap-1 flex-wrap">
                            <span className="text-[10px] text-muted-foreground">{zh ? "推荐:" : "Presets:"}</span>
                            {contourMeta.suggested.map((s) => (
                              <button
                                key={s}
                                type="button"
                                onClick={() => setContourStepInput(String(s))}
                                className="px-1.5 py-0.5 rounded bg-muted hover:bg-accent text-[10px] font-mono cursor-pointer transition-colors"
                              >
                                {formatContourLabel(s, s)}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {contourMode === "values" && (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="text-muted-foreground">{zh ? "阈值列表（逗号或空格分隔）" : "Levels (comma/space)"}</span>
                          {contourMeta.activeLevels.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setContourValuesInput(
                                  contourMeta.activeLevels.map((v) => formatContourLabel(v, contourMeta.step)).join(", ")
                                )
                              }
                              className="text-[10px] text-primary hover:underline cursor-pointer"
                            >
                              {zh ? "填入自动值" : "Fill auto"}
                            </button>
                          )}
                        </div>
                        <input
                          type="text"
                          placeholder={zh ? "例：20, 60, 100, 150, 200" : "e.g. 20, 60, 100, 150, 200"}
                          value={contourValuesInput}
                          onChange={(e) => setContourValuesInput(e.target.value)}
                          className="w-full h-7 rounded-md bg-background border border-input px-2 text-[11px] font-mono text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                        />
                      </div>
                    )}

                    <div className="pt-1.5 border-t border-border/60 flex items-center justify-between gap-2">
                      <div className="inline-flex items-center rounded-md bg-muted/60 p-0.5 text-[10px]">
                        <button
                          type="button"
                          onClick={() => setContourColorMode("dark")}
                          className={`px-1.5 py-0.5 rounded cursor-pointer ${contourColorMode === "dark" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground"}`}
                        >
                          {zh ? "深线" : "Dark"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setContourColorMode("light")}
                          className={`px-1.5 py-0.5 rounded cursor-pointer ${contourColorMode === "light" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground"}`}
                        >
                          {zh ? "浅线" : "Light"}
                        </button>
                      </div>
                      <label className="inline-flex items-center gap-1 cursor-pointer text-[10.5px] text-muted-foreground">
                        <input
                          type="checkbox"
                          checked={contourShowLabels}
                          onChange={(e) => setContourShowLabels(e.target.checked)}
                          className="accent-primary"
                        />
                        {zh ? "标签" : "Labels"}
                      </label>
                      <label className="inline-flex items-center gap-1 cursor-pointer text-[10.5px] text-muted-foreground">
                        <input
                          type="checkbox"
                          checked={contourDashNeg}
                          onChange={(e) => setContourDashNeg(e.target.checked)}
                          className="accent-primary"
                        />
                        {zh ? "负值虚线" : "Dash <0"}
                      </label>
                    </div>
                  </PopoverContent>
                </Popover>
              )}
            </div>
            {!isHorizSlice && (
              <button
                type="button"
                onClick={() => setInvertVert(!shouldInvertVert)}
                title={isDepthVol ? (zh ? "切换深度向上/向下" : "Flip depth direction") : (zh ? "反转时间方向" : "Flip time direction")}
                className="h-6 w-6 rounded-md text-[11px] font-medium border border-border/70 text-muted-foreground hover:text-foreground hover:bg-muted/60 cursor-pointer transition-all"
              >
                {shouldInvertVert ? "↓" : "↑"}
              </button>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0 ml-1">
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-1.5 text-[10.5px] font-mono cursor-pointer gap-1 text-muted-foreground hover:text-foreground shrink-0 whitespace-nowrap"
            onClick={handleExportPNG}
            title={zh ? "导出纯白背景高清 PNG（含当前等值线与色标）" : "Export pure-white background PNG"}
          >
            <Download className="size-3" />PNG
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="h-6 w-6 rounded-full cursor-pointer text-muted-foreground hover:text-foreground shrink-0"
            onClick={() => closeCrossSection()}
            aria-label={zh ? "关闭截面图" : "Close section"}
          >
            <RiCloseLargeLine className="size-3" />
          </Button>
        </div>
      </div>

      {/* Section Canvas or Transect prompt */}
      {crossSectionAxis === "transect" && transectPoints.length < 2 ? (
        <div className="py-10 text-center text-xs text-muted-foreground space-y-2 border border-dashed border-border rounded-xl bg-muted/25">
          <p className="text-foreground font-medium">
            {zh ? "点击地图选择 A → B" : "Click A → B on map"}
          </p>
          <p className="text-[11px] text-primary font-mono">
            {transectPoints.length === 1
              ? `${zh ? "已选 A：" : "Point A: "}${fmtGeo(transectPoints[0].lon, transectPoints[0].lat)}`
              : (zh ? "等待选择 A…" : "Waiting for A…")}
          </p>
        </div>
      ) : (
        <canvas
          ref={canvasRef}
          className="w-auto max-w-full h-auto max-h-[38vh] rounded-lg border border-border/50 cursor-crosshair block mx-auto"
          onMouseMove={handleMouseMove}
          onMouseLeave={() => { setHoverInfo(null); usePlotStore.getState().setHoverCoord(null); }}
        />
      )}

      {/* Bottom Slider / Transect Info & Hover Readout */}
      <div className="flex items-center gap-3 mt-2.5 text-xs pr-4">
        {crossSectionAxis === "transect" ? (
          <div className="flex-1 flex items-center gap-2 min-w-0 text-[11px] text-muted-foreground">
            <span className="truncate font-mono tabular-nums">
              {transectPath
                ? `${zh ? "总长" : "Total"} ${transectPath[transectPath.length - 1].distKm.toFixed(0)} km`
                : (zh ? "大圆斜向断面" : "Great-circle transect")}
            </span>
            <button
              type="button"
              className="px-2 py-0.5 rounded-md bg-secondary hover:bg-accent text-secondary-foreground text-[10.5px] font-medium cursor-pointer shrink-0 transition-colors"
              onClick={() => {
                const ps = usePlotStore.getState();
                clearTransectPoints();
                if (ps.plotType === "volume" || ps.plotType === "point-cloud") {
                  usePlotStore.setState({
                    transectReturnView: { plotType: ps.plotType, useOrtho: ps.useOrtho },
                    plotType: "flat",
                    useOrtho: true,
                  });
                }
                setTransectMode(true);
              }}
            >
              {zh ? "重选 A/B" : "Re-pick"}
            </button>
          </div>
        ) : (
          <>
            <div className="shrink-0 font-medium text-muted-foreground min-w-[118px] tabular-nums flex items-center gap-1">
              <span>{fixedDimName}:</span>
              {editingCoord ? (
                <input
                  type="text"
                  inputMode="decimal"
                  autoFocus
                  value={coordInputVal}
                  onChange={(e) => setCoordInputVal(e.target.value)}
                  onBlur={() => {
                    if (!coordCommittedRef.current) commitCoordInput();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      e.stopPropagation();
                      commitCoordInput();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      coordCommittedRef.current = true;
                      setEditingCoord(false);
                    }
                  }}
                  className="w-[72px] h-5 px-1.5 rounded border border-primary/60 bg-background text-foreground font-mono text-[11px] outline-none"
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    const raw = Number(fixedCoordArr?.[sliceIndex]);
                    coordCommittedRef.current = false;
                    setCoordInputVal(Number.isFinite(raw) ? String(Number(raw.toFixed(2))) : "");
                    setEditingCoord(true);
                  }}
                  title={zh ? "点击输入数值后按回车（支持如 120、-60、120W、500m）" : "Click to type exact coordinate and press Enter"}
                  className="text-foreground font-mono px-1.5 py-0.5 rounded border border-dashed border-border/70 hover:border-primary/70 hover:bg-primary/10 hover:text-primary cursor-pointer transition-colors"
                >
                  {fixedCoordLabel}
                </button>
              )}
            </div>
            <input
              type="range"
              min={0}
              max={1}
              step={1 / Math.max(sliceLen - 1, 1)}
              value={pos}
              onChange={(e) => setPos(parseFloat(e.target.value))}
              onWheel={(e) => {
                e.preventDefault();
                const d = (e.shiftKey ? 0.25 : 1) / Math.max(sliceLen - 1, 1);
                setPos(Math.max(0, Math.min(1, pos + (e.deltaY < 0 ? d : -d))));
              }}
              className="flex-1 h-1.5 accent-primary cursor-pointer"
              title={zh ? "滚动滚轮可精细微调（按住 Shift 更细）" : "Scroll to fine-tune (hold Shift for finer step)"}
            />
          </>
        )}
        <span className="shrink-0 text-right text-muted-foreground min-w-[152px] font-mono text-[11px] tabular-nums">
          {hoverInfo ? `${hoverInfo.hLabel}, ${hoverInfo.vLabel}: ${hoverInfo.val}` : (zh ? "悬停查看数值" : "Hover for value")}
        </span>
      </div>

      {/* Corner resize handle: top-left when docked bottom-right, bottom-right when dragged freely */}
      {panelPos === null ? (
        <div
          className="absolute left-1.5 top-1.5 w-3.5 h-3.5 cursor-nwse-resize opacity-40 hover:opacity-90 transition-opacity"
          onPointerDown={onResizePointerDown(true)}
          onPointerMove={onResizePointerMove}
          onPointerUp={onResizePointerUp}
          onPointerCancel={onResizePointerUp}
          title={zh ? "向左拖拽放大窗口" : "Drag left to resize"}
        >
          <svg viewBox="0 0 12 12" className="w-full h-full stroke-muted-foreground" strokeWidth="1.5">
            <line x1="1" y1="9" x2="9" y2="1" />
            <line x1="1" y1="5" x2="5" y2="1" />
          </svg>
        </div>
      ) : (
        <div
          className="absolute right-1.5 bottom-1.5 w-3.5 h-3.5 cursor-nwse-resize opacity-40 hover:opacity-90 transition-opacity"
          onPointerDown={onResizePointerDown(false)}
          onPointerMove={onResizePointerMove}
          onPointerUp={onResizePointerUp}
          onPointerCancel={onResizePointerUp}
          title={zh ? "拖拽缩放窗口" : "Drag to resize"}
        >
          <svg viewBox="0 0 12 12" className="w-full h-full stroke-muted-foreground" strokeWidth="1.5">
            <line x1="3" y1="11" x2="11" y2="3" />
            <line x1="7" y1="11" x2="11" y2="7" />
          </svg>
        </div>
      )}
    </div>
  );
};
