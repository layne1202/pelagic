import { lookupBasinId } from "@/lib/oceanBasins";

/**
 * Standard scientific world-axis layout for 3D Volume rendering (matching Z-up triad):
 * - Depth-varying data (Rx(-90°)): X = lon (left→right), Y = lat (front→back), Z = depth/height/pressure (vertical)
 * - Time-varying data (unrotated): X = lon (left→right), Y = time (front→back), Z = lat (vertical, south bottom → north top)
 */

const DEPTH_NAME_RE = /^(depth|depth_std|depth_level|depth_t|depth_w|deptht|depthu|depthv|std_depth|dep|dep_\w+|lev|level|levels|olevel|lay|layer|layers|st_ocean|sw_ocean|z|z_t|z_t_\w+|z_w|z_w_\w+|z_rho|zt|zw|zlev|moc_z|plev\d*|pres|pressure|isobaric\w*|height|height_\w+|altitude|alt|alt_\w+|z_asl|z_agl|agl|asl|geopotential_height|gpm|sigma|eta|hybrid|model_level|s_rho|s_w|rho_level)$/i;
const DEPTH_UNIT_RE = /^(m|meters?|metres?|cm|centimeters?|centimetres?|mm|millimeters?|millimetres?|km|kilometers?|kilometres?|dbar|decibars?|hpa|pa|mbar|mb|millibars?|hectopascals?|pascals?|gpm|geopotential[\s_-]?meters?)$/i;
const TIME_NAME_RE = /^(time|valid_time|ref_time|date_time|time_counter|time_centered|tstep|tmnth|t_mnth|times|juld|t|date|datetime|year|month|day|hour|mon|\w+_time|time_\w+)$/i;

const PRESSURE_NAME_RE = /^(plev\d*|pres|pressure|isobaric\w*|p_lev|air_pressure|pres_level|pressure_level)$/i;
const PRESSURE_UNIT_RE = /^(hpa|pa|mbar|mb|millibars?|hectopascals?|pascals?)$/i;
const HEIGHT_NAME_RE = /^(height|height_\w+|alt|alt_\w+|altitude|z_asl|z_agl|sigma|eta|hybrid|model_level|agl|asl|geopotential_height|gpm)$/i;
const HEIGHT_UNIT_RE = /^(gpm|geopotential[\s_-]?meters?)$/i;
const KM_UNIT_RE = /^(km|kilometers?|kilometres?)$/i;
const EXPLICIT_DEPTH_NAME_RE = /^(depth|depth_\w+|deptht|depthu|depthv|std_depth|dep|dep_\w+|olevel|st_ocean|sw_ocean|z_t|z_t_\w+|z_w|z_w_\w+|moc_z)$/i;
const GENERIC_VERT_NAME_RE = /^(|depth|depth_\w+|deptht|depthu|depthv|std_depth|dep|dep_\w+|z|z_t|z_t_\w+|z_w|z_w_\w+|zt|zw|zlev|lev|level|levels|olevel|lay|layer|layers|model_level)$/i;
const OCEAN_PRESSURE_UNIT_RE = /^(dbar|decibars?)$/i;
const OCEAN_ONLY_VAR_RE = /^(sst|sss|salinity|so|thetao|psal|zos|ssh|mld|chla|chl_a|o2_ocean|sea_surface_\w+|sea_water_\w+|ocean_\w+|bathymetry|bathy|siconc|sic|sit)$/i;

export type VolumeAxisLayout = "depth" | "time";
export type VolumeVerticalDomain =
  | "ocean_depth"
  | "atmosphere_height"
  | "atmosphere_pressure"
  | "land_vertical";
export type VolumeBorderSurface = "top" | "bottom";

export interface VolumeVerticalDomainInfo {
  domain: VolumeVerticalDomain;
  defaultBorderSurface: VolumeBorderSurface;
  flipVerticalZ: boolean;
  axisLabelEn: string;
  axisLabelZh: string;
}

export interface SurfaceLandOceanCoverage {
  landValidRatio: number | null;
  oceanValidRatio: number | null;
  landSamples: number;
  oceanSamples: number;
}

export function detectVolumeAxisLayout(dimName?: string, dimUnit?: string): VolumeAxisLayout {
  const n = (dimName ?? "").trim();
  const u = (dimUnit ?? "").trim();
  if (DEPTH_NAME_RE.test(n) || DEPTH_UNIT_RE.test(u)) return "depth";
  if (TIME_NAME_RE.test(n) || u.toLowerCase().includes("since")) return "time";
  return "time";
}

interface SurfaceCoverageMemoEntry {
  shapeKey: string;
  latArr: ArrayLike<number>;
  lonArr: ArrayLike<number>;
  latLen: number;
  lonLen: number;
  surfaceZIndex: number | undefined;
  flipY: boolean;
  fillValue: number | undefined;
  result: SurfaceLandOceanCoverage;
}

