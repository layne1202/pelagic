import * as THREE from 'three';
import { shiftedColToRawCol } from '@/data/geo/projectionPresets';

export interface IsosurfaceOptions {
  /** Fractional longitude UV shift matching GPU volumeLonShift (e.g. 160°W centering) */
  lonShift?: number;
  /** Optional 2D grid basin mask (length srcY * srcX, indexed as iy * srcX + rawIx) */
  basinMask?: Uint8Array | null;
  /** Optional normalized [-1, 1] axis clipping bounds matching PlotStore xRange/yRange/zRange */
  clipBounds?: { xRange?: number[]; yRange?: number[]; zRange?: number[]; flipY?: boolean };
  /** Optional O(1) voxel reader (used for Gear-1.5 GPU volume texture backing without full float stitch) */
  voxelAt?: (idx: number) => number;
}

export interface IsosurfaceSubvolume {
  grid: Float32Array;
  valid: Uint8Array;
  nx: number;
  ny: number;
  nz: number;
}

// Flat unit-cube corner coordinates (8 corners) and edge endpoints (12 edges)
const CORNER_X = new Uint8Array([0, 1, 0, 1, 0, 1, 0, 1]);
const CORNER_Y = new Uint8Array([0, 0, 1, 1, 0, 0, 1, 1]);
const CORNER_Z = new Uint8Array([0, 0, 0, 0, 1, 1, 1, 1]);
const EDGE_A = new Uint8Array([0, 2, 4, 6, 0, 1, 4, 5, 0, 1, 2, 3]);
const EDGE_B = new Uint8Array([1, 3, 5, 7, 2, 3, 6, 7, 4, 5, 6, 7]);

/**
 * Downsamples a 3D volume once (applying lonShift, basinMask, and clipBounds) into a compact
 * reusable subvolume so interactive threshold changes only re-run Surface Nets extraction.
 */
