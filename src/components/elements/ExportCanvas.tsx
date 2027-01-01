"use client";

import React, { useEffect, useRef } from "react";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useImageExportStore, type AnimLayoutMode } from "@/stores/ImageExportStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useThree } from "@react-three/fiber";
import * as THREE from "three";
import { useShallow } from "zustand/shallow";
import { lerp } from "three/src/math/MathUtils.js";
import { FFmpeg } from "@ffmpeg/ffmpeg";
import { getDimAxis, getValueScales } from "@/hooks";
import { getAxisIndices } from "@/hooks/useAxisIndices";
import { getDisplayUnitOpts } from "@/components/elements/colorbarUtils";
import { decodeCFTime, getTimeCalendarFromMeta } from "@/lib/oceanAnalytics";
import { BASIN_BY_ID } from "@/lib/oceanBasins";
import { useLanguageStore } from "@/lib/i18n";
import { notifyStarPromptMilestone } from "@/lib/starPrompt";
import { detectPresetId } from "@/data/geo/projectionPresets";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import {
  detectVolumeAxisLayout,
  detectVolumeVerticalDomain,
  estimateSurfaceLandOceanCoverage,
  getToolSeriesCapabilities,
} from "@/lib/axisOrientation";
import { GetCurrentArray } from "@/lib/helpers";
import { unwrapLonAxis } from "@/lib/lonWrap";
import {
  applyCameraPoseToCamera,
  computeCinematicCameraPose,
  computeStepSchedule,
  computeTightExportCameraScale,
  computeVolumeDepthRevealZRange,
  getAvailableAnimModes,
  normalizeCameraViewKind,
  resolveEffectiveAnimMode,
  type BaseCameraPose,
  type CameraViewKind,
  type ConcreteAnimMode,
} from "@/lib/cinematicCamera";
import * as u from "@/gpu/tsl/utils/uniforms";
import {
  autoCropOpaqueBounds,
  beautifyScientificText,
  buildExportFilename,
  buildFigureSvg,
  buildProjectedCartography,
  computeFigureLayout,
  drawFigureOnCanvas,
  EXPORT_FONT_FAMILY,
  extractColormapStops,
  getExportPalette,
  type ColorbarLocation,
  type ExportPlotKind,
  type ProjectedCartography,
  type Rect,
} from "@/lib/figureExport";
import { buildPdfFromJpeg } from "@/lib/pdfExport";
import { showToast } from "@/lib/toast";

const MONTH_ZH = ["1 月", "2 月", "3 月", "4 月", "5 月", "6 月", "7 月", "8 月", "9 月", "10 月", "11 月", "12 月"];
const MONTH_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const TEMPORAL_ZH: Record<string, string> = {
  climatology: "月气候态",
  anomaly: "去季节距平",
  detrended: "去趋势残差",
  annual: "多年平均",
  djf: "DJF 冬季平均",
  mam: "MAM 春季平均",
  jja: "JJA 夏季平均",
  son: "SON 秋季平均",
  trend: "线性趋势 (每 10 年)",
  epoch_diff: "时期差值",
  vertical_mean: "垂向平均",
  column_inventory: "柱积分",
  iso_depth: "等值面深度",
  iso_thickness: "等值层厚度",
};
const TEMPORAL_EN: Record<string, string> = {
  climatology: "Monthly Climatology",
  anomaly: "Monthly Anomaly",
  detrended: "Detrended Residual",
  annual: "Long-term Mean",
  djf: "DJF Mean",
  mam: "MAM Mean",
  jja: "JJA Mean",
  son: "SON Mean",
  trend: "Linear Trend (/decade)",
  epoch_diff: "Epoch Difference",
  vertical_mean: "Vertical Mean",
  column_inventory: "Column Inventory",
  iso_depth: "Isosurface Depth",
  iso_thickness: "Isosurface Thickness",
};

function resolveTimeCalendar(
  zMeta: unknown,
  metadata: Record<string, any> | null | undefined,
  multiFileInfo: Record<string, any> | null | undefined,
  dimName?: string
): string | undefined {
  return (
    getTimeCalendarFromMeta(zMeta as any, dimName) ??
    getTimeCalendarFromMeta(metadata, dimName) ??
    getTimeCalendarFromMeta(multiFileInfo, dimName)
  );
}

/**
 * Pure guard resolving whether Time Sweep and Depth Sweep are allowed during MP4 / Multi-Panel export.
 * Static 2D derived fields (`analysisMode && analysisShape[0] === 1` or rank < 3) disable both sweeps
 * so `triggerSilentReFetch` never overwrites the derived field with raw data on Frame 1+.
 */
export function resolveExportSweepCapabilities(params: {
  analysisMode: boolean;
  analysisShape?: number[] | null;
  temporalMode?: string;
  hasTimeSeries: boolean;
  hasDepthProfile: boolean;
}): { isStatic2DDerived: boolean; canTimeSweep: boolean; canDepthSweep: boolean } {
  const { analysisMode, analysisShape, temporalMode, hasTimeSeries, hasDepthProfile } = params;
  const isStatic2DDerived = Boolean(
    analysisMode &&
      analysisShape &&
      analysisShape.length > 0 &&
      (analysisShape.length < 3 || analysisShape[0] <= 1)
  );
  if (isStatic2DDerived) {
    return { isStatic2DDerived: true, canTimeSweep: false, canDepthSweep: false };
  }
  const isDerivedCollapsedTime = Boolean(analysisMode && temporalMode && temporalMode !== "raw");
  return {
    isStatic2DDerived: false,
    canTimeSweep: hasTimeSeries && !isDerivedCollapsedTime,
    canDepthSweep: hasDepthProfile,
  };
}

function getActiveSlicedZArray(
  rawZArr: ArrayLike<number> | undefined,
  zSlice: [number, number | null] | undefined,
  analysisMode: boolean,
  analysisDepthRange: [number, number] | null | undefined
): number[] {
  if (!rawZArr || rawZArr.length === 0) return [];
  const arr = Array.from(rawZArr, Number);
  if (analysisMode && analysisDepthRange) {
    const s = Math.max(0, Math.min(arr.length - 1, Math.floor(analysisDepthRange[0])));
    const e = Math.max(s, Math.min(arr.length - 1, Math.floor(analysisDepthRange[1])));
    return arr.slice(s, e + 1);
  }
  if (zSlice && (zSlice[0] > 0 || zSlice[1] !== null)) {
    const s = Math.max(0, Math.min(arr.length, Math.floor(zSlice[0] ?? 0)));
    const e =
      zSlice[1] !== null
        ? Math.max(s, Math.min(arr.length, Math.floor(zSlice[1])))
        : arr.length;
    return arr.slice(s, e);
  }
  return arr;
}

function resolveSmartHeaderText(overrideSubtitle?: string) {
  const ex = useImageExportStore.getState();
  const g = useGlobalStore.getState();
  const p = usePlotStore.getState();
  const a = useAnalysisStore.getState();
  const zh = useLanguageStore.getState().language === "zh";
  const { zIdx } = getAxisIndices();

  const prettyVar = beautifyScientificText(g.variable);
  let title = ex.mainTitle?.trim() || prettyVar;
  if (!ex.mainTitle?.trim() && p.diffMeta) {
    title = `${prettyVar} (${p.diffMeta.op})`;
  }

  const customSub = ex.subtitle?.trim() || "";
  let subtitle = "";
  if (overrideSubtitle !== undefined) {
    const dynSub = overrideSubtitle.trim();
    if (customSub && dynSub) {
      subtitle = customSub === dynSub ? customSub : `${customSub} · ${dynSub}`;
    } else {
      subtitle = customSub || dynSub;
    }
  } else {
    subtitle = customSub;
  }

  if (overrideSubtitle === undefined && !subtitle) {
    const parts: string[] = [];
    // Active temporal mode label
    if (p.temporalMode !== "raw") {
      parts.push(
        a.analysisInfo?.operation ||
          (zh ? (TEMPORAL_ZH[p.temporalMode] ?? p.temporalMode) : (TEMPORAL_EN[p.temporalMode] ?? p.temporalMode))
      );
    }
    // Active slice date / month / depth (skip single-layer depth stamp when showing full 3D Volume!)
    const zArr = getActiveSlicedZArray(g.dimArrays[zIdx], p.zSlice, a.analysisMode, a.analysisDepthRange);
    const zUnit = g.dimUnits[zIdx] ?? "";
    const zCal = resolveTimeCalendar(g.zMeta, g.metadata, p.multiFileInfo, g.dimNames[zIdx]);
    const isVolView = p.plotType === "volume" || p.plotType === "point-cloud";
    if (p.temporalMode === "climatology" && !isVolView) {
      const mIdx = Math.max(0, Math.min(11, Math.round(p.animProg * 11)));
      parts.push(zh ? MONTH_ZH[mIdx] : MONTH_EN[mIdx]);
    } else if (
      !g.isFlat &&
      !isVolView &&
      zArr &&
      zArr.length > 1 &&
      !(a.analysisMode && (a.analysisShape.length < 3 || a.analysisShape[0] === 1)) &&
      ![
        "annual",
        "djf",
        "mam",
        "jja",
        "son",
        "trend",
        "epoch_diff",
        "vertical_mean",
        "column_inventory",
        "iso_depth",
        "iso_thickness",
      ].includes(p.temporalMode)
    ) {
      const zi = Math.max(0, Math.min(zArr.length - 1, Math.round(p.animProg * (zArr.length - 1))));
      const zv = zArr[zi];
      const isTime = zUnit.toLowerCase().includes("since");
      const cf = isTime ? decodeCFTime([zv], zUnit, zCal)?.[0]?.label : undefined;
      if (cf) parts.push(cf);
      else parts.push(`${g.dimNames[zIdx] ?? "Level"} ${Number.isInteger(zv) ? zv : Number(zv).toFixed(1)}${zUnit ? ` ${beautifyScientificText(zUnit)}` : ""}`);
    } else if (isVolView && zArr && zArr.length > 1 && p.temporalMode === "raw") {
      const d0 = Number(zArr[0]);
      const d1 = Number(zArr[zArr.length - 1]);
      if (Number.isFinite(d0) && Number.isFinite(d1)) {
        const isTime = zUnit.toLowerCase().includes("since");
        if (isTime) {
          const c0 = decodeCFTime([d0], zUnit, zCal)?.[0]?.label;
          const c1 = decodeCFTime([d1], zUnit, zCal)?.[0]?.label;
          if (c0 && c1) parts.push(`${c0} – ${c1}`);
        } else {
          const cleanU = beautifyScientificText(zUnit);
          parts.push(`${g.dimNames[zIdx] ?? "depth"} ${d0.toFixed(0)}–${d1.toFixed(0)}${cleanU ? ` ${cleanU}` : ""}`);
        }
      }
    }
    // Active collapsed 4D / multi-file time step label (e.g. EN4_PSAL 1900-06, CESM 2201-07)
    const { ndSlices } = useZarrStore.getState();
    const tIdxGlobal = g.dimNames.findIndex(
      (n, i) =>
        /^(time|t|date|datetime|year|month|day|hour|mon|times)$/i.test((n ?? "").trim()) ||
        (g.dimUnits[i] ?? "").toLowerCase().includes("since")
    );
    if (tIdxGlobal >= 0 && tIdxGlobal !== zIdx && p.temporalMode === "raw") {
      const tArr = g.dimArrays[tIdxGlobal];
      const tUnit = g.dimUnits[tIdxGlobal] ?? "";
      const tCal = resolveTimeCalendar(g.zMeta, g.metadata, p.multiFileInfo, g.dimNames[tIdxGlobal]);
      const sl = ndSlices?.[tIdxGlobal];
      const ti = Array.isArray(sl) ? (sl[0] ?? 0) : typeof sl === "number" ? sl : 0;
      const tv = tArr?.[ti];
      const tLbl = tv !== undefined ? decodeCFTime([tv], tUnit, tCal)?.[0]?.label : undefined;
      if (tLbl) parts.push(tLbl);
    }
    // Active basin label
    if (p.selectedBasinId !== 0) {
      const basin = BASIN_BY_ID[p.selectedBasinId];
      if (basin) parts.push(zh ? basin.nameZh : basin.nameEn);
    }
    // Active diff dataset B name
    if (p.diffMeta) {
      parts.push(`${p.diffMeta.labelA} vs ${p.diffMeta.labelB}`);
    }
    subtitle = parts.join(" · ");
  }

  const unitOpts = getDisplayUnitOpts(p.temporalMode, p.diffMeta?.op);
  const convertedUnit = formatDisplayUnit(g.units[0], p.unitConversion, unitOpts);
  const rawCbName = ex.cbarLabels[0]?.trim() || g.variable || "";
  const rawCbUnit = ex.cbarUnits[0]?.trim() || convertedUnit || "";
  const prettyCbName = beautifyScientificText(rawCbName);
  const prettyCbUnit = beautifyScientificText(rawCbUnit);
  const cbarTitle = prettyCbUnit
    ? (prettyCbName ? `${prettyCbName} [${prettyCbUnit}]` : prettyCbUnit)
    : prettyCbName;

  const fileTag = subtitle
    ? subtitle.split("·")[0]?.trim()
    : p.temporalMode !== "raw"
      ? p.temporalMode
      : "";

  return { title, subtitle, cbarTitle, fileTag };
}

