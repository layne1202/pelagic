import { calculateStrides } from "@/lib/helpers";
import MemoryLRU from "@/lib/MemoryLRU";
import { useCacheStore } from "@/stores/CacheStore";
import { useErrorStore } from "@/stores/ErrorStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { getPool } from "@/workers/pool";
import { NCFetcher, Selection, zarrFetcher } from "./dataFetchers";

type Range = [number, number];

const CHUNK_FETCH_CONCURRENCY = 6;

export function pickDefaultPlane2DCacheBytes(memGBOverride?: number): number {
    if (typeof window === "undefined" && memGBOverride === undefined) return 256 * 1024 * 1024;
    const memGB =
        memGBOverride !== undefined
            ? memGBOverride
            : Number((window as any).browzarrDesktop?.totalMemGB) || Number((navigator as any).deviceMemory) || 0;
    // Lazy-allocated LRU ceiling for Gear-1 2D planes (Float32):
    // - >=24 GB: 1344 MB (fits all 774 months of 0.5° global 545x720 planes with zero eviction)
    // - >=16 GB: 768 MB (~440 months)
    // - >=12 GB: 512 MB (~290 months)
    // - <12 GB / web: 256 MB (~145 months)
    if (memGB >= 23.5) return 1344 * 1024 * 1024;
    if (memGB >= 15.5) return 768 * 1024 * 1024;
    if (memGB >= 11.5) return 512 * 1024 * 1024;
    return 256 * 1024 * 1024;
}

const PLANE2D_CACHE_MAX_BYTES = pickDefaultPlane2DCacheBytes();

/** Canonical key segment for non-plotted dimensions so scalar `0` and range `[0, 1]` produce identical cache keys. */
export function formatSelectionKeyPart(sel: Range | number): string {
    if (Array.isArray(sel)) return `${sel[0]}-${sel[1]}`;
    return `${sel}-${sel + 1}`;
}

function getMaxPrefetchFrameBytes(cacheMaxBytes: number): number {
    return Math.min(512 * 1024 * 1024, Math.floor(cacheMaxBytes * 0.4));
}

export const plane2dCache = new MemoryLRU<string, Float32Array>({
    maxSize: PLANE2D_CACHE_MAX_BYTES,
    sizeCalculator: (arr) => arr?.byteLength ?? 0,
});

export function buildPlane2DCacheKey(params: {
    sessionId: string;
    varPath: string;
    zIdx: number;
    tIdx: number;
    coarsen: boolean;
    ySlice: [number, number];
    xSlice: [number, number];
}): string {
    const { sessionId, varPath, zIdx, tIdx, coarsen, ySlice, xSlice } = params;
    return `${sessionId}|${varPath}|${zIdx}|${tIdx}|${coarsen ? 1 : 0}|${ySlice[0]}-${ySlice[1]}|${xSlice[0]}-${xSlice[1]}`;
}

export function getCached2DPlane(key: string): Float32Array | undefined {
    return plane2dCache.get(key);
}

export function setCached2DPlane(key: string, data: Float32Array): void {
    // Copy out if backed by a large shared batch ArrayBuffer so individual LRU evictions truly free RAM
    const owned = data.buffer.byteLength > data.byteLength * 2 ? new Float32Array(data) : data;
    plane2dCache.set(key, owned);
}

export function clearPlane2DCache(): void {
    plane2dCache.clear();
}

/**
 * Generates bidirectional playhead-centered priority order:
 * `[+1, +2, +3, -1, -2, +4, +5, +6, -3, +7, +8, +9, -4, ...]` (mirrored when direction === -1).
 * Optionally prepends `centerIdx` itself when `includeCenter` is true.
 */
export function buildBidirectionalOrder(
    centerIdx: number,
    length: number,
    direction: 1 | -1 = 1,
    maxCount?: number,
    includeCenter = false,
    forwardBias = false
): number[] {
    if (length <= 0) return [];
    const limit = Math.min(length, Math.max(0, maxCount ?? length));
    if (limit === 0) return [];
    const wrap = (n: number) => ((n % length) + length) % length;
    const seen = new Set<number>();
    const out: number[] = [];
    const push = (idx: number) => {
        if (out.length >= limit) return;
        const w = wrap(idx);
        if (!seen.has(w)) {
            seen.add(w);
            out.push(w);
        }
    };

    const c = wrap(centerIdx);
    if (includeCenter) push(c);

    let fwd = 1;
    let bwd = 1;
    // Initial burst: forward-heavy when actively playing in a capped sliding window
    const initFwd = forwardBias ? 6 : 3;
    const initBwd = forwardBias ? 1 : 2;
    const waveFwd = forwardBias ? 7 : 3;
    for (let k = 0; k < initFwd && out.length < limit; k++) push(c + direction * fwd++);
    for (let k = 0; k < initBwd && out.length < limit; k++) push(c - direction * bwd++);

    // Sustained alternating wave around playhead
    while (out.length < limit && (fwd < length || bwd < length)) {
        for (let k = 0; k < waveFwd && out.length < limit && fwd < length; k++) {
            push(c + direction * fwd++);
        }
        if (out.length < limit && bwd < length) {
            push(c - direction * bwd++);
        }
    }
    return out;
}

/**
 * Pure decision helper determining whether stepping/playing to `clamped` should
 * re-anchor and restart the background preloader.
 * - Uncapped (all frames fit in RAM): NEVER restarts once complete; during playback never interrupts.
 * - Capped (sliding window): tolerates small manual steps inside the inner window and advances
 *   at ~45% stride during playback (never spuriously triggering at distAhead === 0).
 */
