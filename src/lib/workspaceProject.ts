/**
 * Pelagic Workspace Project file (`.bzproj`) serializer & validator.
 * Saves/restores complete visual, analytical, drawer & camera state without modifying original NetCDF files.
 */

import type {
  WorkspaceDerivedFieldSnapshot,
  WorkspaceProbeSnapshot,
  WorkspaceUISnapshot,
} from "@/lib/workspaceSnapshotRegistry";

export const BZPROJ_VERSION = 3;

export interface WorkspaceCustomRegionBox {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

export interface WorkspaceSurfaceMarker {
  id: string;
  kind: "timeseries" | "profile";
  lat: number;
  lon: number;
  color: string;
  label?: string;
}

export interface WorkspaceDiffMeta {
  labelA: string;
  labelB: string;
  op: string;
  origMin: number;
  origMax: number;
  origScaling: number;
  origColormapName?: string;
  origFlipColormap?: boolean;
}

export interface WorkspaceCameraViewOffset {
  fullWidth: number;
  fullHeight: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

export interface WorkspaceProject {
  format: "browzarr-project";
  version: number;
  savedAt: string;
  filePaths: string[];
  /** Relative paths (or sibling basenames) resolved against the `.bzproj` directory when absolute `filePaths` move */
  relativeFilePaths?: string[];
  variable?: string | null;
  variable2?: string | null;
  bivariate?: boolean;
  clampExtremes?: boolean;
  useF16Textures?: boolean;
  theme?: "dark" | "light";
  language?: "zh" | "en";
  plotType: string;
  useOrtho?: boolean;
  preferredFlatPreset?: string;
  destCRS?: string;
  centralLon: number;
  colormapName: string;
  flipColormap: boolean;
  discreteLevels?: number;
  extendArrows?: boolean;
  bottomLeft?: string;
  topLeft?: string;
  bottomRight?: string;
  resolution?: number;
  mixMode?: number;
  bivariateSelection?: number;
  customValueScale?: { minVal: number; maxVal: number } | null;
  valueRange: number[];
  xRange?: number[];
  yRange?: number[];
  zRange?: number[];
  cScale: number;
  cOffset: number;
  colorScale?: string | null;
  quality?: number;
  useRayMarch?: boolean;
  volumeMode?: "additive" | "max" | "min";
  timeScale?: number;
  rotateFlat?: boolean;
  sphereResolution?: number;
  displacement?: number;
  displaceFaces?: boolean;
  offsetNegatives?: boolean;
  pointSize?: number;
  scalePoints?: boolean;
  scaleIntensity?: number;
  maskValue?: number;
  fillValue?: number | null;
  sparseViewMode?: "slice" | "composite";
  sparseBoost?: boolean;
  lonExtent?: [number, number];
  latExtent?: [number, number];
  nanColor: string;
  nanTransparency: number;
  volumeNanVisible?: boolean;
  volumeBorderPlacement?: "auto" | "top" | "bottom";
  transparency?: number;
  revTransparency?: boolean;
  vOpacityMode?: "linear" | "diverging";
  vShowVolume?: boolean;
  vTransferRange?: boolean;
  vTransferScale?: number;
  interpPixels?: boolean;
  selectedBasinId: number;
  customRegionBox?: WorkspaceCustomRegionBox | null;
  temporalMode: string;
  /** Batch 2 temporal options & significance overlay persistence (optional, backward-compatible) */
  baselineYearStart?: number;
  baselineYearEnd?: number;
  targetYearStart?: number;
  targetYearEnd?: number;
  epochAStart?: number;
  epochAEnd?: number;
  epochBStart?: number;
  epochBEnd?: number;
  trendMethod?: "ols" | "ols_ar1" | "theil_sen";
  deseasonalize?: boolean;
  showSignificanceStippling?: boolean;
  /** Original raw-field colormap saved when project was exported while viewing a derived overlay */
  origColormapName?: string;
  origFlipColormap?: boolean;
  wasAnalysisMode?: boolean;
  /** Compact serialized 2D/small-3D derived analysis field for instant 0-recompute restore */
  derivedField?: WorkspaceDerivedFieldSnapshot | null;
  depthInterpMode: string;
  showCrossSection: boolean;
  crossSectionAxis: string;
  showSliceX?: boolean;
  showSliceY?: boolean;
  showSliceZ?: boolean;
  sliceXPos: number;
  sliceYPos: number;
  sliceZPos: number;
  animProg?: number;
  ndSlices?: [number, number][];
  zSlice?: [number, number | null];
  ySlice?: [number, number | null];
  xSlice?: [number, number | null];
  coarsen?: boolean;
  kernelSize?: number;
  kernelDepth?: number;
  axisMapping?: { x: number; y: number; z: number };
  transectPoints: { lon: number; lat: number }[];
  showIsoSurface: boolean;
  isoThreshold: number;
  isoOpacity?: number;
  isoColor?: string;
  isoUseColormap?: boolean;
  unitConversionId?: string;
  unitDensityRef?: number;
  customUnitScale?: number;
  customUnitOffset?: number;
  customUnitTarget?: string;
  showBorders?: boolean;
  showCoastlines?: boolean;
  showLakes?: boolean;
  showRivers?: boolean;
  showOceanBasemap?: boolean;
  showLandBasemap?: boolean;
  borderColor?: string;
  borderWidth?: number;
  bbox?: [number, number, number, number] | null;
  gridStepDeg?: number;
  smoothSeam180?: boolean;
  smoothSeamWidthDeg?: number;
  surfaceMarkers?: WorkspaceSurfaceMarker[];
  /** Open panels, drawers, vector overlay & probe pin state */
  selectTS?: boolean;
  selectProfile?: boolean;
  activePickTarget?: "timeseries" | "profile" | null;
  showOceanPanel?: boolean;
  oceanPanelTab?: string;
  showAnalysisPanel?: boolean;
  showVectorOverlay?: boolean;
  vectorMode?: "arrows" | "streamlines";
  vectorUName?: string | null;
  vectorVName?: string | null;
  vectorStride?: number;
  vectorScale?: number;
  vectorColor?: string;
  probePinned?: boolean;
  probeInfo?: WorkspaceProbeSnapshot | null;
  /** Active dual-file diff metadata (preserves % / offset suppression on restore) */
  diffMeta?: WorkspaceDiffMeta | null;
  /** Rich local state of open drawers & panels (extracted stations, bounds, window rects, options) */
  uiState?: WorkspaceUISnapshot | null;
  cameraPos?: [number, number, number];
  cameraTarget?: [number, number, number];
  cameraZoom?: number;
  cameraUp?: [number, number, number];
  cameraQuaternion?: [number, number, number, number];
  cameraViewOffset?: WorkspaceCameraViewOffset | null;
  cameraViewPan?: [number, number];
}

function safeRange2(v: unknown, fallback: [number, number]): [number, number] {
  if (Array.isArray(v) && v.length >= 2) {
    const a = Number(v[0]);
    const b = Number(v[1]);
    if (Number.isFinite(a) && Number.isFinite(b)) return [a, b];
  }
  return fallback;
}

function safeVec3(v: unknown): [number, number, number] | undefined {
  if (Array.isArray(v) && v.length >= 3) {
    const x = Number(v[0]);
    const y = Number(v[1]);
    const z = Number(v[2]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return [x, y, z];
    }
  }
  return undefined;
}

function safeCustomRegionBox(v: unknown): WorkspaceCustomRegionBox | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const latMin = Number(o.latMin);
  const latMax = Number(o.latMax);
  const lonMin = Number(o.lonMin);
  const lonMax = Number(o.lonMax);
  if (
    Number.isFinite(latMin) &&
    Number.isFinite(latMax) &&
    Number.isFinite(lonMin) &&
    Number.isFinite(lonMax)
  ) {
    return {
      latMin: Math.min(latMin, latMax),
      latMax: Math.max(latMin, latMax),
      lonMin,
      lonMax,
    };
  }
  return null;
}

function safeSurfaceMarkers(v: unknown): WorkspaceSurfaceMarker[] {
  if (!Array.isArray(v)) return [];
  const out: WorkspaceSurfaceMarker[] = [];
  for (const item of v) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const lat = Number(m.lat);
    const lon = Number(m.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const kind = m.kind === "profile" ? "profile" : m.kind === "timeseries" ? "timeseries" : null;
    if (!kind) continue;
    out.push({
      id: typeof m.id === "string" && m.id ? m.id : `${kind}_${out.length}`,
      kind,
      lat,
      lon,
      color: typeof m.color === "string" && m.color ? m.color : "#38bdf8",
      ...(typeof m.label === "string" && m.label ? { label: m.label } : {}),
    });
  }
  return out;
}

function safeVec2(v: unknown): [number, number] | undefined {
  if (Array.isArray(v) && v.length >= 2) {
    const x = Number(v[0]);
    const y = Number(v[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) return [x, y];
  }
  return undefined;
}

function safeVec4(v: unknown): [number, number, number, number] | undefined {
  if (Array.isArray(v) && v.length >= 4) {
    const x = Number(v[0]);
    const y = Number(v[1]);
    const z = Number(v[2]);
    const w = Number(v[3]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && Number.isFinite(w)) {
      return [x, y, z, w];
    }
  }
  return undefined;
}

function safeCameraViewOffset(v: unknown): WorkspaceCameraViewOffset | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const fullWidth = Number(o.fullWidth);
  const fullHeight = Number(o.fullHeight);
  const offsetX = Number(o.offsetX);
  const offsetY = Number(o.offsetY);
  const width = Number(o.width);
  const height = Number(o.height);
  if (
    Number.isFinite(fullWidth) && fullWidth > 0 &&
    Number.isFinite(fullHeight) && fullHeight > 0 &&
    Number.isFinite(offsetX) &&
    Number.isFinite(offsetY) &&
    Number.isFinite(width) && width > 0 &&
    Number.isFinite(height) && height > 0
  ) {
    return { fullWidth, fullHeight, offsetX, offsetY, width, height };
  }
  return undefined;
}

function safeDiffMeta(v: unknown): WorkspaceDiffMeta | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.op !== "string" || !o.op.trim()) return undefined;
  const origMin = Number(o.origMin);
  const origMax = Number(o.origMax);
  const origScaling = Number(o.origScaling);
  if (!Number.isFinite(origMin) || !Number.isFinite(origMax) || !Number.isFinite(origScaling)) {
    return undefined;
  }
  return {
    labelA: typeof o.labelA === "string" ? o.labelA : "A",
    labelB: typeof o.labelB === "string" ? o.labelB : "B",
    op: o.op.trim(),
    origMin,
    origMax,
    origScaling,
    ...(typeof o.origColormapName === "string" && o.origColormapName.trim()
      ? { origColormapName: o.origColormapName.trim() }
      : {}),
    ...(typeof o.origFlipColormap === "boolean" ? { origFlipColormap: o.origFlipColormap } : {}),
  };
}