export function subsampleVolumeForIsosurface(
  raw: ArrayLike<number>,
  dataShape: [number, number, number],
  maxDim = 56,
  options?: IsosurfaceOptions
): IsosurfaceSubvolume | null {
  const [srcZ, srcY, srcX] = dataShape;
  if (srcZ < 2 || srcY < 2 || srcX < 2) return null;

  const lonShift = options?.lonShift ?? 0;
  const basinMask = options?.basinMask ?? null;
  const useBasinMask = Boolean(basinMask && basinMask.length === srcY * srcX);
  const clip = options?.clipBounds;
  const hasClipX = Boolean(clip?.xRange && clip.xRange.length >= 2 && (clip.xRange[0] > -1 + 1e-5 || clip.xRange[1] < 1 - 1e-5));
  const hasClipY = Boolean(clip?.yRange && clip.yRange.length >= 2 && (clip.yRange[0] > -1 + 1e-5 || clip.yRange[1] < 1 - 1e-5));
  const hasClipZ = Boolean(clip?.zRange && clip.zRange.length >= 2 && (clip.zRange[0] > -1 + 1e-5 || clip.zRange[1] < 1 - 1e-5));
  const clipFlipY = Boolean(clip?.flipY);
  const xLo = hasClipX ? Math.min(clip!.xRange![0], clip!.xRange![1]) - 1e-6 : -2;
  const xHi = hasClipX ? Math.max(clip!.xRange![0], clip!.xRange![1]) + 1e-6 : 2;
  const yLo = hasClipY ? Math.min(clip!.yRange![0], clip!.yRange![1]) - 1e-6 : -2;
  const yHi = hasClipY ? Math.max(clip!.yRange![0], clip!.yRange![1]) + 1e-6 : 2;
  const zLo = hasClipZ ? Math.min(clip!.zRange![0], clip!.zRange![1]) - 1e-6 : -2;
  const zHi = hasClipZ ? Math.max(clip!.zRange![0], clip!.zRange![1]) + 1e-6 : 2;

  // Subsample strides to keep extraction snappy and mesh crisp
  const sz = Math.max(1, Math.ceil(srcZ / maxDim));
  const sy = Math.max(1, Math.ceil(srcY / maxDim));
  const sx = Math.max(1, Math.ceil(srcX / maxDim));
  const nz = Math.floor((srcZ - 1) / sz) + 1;
  const ny = Math.floor((srcY - 1) / sy) + 1;
  const nx = Math.floor((srcX - 1) / sx) + 1;
  if (nz < 2 || ny < 2 || nx < 2) return null;

  const strideY = srcX;
  const strideZ = srcY * srcX;
  const grid = new Float32Array(nz * ny * nx);
  const valid = new Uint8Array(nz * ny * nx);
  const invSrcX = 1 / Math.max(1, srcX - 1);
  const invSrcY = 1 / Math.max(1, srcY - 1);
  const invSrcZ = 1 / Math.max(1, srcZ - 1);

  // Precompute longitude mapping & X-clip flags once per X column (replaces ~175k calls per volume)
  const rawIxTable = new Int32Array(nx);
  const xClippedTable = new Uint8Array(nx);
  for (let x = 0; x < nx; x++) {
    const screenIx = x * sx;
    if (hasClipX) {
      const xn = 2 * (screenIx * invSrcX) - 1;
      if (xn < xLo || xn > xHi) {
        xClippedTable[x] = 1;
      }
    }
    rawIxTable[x] = lonShift ? shiftedColToRawCol(screenIx, srcX, lonShift) : screenIx;
  }

  for (let z = 0; z < nz; z++) {
    const iz = z * sz;
    let zClipped = false;
    if (hasClipZ) {
      const zn = 2 * (iz * invSrcZ) - 1;
      zClipped = zn < zLo || zn > zHi;
    }
    for (let y = 0; y < ny; y++) {
      const iy = y * sy;
      const gOff = (z * ny + y) * nx;
      if (zClipped) {
        grid.fill(NaN, gOff, gOff + nx);
        continue;
      }
      if (hasClipY) {
        const fyNorm = iy * invSrcY;
        const yn = clipFlipY ? 1 - 2 * fyNorm : 2 * fyNorm - 1;
        if (yn < yLo || yn > yHi) {
          grid.fill(NaN, gOff, gOff + nx);
          continue;
        }
      }
      const sOff = iz * strideZ + iy * strideY;
      const mOff = iy * srcX;
      for (let x = 0; x < nx; x++) {
        if (xClippedTable[x]) {
          grid[gOff + x] = NaN;
          valid[gOff + x] = 0;
          continue;
        }
        const rawIx = rawIxTable[x];
        if (useBasinMask && !basinMask![mOff + rawIx]) {
          grid[gOff + x] = NaN;
          valid[gOff + x] = 0;
          continue;
        }
        const v = options?.voxelAt ? options.voxelAt(sOff + rawIx) : Number(raw[sOff + rawIx]);
        if (Number.isFinite(v)) {
          grid[gOff + x] = v;
          valid[gOff + x] = 1;
        } else {
          grid[gOff + x] = NaN;
          valid[gOff + x] = 0;
        }
      }
    }
  }

  return { grid, valid, nx, ny, nz };
}

/**
 * Extracts a smooth Surface Nets isosurface BufferGeometry from a pre-subsampled subvolume
 * using flat corner/edge offsets and growable typed arrays (zero boxed JS array churn).
 */