const _surfaceCoverageMemo = new WeakMap<object, SurfaceCoverageMemoEntry[]>();

/**
 * Fast strided sampling (~1,500–2,500 points, <0.5 ms) of the surface horizontal slice
 * to determine whether valid (finite, non-fill) values populate land, ocean, or both.
 * Uses `lookupBasinId(lon, lat)` where `0` = land and `1..7` = ocean.
 * Memoized via WeakMap keyed by `(rawArray ref, shape, latArr, lonArr, fillValue, flipY, surfaceZIndex)`
 * so simultaneous Volume subcomponents compute once and hit cache in ~0.001 ms.
 */
export function estimateSurfaceLandOceanCoverage(
  rawArray: ArrayLike<number> | null | undefined,
  shape: ArrayLike<number> | null | undefined,
  latArr: ArrayLike<number> | null | undefined,
  lonArr: ArrayLike<number> | null | undefined,
  options?: {
    surfaceZIndex?: number;
    flipY?: boolean;
    fillValue?: number;
  }
): SurfaceLandOceanCoverage {
  const empty: SurfaceLandOceanCoverage = {
    landValidRatio: null,
    oceanValidRatio: null,
    landSamples: 0,
    oceanSamples: 0,
  };
  if (!rawArray || !shape || shape.length < 2 || !latArr || !lonArr) return empty;
  if (latArr.length < 2 || lonArr.length < 2) return empty;

  const rank = shape.length;
  const ny = Math.floor(Number(shape[rank - 2]));
  const nx = Math.floor(Number(shape[rank - 1]));
  const nz = rank >= 3 ? Math.max(1, Math.floor(Number(shape[0]))) : 1;
  if (!Number.isFinite(ny) || !Number.isFinite(nx) || ny < 2 || nx < 2) return empty;
  const planeSize = ny * nx;
  if (rawArray.length < planeSize) return empty;

  const flipY = Boolean(options?.flipY);
  const fillVal = options?.fillValue;
  const optSurfaceZ =
    typeof options?.surfaceZIndex === "number" && Number.isFinite(options.surfaceZIndex)
      ? Math.floor(options.surfaceZIndex)
      : undefined;
  const shapeKey = `${rank}:${nz}:${ny}:${nx}:${rawArray.length}`;
  const memoKeyObj = typeof rawArray === "object" ? (rawArray as object) : null;
  if (memoKeyObj) {
    const bucket = _surfaceCoverageMemo.get(memoKeyObj);
    if (bucket) {
      for (let i = 0; i < bucket.length; i++) {
        const entry = bucket[i];
        if (
          entry.shapeKey === shapeKey &&
          entry.latArr === latArr &&
          entry.lonArr === lonArr &&
          entry.latLen === latArr.length &&
          entry.lonLen === lonArr.length &&
          entry.flipY === flipY &&
          entry.surfaceZIndex === optSurfaceZ &&
          Object.is(entry.fillValue, fillVal)
        ) {
          return { ...entry.result };
        }
      }
    }
  }

  // Reject non-geographic coordinates (e.g. projected meters or raw pixel indices)
  const latFirst = Number(latArr[0]);
  const latLast = Number(latArr[latArr.length - 1]);
  if (
    !Number.isFinite(latFirst) ||
    !Number.isFinite(latLast) ||
    Math.abs(latFirst) > 90.5 ||
    Math.abs(latLast) > 90.5
  ) {
    return empty;
  }

  const totalCells = planeSize;
  const targetSamples = 2000;
  const stride =
    totalCells > targetSamples
      ? Math.max(1, Math.round(Math.sqrt(totalCells / targetSamples)))
      : 1;

  const hasFill = typeof fillVal === "number" && Number.isFinite(fillVal);
  const fillTol = hasFill ? 1e-6 * Math.max(1, Math.abs(fillVal)) : 0;

  const latLen = latArr.length;
  const lonLen = lonArr.length;
  const sameY = latLen === ny;
  const sameX = lonLen === nx;

  // Precompute sampled grid coordinates and basin IDs once so fallback slice checks are instant
  const sampleYs: number[] = [];
  const sampleLats: number[] = [];
  for (let iy = 0; iy < ny; iy += stride) {
    const rawIdx = sameY ? iy : Math.min(latLen - 1, Math.round((iy / (ny - 1)) * (latLen - 1)));
    const lat = Number(latArr[flipY ? latLen - 1 - rawIdx : rawIdx]);
    if (!Number.isFinite(lat) || Math.abs(lat) > 90.5) continue;
    sampleYs.push(iy);
    sampleLats.push(lat);
  }
  const sampleXs: number[] = [];
  const sampleLons: number[] = [];
  for (let ix = 0; ix < nx; ix += stride) {
    const rawIdx = sameX ? ix : Math.min(lonLen - 1, Math.round((ix / (nx - 1)) * (lonLen - 1)));
    const lon = Number(lonArr[rawIdx]);
    if (!Number.isFinite(lon)) continue;
    sampleXs.push(ix);
    sampleLons.push(lon);
  }
  if (sampleYs.length === 0 || sampleXs.length === 0) return empty;

  const sNy = sampleYs.length;
  const sNx = sampleXs.length;
  const isOceanFlags = new Uint8Array(sNy * sNx);
  let landSamples = 0;
  let oceanSamples = 0;
  for (let sy = 0; sy < sNy; sy++) {
    const lat = sampleLats[sy];
    const rowOff = sy * sNx;
    for (let sx = 0; sx < sNx; sx++) {
      // lookupBasinId takes (lon, lat): 0 = land, 1..7 = ocean
      const isOcean = lookupBasinId(sampleLons[sx], lat) !== 0 ? 1 : 0;
      isOceanFlags[rowOff + sx] = isOcean;
      if (isOcean) oceanSamples++;
      else landSamples++;
    }
  }

  const evalSlice = (zIdx: number): { landValid: number; oceanValid: number; totalValid: number } => {
    const zOff = zIdx * planeSize;
    let landValid = 0;
    let oceanValid = 0;
    for (let sy = 0; sy < sNy; sy++) {
      const rowBase = zOff + sampleYs[sy] * nx;
      const flagRow = sy * sNx;
      for (let sx = 0; sx < sNx; sx++) {
        const idx = rowBase + sampleXs[sx];
        if (idx >= rawArray.length) continue;
        const v = Number(rawArray[idx]);
        if (!Number.isFinite(v) || Math.abs(v) >= 1e20) continue;
        if (hasFill && Math.abs(v - fillVal!) <= fillTol) continue;
        if (isOceanFlags[flagRow + sx]) oceanValid++;
        else landValid++;
      }
    }
    return { landValid, oceanValid, totalValid: landValid + oceanValid };
  };

  const maxZ = Math.max(0, Math.min(nz - 1, Math.floor(rawArray.length / planeSize) - 1));
  let chosen;
  if (optSurfaceZ !== undefined) {
    const clampedZ = Math.max(0, Math.min(maxZ, optSurfaceZ));
    chosen = evalSlice(clampedZ);
  } else {
    chosen = evalSlice(0);
    const totalSamples = landSamples + oceanSamples;
    // If z=0 is sparse (e.g., seafloor-first descending depth or empty TOA level), also probe z=maxZ and mid-Z
    if (maxZ >= 1 && totalSamples > 0 && chosen.totalValid / totalSamples < 0.15) {
      const topOrLast = evalSlice(maxZ);
      if (topOrLast.totalValid > chosen.totalValid) chosen = topOrLast;
      if (maxZ >= 2 && chosen.totalValid / totalSamples < 0.15) {
        const mid = evalSlice(maxZ >> 1);
        if (mid.totalValid > chosen.totalValid) chosen = mid;
      }
    }
  }

  const result: SurfaceLandOceanCoverage = {
    landValidRatio: landSamples > 0 ? chosen.landValid / landSamples : null,
    oceanValidRatio: oceanSamples > 0 ? chosen.oceanValid / oceanSamples : null,
    landSamples,
    oceanSamples,
  };

  if (memoKeyObj) {
    const bucket = _surfaceCoverageMemo.get(memoKeyObj) ?? [];
    bucket.unshift({
      shapeKey,
      latArr,
      lonArr,
      latLen,
      lonLen,
      surfaceZIndex: optSurfaceZ,
      flipY,
      fillValue: fillVal,
      result,
    });
    if (bucket.length > 4) bucket.length = 4;
    _surfaceCoverageMemo.set(memoKeyObj, bucket);
  }

  return { ...result };
}

