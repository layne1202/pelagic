import { calculateStrides } from "@/lib/helpers";
import { useCacheStore } from "@/stores/CacheStore";
import { useErrorStore } from "@/stores/ErrorStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { getPool } from "@/workers/pool";
import { NCFetcher, Selection, zarrFetcher } from "./dataFetchers";

type Range = [number, number];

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
    // Fixes critical multi-file bug where LayerBar stores time step as [t, t+1] in ndSlices,
    // causing every timestep to collide on the same t=0 cache entry.
    const nonPlottedKey = baseSelection
        .map((sel, i) => (dims.includes(i) ? "P" : Array.isArray(sel) ? `${sel[0]}-${sel[1]}` : `${sel}`))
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
    const jobs: Promise<void>[] = [];
    const minVals: number[] = []; const maxVals: number[] = [];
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
                    const raw = await fetcher.fetchChunk(targetVariable, selection, signal, trackStreamProgress);
                    throwIfAborted();
                    jobs.push(pool.dispatch('processChunk',
                        { raw, coarsen, compress, hasZ, kernelInfo, indices, scalingFactor: undefined, fillValue },
                        [raw.data.buffer]
                    ).then(({ chunkF16, thisShape, chunkStride, newScalingFactor, range }) => {
                        if (signal?.aborted) return;
                        chunkScalingFactors[chunkID] = newScalingFactor;
                        chunkHasNonZero[chunkID] = (Number.isFinite(range.min) && range.min !== 0) || (Number.isFinite(range.max) && range.max !== 0);
                        if (Number.isFinite(range.min)) minVals.push(range.min);
                        if (Number.isFinite(range.max)) maxVals.push(range.max);
                        cache.set(cacheName, {
                            data: chunkF16,
                            shape: thisShape.slice(-3), stride: chunkStride.slice(-3),
                            scaling: newScalingFactor, compressed: compress, coarsened: coarsen, kernel,
                            origin: piece.map(([lo], i) => lo / kernels[i]),
                            sliceStart,
                            complete,
                            range
                        });
                        done++;
                        if (!silent) setProgress(Math.round(done / totalChunks * 100));
                    }));
                }
            }
        }
        await Promise.all(jobs);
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

    // Commit slice/chunk/stride/cacheKey state ONLY after all chunks finish without abort
    usePlotStore.setState({ xSlice, ySlice, zSlice });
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

// Track in-flight background prefetches so rapid ticks never duplicate HTTP/HDF5 reads
const inFlightPrefetches = new Set<string>();

/**
 * Silently prefetches a single collapsed-dimension step (e.g. next merged time frame
 * for Flat/Sphere/Volume playback) into CacheStore without disturbing active UI state.
 */
export async function prefetchMultiFileSlice(dimIdx: number, targetStep: number, varOverride?: string): Promise<void> {
    const { idx4D, initStore, variable } = useGlobalStore.getState();
    const { compress, ndSlices, axisMapping, coarsen, kernelSize, kernelDepth, useNC } = useZarrStore.getState();
    const { cache } = useCacheStore.getState();
    const targetVariable = (varOverride ?? variable) as string;
    if (!targetVariable || !initStore) return;

    const fetcher = useNC ? NCFetcher() : zarrFetcher();
    let meta: any;
    try {
        meta = await fetcher.getMetadata(targetVariable);
    } catch {
        return;
    }
    const { shape, chunkShape, fillValue } = meta;
    const rank = shape.length;
    if (dimIdx < 0 || dimIdx >= rank || targetStep < 0 || targetStep >= shape[dimIdx]) return;

    const mapped = [axisMapping.x, axisMapping.y, axisMapping.z]
        .map(v => (Number.isInteger(v) && v >= 0 && v < rank ? v : -1));
    const free = Array.from({ length: rank }, (_, i) => rank - 1 - i)
        .filter(i => !mapped.includes(i));
    const [xDimIndex, yDimIndex, zDimIndex] = mapped.map(m => (m >= 0 ? m : free.shift() ?? -1));
    const hasZ = zDimIndex >= 0;
    const dims = [zDimIndex, yDimIndex, xDimIndex];
    if (dims.includes(dimIdx)) return;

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
    const estBytes = sizes.reduce((a, b) => a * b, 1) * 4;
    const maxPrefetchBytes = Math.min(48 * 1024 * 1024, Math.floor(useCacheStore.getState().maxSize / 6));
    if (estBytes > maxPrefetchBytes) return;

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
        .map((sel, i) => (dims.includes(i) ? "P" : Array.isArray(sel) ? `${sel[0]}-${sel[1]}` : `${sel}`))
        .join("_");
    const cacheBase = nonPlottedKey ? `${initStore}_${targetVariable}_${nonPlottedKey}` : `${initStore}_${targetVariable}`;
    if (inFlightPrefetches.has(cacheBase)) return;

    const rawIndex = (d: number) => (d < 0 ? -1 : baseSelection.slice(0, d).filter(s => Array.isArray(s)).length);
    const indices = { zIndexInRaw: rawIndex(zDimIndex), yIndexInRaw: rawIndex(yDimIndex), xIndexInRaw: rawIndex(xDimIndex) };
    const kernelInfo = { kernelDepth: effKernelDepth, kernelSize: effKernelSize };
    const kernel = { kernelDepth: coarsen ? effKernelDepth : undefined, kernelSize: coarsen ? effKernelSize : undefined };
    const pool = getPool();

    inFlightPrefetches.add(cacheBase);
    try {
        const chunkScalingFactors: Record<string, number | undefined> = {};
        const chunkHasNonZero: Record<string, boolean> = {};
        const jobs: Promise<void>[] = [];
        for (let z = zChunks[0]; z < zChunks[1]; z++) {
            for (let y = yChunks[0]; y < yChunks[1]; y++) {
                for (let x = xChunks[0]; x < xChunks[1]; x++) {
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
                    const raw = await fetcher.fetchChunk(targetVariable, selection);
                    jobs.push(pool.dispatch('processChunk',
                        { raw, coarsen, compress, hasZ, kernelInfo, indices, scalingFactor: undefined, fillValue },
                        [raw.data.buffer]
                    ).then(({ chunkF16, thisShape, chunkStride, newScalingFactor, range }) => {
                        chunkScalingFactors[chunkID] = newScalingFactor;
                        chunkHasNonZero[chunkID] = (Number.isFinite(range.min) && range.min !== 0) || (Number.isFinite(range.max) && range.max !== 0);
                        cache.set(cacheName, {
                            data: chunkF16,
                            shape: thisShape.slice(-3), stride: chunkStride.slice(-3),
                            scaling: newScalingFactor, compressed: compress, coarsened: coarsen, kernel,
                            origin: piece.map(([lo], i) => lo / kernels[i]),
                            sliceStart,
                            complete,
                            range
                        });
                    }));
                }
            }
        }
        await Promise.all(jobs);
        const nonEmptyFactors = Object.entries(chunkScalingFactors)
            .filter(([id]) => chunkHasNonZero[id])
            .map(([, f]) => f ?? 0);
        const maxScaling = nonEmptyFactors.length > 0 ? Math.max(...nonEmptyFactors) : 0;
        await Promise.all(Object.entries(chunkScalingFactors)
            .filter(([, f]) => (f ?? 0) !== maxScaling)
            .map(async ([id, f]) => {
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
                cache.set(cacheName, { ...chunk, data: array, scaling: maxScaling });
            }));
    } catch {
        // Prefetch is strictly best-effort; ignore failures silently
    } finally {
        inFlightPrefetches.delete(cacheBase);
    }
}
