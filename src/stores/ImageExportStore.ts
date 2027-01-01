import { create } from "zustand";
import * as THREE from "three";
import type { ExportBackdrop } from "@/lib/figureExport";

export type AnimMode =
  | "auto"
  | "time"
  | "depth"
  | "orbit"
  | "orbit_sweep"
  | "depth_orbit"
  | "cinematic_flyover"
  | "polar_spiral"
  | "pendulum_showcase"
  | "pan_zoom_tour";
export type AnimResolution = "720p" | "1080p";
export type AnimLayoutMode = "compact" | "side" | "cinema";

export interface ExportVideoProgress {
  current: number;
  total: number;
  stage: string;
  previewDataUrl?: string;
}

type ImageExportState = {
  exportImg: boolean;
  enableExport: boolean;
  backdrop: ExportBackdrop;
  includeBackground: boolean;
  includeColorbar: boolean;
  includeAxis: boolean;
  includeTitle: boolean;
  doubleSize: boolean;
  exportScale: 1 | 2 | 3;
  exportSvgReq: number;
  exportPdfReq: number;
  includeWatermark: boolean;
  includeSubtitle: boolean;
  subtitle: string | undefined;
  includeGraticule: boolean;
  cbarLoc: string;
  cbarNum: number;
  useCustomRes: boolean;
  customRes: [number, number];
  hideAxisControls: boolean;
  hideAxis: boolean;
  exportAxisColor: string | null;
  mainTitle: string | undefined;
  cbarLabels: string[];
  cbarUnits: string[];
  animate: boolean;
  animMode: AnimMode;
  animResolution: AnimResolution;
  animLayout: AnimLayoutMode;
  animTimeRange: [number, number] | null;
  animDepthRange: [number, number] | null;
  isExportingVideo: boolean;
  isExportingStatic: boolean;
  exportStaticPngNonce: number;
  frozenBackdropUrl: string | null;
  exportVideoProgress: ExportVideoProgress | null;
  exportCancelNonce: number;
  frames: number;
  frameRate: number;
  orbit: boolean;
  orbitDeg: number;
  orbitDir: boolean;
  pingpong: boolean;
  useTime: boolean;
  timeRate: number;
  loopTime: boolean;
  keyFrameEditor: boolean;
  keyFrames: Map<number, any> | undefined;
  previewKeyFrames: boolean;
  preview: boolean;
  cameraRef: React.RefObject<THREE.Camera | null> | null;
  controlsTargetRef: React.RefObject<THREE.Vector3 | null> | null;
  currentFrame: number;
  previewExtent: boolean;
  exportOnLoad: boolean;

  ExportImg: () => void;
  EnableExport: () => void;
  setBackdrop: (backdrop: ExportBackdrop) => void;
  setIncludeBackground: (includeBackground: boolean) => void;
  setIncludeColorbar: (includeColorbar: boolean) => void;
  setIncludeAxis: (includeAxis: boolean) => void;
  setIncludeTitle: (includeTitle: boolean) => void;
  getIncludeAxis: () => boolean;
  setDoubleSize: (doubleSize: boolean) => void;
  setExportScale: (scale: 1 | 2 | 3) => void;
  triggerExportSvg: () => void;
  triggerExportPdf: () => void;
  setIncludeWatermark: (v: boolean) => void;
  setIncludeSubtitle: (v: boolean) => void;
  setSubtitle: (v: string | undefined) => void;
  setIncludeGraticule: (v: boolean) => void;
  setCbarLoc: (cbarLoc: string) => void;
  getCbarLoc: () => string;
  setCbarNum: (cbarNum: number) => void;
  getCbarNum: () => number;
  setUseCustomRes: (useCustomRes: boolean) => void;
  setCustomRes: (customRes: [number, number]) => void;
  getCustomRes: () => [number, number];
  setHideAxisControls: (hideAxisControls: boolean) => void;
  getHideAxisControls: () => boolean;
  setHideAxis: (hideAxis: boolean) => void;
  setMainTitle: (mainTitle: string | undefined) => void;
  setCbarLabels: (cbarLabels: string[]) => void;
  setCbarUnits: (cbarUnits: string[]) => void;
  setAnimate: (animate: boolean) => void;
  setAnimMode: (mode: AnimMode) => void;
  setAnimResolution: (res: AnimResolution) => void;
  setAnimLayout: (layout: AnimLayoutMode) => void;
  setAnimTimeRange: (range: [number, number] | null) => void;
  setAnimDepthRange: (range: [number, number] | null) => void;
  setIsExportingVideo: (v: boolean) => void;
  setIsExportingStatic: (v: boolean) => void;
  triggerStaticPngExport: () => void;
  setFrozenBackdropUrl: (url: string | null) => void;
  setExportVideoProgress: (p: ExportVideoProgress | null) => void;
  requestCancelExport: () => void;
  setFrames: (frames: number) => void;
  setFrameRate: (frameRate: number) => void;
  setOrbit: (orbit: boolean) => void;
  setOrbitDeg: (orbitDeg: number) => void;
  flipOrbitDir: () => void;
  setPingpong: (pingpong: boolean) => void;
  setUseTime: (useTime: boolean) => void;
  setTimeRate: (timeRate: number) => void;
  setLoopTime: (loopTime: boolean) => void;
  setKeyFrameEditor: (keyFrameEditor: boolean) => void;
  addKeyFrame: (frame: number, keyFrame: Record<number, any>) => void;
  removeKeyFrame: (frame: number) => void;
  setPreview: (preview: boolean) => void;
  PreviewKeyFrames: () => void;
  setCameraRef: (ref: React.RefObject<THREE.Camera | null>) => void;
  setControlsTargetRef: (ref: React.RefObject<THREE.Vector3 | null> | null) => void;
  setCurrentFrame: (currentFrame: number) => void;
  setPreviewExtent: (previewExtent: boolean) => void;
};