/**
 * Classifies the physical vertical domain of a 3D volume (ocean depth, atmospheric height,
 * atmospheric pressure, or land vertical) to derive physically accurate coastline placement,
 * Z-axis orientation (`flipVerticalZ`), and vertical axis label.
 */
export function detectVolumeVerticalDomain(params: {
  dimName?: string;
  dimUnit?: string;
  zArray?: ArrayLike<number>;
  landValidRatio?: number | null;
  oceanValidRatio?: number | null;
  varName?: string | null;
}): VolumeVerticalDomainInfo {
  const n = (params.dimName ?? "").trim();
  const u = (params.dimUnit ?? "").trim();
  const v = (params.varName ?? "").trim();
  const zArray = params.zArray;

  const hasZOrder = Boolean(zArray && zArray.length >= 2);
  const first = hasZOrder ? Number(zArray![0]) : NaN;
  const last = hasZOrder ? Number(zArray![zArray!.length - 1]) : NaN;
  const validOrder = Number.isFinite(first) && Number.isFinite(last) && first !== last;

  // 1. Explicit atmospheric pressure (high pressure ~1000 hPa at BOTTOM, low ~10 hPa at TOP)
  if (PRESSURE_NAME_RE.test(n) || PRESSURE_UNIT_RE.test(u)) {
    const flipVerticalZ = validOrder ? first < last : false;
    const axisLabelEn = !GENERIC_VERT_NAME_RE.test(n) ? n : "pressure";
    return {
      domain: "atmosphere_pressure",
      defaultBorderSurface: "bottom",
      flipVerticalZ,
      axisLabelEn,
      axisLabelZh: "气压",
    };
  }

  // 2. Explicit height / altitude / atmospheric sigma/hybrid (low height at BOTTOM, high altitude at TOP)
  if (
    HEIGHT_NAME_RE.test(n) ||
    HEIGHT_UNIT_RE.test(u) ||
    (KM_UNIT_RE.test(u) && !EXPLICIT_DEPTH_NAME_RE.test(n))
  ) {
    const flipVerticalZ = validOrder ? first > last : false;
    const axisLabelEn = !GENERIC_VERT_NAME_RE.test(n) ? n : "height";
    return {
      domain: "atmosphere_height",
      defaultBorderSurface: "bottom",
      flipVerticalZ,
      axisLabelEn,
      axisLabelZh: "高度",
    };
  }

  // 3. Explicit or generic depth/level: use land vs ocean data coverage to separate ocean vs atmosphere/land
  const landRatio = params.landValidRatio;
  const oceanRatio = params.oceanValidRatio;
  const isOceanOnlyMeta = OCEAN_PRESSURE_UNIT_RE.test(u) || OCEAN_ONLY_VAR_RE.test(v);

  if (typeof landRatio === "number" && Number.isFinite(landRatio) && landRatio >= 0.35 && !isOceanOnlyMeta) {
    const isLandOnly =
      oceanRatio === null ||
      (typeof oceanRatio === "number" && Number.isFinite(oceanRatio) && oceanRatio < 0.2);
    const flipVerticalZ = validOrder ? first > last : false;
    return {
      domain: isLandOnly ? "land_vertical" : "atmosphere_height",
      defaultBorderSurface: "bottom",
      flipVerticalZ,
      axisLabelEn: "height",
      axisLabelZh: "高度",
    };
  }

  // Default: ocean depth (shallowest at TOP sea surface, deepest abyss at BOTTOM)
  // Using |first| < |last| matches first < last for positive depths and also handles negative-z ocean depths.
  const flipVerticalZ = validOrder ? Math.abs(first) < Math.abs(last) : true;
  const oceanLabel = n || "depth";
  return {
    domain: "ocean_depth",
    defaultBorderSurface: "top",
    flipVerticalZ,
    axisLabelEn: oceanLabel,
    axisLabelZh: oceanLabel,
  };
}