function getDisplayedColorRange(): { dispMin: number; dispMax: number } {
  const g = useGlobalStore.getState();
  const p = usePlotStore.getState();
  const vs = getValueScales();
  const sf = Math.pow(10, g.scalingFactors[0] ?? 0);
  const origSpan = vs.maxVal - vs.minVal;
  const safeScale = Number.isFinite(p.cScale) && p.cScale > 0 ? p.cScale : 1;
  const safeOffset = Number.isFinite(p.cOffset) ? p.cOffset : 0;
  const dispSpan = origSpan / safeScale;
  const physMin = (vs.minVal - safeOffset * dispSpan) * sf;
  const physMax = physMin + dispSpan * sf;
  const unitOpts = getDisplayUnitOpts(p.temporalMode, p.diffMeta?.op);
  const dispMin = applyDisplayUnitConversion(physMin, p.unitConversion, unitOpts);
  const dispMax = applyDisplayUnitConversion(physMax, p.unitConversion, unitOpts);
  return { dispMin, dispMax };
}

function computeTargetDimensions(
  domWidth: number,
  domHeight: number,
  plotKind: ExportPlotKind,
  shape: THREE.Vector3
): { docWidth: number; docHeight: number } {
  const ex = useImageExportStore.getState();
  if (ex.useCustomRes) {
    const w = Math.max(480, Math.min(4800, Math.round(ex.customRes[0])));
    const h = Math.max(360, Math.min(4800, Math.round(ex.customRes[1])));
    return { docWidth: w - (w % 2), docHeight: h - (h % 2) };
  }
  const scaleMult = ex.exportScale || 2;
  let baseW: number;
  let baseH: number;
  if (plotKind === "flat") {
    const mapAspect = shape.x > 0 && shape.y > 0 ? shape.x / shape.y : 2.0;
    baseW = 1100;
    baseH = Math.round(baseW / Math.max(1.0, Math.min(3.0, mapAspect)) + (ex.includeColorbar ? 210 : 120));
    baseH = Math.max(660, Math.min(1150, baseH));
  } else {
    const screenAspect = domHeight > 0 ? Math.max(1.0, Math.min(2.0, domWidth / domHeight)) : 1.35;
    baseW = 1040;
    baseH = Math.round(baseW / screenAspect);
    baseH = Math.max(760, Math.min(1080, baseH));
  }
  const factor = scaleMult === 1 ? 1 : scaleMult === 2 ? 1.85 : 2.75;
  const w = Math.min(4800, Math.round(baseW * factor));
  const h = Math.min(4800, Math.round(baseH * factor));
  return { docWidth: w - (w % 2), docHeight: h - (h % 2) };
}

/**
 * Create a completely isolated export camera that OrbitControls / Orbiter NEVER touch!
 * Eliminates the classic bug where R3F / OrbitControls resets OrthographicCamera frustum
 * or viewOffset mid-export, shrinking FlatMap or Volume into a tiny speck or blank frame.
 */
function createIsolatedExportCamera(
  liveCamera: THREE.Camera,
  plotKind: ExportPlotKind,
  docWidth: number,
  docHeight: number,
  shape: THREE.Vector3
): THREE.PerspectiveCamera | THREE.OrthographicCamera {
  const aspect = docWidth / Math.max(1, docHeight);

  if (plotKind === "flat") {
    const sr = shape.x > 0 && shape.y > 0 ? shape.y / shape.x : 0.5;
    const mapHalfW = 1.004;
    const mapHalfH = sr * 1.004;
    const mapAspect = mapHalfW / Math.max(1e-4, mapHalfH);
    let left: number, right: number, top: number, bottom: number;
    if (aspect >= mapAspect) {
      top = mapHalfH;
      bottom = -mapHalfH;
      left = -mapHalfH * aspect;
      right = mapHalfH * aspect;
    } else {
      left = -mapHalfW;
      right = mapHalfW;
      top = mapHalfW / aspect;
      bottom = -mapHalfW / aspect;
    }
    const cam = new THREE.OrthographicCamera(left, right, top, bottom, 0.1, 200);
    cam.position.set(0, 0, 10);
    cam.up.set(0, 1, 0);
    cam.lookAt(0, 0, 0);
    cam.zoom = 1;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    return cam;
  }

  // Sphere / Volume / Point-Cloud: construct a pure camera from live transforms (never call
  // liveCamera.clone(), which JSON-serializes userData and can fail on attached controls).
  if (liveCamera instanceof THREE.PerspectiveCamera || (liveCamera as any).isPerspectiveCamera) {
    const pCam = liveCamera as THREE.PerspectiveCamera;
    const cam = new THREE.PerspectiveCamera(pCam.fov || 50, aspect, pCam.near || 0.1, pCam.far || 1000);
    cam.position.copy(pCam.position);
    cam.quaternion.copy(pCam.quaternion);
    cam.up.copy(pCam.up);
    cam.zoom = pCam.zoom || 1;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    return cam;
  }

  const ortho = liveCamera as THREE.OrthographicCamera;
  const curH = Math.abs(ortho.top - ortho.bottom) || 50;
  const cy = (ortho.top + ortho.bottom) * 0.5;
  const cx = (ortho.left + ortho.right) * 0.5;
  const newW = curH * aspect;
  const cam = new THREE.OrthographicCamera(
    cx - newW * 0.5,
    cx + newW * 0.5,
    cy + curH * 0.5,
    cy - curH * 0.5,
    ortho.near ?? 0.1,
    ortho.far ?? 1000
  );
  cam.position.copy(ortho.position);
  cam.quaternion.copy(ortho.quaternion);
  cam.up.copy(ortho.up);
  // Preserve live ortho zoom! (Never reset zoom = 1 against a ±25 frustum!)
  cam.zoom = ortho.zoom || 1;
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld(true);
  return cam;
}

/**
 * WebGPU-safe frame capture: renders with `exportCamera` inside a `requestAnimationFrame` callback
 * and synchronously copies `gl.domElement` into a dedicated 2D snapshot canvas in the EXACT same tick
 * before Chromium/WebGPU discards the swapchain texture. Retries up to 3 frames if swapchain resized.
 */
async function captureWebGPUFrame(
  gl: any,
  scene: THREE.Scene,
  exportCamera: THREE.Camera,
  docWidth: number,
  docHeight: number,
  snapCanvas: HTMLCanvasElement,
  clearAlpha = 0,
  clearColorHex?: string,
  opts?: {
    beforeRender?: () => void;
    skipResizeIfMatch?: boolean;
    isCancelled?: () => boolean;
  }
): Promise<HTMLCanvasElement> {
  if (snapCanvas.width !== docWidth || snapCanvas.height !== docHeight) {
    snapCanvas.width = docWidth;
    snapCanvas.height = docHeight;
  }
  const snapCtx = snapCanvas.getContext("2d")!;

  const renderOnceInRaf = () =>
    new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        if (opts?.isCancelled?.()) {
          resolve();
          return;
        }
        if (clearColorHex) {
          gl.setClearColor(new THREE.Color(clearColorHex), clearAlpha);
        } else {
          gl.setClearAlpha(clearAlpha);
        }
        const curSize = gl.getSize(new THREE.Vector2());
        const needResize =
          !opts?.skipResizeIfMatch ||
          gl.getPixelRatio() !== 1 ||
          Math.round(curSize.x) !== Math.round(docWidth) ||
          Math.round(curSize.y) !== Math.round(docHeight);
        if (needResize) {
          gl.setPixelRatio(1);
          gl.setSize(docWidth, docHeight, false);
        }
        opts?.beforeRender?.();
        exportCamera.updateMatrixWorld(true);
        gl.render(scene, exportCamera);
        snapCtx.clearRect(0, 0, docWidth, docHeight);
        snapCtx.drawImage(gl.domElement, 0, 0, docWidth, docHeight);
        resolve();
      });
    });

  // First rAF renders & captures; retry up to 2 extra frames if WebGPU swapchain had just resized
  for (let attempt = 0; attempt < 3; attempt++) {
    if (opts?.isCancelled?.()) break;
    await renderOnceInRaf();
    if (opts?.isCancelled?.()) break;
    if (clearAlpha >= 0.99 || autoCropOpaqueBounds(snapCanvas, 2, 0)) {
      break;
    }
  }
  return snapCanvas;
}

function setStaticExporting(active: boolean) {
  const ex = useImageExportStore.getState() as ReturnType<typeof useImageExportStore.getState> & {
    isExportingStatic?: boolean;
    setIsExportingStatic?: (v: boolean) => void;
  };
  if (typeof ex.setIsExportingStatic === "function") {
    ex.setIsExportingStatic(active);
  } else {
    useImageExportStore.setState({ isExportingStatic: active } as any);
  }
}

function isAnyExportActive(): boolean {
  return Boolean(
    useImageExportStore.getState().isExportingVideo ||
      (useImageExportStore.getState() as { isExportingStatic?: boolean }).isExportingStatic
  );
}

function computeExportVolumeVerticalDomain(
  gState: ReturnType<typeof useGlobalStore.getState>,
  pState: ReturnType<typeof usePlotStore.getState>,
  zIdx: number,
  zArr: ArrayLike<number> | undefined
) {
  let surfaceCoverage: { landValidRatio: number | null; oceanValidRatio: number | null } | null = null;
  if (gState.borderCompatible) {
    try {
      const raw = GetCurrentArray();
      const { xArray, yArray } = getDimAxis();
      surfaceCoverage = estimateSurfaceLandOceanCoverage(raw, gState.dataShape, yArray, xArray, {
        fillValue: pState.fillValue,
      });
    } catch {
      surfaceCoverage = null;
    }
  }
  return detectVolumeVerticalDomain({
    dimName: gState.dimNames[zIdx],
    dimUnit: gState.dimUnits[zIdx],
    zArray: zArr && zArr.length > 0 ? zArr : gState.dimArrays[zIdx],
    landValidRatio: surfaceCoverage?.landValidRatio ?? null,
    oceanValidRatio: surfaceCoverage?.oceanValidRatio ?? null,
    varName: gState.variable,
  });
}

function sliceAxisRange(
  arr: ArrayLike<number> | undefined,
  slice: [number, number | null] | undefined
): number[] {
  if (!arr || arr.length === 0) return [];
  const full = Array.from(arr, Number);
  if (!slice || (slice[0] <= 0 && slice[1] === null)) return full;
  const s = Math.max(0, Math.min(full.length, Math.floor(slice[0] ?? 0)));
  const e =
    slice[1] !== null && slice[1] !== undefined
      ? Math.max(s, Math.min(full.length, Math.floor(slice[1])))
      : full.length;
  return full.slice(s, e);
}

function isNonSpatial2DReduction(
  a: ReturnType<typeof useAnalysisStore.getState>,
  g: ReturnType<typeof useGlobalStore.getState>
): boolean {
  return Boolean(
    a.analysisMode &&
      a.analysisDim !== null &&
      a.analysisDim !== undefined &&
      (a.analysisDim === 1 || a.analysisDim === 2 || g.axisDimArrays.length <= 2)
  );
}

