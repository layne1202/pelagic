"use client";

import React, { useEffect, useRef } from "react";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useImageExportStore, type AnimMode } from "@/stores/ImageExportStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useThree } from "@react-three/fiber";
import * as THREE from "three";
import { useShallow } from "zustand/shallow";
import { lerp } from "three/src/math/MathUtils.js";
import { FFmpeg } from "@ffmpeg/ffmpeg";
import { deg2rad } from "@/lib/helpers";
import { getValueScales } from "@/hooks";
import { getAxisIndices } from "@/hooks/useAxisIndices";
import { Num2String, getDisplayUnitOpts } from "@/components/elements/colorbarUtils";
import { decodeCFTime } from "@/lib/oceanAnalytics";
import { BASIN_BY_ID } from "@/lib/oceanBasins";
import { useLanguageStore } from "@/lib/i18n";
import { detectPresetId } from "@/data/geo/projectionPresets";
import { applyDisplayUnitConversion, formatDisplayUnit } from "@/lib/unitConversion";
import { detectVolumeAxisLayout, getToolSeriesCapabilities } from "@/lib/axisOrientation";
import * as u from "@/gpu/tsl/utils/uniforms";
import {
  autoCropOpaqueBounds,
  beautifyScientificText,
  buildExportFilename,
  buildFigureSvg,
  buildProjectedCartography,
  computeFigureLayout,
  drawFigureOnCanvas,
  extractColormapStops,
  getExportPalette,
  type ColorbarLocation,
  type ExportPlotKind,
  type ProjectedCartography,
  type Rect,
} from "@/lib/figureExport";
import { composeMultiPanelCanvas, downloadCanvasAsPdf, type MultiPanelFrame } from "@/lib/pdfExport";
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
};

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

  let subtitle = overrideSubtitle !== undefined ? overrideSubtitle : (ex.subtitle?.trim() || "");
  if (!subtitle) {
    const parts: string[] = [];
    // Active temporal mode label
    if (p.temporalMode !== "raw") {
      parts.push(
        a.analysisInfo?.operation ||
          (zh ? (TEMPORAL_ZH[p.temporalMode] ?? p.temporalMode) : (TEMPORAL_EN[p.temporalMode] ?? p.temporalMode))
      );
    }
    // Active slice date / month / depth (skip single-layer depth stamp when showing full 3D Volume!)
    const zArr = g.dimArrays[zIdx];
    const zUnit = g.dimUnits[zIdx] ?? "";
    const isVolView = p.plotType === "volume" || p.plotType === "point-cloud";
    if (p.temporalMode === "climatology" && !isVolView) {
      const mIdx = Math.max(0, Math.min(11, Math.round(p.animProg * 11)));
      parts.push(zh ? MONTH_ZH[mIdx] : MONTH_EN[mIdx]);
    } else if (
      !g.isFlat &&
      !isVolView &&
      zArr &&
      zArr.length > 1 &&
      !["annual", "djf", "mam", "jja", "son", "trend"].includes(p.temporalMode)
    ) {
      const zi = Math.max(0, Math.min(zArr.length - 1, Math.round(p.animProg * (zArr.length - 1))));
      const zv = zArr[zi];
      const isTime = zUnit.toLowerCase().includes("since");
      const cf = isTime ? decodeCFTime([zv], zUnit)?.[0]?.label : undefined;
      if (cf) parts.push(cf);
      else parts.push(`${g.dimNames[zIdx] ?? "Level"} ${Number.isInteger(zv) ? zv : Number(zv).toFixed(1)}${zUnit ? ` ${beautifyScientificText(zUnit)}` : ""}`);
    } else if (isVolView && zArr && zArr.length > 1 && p.temporalMode === "raw") {
      const d0 = Number(zArr[0]);
      const d1 = Number(zArr[zArr.length - 1]);
      if (Number.isFinite(d0) && Number.isFinite(d1)) {
        const isTime = zUnit.toLowerCase().includes("since");
        if (isTime) {
          const c0 = decodeCFTime([d0], zUnit)?.[0]?.label;
          const c1 = decodeCFTime([d1], zUnit)?.[0]?.label;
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
      const sl = ndSlices?.[tIdxGlobal];
      const ti = Array.isArray(sl) ? (sl[0] ?? 0) : typeof sl === "number" ? sl : 0;
      const tv = tArr?.[ti];
      const tLbl = tv !== undefined ? decodeCFTime([tv], tUnit)?.[0]?.label : undefined;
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
  clearColorHex?: string
): Promise<HTMLCanvasElement> {
  if (snapCanvas.width !== docWidth || snapCanvas.height !== docHeight) {
    snapCanvas.width = docWidth;
    snapCanvas.height = docHeight;
  }
  const snapCtx = snapCanvas.getContext("2d")!;

  const renderOnceInRaf = () =>
    new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        if (clearColorHex) {
          gl.setClearColor(new THREE.Color(clearColorHex), clearAlpha);
        } else {
          gl.setClearAlpha(clearAlpha);
        }
        gl.setPixelRatio(1);
        gl.setSize(docWidth, docHeight, false);
        exportCamera.updateMatrixWorld(true);
        gl.render(scene, exportCamera);
        snapCtx.clearRect(0, 0, docWidth, docHeight);
        snapCtx.drawImage(gl.domElement, 0, 0, docWidth, docHeight);
        resolve();
      });
    });

  // First rAF renders & captures; retry up to 2 extra frames if WebGPU swapchain had just resized
  for (let attempt = 0; attempt < 3; attempt++) {
    await renderOnceInRaf();
    if (clearAlpha >= 0.99 || autoCropOpaqueBounds(snapCanvas, 2, 0)) {
      break;
    }
  }
  return snapCanvas;
}