/**
 * Resolves the active 3D volume border plane from user preference (`auto` | `top` | `bottom`)
 * and the scientifically detected default surface.
 */
export function resolveVolumeBorderSurface(
  pref: "auto" | "top" | "bottom" | undefined,
  defaultSurface: VolumeBorderSurface
): VolumeBorderSurface {
  if (pref === "top" || pref === "bottom") return pref;
  return defaultSurface;
}

/**
 * Default contour visibility for cross-section panels:
 * - Depth-varying vertical sections: ON by default (standard oceanography sections)
 * - Multi-time volumes / Hovmöller sections: OFF by default (keeps discrete time steps clean)
 */
export function defaultShowContoursForLayout(layout: VolumeAxisLayout): boolean {
  return layout === "depth";
}

/**
 * True when depth array increases from shallow (index 0) to deep (last index),
 * meaning we should flip Z inside volume sampling so shallowest layer sits at +Z (top after Rx(-90°)).
 */
export function shouldFlipDepthZ(
  layout: VolumeAxisLayout,
  zArray?: ArrayLike<number>
): boolean {
  if (layout !== "depth") return false;
  if (!zArray || zArray.length < 2) return true;
  const first = Number(zArray[0]);
  const last = Number(zArray[zArray.length - 1]);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return true;
  return first < last;
}

const LON_NAME_RE = /^(lon|longitude|x|long|nav_lon|xc|xlon)$/i;
const LAT_NAME_RE = /^(lat|latitude|y|nav_lat|yc|ylat)$/i;
const LON_UNIT_RE = /^degrees?[_\s-]*(e|east)$/i;
const LAT_UNIT_RE = /^degrees?[_\s-]*(n|north)$/i;

/**
 * Automatically map non-standard dimension orders like (lon, lat) or (lon, lat, time)
 * to Browzarr's { x, y, z } axisMapping so longitude is always horizontal (X) and
 * latitude is always vertical (Y).
 */