export function buildCartoForFlat(mapRect: Rect, scale: number): ProjectedCartography {
  const ex = useImageExportStore.getState();
  const p = usePlotStore.getState();
  const g = useGlobalStore.getState();
  const z = useZarrStore.getState();
  const a = useAnalysisStore.getState();
  const { xIdx, yIdx, zIdx } = getAxisIndices();

  // Defect 4: Zonal/meridional 2D GPU reductions (analysisDim === 1 | 2 or 2D reduction)
  // replace geographic lat/lon axes with (lon, z) or (z, lat) — never label them as geographic °E/°N or project them!
  const nonSpatialReduction = isNonSpatial2DReduction(a, g);
  if (nonSpatialReduction) {
    const zArr = getActiveSlicedZArray(
      g.axisDimArrays[zIdx] ?? g.dimArrays[zIdx],
      p.zSlice,
      a.analysisMode,
      a.analysisDepthRange
    );
    const yArr = sliceAxisRange(g.axisDimArrays[yIdx] ?? g.dimArrays[yIdx], p.ySlice);
    const xArr = sliceAxisRange(g.axisDimArrays[xIdx] ?? g.dimArrays[xIdx], p.xSlice);
    let hArr: number[] = xArr;
    let vArr: number[] = yArr;
    let hName = g.axisDimNames[xIdx] ?? g.dimNames[xIdx] ?? "X";
    let vName = g.axisDimNames[yIdx] ?? g.dimNames[yIdx] ?? "Y";
    let hUnit = g.axisDimUnits[xIdx] ?? g.dimUnits[xIdx];
    let vUnit = g.axisDimUnits[yIdx] ?? g.dimUnits[yIdx];

    if (g.axisDimArrays.length >= 3 && a.analysisDim === 1) {
      // Meridional reduction (lat collapsed): X = lon, Y = Z
      hArr = xArr;
      vArr = zArr;
      hName = g.axisDimNames[xIdx] ?? g.dimNames[xIdx] ?? "X";
      vName = g.axisDimNames[zIdx] ?? g.dimNames[zIdx] ?? "Z";
      hUnit = g.axisDimUnits[xIdx] ?? g.dimUnits[xIdx];
      vUnit = g.axisDimUnits[zIdx] ?? g.dimUnits[zIdx];
    } else if (g.axisDimArrays.length >= 3 && a.analysisDim === 2) {
      // Zonal reduction (lon collapsed): swapped so X = Z, Y = lat (matches AxisLines.tsx)
      hArr = zArr;
      vArr = yArr;
      hName = g.axisDimNames[zIdx] ?? g.dimNames[zIdx] ?? "Z";
      vName = g.axisDimNames[yIdx] ?? g.dimNames[yIdx] ?? "Y";
      hUnit = g.axisDimUnits[zIdx] ?? g.dimUnits[zIdx];
      vUnit = g.axisDimUnits[yIdx] ?? g.dimUnits[yIdx];
    }

    const xMin = hArr.length ? Math.min(hArr[0], hArr[hArr.length - 1]) : 0;
    const xMax = hArr.length ? Math.max(hArr[0], hArr[hArr.length - 1]) : 1;
    const yMin = vArr.length ? Math.min(vArr[0], vArr[vArr.length - 1]) : 0;
    const yMax = vArr.length ? Math.max(vArr[0], vArr[vArr.length - 1]) : 1;

    return buildProjectedCartography({
      destCRS: undefined,
      nativeCRS: p.nativeCRS,
      xMin,
      xMax,
      yMin,
      yMax,
      mapRect,
      scale,
      includeGraticule: ex.includeGraticule,
      includeAxis: ex.includeAxis,
      xAxisName: hName,
      yAxisName: vName,
      xAxisUnit: hUnit,
      yAxisUnit: vUnit,
      isGeographic: false,
    });
  }

  // Defect 3: Only treat map as projected when BOTH destCRS AND remapTexture are active
  const hasActiveProjection = Boolean(p.destCRS && g.remapTexture);
  const rawAxisX = g.axisDimArrays[xIdx] ?? g.axisDimArrays[g.axisDimArrays.length - 1];
  const rawAxisY = g.axisDimArrays[yIdx] ?? g.axisDimArrays[g.axisDimArrays.length - 2];

  // Defect 2: Apply xSlice/ySlice sub-extent on unprojected maps (never slice projected meter arrays)
  const xArr = hasActiveProjection ? Array.from(rawAxisX ?? [], Number) : sliceAxisRange(rawAxisX, p.xSlice);
  const yArr = hasActiveProjection ? Array.from(rawAxisY ?? [], Number) : sliceAxisRange(rawAxisY, p.ySlice);

  // Defect 1: Unwrap wrapped longitudes (e.g. [0.5..179.5, -179.5..-0.5]) on unprojected geographic axes
  let xMin = -180;
  let xMax = 180;
  if (xArr.length) {
    if (!hasActiveProjection && g.borderCompatible) {
      const uw = unwrapLonAxis(xArr);
      xMin = uw.min;
      xMax = uw.max;
    } else {
      xMin = Math.min(xArr[0], xArr[xArr.length - 1]);
      xMax = Math.max(xArr[0], xArr[xArr.length - 1]);
    }
  }
  const yMin = yArr.length ? Math.min(yArr[0], yArr[yArr.length - 1]) : -90;
  const yMax = yArr.length ? Math.max(yArr[0], yArr[yArr.length - 1]) : 90;

  // Defect 5: Supply true geographic extent to projected cartography so regional projected maps
  // draw regional boundary, graticules, and degree ticks instead of hardcoded global [-180..180, -90..90].
  let geoBounds: { lonMin: number; lonMax: number; latMin: number; latMax: number } | null = null;
  if (hasActiveProjection && g.borderCompatible) {
    const rawGeoX = g.dimArrays[xIdx] ?? g.dimArrays[g.dimArrays.length - 1];
    const rawGeoY = g.dimArrays[yIdx] ?? g.dimArrays[g.dimArrays.length - 2];
    const effXSlice = z.xSlice && (z.xSlice[0] > 0 || z.xSlice[1] !== null) ? z.xSlice : p.xSlice;
    const effYSlice = z.ySlice && (z.ySlice[0] > 0 || z.ySlice[1] !== null) ? z.ySlice : p.ySlice;
    const gx = sliceAxisRange(rawGeoX, effXSlice);
    const gy = sliceAxisRange(rawGeoY, effYSlice);
    if (gx.length >= 2 && gy.length >= 2) {
      const uwGeo = unwrapLonAxis(gx);
      const latMin = Math.min(gy[0], gy[gy.length - 1]);
      const latMax = Math.max(gy[0], gy[gy.length - 1]);
      if (
        Number.isFinite(uwGeo.min) &&
        Number.isFinite(uwGeo.max) &&
        Number.isFinite(latMin) &&
        Number.isFinite(latMax)
      ) {
        geoBounds = {
          lonMin: uwGeo.min,
          lonMax: uwGeo.max,
          latMin,
          latMax,
        };
      }
    }
  }

  return buildProjectedCartography({
    destCRS: hasActiveProjection ? p.destCRS : undefined,
    nativeCRS: p.nativeCRS,
    xMin,
    xMax,
    yMin,
    yMax,
    mapRect,
    scale,
    includeGraticule: ex.includeGraticule,
    includeAxis: ex.includeAxis,
    xAxisName: g.axisDimNames[xIdx] ?? "longitude",
    yAxisName: g.axisDimNames[yIdx] ?? "latitude",
    xAxisUnit: g.axisDimUnits[xIdx],
    yAxisUnit: g.axisDimUnits[yIdx],
    isGeographic: g.borderCompatible,
    geoBounds,
  });
}

function waitReactFlush(): Promise<void> {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

/** Await `count` animation frames (default 2) so React commits InstancedMesh stipple matrices before gl.render. */
function waitFrames(count = 2): Promise<void> {
  return new Promise<void>((resolve) => {
    let remaining = Math.max(1, Math.floor(count));
    const tick = () => {
      remaining--;
      if (remaining <= 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/**
 * Captures a single crisp static snapshot of the live WebGPU viewport BEFORE any export
 * mutation (setQuality / hideAxis / gl.setSize) so RecordingStudioHud can cover the live
 * canvas with a 100% opaque, zero-flicker frozen studio backdrop.
 */
function captureFrozenViewportBackdrop(
  gl: any,
  scene: THREE.Scene,
  liveCamera: THREE.Camera
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    requestAnimationFrame(() => {
      try {
        const dom = gl?.domElement as HTMLCanvasElement | undefined;
        if (!dom) {
          resolve(null);
          return;
        }
        liveCamera.updateMatrixWorld(true);
        gl.render(scene, liveCamera);
        const srcW = dom.width || dom.clientWidth || 0;
        const srcH = dom.height || dom.clientHeight || 0;
        if (srcW <= 0 || srcH <= 0) {
          resolve(null);
          return;
        }
        const maxW = 960;
        const scale = srcW > maxW ? maxW / srcW : 1;
        const dstW = Math.max(1, Math.round(srcW * scale));
        const dstH = Math.max(1, Math.round(srcH * scale));
        const off = document.createElement("canvas");
        off.width = dstW;
        off.height = dstH;
        const ctx = off.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        const isDark =
          typeof document !== "undefined" &&
          document.documentElement.classList.contains("dark");
        ctx.fillStyle = isDark ? "#080d18" : "#e6edf5";
        ctx.fillRect(0, 0, dstW, dstH);
        ctx.drawImage(dom, 0, 0, dstW, dstH);
        resolve(off.toDataURL("image/jpeg", 0.8));
      } catch {
        resolve(null);
      }
    });
  });
}

/**
 * Computes accurate world-space half extents of the rendered 3D subject
 * (matching Sphere radius + halo, DataCube BoxGeometry + Rx(-90°) depth rotation,
 * and optional 3D AxisLines tick/title allowance so labels never clip on orbit).
 */
function compute3DExportBoxHalfExtents(
  plotKind: ExportPlotKind,
  gState: ReturnType<typeof useGlobalStore.getState>,
  zIdx: number,
  keep3DAxis: boolean
): [number, number, number] {
  if (plotKind === "sphere") {
    return [1.11, 1.11, 1.11];
  }
  const volLayout = detectVolumeAxisLayout(gState.dimNames[zIdx], gState.dimUnits[zIdx]);
  const isDepthVol = plotKind === "volume" && volLayout === "depth";
  const bx = Number.isFinite(gState.shape.x) && gState.shape.x > 0 ? gState.shape.x * 0.5 : 1.0;
  const by = Number.isFinite(gState.shape.y) && gState.shape.y > 0 ? gState.shape.y * 0.5 : 0.5;
  const bz = Number.isFinite(gState.shape.z) && gState.shape.z > 0 ? gState.shape.z * 0.5 : 0.5;
  const hx = Math.max(0.4, bx);
  const hy = Math.max(0.35, isDepthVol ? bz : by);
  const hz = Math.max(0.35, isDepthVol ? by : bz);
  if (keep3DAxis) {
    // computeTightExportCameraScale already applies VOLUME_BOX_PAD = 1.16 for 3D axis tick labels
    return [hx + 0.03, hy, hz + 0.03];
  }
  return [hx, hy, hz];
}

/**
 * Applies a single locked zero-clip tight framing scale factor to an isolated export camera
 * and its BaseCameraPose across the entire animation trajectory (or single static pose).
 */
function applyTightExportFraming(params: {
  exportCam: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  basePose: BaseCameraPose;
  viewKind: CameraViewKind;
  mode: ConcreteAnimMode;
  boxHalfExtents: [number, number, number];
  aspect: number;
  orbitDeg?: number;
  orbitReverse?: boolean;
  targetFill: number;
}): number {
  const {
    exportCam,
    basePose,
    viewKind,
    mode,
    boxHalfExtents,
    aspect,
    orbitDeg,
    orbitReverse,
    targetFill,
  } = params;
  const isOrtho = basePose.isOrtho;
  const fovDeg = isOrtho ? 50 : ((exportCam as THREE.PerspectiveCamera).fov || 50);
  const orthoFrustumH = isOrtho
    ? Math.abs((exportCam as THREE.OrthographicCamera).top - (exportCam as THREE.OrthographicCamera).bottom) || 50
    : 50;

  const k = computeTightExportCameraScale({
    viewKind,
    mode,
    base: basePose,
    boxHalfExtents,
    aspect: Math.max(0.2, aspect),
    fovDeg,
    orthoFrustumH,
    orbitDeg,
    orbitReverse,
    targetFill,
  });

  if (!Number.isFinite(k) || k <= 0) return 1;

  if (isOrtho) {
    basePose.baseZoom = Math.max(0.05, basePose.baseZoom * k);
    const ortho = exportCam as THREE.OrthographicCamera;
    ortho.zoom = basePose.baseZoom;
    ortho.updateProjectionMatrix();
    ortho.updateMatrixWorld(true);
  } else {
    const offset = basePose.position.clone().sub(basePose.target);
    const origDist = offset.length();
    if (origDist > 1e-4) {
      const minSafeDist = viewKind === "sphere" ? 1.35 : 1.55;
      const newDist = Math.max(minSafeDist, origDist / k);
      offset.multiplyScalar(newDist / origDist);
      basePose.position.copy(basePose.target).add(offset);
      exportCam.position.copy(basePose.position);
      exportCam.lookAt(basePose.target);
      exportCam.updateProjectionMatrix();
      exportCam.updateMatrixWorld(true);
    }
  }
  return k;
}

function computeStaticFigure(
  docWidth: number,
  docHeight: number,
  snapCanvas: HTMLCanvasElement,
  exportCamera: THREE.Camera,
  isFlatExport: boolean,
  opts?: {
    overrideSubtitle?: string;
    forceOpaqueBackdrop?: boolean;
    fixedSrcRect?: Rect | null;
    lockLayout?: boolean;
    disableCarto?: boolean;
    layoutMode?: AnimLayoutMode;
  }
) {
  const ex = useImageExportStore.getState();
  const p = usePlotStore.getState();
  const g = useGlobalStore.getState();
  const a = useAnalysisStore.getState();
  const cm = useColormapStore.getState();
  const effBackdrop = opts?.forceOpaqueBackdrop && ex.backdrop === "transparent" ? "paper" : ex.backdrop;
  const palette = getExportPalette(effBackdrop);
  const { title, subtitle, cbarTitle, fileTag } = resolveSmartHeaderText(opts?.overrideSubtitle);
  const { dispMin, dispMax } = getDisplayedColorRange();
  const plotKind: ExportPlotKind = (p.plotType as ExportPlotKind) || "flat";
  const showFlatCarto = isFlatExport && !opts?.disableCarto;
  const nonSpatialReduction = isNonSpatial2DReduction(a, g);
  const isProjected = showFlatCarto && Boolean(p.destCRS && g.remapTexture) && !nonSpatialReduction;
  const presetId = isProjected ? detectPresetId(p.destCRS) : null;
  const isPolar = Boolean(presetId && (presetId.startsWith("laea_") || presetId.startsWith("stere_")));
  const stops = extractColormapStops(cm.colormap?.source?.data?.data as Uint8Array | undefined, 33);

  const glW = snapCanvas.width;
  const glH = snapCanvas.height;
  let srcRect: Rect | null = opts?.fixedSrcRect ?? null;
  let srcAspect = glW / Math.max(1, glH);

  if (srcRect) {
    srcAspect = srcRect.w / Math.max(1, srcRect.h);
  } else if (opts?.lockLayout && (!isFlatExport || opts?.disableCarto)) {
    // Video locked framing: NEVER auto-crop to changing rotated bounds — draw full fixed frame 1:1!
    srcRect = null;
    srcAspect = glW / Math.max(1, glH);
  } else if (isFlatExport && !opts?.disableCarto) {
    exportCamera.updateMatrixWorld(true);
    const sr = g.shape.x > 0 ? g.shape.y / g.shape.x : 0.5;
    const pBL = new THREE.Vector3(-1, -sr, 0).project(exportCamera);
    const pTR = new THREE.Vector3(1, sr, 0).project(exportCamera);
    const sx0 = Math.max(0, Math.floor(((pBL.x + 1) * 0.5) * glW));
    const sx1 = Math.min(glW, Math.ceil(((pTR.x + 1) * 0.5) * glW));
    const sy0 = Math.max(0, Math.floor(((1 - pTR.y) * 0.5) * glH));
    const sy1 = Math.min(glH, Math.ceil(((1 - pBL.y) * 0.5) * glH));
    if (sx1 - sx0 > 16 && sy1 - sy0 > 16) {
      srcRect = { x: sx0, y: sy0, w: sx1 - sx0, h: sy1 - sy0 };
      srcAspect = srcRect.w / srcRect.h;
    }
  } else {
    const cropped = autoCropOpaqueBounds(snapCanvas, 8, 12);
    if (cropped) {
      srcRect = cropped;
      srcAspect = cropped.w / cropped.h;
    }
  }

  const cbarLoc = (["bottom", "top", "right", "left"].includes(ex.cbarLoc)
    ? ex.cbarLoc
    : "bottom") as ColorbarLocation;

  const layout = computeFigureLayout({
    width: docWidth,
    height: docHeight,
    plotKind,
    srcAspect,
    title,
    subtitle,
    includeTitle: ex.includeTitle && Boolean(title),
    includeSubtitle: ex.includeSubtitle && Boolean(subtitle),
    includeAxis: showFlatCarto && ex.includeAxis,
    includeGraticule: showFlatCarto && ex.includeGraticule,
    includeColorbar: ex.includeColorbar && !g.bivariate,
    includeWatermark: ex.includeWatermark,
    cbarLoc,
    cbarNum: ex.cbarNum || 6,
    cbarTitle,
    minVal: dispMin,
    maxVal: dispMax,
    extendArrows: cm.extendArrows,
    discreteLevels: cm.discreteLevels,
    isProjected,
    isPolar,
    lockLayout: opts?.lockLayout,
    layoutMode: opts?.layoutMode ?? "compact",
  });

  const carto = showFlatCarto ? buildCartoForFlat(layout.mapRect, layout.scale) : null;
  const filename = (ext: "png" | "svg") =>
    buildExportFilename(g.variable, plotKind, isFlatExport ? p.destCRS : undefined, fileTag, ext);

  return { layout, palette, srcRect, carto, stops, filename };
}

function waitSilentFetchDone(
  isCancelled?: () => boolean,
  signal?: AbortSignal,
  timeoutMs = 20000
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (isCancelled?.() || signal?.aborted) {
      resolve(false);
      return;
    }
    let done = false;
    // Rely on atomic isSilentFetching: true set synchronously by triggerSilentReFetch()
    let sawFetching = useZarrStore.getState().isSilentFetching;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let maxTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (settleTimer) clearTimeout(settleTimer);
      if (maxTimer) clearTimeout(maxTimer);
      unsubZarr();
      unsubCancel?.();
      signal?.removeEventListener("abort", onAbort);
      if (!ok) {
        resolve(false);
        return;
      }
      requestAnimationFrame(() => resolve(!isCancelled?.() && !signal?.aborted));
    };

    const onAbort = () => finish(false);
    signal?.addEventListener("abort", onAbort, { once: true });

    const unsubCancel = isCancelled
      ? useImageExportStore.subscribe(() => {
          if (isCancelled()) finish(false);
        })
      : null;

    const unsubZarr = useZarrStore.subscribe((state) => {
      if (isCancelled?.() || signal?.aborted) {
        finish(false);
        return;
      }
      if (state.isSilentFetching) {
        sawFetching = true;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
      } else if (sawFetching) {
        finish(true);
      }
    });

    // Only arm a short settle fallback when isSilentFetching was NOT already true at entry
    // (e.g. a cached synchronous hit or legacy mock store); when atomic isSilentFetching: true
    // is active, never prematurely resolve before the fetch finishes.
    if (!sawFetching) {
      settleTimer = setTimeout(() => {
        if (isCancelled?.() || signal?.aborted) {
          finish(false);
          return;
        }
        if (!sawFetching && !useZarrStore.getState().isSilentFetching) {
          finish(true);
        }
      }, 240);
    }

    maxTimer = setTimeout(() => finish(!isCancelled?.() && !signal?.aborted), timeoutMs);
  });
}

function waitVectorOverlayReady(
  isCancelled?: () => boolean,
  signal?: AbortSignal,
  timeoutMs = 4000
): Promise<boolean> {
  const ps = usePlotStore.getState() as ReturnType<typeof usePlotStore.getState> & {
    vectorLoading?: boolean;
  };
  if (!ps.showVectorOverlay) return Promise.resolve(true);
  if (isCancelled?.() || signal?.aborted) return Promise.resolve(false);
  if (!ps.vectorLoading) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      unsubPlot();
      unsubCancel?.();
      signal?.removeEventListener("abort", onAbort);
      if (!ok) {
        resolve(false);
        return;
      }
      requestAnimationFrame(() => resolve(!isCancelled?.() && !signal?.aborted));
    };
    const onAbort = () => finish(false);
    signal?.addEventListener("abort", onAbort, { once: true });
    const unsubCancel = isCancelled
      ? useImageExportStore.subscribe(() => {
          if (isCancelled()) finish(false);
        })
      : null;
    const unsubPlot = usePlotStore.subscribe((state) => {
      if (isCancelled?.() || signal?.aborted) {
        finish(false);
        return;
      }
      const loading = Boolean((state as { vectorLoading?: boolean }).vectorLoading);
      if (!state.showVectorOverlay || !loading) {
        finish(true);
      }
    });
    const curLoading = Boolean((usePlotStore.getState() as { vectorLoading?: boolean }).vectorLoading);
    if (!curLoading) {
      finish(true);
      return;
    }
    timer = setTimeout(() => finish(!isCancelled?.() && !signal?.aborted), timeoutMs);
  });
}

