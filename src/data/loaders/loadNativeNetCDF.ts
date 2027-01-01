import { useGlobalStore } from '@/stores/GlobalStore';
import { useZarrStore } from '@/stores/ZarrStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useCacheStore } from '@/stores/CacheStore';
import { useColormapStore } from '@/stores/ColormapStore';
import { clearReprojCache } from '@/gpu/textures/ProjectionTexture';
import { IDENTITY_CONVERSION } from '@/lib/unitConversion';
import { abortActiveLoad, isAbortError } from '@/lib/loadAbort';
import { consumeSavedSparseSlice } from '@/lib/sparseComposite';
import { withSuppressedPrefsSave } from '@/lib/persistPrefs';
import { useLanguageStore } from '@/lib/i18n';
import { clearCurrentArrayMemo } from '@/lib/helpers';
import { clearPlane2DCache, clearVolumeFrameCache } from '@/data/zarr/GetArray';

export type SliceRequestPriority = 'foreground' | 'background';

export interface BatchSliceSpec {
  start?: number[];
  count?: number[];
  step?: number[];
  starts?: number[];
  counts?: number[];
}

export interface BatchSliceMetaItem {
  byteOffset: number;
  byteLength: number;
  shape: number[];
  min?: number | null;
  max?: number | null;
  nanCount?: number;
  error?: string;
}

export interface BatchSliceResultItem {
  data: Float32Array | null;
  shape: number[];
  min?: number | null;
  max?: number | null;
  nanCount?: number;
  error?: string;
}

export interface LinearTrendStats {
  slopePerYear: number;
  slopePerDecade: number;
  intercept: number;
  r2: number;
  pValue: number;
  n: number;
}

export interface TemporalFieldParams {
  variable: string;
  mode: string;
  depthIdx?: number | null;
  depthStart?: number | null;
  depthEnd?: number | null;
  targetMonth?: number | null;
  targetTimeIdx?: number | null;
  yearStart?: number | null;
  yearEnd?: number | null;
  stride?: number;
  baselineYearStart?: number | null;
  baselineYearEnd?: number | null;
  targetYearStart?: number | null;
  targetYearEnd?: number | null;
  epochAStart?: number | null;
  epochAEnd?: number | null;
  epochBStart?: number | null;
  epochBEnd?: number | null;
  deseasonalize?: boolean;
  trendMethod?: 'ols' | 'ols_ar1' | 'theil_sen';
}

export interface TemporalFieldMeta {
  [key: string]: any;
  effectiveSampledCount?: number;
  overlapWarning?: boolean;
  mkVarianceMethod?: string;
}

export interface ExportDerivedNetCDFParams {
  variable: string;
  outPath: string;
  data?: Float32Array;
  dataB64?: string;
  shape: [number, number] | [number, number, number] | number[];
  sigMask?: Uint8Array | null;
  sigMaskB64?: string | null;
  operation: string;
  title?: string;
  unit?: string;
  depthStartIdx?: number | null;
  depthEndIdx?: number | null;
  depthStart?: number | null;
  depthEnd?: number | null;
  latVals?: number[];
  lonVals?: number[];
  zVals?: number[];
  leadingAxis?: "depth" | "month" | "time";
}

export interface ExportDerivedNetCDFResult {
  outPath: string;
  bytesWritten: number;
  shape: number[];
  variable: string;
  hasSigMask: boolean;
}

export interface RegionProfileParams {
  variable: string;
  mode: "global" | "basin" | "bbox";
  basinId?: number;
  bbox?: [number, number, number, number];
  timeIdx?: number | null;
  yearStart?: number | null;
  yearEnd?: number | null;
  stride?: number;
  singlePoint?: boolean;
  pointLat?: number;
  pointLon?: number;
}

export interface RegionProfileResult {
  mode: "global" | "basin" | "bbox";
  label: string;
  unit: string;
  depthUnit: string;
  depths: (number | null)[];
  values: (number | null)[];
  stds: (number | null)[];
  validCounts: number[];
  totalCells: number;
  stepCount: number;
  elapsedMs: number;
}

export type VerticalDiagMetric =
  | "vertical_mean"
  | "column_inventory"
  | "iso_upper_depth"
  | "iso_lower_depth"
  | "iso_thickness"
  | "min_depth"
  | "max_depth";

export interface VerticalDiagParams {
  variable: string;
  metric: VerticalDiagMetric;
  depthMin?: number | null;
  depthMax?: number | null;
  threshold?: number | null;
  compare?: "le" | "ge" | "eq";
  timeIdx?: number | null;
  yearStart?: number | null;
  yearEnd?: number | null;
  stride?: number;
}

export interface VerticalDiagMeta {
  metric: VerticalDiagMetric;
  shape: [number, number];
  minVal: number;
  maxVal: number;
  unit: string;
  labelZh: string;
  labelEn: string;
  depthMin: number | null;
  depthMax: number | null;
  threshold: number | null;
  compare: "le" | "ge" | "eq";
  stepCount: number;
  elapsedMs: number;
}

export interface VerticalDiagResult {
  data: Float32Array;
  meta: VerticalDiagMeta;
}

export interface OmzVolumeSeriesParams {
  variable: string;
  threshold: number;
  compare?: "le" | "ge";
  mode: "global" | "basin" | "bbox";
  basinId?: number;
  bbox?: [number, number, number, number];
  depthMin?: number | null;
  depthMax?: number | null;
  yearStart?: number | null;
  yearEnd?: number | null;
  stride?: number;
  maxSteps?: number;
}

export interface OmzVolumeSeriesResult {
  mode: "global" | "basin" | "bbox";
  label: string;
  unit: string;
  threshold: number;
  compare: "le" | "ge";
  labels: string[];
  xValues: number[];
  volumeKm3: (number | null)[];
  areaKm2: (number | null)[];
  inventory: (number | null)[];
  volumeTrend: LinearTrendStats | null;
  areaTrend: LinearTrendStats | null;
  validCount: number;
  sampledCount?: number;
  totalCount?: number;
  elapsedMs: number;
}

export interface HovmollerParams {
  variable: string;
  kind: "depth_time" | "lon_time" | "lat_time";
  mode: "point" | "global" | "basin" | "bbox";
  lat?: number | null;
  lon?: number | null;
  basinId?: number;
  bbox?: [number, number, number, number];
  depthIdx?: number;
  depthMin?: number | null;
  depthMax?: number | null;
  yearStart?: number | null;
  yearEnd?: number | null;
  stride?: number;
}

export interface HovmollerResult {
  kind: "depth_time" | "lon_time" | "lat_time";
  mode: "point" | "global" | "basin" | "bbox";
  label: string;
  xAxisName: string;
  yAxisName: string;
  xUnit: string;
  yUnit: string;
  xValues: (number | null)[];
  xLabels: string[];
  yValues: (number | null)[];
  yLabels: string[];
  data: (number | null)[][];
  minVal: number | null;
  maxVal: number | null;
  unit: string;
  elapsedMs: number;
}

