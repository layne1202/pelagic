/**
 * Registry & typed snapshot contracts for full `.bzproj` workspace UI persistence.
 * Kept free of React / Zustand store imports so every component & serializer can share it cleanly.
 */

export interface WorkspacePanelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WorkspaceTimeSeriesSnapshot {
  mode: "point" | "global" | "basin" | "bbox";
  basinId: number;
  bboxLatMin: string;
  bboxLatMax: string;
  bboxLonMin: string;
  bboxLonMax: string;
  depthIdx: number;
  yearStart: number | "";
  yearEnd: number | "";
  stride: number;
  showTrend: boolean;
  inputLat: string;
  inputLon: string;
  panelRect?: WorkspacePanelRect | null;
  userMoved?: boolean;
  focusedStationId?: string | null;
  stations?: any[];
}

export interface WorkspaceDepthProfileSnapshot {
  scope: "point" | "global" | "basin" | "bbox";
  timeMode: "single" | "epoch";
  basinId: number;
  bboxLatMin: string;
  bboxLatMax: string;
  bboxLonMin: string;
  bboxLonMax: string;
  timeIdx: number;
  epochStart: number | "";
  epochEnd: number | "";
  epochStride: number;
  logDepth: boolean;
  showEnvelope: boolean;
  inputLat: string;
  inputLon: string;
  panelRect?: WorkspacePanelRect | null;
  userMoved?: boolean;
  focusedStationId?: string | null;
  stations?: any[];
}

export interface WorkspaceCrossSectionSnapshot {
  smooth: boolean;
  showContours: boolean;
  showOmzLines: boolean;
  showSigma0: boolean;
  showMldLine: boolean;
  contourMode: "auto" | "step" | "values";
  contourCount: number;
  contourRangeSrc: "slice" | "colorbar";
  contourStepInput: string;
  contourValuesInput: string;
  contourShowLabels: boolean;
  contourDashNeg: boolean;
  contourColorMode: "dark" | "light";
  depthMode: "index" | "linear" | "log";
  invertVert: boolean | null;
  panelWidth?: number;
  panelPos?: { x: number; y: number } | null;
}

export interface WorkspaceOceanPanelSnapshot {
  panelPos?: { x: number; y: number } | null;
  panelSize?: { w: number; h: number | null };
  userResized?: boolean;
  qcScope?: "current_layer" | "full_3d";
  highlightOutliers?: boolean;
  mfYearStart?: number;
  mfYearEnd?: number;
  mfStride?: number;
  mfMonth?: number;
  mfDepthIdx?: number;
  mfDepthScope?: "single" | "range";
  mfDepthStart?: number;
  mfDepthEnd?: number;
  anomalyTargetMode?: "period" | "step";
  useCustomBaseline?: boolean;
  baselineStart?: number;
  baselineEnd?: number;
  showEpochPanel?: boolean;
  epochAStart?: number;
  epochAEnd?: number;
  epochBStart?: number;
  epochBEnd?: number;
  deseasonalizeTrend?: boolean;
  trendMethod?: "ols" | "ols_ar1" | "theil_sen";
  sigPct?: number | null;
  temporalMsg?: string | null;
}

export interface WorkspaceDerivedFieldSnapshot {
  dataBase64: string;
  shape: number[];
  minVal: number;
  maxVal: number;
  scaling: number;
  operation?: string;
  kernelOp?: string;
  analysisDim?: number | null;
  analysisDepthRange?: [number, number] | null;
  sigMaskBase64?: string | null;
}

export interface WorkspaceUISnapshot {
  timeSeries?: WorkspaceTimeSeriesSnapshot | null;
  depthProfile?: WorkspaceDepthProfileSnapshot | null;
  crossSection?: WorkspaceCrossSectionSnapshot | null;
  oceanPanel?: WorkspaceOceanPanelSnapshot | null;
}

export interface WorkspaceProbeSnapshot {
  lon: number;
  lat: number;
  value: number | null;
  unit?: string;
  dimLabel?: string;
  basinId: number;
}

export const workspaceSnapshotRegistry: {
  captureTimeSeries: (() => WorkspaceTimeSeriesSnapshot | null) | null;
  captureDepthProfile: (() => WorkspaceDepthProfileSnapshot | null) | null;
  captureCrossSection: (() => WorkspaceCrossSectionSnapshot | null) | null;
  captureOceanPanel: (() => WorkspaceOceanPanelSnapshot | null) | null;
  captureCameraViewPan: (() => [number, number] | null) | null;
  applyCameraViewPan: ((pan: [number, number]) => void) | null;
} = {
  captureTimeSeries: null,
  captureDepthProfile: null,
  captureCrossSection: null,
  captureOceanPanel: null,
  captureCameraViewPan: null,
  applyCameraViewPan: null,
};

const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint16Array([0x00ff]).buffer)[0] === 0xff;

export function decodeUint8Base64(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function decodeFloat32Base64(b64: string): Float32Array {
  const bytes = decodeUint8Base64(b64);
  const count = Math.floor(bytes.byteLength / 4);
  if (count <= 0) return new Float32Array(0);
  if (IS_LITTLE_ENDIAN) {
    const aligned = bytes.slice(0, count * 4);
    return new Float32Array(aligned.buffer, aligned.byteOffset, count);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, count * 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = dv.getFloat32(i * 4, true);
  }
  return out;
}