function buildCartoForFlat(mapRect: Rect, scale: number): ProjectedCartography {
  const ex = useImageExportStore.getState();
  const p = usePlotStore.getState();
  const g = useGlobalStore.getState();
  const { xIdx, yIdx } = getAxisIndices();
  const xArr = g.axisDimArrays[xIdx] ?? g.axisDimArrays[g.axisDimArrays.length - 1];
  const yArr = g.axisDimArrays[yIdx] ?? g.axisDimArrays[g.axisDimArrays.length - 2];
  const xMin = xArr?.length ? Math.min(Number(xArr[0]), Number(xArr[xArr.length - 1])) : -180;
  const xMax = xArr?.length ? Math.max(Number(xArr[0]), Number(xArr[xArr.length - 1])) : 180;
  const yMin = yArr?.length ? Math.min(Number(yArr[0]), Number(yArr[yArr.length - 1])) : -90;
  const yMax = yArr?.length ? Math.max(Number(yArr[0]), Number(yArr[yArr.length - 1])) : 90;

  return buildProjectedCartography({
    destCRS: p.destCRS,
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
  });
}

function computeStaticFigure(
  docWidth: number,
  docHeight: number,
  snapCanvas: HTMLCanvasElement,
  exportCamera: THREE.Camera,
  isFlatExport: boolean,
  opts?: { overrideSubtitle?: string; forceOpaqueBackdrop?: boolean; fixedSrcRect?: Rect | null }
) {
  const ex = useImageExportStore.getState();
  const p = usePlotStore.getState();
  const g = useGlobalStore.getState();
  const cm = useColormapStore.getState();
  const effBackdrop = opts?.forceOpaqueBackdrop && ex.backdrop === "transparent" ? "paper" : ex.backdrop;
  const palette = getExportPalette(effBackdrop);
  const { title, subtitle, cbarTitle, fileTag } = resolveSmartHeaderText(opts?.overrideSubtitle);
  const { dispMin, dispMax } = getDisplayedColorRange();
  const plotKind: ExportPlotKind = (p.plotType as ExportPlotKind) || "flat";
  const isProjected = isFlatExport && Boolean(p.destCRS);
  const presetId = isProjected ? detectPresetId(p.destCRS) : null;
  const isPolar = Boolean(presetId && (presetId.startsWith("laea_") || presetId.startsWith("stere_")));
  const stops = extractColormapStops(cm.colormap?.source?.data?.data as Uint8Array | undefined, 33);

  const glW = snapCanvas.width;
  const glH = snapCanvas.height;
  let srcRect: Rect | null = opts?.fixedSrcRect ?? null;
  let srcAspect = glW / Math.max(1, glH);

  if (srcRect) {
    srcAspect = srcRect.w / Math.max(1, srcRect.h);
  } else if (isFlatExport) {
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
    includeAxis: isFlatExport && ex.includeAxis,
    includeGraticule: isFlatExport && ex.includeGraticule,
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
  });

  const carto = isFlatExport ? buildCartoForFlat(layout.mapRect, layout.scale) : null;
  const filename = (ext: "png" | "svg") =>
    buildExportFilename(g.variable, plotKind, isFlatExport ? p.destCRS : undefined, fileTag, ext);

  return { layout, palette, srcRect, carto, stops, filename };
}

function waitSilentFetchDone(): Promise<void> {
  return new Promise<void>((resolve) => {
    const startedAt = Date.now();
    let sawFetching = false;
    const check = () => {
      const busy = useZarrStore.getState().isSilentFetching;
      if (busy) sawFetching = true;
      if ((sawFetching && !busy) || Date.now() - startedAt > 12000 || (!sawFetching && Date.now() - startedAt > 260)) {
        resolve();
        return;
      }
      setTimeout(check, 24);
    };
    setTimeout(check, 16);
  });
}

function formatStepSubtitle(val: number | undefined, unit: string, name: string, isTime: boolean, idx: number): string {
  if (val === undefined || !Number.isFinite(val)) return `${name} #${idx + 1}`;
  if (isTime && unit.toLowerCase().includes("since")) {
    const cf = decodeCFTime([val], unit)?.[0]?.label;
    if (cf) return cf;
  }
  const cleanU = beautifyScientificText(unit);
  const numStr = Math.abs(val) >= 100 ? val.toFixed(0) : Number.isInteger(val) ? String(val) : val.toFixed(1);
  return `${name} ${numStr}${cleanU ? ` ${cleanU}` : ""}`;
}

