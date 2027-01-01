import { buildGridBasinMask } from './oceanBasins';
import { decodeCFTime, isLonInBox } from './oceanAnalytics';

export type VerticalMetric =
  | 'vertical_mean'
  | 'column_inventory'
  | 'iso_upper_depth'
  | 'iso_lower_depth'
  | 'iso_thickness'
  | 'min_depth'
  | 'max_depth';

export type IsoCompare = 'le' | 'ge' | 'eq';

export interface RegionBBox {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

export type RegionScope = 'global' | 'basin' | 'bbox';

export interface RegionFilter {
  regionType?: RegionScope;
  basinId?: number;
  bbox?: RegionBBox | null;
}

export interface NormalizedDepthAxis {
  /** Positive-downward depths in meters, sorted strictly ascending (length = validLevels). */
  depthsM: Float64Array;
  /** Original raw zArray values aligned with `depthsM`. */
  rawDepths: Float64Array;
  /** Original z index in `zArray` corresponding to each entry in `depthsM`. */
  origIndices: Int32Array;
  /** Multiplicative unit-to-meters scale factor applied. */
  scaleFactor: number;
  /** True when the raw coordinate used negative-downward elevation sign convention. */
  wasNegativeDownward: boolean;
}

/**
 * Converts a CF/oceanographic vertical coordinate unit string to its multiplicative factor into meters.
 * Supports `mm`, `cm`, `dm`, `km`, `dbar`, `bar`, `hPa`, `kPa`, `Pa`, `m` (exact and descriptive CF strings).
 */
export function depthUnitToMetersFactor(unit?: string): number {
  if (!unit) return 1;
  const u = unit.trim().toLowerCase();
  if (!u) return 1;

  // Exact matches first (fast path, prevents substring collisions like 'm' inside 'cm' or 'pa' inside 'hpa')
  if (/^(mm|millimet(er|re)s?)$/.test(u)) return 0.001;
  if (/^(cm|centimet(er|re)s?)$/.test(u)) return 0.01;
  if (/^(dm|decimet(er|re)s?)$/.test(u)) return 0.1;
  if (/^(km|kilomet(er|re)s?)$/.test(u)) return 1000;
  if (/^(dbar|db|decibars?)$/.test(u)) return 1;
  if (/^(bars?)$/.test(u)) return 10;
  if (/^(hpa|hectopascals?)$/.test(u)) return 0.01;
  if (/^(kpa|kilopascals?)$/.test(u)) return 0.1;
  if (/^(pa|pascals?)$/.test(u)) return 1e-4;
  if (/^(m|met(er|re)s?)$/.test(u)) return 1;

  // Descriptive CF strings (e.g. "centimeters below sea surface", "decibars (dbar)", "pressure in hPa")
  if (/\b(mm|millimet(er|re)s?)\b/.test(u)) return 0.001;
  if (/\b(cm|centimet(er|re)s?)\b/.test(u)) return 0.01;
  if (/\b(dm|decimet(er|re)s?)\b/.test(u)) return 0.1;
  if (/\b(km|kilomet(er|re)s?)\b/.test(u)) return 1000;
  if (/\b(dbar|db|decibars?)\b/.test(u)) return 1;
  if (/\b(bars?)\b/.test(u)) return 10;
  if (/\b(hpa|hectopascals?)\b/.test(u)) return 0.01;
  if (/\b(kpa|kilopascals?)\b/.test(u)) return 0.1;
  if (/\b(pa|pascals?)\b/.test(u)) return 1e-4;
  if (/\b(m|met(er|re)s?)\b/.test(u)) return 1;

  return 1;
}

/**
 * Normalizes any oceanographic depth coordinate (`cm`, `dm`, `mm`, `km`, `dbar`, `hPa`, `Pa`, `m`;
 * ascending or descending; positive-downward or negative-downward) into positive-downward meters
 * sorted ascending (surface -> abyss) together with the index order permutation `origIndices`.
 */
export function normalizeDepthAxis(
  zArray: ArrayLike<number>,
  zUnit?: string,
  positive?: string
): NormalizedDepthAxis {
  const scaleFactor = depthUnitToMetersFactor(zUnit);
  const rawEntries: Array<{ idx: number; raw: number; scaled: number }> = [];
  let minScaled = Infinity;
  let maxScaled = -Infinity;

  for (let i = 0; i < zArray.length; i++) {
    const raw = Number(zArray[i]);
    if (!Number.isFinite(raw)) continue;
    const scaled = raw * scaleFactor;
    if (scaled < minScaled) minScaled = scaled;
    if (scaled > maxScaled) maxScaled = scaled;
    rawEntries.push({ idx: i, raw, scaled });
  }

  // Negative-downward convention (e.g. ROMS/FVCOM/ocean elevation: [0, -10, -50, -1000],
  // mixed-sign with positive surface bin [+0.5, -5, -20, -100], or positive="up")
  let negCount = 0;
  let posCount = 0;
  for (let i = 0; i < rawEntries.length; i++) {
    if (rawEntries[i].scaled < -1e-9) negCount++;
    else if (rawEntries[i].scaled > 1e-9) posCount++;
  }
  const sortedScaled = rawEntries.map((e) => e.scaled).sort((a, b) => a - b);
  const medianScaled =
    sortedScaled.length === 0
      ? 0
      : sortedScaled.length % 2 === 1
        ? sortedScaled[sortedScaled.length >> 1]
        : 0.5 * (sortedScaled[(sortedScaled.length >> 1) - 1] + sortedScaled[sortedScaled.length >> 1]);

  const posLower = positive?.trim().toLowerCase();
  const wasNegativeDownward =
    rawEntries.length > 0 &&
    posLower !== 'down' &&
    ((maxScaled <= 1e-9 && minScaled < 0) ||
      (posLower === 'up' && minScaled < 0) ||
      (negCount > posCount && medianScaled < 0));

  const normalized = rawEntries.map((e) => {
    const d = wasNegativeDownward ? -e.scaled : e.scaled;
    return {
      idx: e.idx,
      raw: e.raw,
      depthM: d === 0 ? 0 : d,
    };
  });

  normalized.sort((a, b) => a.depthM - b.depthM);

  const n = normalized.length;
  const depthsM = new Float64Array(n);
  const rawDepths = new Float64Array(n);
  const origIndices = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    depthsM[i] = normalized[i].depthM;
    rawDepths[i] = normalized[i].raw;
    origIndices[i] = normalized[i].idx;
  }

  return { depthsM, rawDepths, origIndices, scaleFactor, wasNegativeDownward };
}

/**
 * Linearly subsamples/resamples a 1D coordinate array to match `targetLen` when a field
 * has been coarsened (`coord.length !== targetLen`). Returns exact values when lengths match.
 */