function splitPathSegments(p: string): { prefix: string; parts: string[]; sep: string } {
  const sep = p.includes("\\") && !p.includes("/") ? "\\" : "/";
  const norm = p.replace(/\\/g, "/");
  let prefix = "";
  let rest = norm;
  const winDrive = /^[A-Za-z]:/.exec(norm);
  if (winDrive) {
    prefix = winDrive[0] + (norm.startsWith(winDrive[0] + "/") ? "/" : "");
    rest = norm.slice(prefix.length);
  } else if (norm.startsWith("/")) {
    prefix = "/";
    rest = norm.slice(1);
  }
  const rawParts = rest.split("/").filter(Boolean);
  const parts: string[] = [];
  for (const seg of rawParts) {
    if (seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!prefix) parts.push("..");
    } else {
      parts.push(seg);
    }
  }
  return { prefix, parts, sep };
}

export function getPathBasename(filePath: string): string {
  const trimmed = String(filePath || "").replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

export function getPathDirname(filePath: string): string {
  const trimmed = String(filePath || "").replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx > 0 ? trimmed.slice(0, idx) : idx === 0 ? trimmed.slice(0, 1) : "";
}

/**
 * Joins a base directory and a relative path cleanly across Windows and POSIX path formats.
 */
export function joinRelativePath(baseDir: string, relPath: string): string {
  const base = splitPathSegments(baseDir);
  const rel = splitPathSegments(relPath);
  if (rel.prefix) return relPath;
  const merged = [...base.parts];
  for (const seg of rel.parts) {
    if (seg === "..") {
      if (merged.length > 0) merged.pop();
    } else if (seg !== ".") {
      merged.push(seg);
    }
  }
  const joined = base.prefix + merged.join("/");
  return base.sep === "\\" ? joined.replace(/\//g, "\\") : joined;
}

/**
 * Computes portable relative paths (or sibling basenames when cross-drive / no project path)
 * for every dataset file referenced by a `.bzproj` workspace.
 */
export function computeRelativeSiblingPaths(
  filePaths: string[],
  projectFilePath?: string
): string[] {
  const baseDir = projectFilePath ? getPathDirname(projectFilePath) : "";
  const baseParsed = baseDir ? splitPathSegments(baseDir) : null;
  return filePaths.map((fp) => {
    const fallbackName = getPathBasename(fp);
    if (!baseParsed || !baseParsed.prefix) return fallbackName;
    const fpParsed = splitPathSegments(fp);
    if (fpParsed.prefix.toLowerCase() !== baseParsed.prefix.toLowerCase()) {
      return fallbackName;
    }
    const isWin = /^[A-Za-z]:/.test(baseParsed.prefix);
    let common = 0;
    const minLen = Math.min(baseParsed.parts.length, fpParsed.parts.length);
    while (common < minLen) {
      const a = isWin ? baseParsed.parts[common].toLowerCase() : baseParsed.parts[common];
      const b = isWin ? fpParsed.parts[common].toLowerCase() : fpParsed.parts[common];
      if (a !== b) break;
      common++;
    }
    const ups = Array.from({ length: baseParsed.parts.length - common }, () => "..");
    const downs = fpParsed.parts.slice(common);
    const rel = [...ups, ...downs].join("/");
    return rel || fallbackName;
  });
}

/**
 * Builds ordered fallback path candidates for each dataset entry in a `.bzproj`:
 * `[absolutePath, relativeResolvedPath?, siblingBasenamePath?]`.
 */
export function buildProjectPathCandidates(
  proj: Pick<WorkspaceProject, "filePaths" | "relativeFilePaths">,
  projectFilePath?: string
): string[][] {
  const projDir = projectFilePath ? getPathDirname(projectFilePath) : "";
  return proj.filePaths.map((absPath, idx) => {
    const candidates: string[] = [absPath];
    if (projDir) {
      const rel = proj.relativeFilePaths?.[idx];
      if (typeof rel === "string" && rel.trim()) {
        const resolved = joinRelativePath(projDir, rel.trim());
        if (resolved && !candidates.includes(resolved)) candidates.push(resolved);
      }
      const base = getPathBasename(absPath);
      if (base) {
        const sibling = joinRelativePath(projDir, base);
        if (sibling && !candidates.includes(sibling)) candidates.push(sibling);
      }
    }
    return candidates;
  });
}

/**
 * Resolves `.bzproj` file paths synchronously against an existence predicate, falling back
 * to relative / sibling paths next to the `.bzproj` file when absolute paths have moved.
 */
export function resolveProjectFilePaths(
  proj: Pick<WorkspaceProject, "filePaths" | "relativeFilePaths">,
  projectFilePath: string | undefined,
  fileExists: (p: string) => boolean
): { resolvedPaths: string[]; missingPaths: string[]; usedRelativeFallback: boolean } {
  const candidateSets = buildProjectPathCandidates(proj, projectFilePath);
  const resolvedPaths: string[] = [];
  const missingPaths: string[] = [];
  let usedRelativeFallback = false;

  for (let i = 0; i < candidateSets.length; i++) {
    const cands = candidateSets[i];
    const foundIdx = cands.findIndex((c) => fileExists(c));
    if (foundIdx >= 0) {
      resolvedPaths.push(cands[foundIdx]);
      if (foundIdx > 0) usedRelativeFallback = true;
    } else {
      resolvedPaths.push(cands[0]);
      missingPaths.push(cands[0]);
    }
  }
  return { resolvedPaths, missingPaths, usedRelativeFallback };
}

function safeSlicePair(v: unknown): [number, number | null] | undefined {
  if (Array.isArray(v) && v.length >= 2) {
    const a = Number(v[0]);
    const b = v[1] === null || v[1] === undefined ? null : Number(v[1]);
    if (Number.isFinite(a) && (b === null || Number.isFinite(b))) {
      return [Math.max(0, Math.trunc(a)), b === null ? null : Math.trunc(b)];
    }
  }
  return undefined;
}

function safeAxisMapping(v: unknown): { x: number; y: number; z: number } | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const x = Number(o.x);
  const y = Number(o.y);
  const z = Number(o.z);
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
    return { x: Math.trunc(x), y: Math.trunc(y), z: Math.trunc(z) };
  }
  return undefined;
}