export function shouldRecenterPreloadAnchor(params: {
    clamped: number;
    anchor: number;
    length: number;
    target: number;
    capped: boolean;
    complete: boolean;
    stopPlayback: boolean;
}): boolean {
    const { clamped, anchor, length, target, capped, complete, stopPlayback } = params;
    if (length <= 1) return false;
    if (!capped && target >= length) {
        if (complete) return false;
        if (!stopPlayback) return false;
        const fwdDist = (clamped - anchor + length) % length;
        const bwdDist = (anchor - clamped + length) % length;
        return Math.min(fwdDist, bwdDist) > 4;
    }
    const effTarget = Math.max(4, target || 12);
    if (stopPlayback) {
        const fwdDist = (clamped - anchor + length) % length;
        const bwdDist = (anchor - clamped + length) % length;
        const innerRadius = Math.max(2, Math.floor(effTarget * 0.35));
        return Math.min(fwdDist, bwdDist) > innerRadius;
    }
    const distAhead = (clamped - anchor + length) % length;
    const recenterStride = Math.max(4, Math.floor(effTarget * 0.45));
    return distAhead >= recenterStride;
}

/**
 * Collects all CacheStore keys belonging to the currently displayed frame
 * (active chunks + dim/meta keys for primary and optional bivariate variable)
 * so MemoryLRU.setPinnedKeys() guarantees background preloading never evicts the active view.
 */
export function collectActiveFrameCacheKeys(): string[] {
    const { initStore, variable, variable2, bivariate, idx4D } = useGlobalStore.getState();
    const { currentChunks, ndSlices, activeCacheKeys } = useZarrStore.getState();
    const keys: string[] = [];
    if (!initStore) return keys;

    const addVarKeys = (v?: string) => {
        if (!v) return;
        keys.push(`${initStore}_${v}_dimfo`, `${initStore}_${v}_meta`);
        const scalarIndices =
            ndSlices && ndSlices.length > 0
                ? ndSlices.filter((s) => typeof s === "number").join("_")
                : (idx4D ?? "");
        const fallbackBase = scalarIndices !== "" ? `${initStore}_${v}_${scalarIndices}` : `${initStore}_${v}`;
        const cacheBase = activeCacheKeys?.[`${initStore}::${v}`] ?? fallbackBase;
        keys.push(cacheBase);
        const [xStart = 0, xEnd = 0] = currentChunks.x;
        const [yStart = 0, yEnd = 0] = currentChunks.y;
        const [zStart = 0, zEnd = 0] = currentChunks.z;
        for (let z = zStart; z < zEnd; z++) {
            for (let y = yStart; y < yEnd; y++) {
                for (let x = xStart; x < xEnd; x++) {
                    keys.push(`${cacheBase}_chunk_z${z}_y${y}_x${x}`);
                }
            }
        }
    };

    addVarKeys(variable);
    if (bivariate && variable2) addVarKeys(variable2);
    return keys;
}

export interface GetArrayOptions {
    signal?: AbortSignal;
    silent?: boolean;
}