export function alignCoordToLength(
  coord: ArrayLike<number> | undefined,
  targetLen: number,
  isLon = false
): Float64Array {
  const out = new Float64Array(Math.max(0, targetLen));
  if (targetLen <= 0) return out;
  if (!coord || coord.length === 0) {
    for (let i = 0; i < targetLen; i++) out[i] = i;
    return out;
  }
  const srcLen = coord.length;
  if (srcLen === targetLen) {
    for (let i = 0; i < targetLen; i++) out[i] = Number(coord[i]);
    return out;
  }
  if (targetLen === 1) {
    out[0] = Number(coord[Math.floor((srcLen - 1) / 2)]);
    return out;
  }
  const scale = (srcLen - 1) / (targetLen - 1);
  for (let i = 0; i < targetLen; i++) {
    const pos = i * scale;
    const lo = Math.floor(pos);
    const hi = Math.min(srcLen - 1, lo + 1);
    const frac = pos - lo;
    const v0 = Number(coord[lo]);
    const v1 = Number(coord[hi]);
    if (Number.isFinite(v0) && Number.isFinite(v1)) {
      if (isLon && Math.abs(v1 - v0) > 180) {
        const delta = (((v1 - v0) + 540) % 360) - 180;
        let interp = v0 + frac * delta;
        if (interp > 180 && (v0 <= 180 || v1 <= 180)) interp -= 360;
        else if (interp < -180) interp += 360;
        out[i] = interp;
      } else {
        out[i] = v0 + frac * (v1 - v0);
      }
    } else {
      out[i] = Number.isFinite(v0) ? v0 : v1;
    }
  }
  return out;
}

/**
 * Computes spherical latitude-band area weights `cos(lat) * |dLat|` from midpoint cell edges
 * so non-uniform (e.g. Mercator / stretched-tropical / Gaussian) latitude grids integrate area accurately.
 */
export function computeLatAreaWeights(yArray: ArrayLike<number>): Float64Array {
  const ny = yArray.length;
  const weights = new Float64Array(ny);
  if (ny === 0) return weights;
  if (ny === 1) {
    const lat = Number(yArray[0]);
    weights[0] = Number.isFinite(lat) ? Math.max(1e-6, Math.cos((lat * Math.PI) / 180)) : 0;
    return weights;
  }
  for (let y = 0; y < ny; y++) {
    const lat = Number(yArray[y]);
    if (!Number.isFinite(lat)) {
      weights[y] = 0;
      continue;
    }
    const cosLat = Math.max(1e-6, Math.cos((lat * Math.PI) / 180));
    let dLat: number;
    if (y === 0) {
      dLat = Math.abs(Number(yArray[1]) - lat);
    } else if (y === ny - 1) {
      dLat = Math.abs(lat - Number(yArray[ny - 2]));
    } else {
      const prev = Number(yArray[y - 1]);
      const next = Number(yArray[y + 1]);
      const dPrev = Number.isFinite(prev) ? Math.abs(lat - prev) : NaN;
      const dNext = Number.isFinite(next) ? Math.abs(next - lat) : NaN;
      if (Number.isFinite(dPrev) && Number.isFinite(dNext)) {
        dLat = 0.5 * (dPrev + dNext);
      } else if (Number.isFinite(dPrev)) {
        dLat = dPrev;
      } else if (Number.isFinite(dNext)) {
        dLat = dNext;
      } else {
        dLat = 1;
      }
    }
    if (!Number.isFinite(dLat) || dLat <= 0) dLat = 1;
    weights[y] = cosLat * dLat;
  }
  return weights;
}

/**
 * Builds a 2D [ny * nx] Uint8Array inclusion mask (1 = inside, 0 = outside) supporting
 * `global`, `basin` (Fay & McKinley 2014), and `bbox` (including antimeridian-crossing,
 * prime-meridian-crossing, full-globe, -180..180, and 0..360 longitude boxes).
 */
export function buildRegionMask2D(
  yArray: ArrayLike<number>,
  xArray: ArrayLike<number>,
  filter?: RegionFilter
): Uint8Array {
  const ny = yArray.length;
  const nx = xArray.length;
  const regionType = filter?.regionType ?? 'global';

  if (regionType === 'basin') {
    return buildGridBasinMask(filter?.basinId ?? 0, yArray, xArray);
  }

  const out = new Uint8Array(ny * nx);
  if (regionType !== 'bbox' || !filter?.bbox) {
    out.fill(1);
    return out;
  }

  const { latMin, latMax, lonMin, lonMax } = filter.bbox;
  const loLat = Math.min(latMin, latMax);
  const hiLat = Math.max(latMin, latMax);

  const lonInside = new Uint8Array(nx);
  for (let x = 0; x < nx; x++) {
    const lx = Number(xArray[x]);
    if (!Number.isFinite(lx)) continue;
    lonInside[x] = isLonInBox(lx, lonMin, lonMax) ? 1 : 0;
  }

  for (let y = 0; y < ny; y++) {
    const lat = Number(yArray[y]);
    if (!Number.isFinite(lat) || lat < loLat || lat > hiLat) continue;
    const rowOff = y * nx;
    for (let x = 0; x < nx; x++) {
      out[rowOff + x] = lonInside[x];
    }
  }

  return out;
}

export interface VerticalDiagnosticParams {
  data: ArrayLike<number>;
  shape: number[]; // [nz, ny, nx]
  zArray: ArrayLike<number>;
  zUnit?: string;
  metric: VerticalMetric;
  /** Depth integration / search bounds in meters (defaults to full column depth span). */
  depthMin?: number;
  depthMax?: number;
  /** Threshold value for `iso_upper_depth`, `iso_lower_depth`, `iso_thickness`. */
  threshold?: number;
  /** Comparison mode for isosurface diagnostics (default: `'le'`). */
  compare?: IsoCompare;
  /** Optional physical unit of the input field (used to format `unitSuffix`). */
  varUnit?: string;
  /** Optional 2D [ny * nx] mask (1 = compute, 0 = NaN). */
  mask2d?: Uint8Array;
}

export interface VerticalDiagnosticResult {
  data: Float32Array;
  shape: [number, number];
  minVal: number;
  maxVal: number;
  labelZh: string;
  labelEn: string;
  unitSuffix: string;
  validPixels: number;
}

function fmtDepthBound(v: number): string {
  if (!Number.isFinite(v)) return '?';
  return Math.abs(v) >= 100 || Math.abs(v - Math.round(v)) < 1e-6 ? v.toFixed(0) : v.toFixed(1);
}

