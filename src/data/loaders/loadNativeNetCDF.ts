import { useGlobalStore } from '@/stores/GlobalStore';
import { useZarrStore } from '@/stores/ZarrStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useCacheStore } from '@/stores/CacheStore';
import { clearReprojCache } from '@/gpu/textures/ProjectionTexture';
import { IDENTITY_CONVERSION } from '@/lib/unitConversion';
import { abortActiveLoad } from '@/lib/loadAbort';
import { consumeSavedSparseSlice } from '@/lib/sparseComposite';
import { useLanguageStore } from '@/lib/i18n';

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
    this.metaMap.set(json.info.name, json.info);
    return json.info;
  }

  async getVariableArray(variable: string | number | null, opts?: { signal?: AbortSignal; trackProgress?: boolean }) {
    if (variable === null || variable === undefined) return new Float64Array([0]);
    const key = typeof variable === 'number' ? this.fullMetadata[variable]?.name : variable;
    if (!key) return new Float64Array([0]);
    return this.fetchBinary(key, null, null, opts);
  }

  async getSlicedVariableArray(variable: string, starts: number[], counts: number[], opts?: { signal?: AbortSignal; trackProgress?: boolean }) {
    return this.fetchBinary(variable, starts, counts, opts);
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
    params: {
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
    },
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
  ): Promise<{ data: Float32Array; sigMask: Uint8Array | null; meta: any }> {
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

  private async fetchBinary(
    variable: string,
    starts: number[] | null,
    counts: number[] | null,
    opts?: { signal?: AbortSignal; trackProgress?: boolean }
  ): Promise<Float32Array | Float64Array> {
    if (this.closed) throw new Error('Dataset session is already closed');
    const signal = opts?.signal;
    const trackProgress = Boolean(opts?.trackProgress);
    const res = await fetch('/api/nc/slice', {
      method: 'POST',
      headers: this.headers(),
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

  // Reclaim previous dataset's chunk LRU, reprojection LUTs, and raw texture buffer so
  // repeatedly opening different NetCDF/MAT files never accumulates multi-GB heap pressure.
  try { useCacheStore.getState().cache.clear(); } catch {}
  clearReprojCache();

  const gs = useGlobalStore.getState();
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

  usePlotStore.setState({
    nativeCRS: undefined,
    destCRS: undefined,
    playingCollapsedDim: null,
    animate: false,
    selectedBasinId: 0,
    customRegionBox: null,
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
  });

  useZarrStore.setState({
    axisMapping: { x: -1, y: -1, z: -1 },
    ndSlices: [],
    xSlice: [0, null],
    ySlice: [0, null],
    zSlice: [0, null],
    activeCacheKeys: {},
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
  try {
    const res = await fetch('/api/nc/open', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Browzarr-Token': token,
      },
      body: JSON.stringify({ path: filePath, ...(replaceSessionId ? { replaceSessionId } : {}) }),
    });
    const data: OpenResponse = await res.json();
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
  try {
    const res = await fetch('/api/nc/open_multi', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Browzarr-Token': token,
      },
      body: JSON.stringify({ paths: filePaths, ...(replaceSessionId ? { replaceSessionId } : {}) }),
    });
    const data: OpenResponse = await res.json();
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