export function detectGeographicAxisMapping(
  dimNames: string[],
  dimUnits?: (string | null | undefined)[]
): { x: number; y: number; z: number } {
  const rank = dimNames.length;
  if (rank < 2) return { x: -1, y: -1, z: -1 };

  let lonIdx = -1;
  let latIdx = -1;

  for (let i = 0; i < rank; i++) {
    const n = (dimNames[i] ?? "").trim();
    const u = (dimUnits?.[i] ?? "").trim();
    if (lonIdx < 0 && (LON_NAME_RE.test(n) || LON_UNIT_RE.test(u))) {
      lonIdx = i;
    } else if (latIdx < 0 && (LAT_NAME_RE.test(n) || LAT_UNIT_RE.test(u))) {
      latIdx = i;
    }
  }

  // Only override when both lon & lat are clearly detected and NOT already in standard last-two [lat, lon] order
  if (lonIdx < 0 || latIdx < 0 || lonIdx === latIdx) {
    return { x: -1, y: -1, z: -1 };
  }
  if (latIdx === rank - 2 && lonIdx === rank - 1) {
    return { x: -1, y: -1, z: -1 };
  }

  const remaining = Array.from({ length: rank }, (_, i) => i).filter(
    (i) => i !== lonIdx && i !== latIdx
  );
  const zIdx = remaining.length > 0 ? remaining[0] : -1;
  return { x: lonIdx, y: latIdx, z: zIdx };
}

export type SeriesKind = "timeseries" | "profile" | "none";

export interface SeriesAxisCapability {
  layout: VolumeAxisLayout;
  seriesKind: SeriesKind;
  zLength: number;
  /** File-level length of any time dimension in variable metadata (null if none declared) */
  timeDimLength: number | null;
  /** True when the variable has a declared time dimension with length <= 1 */
  isSingleTimestep: boolean;
  /** True ONLY when active 3D axis is time AND has >= 2 steps */
  canPlotTimeSeries: boolean;
  /** True ONLY when active 3D axis is depth/vertical AND has >= 2 levels */
  canPlotDepthProfile: boolean;
  /** True when extracting a 1D curve along the active 3rd axis is meaningful */
  canPlotAny1DSeries: boolean;
  /** True when annual mean over time is valid (time axis with >= 2 steps) */
  canComputeAnnualMean: boolean;
  /** True when monthly climatology / anomaly / seasonal means are valid (time axis with >= 12 steps) */
  canComputeClimatology: boolean;
  /** True when linear temporal trend is meaningful (time axis with >= 6 steps) */
  canComputeTrend: boolean;
}

/**
 * Universally inspects the active dataset slice and (optional) NetCDF/Zarr variable metadata
 * to decide whether Time Series, Depth Profile, Climatology, or Trend plotting is scientifically valid.
 *
 * Examples:
 * - GLOBAL_DO (time=1, depth=176, lat=545, lon=720) -> seriesKind='profile', canPlotTimeSeries=false, isSingleTimestep=true
 * - fCO2 (time=516, lat=180, lon=360) -> seriesKind='timeseries', canPlotTimeSeries=true, canComputeTrend=true
 * - Snapshot (time=1, lat=180, lon=360) or 2D (lat=180, lon=360) -> seriesKind='none', canPlotAny1DSeries=false
 * - Short 3-month (time=3, lat=180, lon=360) -> seriesKind='timeseries', canComputeClimatology=false, canComputeTrend=false
 */