/**
 * Pure TypeScript vertical column diagnostics for 3D `[nz, ny, nx]` oceanographic volumes:
 * - `vertical_mean` & `column_inventory`: exact piecewise-linear trapezoidal integration over
 *   `[depthMin, depthMax]` with linear interpolation at exact sub-grid boundaries.
 * - `iso_upper_depth`, `iso_lower_depth`, `iso_thickness`: exact piecewise-linear threshold
 *   crossing interpolation supporting `compare: 'le' | 'ge' | 'eq'`.
 * - `min_depth`, `max_depth`: exact depth of column minimum / maximum within `[depthMin, depthMax]`.
 */
export function computeVerticalDiagnosticField(
  params: VerticalDiagnosticParams
): VerticalDiagnosticResult | null {
  const {
    data,
    shape,
    zArray,
    zUnit,
    metric,
    threshold = 0,
    compare = 'le',
    varUnit = '',
    mask2d,
  } = params;

  if (shape.length !== 3) return null;
  const [nz, ny, nx] = shape;
  const stride = ny * nx;
  if (nz <= 0 || ny <= 0 || nx <= 0 || data.length < nz * stride) return null;

  // P1-10: Linearly subsample zArray if the 3D cube was coarsened so depths span the full column
  const alignedZ = alignCoordToLength(zArray, nz);
  const normZ = normalizeDepthAxis(alignedZ, zUnit);
  const nLevels = normZ.depthsM.length;
  if (nLevels === 0) return null;

  const depthsM = normZ.depthsM;
  const origIndices = normZ.origIndices;
  const colMinD = depthsM[0];
  const colMaxD = depthsM[nLevels - 1];

  // P3 parity: handle negative-elevation depth bounds cleanly without flipping an accidental
  // negative depthMin into +|depthMin| when depthMax is positive on a positive-downward axis.
  const rawMin = params.depthMin !== undefined && Number.isFinite(params.depthMin) ? params.depthMin : undefined;
  const rawMax = params.depthMax !== undefined && Number.isFinite(params.depthMax) ? params.depthMax : undefined;
  const treatNegativeAsElevation =
    normZ.wasNegativeDownward ||
    ((rawMin !== undefined && rawMin < 0 && (rawMax === undefined || rawMax <= 0)) ||
      (rawMax !== undefined && rawMax < 0 && (rawMin === undefined || rawMin <= 0)));
  const normalizeBound = (b: number | undefined, fallback: number): number => {
    if (b === undefined) return fallback;
    if (b < 0) return treatNegativeAsElevation ? -b : Math.max(0, colMinD);
    return b;
  };
  let zLo = normalizeBound(rawMin, colMinD);
  let zHi = normalizeBound(rawMax, colMaxD);
  if (zLo > zHi) {
    const tmp = zLo;
    zLo = zHi;
    zHi = tmp;
  }

  const out = new Float32Array(stride);
  out.fill(NaN);

  const isIso =
    metric === 'iso_upper_depth' ||
    metric === 'iso_lower_depth' ||
    metric === 'iso_thickness';
  const isIntegral = metric === 'vertical_mean' || metric === 'column_inventory';

  let validPixels = 0;
  let minVal = Infinity;
  let maxVal = -Infinity;

  // Cache-tiled k-outer / pixel-inner sequential streaming (zero strided cache misses, zero closures)
  const TILE = 1024;
  const hasPrev = new Uint8Array(TILE);
  const prevZ = new Float64Array(TILE);
  const prevV = new Float64Array(TILE);

  if (isIntegral) {
    const isMean = metric === 'vertical_mean';
    const isPointDepth = zLo === zHi;
    const integral = new Float64Array(TILE);
    const totalDz = new Float64Array(TILE);
    const singleSum = new Float64Array(TILE);
    const singleCnt = new Uint32Array(TILE);
    const pointHit = isPointDepth ? new Uint8Array(TILE) : null;
    const pointVal = isPointDepth ? new Float64Array(TILE) : null;

    for (let base = 0; base < stride; base += TILE) {
      const len = Math.min(TILE, stride - base);
      hasPrev.fill(0, 0, len);
      integral.fill(0, 0, len);
      totalDz.fill(0, 0, len);
      singleSum.fill(0, 0, len);
      singleCnt.fill(0, 0, len);
      if (pointHit) pointHit.fill(0, 0, len);

      for (let k = 0; k < nLevels; k++) {
        const origZ = origIndices[k];
        if (origZ >= nz) continue;
        const zk = depthsM[k];
        const rowOff = origZ * stride + base;
        const inRange = zk >= zLo && zk <= zHi;

        if (isPointDepth && pointHit && pointVal) {
          const exactHit = Math.abs(zk - zLo) <= 1e-12;
          for (let p = 0; p < len; p++) {
            if (mask2d && !mask2d[base + p]) continue;
            const v = Number(data[rowOff + p]);
            if (!Number.isFinite(v)) continue;
            if (!pointHit[p]) {
              if (hasPrev[p] && prevZ[p] < zLo && zLo < zk) {
                const t = (zLo - prevZ[p]) / (zk - prevZ[p]);
                pointVal[p] = isMean ? prevV[p] + t * (v - prevV[p]) : 0;
                pointHit[p] = 1;
              } else if (exactHit) {
                pointVal[p] = isMean ? v : 0;
                pointHit[p] = 1;
              }
            }
            hasPrev[p] = 1;
            prevZ[p] = zk;
            prevV[p] = v;
          }
        } else {
          for (let p = 0; p < len; p++) {
            if (mask2d && !mask2d[base + p]) continue;
            const v = Number(data[rowOff + p]);
            if (!Number.isFinite(v)) continue;
            if (inRange) {
              singleSum[p] += v;
              singleCnt[p]++;
            }
            if (hasPrev[p]) {
              const za = prevZ[p];
              const dzFull = zk - za;
              if (dzFull > 0) {
                const a = za > zLo ? za : zLo;
                const b = zk < zHi ? zk : zHi;
                if (b > a) {
                  const va = prevV[p];
                  const dv = v - va;
                  const fa = a === za ? va : va + ((a - za) / dzFull) * dv;
                  const fb = b === zk ? v : va + ((b - za) / dzFull) * dv;
                  const segDz = b - a;
                  integral[p] += 0.5 * (fa + fb) * segDz;
                  totalDz[p] += segDz;
                }
              }
            }
            hasPrev[p] = 1;
            prevZ[p] = zk;
            prevV[p] = v;
          }
        }
      }

      for (let p = 0; p < len; p++) {
        if (!hasPrev[p]) continue;
        let result = NaN;
        if (isPointDepth && pointHit && pointVal) {
          if (pointHit[p]) result = pointVal[p];
        } else if (totalDz[p] > 0) {
          result = isMean ? integral[p] / totalDz[p] : integral[p];
        } else if (isMean && singleCnt[p] > 0) {
          result = singleSum[p] / singleCnt[p];
        }
        if (Number.isFinite(result)) {
          out[base + p] = result;
          validPixels++;
          if (result < minVal) minVal = result;
          if (result > maxVal) maxVal = result;
        }
      }
    }
  } else if (isIso) {
    const isPointDepth = zLo === zHi;
    const isEq = compare === 'eq';
    const isLe = compare === 'le';
    const upper = new Float64Array(TILE);
    const lower = new Float64Array(TILE);
    const thickness = new Float64Array(TILE);
    const hasDataInRange = new Uint8Array(TILE);
    const pointDone = isPointDepth ? new Uint8Array(TILE) : null;

    for (let base = 0; base < stride; base += TILE) {
      const len = Math.min(TILE, stride - base);
      hasPrev.fill(0, 0, len);
      upper.fill(Infinity, 0, len);
      lower.fill(-Infinity, 0, len);
      thickness.fill(0, 0, len);
      hasDataInRange.fill(0, 0, len);
      if (pointDone) pointDone.fill(0, 0, len);

      for (let k = 0; k < nLevels; k++) {
        const origZ = origIndices[k];
        if (origZ >= nz) continue;
        const zk = depthsM[k];
        const rowOff = origZ * stride + base;
        const inRange = zk >= zLo && zk <= zHi;

        if (isEq) {
          for (let p = 0; p < len; p++) {
            if (mask2d && !mask2d[base + p]) continue;
            const v = Number(data[rowOff + p]);
            if (!Number.isFinite(v)) continue;
            if (inRange) {
              hasDataInRange[p] = 1;
              if (v === threshold) {
                if (zk < upper[p]) upper[p] = zk;
                if (zk > lower[p]) lower[p] = zk;
              }
            }
            if (hasPrev[p]) {
              const za = prevZ[p];
              const dzFull = zk - za;
              if (isPointDepth) {
                if (pointDone && !pointDone[p] && za < zLo && zLo < zk && dzFull > 0) {
                  hasDataInRange[p] = 1;
                  const vAtZ = prevV[p] + ((zLo - za) / dzFull) * (v - prevV[p]);
                  if (Math.abs(vAtZ - threshold) <= 1e-12) {
                    if (zLo < upper[p]) upper[p] = zLo;
                    if (zLo > lower[p]) lower[p] = zLo;
                  }
                  pointDone[p] = 1;
                }
              } else if (dzFull > 0) {
                const a = za > zLo ? za : zLo;
                const b = zk < zHi ? zk : zHi;
                if (b > a) {
                  hasDataInRange[p] = 1;
                  const va = prevV[p];
                  const dv = v - va;
                  const fa = a === za ? va : va + ((a - za) / dzFull) * dv;
                  const fb = b === zk ? v : va + ((b - za) / dzFull) * dv;
                  const da = fa - threshold;
                  const db = fb - threshold;
                  if (da === 0 && db === 0) {
                    if (a < upper[p]) upper[p] = a;
                    if (b > lower[p]) lower[p] = b;
                  } else if ((da <= 0 && db >= 0) || (da >= 0 && db <= 0)) {
                    const zCross = a + ((threshold - fa) / (fb - fa)) * (b - a);
                    if (zCross < upper[p]) upper[p] = zCross;
                    if (zCross > lower[p]) lower[p] = zCross;
                  }
                }
              }
            }
            hasPrev[p] = 1;
            prevZ[p] = zk;
            prevV[p] = v;
          }
        } else if (isLe) {
          for (let p = 0; p < len; p++) {
            if (mask2d && !mask2d[base + p]) continue;
            const v = Number(data[rowOff + p]);
            if (!Number.isFinite(v)) continue;
            if (inRange) {
              hasDataInRange[p] = 1;
              if (v <= threshold) {
                if (zk < upper[p]) upper[p] = zk;
                if (zk > lower[p]) lower[p] = zk;
              }
            }
            if (hasPrev[p]) {
              const za = prevZ[p];
              const dzFull = zk - za;
              if (isPointDepth) {
                if (pointDone && !pointDone[p] && za < zLo && zLo < zk && dzFull > 0) {
                  hasDataInRange[p] = 1;
                  const vAtZ = prevV[p] + ((zLo - za) / dzFull) * (v - prevV[p]);
                  if (vAtZ <= threshold) {
                    if (zLo < upper[p]) upper[p] = zLo;
                    if (zLo > lower[p]) lower[p] = zLo;
                  }
                  pointDone[p] = 1;
                }
              } else if (dzFull > 0) {
                const a = za > zLo ? za : zLo;
                const b = zk < zHi ? zk : zHi;
                if (b > a) {
                  hasDataInRange[p] = 1;
                  const va = prevV[p];
                  const dv = v - va;
                  const fa = a === za ? va : va + ((a - za) / dzFull) * dv;
                  const fb = b === zk ? v : va + ((b - za) / dzFull) * dv;
                  const qa = fa <= threshold;
                  const qb = fb <= threshold;
                  if (qa && qb) {
                    if (a < upper[p]) upper[p] = a;
                    if (b > lower[p]) lower[p] = b;
                    thickness[p] += b - a;
                  } else if (qa) {
                    const zCross = a + ((threshold - fa) / (fb - fa)) * (b - a);
                    if (a < upper[p]) upper[p] = a;
                    if (zCross > lower[p]) lower[p] = zCross;
                    thickness[p] += zCross - a;
                  } else if (qb) {
                    const zCross = a + ((threshold - fa) / (fb - fa)) * (b - a);
                    if (zCross < upper[p]) upper[p] = zCross;
                    if (b > lower[p]) lower[p] = b;
                    thickness[p] += b - zCross;
                  }
                }
              }
            }
            hasPrev[p] = 1;
            prevZ[p] = zk;
            prevV[p] = v;
          }
        } else {
          // compare === 'ge'
          for (let p = 0; p < len; p++) {
            if (mask2d && !mask2d[base + p]) continue;
            const v = Number(data[rowOff + p]);
            if (!Number.isFinite(v)) continue;
            if (inRange) {
              hasDataInRange[p] = 1;
              if (v >= threshold) {
                if (zk < upper[p]) upper[p] = zk;
                if (zk > lower[p]) lower[p] = zk;
              }
            }
            if (hasPrev[p]) {
              const za = prevZ[p];
              const dzFull = zk - za;
              if (isPointDepth) {
                if (pointDone && !pointDone[p] && za < zLo && zLo < zk && dzFull > 0) {
                  hasDataInRange[p] = 1;
                  const vAtZ = prevV[p] + ((zLo - za) / dzFull) * (v - prevV[p]);
                  if (vAtZ >= threshold) {
                    if (zLo < upper[p]) upper[p] = zLo;
                    if (zLo > lower[p]) lower[p] = zLo;
                  }
                  pointDone[p] = 1;
                }
              } else if (dzFull > 0) {
                const a = za > zLo ? za : zLo;
                const b = zk < zHi ? zk : zHi;
                if (b > a) {
                  hasDataInRange[p] = 1;
                  const va = prevV[p];
                  const dv = v - va;
                  const fa = a === za ? va : va + ((a - za) / dzFull) * dv;
                  const fb = b === zk ? v : va + ((b - za) / dzFull) * dv;
                  const qa = fa >= threshold;
                  const qb = fb >= threshold;
                  if (qa && qb) {
                    if (a < upper[p]) upper[p] = a;
                    if (b > lower[p]) lower[p] = b;
                    thickness[p] += b - a;
                  } else if (qa) {
                    const zCross = a + ((threshold - fa) / (fb - fa)) * (b - a);
                    if (a < upper[p]) upper[p] = a;
                    if (zCross > lower[p]) lower[p] = zCross;
                    thickness[p] += zCross - a;
                  } else if (qb) {
                    const zCross = a + ((threshold - fa) / (fb - fa)) * (b - a);
                    if (zCross < upper[p]) upper[p] = zCross;
                    if (b > lower[p]) lower[p] = b;
                    thickness[p] += b - zCross;
                  }
                }
              }
            }
            hasPrev[p] = 1;
            prevZ[p] = zk;
            prevV[p] = v;
          }
        }
      }

      for (let p = 0; p < len; p++) {
        if (!hasPrev[p]) continue;
        let result = NaN;
        if (metric === 'iso_upper_depth') {
          result = Number.isFinite(upper[p]) ? upper[p] : NaN;
        } else if (metric === 'iso_lower_depth') {
          result = Number.isFinite(lower[p]) ? lower[p] : NaN;
        } else if (isEq) {
          result = hasDataInRange[p]
            ? Number.isFinite(upper[p]) && Number.isFinite(lower[p])
              ? Math.max(0, lower[p] - upper[p])
              : 0
            : NaN;
        } else {
          result = hasDataInRange[p] ? thickness[p] : NaN;
        }
        if (Number.isFinite(result)) {
          out[base + p] = result;
          validPixels++;
          if (result < minVal) minVal = result;
          if (result > maxVal) maxVal = result;
        }
      }
    }
  } else {
    // min_depth or max_depth over clipped piecewise-linear column within [zLo, zHi]
    const wantMin = metric === 'min_depth';
    const initV = wantMin ? Infinity : -Infinity;
    const bestNodeV = new Float64Array(TILE);
    const bestNodeZ = new Float64Array(TILE);
    const bestBoundV = new Float64Array(TILE);
    const bestBoundZ = new Float64Array(TILE);

    for (let base = 0; base < stride; base += TILE) {
      const len = Math.min(TILE, stride - base);
      hasPrev.fill(0, 0, len);
      bestNodeV.fill(initV, 0, len);
      bestNodeZ.fill(NaN, 0, len);
      bestBoundV.fill(initV, 0, len);
      bestBoundZ.fill(NaN, 0, len);

      for (let k = 0; k < nLevels; k++) {
        const origZ = origIndices[k];
        if (origZ >= nz) continue;
        const zk = depthsM[k];
        const rowOff = origZ * stride + base;
        const inRange = zk >= zLo && zk <= zHi;

        if (wantMin) {
          for (let p = 0; p < len; p++) {
            if (mask2d && !mask2d[base + p]) continue;
            const v = Number(data[rowOff + p]);
            if (!Number.isFinite(v)) continue;
            if (inRange && v < bestNodeV[p]) {
              bestNodeV[p] = v;
              bestNodeZ[p] = zk;
            }
            if (hasPrev[p]) {
              const za = prevZ[p];
              const dzFull = zk - za;
              if (dzFull > 0) {
                const va = prevV[p];
                const dv = v - va;
                if (za < zLo && zLo < zk) {
                  const vb = va + ((zLo - za) / dzFull) * dv;
                  if (vb < bestBoundV[p]) {
                    bestBoundV[p] = vb;
                    bestBoundZ[p] = zLo;
                  }
                }
                if (za < zHi && zHi < zk) {
                  const vb = va + ((zHi - za) / dzFull) * dv;
                  if (vb < bestBoundV[p]) {
                    bestBoundV[p] = vb;
                    bestBoundZ[p] = zHi;
                  }
                }
              }
            }
            hasPrev[p] = 1;
            prevZ[p] = zk;
            prevV[p] = v;
          }
        } else {
          for (let p = 0; p < len; p++) {
            if (mask2d && !mask2d[base + p]) continue;
            const v = Number(data[rowOff + p]);
            if (!Number.isFinite(v)) continue;
            if (inRange && v > bestNodeV[p]) {
              bestNodeV[p] = v;
              bestNodeZ[p] = zk;
            }
            if (hasPrev[p]) {
              const za = prevZ[p];
              const dzFull = zk - za;
              if (dzFull > 0) {
                const va = prevV[p];
                const dv = v - va;
                if (za < zLo && zLo < zk) {
                  const vb = va + ((zLo - za) / dzFull) * dv;
                  if (vb > bestBoundV[p]) {
                    bestBoundV[p] = vb;
                    bestBoundZ[p] = zLo;
                  }
                }
                if (za < zHi && zHi < zk) {
                  const vb = va + ((zHi - za) / dzFull) * dv;
                  if (vb > bestBoundV[p]) {
                    bestBoundV[p] = vb;
                    bestBoundZ[p] = zHi;
                  }
                }
              }
            }
            hasPrev[p] = 1;
            prevZ[p] = zk;
            prevV[p] = v;
          }
        }
      }

      for (let p = 0; p < len; p++) {
        if (!hasPrev[p]) continue;
        // Exact tie-breaking parity: interior grid nodes checked first, boundaries strictly beat nodes
        const useBound = wantMin ? bestBoundV[p] < bestNodeV[p] : bestBoundV[p] > bestNodeV[p];
        const result = useBound ? bestBoundZ[p] : bestNodeZ[p];
        if (Number.isFinite(result)) {
          out[base + p] = result;
          validPixels++;
          if (result < minVal) minVal = result;
          if (result > maxVal) maxVal = result;
        }
      }
    }
  }

  const loStr = fmtDepthBound(zLo);
  const hiStr = fmtDepthBound(zHi);
  const sym = compare === 'le' ? '≤' : compare === 'ge' ? '≥' : '=';
  const cleanUnit = varUnit.trim();

  let labelZh = '';
  let labelEn = '';
  let unitSuffix = 'm';
  switch (metric) {
    case 'vertical_mean':
      labelZh = `垂向均值 (${loStr}–${hiStr} m)`;
      labelEn = `Vertical Mean (${loStr}–${hiStr} m)`;
      unitSuffix = cleanUnit;
      break;
    case 'column_inventory':
      labelZh = `水柱积分 (${loStr}–${hiStr} m)`;
      labelEn = `Column Inventory (${loStr}–${hiStr} m)`;
      unitSuffix = cleanUnit ? `${cleanUnit}·m` : '·m';
      break;
    case 'iso_upper_depth':
      labelZh = `等值面上界深度 (${sym} ${threshold})`;
      labelEn = `Isosurface Upper Depth (${sym} ${threshold})`;
      unitSuffix = 'm';
      break;
    case 'iso_lower_depth':
      labelZh = `等值面下界深度 (${sym} ${threshold})`;
      labelEn = `Isosurface Lower Depth (${sym} ${threshold})`;
      unitSuffix = 'm';
      break;
    case 'iso_thickness':
      labelZh = `等值层厚度 (${sym} ${threshold})`;
      labelEn = `Isosurface Thickness (${sym} ${threshold})`;
      unitSuffix = 'm';
      break;
    case 'min_depth':
      labelZh = `垂向最小值深度 (${loStr}–${hiStr} m)`;
      labelEn = `Depth of Minimum (${loStr}–${hiStr} m)`;
      unitSuffix = 'm';
      break;
    case 'max_depth':
      labelZh = `垂向最大值深度 (${loStr}–${hiStr} m)`;
      labelEn = `Depth of Maximum (${loStr}–${hiStr} m)`;
      unitSuffix = 'm';
      break;
  }

  return {
    data: out,
    shape: [ny, nx],
    minVal: validPixels > 0 ? minVal : NaN,
    maxVal: validPixels > 0 ? maxVal : NaN,
    labelZh,
    labelEn,
    unitSuffix,
    validPixels,
  };
}