export async function GetArray(varOveride?: string, opts?: GetArrayOptions) {
    const signal = opts?.signal;
    const silent = Boolean(opts?.silent);
    const throwIfAborted = () => {
        if (signal?.aborted) {
            throw new DOMException("Aborted", "AbortError");
        }
    };
    throwIfAborted();

    const { idx4D, initStore, variable, setProgress, setStrides, setStatus } = useGlobalStore.getState();
    const { compress, ndSlices, axisMapping, coarsen, kernelSize, kernelDepth, useNC } = useZarrStore.getState();
    const { cache } = useCacheStore.getState();
    const fetcher = useNC ? NCFetcher() : zarrFetcher();
    const targetVariable = (varOveride ?? variable) as string;
    const { shape, chunkShape, fillValue, dtype } = await fetcher.getMetadata(targetVariable);
    throwIfAborted();
    const rank = shape.length;
    const pool = getPool();

    // Explicit mappings first (-1 if unmapped/NaN/out-of-bounds), then fill gaps with
    // the remaining dims from last to first, in x, y, z order.
    const mapped = [axisMapping.x, axisMapping.y, axisMapping.z]
        .map(v => (Number.isInteger(v) && v >= 0 && v < rank ? v : -1));
    const free = Array.from({ length: rank }, (_, i) => rank - 1 - i)
        .filter(i => !mapped.includes(i));
    const [xDimIndex, yDimIndex, zDimIndex] = mapped.map(m => (m >= 0 ? m : free.shift() ?? -1));
    const hasZ = zDimIndex >= 0;

    // Everything below is in [z, y, x] order. A missing z is a length-1 dim.
    const dims = [zDimIndex, yDimIndex, xDimIndex];
    const extents = dims.map(d => (d >= 0 ? shape[d] : 1));
    const chunkDims = dims.map(d => (d >= 0 ? chunkShape[d] : 1));
    // ndSlices is in datashape order; a null end means "to the end"
    const slices = dims.map((d, i): Range => (d >= 0 ? [ndSlices[d]?.[0] ?? 0, ndSlices[d]?.[1] ?? extents[i]] : [0, 1]));
    const [zSlice, ySlice, xSlice] = slices;
    // Cap coarsen kernels to slice spans so outputShape dimensions never floor to 0
    const effKernelDepth = coarsen && hasZ
        ? Math.max(1, Math.min(kernelDepth, Math.max(1, slices[0][1] - slices[0][0])))
        : 1;
    const minSpatialSpan = Math.max(1, Math.min(slices[1][1] - slices[1][0], slices[2][1] - slices[2][0]));
    const effKernelSize = coarsen
        ? Math.max(1, Math.min(kernelSize, minSpatialSpan))
        : 1;
    const kernels = [effKernelDepth, effKernelSize, effKernelSize];

    const sizes = slices.map(([lo, hi], i) => Math.max(1, Math.floor((hi - lo) / kernels[i])));
    const outputShape = hasZ ? sizes : sizes.slice(1);
    const totalElements = outputShape.reduce((a, b) => a * b, 1);
    if (totalElements > 1e9) {
        useErrorStore.getState().setError("largeArray");
        throw new Error("Cannot allocate array. Details printed to console.");
    }

    // Chunk grid range covering the request, per dim
    const [zChunks, yChunks, xChunks] = slices.map(([lo, hi], i): Range => [Math.floor(lo / chunkDims[i]), Math.ceil(hi / chunkDims[i])]);
    // Where the output array starts, in (coarsened) absolute coordinates
    const sliceStart = slices.map(([lo], i) => lo / kernels[i]);

    // Selection for the non-plotted dims. Plotted dims are overwritten per chunk.
    const baseSelection: Selection = Array.from({ length: rank }, (_, i) => {
        const s = ndSlices?.[i] as Range | number | undefined;
        if (dims.includes(i)) return [0, shape[i]];
        if (Array.isArray(s)) return [s[0], s[1] ?? shape[i]];
        return s ?? (rank >= 4 && i === 0 ? idx4D ?? 0 : 0);
    });

    // Include ALL non-plotted dimension slice ranges/indices in cacheBase!
    // Canonicalizes scalar `t` and single-step `[t, t+1]` to the exact same key so
    // initial GetArray() frame 0 and prefetchMultiFileSlice(0) share one cache entry.
    const nonPlottedKey = baseSelection
        .map((sel, i) => (dims.includes(i) ? "P" : formatSelectionKeyPart(sel)))
        .join("_");
    const cacheBase = nonPlottedKey ? `${initStore}_${targetVariable}_${nonPlottedKey}` : `${initStore}_${targetVariable}`;
    // Scalar dims are collapsed by the fetch, so a dim's index in the raw shape
    // is the number of range dims before it
    const rawIndex = (d: number) => (d < 0 ? -1 : baseSelection.slice(0, d).filter(s => Array.isArray(s)).length);
    const indices = { zIndexInRaw: rawIndex(zDimIndex), yIndexInRaw: rawIndex(yDimIndex), xIndexInRaw: rawIndex(xDimIndex) };
    const kernelInfo = { kernelDepth: effKernelDepth, kernelSize: effKernelSize };
    const kernel = { kernelDepth: coarsen ? effKernelDepth : undefined, kernelSize: coarsen ? effKernelSize : undefined };

    if (!silent) {
        setStatus("Downloading...");
        setProgress(0);
    }
    const totalChunks = (zChunks[1] - zChunks[0]) * (yChunks[1] - yChunks[0]) * (xChunks[1] - xChunks[0]);
    const trackStreamProgress = !silent && totalChunks === 1;
    let done = 0;
    const chunkScalingFactors: Record<string, number | undefined> = {};
    const chunkHasNonZero: Record<string, boolean> = {};
    const minVals: number[] = []; const maxVals: number[] = [];
    interface PendingChunkTask {
        chunkID: string;
        cacheName: string;
        piece: Range[];
        complete: boolean;
        selection: Selection;
    }
    const pendingTasks: PendingChunkTask[] = [];
    try {
        for (let z = zChunks[0]; z < zChunks[1]; z++) {
            for (let y = yChunks[0]; y < yChunks[1]; y++) {
                for (let x = xChunks[0]; x < xChunks[1]; x++) {
                    throwIfAborted();
                    const chunkID = `z${z}_y${y}_x${x}`;
                    const cacheName = `${cacheBase}_chunk_${chunkID}`;
                    const cached = cache.get(cacheName);
                    if (cached?.complete &&
                        cached.kernel.kernelSize === kernel.kernelSize &&
                        cached.kernel.kernelDepth === kernel.kernelDepth) {
                        cache.set(cacheName, { ...cached, sliceStart });
                        chunkScalingFactors[chunkID] = cached.scaling;
                        const cMin = cached.range?.min;
                        const cMax = cached.range?.max;
                        chunkHasNonZero[chunkID] = (Number.isFinite(cMin) && cMin !== 0) || (Number.isFinite(cMax) && cMax !== 0);
                        if (Number.isFinite(cMin)) minVals.push(cMin);
                        if (Number.isFinite(cMax)) maxVals.push(cMax);
                        done++;
                        if (!silent) setProgress(Math.round(done / totalChunks * 100));
                        continue;
                    }
                    // Only fetch the part of the chunk that overlaps the request
                    const bounds = [z, y, x].map((c, i): Range => [c * chunkDims[i], Math.min((c + 1) * chunkDims[i], extents[i])]);
                    const piece = bounds.map(([lo, hi], i): Range => [Math.max(lo, slices[i][0]), Math.min(hi, slices[i][1])]);
                    const complete = piece.every(([lo, hi], i) => lo === bounds[i][0] && hi === bounds[i][1]);
                    const selection = [...baseSelection];
                    dims.forEach((d, i) => { if (d >= 0) selection[d] = piece[i]; });
                    pendingTasks.push({ chunkID, cacheName, piece, complete, selection });
                }
            }
        }

        // Bounded concurrency (up to 6 concurrent chunk fetches + worker processing) for 4x-8x faster multi-chunk loads
        if (pendingTasks.length > 0) {
            let taskCursor = 0;
            const concurrency = Math.min(CHUNK_FETCH_CONCURRENCY, pendingTasks.length);
            const runWorker = async () => {
                while (taskCursor < pendingTasks.length) {
                    throwIfAborted();
                    const task = pendingTasks[taskCursor++];
                    const raw = await fetcher.fetchChunk(
                        targetVariable,
                        task.selection,
                        signal,
                        trackStreamProgress,
                        "foreground"
                    );
                    throwIfAborted();
                    const { chunkF16, thisShape, chunkStride, newScalingFactor, range } = await pool.dispatch(
                        'processChunk',
                        { raw, coarsen, compress, hasZ, kernelInfo, indices, scalingFactor: undefined, fillValue },
                        [raw.data.buffer]
                    );
                    if (signal?.aborted) return;
                    chunkScalingFactors[task.chunkID] = newScalingFactor;
                    chunkHasNonZero[task.chunkID] = (Number.isFinite(range.min) && range.min !== 0) || (Number.isFinite(range.max) && range.max !== 0);
                    if (Number.isFinite(range.min)) minVals.push(range.min);
                    if (Number.isFinite(range.max)) maxVals.push(range.max);
                    cache.set(task.cacheName, {
                        data: chunkF16,
                        shape: thisShape.slice(-3), stride: chunkStride.slice(-3),
                        scaling: newScalingFactor, compressed: compress, coarsened: coarsen, kernel,
                        origin: task.piece.map(([lo], i) => lo / kernels[i]),
                        sliceStart,
                        complete: task.complete,
                        range
                    });
                    done++;
                    if (!silent) setProgress(Math.round(done / totalChunks * 100));
                }
            };
            await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
        }
        throwIfAborted();
    } finally {
        if (!silent) setProgress(0);
    }

    // --- CHUNK SCALING --- //
    // Exclude empty/all-NaN/all-zero chunks so tiny valid fluxes (~1e-8) never get pulled to scale 0 and underflow Float16!
    const nonEmptyFactors = Object.entries(chunkScalingFactors)
        .filter(([id]) => chunkHasNonZero[id])
        .map(([, f]) => f ?? 0);
    const maxScaling = nonEmptyFactors.length > 0 ? Math.max(...nonEmptyFactors) : 0;
    await Promise.all(Object.entries(chunkScalingFactors)
        .filter(([, f]) => (f ?? 0) !== maxScaling)
        .map(async ([id, f]) => {
            throwIfAborted();
            const cacheName = `${cacheBase}_chunk_${id}`;
            const chunk = cache.get(cacheName);
            if (!chunk) return;
            if (!chunkHasNonZero[id]) {
                // Chunk only holds 0/NaN; updating scaling metadata preserves values with zero worker overhead
                cache.set(cacheName, { ...chunk, scaling: maxScaling });
                return;
            }
            const { data, compressed } = chunk;
            const copy = data.slice();
            const { array } = await pool.dispatch('rescaler', { array: copy, delta: maxScaling - (f ?? 0), compressed }, [copy.buffer]);
            throwIfAborted();
            cache.set(cacheName, { ...chunk, data: array, scaling: maxScaling });
        }));
    throwIfAborted();

    // Commit slice/chunk/stride/cacheKey state ONLY after all chunks finish without abort.
    // Preserve full projected xSlice/ySlice on PlotStore when FlatMap is reprojected (remapTexture active)
    // so multi-file time stepping / MP4 exports never truncate projected axisDimArrays, while still
    // committing the raw spatial slices to ZarrStore so resetProjection() can restore them.
    const isFlatReprojected =
        usePlotStore.getState().plotType === 'flat' && Boolean(useGlobalStore.getState().remapTexture);
    usePlotStore.setState(
        isFlatReprojected
            ? { xSlice: [0, null], ySlice: [0, null], zSlice }
            : { xSlice, ySlice, zSlice }
    );
    useZarrStore.setState((s) => ({
        xSlice,
        ySlice,
        zSlice,
        currentChunks: { x: xChunks, y: yChunks, z: zChunks },
        arraySize: totalElements,
        activeCacheKeys: { ...s.activeCacheKeys, [`${initStore}::${targetVariable}`]: cacheBase },
    }));
    setStrides(calculateStrides(outputShape));

    const scalingFactor = maxScaling !== 0 ? maxScaling : undefined;
    const rawMax = maxVals.reduce((a, b) => Math.max(a, b), -Infinity); 
    const rawMin = minVals.reduce((a, b) => Math.min(a, b), Infinity);
    const scale = Math.pow(10, -maxScaling);
    const minScaled = rawMin * scale;
    const maxScaled = rawMax * scale;
    const validScale = Number.isFinite(minScaled) && Number.isFinite(maxScaled);
    return { shape: outputShape, indices: hasZ ? [zDimIndex, yDimIndex, xDimIndex] : [yDimIndex, xDimIndex], 
        dtype, scalingFactor, valueScale: validScale ? { minVal: minScaled, maxVal: maxScaled } : { minVal: 0, maxVal: 1 } };
}

