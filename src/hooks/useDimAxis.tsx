import React, { useMemo } from 'react'
import { getAxisIndices, useAxisIndices } from './useAxisIndices'
import { usePlotStore } from '@/stores/PlotStore'
import { useAnalysisStore } from '@/stores/AnalysisStore'
import { useZarrStore } from '@/stores/ZarrStore'
import { useShallow } from 'zustand/shallow'
import { useGlobalStore } from '@/stores/GlobalStore'

/**
 * Exact coordinate subsampling matching `coarsen3DArray` (`offset = floor(factor / 2)`,
 * `outLen = max(1, floor(len / factor))`, sampling `arr[offset + i * factor]`).
 * Ensures Sphere/FlatMap/Axis indexing never mis-indexes coordinates when coarsening is active.
 */
export function coarsenCoordAxis(
    arr: number[] | undefined,
    factor: number
): number[] {
    if (!arr || arr.length === 0) return [];
    const safeFactor = Math.max(1, Math.min(Math.floor(factor), arr.length));
    if (safeFactor <= 1) return arr;
    const outLen = Math.max(1, Math.floor(arr.length / safeFactor));
    const offset = Math.floor(safeFactor / 2);
    const out = new Array<number>(outLen);
    for (let i = 0; i < outLen; i++) {
        out[i] = arr[Math.min(arr.length - 1, offset + i * safeFactor)];
    }
    return out;
}

/**
 * Clean fractional UV [0..1] lookup into a 1D physical coordinate array.
 */