function safeCustomValueScale(v: unknown): { minVal: number; maxVal: number } | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const minVal = Number(o.minVal);
  const maxVal = Number(o.maxVal);
  if (Number.isFinite(minVal) && Number.isFinite(maxVal) && maxVal > minVal) {
    return { minVal, maxVal };
  }
  return undefined;
}

function safeProbeInfo(v: unknown): WorkspaceProbeSnapshot | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const lon = Number(o.lon);
  const lat = Number(o.lat);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return undefined;
  const rawVal = o.value;
  const value = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : null;
  const basinId = typeof o.basinId === "number" && Number.isFinite(o.basinId) ? Math.trunc(o.basinId) : 0;
  return {
    lon,
    lat,
    value,
    basinId,
    ...(typeof o.unit === "string" ? { unit: o.unit } : {}),
    ...(typeof o.dimLabel === "string" ? { dimLabel: o.dimLabel } : {}),
  };
}

function safeDerivedField(v: unknown): WorkspaceDerivedFieldSnapshot | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.dataBase64 !== "string" || !o.dataBase64 || !Array.isArray(o.shape)) return undefined;
  const shape = o.shape.map(Number).filter((n) => Number.isFinite(n) && n > 0).map(Math.trunc);
  if (shape.length < 2) return undefined;
  const minVal = Number(o.minVal);
  const maxVal = Number(o.maxVal);
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return undefined;
  const scaling = typeof o.scaling === "number" && Number.isFinite(o.scaling) ? o.scaling : 0;
  const depthRange = safeVec2(o.analysisDepthRange);
  return {
    dataBase64: o.dataBase64,
    shape,
    minVal,
    maxVal,
    scaling,
    ...(typeof o.operation === "string" ? { operation: o.operation } : {}),
    ...(typeof o.kernelOp === "string" ? { kernelOp: o.kernelOp } : {}),
    ...(typeof o.analysisDim === "number" && Number.isFinite(o.analysisDim)
      ? { analysisDim: Math.trunc(o.analysisDim) }
      : o.analysisDim === null
        ? { analysisDim: null }
        : {}),
    ...(depthRange ? { analysisDepthRange: [Math.trunc(depthRange[0]), Math.trunc(depthRange[1])] } : {}),
    ...(typeof o.sigMaskBase64 === "string" && o.sigMaskBase64 ? { sigMaskBase64: o.sigMaskBase64 } : {}),
  };
}