// Track in-flight background prefetches as shared Promises so concurrent callers await
// real completion instead of returning a premature fake "cached" signal.
const inFlightPrefetches = new Map<string, Promise<PrefetchOutcome>>();

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, abortedValue: T): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.resolve(abortedValue);
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => resolve(abortedValue);
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (val) => {
                signal.removeEventListener("abort", onAbort);
                resolve(val);
            },
            (err) => {
                signal.removeEventListener("abort", onAbort);
                reject(err);
            }
        );
    });
}

export type PrefetchOutcome = "cached" | "fetched" | "skipped" | "aborted";

export interface PreloadSeriesProgress {
    done: number;
    target: number;
    total: number;
    complete: boolean;
    capped: boolean;
}

/**
 * Silently prefetches a single collapsed-dimension step (e.g. merged time frame
 * for Flat/Sphere/Volume playback) into CacheStore without disturbing active UI state.
 */
export async function prefetchMultiFileSlice(
    dimIdx: number,
    targetStep: number,
    varOverride?: string,
    signal?: AbortSignal
): Promise<PrefetchOutcome> {
    if (signal?.aborted) return "aborted";
    const { idx4D, initStore, variable } = useGlobalStore.getState();
    const { compress, ndSlices, axisMapping, coarsen, kernelSize, kernelDepth, useNC } = useZarrStore.getState();
    const { cache } = useCacheStore.getState();
    const targetVariable = (varOverride ?? variable) as string;
    if (!targetVariable || !initStore) return "skipped";

    const fetcher = useNC ? NCFetcher() : zarrFetcher();
    let meta: any;
    try {
        meta = await fetcher.getMetadata(targetVariable);
    } catch {
        return "skipped";
    }
    if (signal?.aborted) return "aborted";
    const { shape, chunkShape, fillValue } = meta;
    const rank = shape.length;
    if (dimIdx < 0 || dimIdx >= rank || targetStep < 0 || targetStep >= shape[dimIdx]) return "skipped";

    const mapped = [axisMapping.x, axisMapping.y, axisMapping.z]
        .map(v => (Number.isInteger(v) && v >= 0 && v < rank ? v : -1));
    const free = Array.from({ length: rank }, (_, i) => rank - 1 - i)
        .filter(i => !mapped.includes(i));
    const [xDimIndex, yDimIndex, zDimIndex] = mapped.map(m => (m >= 0 ? m : free.shift() ?? -1));
    const hasZ = zDimIndex >= 0;
    const dims = [zDimIndex, yDimIndex, xDimIndex];
    if (dims.includes(dimIdx)) return "skipped";

    const extents = dims.map(d => (d >= 0 ? shape[d] : 1));
    const chunkDims = dims.map(d => (d >= 0 ? chunkShape[d] : 1));
    const slices = dims.map((d, i): Range => (d >= 0 ? [ndSlices[d]?.[0] ?? 0, ndSlices[d]?.[1] ?? extents[i]] : [0, 1]));
    const effKernelDepth = coarsen && hasZ
        ? Math.max(1, Math.min(kernelDepth, Math.max(1, slices[0][1] - slices[0][0])))
        : 1;
    const minSpatialSpan = Math.max(1, Math.min(slices[1][1] - slices[1][0], slices[2][1] - slices[2][0]));
    const effKernelSize = coarsen ? Math.max(1, Math.min(kernelSize, minSpatialSpan)) : 1;
    const kernels = [effKernelDepth, effKernelSize, effKernelSize];
    const sizes = slices.map(([lo, hi], i) => Math.max(1, Math.floor((hi - lo) / kernels[i])));
    // Float16 stores 2 bytes/elem uncompressed; gzip-7 averages ~0.8 bytes/elem
    const storedBytes = Math.ceil(sizes.reduce((a, b) => a * b, 1) * (compress ? 0.8 : 2));
    const maxPrefetchBytes = getMaxPrefetchFrameBytes(useCacheStore.getState().maxSize);
    if (storedBytes > maxPrefetchBytes) return "skipped";

    const [zChunks, yChunks, xChunks] = slices.map(([lo, hi], i): Range => [Math.floor(lo / chunkDims[i]), Math.ceil(hi / chunkDims[i])]);
    const sliceStart = slices.map(([lo], i) => lo / kernels[i]);
    const baseSelection: Selection = Array.from({ length: rank }, (_, i) => {
        if (dims.includes(i)) return [0, shape[i]];
        if (i === dimIdx) return [targetStep, targetStep + 1];
        const s = ndSlices?.[i] as Range | number | undefined;
        if (Array.isArray(s)) return [s[0], s[1] ?? shape[i]];
        return s ?? (rank >= 4 && i === 0 ? idx4D ?? 0 : 0);
    });
    const nonPlottedKey = baseSelection
        .map((sel, i) => (dims.includes(i) ? "P" : formatSelectionKeyPart(sel)))
        .join("_");
    const cacheBase = nonPlottedKey ? `${initStore}_${targetVariable}_${nonPlottedKey}` : `${initStore}_${targetVariable}`;
    const existingFlight = inFlightPrefetches.get(cacheBase);
    if (existingFlight) {
        return raceWithAbort(existingFlight, signal, "aborted");
    }

    const rawIndex = (d: number) => (d < 0 ? -1 : baseSelection.slice(0, d).filter(s => Array.isArray(s)).length);
    const indices = { zIndexInRaw: rawIndex(zDimIndex), yIndexInRaw: rawIndex(yDimIndex), xIndexInRaw: rawIndex(xDimIndex) };
    const kernelInfo = { kernelDepth: effKernelDepth, kernelSize: effKernelSize };
    const kernel = { kernelDepth: coarsen ? effKernelDepth : undefined, kernelSize: coarsen ? effKernelSize : undefined };
    const pool = getPool();

    const isStillSameContext = () => {
        if (signal?.aborted) return false;
        const gs = useGlobalStore.getState();
        return gs.initStore === initStore && gs.variable === targetVariable;
    };

    let runPromise!: Promise<PrefetchOutcome>;
    runPromise = (async () => {
    try {
        let fetchedAny = false;
        const chunkScalingFactors: Record<string, number | undefined> = {};
        const chunkHasNonZero: Record<string, boolean> = {};
        const pendingChunks: { chunkID: string; cacheName: string; piece: Range[]; complete: boolean; selection: Selection }[] = [];
        for (let z = zChunks[0]; z < zChunks[1]; z++) {
            for (let y = yChunks[0]; y < yChunks[1]; y++) {
                for (let x = xChunks[0]; x < xChunks[1]; x++) {
                    if (!isStillSameContext()) return "aborted";
                    const chunkID = `z${z}_y${y}_x${x}`;
                    const cacheName = `${cacheBase}_chunk_${chunkID}`;
                    const cached = cache.get(cacheName);
                    if (cached?.complete &&
                        cached.kernel.kernelSize === kernel.kernelSize &&
                        cached.kernel.kernelDepth === kernel.kernelDepth) {
                        chunkScalingFactors[chunkID] = cached.scaling;
                        const cMin = cached.range?.min;
                        const cMax = cached.range?.max;
                        chunkHasNonZero[chunkID] = (Number.isFinite(cMin) && cMin !== 0) || (Number.isFinite(cMax) && cMax !== 0);
                        continue;
                    }
                    const bounds = [z, y, x].map((c, i): Range => [c * chunkDims[i], Math.min((c + 1) * chunkDims[i], extents[i])]);
                    const piece = bounds.map(([lo, hi], i): Range => [Math.max(lo, slices[i][0]), Math.min(hi, slices[i][1])]);
                    const complete = piece.every(([lo, hi], i) => lo === bounds[i][0] && hi === bounds[i][1]);
                    const selection = [...baseSelection];
                    dims.forEach((d, i) => { if (d >= 0) selection[d] = piece[i]; });
                    pendingChunks.push({ chunkID, cacheName, piece, complete, selection });
                }
            }
        }
        if (pendingChunks.length > 0) {
            let chunkCursor = 0;
            const concurrency = Math.min(CHUNK_FETCH_CONCURRENCY, pendingChunks.length);
            const runWorker = async () => {
                while (chunkCursor < pendingChunks.length) {
                    if (!isStillSameContext()) return;
                    const task = pendingChunks[chunkCursor++];
                    const raw = await fetcher.fetchChunk(targetVariable, task.selection, signal, false, "background");
                    if (!isStillSameContext()) return;
                    fetchedAny = true;
                    const { chunkF16, thisShape, chunkStride, newScalingFactor, range } = await pool.dispatch(
                        'processChunk',
                        { raw, coarsen, compress, hasZ, kernelInfo, indices, scalingFactor: undefined, fillValue },
                        [raw.data.buffer]
                    );
                    if (!isStillSameContext()) return;
                    chunkScalingFactors[task.chunkID] = newScalingFactor;
                    chunkHasNonZero[task.chunkID] = (Number.isFinite(range.min) && range.min !== 0) || (Number.isFinite(range.max) && range.max !== 0);
                    cache.set(task.cacheName, {
                        data: chunkF16,
                        shape: thisShape.slice(-3), stride: chunkStride.slice(-3),
                        scaling: newScalingFactor, compressed: compress, coarsened: coarsen, kernel,
                        origin: task.piece.map(([lo], i) => lo / kernels[i]),
                        sliceStart,
                        complete: task.complete,
                        range
                    });
                }
            };
            await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
        }
        if (!isStillSameContext()) return "aborted";
        if (fetchedAny) {
            const nonEmptyFactors = Object.entries(chunkScalingFactors)
                .filter(([id]) => chunkHasNonZero[id])
                .map(([, f]) => f ?? 0);
            const maxScaling = nonEmptyFactors.length > 0 ? Math.max(...nonEmptyFactors) : 0;
            await Promise.all(Object.entries(chunkScalingFactors)
                .filter(([, f]) => (f ?? 0) !== maxScaling)
                .map(async ([id, f]) => {
                    if (!isStillSameContext()) return;
                    const cacheName = `${cacheBase}_chunk_${id}`;
                    const chunk = cache.get(cacheName);
                    if (!chunk) return;
                    if (!chunkHasNonZero[id]) {
                        cache.set(cacheName, { ...chunk, scaling: maxScaling });
                        return;
                    }
                    const { data, compressed } = chunk;
                    const copy = data.slice();
                    const { array } = await pool.dispatch('rescaler', { array: copy, delta: maxScaling - (f ?? 0), compressed }, [copy.buffer]);
                    if (!isStillSameContext()) return;
                    cache.set(cacheName, { ...chunk, data: array, scaling: maxScaling });
                }));
        }
        return fetchedAny ? "fetched" : "cached";
    } catch {
        // Prefetch is strictly best-effort; ignore failures/aborts silently
        return signal?.aborted ? "aborted" : "skipped";
    } finally {
        if (inFlightPrefetches.get(cacheBase) === runPromise) {
            inFlightPrefetches.delete(cacheBase);
        }
    }
    })();
    inFlightPrefetches.set(cacheBase, runPromise);
    return raceWithAbort(runPromise, signal, "aborted");
}