function bytesToBase64(bytes: Uint8Array): string {
  // Chunk size divisible by 3 avoids intermediate padding '=' and stack overflows on large arrays
  const chunkSize = 49152;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    let bin = '';
    for (let j = 0; j < sub.byteLength; j++) {
      bin += String.fromCharCode(sub[j]);
    }
    parts.push(btoa(bin));
  }
  return parts.join('');
}

export interface RegionTimeSeriesParams {
  variable: string;
  mode: "global" | "basin" | "bbox";
  basinId?: number;
  bbox?: [number, number, number, number];
  depthIdx?: number | null;
  yearStart?: number | null;
  yearEnd?: number | null;
  stride?: number;
}

export interface RegionTimeSeriesResult {
  mode: "global" | "basin" | "bbox";
  label: string;
  depth: number | null;
  depthUnit: string;
  unit: string;
  labels: string[];
  xValues: number[];
  values: (number | null)[];
  validCount: number;
  cellCount: number;
  trend: { slopePerYear: number; slopePerDecade: number; intercept: number; r2: number; pValue: number; n: number } | null;
}

export interface MultiInspectResult {
  totalInput: number;
  keptCount: number;
  skippedFiles: string[];
  keptPaths: string[];
  timeStart: string | null;
  timeEnd: string | null;
  missingMonths: string[];
  missingCount: number;
  commonVars: string[];
  sampleShape: number[] | null;
  gridConsistent: boolean;
  warnings: string[];
}

export interface RegionStatsResult {
  variable: string;
  unit: string;
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
  validCount: number;
  totalCount: number;
  gridRows: number;
  gridCols: number;
  mean: number | null;
  std: number | null;
  min: number | null;
  max: number | null;
  seriesLabels: string[];
  seriesValues: (number | null)[];
  seasonalCycle: (number | null)[] | null;
  trendPerDecade: number | null;
  pValue: number | null;
}

interface OpenResponse {
  ok: boolean;
  sessionId: string;
  path: string;
  paths?: string[];
  fileName: string;
  variables: Record<string, any>;
  globalAttributes: Record<string, any>;
  fullMetadata: any[];
  multiFileCount?: number;
  skippedFiles?: string[];
  timeDim?: string | null;
  timeCalendar?: string | null;
  dateStart?: string | null;
  dateEnd?: string | null;
  yearMin?: number | null;
  yearMax?: number | null;
  tPerFile?: number;
  cadence?: "annual" | "monthly" | "daily" | "irregular";
  availableMonths?: number[];
  detectedTime?: { label: string; source: string; year: number; month: number; day: number; precision: string } | null;
  error?: string;
}

const PURE_COORD_NAMES = new Set([
  'palette', 'crs', 'spatial_ref', 'climatology_bounds', 'tflag',
  'latitude', 'longitude', 'lat', 'lon', 'xlon', 'ylat',
  'lat_rho', 'lon_rho', 'lat_u', 'lon_u', 'lat_v', 'lon_v',
  'nav_lat', 'nav_lon', 'xlat_m', 'xlong_m', 'xlat', 'xlong',
  'tlat', 'tlong', 'tlon', 'ulat', 'ulong', 'ulon',
  'geolat', 'geolon', 'geolat_t', 'geolon_t', 'geolat_c', 'geolon_c',
  'glamt', 'gphit', 'glamu', 'gphiu',
  'bounds_time', 'time_bnds', 'lat_bnds', 'lon_bnds',
]);

function isPlottableVarInfo(name: string, metaMap: Map<string, any>): boolean {
  const low = name.toLowerCase();
  if (low.endsWith('_bnds') || low.endsWith('_bounds') || PURE_COORD_NAMES.has(low)) {
    return false;
  }
  const m = metaMap.get(name);
  if (m && Array.isArray(m.shape) && m.shape.length < 2) return false;
  // Filter profile QC / error / dPRES flags out of primary picker so DOXY_ADJUSTED/TEMP_ADJUSTED shine cleanly
  if (m?.gridType === 'profile_table' && /_(qc|error|dpres|flag)$/i.test(low)) return false;
  if (m?.gridType === 'profile_table' && /^(pres|pres_adjusted|deph|deph_corrected|depth|depth_adjusted|pressure)$/i.test(low)) return false;
  return true;
}

function getDesktopBridge(): { apiToken?: string; onOpenFile?: (cb: (p: string) => void) => void; setTitle?: (t: string) => void } | null {
  if (typeof window === 'undefined') return null;
  return (window as any).browzarrDesktop ?? null;
}

function getToken(explicitToken?: string): string {
  if (explicitToken) return explicitToken;
  const bridge = getDesktopBridge();
  return bridge?.apiToken ?? '';
}

export class NativeNetCDFClient {
  readonly isNative = true;
  private readonly sessionId: string;
  private readonly token: string;
  private readonly variables: Record<string, any>;
  private readonly globalAttributes: Record<string, any>;
  private readonly fullMetadata: any[];
  private readonly metaMap: Map<string, any>;
  private closed = false;

  constructor(data: OpenResponse, token: string) {
    this.sessionId = data.sessionId;
    this.token = token;
    this.variables = data.variables;
    this.globalAttributes = data.globalAttributes;
    this.fullMetadata = data.fullMetadata;
    this.metaMap = new Map(data.fullMetadata.map((m: any) => [m.name, m]));
    // P1-1: Ensure every dimension metadata entry preserves its coordinate variable's CF calendar
    for (const m of this.fullMetadata) {
      if (!Array.isArray(m?.dims)) continue;
      for (const d of m.dims) {
        if (!d || (typeof d.calendar === 'string' && d.calendar.trim())) continue;
        const coordMeta = this.metaMap.get(d.id ?? d.name) ?? this.metaMap.get(d.name);
        const rawCal = coordMeta?.calendar ?? coordMeta?.attributes?.calendar;
        if (typeof rawCal === 'string' && rawCal.trim()) {
          d.calendar = rawCal.trim();
        } else if (data.timeCalendar && data.timeDim && d.name === data.timeDim) {
          d.calendar = data.timeCalendar;
        }
      }
    }
  }

  private headers() {
    return {
      'Content-Type': 'application/json',
      'X-Browzarr-Token': this.token,
    };
  }

  getSessionId(): string {
    return this.sessionId;
  }

  async getVariables() {
    return this.variables;
  }

  async getGlobalAttributes() {
    return this.globalAttributes;
  }

  async getFullMetadata() {
    return this.fullMetadata;
  }