function safeUIState(v: unknown): WorkspaceUISnapshot | null | undefined {
  if (v === null) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const out: WorkspaceUISnapshot = {};
  if (o.timeSeries && typeof o.timeSeries === "object" && !Array.isArray(o.timeSeries)) {
    out.timeSeries = o.timeSeries as WorkspaceUISnapshot["timeSeries"];
  }
  if (o.depthProfile && typeof o.depthProfile === "object" && !Array.isArray(o.depthProfile)) {
    out.depthProfile = o.depthProfile as WorkspaceUISnapshot["depthProfile"];
  }
  if (o.crossSection && typeof o.crossSection === "object" && !Array.isArray(o.crossSection)) {
    out.crossSection = o.crossSection as WorkspaceUISnapshot["crossSection"];
  }
  if (o.oceanPanel && typeof o.oceanPanel === "object" && !Array.isArray(o.oceanPanel)) {
    out.oceanPanel = o.oceanPanel as WorkspaceUISnapshot["oceanPanel"];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function safeNdSlices(v: unknown): [number, number][] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: [number, number][] = [];
  for (const item of v) {
    if (Array.isArray(item) && item.length >= 2) {
      const a = Number(item[0]);
      const b = Number(item[1]);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        out.push([Math.trunc(a), Math.trunc(b)]);
      }
    }
  }
  return out;
}