export type MeanAxis = 'zonal' | 'meridional';

export interface ZonalMeridionalMeanParams extends RegionFilter {
  data: ArrayLike<number>;
  shape: number[]; // [ny, nx] or [nz, ny, nx]
  yArray: ArrayLike<number>;
  xArray: ArrayLike<number>;
  zArray?: ArrayLike<number>;
  zUnit?: string;
  axis: MeanAxis;
}

export interface ZonalMeridionalMeanResult {
  axis: MeanAxis;
  is3D: boolean;
  /** Spatial coordinate along the retained axis: latitudes for 'zonal', longitudes for 'meridional'. */
  coords: number[];
  /** Third-axis coordinate (present when `is3D === true`, in original z order). */
  zCoords?: number[];
  /**
   * 1D `[nCoord]` for 2D data, or flattened row-major `[nz, nCoord]` (`z * nCoord + c`) for 3D data.
   */
  values: Float32Array;
  /** Weighted standard deviation (±1σ) matching `values` layout. */
  stds: Float32Array;
  /** Valid cell count per output bin matching `values` layout. */
  counts: Uint32Array;
  /** Output dimensions: `[nCoord]` (2D) or `[nz, nCoord]` (3D). */
  shape: number[];
  minVal: number;
  maxVal: number;
}