function formatNumCompact(val: number): string {
  if (!Number.isFinite(val)) return "";
  return Math.abs(val) >= 100 ? val.toFixed(0) : Number.isInteger(val) ? String(val) : val.toFixed(1);
}

function formatStepSubtitle(
  val: number | undefined,
  unit: string,
  name: string,
  isTime: boolean,
  idx: number,
  calendar?: string
): string {
  if (val === undefined || !Number.isFinite(val)) return `${name} #${idx + 1}`;
  if (isTime && unit.toLowerCase().includes("since")) {
    const cf = decodeCFTime([val], unit, calendar)?.[0]?.label;
    if (cf) return cf;
  }
  const cleanU = beautifyScientificText(unit);
  return `${name} ${formatNumCompact(val)}${cleanU ? ` ${cleanU}` : ""}`;
}

function formatDepthSpanSubtitle(
  startVal: number | undefined,
  endVal: number | undefined,
  unit: string,
  name: string,
  idx: number
): string {
  if (startVal === undefined || endVal === undefined || !Number.isFinite(startVal) || !Number.isFinite(endVal)) {
    return `${name} #${idx + 1}`;
  }
  const cleanU = beautifyScientificText(unit);
  const a = formatNumCompact(startVal);
  const b = formatNumCompact(endVal);
  if (a === b) return `${name} ${a}${cleanU ? ` ${cleanU}` : ""}`;
  return `${name} ${a}–${b}${cleanU ? ` ${cleanU}` : ""}`;
}