export function getSeriesAxisCapability(params: {
  dataShape: ArrayLike<number>;
  isFlat: boolean;
  zDimName?: string;
  zDimUnit?: string;
  /** Optional raw z-axis index inside dataShape (defaults to 0 when rank >= 3) */
  zAxisIdx?: number;
  /** Optional full variable metadata array (`useGlobalStore.getState().zMeta`) */
  zMeta?: any;
  /** Active variable name for matching inside zMeta */
  variable?: string | null;
}): SeriesAxisCapability {
  const { dataShape, isFlat, zDimName, zDimUnit, zAxisIdx = 0, zMeta, variable } = params;
  const rank = dataShape.length;
  const has3D = !isFlat && rank >= 3;
  const zLenRaw = has3D ? Number(dataShape[zAxisIdx >= 0 && zAxisIdx < rank ? zAxisIdx : 0] ?? 0) : 1;
  const zLength = Number.isFinite(zLenRaw) && zLenRaw > 0 ? Math.floor(zLenRaw) : 1;
  const layout = detectVolumeAxisLayout(zDimName, zDimUnit);

  // Inspect full file/variable dimensions to detect a degenerate 4D time dimension (e.g. time = 1)
  let timeDimLength: number | null = null;
  if (Array.isArray(zMeta) && variable) {
    const entry = zMeta.find((m: any) => m?.name === variable);
    if (entry && Array.isArray(entry.dims)) {
      const tDim = entry.dims.find(
        (d: any) =>
          TIME_NAME_RE.test(String(d?.name ?? "").trim()) ||
          String(d?.units ?? "").toLowerCase().includes("since")
      );
      if (tDim && Number.isFinite(Number(tDim.len))) {
        timeDimLength = Number(tDim.len);
      }
    }
  }
  if (timeDimLength === null && layout === "time" && has3D) {
    timeDimLength = zLength;
  }

  const isSingleTimestep = timeDimLength !== null && timeDimLength <= 1;
  const canPlotTimeSeries = has3D && layout === "time" && zLength >= 2;
  const canPlotDepthProfile = has3D && layout === "depth" && zLength >= 2;
  const canPlotAny1DSeries = canPlotTimeSeries || canPlotDepthProfile;
  const seriesKind: SeriesKind = canPlotTimeSeries
    ? "timeseries"
    : canPlotDepthProfile
      ? "profile"
      : "none";

  return {
    layout,
    seriesKind,
    zLength,
    timeDimLength,
    isSingleTimestep,
    canPlotTimeSeries,
    canPlotDepthProfile,
    canPlotAny1DSeries,
    canComputeAnnualMean: canPlotTimeSeries && zLength >= 2,
    canComputeClimatology: canPlotTimeSeries && zLength >= 12,
    canComputeTrend: canPlotTimeSeries && zLength >= 6,
  };
}

/**
 * Resolves true NetCDF `{ depthIdx, timeIdx }` for region statistics / cropping across
 * 2D, 3D (time,lat,lon), 3D (depth,lat,lon), and 4D (time,depth,lat,lon) variables.
 */
export function resolveRegionSliceIndices(params: {
  dimNames: string[];
  dimUnits?: (string | null | undefined)[];
  zIdx: number;
  dataShape: ArrayLike<number>;
  animProg: number;
  axisMapping?: { x?: number; y?: number; z?: number };
  ndSlices?: Record<number, number | [number, number] | null | undefined> | null;
  fullShape?: number[];
}): { depthIdx: number; timeIdx: number } {
  const { dimNames, dimUnits, zIdx, dataShape, animProg, axisMapping, ndSlices, fullShape } = params;
  const rank = fullShape?.length || dimNames.length;
  const zLen = dataShape.length >= 3 ? Number(dataShape[0] ?? 1) : 1;
  const curZ = zLen > 1 ? Math.max(0, Math.min(zLen - 1, Math.round(animProg * (zLen - 1)))) : 0;

  let depthIdx = 0;
  let timeIdx = 0;

  if (dataShape.length >= 3 && zIdx >= 0 && zIdx < dimNames.length) {
    const layout = detectVolumeAxisLayout(dimNames[zIdx], dimUnits?.[zIdx] ?? undefined);
    if (layout === "depth") depthIdx = curZ;
    else timeIdx = curZ;
  }

  // Fill any collapsed 4th+ dimension from ndSlices (e.g. active time step on a 4D (time, depth, lat, lon) cube)
  if (rank >= 4 && ndSlices) {
    const mapped = [axisMapping?.x ?? -1, axisMapping?.y ?? -1, axisMapping?.z ?? -1];
    const active = mapped.map((v) => (Number.isInteger(v) && v >= 0 && v < rank ? v : -1));
    const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter((i) => !active.includes(i));
    for (let i = 0; i < active.length; i++) {
      if (active[i] < 0) active[i] = free.shift() ?? -1;
    }
    for (let d = 0; d < rank; d++) {
      if (active.includes(d)) continue;
      const sl = ndSlices[d];
      const val = Array.isArray(sl) ? sl[0] : typeof sl === "number" ? sl : 0;
      const maxLen = fullShape?.[d] ?? Infinity;
      const safe = Number.isFinite(val) ? Math.max(0, Math.min(Math.max(0, maxLen - 1), Math.floor(Number(val)))) : 0;
      const layout = detectVolumeAxisLayout(dimNames[d], dimUnits?.[d] ?? undefined);
      if (layout === "depth" && d !== zIdx) depthIdx = safe;
      else if (layout === "time" && d !== zIdx) timeIdx = safe;
    }
  }

  return { depthIdx, timeIdx };
}

/**
 * Builds an exact NetCDF hyperslab request for companion T/S variables when overlaying σ₀ or MLD
 * onto a vertical cross-section (supports 3D [depth,lat,lon] and 4D [time,depth,lat,lon] shapes).
 */