/**
 * Computes Zonal Mean (`axis: 'zonal'`, averaging along longitude -> Lat or Depth×Lat) or
 * `cos(lat)`-weighted Meridional Mean (`axis: 'meridional'`, averaging along latitude -> Lon or Depth×Lon),
 * with weighted ±1σ standard deviation and optional `global | basin | bbox` region filtering
 * (including antimeridian-crossing longitude boxes).
 */
export function computeZonalMeridionalMean(
  params: ZonalMeridionalMeanParams
): ZonalMeridionalMeanResult | null {
  const { data, shape, yArray, xArray, zArray, axis } = params;
  if (shape.length < 2) return null;

  const has3D = shape.length >= 3 && shape[0] > 1;
  const nz = shape.length >= 3 ? shape[0] : 1;
  const ny = shape[shape.length - 2];
  const nx = shape[shape.length - 1];
  const stride = ny * nx;
  if (ny <= 0 || nx <= 0 || nz <= 0 || data.length < nz * stride) return null;

  // P1-10 & P2-11: Align coarsened spatial/depth coordinates and weight by cos(lat)*|dlat|
  const yAligned = alignCoordToLength(yArray, ny);
  const xAligned = alignCoordToLength(xArray, nx, true);
  const zAligned = has3D ? alignCoordToLength(zArray, nz) : undefined;

  const mask2d = buildRegionMask2D(yAligned, xAligned, params);
  const latWeights = computeLatAreaWeights(yAligned);

  const nCoord = axis === 'zonal' ? ny : nx;
  const outNz = has3D ? nz : 1;
  const totalOut = outNz * nCoord;
  const values = new Float32Array(totalOut);
  const stds = new Float32Array(totalOut);
  const counts = new Uint32Array(totalOut);
  values.fill(NaN);
  stds.fill(NaN);

  let minVal = Infinity;
  let maxVal = -Infinity;

  if (axis === 'zonal') {
    for (let z = 0; z < outNz; z++) {
      const zOff = z * stride;
      const outOff = z * ny;
      for (let y = 0; y < ny; y++) {
        const rowOff = y * nx;
        const dataRow = zOff + rowOff;
        let cnt = 0;
        let mean = 0;
        let m2 = 0;
        for (let x = 0; x < nx; x++) {
          if (!mask2d[rowOff + x]) continue;
          const v = Number(data[dataRow + x]);
          if (!Number.isFinite(v)) continue;
          cnt++;
          const d = v - mean;
          mean += d / cnt;
          m2 += d * (v - mean);
        }
        counts[outOff + y] = cnt;
        if (cnt > 0) {
          values[outOff + y] = mean;
          stds[outOff + y] = Math.sqrt(Math.max(0, m2 / cnt));
          if (mean < minVal) minVal = mean;
          if (mean > maxVal) maxVal = mean;
        }
      }
    }
  } else {
    // Meridional mean: y-outer / x-inner contiguous single-pass weighted Welford (West 1979)
    const wTotArr = new Float64Array(nx);
    const meanArr = new Float64Array(nx);
    const m2Arr = new Float64Array(nx);
    const cntArr = new Uint32Array(nx);

    for (let z = 0; z < outNz; z++) {
      const zOff = z * stride;
      const outOff = z * nx;
      wTotArr.fill(0);
      meanArr.fill(0);
      m2Arr.fill(0);
      cntArr.fill(0);

      for (let y = 0; y < ny; y++) {
        const w = latWeights[y];
        if (w <= 0) continue;
        const rowOff = y * nx;
        const dataRow = zOff + rowOff;
        for (let x = 0; x < nx; x++) {
          if (!mask2d[rowOff + x]) continue;
          const v = Number(data[dataRow + x]);
          if (!Number.isFinite(v)) continue;
          const newW = wTotArr[x] + w;
          const delta = v - meanArr[x];
          const nextMean = meanArr[x] + (w / newW) * delta;
          m2Arr[x] += w * delta * (v - nextMean);
          meanArr[x] = nextMean;
          wTotArr[x] = newW;
          cntArr[x]++;
        }
      }

      for (let x = 0; x < nx; x++) {
        const cnt = cntArr[x];
        counts[outOff + x] = cnt;
        if (cnt > 0 && wTotArr[x] > 0) {
          const mean = meanArr[x];
          values[outOff + x] = mean;
          stds[outOff + x] = Math.sqrt(Math.max(0, m2Arr[x] / wTotArr[x]));
          if (mean < minVal) minVal = mean;
          if (mean > maxVal) maxVal = mean;
        }
      }
    }
  }

  const coords =
    axis === 'zonal'
      ? Array.from({ length: ny }, (_, y) => Number(yAligned[y]))
      : Array.from({ length: nx }, (_, x) => Number(xAligned[x]));
  const zCoords = has3D
    ? Array.from({ length: nz }, (_, z) => (zAligned ? Number(zAligned[z]) : z))
    : undefined;

  return {
    axis,
    is3D: has3D,
    coords,
    ...(zCoords ? { zCoords } : {}),
    values,
    stds,
    counts,
    shape: has3D ? [nz, nCoord] : [nCoord],
    minVal: Number.isFinite(minVal) ? minVal : NaN,
    maxVal: Number.isFinite(maxVal) ? maxVal : NaN,
  };
}