const ExportCanvas = ({ show }: { show: boolean }) => {
  const {
    exportImg,
    enableExport,
    animate,
    exportOnLoad,
    exportStaticPngNonce,
  } = useImageExportStore(
    useShallow((s) => ({
      exportImg: s.exportImg,
      enableExport: s.enableExport,
      animate: s.animate,
      exportOnLoad: s.exportOnLoad,
      exportStaticPngNonce: (s as { exportStaticPngNonce?: number }).exportStaticPngNonce ?? 0,
    }))
  );
  const { setAnimProg, setQuality } = usePlotStore.getState();
  const { setStatus, setProgress } = useGlobalStore.getState();
  const { gl, scene, camera, invalidate } = useThree();
  const compositeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const snapshotCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const thumbCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const ffmpegRef = useRef(new FFmpeg());
  const isExportingRef = useRef(false);
  const prevStaticPngNonceRef = useRef(exportStaticPngNonce);

  const runStaticPngExport = () => {
    if (!show) return;
    if (isExportingRef.current || isAnyExportActive()) return;
    isExportingRef.current = true;
    setStaticExporting(true);

    const ex = useImageExportStore.getState();
    const pState = usePlotStore.getState();
    const gState = useGlobalStore.getState();
    const origQuality = pState.quality;
    const origDpr = gl.getPixelRatio();
    const origSize = gl.getSize(new THREE.Vector2());
    const origClearColor = new THREE.Color();
    gl.getClearColor(origClearColor);
    const origClearAlpha = gl.getClearAlpha();
    const prevHideAxis = ex.hideAxis;
    const liveControls = (camera as any)?.userData?.controls;
    const origControlsEnabled = liveControls ? Boolean(liveControls.enabled) : true;
    const plotKind: ExportPlotKind = (pState.plotType as ExportPlotKind) || "flat";
    const isFlatExport = plotKind === "flat";
    const keep3DAxis = !isFlatExport && plotKind !== "sphere" && ex.includeAxis;
    const exportInk = getExportPalette(ex.backdrop).axisColor;

    if (!compositeCanvasRef.current) compositeCanvasRef.current = document.createElement("canvas");
    if (!snapshotCanvasRef.current) snapshotCanvasRef.current = document.createElement("canvas");
    if (liveControls) liveControls.enabled = false;

    (async () => {
      const zh = useLanguageStore.getState().language === "zh";
      let pngExportSucceeded = false;
      try {
        setQuality(1000);
        useImageExportStore.setState({
          hideAxis: keep3DAxis ? false : true,
          hideAxisControls: true,
          exportAxisColor: keep3DAxis ? exportInk : null,
        });
        await waitReactFlush();
        const { docWidth, docHeight } = computeTargetDimensions(
          origSize.x || gl.domElement.clientWidth || 1280,
          origSize.y || gl.domElement.clientHeight || 800,
          plotKind,
          gState.shape
        );
        compositeCanvasRef.current!.width = docWidth;
        compositeCanvasRef.current!.height = docHeight;

        const exportCam = createIsolatedExportCamera(camera, plotKind, docWidth, docHeight, gState.shape);
        if (!isFlatExport) {
          const { zIdx } = getAxisIndices();
          const baseTarget = liveControls?.target?.clone?.() ?? new THREE.Vector3(0, 0, 0);
          const staticPose: BaseCameraPose = {
            position: exportCam.position.clone(),
            target: baseTarget,
            up: exportCam.up.clone(),
            isOrtho: Boolean((exportCam as THREE.OrthographicCamera).isOrthographicCamera),
            baseZoom: (exportCam as THREE.OrthographicCamera).zoom || 1,
          };
          applyTightExportFraming({
            exportCam,
            basePose: staticPose,
            viewKind: normalizeCameraViewKind(pState.plotType),
            mode: "time",
            boxHalfExtents: compute3DExportBoxHalfExtents(plotKind, gState, zIdx, keep3DAxis),
            aspect: docWidth / Math.max(1, docHeight),
            targetFill: plotKind === "sphere" ? 0.92 : 0.88,
          });
        }

        const pngPalette = getExportPalette(ex.backdrop);
        const clearColorHexPng = pngPalette.backdrop !== "transparent" ? pngPalette.bgColor : undefined;
        const snap = await captureWebGPUFrame(
          gl,
          scene,
          exportCam,
          docWidth,
          docHeight,
          snapshotCanvasRef.current!,
          0,
          clearColorHexPng
        );

        const ctx = compositeCanvasRef.current!.getContext("2d")!;
        const { layout, palette, srcRect, carto, stops, filename } = computeStaticFigure(
          docWidth,
          docHeight,
          snap,
          exportCam,
          isFlatExport,
          { layoutMode: "compact" }
        );
        drawFigureOnCanvas(ctx, layout, palette, snap, srcRect, carto, stops);

        await new Promise<void>((resolve) => {
          compositeCanvasRef.current!.toBlob((blob) => {
            if (blob) {
              const url = URL.createObjectURL(blob);
              const link = document.createElement("a");
              link.download = filename("png");
              link.href = url;
              link.click();
              setTimeout(() => URL.revokeObjectURL(url), 10000);
              showToast(zh ? "已导出高清 PNG" : "Exported PNG", "success");
              pngExportSucceeded = true;
            } else {
              showToast(zh ? "PNG 导出失败" : "PNG export failed", "warn");
            }
            resolve();
          }, "image/png");
        });
      } catch (err) {
        console.error("PNG export failed:", err);
        showToast(zh ? "PNG 导出失败" : "PNG export failed", "warn");
      } finally {
        useImageExportStore.setState({
          hideAxis: prevHideAxis,
          hideAxisControls: false,
          exportAxisColor: null,
        });
        if (liveControls) liveControls.enabled = origControlsEnabled;
        gl.setClearColor(origClearColor, origClearAlpha);
        gl.setPixelRatio(origDpr);
        gl.setSize(origSize.x, origSize.y, false);
        setQuality(origQuality);
        invalidate();
        setStaticExporting(false);
        isExportingRef.current = false;
        if (pngExportSucceeded) notifyStarPromptMilestone("export");
      }
    })();
  };

  // Dedicated static PNG trigger (File -> Export High-Res PNG / Ctrl+Shift+E):
  // ALWAYS exports a static PNG and NEVER starts MP4 even when the Animation tab is selected.
  useEffect(() => {
    if (exportStaticPngNonce === prevStaticPngNonceRef.current) return;
    prevStaticPngNonceRef.current = exportStaticPngNonce;
    runStaticPngExport();
  }, [exportStaticPngNonce]);

  useEffect(() => {
    if (show && exportOnLoad) {
      useImageExportStore.setState({
        enableExport: true,
        exportImg: !exportImg,
        exportOnLoad: false,
      });
    }
  }, [show]);

  // ---- STATIC PNG & STUDIO MP4 ANIMATION EXPORT ---- //
  useEffect(() => {
    if (!show || !enableExport) return;
    if (!animate) {
      runStaticPngExport();
      return;
    }
    if (isExportingRef.current || isAnyExportActive()) return;
    isExportingRef.current = true;

    const ex = useImageExportStore.getState();
    const pState = usePlotStore.getState();
    const gState = useGlobalStore.getState();
    const zState = useZarrStore.getState();
    const origQuality = pState.quality;
    const origAnimProg = pState.animProg;
    const origZRange = [...pState.zRange];
    const origFlatBounds = u.flatBounds.value.clone();
    const origDpr = gl.getPixelRatio();
    const origSize = gl.getSize(new THREE.Vector2());
    const origClearColor = new THREE.Color();
    gl.getClearColor(origClearColor);
    const origClearAlpha = gl.getClearAlpha();
    const prevHideAxis = ex.hideAxis;
    const prevNdSlices: [number, number][] = zState.ndSlices.map((sl) =>
      Array.isArray(sl) ? [sl[0], sl[1]] : [0, 1]
    );
    const liveControls = (camera as any)?.userData?.controls;
    const origControlsEnabled = liveControls ? Boolean(liveControls.enabled) : true;

    const plotKind: ExportPlotKind = (pState.plotType as ExportPlotKind) || "flat";
    const isFlatExport = plotKind === "flat";
    const isVolLike = plotKind === "volume" || plotKind === "point-cloud";
    const keep3DAxis = !isFlatExport && plotKind !== "sphere" && ex.includeAxis;
    const exportInk = getExportPalette(ex.backdrop === "transparent" && animate ? "paper" : ex.backdrop).axisColor;

    if (!compositeCanvasRef.current) compositeCanvasRef.current = document.createElement("canvas");
    if (!snapshotCanvasRef.current) snapshotCanvasRef.current = document.createElement("canvas");
    if (!thumbCanvasRef.current) {
      const tc = document.createElement("canvas");
      tc.width = 480;
      tc.height = 270;
      thumbCanvasRef.current = tc;
    }

    const restoreRenderer = () => {
      useImageExportStore.setState({
        hideAxis: prevHideAxis,
        hideAxisControls: false,
        exportAxisColor: null,
      });
      if (liveControls) liveControls.enabled = origControlsEnabled;
      gl.setClearColor(origClearColor, origClearAlpha);
      gl.setPixelRatio(origDpr);
      gl.setSize(origSize.x, origSize.y, false);
      setQuality(origQuality);
      invalidate();
      isExportingRef.current = false;
    };

    if (animate) {
      // ---- ZERO-TWITCH CINEMA STUDIO MP4 ANIMATION ENGINE ---- //
      const zh = useLanguageStore.getState().language === "zh";
      const { zIdx } = getAxisIndices();
      const aState = useAnalysisStore.getState();
      const cap = getToolSeriesCapabilities({
        dataShape: gState.dataShape,
        dimNames: gState.dimNames,
        dimUnits: gState.dimUnits,
        zIdx,
        zMeta: gState.zMeta,
        variable: gState.variable,
        multiFileInfo: pState.multiFileInfo,
      });
      const sweepCaps = resolveExportSweepCapabilities({
        analysisMode: aState.analysisMode,
        analysisShape: aState.analysisShape,
        temporalMode: pState.temporalMode,
        hasTimeSeries: cap.hasTimeSeries,
        hasDepthProfile: cap.hasDepthProfile,
      });

      // FlatMap empty-mode guard: static 2D maps (or static 2D derived fields) without sweep axis cannot animate
      if (isFlatExport && !sweepCaps.canTimeSweep && !sweepCaps.canDepthSweep) {
        showToast(
          sweepCaps.isStatic2DDerived
            ? zh
              ? "当前为静态 2D 衍生场，已禁用时间/深度演化动画；请改用图片（PNG/SVG/PDF）导出或先恢复原始场。"
              : "Time/depth sweep is disabled for static 2D derived fields; export as Image (PNG/SVG/PDF) or restore the raw field."
            : zh
              ? "当前平面图仅含单层单时次，无时间/深度维可演化；请切换图片模式导出。"
              : "Static 2D map has no time or depth axis to animate; switch to Image export.",
          "info"
        );
        restoreRenderer();
        return;
      }

      const startCancelNonce = ex.exportCancelNonce;
      const abortCtrl = new AbortController();
      const isCancelled = () =>
        abortCtrl.signal.aborted ||
        useImageExportStore.getState().exportCancelNonce !== startCancelNonce;

      let muxingActive = false;
      let loadingFfmpeg = false;
      const unsubCancel = useImageExportStore.subscribe((state) => {
        if (state.exportCancelNonce !== startCancelNonce && !abortCtrl.signal.aborted) {
          abortCtrl.abort();
          try {
            useZarrStore.getState().abortController?.abort();
          } catch {}
          if ((muxingActive || loadingFfmpeg) && ffmpegRef.current) {
            try {
              ffmpegRef.current.terminate();
            } catch {}
            ffmpegRef.current = new FFmpeg();
          }
        }
      });

      usePlotStore.setState({ animate: false, playingCollapsedDim: null });
      if (liveControls) liveControls.enabled = false;

      const effBackdropMp4 = ex.backdrop === "transparent" ? "paper" : ex.backdrop;
      const mp4Palette = getExportPalette(effBackdropMp4);
      const mp4LayoutMode: AnimLayoutMode = isFlatExport ? "compact" : (ex.animLayout ?? "compact");

      const viewKind = normalizeCameraViewKind(pState.plotType);
      const effMode = resolveEffectiveAnimMode(ex.animMode, viewKind, {
        hasTime: sweepCaps.canTimeSweep,
        hasDepth: sweepCaps.canDepthSweep,
      });
      if (
        sweepCaps.isStatic2DDerived &&
        (ex.animMode === "time" || ex.animMode === "depth" || ex.animMode === "orbit_sweep" || ex.animMode === "depth_orbit")
      ) {
        showToast(
          zh
            ? "当前为静态 2D 衍生场，已自动切换为纯镜头环绕以保留衍生场数据。"
            : "Static 2D derived field: switched to camera orbit to preserve derived data.",
          "info"
        );
      }
      const modeMeta = getAvailableAnimModes(viewKind, {
        hasTime: sweepCaps.canTimeSweep,
        hasDepth: sweepCaps.canDepthSweep,
      }).find((m) => m.id === effMode);

      const docWidth = ex.animResolution === "1080p" ? 1920 : 1280;
      const docHeight = ex.animResolution === "1080p" ? 1080 : 720;
      compositeCanvasRef.current.width = docWidth;
      compositeCanvasRef.current.height = docHeight;

      const usesCameraMotion = Boolean(modeMeta?.usesCameraMotion);
      const useSweep =
        !sweepCaps.isStatic2DDerived &&
        (effMode === "time" || effMode === "depth" || effMode === "orbit_sweep" || effMode === "depth_orbit");
      const sweepIsTime =
        sweepCaps.canTimeSweep &&
        (effMode === "time" || (effMode === "orbit_sweep" && sweepCaps.canTimeSweep));
      const sweepIsDepth =
        sweepCaps.canDepthSweep &&
        (effMode === "depth" ||
          effMode === "depth_orbit" ||
          (effMode === "orbit_sweep" && !sweepCaps.canTimeSweep && sweepCaps.canDepthSweep));
      const sweepDimIdx = sweepIsTime ? cap.timeDimIdx : cap.depthDimIdx;
      const isMultiFileTime = sweepIsTime && Boolean(pState.multiFileInfo && pState.multiFileInfo.fileCount > 1);
      const sweepIsCollapsed =
        useSweep &&
        !sweepCaps.isStatic2DDerived &&
        sweepDimIdx >= 0 &&
        ((sweepIsTime && (!cap.isTimeActiveZ || isMultiFileTime)) || (sweepIsDepth && !cap.isDepthActiveZ));
      const activeSlicedZArr = getActiveSlicedZArray(
        gState.dimArrays[zIdx],
        pState.zSlice,
        aState.analysisMode,
        aState.analysisDepthRange
      );
      const sweepArr =
        !sweepIsCollapsed && sweepDimIdx === zIdx && activeSlicedZArr.length > 0
          ? activeSlicedZArr
          : sweepDimIdx >= 0
            ? (gState.dimArrays[sweepDimIdx] ?? [])
            : [];
      const baseSweepLen = sweepIsTime ? cap.timeLen : cap.depthLen;
      const sweepLen =
        !sweepIsCollapsed && sweepDimIdx === zIdx && activeSlicedZArr.length >= 2
          ? Math.min(baseSweepLen, activeSlicedZArr.length)
          : baseSweepLen;

      const volLayout = detectVolumeAxisLayout(gState.dimNames[zIdx], gState.dimUnits[zIdx]);
      const volDomain =
        plotKind === "volume" && volLayout === "depth"
          ? computeExportVolumeVerticalDomain(gState, pState, zIdx, activeSlicedZArr)
          : null;
      const flipDepthZ = Boolean(volDomain?.flipVerticalZ);
      const isVolumeDepthReveal = isVolLike && sweepIsDepth && cap.isDepthActiveZ && cap.depthLen >= 2;
      const isVolumeTimeReveal = isVolLike && sweepIsTime && cap.isTimeActiveZ && !isMultiFileTime && cap.timeLen >= 2;

      const fps = Math.max(2, Math.min(30, ex.frameRate || 8));
      const { keyFrames } = ex;
      const keyFrameList = keyFrames && keyFrames.size >= 2 ? Array.from(keyFrames.keys()).sort((a, b) => a - b) : null;

      // Snapshot EVERY PlotStore visual property touched by Keyframe MP4 export so finally restores cleanly on finish or cancel
      const origKeyFrameVizSnapshot: Record<string, any> | null = (() => {
        if (!keyFrameList || !keyFrames) return null;
        const snap: Record<string, any> = {};
        const curPlot = usePlotStore.getState() as Record<string, any>;
        for (const kfVal of keyFrames.values()) {
          if (!kfVal?.visual || typeof kfVal.visual !== "object") continue;
          for (const key of Object.keys(kfVal.visual)) {
            if (key in snap || !(key in curPlot)) continue;
            const cur = curPlot[key];
            if (typeof cur === "function") continue;
            if (Array.isArray(cur)) snap[key] = [...cur];
            else if (cur instanceof THREE.Vector3) snap[key] = cur.clone();
            else snap[key] = cur;
          }
        }
        return Object.keys(snap).length > 0 ? snap : null;
      })();

      // Custom Time / Depth Range schedule (Item #16)
      const activeRange = sweepIsTime ? ex.animTimeRange : sweepIsDepth ? ex.animDepthRange : null;
      const schedule = useSweep && sweepLen >= 2
        ? computeStepSchedule({
            totalLen: sweepLen,
            range: activeRange,
            maxSteps: 160,
            pingpong: ex.pingpong && effMode !== "orbit_sweep" && effMode !== "depth_orbit",
          })
        : { startIdx: 0, endIdx: Math.max(0, sweepLen - 1), stepIndices: [] as number[] };

      // Build ordered frame step values (continuous float for smooth Volume depth reveal when layer count is modest!)
      let stepValues: number[] = [];
      if (keyFrameList) {
        const kfTotal = Math.max(2, Math.min(240, ex.frames || 48));
        stepValues = Array.from({ length: kfTotal }, (_, i) => i);
      } else if (isVolumeDepthReveal || isVolumeTimeReveal) {
        const spanSteps = Math.max(1, schedule.endIdx - schedule.startIdx + 1);
        const minSmoothFrames = effMode === "depth_orbit" || effMode === "orbit_sweep"
          ? Math.max(48, Math.min(120, ex.frames >= 24 ? ex.frames : fps * 5))
          : Math.max(32, Math.min(120, spanSteps));
        if (spanSteps < minSmoothFrames && schedule.endIdx > schedule.startIdx) {
          const baseArr = Array.from({ length: minSmoothFrames }, (_, i) =>
            schedule.startIdx + (i / Math.max(1, minSmoothFrames - 1)) * (schedule.endIdx - schedule.startIdx)
          );
          stepValues =
            ex.pingpong && effMode === "depth" && baseArr.length > 2
              ? [...baseArr, ...baseArr.slice(1, -1).reverse()]
              : baseArr;
        } else {
          stepValues = schedule.stepIndices.length >= 2
            ? schedule.stepIndices
            : Array.from({ length: Math.max(24, minSmoothFrames) }, () => schedule.startIdx);
        }
      } else if (useSweep && sweepLen >= 2) {
        if (schedule.stepIndices.length >= 2) {
          stepValues = schedule.stepIndices;
        } else {
          const fallbackN = usesCameraMotion ? Math.max(36, Math.min(120, fps * 4)) : 2;
          stepValues = Array.from({ length: fallbackN }, () => schedule.startIdx);
        }
      } else {
        const defaultN = modeMeta?.defaultFrames ?? 60;
        const nCam = Math.max(24, Math.min(180, ex.frames >= 24 && ex.frames !== 60 ? ex.frames : Math.max(defaultN, fps * 4)));
        stepValues = Array.from({ length: nCam }, (_, i) => i);
      }
      const totalFrames = Math.max(2, stepValues.length);

      const sweepUnit = sweepDimIdx >= 0 ? (gState.dimUnits[sweepDimIdx] ?? "") : "";
      const sweepName = sweepDimIdx >= 0 ? (gState.dimNames[sweepDimIdx] ?? (sweepIsTime ? "Time" : "Depth")) : "";
      const sweepCalendar = resolveTimeCalendar(gState.zMeta, gState.metadata, pState.multiFileInfo, sweepName);

      // Fixed time label to include alongside depth span on 4D/multi-file volumes
      let activeTimeContextLabel = "";
      if (sweepIsDepth && cap.hasTimeSeries && cap.timeDimIdx >= 0 && cap.timeDimIdx !== zIdx) {
        const tArr = gState.dimArrays[cap.timeDimIdx] ?? [];
        const tUnit = gState.dimUnits[cap.timeDimIdx] ?? "";
        const tName = gState.dimNames[cap.timeDimIdx] ?? "Time";
        const tCal = resolveTimeCalendar(gState.zMeta, gState.metadata, pState.multiFileInfo, tName);
        const sl = prevNdSlices[cap.timeDimIdx];
        const ti = Array.isArray(sl) ? (sl[0] ?? 0) : 0;
        if (tArr[ti] !== undefined) {
          activeTimeContextLabel = formatStepSubtitle(Number(tArr[ti]), tUnit, tName, true, ti, tCal);
        }
      }

      // Representative frame-0 subtitle so pre-loop mapRect probe matches the exact header height of loop frames 1:1
      let probeSubtitle: string | undefined;
      if (!keyFrameList) {
        if (isVolumeDepthReveal) {
          const revealFlip = flipDepthZ;
          const idx0 = Math.max(schedule.startIdx, Math.min(schedule.endIdx, Math.round(stepValues[0])));
          const sIdx = revealFlip ? schedule.startIdx : schedule.endIdx;
          const eIdx = revealFlip ? idx0 : schedule.endIdx - (idx0 - schedule.startIdx);
          const depthLbl = formatDepthSpanSubtitle(
            sweepArr[sIdx] !== undefined ? Number(sweepArr[sIdx]) : undefined,
            sweepArr[eIdx] !== undefined ? Number(sweepArr[eIdx]) : undefined,
            sweepUnit,
            sweepName,
            idx0
          );
          probeSubtitle = activeTimeContextLabel ? `${activeTimeContextLabel} · ${depthLbl}` : depthLbl;
        } else if (isVolumeTimeReveal || (useSweep && sweepLen >= 2)) {
          const idx0 = Math.round(stepValues[0]);
          probeSubtitle = formatStepSubtitle(
            sweepArr[idx0] !== undefined ? Number(sweepArr[idx0]) : undefined,
            sweepUnit,
            sweepName,
            sweepIsTime,
            idx0,
            sweepCalendar
          );
          if (sweepIsTime && cap.depthLen >= 2 && cap.isDepthActiveZ && !isVolLike) {
            const dArr = activeSlicedZArr.length > 0 ? activeSlicedZArr : (gState.dimArrays[zIdx] ?? []);
            const di = Math.max(0, Math.min(dArr.length - 1, Math.round(origAnimProg * (dArr.length - 1))));
            const dLbl = formatStepSubtitle(Number(dArr[di]), gState.dimUnits[zIdx] ?? "", gState.dimNames[zIdx] ?? "depth", false, di);
            probeSubtitle = `${probeSubtitle} · ${dLbl}`;
          }
        }
      }

      // Compute exact locked render dimensions BEFORE loop using the exact same layoutMode & header flags
      // so 3D frames fill layout.mapRect 1:1 with ZERO stretching or auto-crop wobble
      const disableFlatCarto = isFlatExport && usesCameraMotion;
      let renderW = docWidth;
      let renderH = docHeight;
      if (!isFlatExport || disableFlatCarto) {
        const probeOpts = {
          overrideSubtitle: probeSubtitle,
          forceOpaqueBackdrop: true,
          lockLayout: true,
          disableCarto: disableFlatCarto,
          layoutMode: mp4LayoutMode,
        };
        const dummySnap = document.createElement("canvas");
        dummySnap.width = 10000;
        dummySnap.height = 100;
        const probeW = computeStaticFigure(docWidth, docHeight, dummySnap, camera, isFlatExport, probeOpts).layout.mapRect.w;
        dummySnap.width = 100;
        dummySnap.height = 10000;
        const probeH = computeStaticFigure(docWidth, docHeight, dummySnap, camera, isFlatExport, probeOpts).layout.mapRect.h;
        if (disableFlatCarto) {
          const mapAspect = gState.shape.x > 0 && gState.shape.y > 0 ? gState.shape.x / gState.shape.y : 2.0;
          let fw = probeW;
          let fh = fw / Math.max(0.25, mapAspect);
          if (fh > probeH) {
            fh = probeH;
            fw = fh * Math.max(0.25, mapAspect);
          }
          renderW = Math.max(240, Math.round(fw));
          renderH = Math.max(180, Math.round(fh));
        } else {
          renderW = Math.max(240, Math.round(probeW));
          renderH = Math.max(180, Math.round(probeH));
        }
      }

      const meta = (gState.zMeta as any[])?.find((m) => m?.name === gState.variable);
      const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
      const rank = Math.max(fullShape.length, gState.dimNames.length, prevNdSlices.length);

      const exportCam = createIsolatedExportCamera(camera, plotKind, renderW, renderH, gState.shape);
      const baseTarget = liveControls?.target?.clone?.() ?? new THREE.Vector3(0, 0, 0);
      const basePose: BaseCameraPose = {
        position: exportCam.position.clone(),
        target: isFlatExport ? new THREE.Vector3(0, 0, 0) : baseTarget,
        up: exportCam.up.clone(),
        isOrtho: Boolean((exportCam as THREE.OrthographicCamera).isOrthographicCamera),
        baseZoom: (exportCam as THREE.OrthographicCamera).zoom || 1,
        flatHalfW: 1.0,
        flatHalfH: gState.shape.x > 0 && gState.shape.y > 0 ? gState.shape.y / gState.shape.x : 0.5,
      };

      // Lock a tight zero-clip 3D camera scale once across the full animation trajectory
      if (!isFlatExport && !keyFrameList) {
        const boxHalfExtents = compute3DExportBoxHalfExtents(plotKind, gState, zIdx, keep3DAxis);
        const targetFill =
          plotKind === "sphere"
            ? mp4LayoutMode === "cinema"
              ? 0.96
              : mp4LayoutMode === "side"
                ? 0.94
                : 0.92
            : mp4LayoutMode === "cinema"
              ? 0.92
              : mp4LayoutMode === "side"
                ? 0.90
                : 0.88;
        applyTightExportFraming({
          exportCam,
          basePose,
          viewKind,
          mode: effMode,
          boxHalfExtents,
          aspect: renderW / Math.max(1, renderH),
          orbitDeg: ex.orbitDeg || 360,
          orbitReverse: ex.orbitDir,
          targetFill,
        });
      }

      const writtenFiles: string[] = [];
      let activeFfmpeg = ffmpegRef.current;
      let latestPreviewUrl: string | undefined;

      let animExportSucceeded = false;
      async function runAnimationExport() {
        // 1) Capture a single crisp frozen snapshot of the live viewport BEFORE any
        //    setQuality / hideAxis / gl.setSize mutation touches the WebGPU swapchain.
        const frozenBackdropUrl = await captureFrozenViewportBackdrop(gl, scene, camera);
        if (isCancelled()) return;

        // 2) Mount the 100% opaque Recording Studio Veil over the entire viewport
        //    and wait 1 rAF so it paints BEFORE WebGPU swapchain resize begins.
        useImageExportStore.setState({
          isExportingVideo: true,
          frozenBackdropUrl,
          exportVideoProgress: {
            current: 0,
            total: totalFrames,
            stage: zh ? "正在初始化录制工作室…" : "Initializing Recording Studio…",
          },
        });
        await waitReactFlush();
        if (isCancelled()) return;

        setQuality(ex.preview ? 180 : 520);
        useImageExportStore.setState({
          hideAxis: keep3DAxis ? false : true,
          hideAxisControls: true,
          exportAxisColor: keep3DAxis ? exportInk : null,
        });
        await waitReactFlush();

        if (isCancelled()) return;

        useImageExportStore.getState().setExportVideoProgress({
          current: 0,
          total: totalFrames,
          stage: zh ? "加载 H.264 视频编码引擎…" : "Loading H.264 Video Encoder…",
        });

        const FFMPEG_LOAD_TIMEOUT_MS = 15_000;
        let ffmpegReady = false;
        try {
          if (!activeFfmpeg.loaded) {
            loadingFfmpeg = true;
            let loadTimedOut = false;
            let loadTimeoutId: ReturnType<typeof setTimeout> | null = null;
            try {
              await Promise.race([
                activeFfmpeg.load(),
                new Promise<void>((resolve) => {
                  loadTimeoutId = setTimeout(() => {
                    loadTimedOut = true;
                    resolve();
                  }, FFMPEG_LOAD_TIMEOUT_MS);
                }),
                new Promise<void>((resolve) => {
                  if (abortCtrl.signal.aborted) {
                    resolve();
                  } else {
                    abortCtrl.signal.addEventListener("abort", () => resolve(), { once: true });
                  }
                }),
              ]);
              if (loadTimedOut && !activeFfmpeg.loaded) {
                console.warn(`ffmpeg.wasm load timed out after ${FFMPEG_LOAD_TIMEOUT_MS}ms; falling back to MediaRecorder`);
                try {
                  activeFfmpeg.terminate();
                } catch {}
                ffmpegRef.current = new FFmpeg();
                activeFfmpeg = ffmpegRef.current;
              }
            } finally {
              if (loadTimeoutId) clearTimeout(loadTimeoutId);
              loadingFfmpeg = false;
            }
          }
          ffmpegReady = !isCancelled() && activeFfmpeg.loaded;
        } catch (loadErr) {
          console.warn("ffmpeg.wasm unavailable, falling back to browser MediaRecorder:", loadErr);
        }
        if (isCancelled()) return;

        const compCtx = compositeCanvasRef.current!.getContext("2d")!;
        const thumbCtx = thumbCanvasRef.current!.getContext("2d")!;

        // Fixed static flat crop box locked once on frame 0 when Flat map is not panning/zooming
        let lockedFlatSrcRect: Rect | null = null;
        const renderedBlobs: Blob[] = [];
        let lastFetchedCollapsedStep: number | null = null;
        if (sweepIsCollapsed && sweepDimIdx >= 0 && prevNdSlices[sweepDimIdx]) {
          lastFetchedCollapsedStep = prevNdSlices[sweepDimIdx][0];
        }

        const isSeamlessFullOrbit =
          (effMode === "orbit" || effMode === "pendulum_showcase") &&
          Math.abs(Math.abs(ex.orbitDeg || 360) - 360) < 1e-3;

        let keyFrameIdx = 0;
        for (let f = 0; f < totalFrames; f++) {
          if (isCancelled()) return;

          const tCam = isSeamlessFullOrbit
            ? f / totalFrames
            : totalFrames > 1
              ? f / (totalFrames - 1)
              : 0;

          let frameSubtitle: string | undefined;
          let frameBeforeRender: (() => void) | undefined;
          let needsOverlayFlush = false;

          if (keyFrameList && keyFrames && keyFrameIdx + 1 < keyFrameList.length) {
            const sf = keyFrameList[keyFrameIdx];
            const ef = keyFrameList[keyFrameIdx + 1];
            const alpha = Math.max(0, Math.min(1, (f - sf) / Math.max(1, ef - sf)));
            if (f >= ef) keyFrameIdx++;
            const sState = keyFrames.get(sf);
            const eState = keyFrames.get(ef);
            if (sState && eState) {
              const lerpedViz: Record<string, any> = {};
              Object.keys(sState.visual ?? {}).forEach((key) => {
                const sv = sState.visual[key];
                const ev = eState.visual[key];
                if (typeof sv === "number" && typeof ev === "number") lerpedViz[key] = lerp(sv, ev, alpha);
                else if (Array.isArray(sv) && Array.isArray(ev)) lerpedViz[key] = sv.map((v, i) => lerp(v, ev[i], alpha));
                else lerpedViz[key] = alpha < 1 ? sv : ev;
              });
              usePlotStore.setState(lerpedViz);
              needsOverlayFlush = true;
              exportCam.position.copy(sState.camera.position.clone().lerp(eState.camera.position, alpha));
              const sq = new THREE.Quaternion().setFromEuler(sState.camera.rotation);
              const eq = new THREE.Quaternion().setFromEuler(eState.camera.rotation);
              exportCam.rotation.setFromQuaternion(sq.slerp(eq, alpha));
              exportCam.updateMatrixWorld(true);
            }
          } else {
            // 1) Advance Time / Depth data cleanly
            if (isVolumeDepthReveal || isVolumeTimeReveal) {
              const curStepFloat = stepValues[f];
              const curIdx = Math.max(schedule.startIdx, Math.min(schedule.endIdx, Math.round(curStepFloat)));
              const revealFlip = isVolumeDepthReveal ? flipDepthZ : false;
              const [zLo, zHi] = computeVolumeDepthRevealZRange({
                depthLen: sweepLen,
                dStart: schedule.startIdx,
                dEnd: schedule.endIdx,
                stepIdx: curStepFloat,
                flipDepthZ: revealFlip,
              });
              const timeRatio = gState.shape.z / Math.max(1e-6, gState.shape.x);
              usePlotStore.getState().setZRange([zLo, zHi]);
              needsOverlayFlush = true;
              frameBeforeRender = () => {
                u.animateProg.value = 0;
                if (plotKind === "point-cloud") {
                  u.flatBounds.value.set(-pState.xRange[1], -pState.xRange[0], zLo, zHi);
                } else {
                  u.flatBounds.value.set(
                    -pState.xRange[1],
                    -pState.xRange[0],
                    (revealFlip ? -zHi : zLo) * timeRatio,
                    (revealFlip ? -zLo : zHi) * timeRatio
                  );
                }
              };
              if (isVolumeDepthReveal) {
                const startIdxForLbl = revealFlip ? schedule.startIdx : schedule.endIdx;
                const endIdxForLbl = revealFlip ? curIdx : schedule.endIdx - (curIdx - schedule.startIdx);
                const depthLbl = formatDepthSpanSubtitle(
                  sweepArr[startIdxForLbl] !== undefined ? Number(sweepArr[startIdxForLbl]) : undefined,
                  sweepArr[endIdxForLbl] !== undefined ? Number(sweepArr[endIdxForLbl]) : undefined,
                  sweepUnit,
                  sweepName,
                  curIdx
                );
                frameSubtitle = activeTimeContextLabel ? `${activeTimeContextLabel} · ${depthLbl}` : depthLbl;
              } else {
                frameSubtitle = formatStepSubtitle(
                  sweepArr[curIdx] !== undefined ? Number(sweepArr[curIdx]) : undefined,
                  sweepUnit,
                  sweepName,
                  true,
                  curIdx,
                  sweepCalendar
                );
              }
            } else if (useSweep && !sweepCaps.isStatic2DDerived && sweepLen >= 2) {
              const stepIdx = Math.round(stepValues[f]);
              const stepLbl = formatStepSubtitle(
                sweepArr[stepIdx] !== undefined ? Number(sweepArr[stepIdx]) : undefined,
                sweepUnit,
                sweepName,
                sweepIsTime,
                stepIdx,
                sweepCalendar
              );
              if (sweepIsCollapsed && sweepDimIdx >= 0) {
                if (lastFetchedCollapsedStep !== stepIdx) {
                  useImageExportStore.getState().setExportVideoProgress({
                    current: f,
                    total: totalFrames,
                    stage: zh ? `正在加载 ${stepLbl}…` : `Loading ${stepLbl}…`,
                    previewDataUrl: latestPreviewUrl,
                  });
                  const nextSlices: [number, number][] = Array.from({ length: rank }, (_, d) => {
                    const prev = prevNdSlices[d];
                    return prev ? [prev[0], prev[1]] : [0, fullShape[d] ?? 1];
                  });
                  nextSlices[sweepDimIdx] = [stepIdx, stepIdx + 1];
                  useZarrStore.getState().setNdSlices(nextSlices);
                  useZarrStore.getState().triggerSilentReFetch();
                  const ready = await waitSilentFetchDone(isCancelled, abortCtrl.signal);
                  if (!ready || isCancelled()) return;
                  lastFetchedCollapsedStep = stepIdx;
                  needsOverlayFlush = true;
                }
              } else {
                const prog = sweepLen > 1 ? stepIdx / (sweepLen - 1) : 0;
                frameBeforeRender = () => {
                  u.animateProg.value = prog;
                };
                u.animateProg.value = prog;
                setAnimProg(prog);
                needsOverlayFlush = true;
              }
              frameSubtitle = stepLbl;
              // Include fixed depth layer when animating multi-file time on Flat/Sphere
              if (sweepIsTime && cap.depthLen >= 2 && cap.isDepthActiveZ && !isVolLike) {
                const dArr = activeSlicedZArr.length > 0 ? activeSlicedZArr : (gState.dimArrays[zIdx] ?? []);
                const di = Math.max(0, Math.min(dArr.length - 1, Math.round(origAnimProg * (dArr.length - 1))));
                const dLbl = formatStepSubtitle(Number(dArr[di]), gState.dimUnits[zIdx] ?? "", gState.dimNames[zIdx] ?? "depth", false, di);
                frameSubtitle = `${frameSubtitle} · ${dLbl}`;
              }
            }

            // 2) Apply smooth view-adaptive cinematic camera trajectory AFTER data is ready!
            if (usesCameraMotion) {
              const pose = computeCinematicCameraPose({
                mode: effMode,
                viewKind,
                t: tCam,
                base: basePose,
                orbitDeg: ex.orbitDeg || 360,
                orbitReverse: ex.orbitDir,
              });
              applyCameraPoseToCamera(exportCam, pose, basePose);
            }
          }

          if (isCancelled()) return;

          // Flush 2 rAFs after store updates so React commits InstancedMesh stipple matrices before gl.render
          if (needsOverlayFlush) {
            await waitFrames(2);
            if (isCancelled()) return;
            const vecReady = await waitVectorOverlayReady(isCancelled, abortCtrl.signal);
            if (!vecReady || isCancelled()) return;
          } else if (usePlotStore.getState().showVectorOverlay) {
            const vecReady = await waitVectorOverlayReady(isCancelled, abortCtrl.signal);
            if (!vecReady || isCancelled()) return;
          }

          // 3) Capture crisp WebGPU frame with isolated exportCam (main camera NEVER mutated!)
          // Always use clearAlpha = 0 with RGB matching palette.bgColor so transparent pixels &
          // anti-aliased atmospheric halo composite seamlessly onto palette.bgColor with ZERO seams.
          const snap = await captureWebGPUFrame(
            gl,
            scene,
            exportCam,
            renderW,
            renderH,
            snapshotCanvasRef.current!,
            0,
            mp4Palette.bgColor,
            {
              beforeRender: frameBeforeRender,
              skipResizeIfMatch: f > 0,
              isCancelled,
            }
          );
          if (isCancelled()) return;

          // 4) Compose rock-steady locked-layout studio frame (100% invariant colorbar & framing!)
          const fig = computeStaticFigure(docWidth, docHeight, snap, exportCam, isFlatExport, {
            overrideSubtitle: frameSubtitle,
            forceOpaqueBackdrop: true,
            fixedSrcRect: isFlatExport && !disableFlatCarto ? lockedFlatSrcRect : null,
            lockLayout: true,
            disableCarto: disableFlatCarto,
            layoutMode: mp4LayoutMode,
          });
          if (isFlatExport && !disableFlatCarto && !lockedFlatSrcRect && fig.srcRect) {
            lockedFlatSrcRect = fig.srcRect;
          }

          drawFigureOnCanvas(compCtx, fig.layout, fig.palette, snap, fig.srcRect, fig.carto, fig.stops);

          // Crisp archival border around moving documentary Flat viewport
          if (disableFlatCarto) {
            compCtx.save();
            compCtx.strokeStyle = fig.palette.frameColor;
            compCtx.lineWidth = Math.max(1, fig.layout.scale * 1.1);
            compCtx.strokeRect(fig.layout.mapRect.x, fig.layout.mapRect.y, fig.layout.mapRect.w, fig.layout.mapRect.h);
            compCtx.restore();
          }

          // Update Studio Monitor preview thumbnail (<1ms fast JPEG)
          thumbCtx.drawImage(compositeCanvasRef.current!, 0, 0, thumbCanvasRef.current!.width, thumbCanvasRef.current!.height);
          latestPreviewUrl = thumbCanvasRef.current!.toDataURL("image/jpeg", 0.78);
          useImageExportStore.getState().setExportVideoProgress({
            current: f + 1,
            total: totalFrames,
            stage: frameSubtitle
              ? (zh ? `正在渲染 · ${frameSubtitle}` : `Rendering · ${frameSubtitle}`)
              : (zh ? "正在渲染动画帧…" : "Rendering animation frames…"),
            previewDataUrl: latestPreviewUrl,
          });

          const blob = await new Promise<Blob | null>((r) => compositeCanvasRef.current?.toBlob(r, "image/png"));
          if (isCancelled()) return;
          if (blob) {
            // Keep rendered PNG blobs so MediaRecorder fallback can still complete if ffmpeg.exec throws
            renderedBlobs.push(blob);
            if (ffmpegReady) {
              const fname = `frame${String(f).padStart(4, "0")}.png`;
              try {
                await activeFfmpeg.writeFile(fname, new Uint8Array(await blob.arrayBuffer()));
                writtenFiles.push(fname);
              } catch (writeErr) {
                console.warn("ffmpeg.wasm writeFile failed, switching to MediaRecorder fallback:", writeErr);
                ffmpegReady = false;
              }
            }
          }
        }

        if (isCancelled()) return;

        const outBaseName = buildExportFilename(
          gState.variable,
          plotKind,
          isFlatExport ? pState.destCRS : undefined,
          effMode,
          "png"
        ).replace(/\.png$/i, "");

        let encodedWithFfmpeg = false;
        if (ffmpegReady) {
          useImageExportStore.getState().setExportVideoProgress({
            current: totalFrames,
            total: totalFrames,
            stage: zh ? "正在封装 H.264 MP4…" : "Muxing H.264 MP4…",
            previewDataUrl: latestPreviewUrl,
          });
          muxingActive = true;
          try {
            const execCode = await activeFfmpeg.exec([
              "-framerate", `${fps}`,
              "-i", "frame%04d.png",
              "-c:v", "libx264",
              "-pix_fmt", "yuv420p",
              "-movflags", "+faststart",
              "-preset", ex.preview ? "ultrafast" : "fast",
              "-crf", `${ex.preview ? 24 : 18}`,
              "output.mp4",
            ]);
            if (isCancelled()) return;
            if (execCode !== 0) throw new Error(`ffmpeg exited with code ${execCode}`);
            const videoData = await activeFfmpeg.readFile("output.mp4");
            if (isCancelled()) return;
            const videoUrl = URL.createObjectURL(new Blob([videoData as any], { type: "video/mp4" }));
            const link = document.createElement("a");
            link.download = `${outBaseName}.mp4`;
            link.href = videoUrl;
            link.click();
            setTimeout(() => URL.revokeObjectURL(videoUrl), 10000);
            showToast(zh ? `已导出 MP4 动画（${totalFrames} 帧）` : `Exported MP4 (${totalFrames} frames)`, "success");
            encodedWithFfmpeg = true;
            animExportSucceeded = true;
          } catch (execErr) {
            if (isCancelled()) return;
            console.warn("ffmpeg.wasm muxing failed, falling back to browser MediaRecorder:", execErr);
            try {
              activeFfmpeg.terminate();
            } catch {}
            ffmpegRef.current = new FFmpeg();
            activeFfmpeg = ffmpegRef.current;
          } finally {
            muxingActive = false;
          }
        }
        if (!encodedWithFfmpeg && !isCancelled() && renderedBlobs.length > 0 && typeof MediaRecorder !== "undefined") {
          // Offline / error fallback via Chromium MediaRecorder
          useImageExportStore.getState().setExportVideoProgress({
            current: totalFrames,
            total: totalFrames,
            stage: zh ? "离线封装视频中…" : "Encoding Video Offline…",
            previewDataUrl: latestPreviewUrl,
          });
          const mime = ["video/mp4", "video/webm;codecs=vp9", "video/webm"].find((m) =>
            MediaRecorder.isTypeSupported(m)
          );
          if (!mime) throw new Error("No supported video encoder available");
          const stream = compositeCanvasRef.current!.captureStream(fps);
          const chunks: BlobPart[] = [];
          try {
            const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
            rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
            const doneP = new Promise<void>((res) => { rec.onstop = () => res(); });
            rec.start();
            const frameMs = Math.max(40, Math.round(1000 / fps));
            for (const b of renderedBlobs) {
              if (isCancelled()) break;
              const bmp = await createImageBitmap(b);
              compCtx.drawImage(bmp, 0, 0, docWidth, docHeight);
              bmp.close();
              await new Promise((r) => setTimeout(r, frameMs));
            }
            if (rec.state !== "inactive") {
              rec.stop();
            }
            await doneP;
          } finally {
            for (const track of stream.getTracks()) {
              try {
                track.stop();
              } catch {}
            }
          }
          if (isCancelled()) return;
          const ext = mime.includes("mp4") ? "mp4" : "webm";
          const url = URL.createObjectURL(new Blob(chunks, { type: mime }));
          const a = document.createElement("a");
          a.download = `${outBaseName}.${ext}`;
          a.href = url;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 10000);
          showToast(zh ? `已离线导出动画 (${ext.toUpperCase()})` : `Exported animation (${ext.toUpperCase()})`, "success");
          animExportSucceeded = true;
        } else if (!encodedWithFfmpeg && !isCancelled()) {
          throw new Error("No supported video encoder available");
        }
      }

      runAnimationExport()
        .catch((err) => {
          if (isCancelled()) return;
          console.error("Animation export failed:", err);
          showToast(
            zh ? `动画导出失败：${err instanceof Error ? err.message : String(err)}` : `Animation failed: ${err}`,
            "warn"
          );
        })
        .finally(async () => {
          const wasCancelled = isCancelled();
          unsubCancel();
          if (activeFfmpeg.loaded) {
            for (const f of ["output.mp4", ...writtenFiles]) {
              try { await activeFfmpeg.deleteFile(f); } catch {}
            }
          }
          u.flatBounds.value.copy(origFlatBounds);
          if (origKeyFrameVizSnapshot) {
            usePlotStore.setState(origKeyFrameVizSnapshot);
          }
          usePlotStore.getState().setZRange(origZRange);
          if (sweepIsCollapsed) {
            useZarrStore.getState().setNdSlices(prevNdSlices);
            useZarrStore.getState().triggerSilentReFetch();
            await waitSilentFetchDone(undefined, undefined, 8000);
          } else if (useSweep) {
            u.animateProg.value = isVolLike ? 0 : origAnimProg;
            setAnimProg(origAnimProg);
          }
          setStatus(null);
          setProgress(0);
          // Restore scene overlays, controls, quality, and WebGPU swapchain WHILE the
          // opaque Studio Veil is still covering the viewport (eliminates exit flash!).
          useImageExportStore.setState({
            hideAxis: prevHideAxis,
            hideAxisControls: false,
            exportAxisColor: null,
          });
          if (liveControls) liveControls.enabled = origControlsEnabled;
          setQuality(origQuality);
          gl.setClearColor(origClearColor, origClearAlpha);
          gl.setPixelRatio(origDpr);
          gl.setSize(origSize.x, origSize.y, false);
          try {
            camera.updateMatrixWorld(true);
            gl.render(scene, camera);
          } catch {}
          invalidate();
          await waitReactFlush();
          try {
            camera.updateMatrixWorld(true);
            gl.render(scene, camera);
          } catch {}
          useImageExportStore.setState({
            isExportingVideo: false,
            exportVideoProgress: null,
            frozenBackdropUrl: null,
          });
          isExportingRef.current = false;
          if (wasCancelled) {
            showToast(zh ? "已取消 MP4 导出" : "MP4 export cancelled", "info");
          } else if (animExportSucceeded) {
            notifyStarPromptMilestone("export");
          }
        });
      return;
    }
  }, [exportImg]);

  // ---- UNIFIED STUDIO PUBLICATION VECTOR SVG EXPORT ---- //
  const exportSvgReq = useImageExportStore((s) => s.exportSvgReq);
  const prevSvgReqRef = useRef(exportSvgReq);
  useEffect(() => {
    if (exportSvgReq === prevSvgReqRef.current) return;
    prevSvgReqRef.current = exportSvgReq;
    if (isExportingRef.current || isAnyExportActive()) return;
    isExportingRef.current = true;
    setStaticExporting(true);

    const liveControls = (camera as any)?.userData?.controls;
    const origControlsEnabled = liveControls ? Boolean(liveControls.enabled) : true;
    if (liveControls) liveControls.enabled = false;

    (async () => {
      const zh = useLanguageStore.getState().language === "zh";
      let svgExportSucceeded = false;
      const ex = useImageExportStore.getState();
      const prevHideAxis = ex.hideAxis;
      const pState = usePlotStore.getState();
      const origQuality = pState.quality;
      const gState = useGlobalStore.getState();
      const plotKind: ExportPlotKind = (pState.plotType as ExportPlotKind) || "flat";
      const isFlatExport = plotKind === "flat";
      const origSize = gl.getSize(new THREE.Vector2());
      const origDpr = gl.getPixelRatio();
      const origClearColor = new THREE.Color();
      gl.getClearColor(origClearColor);
      const origClearAlpha = gl.getClearAlpha();
      const keep3DAxisSvg = !isFlatExport && plotKind !== "sphere" && ex.includeAxis;
      const svgPalette = getExportPalette(ex.backdrop);
      const exportInkSvg = svgPalette.axisColor;
      if (!snapshotCanvasRef.current) snapshotCanvasRef.current = document.createElement("canvas");

      try {
        setQuality(1000);
        useImageExportStore.setState({
          hideAxis: keep3DAxisSvg ? false : true,
          hideAxisControls: true,
          exportAxisColor: keep3DAxisSvg ? exportInkSvg : null,
        });
        await waitReactFlush();
        const { docWidth, docHeight } = computeTargetDimensions(
          origSize.x || gl.domElement.clientWidth || 1280,
          origSize.y || gl.domElement.clientHeight || 800,
          plotKind,
          gState.shape
        );
        const exportCam = createIsolatedExportCamera(camera, plotKind, docWidth, docHeight, gState.shape);
        if (!isFlatExport) {
          const { zIdx } = getAxisIndices();
          const baseTarget = liveControls?.target?.clone?.() ?? new THREE.Vector3(0, 0, 0);
          const staticPose: BaseCameraPose = {
            position: exportCam.position.clone(),
            target: baseTarget,
            up: exportCam.up.clone(),
            isOrtho: Boolean((exportCam as THREE.OrthographicCamera).isOrthographicCamera),
            baseZoom: (exportCam as THREE.OrthographicCamera).zoom || 1,
          };
          applyTightExportFraming({
            exportCam,
            basePose: staticPose,
            viewKind: normalizeCameraViewKind(pState.plotType),
            mode: "time",
            boxHalfExtents: compute3DExportBoxHalfExtents(plotKind, gState, zIdx, keep3DAxisSvg),
            aspect: docWidth / Math.max(1, docHeight),
            targetFill: 0.84,
          });
        }

        const clearColorHexSvg = svgPalette.backdrop !== "transparent" ? svgPalette.bgColor : undefined;
        const snap = await captureWebGPUFrame(
          gl,
          scene,
          exportCam,
          docWidth,
          docHeight,
          snapshotCanvasRef.current!,
          0,
          clearColorHexSvg
        );

        const { layout, palette, srcRect, carto, stops, filename } = computeStaticFigure(
          docWidth,
          docHeight,
          snap,
          exportCam,
          isFlatExport,
          { layoutMode: "compact" }
        );

        let imgUrl: string;
        if (srcRect) {
          const tmp = document.createElement("canvas");
          tmp.width = srcRect.w;
          tmp.height = srcRect.h;
          const tctx = tmp.getContext("2d");
          if (tctx) {
            tctx.drawImage(snap, srcRect.x, srcRect.y, srcRect.w, srcRect.h, 0, 0, srcRect.w, srcRect.h);
            imgUrl = tmp.toDataURL("image/png");
          } else {
            imgUrl = snap.toDataURL("image/png");
          }
        } else {
          imgUrl = snap.toDataURL("image/png");
        }

        const svg = buildFigureSvg(layout, palette, imgUrl, carto, stops);
        const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
        const a = document.createElement("a");
        a.download = filename("svg");
        a.href = url;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        showToast(zh ? "已导出矢量 SVG" : "Exported SVG", "success");
        svgExportSucceeded = true;
      } catch (err) {
        console.error("SVG export failed:", err);
        showToast(zh ? "SVG 导出失败" : "SVG export failed", "warn");
      } finally {
        if (liveControls) liveControls.enabled = origControlsEnabled;
        gl.setClearColor(origClearColor, origClearAlpha);
        gl.setPixelRatio(origDpr);
        gl.setSize(origSize.x, origSize.y, false);
        setQuality(origQuality);
        useImageExportStore.setState({ hideAxis: prevHideAxis, hideAxisControls: false, exportAxisColor: null });
        invalidate();
        setStaticExporting(false);
        isExportingRef.current = false;
        if (svgExportSucceeded) notifyStarPromptMilestone("export");
      }
    })();
  }, [exportSvgReq]);

  // ---- HIGH-DPI PDF EXPORT ---- //
  const exportPdfReq = useImageExportStore((s) => s.exportPdfReq);
  const prevPdfReqRef = useRef(exportPdfReq);
  useEffect(() => {
    if (exportPdfReq === prevPdfReqRef.current) return;
    prevPdfReqRef.current = exportPdfReq;
    if (isExportingRef.current || isAnyExportActive()) return;
    isExportingRef.current = true;
    setStaticExporting(true);

    const liveControls = (camera as any)?.userData?.controls;
    const origControlsEnabled = liveControls ? Boolean(liveControls.enabled) : true;
    if (liveControls) liveControls.enabled = false;

    (async () => {
      const zh = useLanguageStore.getState().language === "zh";
      let pdfExportSucceeded = false;
      const ex = useImageExportStore.getState();
      const prevHideAxis = ex.hideAxis;
      const pState = usePlotStore.getState();
      const origQuality = pState.quality;
      const gState = useGlobalStore.getState();
      const plotKind: ExportPlotKind = (pState.plotType as ExportPlotKind) || "flat";
      const isFlatExport = plotKind === "flat";
      const origSize = gl.getSize(new THREE.Vector2());
      const origDpr = gl.getPixelRatio();
      const origClearColor = new THREE.Color();
      gl.getClearColor(origClearColor);
      const origClearAlpha = gl.getClearAlpha();
      const keep3DAxisPdf = !isFlatExport && plotKind !== "sphere" && ex.includeAxis;
      const effBackdropPdf = ex.backdrop === "transparent" ? "paper" : ex.backdrop;
      const pdfPalette = getExportPalette(effBackdropPdf);
      if (!snapshotCanvasRef.current) snapshotCanvasRef.current = document.createElement("canvas");

      try {
        setQuality(1000);
        useImageExportStore.setState({
          hideAxis: keep3DAxisPdf ? false : true,
          hideAxisControls: true,
          exportAxisColor: keep3DAxisPdf ? pdfPalette.axisColor : null,
        });
        await waitReactFlush();
        const { docWidth, docHeight } = computeTargetDimensions(
          origSize.x || gl.domElement.clientWidth || 1280,
          origSize.y || gl.domElement.clientHeight || 800,
          plotKind,
          gState.shape
        );
        const exportCam = createIsolatedExportCamera(camera, plotKind, docWidth, docHeight, gState.shape);
        if (!isFlatExport) {
          const { zIdx } = getAxisIndices();
          const baseTarget = liveControls?.target?.clone?.() ?? new THREE.Vector3(0, 0, 0);
          const staticPose: BaseCameraPose = {
            position: exportCam.position.clone(),
            target: baseTarget,
            up: exportCam.up.clone(),
            isOrtho: Boolean((exportCam as THREE.OrthographicCamera).isOrthographicCamera),
            baseZoom: (exportCam as THREE.OrthographicCamera).zoom || 1,
          };
          applyTightExportFraming({
            exportCam,
            basePose: staticPose,
            viewKind: normalizeCameraViewKind(pState.plotType),
            mode: "time",
            boxHalfExtents: compute3DExportBoxHalfExtents(plotKind, gState, zIdx, keep3DAxisPdf),
            aspect: docWidth / Math.max(1, docHeight),
            targetFill: 0.84,
          });
        }

        const snap = await captureWebGPUFrame(
          gl,
          scene,
          exportCam,
          docWidth,
          docHeight,
          snapshotCanvasRef.current!,
          0,
          pdfPalette.bgColor
        );

        const { layout, palette, srcRect, carto, stops, filename } = computeStaticFigure(
          docWidth,
          docHeight,
          snap,
          exportCam,
          isFlatExport,
          { forceOpaqueBackdrop: true, layoutMode: "compact" }
        );
        const outCanvas = document.createElement("canvas");
        outCanvas.width = docWidth;
        outCanvas.height = docHeight;
        const ctx = outCanvas.getContext("2d");
        if (ctx) {
          drawFigureOnCanvas(ctx, layout, palette, snap, srcRect, carto, stops);
          const jpegDataUrl = outCanvas.toDataURL("image/jpeg", 0.94);
          const commaIdx = jpegDataUrl.indexOf(",");
          const bin = atob(commaIdx >= 0 ? jpegDataUrl.slice(commaIdx + 1) : jpegDataUrl);
          const jpegBytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) jpegBytes[i] = bin.charCodeAt(i);
          const pdfBytes = buildPdfFromJpeg(
            jpegBytes,
            outCanvas.width,
            outCanvas.height,
            layout.title?.text || gState.variable || "Pelagic"
          );
          const pdfBlob = new Blob(
            [pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength) as ArrayBuffer],
            { type: "application/pdf" }
          );
          const pdfUrl = URL.createObjectURL(pdfBlob);
          const a = document.createElement("a");
          a.download = filename("png").replace(/\.png$/i, ".pdf");
          a.href = pdfUrl;
          a.click();
          setTimeout(() => URL.revokeObjectURL(pdfUrl), 10000);
          showToast(zh ? "已导出高清 PDF" : "Exported PDF", "success");
          pdfExportSucceeded = true;
        } else {
          showToast(zh ? "PDF 导出失败" : "PDF export failed", "warn");
        }
      } catch (err) {
        console.error("PDF export failed:", err);
        showToast(zh ? "PDF 导出失败" : "PDF export failed", "warn");
      } finally {
        if (liveControls) liveControls.enabled = origControlsEnabled;
        gl.setClearColor(origClearColor, origClearAlpha);
        gl.setPixelRatio(origDpr);
        gl.setSize(origSize.x, origSize.y, false);
        setQuality(origQuality);
        useImageExportStore.setState({ hideAxis: prevHideAxis, hideAxisControls: false, exportAxisColor: null });
        invalidate();
        setStaticExporting(false);
        isExportingRef.current = false;
        if (pdfExportSucceeded) notifyStarPromptMilestone("export");
      }
    })();
  }, [exportPdfReq]);

  return null;
};

export default ExportCanvas;
