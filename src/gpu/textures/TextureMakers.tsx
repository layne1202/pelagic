//This File will have functions converting the array information into 2D or 3D textures that we will pass to the corresponding 2D or 3D object
import { GetCurrentArray, TypedArray, TypedArrayBufferLike } from '@/lib/helpers';
import { useGlobalStore } from '@/stores/GlobalStore';
import { safeInvalidate as invalidate } from '@/lib/safeInvalidate';
import * as THREE from 'three';

interface Array {
    data: TypedArray | TypedArrayBufferLike;
    shape: number[];
}

const HAS_NATIVE_F16 =
    typeof Float16Array !== 'undefined' && Float16Array.BYTES_PER_ELEMENT === 2;

function writeNormalizedIntoBuffer(
    array: TypedArray | TypedArrayBufferLike,
    valueScales: { maxVal: number; minVal: number },
    out: Uint8Array | Uint16Array,
    useF16: boolean
) {
    const { minVal, maxVal } = valueScales;
    const len = Math.min(array.length, out.length);
    const span = maxVal - minVal;
    const invRange = span === 0 || !Number.isFinite(span) ? 0 : 1 / span;
    if (useF16 && out instanceof Uint16Array) {
        if (HAS_NATIVE_F16 && out.byteLength >= out.length * 2 && out.byteOffset % 2 === 0) {
            const f16View = new Float16Array(out.buffer, out.byteOffset, out.length);
            for (let i = 0; i < len; i++) {
                const normed = (array[i] - minVal) * invRange;
                // Preserves NaN (-> 0x7e00) while clamping finite extremes to half-float max (±65504)
                f16View[i] = normed > 65504 ? 65504 : normed < -65504 ? -65504 : normed;
            }
        } else {
            const nanHalf = THREE.DataUtils.toHalfFloat(NaN);
            for (let i = 0; i < len; i++) {
                const normed = (array[i] - minVal) * invRange;
                out[i] = normed !== normed ? nanHalf : THREE.DataUtils.toHalfFloat(normed);
            }
        }
    } else {
        const scale = 254 * invRange;
        for (let i = 0; i < len; i++) {
            const scaled = (array[i] - minVal) * scale;
            // Clamp strictly to [0, 254] so values < minVal never wrap to 255 (fake NaN)
            // and values > maxVal never wrap to 0 (min color).
            out[i] = scaled !== scaled ? 255 : scaled < 0 ? 0 : scaled > 254 ? 254 : scaled;
        }
    }
}

function StoreData(array:  TypedArray | TypedArrayBufferLike, valueScales: {maxVal: number, minVal: number}, useF16=false){
    const { setTextureData } = useGlobalStore.getState()
    const len = array.length
    const textureData: Uint8Array | Uint16Array = useF16 ? new Uint16Array(len) : new Uint8Array(len)
    writeNormalizedIntoBuffer(array, valueScales, textureData, useF16)
    setTextureData(textureData)
}

export function CreateTexture(shape: number[], data?: Uint8Array | Uint16Array, useF16=false) : THREE.DataTexture[] | THREE.Data3DTexture[] | undefined {
  const {textureArrayDepths, bivariate} = useGlobalStore.getState()
  const textureData = data ?? useGlobalStore.getState().textureData
  if (!textureData) return;

  const numComponents = bivariate ? 2 : 1;
  const format = bivariate ? THREE.RGFormat : THREE.RedFormat;

  if (shape.length == 2){
    const width = Math.max(1, shape[1] || 1);
    const height = Math.max(1, shape[0] || 1);
    const effDepthY = Math.min(height, Math.max(1, textureArrayDepths[1] || 1));
    const effDepthX = Math.min(width, Math.max(1, textureArrayDepths[2] || 1));
    const chunkSize = {
        y: Math.max(1, Math.floor(height / effDepthY)),
        x: Math.max(1, Math.floor(width / effDepthX)),
        z: 1
    };
    const chunkData = chunkArray(textureData, {y:height, x:width, z:1}, chunkSize, useF16, numComponents)
    const chunks = []
    for (const chunk of chunkData){
        const texture = new THREE.DataTexture(
            chunk.data,
            chunk.dims.x,
            chunk.dims.y,
            format,
            useF16 ? THREE.HalfFloatType : THREE.UnsignedByteType
        );
        texture.needsUpdate = true;
        chunks.push(texture)
    }
    return chunks
  } else {
    const lz = Math.max(1, shape[0] || 1);
    const ly = Math.max(1, shape[1] || 1);
    const lx = Math.max(1, shape[2] || 1);
    const effDepthZ = Math.min(lz, Math.max(1, textureArrayDepths[0] || 1));
    const effDepthY = Math.min(ly, Math.max(1, textureArrayDepths[1] || 1));
    const effDepthX = Math.min(lx, Math.max(1, textureArrayDepths[2] || 1));
    const chunkSize = {
        z: Math.max(1, Math.floor(lz / effDepthZ)),
        y: Math.max(1, Math.floor(ly / effDepthY)),
        x: Math.max(1, Math.floor(lx / effDepthX))
    };
    const chunkData = chunkArray(textureData, {z:lz, y:ly, x:lx}, chunkSize, useF16, numComponents)
    const chunks = []
    for (const chunk of chunkData){   
        const volTexture = new THREE.Data3DTexture(chunk.data, chunk.dims.x, chunk.dims.y, chunk.dims.z);
        volTexture.format = format;
        volTexture.minFilter = THREE.NearestFilter;
        volTexture.magFilter = THREE.NearestFilter;
		    volTexture.type = useF16 ? THREE.HalfFloatType : THREE.UnsignedByteType
        volTexture.needsUpdate = true;
        chunks.push(volTexture)
    }
    return chunks
  }
}