export function serializeWorkspaceProject(proj: Omit<WorkspaceProject, "format" | "version" | "savedAt">): string {
  const payload: WorkspaceProject = {
    format: "browzarr-project",
    version: BZPROJ_VERSION,
    savedAt: new Date().toISOString(),
    ...proj,
  };
  return JSON.stringify(payload, null, 2);
}

export function parseWorkspaceProject(raw: string): WorkspaceProject {
  const obj = JSON.parse(raw);
  if (!obj || typeof obj !== "object" || obj.format !== "browzarr-project") {
    throw new Error("Invalid .bzproj file: missing format='browzarr-project'");
  }
  if (!Array.isArray(obj.filePaths)) {
    throw new Error("Invalid .bzproj file: filePaths must be an array");
  }
  const numOr = (val: unknown, fb: number) =>
    typeof val === "number" && Number.isFinite(val) ? val : fb;
  const optBool = (val: unknown) => (typeof val === "boolean" ? val : undefined);
  const optInt = (val: unknown) =>
    typeof val === "number" && Number.isFinite(val) ? Math.trunc(val) : undefined;

  const optNum = (val: unknown) =>
    typeof val === "number" && Number.isFinite(val) ? val : undefined;

  const plotType = typeof obj.plotType === "string" && obj.plotType ? obj.plotType : "sphere";
  const cameraZoomRaw =
    typeof obj.cameraZoom === "number" && Number.isFinite(obj.cameraZoom) && obj.cameraZoom > 0
      ? Math.max(0.1, Math.min(3000, obj.cameraZoom))
      : undefined;

  return {
    ...obj,
    format: "browzarr-project",
    version: numOr(obj.version, BZPROJ_VERSION),
    savedAt: typeof obj.savedAt === "string" ? obj.savedAt : "",
    filePaths: obj.filePaths.filter((p: unknown): p is string => typeof p === "string" && p.trim().length > 0),
    relativeFilePaths: Array.isArray(obj.relativeFilePaths)
      ? obj.relativeFilePaths
          .filter((p: unknown): p is string => typeof p === "string" && p.trim().length > 0)
          .map((p: string) => p.trim())
      : undefined,
    variable: typeof obj.variable === "string" && obj.variable.trim() ? obj.variable : null,
    variable2: typeof obj.variable2 === "string" && obj.variable2.trim() ? obj.variable2 : null,
    bivariate: optBool(obj.bivariate),
    clampExtremes: optBool(obj.clampExtremes),
    useF16Textures: optBool(obj.useF16Textures),
    theme: obj.theme === "dark" || obj.theme === "light" ? obj.theme : undefined,
    language: obj.language === "zh" || obj.language === "en" ? obj.language : undefined,
    plotType,
    useOrtho: typeof obj.useOrtho === "boolean" ? obj.useOrtho : plotType !== "volume",
    preferredFlatPreset:
      typeof obj.preferredFlatPreset === "string" && obj.preferredFlatPreset.trim()
        ? obj.preferredFlatPreset
        : undefined,
    destCRS: typeof obj.destCRS === "string" && obj.destCRS.trim() ? obj.destCRS : undefined,
    centralLon: numOr(obj.centralLon, -160),
    colormapName: typeof obj.colormapName === "string" && obj.colormapName.trim() ? obj.colormapName : "Spectral",
    flipColormap: Boolean(obj.flipColormap),
    discreteLevels: Math.max(0, Math.min(64, Math.round(numOr(obj.discreteLevels, 0)))),
    extendArrows: optBool(obj.extendArrows),
    bottomLeft: typeof obj.bottomLeft === "string" && obj.bottomLeft.trim() ? obj.bottomLeft : undefined,
    topLeft: typeof obj.topLeft === "string" && obj.topLeft.trim() ? obj.topLeft : undefined,
    bottomRight: typeof obj.bottomRight === "string" && obj.bottomRight.trim() ? obj.bottomRight : undefined,
    resolution: optInt(obj.resolution),
    mixMode: optInt(obj.mixMode),
    bivariateSelection: optInt(obj.bivariateSelection),
    customValueScale: safeCustomValueScale(obj.customValueScale),
    valueRange: safeRange2(obj.valueRange, [0, 1]),
    xRange: safeRange2(obj.xRange, [-1, 1]),
    yRange: safeRange2(obj.yRange, [-1, 1]),
    zRange: safeRange2(obj.zRange, [-1, 1]),
    cScale: numOr(obj.cScale, 1),
    cOffset: numOr(obj.cOffset, 0),
    colorScale: typeof obj.colorScale === "string" && obj.colorScale.trim() ? obj.colorScale : obj.colorScale === null ? null : undefined,
    quality: optInt(obj.quality),
    useRayMarch: optBool(obj.useRayMarch),
    volumeMode:
      obj.volumeMode === "additive" || obj.volumeMode === "max" || obj.volumeMode === "min"
        ? obj.volumeMode
        : undefined,
    timeScale: optNum(obj.timeScale),
    rotateFlat: optBool(obj.rotateFlat),
    sphereResolution: optInt(obj.sphereResolution),
    displacement: optNum(obj.displacement),
    displaceFaces: optBool(obj.displaceFaces),
    offsetNegatives: optBool(obj.offsetNegatives),
    pointSize: optNum(obj.pointSize),
    scalePoints: optBool(obj.scalePoints),
    scaleIntensity: optNum(obj.scaleIntensity),
    maskValue: optNum(obj.maskValue),
    fillValue: obj.fillValue === null ? null : optNum(obj.fillValue),
    sparseViewMode: obj.sparseViewMode === "slice" || obj.sparseViewMode === "composite" ? obj.sparseViewMode : undefined,
    sparseBoost: optBool(obj.sparseBoost),
    lonExtent: safeVec2(obj.lonExtent),
    latExtent: safeVec2(obj.latExtent),
    nanColor: typeof obj.nanColor === "string" ? obj.nanColor : "#EBEAEA",
    nanTransparency: numOr(obj.nanTransparency, 0),
    volumeNanVisible: Boolean(obj.volumeNanVisible),
    volumeBorderPlacement:
      obj.volumeBorderPlacement === "auto" || obj.volumeBorderPlacement === "top" || obj.volumeBorderPlacement === "bottom"
        ? obj.volumeBorderPlacement
        : undefined,
    transparency:
      typeof obj.transparency === "number" && Number.isFinite(obj.transparency)
        ? Math.max(0, Math.min(1, obj.transparency))
        : undefined,
    revTransparency: optBool(obj.revTransparency),
    vOpacityMode:
      obj.vOpacityMode === "linear" || obj.vOpacityMode === "diverging"
        ? obj.vOpacityMode
        : undefined,
    vShowVolume: optBool(obj.vShowVolume),
    vTransferRange: optBool(obj.vTransferRange),
    vTransferScale:
      typeof obj.vTransferScale === "number" && Number.isFinite(obj.vTransferScale)
        ? obj.vTransferScale
        : undefined,
    interpPixels: optBool(obj.interpPixels),
    selectedBasinId: Math.max(0, Math.min(7, Math.round(numOr(obj.selectedBasinId, 0)))),
    customRegionBox: safeCustomRegionBox(obj.customRegionBox),
    temporalMode: typeof obj.temporalMode === "string" ? obj.temporalMode : "raw",
    baselineYearStart: optInt(obj.baselineYearStart),
    baselineYearEnd: optInt(obj.baselineYearEnd),
    targetYearStart: optInt(obj.targetYearStart),
    targetYearEnd: optInt(obj.targetYearEnd),
    epochAStart: optInt(obj.epochAStart),
    epochAEnd: optInt(obj.epochAEnd),
    epochBStart: optInt(obj.epochBStart),
    epochBEnd: optInt(obj.epochBEnd),
    trendMethod:
      obj.trendMethod === "ols" || obj.trendMethod === "ols_ar1" || obj.trendMethod === "theil_sen"
        ? obj.trendMethod
        : undefined,
    deseasonalize: optBool(obj.deseasonalize),
    showSignificanceStippling: optBool(obj.showSignificanceStippling),
    origColormapName:
      typeof obj.origColormapName === "string" && obj.origColormapName.trim()
        ? obj.origColormapName.trim()
        : undefined,
    origFlipColormap: optBool(obj.origFlipColormap),
    wasAnalysisMode: optBool(obj.wasAnalysisMode),
    derivedField: safeDerivedField(obj.derivedField),
    depthInterpMode:
      obj.depthInterpMode === "none" || obj.depthInterpMode === "linear" || obj.depthInterpMode === "pchip"
        ? obj.depthInterpMode
        : "pchip",
    showCrossSection: Boolean(obj.showCrossSection),
    crossSectionAxis:
      obj.crossSectionAxis === "x" ||
      obj.crossSectionAxis === "y" ||
      obj.crossSectionAxis === "z" ||
      obj.crossSectionAxis === "transect"
        ? obj.crossSectionAxis
        : "y",
    showSliceX: Boolean(obj.showSliceX),
    showSliceY: Boolean(obj.showSliceY),
    showSliceZ: Boolean(obj.showSliceZ),
    sliceXPos: numOr(obj.sliceXPos, 0.5),
    sliceYPos: numOr(obj.sliceYPos, 0.5),
    sliceZPos: numOr(obj.sliceZPos, 0.5),
    animProg: Math.max(0, Math.min(1, numOr(obj.animProg, 0))),
    ndSlices: safeNdSlices(obj.ndSlices),
    zSlice: safeSlicePair(obj.zSlice),
    ySlice: safeSlicePair(obj.ySlice),
    xSlice: safeSlicePair(obj.xSlice),
    coarsen: optBool(obj.coarsen),
    kernelSize: optInt(obj.kernelSize),
    kernelDepth: optInt(obj.kernelDepth),
    axisMapping: safeAxisMapping(obj.axisMapping),
    transectPoints: Array.isArray(obj.transectPoints)
      ? obj.transectPoints.filter(
          (pt: any) => pt && typeof pt.lon === "number" && typeof pt.lat === "number"
        )
      : [],
    showIsoSurface: Boolean(obj.showIsoSurface),
    isoThreshold: numOr(obj.isoThreshold, 60),
    isoOpacity:
      typeof obj.isoOpacity === "number" && Number.isFinite(obj.isoOpacity)
        ? Math.max(0.05, Math.min(1, obj.isoOpacity))
        : undefined,
    isoColor: typeof obj.isoColor === "string" && obj.isoColor.trim() ? obj.isoColor : undefined,
    isoUseColormap: optBool(obj.isoUseColormap),
    unitConversionId: typeof obj.unitConversionId === "string" ? obj.unitConversionId : "none",
    unitDensityRef:
      typeof obj.unitDensityRef === "number" &&
      Number.isFinite(obj.unitDensityRef) &&
      obj.unitDensityRef > 900 &&
      obj.unitDensityRef < 1200
        ? obj.unitDensityRef
        : undefined,
    customUnitScale:
      typeof obj.customUnitScale === "number" && Number.isFinite(obj.customUnitScale)
        ? obj.customUnitScale
        : undefined,
    customUnitOffset:
      typeof obj.customUnitOffset === "number" && Number.isFinite(obj.customUnitOffset)
        ? obj.customUnitOffset
        : undefined,
    customUnitTarget: typeof obj.customUnitTarget === "string" ? obj.customUnitTarget : undefined,
    showBorders: optBool(obj.showBorders),
    showCoastlines: optBool(obj.showCoastlines),
    showLakes: optBool(obj.showLakes),
    showRivers: optBool(obj.showRivers),
    showOceanBasemap: optBool(obj.showOceanBasemap),
    showLandBasemap: optBool(obj.showLandBasemap),
    borderColor: typeof obj.borderColor === "string" && obj.borderColor.trim() ? obj.borderColor : undefined,
    borderWidth:
      typeof obj.borderWidth === "number" && Number.isFinite(obj.borderWidth)
        ? obj.borderWidth
        : undefined,
    bbox:
      Array.isArray(obj.bbox) &&
      obj.bbox.length === 4 &&
      obj.bbox.every((n: unknown) => typeof n === "number" && Number.isFinite(n))
        ? (obj.bbox as [number, number, number, number])
        : null,
    gridStepDeg: numOr(obj.gridStepDeg, 30),
    smoothSeam180: typeof obj.smoothSeam180 === "boolean" ? obj.smoothSeam180 : true,
    smoothSeamWidthDeg: numOr(obj.smoothSeamWidthDeg, 2.0),
    surfaceMarkers: safeSurfaceMarkers(obj.surfaceMarkers),
    selectTS: optBool(obj.selectTS),
    selectProfile: optBool(obj.selectProfile),
    activePickTarget:
      obj.activePickTarget === "timeseries" || obj.activePickTarget === "profile"
        ? obj.activePickTarget
        : obj.activePickTarget === null
          ? null
          : undefined,
    showOceanPanel: optBool(obj.showOceanPanel),
    oceanPanelTab:
      typeof obj.oceanPanelTab === "string" && obj.oceanPanelTab.trim()
        ? obj.oceanPanelTab.trim()
        : undefined,
    showAnalysisPanel: optBool(obj.showAnalysisPanel),
    showVectorOverlay: optBool(obj.showVectorOverlay),
    vectorMode:
      obj.vectorMode === "arrows" || obj.vectorMode === "streamlines"
        ? obj.vectorMode
        : undefined,
    vectorUName: typeof obj.vectorUName === "string" && obj.vectorUName.trim() ? obj.vectorUName : null,
    vectorVName: typeof obj.vectorVName === "string" && obj.vectorVName.trim() ? obj.vectorVName : null,
    vectorStride: optInt(obj.vectorStride),
    vectorScale: optNum(obj.vectorScale),
    vectorColor: typeof obj.vectorColor === "string" && obj.vectorColor.trim() ? obj.vectorColor : undefined,
    probePinned: optBool(obj.probePinned),
    probeInfo: safeProbeInfo(obj.probeInfo),
    diffMeta: safeDiffMeta(obj.diffMeta),
    uiState: safeUIState(obj.uiState),
    cameraPos: safeVec3(obj.cameraPos),
    cameraTarget: safeVec3(obj.cameraTarget),
    cameraZoom: cameraZoomRaw,
    cameraUp: safeVec3(obj.cameraUp),
    cameraQuaternion: safeVec4(obj.cameraQuaternion),
    cameraViewOffset: safeCameraViewOffset(obj.cameraViewOffset),
    cameraViewPan: safeVec2(obj.cameraViewPan),
  };
}

export function downloadWorkspaceProject(proj: Omit<WorkspaceProject, "format" | "version" | "savedAt">, fileName?: string): void {
  const json = serializeWorkspaceProject(proj);
  const blob = new Blob([json], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName || `${proj.variable || "workspace"}.bzproj`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