/**
 * Eagerly preloads an entire multi-file merged time series into CacheStore in the background
 * right after the first frame renders, so subsequent animation playback & scrubbing run at
 * full GPU frame rate with zero disk/network stalls.
 * - Pre-scans CacheStore synchronously before emitting progress so already-cached frames
 *   never reset progress to 0 or trigger redundant disk reads.
 * - Strictly respects 88% of CacheStore.maxSize so the LRU never thrashes frame 0.
 * - Uses 2-way pipelined concurrency (overlaps backend HDF5/HTTP read with Web Worker encoding).
 * - Yields immediately whenever interactive stepping (`isSilentFetching`) is active.
 */
export async function preloadMultiFileSeries(
    dimIdx: number,
    startIdx: number,
    length: number,
    opts?: {
        direction?: 1 | -1;
        forwardBias?: boolean;
        signal?: AbortSignal;
        onProgress?: (p: PreloadSeriesProgress) => void;
    }
): Promise<PreloadSeriesProgress> {
    const signal = opts?.signal;
    const onProgress = opts?.onProgress;
    const direction = opts?.direction ?? 1;
    const { idx4D, initStore, variable } = useGlobalStore.getState();
    const { compress, ndSlices, axisMapping, coarsen, kernelSize, kernelDepth, useNC } = useZarrStore.getState();
    const { cache, maxSize: cacheMaxBytes } = useCacheStore.getState();
    const empty: PreloadSeriesProgress = { done: 0, target: 0, total: length, complete: true, capped: false };
    if (!variable || !initStore || length <= 1 || signal?.aborted) return empty;

    const fetcher = useNC ? NCFetcher() : zarrFetcher();
    let meta: any;
    try {
        meta = await fetcher.getMetadata(variable);
    } catch {
        return empty;
    }
    if (signal?.aborted) return empty;
    const { shape, chunkShape } = meta;
    const rank = shape.length;
    if (dimIdx < 0 || dimIdx >= rank) return empty;

    const mapped = [axisMapping.x, axisMapping.y, axisMapping.z]
        .map(v => (Number.isInteger(v) && v >= 0 && v < rank ? v : -1));
    const free = Array.from({ length: rank }, (_, i) => rank - 1 - i)
        .filter(i => !mapped.includes(i));
    const [xDimIndex, yDimIndex, zDimIndex] = mapped.map(m => (m >= 0 ? m : free.shift() ?? -1));
    const hasZ = zDimIndex >= 0;
    const dims = [zDimIndex, yDimIndex, xDimIndex];
    if (dims.includes(dimIdx)) return empty;

    const extents = dims.map(d => (d >= 0 ? shape[d] : 1));
    const chunkDims = dims.map(d => (d >= 0 ? chunkShape[d] : 1));
    const slices = dims.map((d, i): Range => (d >= 0 ? [ndSlices[d]?.[0] ?? 0, ndSlices[d]?.[1] ?? extents[i]] : [0, 1]));
    const effKernelDepth = coarsen && hasZ
        ? Math.max(1, Math.min(kernelDepth, Math.max(1, slices[0][1] - slices[0][0])))
        : 1;
    const minSpatialSpan = Math.max(1, Math.min(slices[1][1] - slices[1][0], slices[2][1] - slices[2][0]));
    const effKernelSize = coarsen ? Math.max(1, Math.min(kernelSize, minSpatialSpan)) : 1;
    const kernels = [effKernelDepth, effKernelSize, effKernelSize];
    const sizes = slices.map(([lo, hi], i) => Math.max(1, Math.floor((hi - lo) / kernels[i])));
    // Float16 stores 2 bytes/elem uncompressed; gzip-7 averages ~0.8 bytes/elem
    const storedBytesPerFrame = Math.max(1024, Math.ceil(sizes.reduce((a, b) => a * b, 1) * (compress ? 0.8 : 2)));

    if (storedBytesPerFrame > getMaxPrefetchFrameBytes(cacheMaxBytes)) {
        const uncacheable: PreloadSeriesProgress = { done: 0, target: 0, total: length, complete: true, capped: true };
        onProgress?.(uncacheable);
        return uncacheable;
    }

    const budgetBytes = Math.floor(cacheMaxBytes * 0.88);
    const maxFrames = Math.min(length, Math.max(1, Math.floor(budgetBytes / storedBytesPerFrame)));
    const capped = maxFrames < length;

    const queue = buildBidirectionalOrder(
        startIdx,
        length,
        direction,
        maxFrames,
        true,
        Boolean(opts?.forwardBias && capped)
    );

    // Pre-scan CacheStore synchronously so already-cached frames are counted immediately
    // (never resets UI progress to 0/N or re-triggers redundant chunk fetches).
    const [zChunks, yChunks, xChunks] = slices.map(([lo, hi], i): Range => [
        Math.floor(lo / chunkDims[i]),
        Math.ceil(hi / chunkDims[i]),
    ]);
    const kernel = {
        kernelDepth: coarsen ? effKernelDepth : undefined,
        kernelSize: coarsen ? effKernelSize : undefined,
    };

    const isStepFullyCached = (step: number): boolean => {
        const baseSelection: Selection = Array.from({ length: rank }, (_, i) => {
            if (dims.includes(i)) return [0, shape[i]];
            if (i === dimIdx) return [step, step + 1];
            const s = ndSlices?.[i] as Range | number | undefined;
            if (Array.isArray(s)) return [s[0], s[1] ?? shape[i]];
            return s ?? (rank >= 4 && i === 0 ? idx4D ?? 0 : 0);
        });
        const nonPlottedKey = baseSelection
            .map((sel, i) => (dims.includes(i) ? "P" : formatSelectionKeyPart(sel)))
            .join("_");
        const cacheBase = nonPlottedKey ? `${initStore}_${variable}_${nonPlottedKey}` : `${initStore}_${variable}`;
        const hitKeys: string[] = [];
        for (let z = zChunks[0]; z < zChunks[1]; z++) {
            for (let y = yChunks[0]; y < yChunks[1]; y++) {
                for (let x = xChunks[0]; x < xChunks[1]; x++) {
                    const cacheName = `${cacheBase}_chunk_z${z}_y${y}_x${x}`;
                    const cached = cache.peek(cacheName);
                    if (
                        !cached?.complete ||
                        cached.kernel?.kernelSize !== kernel.kernelSize ||
                        cached.kernel?.kernelDepth !== kernel.kernelDepth
                    ) {
                        return false;
                    }
                    hitKeys.push(cacheName);
                }
            }
        }
        // Touch cached chunks in LRU so active window frames stay fresh
        for (const k of hitKeys) cache.get(k);
        return hitKeys.length > 0;
    };

    let done = 0;
    const toFetch: number[] = [];
    for (const step of queue) {
        if (isStepFullyCached(step)) {
            done++;
        } else {
            toFetch.push(step);
        }
    }

    const emit = (complete: boolean) => {
        onProgress?.({ done, target: maxFrames, total: length, complete, capped });
    };
    emit(toFetch.length === 0 && done >= maxFrames);
    if (toFetch.length === 0) {
        return { done, target: maxFrames, total: length, complete: done >= maxFrames, capped };
    }

    let cursor = 0;
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const concurrency = Math.min(2, toFetch.length);

    const worker = async () => {
        while (cursor < toFetch.length) {
            if (signal?.aborted) return;
            // Always yield immediately when user is actively scrubbing/stepping a frame
            while (useZarrStore.getState().isSilentFetching) {
                if (signal?.aborted) return;
                await sleep(35);
            }
            const idx = cursor++;
            if (idx >= toFetch.length) return;
            const step = toFetch[idx];
            const res = await prefetchMultiFileSlice(dimIdx, step, variable, signal);
            if (signal?.aborted || res === "aborted") return;
            // Only count frames that are genuinely cached in CacheStore (never fake-complete skipped frames)
            if (res === "fetched" || res === "cached") {
                done++;
                emit(done >= maxFrames);
            }
            // Yield a micro-slice to keep main thread & WebGPU frame pacing silky smooth
            if (res === "fetched") await sleep(0);
        }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const finalState: PreloadSeriesProgress = {
        done,
        target: maxFrames,
        total: length,
        complete: !signal?.aborted && done >= maxFrames,
        capped,
    };
    if (!signal?.aborted) emit(finalState.complete);
    return finalState;
}

/**
 * Ultra-fast Gear-1 2D-plane silent batch preloader for Flat/Sphere views on 4D datasets.
 * Fetches 8-16 lightweight 2D slices per HTTP roundtrip via `/api/nc/slice_batch` with
 * `X-Priority: background`, warming `plane2dCache` (~256 MB LRU) in bidirectional priority
 * order around the playhead so scrubbing/playback hits RAM in <0.2 ms.
 */
export async function preload2DPlaneSeries(
    dimIdx: number,
    zSampleIdx: number,
    centerIdx: number,
    length: number,
    opts?: {
        direction?: 1 | -1;
        forwardBias?: boolean;
        signal?: AbortSignal;
        onProgress?: (p: PreloadSeriesProgress) => void;
    }
): Promise<PreloadSeriesProgress> {
    const signal = opts?.signal;
    const onProgress = opts?.onProgress;
    const direction = opts?.direction ?? 1;
    const { initStore, variable } = useGlobalStore.getState();
    const { ndSlices, axisMapping, coarsen, useNC, ncModule } = useZarrStore.getState();
    const empty: PreloadSeriesProgress = { done: 0, target: 0, total: length, complete: true, capped: false };
    if (
        !useNC ||
        !ncModule?.isNative ||
        typeof ncModule.getSliceBatchBinary !== "function" ||
        !variable ||
        !initStore ||
        coarsen ||
        length <= 1 ||
        signal?.aborted
    ) {
        return empty;
    }

    let meta: any;
    try {
        meta = await NCFetcher().getMetadata(variable);
    } catch {
        return empty;
    }
    if (signal?.aborted) return empty;
    const { shape } = meta;
    const rank = Array.isArray(shape) ? shape.length : 0;
    if (rank < 4 || dimIdx < 0 || dimIdx >= rank) return empty;

    const mapped = [axisMapping.x, axisMapping.y, axisMapping.z]
        .map((v) => (Number.isInteger(v) && v >= 0 && v < rank ? v : -1));
    const free = Array.from({ length: rank }, (_, i) => rank - 1 - i)
        .filter((i) => !mapped.includes(i));
    const [xDimIndex, yDimIndex, zDimIndex] = mapped.map((m) => (m >= 0 ? m : free.shift() ?? -1));
    if (
        zDimIndex < 0 ||
        yDimIndex < 0 ||
        xDimIndex < 0 ||
        yDimIndex >= xDimIndex ||
        [zDimIndex, yDimIndex, xDimIndex].includes(dimIdx)
    ) {
        return empty;
    }

    const zBase = ndSlices?.[zDimIndex]?.[0] ?? 0;
    const zAbs = Math.max(0, Math.min(shape[zDimIndex] - 1, zBase + Math.max(0, Math.floor(zSampleIdx))));
    const ySlice: [number, number] = [ndSlices?.[yDimIndex]?.[0] ?? 0, ndSlices?.[yDimIndex]?.[1] ?? shape[yDimIndex]];
    const xSlice: [number, number] = [ndSlices?.[xDimIndex]?.[0] ?? 0, ndSlices?.[xDimIndex]?.[1] ?? shape[xDimIndex]];
    const ny = Math.max(1, ySlice[1] - ySlice[0]);
    const nx = Math.max(1, xSlice[1] - xSlice[0]);
    const planeElems = ny * nx;
    const planeBytes = Math.max(1024, planeElems * 4);
    const budgetBytes = Math.floor(PLANE2D_CACHE_MAX_BYTES * 0.9);
    const maxFrames = Math.min(length, Math.max(1, Math.floor(budgetBytes / planeBytes)));
    const capped = maxFrames < length;

    const sessionId = typeof ncModule.getSessionId === "function" ? ncModule.getSessionId() : initStore;
    const order = buildBidirectionalOrder(
        centerIdx,
        length,
        direction,
        maxFrames,
        true,
        Boolean(opts?.forwardBias && capped)
    );

    let done = 0;
    const toFetch: { tStep: number; key: string }[] = [];
    for (const tStep of order) {
        const key = buildPlane2DCacheKey({
            sessionId,
            varPath: variable,
            zIdx: zAbs,
            tIdx: tStep,
            coarsen: false,
            ySlice,
            xSlice,
        });
        if (plane2dCache.has(key)) {
            plane2dCache.get(key); // refresh LRU recency
            done++;
        } else {
            toFetch.push({ tStep, key });
        }
    }

    const emit = (complete: boolean) => {
        onProgress?.({ done, target: maxFrames, total: length, complete, capped });
    };
    emit(done >= maxFrames);
    if (toFetch.length === 0) {
        return { done, target: maxFrames, total: length, complete: true, capped };
    }

    // 8-16 frames per batch depending on plane resolution
    const batchSize = planeBytes <= 1_000_000 ? 16 : planeBytes <= 3_500_000 ? 12 : 8;
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const isStillSameContext = () => {
        if (signal?.aborted) return false;
        const gs = useGlobalStore.getState();
        return gs.initStore === initStore && gs.variable === variable;
    };

    for (let i = 0; i < toFetch.length; i += batchSize) {
        if (!isStillSameContext()) break;
        // Yield whenever foreground interactive step is active
        while (useZarrStore.getState().isSilentFetching) {
            if (!isStillSameContext()) break;
            await sleep(30);
        }
        if (!isStillSameContext()) break;

        const batch = toFetch.slice(i, i + batchSize);
        const slices = batch.map(({ tStep }) => {
            const start = Array.from({ length: rank }, (_, d) => {
                if (d === dimIdx) return tStep;
                if (d === zDimIndex) return zAbs;
                if (d === yDimIndex) return ySlice[0];
                if (d === xDimIndex) return xSlice[0];
                const s = ndSlices?.[d];
                return Array.isArray(s) ? (s[0] ?? 0) : typeof s === "number" ? s : 0;
            });
            const count = Array.from({ length: rank }, (_, d) => {
                if (d === yDimIndex) return ny;
                if (d === xDimIndex) return nx;
                return 1;
            });
            return { start, count };
        });

        try {
            const results = await ncModule.getSliceBatchBinary(variable, slices, {
                priority: "background",
                signal,
            });
            if (!isStillSameContext()) break;
            for (let b = 0; b < batch.length; b++) {
                const item = results[b];
                if (item?.data && item.data.length === planeElems) {
                    setCached2DPlane(batch[b].key, item.data);
                    done++;
                }
            }
            emit(done >= maxFrames);
            await sleep(0);
        } catch {
            if (signal?.aborted) break;
            // Best-effort silent preloader: stop cleanly on transient error
            break;
        }
    }

    const finalState: PreloadSeriesProgress = {
        done,
        target: maxFrames,
        total: length,
        complete: !signal?.aborted && done >= maxFrames,
        capped,
    };
    if (!signal?.aborted) emit(finalState.complete);
    return finalState;
}
