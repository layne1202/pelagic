import { useGlobalStore } from '@/stores/GlobalStore';
import { useZarrStore } from '@/stores/ZarrStore';
import { useErrorStore, ZarrError } from '@/stores/ErrorStore';
import { isAbortError } from '@/lib/loadAbort';
import { GetSize } from './utils';
import * as zarr from 'zarrita';
import { calculateStrides } from '@/lib/helpers';

interface FetchOutput{
    data: Float32Array
    shape: number[]
    stride: number[]
}

// Per-dim selection: [start, end) range keeps the dim, a scalar index collapses it
export type Selection = ([number, number] | number)[];

function selectionShape(selection: Selection): number[] {
    const shape = selection.filter((s): s is [number, number] => Array.isArray(s)).map(([lo, hi]) => hi - lo);
    return shape.length ? shape : [1];
}

//---- Zarr Fetch ----//

async function fetchWithRetry<T>(
    operation: () => Promise<T>, 
    context: string, 
    setStatus: (s: string | null) => void,
    maxRetries = 10, 
    retryDelay = 500,
    signal?: AbortSignal
): Promise<T> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        try {
            return await operation();
        } catch (error) {
            if (signal?.aborted || isAbortError(error)) {
                throw error;
            }
            if (attempt === maxRetries) {
                useErrorStore.getState().setError('zarrFetch');
                setStatus(null);
                throw new ZarrError(`Failed to fetch ${context}`, error);
            }
            await new Promise(resolve => setTimeout(resolve, retryDelay));
        }
    }
    throw new Error("Unreachable");
}

export function zarrFetcher() {
    const {currentStore} = useZarrStore.getState()
    let outVar: zarr.Array<zarr.DataType, any>;
    return {
        async getMetadata(variable: string) {
            const group = await currentStore;
            if (!group) throw new Error("Zarr store not initialized");
            const tempOutVar = await zarr.open(group.resolve(variable), { kind: "array" });
            outVar = tempOutVar
            if (!outVar.is("number") && !outVar.is("bigint")) {
                throw new Error(`Unsupported data type: ${outVar.dtype}`);
            }
            const symbols = Object.getOwnPropertySymbols(outVar);
            const contextSymbol = symbols.find(s => s.toString().includes("zarrita.context"));
            const fillValue = contextSymbol && !Number.isNaN((outVar as any)[contextSymbol]?.fill_value)
                ? (outVar as any)[contextSymbol].fill_value
                : NaN;
            return {
                shape: outVar.shape,
                chunkShape: GetSize(outVar)[2],
                fillValue,
                dtype: outVar.dtype,
                _outVar: outVar, // carry through for fetchChunk
            } as any;
        },
        async fetchChunk(
            variable: string,
            selection: Selection,
            signal?: AbortSignal,
            _trackProgress?: boolean,
            _priority?: "foreground" | "background"
        ): Promise<FetchOutput> {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            const chunkSlice = selection.map(s => Array.isArray(s) ? zarr.slice(s[0], s[1]) : s);
            const chunk = await fetchWithRetry(
                () => zarr.get(outVar, chunkSlice),
                `variable ${variable}`,
                useGlobalStore.getState().setStatus,
                10,
                500,
                signal
            );
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            if (!chunk || chunk.data instanceof BigInt64Array || chunk.data instanceof BigUint64Array) {
                throw new Error("BigInt arrays not supported.");
            }
            
            const outShape = chunk.shape?.length ? chunk.shape : selectionShape(selection);
            return { data: chunk.data as Float32Array, shape: outShape, stride: chunk.stride as number[] };
        },
    };
}

//---- NC Fetch ----//