export function createDataTexture(){
  const { dataShape, bivariate, valueScales, useF16Textures, setMainTextures} = useGlobalStore.getState();
  if (bivariate){
    storeBivariate(valueScales, useF16Textures);
  }
  else{
    const dataArray = GetCurrentArray();
    StoreData(dataArray, valueScales[0], useF16Textures);
  }
  const textures = CreateTexture(dataShape, undefined, useF16Textures);
  setMainTextures(textures);
}

/**
 * Zero-allocation in-place GPU texture update for multi-file time playback.
 * Reuses the existing single-chunk DataTexture / Data3DTexture backing buffer so
 * WebGPU performs a direct queue.writeTexture without reallocating VRAM or rebuilding bind groups.
 * Automatically falls back to full createDataTexture() when shape, chunking, or format changes.
 */
export function updateMainTexturesInPlace(): boolean {
  const gs = useGlobalStore.getState();
  const { dataShape, bivariate, valueScales, useF16Textures, mainTextures, textureArrayDepths, setTextureData } = gs;
  if (
    bivariate ||
    !mainTextures ||
    mainTextures.length !== 1 ||
    !valueScales?.[0] ||
    (textureArrayDepths[0] ?? 1) !== 1 ||
    (textureArrayDepths[1] ?? 1) !== 1 ||
    (textureArrayDepths[2] ?? 1) !== 1
  ) {
    createDataTexture();
    return false;
  }
  const tex = mainTextures[0] as THREE.DataTexture | THREE.Data3DTexture;
  const img: any = tex?.image;
  const expectedType = useF16Textures ? THREE.HalfFloatType : THREE.UnsignedByteType;
  const is2D = dataShape.length === 2;
  const expZ = is2D ? 1 : Math.max(1, dataShape[0] || 1);
  const expY = Math.max(1, (is2D ? dataShape[0] : dataShape[1]) || 1);
  const expX = Math.max(1, (is2D ? dataShape[1] : dataShape[2]) || 1);
  const curZ = is2D ? 1 : (img?.depth ?? 1);
  const backing = img?.data as Uint8Array | Uint16Array | undefined;
  const expectedLen = expX * expY * expZ;

  if (
    !backing ||
    backing.length !== expectedLen ||
    img.width !== expX ||
    img.height !== expY ||
    curZ !== expZ ||
    tex.type !== expectedType ||
    tex.format !== THREE.RedFormat
  ) {
    createDataTexture();
    return false;
  }

  const dataArray = GetCurrentArray();
  if (!dataArray || dataArray.length !== expectedLen) {
    createDataTexture();
    return false;
  }

  writeNormalizedIntoBuffer(dataArray, valueScales[0], backing, useF16Textures);
  setTextureData(backing);
  tex.needsUpdate = true;
  invalidate();
  return true;
}

export function ArrayToTexture(array: Array, valueScales: {maxVal: number, minVal: number}, useF16=false): THREE.Data3DTexture[] | THREE.DataTexture[]{
    StoreData(array.data, valueScales, useF16);
    const textures = CreateTexture(array.shape, undefined, useF16)
    return textures as THREE.Data3DTexture[] | THREE.DataTexture[];
}