export function lookupCoordByFrac(arr: ArrayLike<number> | undefined, frac: number): number {
    if (!arr || arr.length === 0) return NaN;
    if (arr.length === 1) return Number(arr[0]);
    const clamped = Math.max(0, Math.min(1, frac));
    const pos = clamped * (arr.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(arr.length - 1, lo + 1);
    const t = pos - lo;
    const v0 = Number(arr[lo]);
    const v1 = Number(arr[hi]);
    return Number.isFinite(v0) && Number.isFinite(v1) ? v0 + t * (v1 - v0) : (Number.isFinite(v0) ? v0 : v1);
}

function resolveRawGeoSlice(
    plotSlice: [number, number | null],
    zarrSlice: [number, number | null],
    isFlatReprojected: boolean
): [number, number | null] {
    if (
        isFlatReprojected &&
        plotSlice[0] === 0 &&
        plotSlice[1] === null &&
        (zarrSlice[0] !== 0 || zarrSlice[1] !== null)
    ) {
        return zarrSlice;
    }
    return plotSlice;
}

function sliceZForActiveField(
    arr: number[] | undefined,
    zSlice: [number, number | null],
    analysisMode: boolean,
    analysisDepthRange: [number, number] | null,
    coarsenDepthFactor = 1,
): number[] {
    if (!arr || arr.length === 0) return [];
    if (analysisMode && analysisDepthRange) {
        const s = Math.max(0, Math.min(arr.length - 1, analysisDepthRange[0]));
        const e = Math.max(s, Math.min(arr.length - 1, analysisDepthRange[1]));
        return arr.slice(s, e + 1);
    }
    const sliced = arr.slice(zSlice[0], zSlice[1] ?? undefined);
    return coarsenDepthFactor > 1 ? coarsenCoordAxis(sliced, coarsenDepthFactor) : sliced;
}

export const useDimAxis = () => {
    const {axisDimArrays, flipY, remapTexture} = useGlobalStore(useShallow(s => ({
        axisDimArrays: s.axisDimArrays, flipY: s.flipY, remapTexture: s.remapTexture})));
    const {zSlice, ySlice, xSlice, plotType, coarsen, kernelSize, kernelDepth} = usePlotStore(useShallow(s => ({
        zSlice:s.zSlice, ySlice:s.ySlice, xSlice:s.xSlice, plotType: s.plotType,
        coarsen: s.coarsen, kernelSize: s.kernel.kernelSize, kernelDepth: s.kernel.kernelDepth,
    })));
    const {analysisMode, analysisDepthRange} = useAnalysisStore(useShallow(s => ({
        analysisMode: s.analysisMode, analysisDepthRange: s.analysisDepthRange
    })));
    const {zIdx, yIdx, xIdx} = useAxisIndices();
    const isFlatReprojected = plotType === 'flat' && Boolean(remapTexture);
    const arrays = useMemo(()=>{
        const kDepth = coarsen && kernelDepth > 1 ? kernelDepth : 1;
        const kSize = coarsen && kernelSize > 1 ? kernelSize : 1;
        const zArray = sliceZForActiveField(axisDimArrays[zIdx], zSlice, analysisMode, analysisDepthRange, kDepth);
        // When FlatMap is reprojected, axisDimArrays[xIdx]/[yIdx] hold projected CRS coordinates
        // (e.g. 1165 x 540), never raw data indices — never truncate or coarsen them.
        const rawY = isFlatReprojected
            ? axisDimArrays[yIdx]?.slice()
            : axisDimArrays[yIdx]?.slice(ySlice[0], ySlice[1]?? undefined);
        const rawX = isFlatReprojected
            ? axisDimArrays[xIdx]?.slice()
            : axisDimArrays[xIdx]?.slice(xSlice[0], xSlice[1]?? undefined);
        const yArray = !isFlatReprojected && kSize > 1 && rawY ? coarsenCoordAxis(rawY, kSize) : rawY;
        const xArray = !isFlatReprojected && kSize > 1 && rawX ? coarsenCoordAxis(rawX, kSize) : rawX;

        return {
            zArray,
            yArray: (flipY && yArray ? yArray.toReversed() : yArray),
            xArray
        }
    },[axisDimArrays, zSlice, ySlice, xSlice, zIdx, yIdx, xIdx, flipY, isFlatReprojected, analysisMode, analysisDepthRange, coarsen, kernelSize, kernelDepth])

    return arrays
}

export const useGeoDimAxis = () => {
    const {dimArrays, flipY, remapTexture} = useGlobalStore(useShallow(s => ({
        dimArrays: s.dimArrays, flipY: s.flipY, remapTexture: s.remapTexture})));
    const {zSlice, ySlice, xSlice, plotType, coarsen, kernelSize, kernelDepth} = usePlotStore(useShallow(s => ({
        zSlice:s.zSlice, ySlice:s.ySlice, xSlice:s.xSlice, plotType: s.plotType,
        coarsen: s.coarsen, kernelSize: s.kernel.kernelSize, kernelDepth: s.kernel.kernelDepth,
    })));
    const {zarrXSlice, zarrYSlice} = useZarrStore(useShallow(s => ({
        zarrXSlice: s.xSlice, zarrYSlice: s.ySlice,
    })));
    const {analysisMode, analysisDepthRange} = useAnalysisStore(useShallow(s => ({
        analysisMode: s.analysisMode, analysisDepthRange: s.analysisDepthRange
    })));
    const {zIdx, yIdx, xIdx} = useAxisIndices();
    const isFlatReprojected = plotType === 'flat' && Boolean(remapTexture);
    return useMemo(()=>{
        const kDepth = coarsen && kernelDepth > 1 ? kernelDepth : 1;
        const kSize = coarsen && kernelSize > 1 ? kernelSize : 1;
        const effYSlice = resolveRawGeoSlice(ySlice, zarrYSlice, isFlatReprojected);
        const effXSlice = resolveRawGeoSlice(xSlice, zarrXSlice, isFlatReprojected);
        const zArray = sliceZForActiveField(dimArrays[zIdx], zSlice, analysisMode, analysisDepthRange, kDepth);
        const slicedY = dimArrays[yIdx]?.slice(effYSlice[0], effYSlice[1]?? undefined);
        const slicedX = dimArrays[xIdx]?.slice(effXSlice[0], effXSlice[1]?? undefined);
        const rawYArray = kSize > 1 && slicedY ? coarsenCoordAxis(slicedY, kSize) : slicedY;
        const xArray = kSize > 1 && slicedX ? coarsenCoordAxis(slicedX, kSize) : slicedX;
        return {
            zArray,
            rawYArray,
            yArray: (flipY && rawYArray ? rawYArray.toReversed() : rawYArray),
            xArray
        }
    },[dimArrays, zSlice, ySlice, xSlice, zarrXSlice, zarrYSlice, isFlatReprojected, zIdx, yIdx, xIdx, flipY, analysisMode, analysisDepthRange, coarsen, kernelSize, kernelDepth])
}

export const getAxisDimAxis = () => {
    const {axisDimArrays, remapTexture} = useGlobalStore.getState();
    const {zSlice, ySlice, xSlice, plotType, coarsen, kernel} = usePlotStore.getState();
    const {analysisMode, analysisDepthRange} = useAnalysisStore.getState();
    const {zIdx, yIdx, xIdx} = getAxisIndices();
    const isFlatReprojected = plotType === 'flat' && Boolean(remapTexture);
    const kDepth = coarsen && kernel.kernelDepth > 1 ? kernel.kernelDepth : 1;
    const kSize = coarsen && kernel.kernelSize > 1 ? kernel.kernelSize : 1;
    const zArray = sliceZForActiveField(axisDimArrays[zIdx], zSlice, analysisMode, analysisDepthRange, kDepth);
    const rawY = isFlatReprojected
        ? axisDimArrays[yIdx]?.slice()
        : axisDimArrays[yIdx]?.slice(ySlice[0], ySlice[1]?? undefined);
    const rawX = isFlatReprojected
        ? axisDimArrays[xIdx]?.slice()
        : axisDimArrays[xIdx]?.slice(xSlice[0], xSlice[1]?? undefined);
    const yArray = !isFlatReprojected && kSize > 1 && rawY ? coarsenCoordAxis(rawY, kSize) : rawY;
    const xArray = !isFlatReprojected && kSize > 1 && rawX ? coarsenCoordAxis(rawX, kSize) : rawX;
    return {
        zArray,
        yArray,
        xArray
    }
}

export const getDimAxis = () => {
    const {dimArrays, remapTexture} = useGlobalStore.getState();
    const {zSlice, ySlice, xSlice, plotType, coarsen, kernel} = usePlotStore.getState();
    const {xSlice: zarrXSlice, ySlice: zarrYSlice} = useZarrStore.getState();
    const {analysisMode, analysisDepthRange} = useAnalysisStore.getState();
    const {zIdx, yIdx, xIdx} = getAxisIndices();
    const isFlatReprojected = plotType === 'flat' && Boolean(remapTexture);
    const kDepth = coarsen && kernel.kernelDepth > 1 ? kernel.kernelDepth : 1;
    const kSize = coarsen && kernel.kernelSize > 1 ? kernel.kernelSize : 1;
    const effYSlice = resolveRawGeoSlice(ySlice, zarrYSlice, isFlatReprojected);
    const effXSlice = resolveRawGeoSlice(xSlice, zarrXSlice, isFlatReprojected);
    const zArray = sliceZForActiveField(dimArrays[zIdx], zSlice, analysisMode, analysisDepthRange, kDepth);
    const slicedY = dimArrays[yIdx]?.slice(effYSlice[0], effYSlice[1]?? undefined);
    const slicedX = dimArrays[xIdx]?.slice(effXSlice[0], effXSlice[1]?? undefined);
    const yArray = kSize > 1 && slicedY ? coarsenCoordAxis(slicedY, kSize) : slicedY;
    const xArray = kSize > 1 && slicedX ? coarsenCoordAxis(slicedX, kSize) : slicedX;
    return {
        zArray,
        yArray,
        xArray
    }
}