const ExportCanvas = ({ show }: { show: boolean }) => {
  const {
    exportImg,
    enableExport,
    animate,
    exportOnLoad,
  } = useImageExportStore(
    useShallow((s) => ({
      exportImg: s.exportImg,
      enableExport: s.enableExport,
      animate: s.animate,
      exportOnLoad: s.exportOnLoad,
    }))
  );
  const { setAnimProg, setQuality } = usePlotStore.getState();
  const { setStatus, setProgress } = useGlobalStore.getState();
  const { gl, scene, camera, invalidate } = useThree();
  const compositeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const snapshotCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const ffmpegRef = useRef(new FFmpeg());
  const isExportingRef = useRef(false);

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
    if (isExportingRef.current) return;
    isExportingRef.current = true;

    const ex = useImageExportStore.getState();
    const pState = usePlotStore.getState();
    const gState = useGlobalStore.getState();
    const zState = useZarrStore.getState();
    const origQuality = pState.quality;
    const origAnimProg = pState.animProg;
    const origDpr = gl.getPixelRatio();
    const origSize = gl.getSize(new THREE.Vector2());
    const origClearColor = new THREE.Color();
    gl.getClearColor(origClearColor);
    const origClearAlpha = gl.getClearAlpha();
    const prevHideAxis = ex.hideAxis;
    const prevNdSlices: [number, number][] = zState.ndSlices.map((sl) =>
      Array.isArray(sl) ? [sl[0], sl[1]] : [0, 1]
    );

    const plotKind: ExportPlotKind = (pState.plotType as ExportPlotKind) || "flat";
    const isFlatExport = plotKind === "flat";
    const keep3DAxis = !isFlatExport && plotKind !== "sphere" && ex.includeAxis;
    const exportInk = getExportPalette(ex.backdrop === "transparent" && animate ? "paper" : ex.backdrop).axisColor;

    if (!compositeCanvasRef.current) compositeCanvasRef.current = document.createElement("canvas");
    if (!snapshotCanvasRef.current) snapshotCanvasRef.current = document.createElement("canvas");

    const restoreRenderer = () => {
      useImageExportStore.setState({
        hideAxis: prevHideAxis,
        hideAxisControls: false,
        exportAxisColor: null,
      });
      gl.setClearColor(origClearColor, origClearAlpha);
      gl.setPixelRatio(origDpr);
      gl.setSize(origSize.x, origSize.y, false);
      setQuality(origQuality);
      invalidate();
      isExportingRef.current = false;
    };

    if (animate) {
      // ---- REBUILT ONE-CLICK STUDIO MP4 ANIMATION ENGINE ---- //
      usePlotStore.setState({ animate: false, playingCollapsedDim: null });
      const zh = useLanguageStore.getState().language === "zh";
      const docWidth = ex.animResolution === "1080p" ? 1920 : 1280;
      const docHeight = ex.animResolution === "1080p" ? 1080 : 720;
      compositeCanvasRef.current.width = docWidth;
      compositeCanvasRef.current.height = docHeight;

      const { zIdx } = getAxisIndices();
      const cap = getToolSeriesCapabilities({
        dataShape: gState.dataShape,
        dimNames: gState.dimNames,
        dimUnits: gState.dimUnits,
        zIdx,
        zMeta: gState.zMeta,
        variable: gState.variable,
        multiFileInfo: pState.multiFileInfo,
      });
      const canOrbit = plotKind === "sphere" || plotKind === "volume" || plotKind === "point-cloud";
      const effMode: Exclude<AnimMode, "auto"> = (() => {
        if (ex.animMode === "time" && cap.hasTimeSeries) return "time";
        if (ex.animMode === "depth" && cap.hasDepthProfile) return "depth";
        if (ex.animMode === "orbit" && canOrbit) return "orbit";
        if (ex.animMode === "orbit_sweep" && canOrbit && (cap.hasTimeSeries || cap.hasDepthProfile)) return "orbit_sweep";
        if (cap.hasTimeSeries) return "time";
        if (cap.hasDepthProfile) return "depth";
        return canOrbit ? "orbit" : "time";
      })();

      const useSweep = effMode === "time" || effMode === "depth" || effMode === "orbit_sweep";
      const sweepIsTime = effMode === "time" || (effMode === "orbit_sweep" && cap.hasTimeSeries);
      const sweepDimIdx = sweepIsTime ? cap.timeDimIdx : cap.depthDimIdx;
      const sweepLen = sweepIsTime ? cap.timeLen : cap.depthLen;
      const sweepIsCollapsed =
        useSweep &&
        sweepDimIdx >= 0 &&
        ((sweepIsTime && !cap.isTimeActiveZ) || (!sweepIsTime && !cap.isDepthActiveZ) || (sweepIsTime && Boolean(pState.multiFileInfo && pState.multiFileInfo.fileCount > 1)));
      const useOrbit = (effMode === "orbit" || effMode === "orbit_sweep") && canOrbit;

      const fps = Math.max(2, Math.min(30, ex.frameRate || 8));
      const { keyFrames } = ex;
      const keyFrameList = keyFrames && keyFrames.size >= 2 ? Array.from(keyFrames.keys()).sort((a, b) => a - b) : null;

      // Build ordered frame indices (automatically stride huge 1000+ step datasets to <= 160 frames so MP4 builds quickly!)
      let stepIndices: number[] = [];
      if (keyFrameList) {
        const kfTotal = Math.max(2, Math.min(240, ex.frames || 48));
        stepIndices = Array.from({ length: kfTotal }, (_, i) => i);
      } else if (useSweep && sweepLen >= 2) {
        const maxSteps = Math.min(160, sweepLen);
        const rawSteps = Array.from({ length: maxSteps }, (_, i) =>
          maxSteps === sweepLen ? i : Math.round((i / Math.max(1, maxSteps - 1)) * (sweepLen - 1))
        );
        // Deduplicate in case rounding repeated an index
        stepIndices = rawSteps.filter((v, i) => i === 0 || v !== rawSteps[i - 1]);
        if (ex.pingpong && stepIndices.length > 2) {
          stepIndices = [...stepIndices, ...stepIndices.slice(1, -1).reverse()];
        }
      } else {
        const nOrbit = Math.max(24, Math.min(180, ex.frames > 12 ? ex.frames : fps * 4));
        stepIndices = Array.from({ length: nOrbit }, (_, i) => i);
      }
      const totalFrames = Math.max(2, stepIndices.length);

      const meta = (gState.zMeta as any[])?.find((m) => m?.name === gState.variable);
      const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
      const rank = Math.max(fullShape.length, gState.dimNames.length, prevNdSlices.length);

      const exportCam = createIsolatedExportCamera(camera, plotKind, docWidth, docHeight, gState.shape);
      const basePos = exportCam.position.clone();
      const baseRadius = Math.hypot(basePos.x, basePos.z);
      const baseAngle = Math.atan2(basePos.x, basePos.z);

      const writtenFiles: string[] = [];
      const ffmpeg = ffmpegRef.current;

      async function runAnimationExport() {
        setQuality(ex.preview ? 180 : 600);
        useImageExportStore.setState({
          hideAxis: keep3DAxis ? false : true,
          hideAxisControls: true,
          exportAxisColor: keep3DAxis ? exportInk : null,
        });

        setStatus(zh ? "加载视频编码引擎…" : "Loading Video Encoder…");
        setProgress(2);
        let ffmpegReady = false;
        try {
          if (!ffmpeg.loaded) await ffmpeg.load();
          ffmpegReady = true;
        } catch (loadErr) {
          console.warn("ffmpeg.wasm unavailable, falling back to browser MediaRecorder:", loadErr);
        }

        const compCtx = compositeCanvasRef.current!.getContext("2d")!;
        const sweepArr = sweepDimIdx >= 0 ? (gState.dimArrays[sweepDimIdx] ?? []) : [];
        const sweepUnit = sweepDimIdx >= 0 ? (gState.dimUnits[sweepDimIdx] ?? "") : "";
        const sweepName = sweepDimIdx >= 0 ? (gState.dimNames[sweepDimIdx] ?? (sweepIsTime ? "Time" : "Depth")) : "";

        // Lock consistent crop box from Frame 0 on non-orbiting 3D scenes so video NEVER jitters!
        let lockedSrcRect: Rect | null = null;
        const renderedBlobs: Blob[] = [];

        let keyFrameIdx = 0;
        for (let f = 0; f < totalFrames; f++) {
          const pct = Math.min(82, Math.round(((f + 1) / totalFrames) * 80) + 2);
          setStatus(zh ? `渲染动画帧 (${f + 1}/${totalFrames})` : `Rendering Frame ${f + 1}/${totalFrames}`);
          setProgress(pct);

          let frameSubtitle: string | undefined;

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
              exportCam.position.copy(sState.camera.position.clone().lerp(eState.camera.position, alpha));
              const sq = new THREE.Quaternion().setFromEuler(sState.camera.rotation);
              const eq = new THREE.Quaternion().setFromEuler(eState.camera.rotation);
              exportCam.rotation.setFromQuaternion(sq.slerp(eq, alpha));
              exportCam.updateMatrixWorld(true);
            }
          } else {
            // 1) Advance Time / Depth step cleanly
            if (useSweep && sweepLen >= 2) {
              const stepIdx = stepIndices[f];
              if (sweepIsCollapsed && sweepDimIdx >= 0) {
                const nextSlices: [number, number][] = Array.from({ length: rank }, (_, d) => {
                  const prev = prevNdSlices[d];
                  return prev ? [prev[0], prev[1]] : [0, fullShape[d] ?? 1];
                });
                nextSlices[sweepDimIdx] = [stepIdx, stepIdx + 1];
                useZarrStore.getState().setNdSlices(nextSlices);
                useZarrStore.getState().triggerSilentReFetch();
                await waitSilentFetchDone();
              } else {
                const prog = sweepLen > 1 ? stepIdx / (sweepLen - 1) : 0;
                u.animateProg.value = prog;
                setAnimProg(prog);
              }
              frameSubtitle = formatStepSubtitle(
                sweepArr[stepIdx] !== undefined ? Number(sweepArr[stepIdx]) : undefined,
                sweepUnit,
                sweepName,
                sweepIsTime,
                stepIdx
              );
              // Include fixed depth layer when animating multi-file time on Flat/Sphere
              if (sweepIsTime && cap.depthLen >= 2 && cap.isDepthActiveZ && !canOrbit) {
                const dArr = gState.dimArrays[zIdx] ?? [];
                const di = Math.max(0, Math.min(dArr.length - 1, Math.round(origAnimProg * (dArr.length - 1))));
                const dLbl = formatStepSubtitle(Number(dArr[di]), gState.dimUnits[zIdx] ?? "", gState.dimNames[zIdx] ?? "depth", false, di);
                frameSubtitle = `${frameSubtitle} · ${dLbl}`;
              }
            }

            // 2) Smooth camera orbit around origin (0, 0, 0)
            if (useOrbit && baseRadius > 1e-4) {
              const angle = (f / totalFrames) * deg2rad(ex.orbitDeg || 360);
              const newAngle = baseAngle + (ex.orbitDir ? -angle : angle);
              exportCam.position.set(baseRadius * Math.sin(newAngle), basePos.y, baseRadius * Math.cos(newAngle));
              exportCam.lookAt(0, 0, 0);
              exportCam.updateMatrixWorld(true);
            }
          }

          // 3) Capture crisp WebGPU frame with isolated exportCamera (NEVER shrinks!)
          const snap = await captureWebGPUFrame(gl, scene, exportCam, docWidth, docHeight, snapshotCanvasRef.current!, 0);

          // Lock crop bounds on frame 0 when camera isn't orbiting so video frame never wobbles
          const fig = computeStaticFigure(docWidth, docHeight, snap, exportCam, isFlatExport, {
            overrideSubtitle: frameSubtitle,
            forceOpaqueBackdrop: true,
            fixedSrcRect: !useOrbit ? lockedSrcRect : null,
          });
          if (!useOrbit && !lockedSrcRect && fig.srcRect) {
            lockedSrcRect = fig.srcRect;
          }

          // 4) Composite studio frame (clean backdrop, live timestamp subtitle, crisp N/S/E/W map frame, publication colorbar)
          drawFigureOnCanvas(compCtx, fig.layout, fig.palette, snap, fig.srcRect, fig.carto, fig.stops);

          const blob = await new Promise<Blob | null>((r) => compositeCanvasRef.current?.toBlob(r, "image/png"));
          if (blob) {
            if (ffmpegReady) {
              const fname = `frame${String(f).padStart(4, "0")}.png`;
              writtenFiles.push(fname);
              await ffmpeg.writeFile(fname, new Uint8Array(await blob.arrayBuffer()));
            } else {
              renderedBlobs.push(blob);
            }
          }
        }

        const outBaseName = buildExportFilename(
          gState.variable,
          plotKind,
          isFlatExport ? pState.destCRS : undefined,
          effMode,
          "png"
        ).replace(/\.png$/i, "");

        if (ffmpegReady) {
          setStatus(zh ? "编码 H.264 MP4 视频…" : "Encoding H.264 MP4…");
          const onFfProg = ({ progress }: { progress: number }) => {
            setProgress(82 + Math.min(17, Math.round(progress * 17)));
          };
          ffmpeg.on("progress", onFfProg);
          try {
            const execCode = await ffmpeg.exec([
              "-framerate", `${fps}`,
              "-i", "frame%04d.png",
              "-c:v", "libx264",
              "-pix_fmt", "yuv420p",
              "-movflags", "+faststart",
              "-preset", ex.preview ? "ultrafast" : "fast",
              "-crf", `${ex.preview ? 24 : 18}`,
              "output.mp4",
            ]);
            if (execCode !== 0) throw new Error(`ffmpeg exited with code ${execCode}`);
            const videoData = await ffmpeg.readFile("output.mp4");
            const videoUrl = URL.createObjectURL(new Blob([videoData as any], { type: "video/mp4" }));
            const link = document.createElement("a");
            link.download = `${outBaseName}.mp4`;
            link.href = videoUrl;
            link.click();
            setTimeout(() => URL.revokeObjectURL(videoUrl), 2000);
            showToast(zh ? `已导出 MP4 动画（${totalFrames} 帧）` : `Exported MP4 (${totalFrames} frames)`, "success");
          } finally {
            ffmpeg.off("progress", onFfProg);
          }
        } else if (renderedBlobs.length > 0 && typeof MediaRecorder !== "undefined") {
          // Offline fallback via Chromium MediaRecorder
          setStatus(zh ? "离线封装视频中…" : "Encoding Video Offline…");
          const mime = ["video/mp4", "video/webm;codecs=vp9", "video/webm"].find((m) =>
            MediaRecorder.isTypeSupported(m)
          );
          if (!mime) throw new Error("No supported video encoder available");
          const stream = compositeCanvasRef.current!.captureStream(fps);
          const chunks: BlobPart[] = [];
          const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
          rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
          const doneP = new Promise<void>((res) => { rec.onstop = () => res(); });
          rec.start();
          const frameMs = Math.max(40, Math.round(1000 / fps));
          for (const b of renderedBlobs) {
            const bmp = await createImageBitmap(b);
            compCtx.drawImage(bmp, 0, 0, docWidth, docHeight);
            bmp.close();
            await new Promise((r) => setTimeout(r, frameMs));
          }
          rec.stop();
          await doneP;
          const ext = mime.includes("mp4") ? "mp4" : "webm";
          const url = URL.createObjectURL(new Blob(chunks, { type: mime }));
          const a = document.createElement("a");
          a.download = `${outBaseName}.${ext}`;
          a.href = url;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 2000);
          showToast(zh ? `已离线导出动画 (${ext.toUpperCase()})` : `Exported animation (${ext.toUpperCase()})`, "success");
        }
      }

      runAnimationExport()
        .catch((err) => {
          console.error("Animation export failed:", err);
          showToast(
            zh ? `动画导出失败：${err instanceof Error ? err.message : String(err)}` : `Animation failed: ${err}`,
            "warn"
          );
        })
        .finally(async () => {
          if (ffmpeg.loaded) {
            for (const f of ["output.mp4", ...writtenFiles]) {
              try { await ffmpeg.deleteFile(f); } catch {}
            }
          }
          setStatus(null);
          setProgress(0);
          if (sweepIsCollapsed) {
            useZarrStore.getState().setNdSlices(prevNdSlices);
            useZarrStore.getState().triggerSilentReFetch();
          } else if (useSweep) {
            u.animateProg.value = origAnimProg;
            setAnimProg(origAnimProg);
          }
          restoreRenderer();
        });
      return;
    }

    // ---- UNIFIED STUDIO PUBLICATION STATIC PNG EXPORT ---- //
    (async () => {
      const zh = useLanguageStore.getState().language === "zh";
      try {
        setQuality(1000);
        useImageExportStore.setState({
          hideAxis: keep3DAxis ? false : true,
          hideAxisControls: true,
          exportAxisColor: keep3DAxis ? exportInk : null,
        });
        const { docWidth, docHeight } = computeTargetDimensions(
          origSize.x || gl.domElement.clientWidth || 1280,
          origSize.y || gl.domElement.clientHeight || 800,
          plotKind,
          gState.shape
        );
        compositeCanvasRef.current!.width = docWidth;
        compositeCanvasRef.current!.height = docHeight;

        const exportCam = createIsolatedExportCamera(camera, plotKind, docWidth, docHeight, gState.shape);
        const snap = await captureWebGPUFrame(gl, scene, exportCam, docWidth, docHeight, snapshotCanvasRef.current!, 0);

        const ctx = compositeCanvasRef.current!.getContext("2d")!;
        const { layout, palette, srcRect, carto, stops, filename } = computeStaticFigure(
          docWidth,
          docHeight,
          snap,
          exportCam,
          isFlatExport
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
              setTimeout(() => URL.revokeObjectURL(url), 1000);
              showToast(zh ? "已导出高清 PNG" : "Exported PNG", "success");
            }
            resolve();
          }, "image/png");
        });
      } catch (err) {
        console.error("PNG export failed:", err);
        showToast(zh ? "PNG 导出失败" : "PNG export failed", "warn");
      } finally {
        restoreRenderer();
      }
    })();
  }, [exportImg]);

  // ---- UNIFIED STUDIO PUBLICATION VECTOR SVG EXPORT ---- //
  const exportSvgReq = useImageExportStore((s) => s.exportSvgReq);
  const prevSvgReqRef = useRef(exportSvgReq);
  useEffect(() => {
    if (exportSvgReq === prevSvgReqRef.current) return;
    prevSvgReqRef.current = exportSvgReq;

    (async () => {
      const zh = useLanguageStore.getState().language === "zh";
      const ex = useImageExportStore.getState();
      const prevHideAxis = ex.hideAxis;
      const pState = usePlotStore.getState();
      const gState = useGlobalStore.getState();
      const plotKind: ExportPlotKind = (pState.plotType as ExportPlotKind) || "flat";
      const isFlatExport = plotKind === "flat";
      const origSize = gl.getSize(new THREE.Vector2());
      const origDpr = gl.getPixelRatio();
      const origClearColor = new THREE.Color();
      gl.getClearColor(origClearColor);
      const origClearAlpha = gl.getClearAlpha();
      const keep3DAxisSvg = !isFlatExport && plotKind !== "sphere" && ex.includeAxis;
      const exportInkSvg = getExportPalette(ex.backdrop).axisColor;
      if (!snapshotCanvasRef.current) snapshotCanvasRef.current = document.createElement("canvas");

      try {
        useImageExportStore.setState({
          hideAxis: keep3DAxisSvg ? false : true,
          hideAxisControls: true,
          exportAxisColor: keep3DAxisSvg ? exportInkSvg : null,
        });
        const { docWidth, docHeight } = computeTargetDimensions(
          origSize.x || gl.domElement.clientWidth || 1280,
          origSize.y || gl.domElement.clientHeight || 800,
          plotKind,
          gState.shape
        );
        const exportCam = createIsolatedExportCamera(camera, plotKind, docWidth, docHeight, gState.shape);
        const snap = await captureWebGPUFrame(gl, scene, exportCam, docWidth, docHeight, snapshotCanvasRef.current!, 0);

        const { layout, palette, srcRect, carto, stops, filename } = computeStaticFigure(
          docWidth,
          docHeight,
          snap,
          exportCam,
          isFlatExport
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
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast(zh ? "已导出矢量 SVG" : "Exported SVG", "success");
      } catch (err) {
        console.error("SVG export failed:", err);
      } finally {
        gl.setClearColor(origClearColor, origClearAlpha);
        gl.setPixelRatio(origDpr);
        gl.setSize(origSize.x, origSize.y, false);
        invalidate();
        useImageExportStore.setState({ hideAxis: prevHideAxis, hideAxisControls: false, exportAxisColor: null });
      }
    })();
  }, [exportSvgReq]);

  // ---- HIGH-DPI PDF EXPORT ---- //
  const exportPdfReq = useImageExportStore((s) => s.exportPdfReq);
  const prevPdfReqRef = useRef(exportPdfReq);
  useEffect(() => {
    if (exportPdfReq === prevPdfReqRef.current) return;
    prevPdfReqRef.current = exportPdfReq;

    (async () => {
      const zh = useLanguageStore.getState().language === "zh";
      const ex = useImageExportStore.getState();
      const prevHideAxis = ex.hideAxis;
      const pState = usePlotStore.getState();
      const gState = useGlobalStore.getState();
      const plotKind: ExportPlotKind = (pState.plotType as ExportPlotKind) || "flat";
      const isFlatExport = plotKind === "flat";
      const origSize = gl.getSize(new THREE.Vector2());
      const origDpr = gl.getPixelRatio();
      const origClearColor = new THREE.Color();
      gl.getClearColor(origClearColor);
      const origClearAlpha = gl.getClearAlpha();
      const keep3DAxisPdf = !isFlatExport && plotKind !== "sphere" && ex.includeAxis;
      if (!snapshotCanvasRef.current) snapshotCanvasRef.current = document.createElement("canvas");

      try {
        useImageExportStore.setState({
          hideAxis: keep3DAxisPdf ? false : true,
          hideAxisControls: true,
          exportAxisColor: keep3DAxisPdf ? "#1e293b" : null,
        });
        const { docWidth, docHeight } = computeTargetDimensions(
          origSize.x || gl.domElement.clientWidth || 1280,
          origSize.y || gl.domElement.clientHeight || 800,
          plotKind,
          gState.shape
        );
        const exportCam = createIsolatedExportCamera(camera, plotKind, docWidth, docHeight, gState.shape);
        const snap = await captureWebGPUFrame(gl, scene, exportCam, docWidth, docHeight, snapshotCanvasRef.current!, 0);

        const { layout, palette, srcRect, carto, stops, filename } = computeStaticFigure(
          docWidth,
          docHeight,
          snap,
          exportCam,
          isFlatExport
        );
        const outCanvas = document.createElement("canvas");
        outCanvas.width = docWidth;
        outCanvas.height = docHeight;
        const ctx = outCanvas.getContext("2d");
        if (ctx) {
          drawFigureOnCanvas(ctx, layout, { ...palette, backdrop: "paper", bgColor: "#ffffff" }, snap, srcRect, carto, stops);
          downloadCanvasAsPdf(outCanvas, filename("png").replace(/\.png$/i, ".pdf"), layout.title?.text || gState.variable || "Pelagic");
          showToast(zh ? "已导出高清 PDF" : "Exported PDF", "success");
        }
      } catch (err) {
        console.error("PDF export failed:", err);
      } finally {
        gl.setClearColor(origClearColor, origClearAlpha);
        gl.setPixelRatio(origDpr);
        gl.setSize(origSize.x, origSize.y, false);
        invalidate();
        useImageExportStore.setState({ hideAxis: prevHideAxis, hideAxisControls: false, exportAxisColor: null });
      }
    })();
  }, [exportPdfReq]);

  // ---- MULTI-PANEL SHEET EXPORT (1×3 / 2×2) ---- //
  const exportMultiPanelReq = useImageExportStore((s) => s.exportMultiPanelReq);
  const prevMultiPanelReqRef = useRef(exportMultiPanelReq);
  useEffect(() => {
    if (exportMultiPanelReq === prevMultiPanelReqRef.current) return;
    prevMultiPanelReqRef.current = exportMultiPanelReq;
    const panelLayout = useImageExportStore.getState().multiPanelLayout;
    const count = panelLayout === "1x3" ? 3 : 4;
    (async () => {
      const zh = useLanguageStore.getState().language === "zh";
      const pState = usePlotStore.getState();
      const gState = useGlobalStore.getState();
      const zState = useZarrStore.getState();
      const prevProg = pState.animProg;
      const prevNdSlices: [number, number][] = zState.ndSlices.map((sl) =>
        Array.isArray(sl) ? [sl[0], sl[1]] : [0, 1]
      );
      const prevHideAxis = useImageExportStore.getState().hideAxis;
      const origSize = gl.getSize(new THREE.Vector2());
      const origDpr = gl.getPixelRatio();
      const origClearColor = new THREE.Color();
      gl.getClearColor(origClearColor);
      const origClearAlpha = gl.getClearAlpha();
      if (!snapshotCanvasRef.current) snapshotCanvasRef.current = document.createElement("canvas");

      const { zIdx } = getAxisIndices();
      const zArr = gState.dimArrays[zIdx];
      const zUnit = gState.dimUnits[zIdx] ?? "";
      const isTime = zUnit.toLowerCase().includes("since");
      const letters = ["(a)", "(b)", "(c)", "(d)"];
      const frames: MultiPanelFrame[] = [];
      const plotKind: ExportPlotKind = (pState.plotType as ExportPlotKind) || "flat";
      const panelW = 960;
      const panelH = plotKind === "flat"
        ? Math.max(420, Math.min(820, Math.round(panelW / Math.max(1.0, Math.min(2.6, gState.shape.x / Math.max(0.1, gState.shape.y))))))
        : 640;

      const meta = (gState.zMeta as any[])?.find((m) => m?.name === gState.variable);
      const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
      const rank = Math.max(fullShape.length, gState.dimNames.length);
      let collapsedTarget: { dimIdx: number; len: number; arr: ArrayLike<number>; name: string; unit: string } | null = null;
      if (rank >= 3) {
        const mapped = [zState.axisMapping.x, zState.axisMapping.y, zState.axisMapping.z].map((v) =>
          Number.isInteger(v) && v >= 0 && v < rank ? v : -1
        );
        const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter((i) => !mapped.includes(i));
        const active = mapped.map((m) => (m >= 0 ? m : free.shift() ?? -1));
        for (let d = 0; d < rank; d++) {
          if (active.includes(d)) continue;
          const len = fullShape[d] ?? gState.dimArrays[d]?.length ?? 0;
          if (len <= 1) continue;
          const dName = gState.dimNames[d] ?? `dim${d}`;
          const dUnit = gState.dimUnits[d] ?? "";
          const cand = { dimIdx: d, len, arr: gState.dimArrays[d] ?? [], name: dName, unit: dUnit };
          if (detectVolumeAxisLayout(dName, dUnit) === "time") {
            collapsedTarget = cand;
            break;
          }
          if (!collapsedTarget) collapsedTarget = cand;
        }
      }
      const useCollapsed =
        collapsedTarget !== null &&
        (!zArr || zArr.length <= 1 || pState.plotType === "volume" || Boolean(pState.multiFileInfo && pState.multiFileInfo.fileCount > 1));

      try {
        useImageExportStore.setState({ hideAxis: true, hideAxisControls: true });
        const exportCam = createIsolatedExportCamera(camera, plotKind, panelW, panelH, gState.shape);
        for (let i = 0; i < count; i++) {
          const frac = i / Math.max(1, count - 1);
          let stepLabel = zh ? `第 ${i + 1} 层` : `Slice ${i + 1}`;
          if (useCollapsed && collapsedTarget) {
            const stepIdx = Math.round(frac * (collapsedTarget.len - 1));
            const nextSlices: [number, number][] = Array.from({ length: Math.max(rank, prevNdSlices.length) }, (_, d) => {
              const exSl = prevNdSlices[d];
              return exSl ? [exSl[0], exSl[1]] : [0, fullShape[d] ?? 1];
            });
            nextSlices[collapsedTarget.dimIdx] = [stepIdx, stepIdx + 1];
            useZarrStore.getState().setNdSlices(nextSlices);
            useZarrStore.getState().triggerSilentReFetch();
            await waitSilentFetchDone();
            const cv = collapsedTarget.arr[stepIdx];
            const isCTime = collapsedTarget.unit.toLowerCase().includes("since");
            if (cv !== undefined && Number.isFinite(Number(cv))) {
              stepLabel = isCTime
                ? (decodeCFTime([Number(cv)], collapsedTarget.unit)?.[0]?.label ?? String(cv))
                : `${collapsedTarget.name} ${Number(cv).toFixed(1)}`;
            }
          } else {
            u.animateProg.value = frac;
            usePlotStore.setState({ animProg: frac });
            if (zArr && zArr.length > 1) {
              const zi = Math.round(frac * (zArr.length - 1));
              const zv = zArr[zi];
              stepLabel = isTime
                ? (decodeCFTime([zv], zUnit)?.[0]?.label ?? String(zv))
                : `${gState.dimNames[zIdx] ?? "Z"} ${Number(zv).toFixed(1)}`;
            }
          }
          const snap = await captureWebGPUFrame(gl, scene, exportCam, panelW, panelH, snapshotCanvasRef.current!, 1, "#ffffff");
          const copy = document.createElement("canvas");
          copy.width = panelW;
          copy.height = panelH;
          copy.getContext("2d")?.drawImage(snap, 0, 0);
          frames.push({ label: `${letters[i]} ${stepLabel}`, canvas: copy });
        }

        const cmState = useColormapStore.getState();
        const cmStops = extractColormapStops(cmState.colormap?.source?.data?.data as Uint8Array | undefined, 33);
        const cb = document.createElement("canvas");
        cb.width = 720;
        cb.height = 48;
        const cbCtx = cb.getContext("2d");
        if (cbCtx) {
          const grad = cbCtx.createLinearGradient(20, 0, 700, 0);
          cmStops.forEach((c, idx) => grad.addColorStop(idx / Math.max(1, cmStops.length - 1), c));
          cbCtx.fillStyle = grad;
          cbCtx.fillRect(20, 4, 680, 16);
          cbCtx.strokeStyle = "#334155";
          cbCtx.strokeRect(20, 4, 680, 16);
          const { dispMin, dispMax } = getDisplayedColorRange();
          cbCtx.fillStyle = "#1e293b";
          cbCtx.font = '500 13px "Inter", "Segoe UI", sans-serif';
          cbCtx.textAlign = "left";
          cbCtx.fillText(Num2String(dispMin), 20, 38);
          cbCtx.textAlign = "center";
          cbCtx.fillText(Num2String(0.5 * (dispMin + dispMax)), 360, 38);
          cbCtx.textAlign = "right";
          cbCtx.fillText(Num2String(dispMax), 700, 38);
        }
        const sheetTitle = zh
          ? `${beautifyScientificText(gState.variable || "Pelagic")} — ${panelLayout} 对比图`
          : `${beautifyScientificText(gState.variable || "Pelagic")} — ${panelLayout} Comparison`;
        const sheet = composeMultiPanelCanvas(frames, panelLayout, sheetTitle, cb);
        const a = document.createElement("a");
        a.download = buildExportFilename(gState.variable, plotKind, pState.destCRS, `panel_${panelLayout}`, "png");
        a.href = sheet.toDataURL("image/png");
        a.click();
      } catch (err) {
        console.error("Multi-panel export failed:", err);
      } finally {
        if (useCollapsed) {
          useZarrStore.getState().setNdSlices(prevNdSlices);
          useZarrStore.getState().triggerSilentReFetch();
        } else {
          u.animateProg.value = prevProg;
          usePlotStore.setState({ animProg: prevProg });
        }
        gl.setClearColor(origClearColor, origClearAlpha);
        gl.setPixelRatio(origDpr);
        gl.setSize(origSize.x, origSize.y, false);
        useImageExportStore.setState({ hideAxis: prevHideAxis, hideAxisControls: false });
        invalidate();
      }
    })();
  }, [exportMultiPanelReq]);

  return null;
};

export default ExportCanvas;
