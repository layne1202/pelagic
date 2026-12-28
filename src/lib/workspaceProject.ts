/**
 * Pelagic Workspace Project file (`.bzproj`) serializer & validator.
 * Saves/restores complete visual state without modifying original NetCDF files.
 */

export const BZPROJ_VERSION = 2;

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

export interface WorkspaceProject {
  format: "browzarr-project";
  version: number;
  savedAt: string;
  filePaths: string[];
  variable?: string | null;
  plotType: string;
  useOrtho?: boolean;
  preferredFlatPreset?: string;
  destCRS?: string;
  centralLon: number;
  colormapName: string;
  flipColormap: boolean;
  discreteLevels?: number;
  valueRange: number[];
  xRange?: number[];
  yRange?: number[];
  zRange?: number[];
  cScale: number;
  cOffset: number;
  nanColor: string;
  nanTransparency: number;
  volumeNanVisible?: boolean;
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
  transectPoints: { lon: number; lat: number }[];
  showIsoSurface: boolean;
  isoThreshold: number;
  isoOpacity?: number;
  isoColor?: string;
  isoUseColormap?: boolean;
  unitConversionId?: string;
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
  cameraPos?: [number, number, number];
  cameraTarget?: [number, number, number];
  cameraZoom?: number;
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
    variable: typeof obj.variable === "string" && obj.variable.trim() ? obj.variable : null,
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
    valueRange: safeRange2(obj.valueRange, [0, 1]),
    xRange: safeRange2(obj.xRange, [-1, 1]),
    yRange: safeRange2(obj.yRange, [-1, 1]),
    zRange: safeRange2(obj.zRange, [-1, 1]),
    cScale: numOr(obj.cScale, 1),
    cOffset: numOr(obj.cOffset, 0),
    nanColor: typeof obj.nanColor === "string" ? obj.nanColor : "#EBEAEA",
    nanTransparency: numOr(obj.nanTransparency, 0),
    volumeNanVisible: Boolean(obj.volumeNanVisible),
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
    cameraPos: safeVec3(obj.cameraPos),
    cameraTarget: safeVec3(obj.cameraTarget),
    cameraZoom: cameraZoomRaw,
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