export function extractIsosurfaceFromSubvolume(
  sub: IsosurfaceSubvolume,
  boxShape: THREE.Vector3,
  threshold: number,
  flipDepthZ: boolean,
  flipY: boolean
): THREE.BufferGeometry | null {
  if (!sub || sub.nx < 2 || sub.ny < 2 || sub.nz < 2 || !Number.isFinite(threshold)) return null;
  const { grid, valid, nx, ny, nz } = sub;

  const cnx = nx - 1;
  const cny = ny - 1;
  const cnz = nz - 1;
  const planeG = ny * nx;
  const planeC = cny * cnx;
  const cellVert = new Int32Array(cnz * planeC).fill(-1);

  // Growable typed buffers for positions (3 floats/vert) & indices (3 uints/tri)
  let posCap = 4096 * 3;
  let posBuf = new Float32Array(posCap);
  let posLen = 0;

  let idxCap = 8192 * 3;
  let idxBuf = new Uint32Array(idxCap);
  let idxLen = 0;

  const halfX = boxShape.x * 0.5;
  const halfY = boxShape.y * 0.5;
  const halfZ = boxShape.z * 0.5;
  const invCnx = 1 / cnx;
  const invCny = 1 / cny;
  const invCnz = 1 / cnz;

  // Flat corner index offsets from gBase = (z * ny + y) * nx + x
  const o1 = 1;
  const o2 = nx;
  const o3 = nx + 1;
  const o4 = planeG;
  const o5 = planeG + 1;
  const o6 = planeG + nx;
  const o7 = planeG + nx + 1;

  const cornerVals = new Float32Array(8);
  for (let z = 0; z < cnz; z++) {
    const zOffG = z * planeG;
    const zOffC = z * planeC;
    for (let y = 0; y < cny; y++) {
      const yOffG = zOffG + y * nx;
      const yOffC = zOffC + y * cnx;
      for (let x = 0; x < cnx; x++) {
        const gBase = yOffG + x;
        if (
          !valid[gBase] ||
          !valid[gBase + o1] ||
          !valid[gBase + o2] ||
          !valid[gBase + o3] ||
          !valid[gBase + o4] ||
          !valid[gBase + o5] ||
          !valid[gBase + o6] ||
          !valid[gBase + o7]
        ) {
          continue;
        }
        const v0 = grid[gBase] - threshold;
        const v1 = grid[gBase + o1] - threshold;
        const v2 = grid[gBase + o2] - threshold;
        const v3 = grid[gBase + o3] - threshold;
        const v4 = grid[gBase + o4] - threshold;
        const v5 = grid[gBase + o5] - threshold;
        const v6 = grid[gBase + o6] - threshold;
        const v7 = grid[gBase + o7] - threshold;

        let mask = 0;
        if (v0 < 0) mask |= 1;
        if (v1 < 0) mask |= 2;
        if (v2 < 0) mask |= 4;
        if (v3 < 0) mask |= 8;
        if (v4 < 0) mask |= 16;
        if (v5 < 0) mask |= 32;
        if (v6 < 0) mask |= 64;
        if (v7 < 0) mask |= 128;
        if (mask === 0 || mask === 255) continue;

        cornerVals[0] = v0;
        cornerVals[1] = v1;
        cornerVals[2] = v2;
        cornerVals[3] = v3;
        cornerVals[4] = v4;
        cornerVals[5] = v5;
        cornerVals[6] = v6;
        cornerVals[7] = v7;

        let px = 0;
        let py = 0;
        let pz = 0;
        let eCount = 0;
        for (let e = 0; e < 12; e++) {
          const a = EDGE_A[e];
          const b = EDGE_B[e];
          const va = cornerVals[a];
          const vb = cornerVals[b];
          if ((va < 0) === (vb < 0)) continue;
          let t = va / (va - vb);
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
          px += CORNER_X[a] + t * (CORNER_X[b] - CORNER_X[a]);
          py += CORNER_Y[a] + t * (CORNER_Y[b] - CORNER_Y[a]);
          pz += CORNER_Z[a] + t * (CORNER_Z[b] - CORNER_Z[a]);
          eCount++;
        }
        if (eCount === 0) continue;

        const invE = 1 / eCount;
        const fx = (x + px * invE) * invCnx;
        const fy = (y + py * invE) * invCny;
        const fz = (z + pz * invE) * invCnz;
        const wx = -halfX + fx * boxShape.x;
        const wy = flipY ? halfY - fy * boxShape.y : -halfY + fy * boxShape.y;
        const wz = flipDepthZ ? halfZ - fz * boxShape.z : -halfZ + fz * boxShape.z;

        if (posLen + 3 > posCap) {
          posCap *= 2;
          const next = new Float32Array(posCap);
          next.set(posBuf);
          posBuf = next;
        }
        cellVert[yOffC + x] = posLen / 3;
        posBuf[posLen++] = wx;
        posBuf[posLen++] = wy;
        posBuf[posLen++] = wz;
      }
    }
  }

  if (posLen === 0) return null;

  const pushQuad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (idxLen + 6 > idxCap) {
      idxCap *= 2;
      const next = new Uint32Array(idxCap);
      next.set(idxBuf);
      idxBuf = next;
    }
    if (flip) {
      idxBuf[idxLen++] = a;
      idxBuf[idxLen++] = c;
      idxBuf[idxLen++] = b;
      idxBuf[idxLen++] = a;
      idxBuf[idxLen++] = d;
      idxBuf[idxLen++] = c;
    } else {
      idxBuf[idxLen++] = a;
      idxBuf[idxLen++] = b;
      idxBuf[idxLen++] = c;
      idxBuf[idxLen++] = a;
      idxBuf[idxLen++] = c;
      idxBuf[idxLen++] = d;
    }
  };

  // Emit quads across interior edges with sign change using flat index offsets
  for (let z = 1; z < cnz; z++) {
    const zOffG = z * planeG;
    const zOffC = z * planeC;
    const zm1OffC = zOffC - planeC;
    for (let y = 1; y < cny; y++) {
      const yOffG = zOffG + y * nx;
      const yOffC = zOffC + y * cnx;
      const ym1OffC = yOffC - cnx;
      const zm1YOffC = zm1OffC + y * cnx;
      const zm1Ym1OffC = zm1YOffC - cnx;
      for (let x = 1; x < cnx; x++) {
        const g0 = yOffG + x;
        if (!valid[g0]) continue;
        const s0 = grid[g0] < threshold;

        // Edge along +X
        const gx1 = g0 + 1;
        if (valid[gx1] && (grid[gx1] < threshold) !== s0) {
          pushQuad(
            cellVert[zm1Ym1OffC + x],
            cellVert[zm1YOffC + x],
            cellVert[yOffC + x],
            cellVert[ym1OffC + x],
            s0
          );
        }
        // Edge along +Y
        const gy1 = g0 + nx;
        if (valid[gy1] && (grid[gy1] < threshold) !== s0) {
          pushQuad(
            cellVert[zm1YOffC + x - 1],
            cellVert[yOffC + x - 1],
            cellVert[yOffC + x],
            cellVert[zm1YOffC + x],
            s0
          );
        }
        // Edge along +Z
        const gz1 = g0 + planeG;
        if (valid[gz1] && (grid[gz1] < threshold) !== s0) {
          pushQuad(
            cellVert[ym1OffC + x - 1],
            cellVert[ym1OffC + x],
            cellVert[yOffC + x],
            cellVert[yOffC + x - 1],
            s0
          );
        }
      }
    }
  }

  if (idxLen === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(posBuf.slice(0, posLen), 3));
  geo.setIndex(new THREE.BufferAttribute(idxBuf.slice(0, idxLen), 1));
  geo.computeVertexNormals();
  return geo;
}

/**
 * Fast, NaN-safe 3D Surface Nets isosurface extractor.
 * Automatically downsamples volumes larger than `maxDim` per axis so extracting
 * e.g. DO = 60 μmol/kg shell on GLOBAL_DO runs in ~20 ms with smooth normals.
 */
export function buildIsosurfaceGeometry(
  raw: ArrayLike<number>,
  dataShape: [number, number, number],
  boxShape: THREE.Vector3,
  threshold: number,
  flipDepthZ: boolean,
  flipY: boolean,
  maxDim = 56,
  options?: IsosurfaceOptions
): THREE.BufferGeometry | null {
  if (!Number.isFinite(threshold)) return null;
  const mergedOptions: IsosurfaceOptions | undefined =
    options?.clipBounds && options.clipBounds.flipY === undefined
      ? { ...options, clipBounds: { ...options.clipBounds, flipY } }
      : options;
  const sub = subsampleVolumeForIsosurface(raw, dataShape, maxDim, mergedOptions);
  if (!sub) return null;
  return extractIsosurfaceFromSubvolume(sub, boxShape, threshold, flipDepthZ, flipY);
}
