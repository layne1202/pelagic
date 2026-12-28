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

  // Negative-downward convention (e.g. ROMS/FVCOM/ocean elevation: [0, -10, -50, -1000] or positive="up")
  const posLower = positive?.trim().toLowerCase();
  const wasNegativeDownward =
    rawEntries.length > 0 &&
    ((maxScaled <= 1e-9 && minScaled < 0) || (posLower === 'up' && minScaled < 0));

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

  // Reusable per-column buffers (zero heap allocation inside pixel loop)
  const colZ = new Float64Array(nLevels);
  const colV = new Float64Array(nLevels);

  const isIso =
    metric === 'iso_upper_depth' ||
    metric === 'iso_lower_depth' ||
    metric === 'iso_thickness';
  const isIntegral = metric === 'vertical_mean' || metric === 'column_inventory';

  let validPixels = 0;
  let minVal = Infinity;
  let maxVal = -Infinity;

  for (let i = 0; i < stride; i++) {
    if (mask2d && !mask2d[i]) continue;

    // Gather finite levels in ascending positive-downward depth order
    let m = 0;
    for (let k = 0; k < nLevels; k++) {
      const origZ = origIndices[k];
      if (origZ >= nz) continue;
      const v = Number(data[origZ * stride + i]);
      if (Number.isFinite(v)) {
        colZ[m] = depthsM[k];
        colV[m] = v;
        m++;
      }
    }
    if (m === 0) continue;

    let result = NaN;

    if (isIntegral) {
      if (zLo === zHi) {
        // Point-depth evaluation: exact linear interpolation at zLo
        for (let k = 0; k < m; k++) {
          if (Math.abs(colZ[k] - zLo) <= 1e-12) {
            result = metric === 'vertical_mean' ? colV[k] : 0;
            break;
          }
          if (k + 1 < m && colZ[k] < zLo && zLo < colZ[k + 1]) {
            const t = (zLo - colZ[k]) / (colZ[k + 1] - colZ[k]);
            const vAtZ = colV[k] + t * (colV[k + 1] - colV[k]);
            result = metric === 'vertical_mean' ? vAtZ : 0;
            break;
          }
        }
      } else {
        let integral = 0;
        let totalDz = 0;
        for (let k = 0; k < m - 1; k++) {
          const za = colZ[k];
          const zb = colZ[k + 1];
          const dzFull = zb - za;
          if (dzFull <= 0) continue;
          const a = za > zLo ? za : zLo;
          const b = zb < zHi ? zb : zHi;
          if (b <= a) continue;
          const va = colV[k];
          const vb = colV[k + 1];
          const dv = vb - va;
          const fa = a === za ? va : va + ((a - za) / dzFull) * dv;
          const fb = b === zb ? vb : va + ((b - za) / dzFull) * dv;
          const segDz = b - a;
          integral += 0.5 * (fa + fb) * segDz;
          totalDz += segDz;
        }
        if (totalDz > 0) {
          result = metric === 'vertical_mean' ? integral / totalDz : integral;
        } else if (metric === 'vertical_mean') {
          // Single finite point strictly inside [zLo, zHi] (e.g. ultra-shallow shelf)
          let sumSingle = 0;
          let cntSingle = 0;
          for (let k = 0; k < m; k++) {
            if (colZ[k] >= zLo && colZ[k] <= zHi) {
              sumSingle += colV[k];
              cntSingle++;
            }
          }
          if (cntSingle > 0) result = sumSingle / cntSingle;
        }
      }
    } else if (isIso) {
      let upper = Infinity;
      let lower = -Infinity;
      let thickness = 0;
      let hasDataInRange = false;

      if (compare === 'eq') {
        for (let k = 0; k < m; k++) {
          const zk = colZ[k];
          if (zk >= zLo && zk <= zHi) {
            hasDataInRange = true;
            if (colV[k] === threshold) {
              if (zk < upper) upper = zk;
              if (zk > lower) lower = zk;
            }
          }
        }
        if (zLo === zHi) {
          for (let k = 0; k < m - 1; k++) {
            const za = colZ[k];
            const zb = colZ[k + 1];
            if (za < zLo && zLo < zb && zb > za) {
              hasDataInRange = true;
              const vAtZ = colV[k] + ((zLo - za) / (zb - za)) * (colV[k + 1] - colV[k]);
              if (Math.abs(vAtZ - threshold) <= 1e-12) {
                if (zLo < upper) upper = zLo;
                if (zLo > lower) lower = zLo;
              }
              break;
            }
          }
        }
        for (let k = 0; k < m - 1; k++) {
          const za = colZ[k];
          const zb = colZ[k + 1];
          const dzFull = zb - za;
          if (dzFull <= 0) continue;
          const a = za > zLo ? za : zLo;
          const b = zb < zHi ? zb : zHi;
          if (b <= a) continue;
          hasDataInRange = true;
          const va = colV[k];
          const vb = colV[k + 1];
          const dv = vb - va;
          const fa = a === za ? va : va + ((a - za) / dzFull) * dv;
          const fb = b === zb ? vb : va + ((b - za) / dzFull) * dv;
          const da = fa - threshold;
          const db = fb - threshold;

          if (da === 0 && db === 0) {
            if (a < upper) upper = a;
            if (b > lower) lower = b;
          } else if ((da <= 0 && db >= 0) || (da >= 0 && db <= 0)) {
            const zCross = a + ((threshold - fa) / (fb - fa)) * (b - a);
            if (zCross < upper) upper = zCross;
            if (zCross > lower) lower = zCross;
          }
        }
        if (metric === 'iso_upper_depth') {
          result = Number.isFinite(upper) ? upper : NaN;
        } else if (metric === 'iso_lower_depth') {
          result = Number.isFinite(lower) ? lower : NaN;
        } else {
          // iso_thickness for 'eq': span between shallowest and deepest crossing (0 if <=1 crossing in valid water)
          result = hasDataInRange
            ? Number.isFinite(upper) && Number.isFinite(lower)
              ? Math.max(0, lower - upper)
              : 0
            : NaN;
        }
      } else {
        const qualifies = (v: number) => (compare === 'le' ? v <= threshold : v >= threshold);

        for (let k = 0; k < m; k++) {
          const zk = colZ[k];
          if (zk >= zLo && zk <= zHi) {
            hasDataInRange = true;
            if (qualifies(colV[k])) {
              if (zk < upper) upper = zk;
              if (zk > lower) lower = zk;
            }
          }
        }

        if (zLo === zHi) {
          for (let k = 0; k < m - 1; k++) {
            const za = colZ[k];
            const zb = colZ[k + 1];
            if (za < zLo && zLo < zb && zb > za) {
              hasDataInRange = true;
              const vAtZ = colV[k] + ((zLo - za) / (zb - za)) * (colV[k + 1] - colV[k]);
              if (qualifies(vAtZ)) {
                if (zLo < upper) upper = zLo;
                if (zLo > lower) lower = zLo;
              }
              break;
            }
          }
        }

        for (let k = 0; k < m - 1; k++) {
          const za = colZ[k];
          const zb = colZ[k + 1];
          const dzFull = zb - za;
          if (dzFull <= 0) continue;
          const a = za > zLo ? za : zLo;
          const b = zb < zHi ? zb : zHi;
          if (b <= a) continue;
          hasDataInRange = true;

          const va = colV[k];
          const vb = colV[k + 1];
          const dv = vb - va;
          const fa = a === za ? va : va + ((a - za) / dzFull) * dv;
          const fb = b === zb ? vb : va + ((b - za) / dzFull) * dv;
          const qa = qualifies(fa);
          const qb = qualifies(fb);

          if (qa && qb) {
            if (a < upper) upper = a;
            if (b > lower) lower = b;
            thickness += b - a;
          } else if (qa && !qb) {
            const zCross = a + ((threshold - fa) / (fb - fa)) * (b - a);
            if (a < upper) upper = a;
            if (zCross > lower) lower = zCross;
            thickness += zCross - a;
          } else if (!qa && qb) {
            const zCross = a + ((threshold - fa) / (fb - fa)) * (b - a);
            if (zCross < upper) upper = zCross;
            if (b > lower) lower = b;
            thickness += b - zCross;
          }
        }

        if (metric === 'iso_upper_depth') {
          result = Number.isFinite(upper) ? upper : NaN;
        } else if (metric === 'iso_lower_depth') {
          result = Number.isFinite(lower) ? lower : NaN;
        } else {
          result = hasDataInRange ? thickness : NaN;
        }
      }
    } else {
      // min_depth or max_depth over clipped piecewise-linear column within [zLo, zHi]
      const wantMin = metric === 'min_depth';
      let bestV = wantMin ? Infinity : -Infinity;
      let bestZ = NaN;

      const consider = (z: number, v: number) => {
        if (wantMin ? v < bestV : v > bestV) {
          bestV = v;
          bestZ = z;
        }
      };

      for (let k = 0; k < m; k++) {
        const zk = colZ[k];
        if (zk >= zLo && zk <= zHi) {
          consider(zk, colV[k]);
        }
      }
      // Also evaluate linearly interpolated boundary values at zLo and zHi if they bisect a segment
      for (let k = 0; k < m - 1; k++) {
        const za = colZ[k];
        const zb = colZ[k + 1];
        const dzFull = zb - za;
        if (dzFull <= 0) continue;
        if (za < zLo && zLo < zb) {
          consider(zLo, colV[k] + ((zLo - za) / dzFull) * (colV[k + 1] - colV[k]));
        }
        if (za < zHi && zHi < zb) {
          consider(zHi, colV[k] + ((zHi - za) / dzFull) * (colV[k + 1] - colV[k]));
        }
      }
      result = bestZ;
    }

    if (Number.isFinite(result)) {
      out[i] = result;
      validPixels++;
      if (result < minVal) minVal = result;
      if (result > maxVal) maxVal = result;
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
    // Meridional mean: cos(lat)-weighted average along latitude y at each longitude x
    for (let z = 0; z < outNz; z++) {
      const zOff = z * stride;
      const outOff = z * nx;
      for (let x = 0; x < nx; x++) {
        let wTot = 0;
        let wSum = 0;
        let cnt = 0;
        for (let y = 0; y < ny; y++) {
          if (!mask2d[y * nx + x]) continue;
          const w = latWeights[y];
          if (w <= 0) continue;
          const v = Number(data[zOff + y * nx + x]);
          if (!Number.isFinite(v)) continue;
          wTot += w;
          wSum += w * v;
          cnt++;
        }
        counts[outOff + x] = cnt;
        if (cnt > 0 && wTot > 0) {
          const mean = wSum / wTot;
          let wSqDiff = 0;
          for (let y = 0; y < ny; y++) {
            if (!mask2d[y * nx + x]) continue;
            const w = latWeights[y];
            if (w <= 0) continue;
            const v = Number(data[zOff + y * nx + x]);
            if (!Number.isFinite(v)) continue;
            const d = v - mean;
            wSqDiff += w * d * d;
          }
          values[outOff + x] = mean;
          stds[outOff + x] = Math.sqrt(Math.max(0, wSqDiff / wTot));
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

    let wTot = 0;
    let wSum = 0;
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
        wTot += w;
        wSum += w * v;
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

    const mean = wSum / wTot;
    let wSqDiff = 0;
    for (let y = 0; y < ny; y++) {
      const w = latWeights[y];
      if (w <= 0) continue;
      const rowOff = y * nx;
      const dataRow = zOff + rowOff;
      for (let x = 0; x < nx; x++) {
        if (!mask2d[rowOff + x]) continue;
        const v = Number(data[dataRow + x]);
        if (!Number.isFinite(v)) continue;
        const d = v - mean;
        wSqDiff += w * d * d;
      }
    }
    values.push(mean);
    stds.push(Math.sqrt(Math.max(0, wSqDiff / wTot)));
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
    for (let t = 0; t < nt; t++) {
      const tOff = t * stride;
      const outOff = t * nx;
      for (let x = 0; x < nx; x++) {
        let wTot = 0;
        let wSum = 0;
        for (let y = 0; y < ny; y++) {
          if (!mask2d[y * nx + x]) continue;
          const w = latWeights[y];
          if (w <= 0) continue;
          const v = Number(data[tOff + y * nx + x]);
          if (!Number.isFinite(v)) continue;
          wTot += w;
          wSum += w * v;
        }
        if (wTot > 0) {
          const m = wSum / wTot;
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
