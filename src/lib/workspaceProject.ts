/**
 * Pelagic Workspace Project file (`.bzproj`) serializer & validator.
 * Saves/restores complete visual state without modifying original NetCDF files.
 */

export const BZPROJ_VERSION = 1;

export interface WorkspaceProject {
  format: "browzarr-project";
  version: number;
  savedAt: string;
  filePaths: string[];
  variable?: string | null;
  plotType: string;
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
  selectedBasinId: number;
  temporalMode: string;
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
  unitConversionId?: string;
  customUnitScale?: number;
  customUnitOffset?: number;
  customUnitTarget?: string;
  bbox?: [number, number, number, number] | null;
  gridStepDeg?: number;
  smoothSeam180?: boolean;
  smoothSeamWidthDeg?: number;
}

function safeRange2(v: unknown, fallback: [number, number]): [number, number] {
  if (Array.isArray(v) && v.length >= 2) {
    const a = Number(v[0]);
    const b = Number(v[1]);
    if (Number.isFinite(a) && Number.isFinite(b)) return [a, b];
  }
  return fallback;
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

  return {
    ...obj,
    format: "browzarr-project",
    version: numOr(obj.version, BZPROJ_VERSION),
    savedAt: typeof obj.savedAt === "string" ? obj.savedAt : "",
    filePaths: obj.filePaths.filter((p: unknown): p is string => typeof p === "string"),
    variable: typeof obj.variable === "string" ? obj.variable : null,
    plotType: typeof obj.plotType === "string" ? obj.plotType : "sphere",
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
    selectedBasinId: Math.max(0, Math.round(numOr(obj.selectedBasinId, 0))),
    temporalMode: typeof obj.temporalMode === "string" ? obj.temporalMode : "raw",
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
    bbox:
      Array.isArray(obj.bbox) &&
      obj.bbox.length === 4 &&
      obj.bbox.every((n: unknown) => typeof n === "number" && Number.isFinite(n))
        ? (obj.bbox as [number, number, number, number])
        : null,
    gridStepDeg: numOr(obj.gridStepDeg, 30),
    smoothSeam180: typeof obj.smoothSeam180 === "boolean" ? obj.smoothSeam180 : true,
    smoothSeamWidthDeg: numOr(obj.smoothSeamWidthDeg, 2.0),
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