  async getVariableInfo(variable: string | number) {
    const key = typeof variable === 'number' ? this.fullMetadata[variable]?.name : variable;
    if (key && this.metaMap.has(key)) return this.metaMap.get(key);
    const res = await fetch('/api/nc/varinfo', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, variable: key ?? variable }),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `varinfo failed (${res.status})`);
    if (Array.isArray(json.info?.dims)) {
      for (const d of json.info.dims) {
        if (!d || (typeof d.calendar === 'string' && d.calendar.trim())) continue;
        const coordMeta = this.metaMap.get(d.id ?? d.name) ?? this.metaMap.get(d.name);
        const rawCal = coordMeta?.calendar ?? coordMeta?.attributes?.calendar;
        if (typeof rawCal === 'string' && rawCal.trim()) {
          d.calendar = rawCal.trim();
        }
      }
    }
    this.metaMap.set(json.info.name, json.info);
    return json.info;
  }

  async getVariableArray(
    variable: string | number | null,
    opts?: { signal?: AbortSignal; trackProgress?: boolean; priority?: SliceRequestPriority }
  ) {
    if (variable === null || variable === undefined) return new Float64Array([0]);
    const key = typeof variable === 'number' ? this.fullMetadata[variable]?.name : variable;
    if (!key) return new Float64Array([0]);
    return this.fetchBinary(key, null, null, opts);
  }

  async getSlicedVariableArray(
    variable: string,
    starts: number[],
    counts: number[],
    opts?: { signal?: AbortSignal; trackProgress?: boolean; priority?: SliceRequestPriority }
  ) {
    return this.fetchBinary(variable, starts, counts, opts);
  }

  async getSliceBinary(
    variable: string,
    starts: number[] | null,
    counts: number[] | null,
    opts?: { signal?: AbortSignal; trackProgress?: boolean; priority?: SliceRequestPriority }
  ): Promise<Float32Array | Float64Array> {
    return this.fetchBinary(variable, starts, counts, opts);
  }

  /**
   * Fetches a pre-normalized 3D Volume frame (`uint8` or `float16`) directly from
   * `/api/nc/volume_frame`, bypassing 4x-larger float32 transfers and client-side JS/Worker loops.
   * For `float16`, returns a `Uint16Array` holding raw IEEE-754 binary16 bits ready for
   * `THREE.Data3DTexture(..., THREE.HalfFloatType)`.
   */
  async getVolumeFrameBinary(
    variable: string,
    starts: number[],
    counts: number[],
    params: {
      minVal: number;
      maxVal: number;
      scalingFactor?: number;
      useF16?: boolean;
    },
    opts?: { signal?: AbortSignal; priority?: SliceRequestPriority }
  ): Promise<{ data: Uint8Array | Uint16Array; cacheHit: boolean; diskL2Enabled: boolean }> {
    if (this.closed) throw new Error('Dataset session is already closed');
    const signal = opts?.signal;
    const priority = opts?.priority ?? 'foreground';
    const outDtype = params.useF16 ? 'float16' : 'uint8';
    const res = await fetch('/api/nc/volume_frame', {
      method: 'POST',
      headers: {
        ...this.headers(),
        'X-Priority': priority,
      },
      body: JSON.stringify({
        sessionId: this.sessionId,
        variable,
        starts,
        counts,
        minVal: params.minVal,
        maxVal: params.maxVal,
        scalingFactor: params.scalingFactor ?? 0,
        outDtype,
      }),
      signal,
    });
    if (!res.ok) {
      let msg = `Volume frame read failed (HTTP ${res.status})`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const respDtype = (res.headers.get('X-Dtype') || outDtype).toLowerCase();
    const cacheHit = (res.headers.get('X-Cache') || '').toUpperCase() === 'HIT';
    const diskL2Enabled = res.headers.get('X-Disk-L2') === '1';
    const buf = await res.arrayBuffer();
    const data =
      respDtype === 'float16'
        ? new Uint16Array(buf, 0, Math.floor(buf.byteLength / 2))
        : new Uint8Array(buf, 0, buf.byteLength);
    return { data, cacheHit, diskL2Enabled };
  }

  async getSliceBatchBinary(
    varPath: string,
    slices: BatchSliceSpec[],
    opts?: { priority?: SliceRequestPriority; signal?: AbortSignal }
  ): Promise<BatchSliceResultItem[]> {
    if (this.closed) throw new Error('Dataset session is already closed');
    if (!slices.length) return [];
    const priority = opts?.priority ?? 'foreground';
    const signal = opts?.signal;
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const normalizedSlices = slices.map((s) => {
      const start = s.start ?? s.starts ?? [];
      const count = s.count ?? s.counts ?? [];
      return {
        start,
        count,
        ...(s.step ? { step: s.step } : {}),
      };
    });

    const fallbackSingle = async (): Promise<BatchSliceResultItem[]> => {
      const results: BatchSliceResultItem[] = new Array(normalizedSlices.length);
      let cursor = 0;
      const concurrency = Math.min(4, normalizedSlices.length);
      const run = async () => {
        while (cursor < normalizedSlices.length) {
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          const cur = cursor++;
          const spec = normalizedSlices[cur];
          try {
            const arr = await this.getSliceBinary(varPath, spec.start, spec.count, { signal, priority });
            const f32 = arr instanceof Float32Array ? arr : new Float32Array(arr);
            results[cur] = {
              data: f32,
              shape: spec.count.filter((c) => c > 1),
            };
          } catch (err) {
            if (signal?.aborted || isAbortError(err)) throw err;
            results[cur] = {
              data: null,
              shape: [],
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }
      };
      await Promise.all(Array.from({ length: concurrency }, () => run()));
      return results;
    };

    let res: Response;
    try {
      res = await fetch('/api/nc/slice_batch', {
        method: 'POST',
        headers: {
          ...this.headers(),
          'X-Priority': priority,
        },
        body: JSON.stringify({
          sessionId: this.sessionId,
          varPath,
          slices: normalizedSlices,
        }),
        signal,
      });
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      return fallbackSingle();
    }

    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return fallbackSingle();
    }
    if (!res.ok) {
      let msg = `Batch slice read failed (HTTP ${res.status})`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }

    const metaRaw = res.headers.get('X-Batch-Meta');
    if (!metaRaw) {
      return fallbackSingle();
    }
    const metas = JSON.parse(metaRaw) as BatchSliceMetaItem[];
    const buf = await res.arrayBuffer();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    return metas.map((m) => {
      if (m.error || !Number.isFinite(m.byteLength) || m.byteLength <= 0) {
        return {
          data: null,
          shape: Array.isArray(m.shape) ? m.shape : [],
          min: m.min,
          max: m.max,
          nanCount: m.nanCount,
          error: m.error,
        };
      }
      const offset = Number(m.byteOffset ?? 0);
      const length = Number(m.byteLength);
      if (offset < 0 || offset + length > buf.byteLength) {
        return {
          data: null,
          shape: Array.isArray(m.shape) ? m.shape : [],
          error: 'Malformed batch slice byte bounds',
        };
      }
      const elemCount = Math.floor(length / 4);
      const data =
        offset % 4 === 0
          ? new Float32Array(buf, offset, elemCount)
          : new Float32Array(buf.slice(offset, offset + elemCount * 4));
      return {
        data,
        shape: Array.isArray(m.shape) ? m.shape : [],
        min: m.min,
        max: m.max,
        nanCount: m.nanCount,
      };
    });
  }

  async getGridSlice(variable: string, starts: number[] | null, counts: number[] | null, rowStart: number, colStart: number, rowCount = 40, colCount = 20) {
    if (this.closed) throw new Error('Dataset session is already closed');
    const res = await fetch('/api/nc/grid_slice', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, variable, starts, counts, rowStart, colStart, rowCount, colCount }),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `grid_slice failed (${res.status})`);
    return json as {
      values: (number | null)[][];
      rowStart: number;
      colStart: number;
      stats: { rows: number; cols: number; nanCount: number; min: number | null; max: number | null; mean: number | null };
    };
  }

  async getPointTimeSeries(params: {
    variable: string;
    latIdx: number;
    lonIdx: number;
    depthIdx?: number | null;
    yearStart?: number | null;
    yearEnd?: number | null;
    stride?: number;
  }, opts?: { signal?: AbortSignal }) {
    if (this.closed) throw new Error('Dataset session is already closed');
    const res = await fetch('/api/nc/point_timeseries', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, ...params }),
      signal: opts?.signal,
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `point_timeseries failed (${res.status})`);
    return json as {
      variable: string;
      lat: number;
      lon: number;
      latIdx: number;
      lonIdx: number;
      depth: number | null;
      depthIdx: number | null;
      depthUnit: string;
      unit: string;
      labels: string[];
      xValues: number[];
      values: (number | null)[];
      validCount: number;
      sampledCount: number;
      totalCount: number;
      trend: { slopePerYear: number; slopePerDecade: number; intercept: number; r2: number; pValue: number; n: number } | null;
      elapsedMs: number;
    };
  }

  async getRegionTimeSeries(
    params: RegionTimeSeriesParams,
    opts?: { signal?: AbortSignal }
  ): Promise<RegionTimeSeriesResult> {
    if (this.closed) throw new Error('Dataset session is already closed');
    const res = await fetch('/api/nc/region_timeseries', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, ...params }),
      signal: opts?.signal,
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `region_timeseries failed (${res.status})`);
    return {
      mode: json.mode,
      label: json.label,
      depth: json.depth ?? null,
      depthUnit: json.depthUnit ?? '',
      unit: json.unit ?? '',
      labels: Array.isArray(json.labels) ? json.labels : [],
      xValues: Array.isArray(json.xValues) ? json.xValues : [],
      values: Array.isArray(json.values) ? json.values : [],
      validCount: Number(json.validCount ?? 0),
      cellCount: Number(json.cellCount ?? 0),
      trend: json.trend ?? null,
    };
  }

  async prefetchSlices(
    variable: string,
    slices: { starts: number[]; counts: number[] }[],
    opts?: { replaceQueue?: boolean; signal?: AbortSignal }
  ): Promise<{ queued: number; alreadyCached: number; cachedCount: number } | null> {
    if (this.closed || !slices.length) return null;
    try {
      const res = await fetch('/api/nc/prefetch', {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          sessionId: this.sessionId,
          variable,
          slices,
          replaceQueue: Boolean(opts?.replaceQueue),
        }),
        signal: opts?.signal,
      });
      if (!res.ok) return null;
      const json = await res.json();
      if (!json?.ok) return null;
      return {
        queued: Number(json.queued ?? 0),
        alreadyCached: Number(json.alreadyCached ?? 0),
        cachedCount: Number(json.cachedCount ?? 0),
      };
    } catch {
      return null;
    }
  }

  async getPointProfile(params: {
    variable: string;
    latIdx: number;
    lonIdx: number;
    timeIdx?: number;
  }, opts?: { signal?: AbortSignal }) {
    if (this.closed) throw new Error('Dataset session is already closed');
    const res = await fetch('/api/nc/point_profile', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, ...params }),
      signal: opts?.signal,
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `point_profile failed (${res.status})`);
    return json as {
      variable: string;
      lat: number;
      lon: number;
      latIdx: number;
      lonIdx: number;
      timeIdx: number;
      timeLabel: string;
      depthUnit: string;
      unit: string;
      depths: number[];
      values: (number | null)[];
      validCount: number;
      totalCount: number;
      min: number | null;
      max: number | null;
      mean: number | null;
      surfaceVal: number | null;
      bottomVal: number | null;
      elapsedMs: number;
    };
  }

  async getTemporalField(
    params: TemporalFieldParams,
    opts?: {
      onProgress?: (p: {
        done: number;
        total: number;
        pct: number;
        currentLabel: string;
        elapsedMs: number;
        etaMs: number | null;
        cached: boolean;
      }) => void;
      signal?: AbortSignal;
      onJobId?: (jobId: string) => void;
    }
  ): Promise<{ data: Float32Array; sigMask: Uint8Array | null; meta: TemporalFieldMeta }> {
    if (this.closed) throw new Error('Dataset session is already closed');

    // Use async job endpoints when progress callback is requested (non-blocking + cancellable)
    if (opts?.onProgress) {
      const startRes = await fetch('/api/nc/temporal_field_start', {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ sessionId: this.sessionId, ...params }),
        signal: opts.signal,
      });
      const startJson = await startRes.json();
      if (!startRes.ok || !startJson?.ok || !startJson?.jobId) {
        throw new Error(startJson?.error || `temporal_field_start failed (${startRes.status})`);
      }
      const jobId = String(startJson.jobId);
      opts.onJobId?.(jobId);

      const cancelRemote = () => {
        void fetch('/api/nc/temporal_field_cancel', {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify({ jobId }),
        }).catch(() => {});
      };
      if (opts.signal) {
        if (opts.signal.aborted) {
          cancelRemote();
          throw new DOMException('Cancelled', 'AbortError');
        }
        opts.signal.addEventListener('abort', cancelRemote, { once: true });
      }
      try {
        while (true) {
          if (opts.signal?.aborted) {
            cancelRemote();
            throw new DOMException('Cancelled', 'AbortError');
          }
          const stRes = await fetch('/api/nc/temporal_field_status', {
            method: 'POST',
            headers: this.headers(),
            body: JSON.stringify({ jobId }),
            signal: opts.signal,
          });
          const st = await stRes.json();
          if (!stRes.ok || !st?.ok) {
            throw new Error(st?.error || `temporal_field_status failed (${stRes.status})`);
          }
          opts.onProgress({
            done: Number(st.done ?? 0),
            total: Number(st.total ?? 0),
            pct: Number(st.pct ?? 0),
            currentLabel: String(st.currentLabel ?? ''),
            elapsedMs: Number(st.elapsedMs ?? 0),
            etaMs: typeof st.etaMs === 'number' ? st.etaMs : null,
            cached: Boolean(st.cached),
          });
          if (st.status === 'done') break;
          if (st.status === 'cancelled') throw new DOMException('Cancelled', 'AbortError');
          if (st.status === 'error') throw new Error(st.error || 'Temporal computation failed');
          await new Promise((r) => setTimeout(r, 180));
        }

        const res = await fetch('/api/nc/temporal_field_result', {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify({ jobId }),
          signal: opts.signal,
        });
        if (!res.ok) {
          let msg = `temporal_field_result failed (HTTP ${res.status})`;
          try {
            const j = await res.json();
            if (j?.error) msg = j.error;
          } catch {}
          throw new Error(msg);
        }
        const metaRaw = res.headers.get('X-Meta') || '{}';
        const meta = JSON.parse(metaRaw);
        const buf = await res.arrayBuffer();
        const sigBytes = Number(meta.sigBytes ?? 0);
        if (!Number.isFinite(sigBytes) || sigBytes < 0 || sigBytes > buf.byteLength) {
          throw new Error('Malformed temporal_field response payload');
        }
        const dataLen = buf.byteLength - sigBytes;
        const data = new Float32Array(buf, 0, Math.floor(dataLen / 4));
        const sigMask = sigBytes > 0 ? new Uint8Array(buf, dataLen, sigBytes) : null;
        return { data, sigMask, meta };
      } finally {
        if (opts.signal) opts.signal.removeEventListener('abort', cancelRemote);
      }
    }

    const res = await fetch('/api/nc/temporal_field', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, ...params }),
      signal: opts?.signal,
    });
    if (!res.ok) {
      let msg = `temporal_field failed (HTTP ${res.status})`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {}
      throw new Error(msg);
    }
    const metaRaw = res.headers.get('X-Meta') || '{}';
    const meta = JSON.parse(metaRaw);
    const buf = await res.arrayBuffer();
    const sigBytes = Number(meta.sigBytes ?? 0);
    if (!Number.isFinite(sigBytes) || sigBytes < 0 || sigBytes > buf.byteLength) {
      throw new Error('Malformed temporal_field response payload');
    }
    const dataLen = buf.byteLength - sigBytes;
    const data = new Float32Array(buf, 0, Math.floor(dataLen / 4));
    const sigMask = sigBytes > 0 ? new Uint8Array(buf, dataLen, sigBytes) : null;
    return { data, sigMask, meta };
  }

  async queryProfileTable(params: {
    action: 'summary' | 'profile' | 'section';
    variable?: string;
    profIdx?: number;
    sortBy?: 'index' | 'lat' | 'lon';
  }) {
    if (this.closed) throw new Error('Dataset session is already closed');
    const res = await fetch('/api/nc/profile_table', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, ...params }),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `profile_table failed (${res.status})`);
    return json;
  }

  async getRegionStats(params: {
    variable: string;
    latMin: number;
    latMax: number;
    lonMin: number;
    lonMax: number;
    depthIdx?: number | null;
    timeIdx?: number | null;
    maxSteps?: number;
  }, opts?: { signal?: AbortSignal }): Promise<RegionStatsResult> {
    if (this.closed) throw new Error('Dataset session is already closed');
    const res = await fetch('/api/nc/region_stats', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, ...params }),
      signal: opts?.signal,
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `region_stats failed (${res.status})`);
    return json as RegionStatsResult;
  }

  async cropExportNetCDF(params: {
    variable: string;
    latMin: number;
    latMax: number;
    lonMin: number;
    lonMax: number;
    outPath: string;
    depthIdx?: number | null;
    timeIdx?: number | null;
  }): Promise<{ outPath: string; bytesWritten: number; shape: number[] }> {
    if (this.closed) throw new Error('Dataset session is already closed');
    const res = await fetch('/api/nc/crop_export', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, ...params }),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `crop_export failed (${res.status})`);
    return json;
  }

  async exportDerivedNetCDF(
    params: ExportDerivedNetCDFParams,
    opts?: { signal?: AbortSignal }
  ): Promise<ExportDerivedNetCDFResult> {
    if (this.closed) throw new Error('Dataset session is already closed');

    const parseExportResponse = async (res: Response): Promise<ExportDerivedNetCDFResult> => {
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error || `export_derived_nc failed (${res.status})`);
      return {
        outPath: String(json.outPath),
        bytesWritten: Number(json.bytesWritten),
        shape: Array.isArray(json.shape) ? json.shape : [],
        variable: String(json.variable ?? params.variable),
        hasSigMask: Boolean(json.hasSigMask),
      };
    };

    // Fast zero-base64 binary upload path (eliminates 256M-iteration string loop & ~1.5 GB RAM spike)
    if (params.data && !params.dataB64 && !params.sigMaskB64) {
      const dataBytes = new Uint8Array(params.data.buffer, params.data.byteOffset, params.data.byteLength);
      const sigBytes = params.sigMask
        ? new Uint8Array(params.sigMask.buffer, params.sigMask.byteOffset, params.sigMask.byteLength)
        : null;
      const meta: Record<string, any> = {
        sessionId: this.sessionId,
        variable: params.variable,
        outPath: params.outPath,
        shape: params.shape,
        operation: params.operation,
        dataByteLength: dataBytes.byteLength,
        sigMaskByteLength: sigBytes ? sigBytes.byteLength : 0,
        dataBytes: dataBytes.byteLength,
        sigBytes: sigBytes ? sigBytes.byteLength : 0,
        ...(params.title !== undefined ? { title: params.title } : {}),
        ...(params.unit !== undefined ? { unit: params.unit } : {}),
        ...(params.depthStartIdx !== undefined ? { depthStartIdx: params.depthStartIdx } : {}),
        ...(params.depthEndIdx !== undefined ? { depthEndIdx: params.depthEndIdx } : {}),
        ...(params.depthStart !== undefined ? { depthStart: params.depthStart } : {}),
        ...(params.depthEnd !== undefined ? { depthEnd: params.depthEnd } : {}),
        ...(params.latVals !== undefined ? { latVals: params.latVals } : {}),
        ...(params.lonVals !== undefined ? { lonVals: params.lonVals } : {}),
        ...(params.zVals !== undefined ? { zVals: params.zVals } : {}),
        ...(params.leadingAxis !== undefined ? { leadingAxis: params.leadingAxis } : {}),
      };
      const encodedMeta = encodeURIComponent(JSON.stringify(meta));
      // Keep X-Export-Meta safely below Python http.server 64 KB header line cap
      if (encodedMeta.length <= 56_000) {
        let bodyBytes: Uint8Array;
        if (sigBytes && sigBytes.byteLength > 0) {
          bodyBytes = new Uint8Array(dataBytes.byteLength + sigBytes.byteLength);
          bodyBytes.set(dataBytes, 0);
          bodyBytes.set(sigBytes, dataBytes.byteLength);
        } else {
          bodyBytes = dataBytes;
        }
        const binHeaders = {
          'Content-Type': 'application/octet-stream',
          'X-Browzarr-Token': this.token,
          'X-Export-Meta': encodedMeta,
        };
        let fallbackToJson = false;
        try {
          let binRes = await fetch('/api/nc/export_nc', {
            method: 'POST',
            headers: binHeaders,
            body: bodyBytes as unknown as BodyInit,
            signal: opts?.signal,
          });
          if (binRes.status === 404 || binRes.status === 405) {
            // Try binary upload against /api/nc/export_derived_nc as well
            binRes = await fetch('/api/nc/export_derived_nc', {
              method: 'POST',
              headers: binHeaders,
              body: bodyBytes as unknown as BodyInit,
              signal: opts?.signal,
            });
          }
          if (binRes.status === 415 || binRes.status === 400 || binRes.status === 404 || binRes.status === 405) {
            fallbackToJson = true;
          } else {
            return await parseExportResponse(binRes);
          }
        } catch (err) {
          if (opts?.signal?.aborted || isAbortError(err)) throw err;
          // Graceful fallback to JSON if legacy backend / mock transport rejects binary body
          fallbackToJson = true;
        }
        if (!fallbackToJson) {
          throw new Error('Unexpected exportDerivedNetCDF state');
        }
      }
    }

    let dataB64 = params.dataB64;
    if (!dataB64) {
      if (!params.data) throw new Error('exportDerivedNetCDF requires data (Float32Array) or dataB64');
      dataB64 = bytesToBase64(new Uint8Array(params.data.buffer, params.data.byteOffset, params.data.byteLength));
    }
    let sigMaskB64 = params.sigMaskB64 ?? null;
    if (!sigMaskB64 && params.sigMask) {
      sigMaskB64 = bytesToBase64(new Uint8Array(params.sigMask.buffer, params.sigMask.byteOffset, params.sigMask.byteLength));
    }
    const payload = {
      sessionId: this.sessionId,
      variable: params.variable,
      outPath: params.outPath,
      dataB64,
      shape: params.shape,
      ...(sigMaskB64 ? { sigMaskB64 } : {}),
      operation: params.operation,
      ...(params.title !== undefined ? { title: params.title } : {}),
      ...(params.unit !== undefined ? { unit: params.unit } : {}),
      ...(params.depthStartIdx !== undefined ? { depthStartIdx: params.depthStartIdx } : {}),
      ...(params.depthEndIdx !== undefined ? { depthEndIdx: params.depthEndIdx } : {}),
      ...(params.depthStart !== undefined ? { depthStart: params.depthStart } : {}),
      ...(params.depthEnd !== undefined ? { depthEnd: params.depthEnd } : {}),
      ...(params.latVals !== undefined ? { latVals: params.latVals } : {}),
      ...(params.lonVals !== undefined ? { lonVals: params.lonVals } : {}),
      ...(params.zVals !== undefined ? { zVals: params.zVals } : {}),
      ...(params.leadingAxis !== undefined ? { leadingAxis: params.leadingAxis } : {}),
    };
    const res = await fetch('/api/nc/export_derived_nc', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(payload),
      signal: opts?.signal,
    });
    return parseExportResponse(res);
  }

  async getRegionProfile(
    params: RegionProfileParams,
    opts?: { signal?: AbortSignal }
  ): Promise<RegionProfileResult> {
    if (this.closed) throw new Error('Dataset session is already closed');
    const res = await fetch('/api/nc/region_profile', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, ...params }),
      signal: opts?.signal,
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `region_profile failed (${res.status})`);
    return {
      mode: json.mode,
      label: String(json.label ?? ''),
      unit: String(json.unit ?? ''),
      depthUnit: String(json.depthUnit ?? ''),
      depths: Array.isArray(json.depths) ? json.depths : [],
      values: Array.isArray(json.values) ? json.values : [],
      stds: Array.isArray(json.stds) ? json.stds : [],
      validCounts: Array.isArray(json.validCounts) ? json.validCounts : [],
      totalCells: Number(json.totalCells ?? 0),
      stepCount: Number(json.stepCount ?? 0),
      elapsedMs: Number(json.elapsedMs ?? 0),
    };
  }

  async getVerticalDiag(
    params: VerticalDiagParams,
    opts?: { signal?: AbortSignal }
  ): Promise<VerticalDiagResult> {
    if (this.closed) throw new Error('Dataset session is already closed');
    const res = await fetch('/api/nc/vertical_diag', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, ...params }),
      signal: opts?.signal,
    });
    if (!res.ok) {
      let msg = `vertical_diag failed (HTTP ${res.status})`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {}
      throw new Error(msg);
    }
    const metaRaw = res.headers.get('X-Meta') || '{}';
    const meta = JSON.parse(metaRaw) as VerticalDiagMeta;
    const buf = await res.arrayBuffer();
    const data = new Float32Array(buf, 0, Math.floor(buf.byteLength / 4));
    return { data, meta };
  }

  async getOmzVolumeSeries(
    params: OmzVolumeSeriesParams,
    opts?: { signal?: AbortSignal }
  ): Promise<OmzVolumeSeriesResult> {
    if (this.closed) throw new Error('Dataset session is already closed');
    const res = await fetch('/api/nc/omz_volume_series', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, ...params }),
      signal: opts?.signal,
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `omz_volume_series failed (${res.status})`);
    return {
      mode: json.mode,
      label: String(json.label ?? ''),
      unit: String(json.unit ?? ''),
      threshold: Number(json.threshold),
      compare: json.compare === 'ge' ? 'ge' : 'le',
      labels: Array.isArray(json.labels) ? json.labels : [],
      xValues: Array.isArray(json.xValues) ? json.xValues : [],
      volumeKm3: Array.isArray(json.volumeKm3) ? json.volumeKm3 : [],
      areaKm2: Array.isArray(json.areaKm2) ? json.areaKm2 : [],
      inventory: Array.isArray(json.inventory) ? json.inventory : [],
      volumeTrend: json.volumeTrend ?? null,
      areaTrend: json.areaTrend ?? null,
      validCount: Number(json.validCount ?? 0),
      ...(json.sampledCount !== undefined ? { sampledCount: Number(json.sampledCount) } : {}),
      ...(json.totalCount !== undefined ? { totalCount: Number(json.totalCount) } : {}),
      elapsedMs: Number(json.elapsedMs ?? 0),
    };
  }

  async getHovmoller(
    params: HovmollerParams,
    opts?: { signal?: AbortSignal }
  ): Promise<HovmollerResult> {
    if (this.closed) throw new Error('Dataset session is already closed');
    const res = await fetch('/api/nc/hovmoller', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId, ...params }),
      signal: opts?.signal,
    });
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `hovmoller failed (${res.status})`);
    return {
      kind: json.kind,
      mode: json.mode,
      label: String(json.label ?? ''),
      xAxisName: String(json.xAxisName ?? ''),
      yAxisName: String(json.yAxisName ?? ''),
      xUnit: String(json.xUnit ?? ''),
      yUnit: String(json.yUnit ?? ''),
      xValues: Array.isArray(json.xValues) ? json.xValues : [],
      xLabels: Array.isArray(json.xLabels) ? json.xLabels : [],
      yValues: Array.isArray(json.yValues) ? json.yValues : [],
      yLabels: Array.isArray(json.yLabels) ? json.yLabels : [],
      data: Array.isArray(json.data) ? json.data : [],
      minVal: typeof json.minVal === 'number' ? json.minVal : null,
      maxVal: typeof json.maxVal === 'number' ? json.maxVal : null,
      unit: String(json.unit ?? ''),
      elapsedMs: Number(json.elapsedMs ?? 0),
    };
  }

  private async fetchBinary(
    variable: string,
    starts: number[] | null,
    counts: number[] | null,
    opts?: { signal?: AbortSignal; trackProgress?: boolean; priority?: SliceRequestPriority }
  ): Promise<Float32Array | Float64Array> {
    if (this.closed) throw new Error('Dataset session is already closed');
    const signal = opts?.signal;
    const trackProgress = Boolean(opts?.trackProgress);
    const priority = opts?.priority ?? 'foreground';
    const res = await fetch('/api/nc/slice', {
      method: 'POST',
      headers: {
        ...this.headers(),
        'X-Priority': priority,
      },
      body: JSON.stringify({ sessionId: this.sessionId, variable, starts, counts }),
      signal,
    });
    if (!res.ok) {
      let msg = `Slice read failed (HTTP ${res.status})`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    const dtype = res.headers.get('X-Dtype') || 'float32';
    const contentLen = Number(res.headers.get('Content-Length') || 0);

    let buf: ArrayBuffer;
    if (res.body && Number.isFinite(contentLen) && contentLen > 0) {
      const reader = res.body.getReader();
      let out = new Uint8Array(contentLen);
      let received = 0;
      let lastReport = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (received + value.byteLength > out.byteLength) {
          const nextCap = Math.max(received + value.byteLength, out.byteLength * 2);
          const grown = new Uint8Array(nextCap);
          grown.set(out.subarray(0, received), 0);
          out = grown;
        }
        out.set(value, received);
        received += value.byteLength;
        const now = performance.now();
        if (trackProgress && (now - lastReport >= 40 || received >= contentLen)) {
          lastReport = now;
          const pct = Math.max(1, Math.min(92, Math.round((received / Math.max(contentLen, received)) * 92)));
          useGlobalStore.getState().setProgress(pct);
        }
      }
      buf = received === out.byteLength ? out.buffer : out.subarray(0, received).slice().buffer;
    } else {
      buf = await res.arrayBuffer();
      if (trackProgress) useGlobalStore.getState().setProgress(92);
    }
    const elemBytes = dtype === 'float64' ? 8 : 4;
    const elemCount = Math.floor(buf.byteLength / elemBytes);
    return dtype === 'float64' ? new Float64Array(buf, 0, elemCount) : new Float32Array(buf, 0, elemCount);
  }

  markClosed() {
    this.closed = true;
  }

  isClosed(): boolean {
    return this.closed;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    fetch('/api/nc/close', {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ sessionId: this.sessionId }),
    }).catch(() => {});
  }
}

