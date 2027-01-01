/**
 * Shared longitude unwrapping, normalization, and geographic-box helpers.
 * Handles -180..180, 0..360, regional 0..360 (e.g. 120..260), and
 * antimeridian-wrapping global grids (e.g. [0.5..179.5, -179.5..-0.5]).
 */

export interface UnwrappedLonAxis {
  /** Monotonic unwrapped longitudes (same length as input). */
  values: number[];
  /** True if the input contained an antimeridian wrap jump (>180 deg). */
  wrapped: boolean;
  /** Minimum value of the unwrapped sequence. */
  min: number;
  /** Maximum value of the unwrapped sequence. */
  max: number;
  /** Total span (max - min) in degrees. */
  span: number;
  /** True if unwrapped values are decreasing. */
  descending: boolean;
}

/**
 * Unwraps a 1D longitude axis so antimeridian jumps (e.g. +179.5 -> -179.5 or
 * -179.5 -> +179.5) become a strictly monotonic sequence.
 */
export function unwrapLonAxis(lons: ArrayLike<number> | null | undefined): UnwrappedLonAxis {
  if (!lons || lons.length === 0) {
    return { values: [], wrapped: false, min: 0, max: 0, span: 0, descending: false };
  }
  const n = lons.length;
  const out = new Array<number>(n);
  let offset = 0;
  let wrapped = false;
  out[0] = Number(lons[0]);
  for (let i = 1; i < n; i++) {
    const raw = Number(lons[i]);
    const prevRaw = Number(lons[i - 1]);
    const diff = raw - prevRaw;
    if (diff < -180) {
      offset += 360;
      wrapped = true;
    } else if (diff > 180) {
      offset -= 360;
      wrapped = true;
    }
    out[i] = raw + offset;
  }
  const first = out[0];
  const last = out[n - 1];
  const descending = n > 1 && last < first;
  let min = first;
  let max = first;
  for (let i = 1; i < n; i++) {
    if (out[i] < min) min = out[i];
    if (out[i] > max) max = out[i];
  }
  return {
    values: out,
    wrapped,
    min,
    max,
    span: max - min,
    descending,
  };
}

/**
 * Shifts a target longitude by integer multiples of 360° so it lands inside
 * [axisMin, axisMax] if possible (or closest to the interval midpoint).
 */
export function normalizeLonToRange(lon: number, axisMin: number, axisMax: number): number {
  if (!Number.isFinite(lon) || !Number.isFinite(axisMin) || !Number.isFinite(axisMax)) {
    return lon;
  }
  const lo = Math.min(axisMin, axisMax);
  const hi = Math.max(axisMin, axisMax);
  if (lon >= lo && lon <= hi) return lon;
  // Try +/- 360 shifts to fall within [lo, hi]
  const mid = 0.5 * (lo + hi);
  const k = Math.round((mid - lon) / 360);
  const shifted = lon + k * 360;
  if (shifted >= lo - 1e-6 && shifted <= hi + 1e-6) return shifted;
  // Fallback: test k-1 and k+1 in case mid is near edge of a wide span
  for (const dk of [-1, 1]) {
    const cand = lon + (k + dk) * 360;
    if (cand >= lo - 1e-6 && cand <= hi + 1e-6) return cand;
  }
  return shifted;
}

/**
 * Returns fractional index [0, n-1] of `lon` along a (possibly wrapped or
 * descending) 1D longitude axis, or -1 if outside the axis span (for regional grids).
 */
export function findLonFracOnAxis(
  lon: number,
  lons: ArrayLike<number>,
  tolDeg = 0
): number {
  const n = lons.length;
  if (n === 0) return -1;
  if (n === 1) return 0;
  const u = unwrapLonAxis(lons);
  const target = normalizeLonToRange(lon, u.min, u.max);
  if (target < u.min - tolDeg || target > u.max + tolDeg) {
    return -1;
  }
  const clamped = Math.max(u.min, Math.min(u.max, target));
  const vals = u.values;
  if (!u.descending) {
    if (clamped <= vals[0]) return 0;
    if (clamped >= vals[n - 1]) return n - 1;
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (vals[mid] <= clamped) lo = mid;
      else hi = mid;
    }
    const denom = vals[hi] - vals[lo];
    const frac = denom > 1e-9 ? (clamped - vals[lo]) / denom : 0;
    return lo + frac;
  } else {
    if (clamped >= vals[0]) return 0;
    if (clamped <= vals[n - 1]) return n - 1;
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (vals[mid] >= clamped) lo = mid;
      else hi = mid;
    }
    const denom = vals[lo] - vals[hi];
    const frac = denom > 1e-9 ? (vals[lo] - clamped) / denom : 0;
    return lo + frac;
  }
}

/**
 * Normalizes a longitude into [-180, 180].
 */
export function wrapLon180(lon: number): number {
  if (!Number.isFinite(lon)) return lon;
  let v = ((lon + 180) % 360 + 360) % 360 - 180;
  if (v === -180 && lon > 0) v = 180;
  return v;
}

/**
 * Binary-search fractional index on any monotonic (ascending or descending) 1D axis.
 */
export function findMonotonicFrac(val: number, axis: ArrayLike<number>): number {
  const n = axis.length;
  if (n <= 1) return 0;
  const asc = Number(axis[n - 1]) >= Number(axis[0]);
  if (asc) {
    if (val <= Number(axis[0])) return 0;
    if (val >= Number(axis[n - 1])) return n - 1;
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (Number(axis[mid]) <= val) lo = mid;
      else hi = mid;
    }
    const denom = Number(axis[hi]) - Number(axis[lo]);
    return lo + (denom > 1e-12 ? (val - Number(axis[lo])) / denom : 0);
  } else {
    if (val >= Number(axis[0])) return 0;
    if (val <= Number(axis[n - 1])) return n - 1;
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (Number(axis[mid]) >= val) lo = mid;
      else hi = mid;
    }
    const denom = Number(axis[lo]) - Number(axis[hi]);
    return lo + (denom > 1e-12 ? (Number(axis[lo]) - val) / denom : 0);
  }
}
