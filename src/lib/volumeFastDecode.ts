import * as THREE from "three";
import MemoryLRU from "@/lib/MemoryLRU";

const HAS_NATIVE_F16 =
  typeof Float16Array !== "undefined" && Float16Array.BYTES_PER_ELEMENT === 2;

export interface VolumeTextureDecoder {
  readonly length: number;
  readonly at: (idx: number) => number;
}

/**
 * Builds a 256-entry L1-cache-resident LUT inverting `_normalize_volume_frame(..., "uint8")`
 * and `TextureMakers.writeNormalizedIntoBuffer(..., false)`:
 * - `0..254` -> `minVal + (q / 254) * (maxVal - minVal)` (in storage units before `10^scalingFactor`)
 * - `255`    -> `NaN`
 */
export function buildUint8DecodeLut(minVal: number, maxVal: number): Float32Array {
  const lut = new Float32Array(256);
  const span = maxVal - minVal;
  const inv254 = 1 / 254;
  for (let i = 0; i < 255; i++) {
    lut[i] = minVal + i * inv254 * span;
  }
  lut[255] = NaN;
  return lut;
}

/**
 * Zero-allocation O(1) voxel decoder over a GPU-ready 3D volume texture backing buffer
 * (`Uint8Array` or IEEE-754 half-float `Uint16Array`).
 * Returned values match `GetCurrentArray()` storage units (multiply by `10^scalingFactor` for physical units).
 */
export function createVolumeTextureDecoder(
  backing: Uint8Array | Uint16Array,
  _useF16: boolean,
  minVal: number,
  maxVal: number
): VolumeTextureDecoder {
  const len = backing.length;
  const span = maxVal - minVal;

  // Always branch on the ACTUAL backing TypedArray so live toggling of `useF16`
  // never constructs a 2-byte/elem Float16Array over a 1-byte/elem Uint8Array buffer.
  if (backing instanceof Uint8Array) {
    const lut = buildUint8DecodeLut(minVal, maxVal);
    return {
      length: len,
      at: (idx: number) => lut[backing[idx]],
    };
  }

  if (HAS_NATIVE_F16 && backing.byteLength >= len * 2 && backing.byteOffset % 2 === 0) {
    const f16View = new Float16Array(backing.buffer, backing.byteOffset, len);
    return {
      length: len,
      at: (idx: number) => {
        const t = f16View[idx];
        return Number.isFinite(t) ? minVal + t * span : NaN;
      },
    };
  }

  return {
    length: len,
    at: (idx: number) => {
      const t = THREE.DataUtils.fromHalfFloat(backing[idx]);
      return Number.isFinite(t) ? minVal + t * span : NaN;
    },
  };
}

/**
 * Compact 32 MiB LRU cache of exact Float32 2D cross-section slices fetched on pause (~3-12 ms from NVMe SSD)
 * while Volume playback runs on the zero-reload 44-frame GPU ring cache (`volumeFrameCache`).
 */
export const crossSectionExactCache = new MemoryLRU<string, Float32Array>({
  maxSize: 32 * 1024 * 1024,
});

export function buildCrossSectionExactKey(params: {
  sessionId: string;
  varPath: string;
  tKey: string;
  axis: "x" | "y" | "z";
  rawSliceIdx: number;
  zSlice: [number, number];
  ySlice: [number, number];
  xSlice: [number, number];
}): string {
  const { sessionId, varPath, tKey, axis, rawSliceIdx, zSlice, ySlice, xSlice } = params;
  return `${sessionId}|${varPath}|t${tKey}|${axis}${rawSliceIdx}|z${zSlice[0]}-${zSlice[1]}|y${ySlice[0]}-${ySlice[1]}|x${xSlice[0]}-${xSlice[1]}`;
}

export function getCachedCrossSectionExact(key: string): Float32Array | undefined {
  return crossSectionExactCache.get(key);
}

export function setCachedCrossSectionExact(key: string, data: Float32Array): void {
  crossSectionExactCache.set(key, data);
}

export function clearCrossSectionExactCache(): void {
  crossSectionExactCache.clear();
}