export function isNativeBackendAvailable(): boolean {
  return Boolean(getDesktopBridge()?.apiToken);
}

let _openGeneration = 0;

/**
 * Clears all dataset-scoped textures, overlays, CRS, playback, and analysis state
 * when switching files (shared by Native NetCDF, WASM NetCDF, and GeoTIFF loaders).
 */
export function clearDatasetScopedState() {
  abortActiveLoad();
  consumeSavedSparseSlice();
  usePlotStore.getState().triggerAbortTemporal();

  // Reclaim previous dataset's chunk LRU, 2D plane LRU, stitched memo, reprojection LUTs, and raw texture buffer so
  // repeatedly opening different NetCDF/MAT files never accumulates multi-GB heap pressure.
  try { useCacheStore.getState().cache.clear(); } catch {}
  clearPlane2DCache();
  clearVolumeFrameCache();
  clearCurrentArrayMemo();
  clearReprojCache();

  const gs = useGlobalStore.getState();
  gs.setGear1ActivePlane(null);
  gs.setMainTextures(undefined);
  gs.setRemapTexture(undefined);
  gs.setRemapBorders(undefined);
  gs.setTextureData(new Uint8Array(1));

  useAnalysisStore.setState({
    analysisMode: false,
    analysisArray: new Uint8Array(1),
    analysisShape: [],
    analysisDim: null,
    analysisInfo: undefined,
    valueScalesOrig: null,
    originalScalingFactor: null,
    useEditor: false,
    showAnalysisPanel: false,
  });

  const prevOrigMeta = usePlotStore.getState().origFieldMeta;
  const prevDiffMeta = usePlotStore.getState().diffMeta;
  if (prevOrigMeta) {
    withSuppressedPrefsSave(() => {
      const cm = useColormapStore.getState();
      cm.setFlipColormap(prevOrigMeta.flipColormap);
      cm.setColormapName(prevOrigMeta.colormapName);
    });
  } else if (prevDiffMeta?.origColormapName) {
    withSuppressedPrefsSave(() => {
      const cm = useColormapStore.getState();
      cm.setFlipColormap(Boolean(prevDiffMeta.origFlipColormap));
      cm.setColormapName(prevDiffMeta.origColormapName!);
    });
  }

  usePlotStore.setState({
    nativeCRS: undefined,
    destCRS: undefined,
    playingCollapsedDim: null,
    animate: false,
    selectedBasinId: 0,
    customRegionBox: null,
    boxDrawMode: false,
    qcOutlierMarkers: [],
    focusLonLat: null,
    surfaceMarkers: [],
    playbackStatus: null,
    temporalMode: 'raw',
    temporalSigMask: null,
    origFieldMeta: null,
    diffMeta: null,
    probePinned: false,
    probeInfo: null,
    showCrossSection: false,
    showSliceX: false,
    showSliceY: false,
    showSliceZ: false,
    transectMode: false,
    transectPoints: [],
    showIsoSurface: false,
    cScale: 1,
    cOffset: 0,
    unitConversion: IDENTITY_CONVERSION,
    hoverCoord: null,
    sliceDragLabel: null,
    showVectorOverlay: false,
    vectorUName: null,
    vectorVName: null,
    vectorLoading: false,
    geoFocusExtent: { lon: null, lat: null },
    showArrayGrid: false,
    showSplitCompare: false,
    showPythonExportModal: false,
    profileViewer: { varName: null, active: false },
    sparseInfo: null,
    sparseViewMode: 'slice',
    sparseBoost: false,
    exportBbox: null,
    maskValue: 0,
    fillValue: undefined,
    colorScale: undefined,
    xSlice: [0, null],
    ySlice: [0, null],
    zSlice: [0, null],
  });

  useGlobalStore.setState({
    timeSeries: {},
    dimCoords: {},
    textureArrayDepths: [1, 1, 1],
    variable: undefined,
    variable2: undefined,
    bivariate: false,
    idx4D: null,
    plotOn: false,
    isFlat: false,
    transferFunc: (x: number) => x,
  });

  useZarrStore.setState({
    axisMapping: { x: -1, y: -1, z: -1 },
    ndSlices: [],
    xSlice: [0, null],
    ySlice: [0, null],
    zSlice: [0, null],
    activeCacheKeys: {},
    cachedSliceSignature: '',
  });
}