export interface LocalRegionDepthProfileParams extends RegionFilter {
  data: ArrayLike<number>;
  shape: number[]; // [nz, ny, nx]
  zArray: ArrayLike<number>;
  yArray: ArrayLike<number>;
  xArray: ArrayLike<number>;
  zUnit?: string;
}

export interface LocalRegionDepthProfileResult {
  /** Positive-downward depths in meters, sorted ascending (surface -> deep). */
  depths: number[];
  /** Original raw depth coordinate values corresponding to `depths`. */
  rawDepths: number[];
  /** cos(lat)-weighted mean at each depth level (NaN if no valid ocean cells). */
  values: number[];
  /** cos(lat)-weighted ±1σ standard deviation at each depth level. */
  stds: number[];
  /** Count of finite grid cells contributing at each depth level. */
  validCounts: number[];
  /** Total horizontal cells in the selected region mask. */
  totalCells: number;
}

/**
 * Computes a `cos(lat)` area-weighted vertical depth profile (mean, ±1σ std, valid counts)
 * over `global | basin | bbox` from an in-memory 3D `[nz, ny, nx]` array.
 */
export function computeLocalRegionDepthProfile(
  params: LocalRegionDepthProfileParams
): LocalRegionDepthProfileResult | null {
  const { data, shape, zArray, yArray, xArray, zUnit } = params;
  if (shape.length !== 3) return null;
  const [nz, ny, nx] = shape;
  const stride = ny * nx;
  if (nz <= 0 || ny <= 0 || nx <= 0 || data.length < nz * stride) return null;

  const zAligned = alignCoordToLength(zArray, nz);
  const yAligned = alignCoordToLength(yArray, ny);
  const xAligned = alignCoordToLength(xArray, nx, true);

  const normZ = normalizeDepthAxis(zAligned, zUnit);
  const nLevels = normZ.depthsM.length;
  if (nLevels === 0) return null;

  const mask2d = buildRegionMask2D(yAligned, xAligned, params);
  let totalCells = 0;
  for (let i = 0; i < mask2d.length; i++) {
    if (mask2d[i]) totalCells++;
  }

  const latWeights = computeLatAreaWeights(yAligned);

  const depths: number[] = [];
  const rawDepths: number[] = [];
  const values: number[] = [];
  const stds: number[] = [];
  const validCounts: number[] = [];

  for (let k = 0; k < nLevels; k++) {
    const origZ = normZ.origIndices[k];
    if (origZ >= nz) continue;
    const zOff = origZ * stride;

    // Single-pass contiguous y-outer / x-inner weighted Welford accumulator (West 1979)
    let wTot = 0;
    let mean = 0;
    let m2 = 0;
    let cnt = 0;
    for (let y = 0; y < ny; y++) {
      const w = latWeights[y];
      if (w <= 0) continue;
      const rowOff = y * nx;
      const dataRow = zOff + rowOff;
      for (let x = 0; x < nx; x++) {
        if (!mask2d[rowOff + x]) continue;
        const v = Number(data[dataRow + x]);
        if (!Number.isFinite(v)) continue;
        const newW = wTot + w;
        const delta = v - mean;
        mean += (w / newW) * delta;
        m2 += w * delta * (v - mean);
        wTot = newW;
        cnt++;
      }
    }

    depths.push(normZ.depthsM[k]);
    rawDepths.push(normZ.rawDepths[k]);
    validCounts.push(cnt);

    if (cnt === 0 || wTot <= 0) {
      values.push(NaN);
      stds.push(NaN);
      continue;
    }

    values.push(mean);
    stds.push(Math.sqrt(Math.max(0, m2 / wTot)));
  }

  return {
    depths,
    rawDepths,
    values,
    stds,
    validCounts,
    totalCells,
  };
}

