// Pure, dependency-free array math helpers.
// This module must not import anything else so it is safe to use
// inside the Web Worker module graph (see workers/pool.ts).
import type { TypedArray, TypedArrayBufferLike } from './helpers';

export function ArrayMinMax(array:number[] | TypedArray | TypedArrayBufferLike){
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < array.length; i++){
    const v = array[i];
    if (!Number.isFinite(v)) continue;
    if (v < minVal) minVal = v; 
    if (v > maxVal) maxVal = v;
  }
  return [minVal,maxVal]
}

export function arrayRange(array: Float16Array | Uint8Array | Float32Array){
  const [minVal, maxVal] = ArrayMinMax(array)
  return {minVal, maxVal}
}

export function coarsen3DArray(
  array: Float16Array,
  shape: [number, number, number],
  strides: [number, number, number],
  spatialFactor: number,
  depthFactor: number,
  newSize?: number
) {
  const [dimZ, dimY, dimX] = shape;
  const [strideZ, strideY, strideX] = strides;
  const safeSpatial = Math.max(1, Math.floor(spatialFactor));
  const safeDepth = Math.max(1, Math.floor(depthFactor));
  const outZ = Math.floor(dimZ / safeDepth);
  const outY = Math.floor(dimY / safeSpatial);
  const outX = Math.floor(dimX / safeSpatial);
  const spatialOffset = Math.floor(safeSpatial / 2);
  const depthOffset = Math.floor(safeDepth / 2);
  const expectedSize = outZ * outY * outX;
  const outputArray = new Float16Array(newSize ?? expectedSize);

  let outputIdx = 0;
  for (let oz = 0; oz < outZ; oz++) {
    const zBase = (depthOffset + oz * safeDepth) * strideZ;
    for (let oy = 0; oy < outY; oy++) {
      const zyBase = zBase + (spatialOffset + oy * safeSpatial) * strideY;
      for (let ox = 0; ox < outX; ox++) {
        // Calculate the flat index using strides with exact outZ/outY/outX bounds
        const flatIndex = zyBase + (spatialOffset + ox * safeSpatial) * strideX;
        outputArray[outputIdx++] = array[flatIndex];
      }
    }
  }
  return outputArray;
}

export function calculateStrides(
  shape: number[]
){
  const newStrides = shape.map((_val, idx) => {
    return shape.reduce((a: number, b: number, i: number) => a * (i > idx ? b : 1), 1)
  })
  return newStrides
}