export const useImageExportStore = create<ImageExportState>((set, get) => ({
  exportImg: false,
  enableExport: false,
  backdrop: "paper",
  includeBackground: true,
  includeColorbar: true,
  includeTitle: true,
  doubleSize: true,
  exportScale: 2,
  exportSvgReq: 0,
  exportPdfReq: 0,
  includeWatermark: false,
  includeSubtitle: true,
  subtitle: undefined,
  includeGraticule: true,
  cbarLoc: "bottom",
  cbarNum: 6,
  useCustomRes: false,
  customRes: [2400, 1500],
  includeAxis: true,
  hideAxisControls: false,
  hideAxis: false,
  exportAxisColor: null,
  mainTitle: undefined,
  cbarLabels: [],
  cbarUnits: [],
  animate: false,
  animMode: "auto",
  animResolution: "720p",
  animLayout: "compact",
  animTimeRange: null,
  animDepthRange: null,
  isExportingVideo: false,
  isExportingStatic: false,
  exportStaticPngNonce: 0,
  frozenBackdropUrl: null,
  exportVideoProgress: null,
  exportCancelNonce: 0,
  frames: 60,
  frameRate: 8,
  orbit: false,
  orbitDeg: 360,
  orbitDir: false,
  pingpong: false,
  useTime: true,
  timeRate: 8,
  loopTime: false,
  keyFrameEditor: false,
  keyFrames: undefined,
  previewKeyFrames: false,
  preview: false,
  currentFrame: 1,
  cameraRef: null,
  controlsTargetRef: null,
  previewExtent: false,
  exportOnLoad: false,

  setCameraRef: (ref) => set({ cameraRef: ref }),
  setControlsTargetRef: (ref) => set({ controlsTargetRef: ref }),
  ExportImg: () => set({ exportImg: !get().exportImg }),
  EnableExport: () => set({ enableExport: true }),
  setBackdrop: (backdrop) => set({ backdrop, includeBackground: backdrop !== "transparent" }),
  setIncludeBackground: (includeBackground) =>
    set((s) => ({
      includeBackground,
      backdrop: includeBackground ? (s.backdrop === "transparent" ? "paper" : s.backdrop) : "transparent",
    })),
  setIncludeColorbar: (includeColorbar) => set({ includeColorbar }),
  setDoubleSize: (doubleSize) => set({ doubleSize, exportScale: doubleSize ? 2 : 1 }),
  setExportScale: (exportScale) => set({ exportScale, doubleSize: exportScale >= 2 }),
  triggerExportSvg: () => set((s) => ({ exportSvgReq: s.exportSvgReq + 1 })),
  triggerExportPdf: () => set((s) => ({ exportPdfReq: s.exportPdfReq + 1 })),
  setIncludeWatermark: (includeWatermark) => set({ includeWatermark }),
  setIncludeSubtitle: (includeSubtitle) => set({ includeSubtitle }),
  setSubtitle: (subtitle) => set({ subtitle }),
  setIncludeGraticule: (includeGraticule) => set({ includeGraticule }),
  setIncludeTitle: (includeTitle) => set({ includeTitle }),
  setCbarLoc: (cbarLoc) => set({ cbarLoc }),
  getCbarLoc: () => get().cbarLoc,
  setCbarNum: (cbarNum) => set({ cbarNum }),
  getCbarNum: () => get().cbarNum,
  setUseCustomRes: (useCustomRes) => set({ useCustomRes }),
  setCustomRes: (customRes) => set({ customRes }),
  getCustomRes: () => get().customRes,
  setIncludeAxis: (includeAxis) => set({ includeAxis }),
  getIncludeAxis: () => get().includeAxis,
  setHideAxisControls: (hideAxisControls) => set({ hideAxisControls }),
  getHideAxisControls: () => get().hideAxisControls,
  setHideAxis: (hideAxis) => set({ hideAxis }),
  setMainTitle: (mainTitle) => set({ mainTitle }),
  setCbarLabels: (cbarLabels) => set({ cbarLabels }),
  setCbarUnits: (cbarUnits) => set({ cbarUnits }),
  setAnimate: (animate) => set({ animate }),
  setAnimMode: (animMode) => set({ animMode }),
  setAnimResolution: (animResolution) => set({ animResolution }),
  setAnimLayout: (animLayout) => set({ animLayout }),
  setAnimTimeRange: (animTimeRange) => set({ animTimeRange }),
  setAnimDepthRange: (animDepthRange) => set({ animDepthRange }),
  setIsExportingVideo: (isExportingVideo) => set({ isExportingVideo }),
  setIsExportingStatic: (isExportingStatic) => set({ isExportingStatic }),
  triggerStaticPngExport: () =>
    set((s) => ({ animate: false, exportStaticPngNonce: s.exportStaticPngNonce + 1 })),
  setFrozenBackdropUrl: (frozenBackdropUrl) => set({ frozenBackdropUrl }),
  setExportVideoProgress: (exportVideoProgress) => set({ exportVideoProgress }),
  requestCancelExport: () => set((s) => ({ exportCancelNonce: s.exportCancelNonce + 1 })),
  setFrames: (frames) => set({ frames }),
  setFrameRate: (frameRate) => set({ frameRate }),
  setOrbit: (orbit) => set({ orbit }),
  setOrbitDeg: (orbitDeg) => set({ orbitDeg }),
  flipOrbitDir: () => set({ orbitDir: !get().orbitDir }),
  setPingpong: (pingpong) => set({ pingpong }),
  setUseTime: (useTime) => set({ useTime }),
  setTimeRate: (timeRate) => set({ timeRate }),
  setLoopTime: (loopTime) => set({ loopTime }),
  setKeyFrameEditor: (keyFrameEditor) => set({ keyFrameEditor }),
  addKeyFrame: (frame: number, value: Record<string, any>) => {
    const currentKeyFrames = get().keyFrames || new Map();
    const newKeyFrames = new Map(currentKeyFrames);
    newKeyFrames.set(frame, value);
    set({ keyFrames: newKeyFrames });
  },
  removeKeyFrame: (frame: number) => {
    const currentKeyFrames = get().keyFrames || new Map();
    const newKeyFrames = new Map(currentKeyFrames);
    newKeyFrames.delete(frame);
    set({ keyFrames: newKeyFrames });
  },
  setPreview: (preview) => set({ preview }),
  PreviewKeyFrames: () => set({ previewKeyFrames: !get().previewKeyFrames }),
  setCurrentFrame: (currentFrame) => set({ currentFrame }),
  setPreviewExtent: (previewExtent) => set({ previewExtent }),
}));