function resetDatasetScopedStores(data: OpenResponse, client: NativeNetCDFClient, activeFilePaths: string[], multiFileInfo: any, skipOldClose = false) {
  if (!skipOldClose) {
    useZarrStore.getState().ncModule?.close();
  }
  clearDatasetScopedState();
  usePlotStore.setState({
    activeFilePaths,
    multiFileInfo,
  });
  const metaMap = new Map(data.fullMetadata.map((m: any) => [m.name, m]));
  const storeTag = `local:${data.sessionId}:${data.fileName}`;
  useGlobalStore.setState({
    variables: Object.keys(data.variables).filter((k) => isPlottableVarInfo(k, metaMap)),
    zMeta: data.fullMetadata,
    detectedTime: multiFileInfo ? null : (data.detectedTime ?? null),
    initStore: storeTag,
    titleDescription: {
      title: multiFileInfo
        ? `${data.fileName}`
        : ((typeof data.globalAttributes?.title === 'string' && data.globalAttributes.title) || data.fileName),
      description: multiFileInfo
        ? `Virtually merged ${multiFileInfo.fileCount} files along ${multiFileInfo.timeDim ?? 'time'}`
        : ((typeof data.globalAttributes?.history === 'string' && data.globalAttributes.history) || ''),
    },
    openVariables: true,
  });
  useZarrStore.setState({
    useNC: true,
    useGT: false,
    ncModule: client,
  });
}

