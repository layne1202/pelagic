import { Convolve } from "@/gpu/webGPU"
import { coarsen3DArray, calculateStrides } from "@/lib/arrayMath"
import { ToFloat16, CompressArray } from "@/data/zarr/utils"
interface FetchOutput{
    data: Float32Array
    shape: number[]
    stride: number[]
}

export interface processIn{
    raw:FetchOutput;
    fillValue: number;
    scalingFactor: number | undefined;
    coarsen:boolean;
    compress:boolean;
    hasZ: boolean;
    kernelInfo:{
        kernelSize:number,
        kernelDepth:number
    };
    indices:{
        zIndexInRaw: number,
        yIndexInRaw: number,
        xIndexInRaw: number
    }
}
export interface processOut{
    chunkF16: Float16Array | Uint8Array;
    newScalingFactor: number | undefined;
    thisShape: number[];
    chunkStride: number[];
    range: {min: number, max: number}
}

export async function processChunk({raw, fillValue, scalingFactor, coarsen, compress, hasZ, indices, kernelInfo}:processIn): Promise<processOut>{
    const {kernelSize, kernelDepth} = kernelInfo;
    const {zIndexInRaw, yIndexInRaw, xIndexInRaw} = indices;
    // Mutate owned floating-point buffer in-place (avoids duplicating a 64 MB copy via .map());
    // convert integer arrays once when fillValue masking is needed since integer views cannot hold NaN.
    let rawData: Float32Array = raw.data;
    if (Number.isFinite(fillValue)) {
        const src: any = raw.data;
        if (src instanceof Float32Array || src instanceof Float64Array || (typeof Float16Array !== 'undefined' && src instanceof Float16Array)) {
            for (let i = 0; i < src.length; i++) {
                if (src[i] === fillValue) src[i] = NaN;
            }
            rawData = src as Float32Array;
        } else {
            const converted = new Float32Array(src.length);
            for (let i = 0; i < src.length; i++) {
                const v = src[i];
                converted[i] = v === fillValue ? NaN : v;
            }
            rawData = converted;
        }
    }
    
    const [chunkF16Raw, newScalingFactor, range] = ToFloat16(rawData, scalingFactor);
    let chunkF16 = chunkF16Raw;

    let thisShape = hasZ ? [raw.shape[zIndexInRaw], raw.shape[yIndexInRaw], raw.shape[xIndexInRaw]] : [raw.shape[yIndexInRaw], raw.shape[xIndexInRaw]];
    let chunkStride = hasZ ? [raw.stride[zIndexInRaw], raw.stride[yIndexInRaw], raw.stride[xIndexInRaw]] : [raw.stride[yIndexInRaw], raw.stride[xIndexInRaw]];

    if (coarsen) {
        const origShape = [...thisShape];
        if (hasZ) {
            chunkF16 = await Convolve(chunkF16, { shape: origShape, strides: chunkStride }, { kernelSize, kernelDepth }) as Float16Array ?? chunkF16;
            thisShape = origShape.map((dim, idx) => Math.floor(dim / (idx === 0 ? kernelDepth : kernelSize)));
            chunkF16 = coarsen3DArray(chunkF16, origShape as [number, number, number], chunkStride as [number, number, number], kernelSize, kernelDepth, thisShape.reduce((a, b) => a * b, 1));
        } else {
            chunkF16 = await Convolve(chunkF16, { shape: origShape, strides: chunkStride }, { kernelSize, kernelDepth:1 }) as Float16Array ?? chunkF16;
            thisShape = origShape.map((dim, idx) => Math.floor(dim / kernelSize));
            const paddedShape = [1, origShape[0], origShape[1]] as [number, number, number];
            const paddedStride = [1, chunkStride[0], chunkStride[1]] as [number, number, number];
            chunkF16 = coarsen3DArray(chunkF16, paddedShape, paddedStride, kernelSize, 1, thisShape.reduce((a, b) => a * b, 1));
        }
        chunkStride = calculateStrides(thisShape);
    }

    return {chunkF16: compress ? CompressArray(chunkF16, 7) : chunkF16, newScalingFactor, thisShape, chunkStride, range}
}