export function NCFetcher() {
    const {ncModule} = useZarrStore.getState()
    return {
        async getMetadata(variable: string) {
            const varInfo = await ncModule.getVariableInfo(variable);
            const { shape, attributes: atts } = varInfo;
            // Native Python/HDF5 backend decompresses chunks in C at GB/s speed;
            // batch small internal HDF5 chunks into <=16M-element (~64 MB float32) virtual
            // fetch slabs so GetArray gets 100% cache hits and never trips the 512 MB safety cap.
            // For 4D+ [outer..., Z, Y, X] where outer axes are collapsed, split along Z (rank - 3)
            // and snap slab depth to varInfo.chunks[zAxis] when available.
            const MAX_SLAB_ELEMS = 16_000_000;
            let chunkShape = varInfo.chunks || shape;
            if (ncModule?.isNative && Array.isArray(shape) && shape.length > 0) {
                const rank = shape.length;
                const total = shape.reduce((a: number, b: number) => a * b, 1);
                if (total <= MAX_SLAB_ELEMS || rank < 3) {
                    chunkShape = [...shape];
                } else if (rank === 3) {
                    const planeElems = Math.max(1, shape[1] * shape[2]);
                    let batchZ = Math.max(1, Math.min(shape[0], Math.floor(MAX_SLAB_ELEMS / planeElems)));
                    const nativeChunkZ = Array.isArray(varInfo.chunks) ? Number(varInfo.chunks[0]) : 0;
                    if (Number.isFinite(nativeChunkZ) && nativeChunkZ >= 1 && nativeChunkZ <= batchZ) {
                        batchZ = Math.max(nativeChunkZ, Math.floor(batchZ / nativeChunkZ) * nativeChunkZ);
                    }
                    chunkShape = [batchZ, shape[1], shape[2]];
                } else {
                    const zAxis = rank - 3;
                    const planeElems = Math.max(1, shape[rank - 2] * shape[rank - 1]);
                    const innerCubeElems = shape[zAxis] * planeElems;
                    let batchZ = shape[zAxis];
                    if (innerCubeElems > MAX_SLAB_ELEMS) {
                        batchZ = Math.max(1, Math.min(shape[zAxis], Math.floor(MAX_SLAB_ELEMS / planeElems)));
                        const nativeChunkZ = Array.isArray(varInfo.chunks) ? Number(varInfo.chunks[zAxis]) : 0;
                        if (Number.isFinite(nativeChunkZ) && nativeChunkZ >= 1 && nativeChunkZ <= batchZ) {
                            batchZ = Math.max(nativeChunkZ, Math.floor(batchZ / nativeChunkZ) * nativeChunkZ);
                        }
                    }
                    chunkShape = shape.map((dim: number, i: number) => {
                        if (i < zAxis) return 1;
                        if (i === zAxis) return batchZ;
                        return dim;
                    });
                }
            }

            const firstNum = (v: unknown): number | undefined => {
                const rawVal = Array.isArray(v) ? v[0] : v;
                const n = Number(rawVal);
                return Number.isFinite(n) ? n : undefined;
            };

            let fillValue = NaN;
            // Native Python backend (_fast_mask_and_scale) already masks raw _FillValue / missing_value
            // before unpacking scale_factor/add_offset; re-applying raw _FillValue here would falsely
            // erase legitimate unpacked physical values (e.g. 0.0 °C when packed _FillValue === 0).
            if (!ncModule?.isNative) {
                if (atts && "missing_value" in atts) {
                    const mv = firstNum(atts["missing_value"]);
                    if (mv !== undefined) fillValue = mv;
                }
                if (atts && "_FillValue" in atts) {
                    const fv = firstNum(atts["_FillValue"]);
                    if (fv !== undefined) fillValue = fv;
                }
            }

            let validRange: { min: number; max: number } | undefined;
            if (atts && "valid_min" in atts && "valid_max" in atts) {
                const vmin = firstNum(atts["valid_min"]);
                const vmax = firstNum(atts["valid_max"]);
                if (vmin !== undefined && vmax !== undefined) validRange = { min: vmin, max: vmax };
            }

            let preScaling: number | undefined;
            if (atts && "scale_factor" in atts) {
                const sf = firstNum(atts["scale_factor"]);
                if (sf !== undefined && sf !== 1) preScaling = sf;
            }

            return { shape, chunkShape, fillValue, validRange, preScaling, dtype: varInfo.dtype };
        },
        async fetchChunk(
            variable: string,
            selection: Selection,
            signal?: AbortSignal,
            trackProgress?: boolean,
            priority?: "foreground" | "background"
        ): Promise<FetchOutput> {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            const starts = selection.map(s => Array.isArray(s) ? s[0] : s);
            const counts = selection.map(s => Array.isArray(s) ? s[1] - s[0] : 1);
            const data = ncModule?.isNative
                ? await ncModule.getSlicedVariableArray(variable, starts, counts, { signal, trackProgress, priority })
                : await ncModule.getSlicedVariableArray(variable, starts, counts);
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            // Scalar dims are collapsed so shape matches Zarrita behavior
            const shape = selectionShape(selection);
            return { data, shape, stride: calculateStrides(shape) };
        },
    };
}