export type HovmollerAxis = 'lon_time' | 'lat_time';

export interface LocalHovmollerParams extends RegionFilter {
  data: ArrayLike<number>;
  shape: number[]; // [nt, ny, nx]
  tArray: ArrayLike<number>;
  tUnit?: string;
  tCalendar?: string;
  yArray: ArrayLike<number>;
  xArray: ArrayLike<number>;
  axis: HovmollerAxis;
}

export interface LocalHovmollerResult {
  axis: HovmollerAxis;
  /** Time coordinate (decoded fractional years if CF time units valid, else raw numeric tArray). */
  timeValues: number[];
  /** Formatted time labels (e.g. "2020-01"). */
  timeLabels: string[];
  /** Spatial coordinate: longitudes for `'lon_time'`, latitudes for `'lat_time'`. */
  spaceCoords: number[];
  /** Flattened row-major `[nt, nSpace]` (`t * nSpace + s`) Float32Array. */
  values: Float32Array;
  shape: [number, number];
  minVal: number;
  maxVal: number;
}

/**
 * Computes a `lon_time` (cos(lat)-weighted meridional average per longitude & time) or
 * `lat_time` (zonal average per latitude & time) Hovmoller matrix from an in-memory 3D
 * `[nt, ny, nx]` dataset with optional `global | basin | bbox` region filtering.
 */