export function buildCompanionSliceRequest(params: {
  axis: "x" | "y";
  targetShape: number[] | undefined;
  activeShape: ArrayLike<number>;
  sliceIndex: number;
  dimNames: string[];
  dimUnits?: (string | null | undefined)[];
  ndSlices?: Record<number, number | [number, number] | null | undefined> | null;
  axisMapping?: { x?: number; y?: number; z?: number };
}): { starts: number[]; counts: number[]; rows: number; cols: number } | null {
  const { axis, targetShape, activeShape, sliceIndex, dimNames, dimUnits, ndSlices, axisMapping } = params;
  if (!Array.isArray(targetShape) || targetShape.length < 3 || activeShape.length < 3) return null;
  const nz = Number(activeShape[0]);
  const ny = Number(activeShape[1]);
  const nx = Number(activeShape[2]);
  if (!Number.isFinite(nz) || !Number.isFinite(ny) || !Number.isFinite(nx) || nz < 2 || ny < 1 || nx < 1) {
    return null;
  }

  const rank = targetShape.length;
  // Resolve [zDim, yDim, xDim] indices in targetShape
  const mapped = [axisMapping?.z ?? -1, axisMapping?.y ?? -1, axisMapping?.x ?? -1];
  const active = mapped.map((v) => (Number.isInteger(v) && v >= 0 && v < rank ? v : -1));
  const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter((i) => !active.includes(i));
  for (let i = 2; i >= 0; i--) {
    if (active[i] < 0) active[i] = free.shift() ?? -1;
  }
  const [dZ, dY, dX] = active;
  if (dZ < 0 || dY < 0 || dX < 0) return null;
  if (targetShape[dZ] !== nz || targetShape[dY] !== ny || targetShape[dX] !== nx) {
    return null;
  }

  const starts = new Array<number>(rank).fill(0);
  const counts = new Array<number>(rank).fill(1);
  // Set collapsed extra dims (e.g. time on 4D [time, depth, lat, lon]) from ndSlices
  for (let d = 0; d < rank; d++) {
    if (d === dZ || d === dY || d === dX) continue;
    const sl = ndSlices?.[d];
    const idx = Array.isArray(sl) ? sl[0] : typeof sl === "number" ? sl : 0;
    starts[d] = Number.isFinite(idx) ? Math.max(0, Math.min(targetShape[d] - 1, Math.floor(Number(idx)))) : 0;
    counts[d] = 1;
    // Keep non-collapsed check clean
    void dimNames[d];
    void dimUnits?.[d];
  }

  counts[dZ] = nz;
  counts[dY] = ny;
  counts[dX] = nx;

  if (axis === "x") {
    starts[dX] = Math.max(0, Math.min(nx - 1, Math.round(sliceIndex)));
    counts[dX] = 1;
  } else {
    starts[dY] = Math.max(0, Math.min(ny - 1, Math.round(sliceIndex)));
    counts[dY] = 1;
  }

  return {
    starts,
    counts,
    rows: nz,
    cols: axis === "x" ? ny : nx,
  };
}

export interface ToolSeriesCapabilities {
  hasTimeSeries: boolean;
  hasDepthProfile: boolean;
  timeLen: number;
  depthLen: number;
  timeDimIdx: number;
  depthDimIdx: number;
  /** True when the active loaded 3D Z axis itself is the time axis (instant in-memory TS) */
  isTimeActiveZ: boolean;
  /** True when the active loaded 3D Z axis itself is the depth axis (instant in-memory profile) */
  isDepthActiveZ: boolean;
}

/**
 * Unambiguously determines whether the currently loaded variable supports
 * Time Series extraction (timeLen >= 2) and/or Vertical Depth Profile extraction (depthLen >= 2),
 * across 2D, 3D (time/depth), 4D single-file, and multi-file time-merged datasets.
 */