export function storeBivariate(valueScales: {minVal: number, maxVal: number}[], useF16=false){
	const {variable, variable2, shareScale, dataShape, setTextureData} = useGlobalStore.getState();
	const dataLength = dataShape.reduce((a, b) => a * b , 1)
	const textureData = useF16 ? new Uint16Array(dataLength * 2) : new Uint8Array(dataLength * 2)
	const variables = [variable, variable2];
  const absoluteScales = {
    minVal: Math.min(valueScales[0].minVal, valueScales[1].minVal),
    maxVal: Math.max(valueScales[0].maxVal, valueScales[1].maxVal)
  }
	variables.forEach((thisVar, idx) =>{
		const array = GetCurrentArray(undefined, thisVar);
		const {minVal, maxVal} = shareScale ? absoluteScales : valueScales[idx];
        const span = maxVal - minVal
        const invRange = span === 0 || !Number.isFinite(span) ? 0 : 1 / span
        if (useF16) {
            if (HAS_NATIVE_F16) {
                const f16View = new Float16Array(textureData.buffer, textureData.byteOffset, textureData.length);
                for (let i = 0, j = idx; i < dataLength; i++, j += 2) {
                    const normed = (array[i] - minVal) * invRange;
                    f16View[j] = normed > 65504 ? 65504 : normed < -65504 ? -65504 : normed;
                }
            } else {
                const nanHalf = THREE.DataUtils.toHalfFloat(NaN)
                for (let i = 0, j = idx; i < dataLength; i++, j += 2) {
                    const normed = (array[i] - minVal) * invRange
                    textureData[j] = normed !== normed ? nanHalf : THREE.DataUtils.toHalfFloat(normed)
                }
            }
        } else {
            const scale = 254 * invRange
            for (let i = 0, j = idx; i < dataLength; i++, j += 2) {
                const scaled = (array[i] - minVal) * scale
                textureData[j] = scaled !== scaled ? 255 : scaled < 0 ? 0 : scaled > 254 ? 254 : scaled
            }
        }
	})
	setTextureData(textureData)
}

function chunkArray(
  arr: Uint8Array | Uint16Array,
  dims: { z?: number; y: number; x: number },
  chunkSize: { z?: number; y: number; x: number },
  useF16 = false,
  numComponents = 1
): { data: Uint8Array | Uint16Array; dims: { x: number; y: number; z: number } }[] {
  const dz = Math.max(1, dims.z ?? 1);
  const dy = Math.max(1, dims.y);
  const dx = Math.max(1, dims.x);
  const csz = Math.max(1, Math.min(dz, Math.floor(chunkSize.z ?? dz) || 1)); // one chunk deep if z not given
  const csy = Math.max(1, Math.min(dy, Math.floor(chunkSize.y) || 1));
  const csx = Math.max(1, Math.min(dx, Math.floor(chunkSize.x) || 1));

  const chunks: { data: Uint8Array | Uint16Array; dims: { x: number; y: number; z: number } }[] = [];

  const sourceStride = {
    z: dy * dx * numComponents,
    y: dx * numComponents
  };

  const numChunksZ = Math.ceil(dz / csz);
  const numChunksY = Math.ceil(dy / csy);
  const numChunksX = Math.ceil(dx / csx);

  // Zero-copy fast path for the common 1-chunk case (avoids duplicating 50-200 MB array on main thread)
  if (numChunksZ === 1 && numChunksY === 1 && numChunksX === 1) {
    return [{ data: arr, dims: { x: dx, y: dy, z: dz } }];
  }

  for (let cz = 0; cz < numChunksZ; cz++) {
    for (let cy = 0; cy < numChunksY; cy++) {
      for (let cx = 0; cx < numChunksX; cx++) {
        const startZ = cz * csz;
        const startY = cy * csy;
        const startX = cx * csx;

        const endZ = Math.min(startZ + csz, dz);
        const endY = Math.min(startY + csy, dy);
        const endX = Math.min(startX + csx, dx);

        const rowLength = endX - startX;
        const chunkDepth = endZ - startZ;
        const chunkHeight = endY - startY;

        if (chunkDepth <= 0 || chunkHeight <= 0 || rowLength <= 0) continue;

        const rowElements = rowLength * numComponents;

        const chunk = useF16
          ? new Uint16Array(chunkDepth * chunkHeight * rowElements)
          : new Uint8Array(chunkDepth * chunkHeight * rowElements);
        let chunkOffset = 0;

        for (let z = startZ; z < endZ; z++) {
          for (let y = startY; y < endY; y++) {
            const rowOffset = z * sourceStride.z + y * sourceStride.y + startX * numComponents;
            chunk.set(arr.subarray(rowOffset, rowOffset + rowElements), chunkOffset);
            chunkOffset += rowElements;
          }
        }
        chunks.push({ data: chunk, dims: { x: rowLength, y: chunkHeight, z: chunkDepth } });
      }
    }
  }

  return chunks;
}