export function computeLocalHovmoller(
  params: LocalHovmollerParams
): LocalHovmollerResult | null {
  const { data, shape, tArray, tUnit, tCalendar, yArray, xArray, axis } = params;
  if (shape.length !== 3) return null;
  const [nt, ny, nx] = shape;
  const stride = ny * nx;
  if (nt <= 0 || ny <= 0 || nx <= 0 || data.length < nt * stride) return null;

  const tAligned = alignCoordToLength(tArray, nt);
  const yAligned = alignCoordToLength(yArray, ny);
  const xAligned = alignCoordToLength(xArray, nx, true);

  const mask2d = buildRegionMask2D(yAligned, xAligned, params);
  const latWeights = computeLatAreaWeights(yAligned);

  const dates = decodeCFTime(tAligned, tUnit, tCalendar);
  const timeValues = Array.from({ length: nt }, (_, t) =>
    dates ? dates[t].yearFrac : Number(tAligned[t])
  );
  const timeLabels = Array.from({ length: nt }, (_, t) =>
    dates ? dates[t].label : String(tAligned[t])
  );

  const nSpace = axis === 'lon_time' ? nx : ny;
  const values = new Float32Array(nt * nSpace);
  values.fill(NaN);

  let minVal = Infinity;
  let maxVal = -Infinity;

  if (axis === 'lon_time') {
    const wTotArr = new Float64Array(nx);
    const wSumArr = new Float64Array(nx);
    for (let t = 0; t < nt; t++) {
      const tOff = t * stride;
      const outOff = t * nx;
      wTotArr.fill(0);
      wSumArr.fill(0);
      for (let y = 0; y < ny; y++) {
        const w = latWeights[y];
        if (w <= 0) continue;
        const rowOff = y * nx;
        const dataRow = tOff + rowOff;
        for (let x = 0; x < nx; x++) {
          if (!mask2d[rowOff + x]) continue;
          const v = Number(data[dataRow + x]);
          if (!Number.isFinite(v)) continue;
          wTotArr[x] += w;
          wSumArr[x] += w * v;
        }
      }
      for (let x = 0; x < nx; x++) {
        if (wTotArr[x] > 0) {
          const m = wSumArr[x] / wTotArr[x];
          values[outOff + x] = m;
          if (m < minVal) minVal = m;
          if (m > maxVal) maxVal = m;
        }
      }
    }
  } else {
    for (let t = 0; t < nt; t++) {
      const tOff = t * stride;
      const outOff = t * ny;
      for (let y = 0; y < ny; y++) {
        const rowOff = y * nx;
        const dataRow = tOff + rowOff;
        let sum = 0;
        let cnt = 0;
        for (let x = 0; x < nx; x++) {
          if (!mask2d[rowOff + x]) continue;
          const v = Number(data[dataRow + x]);
          if (!Number.isFinite(v)) continue;
          sum += v;
          cnt++;
        }
        if (cnt > 0) {
          const m = sum / cnt;
          values[outOff + y] = m;
          if (m < minVal) minVal = m;
          if (m > maxVal) maxVal = m;
        }
      }
    }
  }

  const spaceCoords =
    axis === 'lon_time'
      ? Array.from({ length: nx }, (_, x) => Number(xAligned[x]))
      : Array.from({ length: ny }, (_, y) => Number(yAligned[y]));

  return {
    axis,
    timeValues,
    timeLabels,
    spaceCoords,
    values,
    shape: [nt, nSpace],
    minVal: Number.isFinite(minVal) ? minVal : NaN,
    maxVal: Number.isFinite(maxVal) ? maxVal : NaN,
  };
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x12345678]).buffer)[0] === 0x78;

/**
 * Zero-corruption RFC 4648 base64 encoder for arbitrary-size `Uint8Array` views
 * (respects `byteOffset`/`byteLength`, works identically in browser & Node without stack limits).
 */
export function encodeUint8Base64(arr: Uint8Array): string {
  const len = arr.length;
  if (len === 0) return '';

  const chunks: string[] = [];
  const CHUNK_BYTES = 12288; // multiple of 3 -> no mid-chunk padding
  for (let start = 0; start < len; start += CHUNK_BYTES) {
    const end = Math.min(len, start + CHUNK_BYTES);
    let out = '';
    let i = start;
    const triEnd = end - ((end - start) % 3);
    for (; i < triEnd; i += 3) {
      const b0 = arr[i];
      const b1 = arr[i + 1];
      const b2 = arr[i + 2];
      out +=
        B64_ALPHABET[b0 >>> 2] +
        B64_ALPHABET[((b0 & 3) << 4) | (b1 >>> 4)] +
        B64_ALPHABET[((b1 & 15) << 2) | (b2 >>> 6)] +
        B64_ALPHABET[b2 & 63];
    }
    const rem = end - i;
    if (rem === 1) {
      const b0 = arr[i];
      out += B64_ALPHABET[b0 >>> 2] + B64_ALPHABET[(b0 & 3) << 4] + '==';
    } else if (rem === 2) {
      const b0 = arr[i];
      const b1 = arr[i + 1];
      out +=
        B64_ALPHABET[b0 >>> 2] +
        B64_ALPHABET[((b0 & 3) << 4) | (b1 >>> 4)] +
        B64_ALPHABET[(b1 & 15) << 2] +
        '=';
    }
    chunks.push(out);
  }
  return chunks.join('');
}

/**
 * Encodes a `Float32Array` or numeric `ArrayLike<number>` as little-endian IEEE 754 float32 (`<f4`)
 * base64 for zero-corruption binary transfer to `/api/nc/export_derived_nc`.
 */
export function encodeFloat32Base64(arr: Float32Array | ArrayLike<number>): string {
  const len = arr.length;
  if (len === 0) return '';

  if (IS_LITTLE_ENDIAN) {
    if (arr instanceof Float32Array) {
      return encodeUint8Base64(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
    }
    const f32 = new Float32Array(len);
    for (let i = 0; i < len; i++) f32[i] = Number(arr[i]);
    return encodeUint8Base64(new Uint8Array(f32.buffer));
  }

  const buf = new ArrayBuffer(len * 4);
  const dv = new DataView(buf);
  for (let i = 0; i < len; i++) {
    dv.setFloat32(i * 4, Number(arr[i]), true);
  }
  return encodeUint8Base64(new Uint8Array(buf));
}