export function getToolSeriesCapabilities(params: {
  dataShape: ArrayLike<number>;
  dimNames: string[];
  dimUnits?: (string | null | undefined)[];
  zIdx: number;
  zMeta?: any;
  variable?: string | null;
  multiFileInfo?: { fileCount: number; timeDim: string | null } | null;
}): ToolSeriesCapabilities {
  const { dataShape, dimNames, dimUnits, zIdx, zMeta, variable, multiFileInfo } = params;
  const entry = Array.isArray(zMeta) && variable ? zMeta.find((m: any) => m?.name === variable) : null;
  const metaDims: { name?: string; len?: number; units?: string }[] = Array.isArray(entry?.dims) ? entry.dims : [];
  const metaShape: number[] = Array.isArray(entry?.shape) ? entry.shape.map(Number) : [];
  const rank = Math.max(metaDims.length, metaShape.length, dimNames.length);

  let timeDimIdx = -1;
  let timeLen = 0;
  let depthDimIdx = -1;
  let depthLen = 0;

  for (let i = 0; i < rank; i++) {
    const nm = String(metaDims[i]?.name ?? dimNames[i] ?? "").trim();
    const un = String(metaDims[i]?.units ?? dimUnits?.[i] ?? "").trim();
    const rawLen = Number(metaDims[i]?.len ?? metaShape[i] ?? (i === zIdx && dataShape.length >= 3 ? dataShape[0] : 0));
    const len = Number.isFinite(rawLen) ? Math.floor(rawLen) : 0;

    if (DEPTH_NAME_RE.test(nm) || DEPTH_UNIT_RE.test(un)) {
      if (len > depthLen) {
        depthLen = len;
        depthDimIdx = i;
      }
    } else if (
      TIME_NAME_RE.test(nm) ||
      un.toLowerCase().includes("since") ||
      (multiFileInfo?.timeDim && nm === multiFileInfo.timeDim)
    ) {
      let effLen = len;
      if (multiFileInfo?.timeDim && nm === multiFileInfo.timeDim && multiFileInfo.fileCount > effLen) {
        effLen = multiFileInfo.fileCount;
      }
      if (effLen > timeLen) {
        timeLen = effLen;
        timeDimIdx = i;
      }
    }
  }

  // Fallback check on active loaded 3D Z axis if metadata omitted dim lengths
  const loadedZ = dataShape.length >= 3 ? Number(dataShape[0] ?? 0) : 0;
  const zLayout = zIdx >= 0 ? detectVolumeAxisLayout(dimNames[zIdx], dimUnits?.[zIdx] ?? undefined) : "time";
  if (loadedZ >= 2) {
    if (zLayout === "depth" && depthLen < loadedZ) {
      depthLen = loadedZ;
      if (depthDimIdx < 0) depthDimIdx = zIdx;
    } else if (zLayout === "time" && timeLen < loadedZ) {
      timeLen = loadedZ;
      if (timeDimIdx < 0) timeDimIdx = zIdx;
    }
  }

  return {
    hasTimeSeries: timeLen >= 2,
    hasDepthProfile: depthLen >= 2,
    timeLen,
    depthLen,
    timeDimIdx,
    depthDimIdx,
    isTimeActiveZ: loadedZ >= 2 && zLayout === "time",
    isDepthActiveZ: loadedZ >= 2 && zLayout === "depth",
  };
}

/**
 * Exact inverse of vertical depth-fraction mapping: converts a floating row index inside `zArr`
 * to a normalized display fraction in [0, 1] matching index / linear / log depth modes.
 */
export function zIndexToDisplayFrac(
  rowIdx: number,
  zArr: ArrayLike<number>,
  mode: "index" | "linear" | "log",
  zMin: number,
  zMax: number,
  zLogMin: number,
  zLogMax: number
): number {
  const n = zArr.length;
  if (n <= 1) return 0;
  const clamped = Math.max(0, Math.min(n - 1, rowIdx));
  if (mode === "index") return clamped / (n - 1);
  const lo = Math.floor(clamped);
  const hi = Math.min(n - 1, lo + 1);
  const t = clamped - lo;
  const zVal = Number(zArr[lo]) + (Number(zArr[hi]) - Number(zArr[lo])) * t;
  if (!Number.isFinite(zVal)) return clamped / (n - 1);
  if (mode === "log") {
    const floorVal = Math.pow(10, zLogMin);
    const lv = Math.log10(Math.max(zVal, floorVal));
    const span = zLogMax - zLogMin;
    return span > 0 ? Math.max(0, Math.min(1, (lv - zLogMin) / span)) : 0;
  }
  const span = zMax - zMin;
  return span > 0 ? Math.max(0, Math.min(1, (zVal - zMin) / span)) : 0;
}

/**
 * Computes the local Z coordinate (inside the Rx(-90°) depth-volume group, where +Z points UP)
 * for geographic coastlines / borders / lakes / rivers so they stay rigidly pinned to the
 * rendered volume's top or bottom surface across both manual `zRange` cropping and progressive
 * depth-stacking animations (never detaching or piercing through the volume).
 *
 * Matches `uniformUpdater.tsx` `u.flatBounds`:
 * - Bottom face of rendered slab = `(flipVerticalZ ? -zRange[1] : zRange[0]) * depthScale`
 * - Top face of rendered slab    = `(flipVerticalZ ? -zRange[0] : zRange[1]) * depthScale`
 */
export function computeVolumeDepthBorderZ(params: {
  borderSurface: "top" | "bottom";
  flipVerticalZ: boolean;
  zRange: readonly number[];
  depthScale: number;
  surfaceLift?: number;
}): number {
  const { borderSurface, flipVerticalZ, zRange, depthScale, surfaceLift = 0.004 } = params;
  const z0 = Number.isFinite(zRange[0]) ? zRange[0] : -1;
  const z1 = Number.isFinite(zRange[1]) ? zRange[1] : 1;
  if (borderSurface === "bottom") {
    return (flipVerticalZ ? -z1 : z0) * depthScale - surfaceLift;
  }
  return (flipVerticalZ ? -z0 : z1) * depthScale + surfaceLift;
}