export async function loadNativeNetCDF(filePath: string, explicitToken?: string): Promise<boolean> {
  const { setStatus } = useGlobalStore.getState();
  const token = getToken(explicitToken);
  if (!token) throw new Error('Pelagic native backend token is missing');

  const gen = ++_openGeneration;
  const fileName = filePath.split(/[\\/]/).pop() || 'dataset.nc';
  // Cancel any in-flight slice/temporal work and hand old sessionId to backend for atomic pre-open release
  abortActiveLoad();
  usePlotStore.getState().triggerAbortTemporal();
  const prevClient = useZarrStore.getState().ncModule;
  const replaceSessionId = prevClient && typeof prevClient.getSessionId === 'function' ? prevClient.getSessionId() : undefined;
  setStatus('Loading...');
  let serverContacted = false;
  let previousSessionPreserved = false;
  try {
    const res = await fetch('/api/nc/open', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Browzarr-Token': token,
      },
      body: JSON.stringify({ path: filePath, ...(replaceSessionId ? { replaceSessionId } : {}) }),
    });
    serverContacted = true;
    const data: OpenResponse & { previousSessionPreserved?: boolean } = await res.json();
    previousSessionPreserved = Boolean(data?.previousSessionPreserved);
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `Failed to open ${fileName} (HTTP ${res.status})`);
    }

    const client = new NativeNetCDFClient(data, token);
    if (gen !== _openGeneration) {
      client.close();
      return false;
    }
    resetDatasetScopedStores(
      data,
      client,
      data.paths && data.paths.length > 0 ? data.paths : [filePath],
      null,
      Boolean(replaceSessionId)
    );
    getDesktopBridge()?.setTitle?.(`${data.fileName} — Pelagic`);
    return true;
  } catch (error) {
    if (gen !== _openGeneration) return false;
    // Prevent leaving a dead prevClient orphaned in ZarrStore if backend already closed replaceSessionId
    if (
      replaceSessionId &&
      serverContacted &&
      !previousSessionPreserved &&
      useZarrStore.getState().ncModule === prevClient
    ) {
      if (typeof prevClient.markClosed === 'function') prevClient.markClosed();
      clearDatasetScopedState();
      useZarrStore.setState({ ncModule: null, useNC: false });
      usePlotStore.setState({ activeFilePaths: [], multiFileInfo: null });
      useGlobalStore.setState({ variables: [], zMeta: undefined, initStore: '' });
    }
    console.error(`Failed to open native NetCDF file "${fileName}":`, error);
    setStatus(`Failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    if (gen === _openGeneration) {
      const currentStatus = useGlobalStore.getState().status;
      if (currentStatus === 'Loading...') setStatus(null);
    }
  }
}

export async function inspectMultiNativeNetCDF(filePaths: string[], explicitToken?: string): Promise<MultiInspectResult> {
  const token = getToken(explicitToken);
  if (!token) throw new Error('Pelagic native backend token is missing');
  const res = await fetch('/api/nc/inspect_multi', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Browzarr-Token': token,
    },
    body: JSON.stringify({ paths: filePaths }),
  });
  const json = await res.json();
  if (!res.ok || !json.ok) throw new Error(json.error || `inspect_multi failed (${res.status})`);
  return json as MultiInspectResult;
}

export async function loadMultiNativeNetCDF(filePaths: string[], explicitToken?: string): Promise<boolean> {
  if (!filePaths.length) return false;
  if (filePaths.length === 1) return loadNativeNetCDF(filePaths[0], explicitToken);
  const { setStatus } = useGlobalStore.getState();
  const token = getToken(explicitToken);
  if (!token) throw new Error('Pelagic native backend token is missing');

  const gen = ++_openGeneration;
  abortActiveLoad();
  usePlotStore.getState().triggerAbortTemporal();
  const prevClient = useZarrStore.getState().ncModule;
  const replaceSessionId = prevClient && typeof prevClient.getSessionId === 'function' ? prevClient.getSessionId() : undefined;
  const loadingMsg = `Opening ${filePaths.length} NetCDF files...`;
  const zh = useLanguageStore.getState().language === 'zh';
  setStatus(loadingMsg);
  usePlotStore.getState().setPlaybackStatus({
    loading: true,
    label: zh ? `正在打开 ${filePaths.length} 个文件…` : `Opening ${filePaths.length} files…`,
    total: filePaths.length,
  });
  let serverContacted = false;
  let previousSessionPreserved = false;
  try {
    const res = await fetch('/api/nc/open_multi', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Browzarr-Token': token,
      },
      body: JSON.stringify({ paths: filePaths, ...(replaceSessionId ? { replaceSessionId } : {}) }),
    });
    serverContacted = true;
    const data: OpenResponse & { previousSessionPreserved?: boolean } = await res.json();
    previousSessionPreserved = Boolean(data?.previousSessionPreserved);
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `Failed to open multi-file dataset (HTTP ${res.status})`);
    }
    const client = new NativeNetCDFClient(data, token);
    if (gen !== _openGeneration) {
      client.close();
      return false;
    }
    resetDatasetScopedStores(
      data,
      client,
      data.paths ?? filePaths,
      {
        fileCount: data.multiFileCount ?? (data.paths?.length ?? filePaths.length),
        skippedFiles: data.skippedFiles ?? [],
        timeDim: data.timeDim ?? null,
        timeCalendar: data.timeCalendar ?? null,
        dateStart: data.dateStart ?? null,
        dateEnd: data.dateEnd ?? null,
        yearMin: data.yearMin ?? null,
        yearMax: data.yearMax ?? null,
        tPerFile: data.tPerFile ?? 1,
        cadence: data.cadence,
        availableMonths: data.availableMonths,
      },
      Boolean(replaceSessionId)
    );
    getDesktopBridge()?.setTitle?.(`${data.fileName} — Pelagic`);
    return true;
  } catch (error) {
    if (gen !== _openGeneration) return false;
    if (
      replaceSessionId &&
      serverContacted &&
      !previousSessionPreserved &&
      useZarrStore.getState().ncModule === prevClient
    ) {
      if (typeof prevClient.markClosed === 'function') prevClient.markClosed();
      clearDatasetScopedState();
      useZarrStore.setState({ ncModule: null, useNC: false });
      usePlotStore.setState({ activeFilePaths: [], multiFileInfo: null });
      useGlobalStore.setState({ variables: [], zMeta: undefined, initStore: '' });
    }
    console.error('Failed to open multi NetCDF files:', error);
    setStatus(`Failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    if (gen === _openGeneration) {
      const currentStatus = useGlobalStore.getState().status;
      if (currentStatus === loadingMsg) setStatus(null);
      usePlotStore.getState().setPlaybackStatus(null);
    }
  }
}

export async function getRegionTimeSeries(
  params: RegionTimeSeriesParams,
  opts?: { signal?: AbortSignal }
): Promise<RegionTimeSeriesResult> {
  const ncModule = useZarrStore.getState().ncModule;
  if (!ncModule || typeof ncModule.getRegionTimeSeries !== 'function') {
    throw new Error('Native NetCDF backend is not active for region time series');
  }
  return ncModule.getRegionTimeSeries(params, opts);
}
