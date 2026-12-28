import React, { useMemo } from 'react'
import { getAxisIndices, useAxisIndices } from './useAxisIndices'
import { usePlotStore } from '@/stores/PlotStore'
import { useAnalysisStore } from '@/stores/AnalysisStore'
import { useShallow } from 'zustand/shallow'
import { useGlobalStore } from '@/stores/GlobalStore'

function sliceZForActiveField(
    arr: number[] | undefined,
    zSlice: [number, number | null],
    analysisMode: boolean,
    analysisDepthRange: [number, number] | null,
): number[] {
    if (!arr || arr.length === 0) return [];
    if (analysisMode && analysisDepthRange) {
        const s = Math.max(0, Math.min(arr.length - 1, analysisDepthRange[0]));
        const e = Math.max(s, Math.min(arr.length - 1, analysisDepthRange[1]));
        return arr.slice(s, e + 1);
    }
    return arr.slice(zSlice[0], zSlice[1] ?? undefined);
}

export const useDimAxis = () => {
    const {axisDimArrays, flipY, remapTexture} = useGlobalStore(useShallow(s => ({
        axisDimArrays: s.axisDimArrays, flipY: s.flipY, remapTexture: s.remapTexture})));
    const {zSlice, ySlice, xSlice, plotType} = usePlotStore(useShallow(s => ({
        zSlice:s.zSlice, ySlice:s.ySlice, xSlice:s.xSlice, plotType: s.plotType
    })));
    const {analysisMode, analysisDepthRange} = useAnalysisStore(useShallow(s => ({
        analysisMode: s.analysisMode, analysisDepthRange: s.analysisDepthRange
    })));
    const {zIdx, yIdx, xIdx} = useAxisIndices();
    const isFlatReprojected = plotType === 'flat' && Boolean(remapTexture);
    const arrays = useMemo(()=>{
        const zArray = sliceZForActiveField(axisDimArrays[zIdx], zSlice, analysisMode, analysisDepthRange);
        // When FlatMap is reprojected, axisDimArrays[xIdx]/[yIdx] hold projected CRS coordinates
        // (e.g. 1165 x 540), never raw data indices — never truncate them with raw xSlice/ySlice.
        const yArray = isFlatReprojected
            ? axisDimArrays[yIdx]?.slice()
            : axisDimArrays[yIdx]?.slice(ySlice[0], ySlice[1]?? undefined);
        const xArray = isFlatReprojected
            ? axisDimArrays[xIdx]?.slice()
            : axisDimArrays[xIdx]?.slice(xSlice[0], xSlice[1]?? undefined);

        return {
            zArray,
            yArray: (flipY && yArray ? yArray.toReversed() : yArray),
            xArray
        }
    },[axisDimArrays, zSlice, ySlice, xSlice, zIdx, yIdx, xIdx, flipY, isFlatReprojected, analysisMode, analysisDepthRange])

    return arrays
}

export const useGeoDimAxis = () => {
    const {dimArrays, flipY} = useGlobalStore(useShallow(s => ({
        dimArrays: s.dimArrays, flipY: s.flipY})));
    const {zSlice, ySlice, xSlice} = usePlotStore(useShallow(s => ({
        zSlice:s.zSlice, ySlice:s.ySlice, xSlice:s.xSlice
    })));
    const {analysisMode, analysisDepthRange} = useAnalysisStore(useShallow(s => ({
        analysisMode: s.analysisMode, analysisDepthRange: s.analysisDepthRange
    })));
    const {zIdx, yIdx, xIdx} = useAxisIndices();
    return useMemo(()=>{
        const zArray = sliceZForActiveField(dimArrays[zIdx], zSlice, analysisMode, analysisDepthRange);
        const rawYArray = dimArrays[yIdx]?.slice(ySlice[0], ySlice[1]?? undefined);
        const xArray = dimArrays[xIdx]?.slice(xSlice[0], xSlice[1]?? undefined);
        return {
            zArray,
            rawYArray,
            yArray: (flipY && rawYArray ? rawYArray.toReversed() : rawYArray),
            xArray
        }
    },[dimArrays, zSlice, ySlice, xSlice, zIdx, yIdx, xIdx, flipY, analysisMode, analysisDepthRange])
}

export const getAxisDimAxis = () => {
    const {axisDimArrays, remapTexture} = useGlobalStore.getState();
    const {zSlice, ySlice, xSlice, plotType} = usePlotStore.getState();
    const {analysisMode, analysisDepthRange} = useAnalysisStore.getState();
    const {zIdx, yIdx, xIdx} = getAxisIndices();
    const isFlatReprojected = plotType === 'flat' && Boolean(remapTexture);
    const zArray = sliceZForActiveField(axisDimArrays[zIdx], zSlice, analysisMode, analysisDepthRange);
    const yArray = isFlatReprojected
        ? axisDimArrays[yIdx]?.slice()
        : axisDimArrays[yIdx]?.slice(ySlice[0], ySlice[1]?? undefined);
    const xArray = isFlatReprojected
        ? axisDimArrays[xIdx]?.slice()
        : axisDimArrays[xIdx]?.slice(xSlice[0], xSlice[1]?? undefined);
    return {
        zArray,
        yArray,
        xArray
    }
}

export const getDimAxis = () => {
    const {dimArrays} = useGlobalStore.getState();
    const {zSlice, ySlice, xSlice} = usePlotStore.getState();
    const {analysisMode, analysisDepthRange} = useAnalysisStore.getState();
    const {zIdx, yIdx, xIdx} = getAxisIndices();
    const zArray = sliceZForActiveField(dimArrays[zIdx], zSlice, analysisMode, analysisDepthRange);
    const yArray = dimArrays[yIdx]?.slice(ySlice[0], ySlice[1]?? undefined);
    const xArray = dimArrays[xIdx]?.slice(xSlice[0], xSlice[1]?? undefined);
    return {
        zArray,
        yArray,
        xArray
    }
}
