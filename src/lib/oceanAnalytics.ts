import { buildGridBasinMask } from './oceanBasins';

export interface DecodedDate {
  year: number;
  month: number; // 1..12
  day: number;
  label: string; // e.g. "2024-01"
  yearFrac: number;
}

const TIME_UNITS_RE = /^\s*(years?|months?|days?|hours?|minutes?|seconds?)\s+since\s+(?:year\s+)?(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?)?/i;

function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

const NAN_DECODED_DATE: DecodedDate = { year: NaN, month: NaN, day: NaN, label: 'NaN', yearFrac: NaN };

/** Fast CF-calendar aware time decoder (standard / proleptic_gregorian / noleap / 360_day, incl. months/years since).
 * Preserves 1:1 index alignment with `values` (inserting NaN slots for non-finite inputs). */
export function decodeCFTime(
  values: ArrayLike<number>,
  units?: string,
  calendar = 'standard'
): DecodedDate[] | null {
  if (!units || !values || values.length === 0) return null;
  const m = TIME_UNITS_RE.exec(units);
  if (!m) return null;
  const unitStr = m[1].toLowerCase();
  const baseY = Number(m[2]);
  const baseM = Number(m[3]);
  const baseD = Number(m[4]);
  const baseH = Number(m[5] ?? 0);
  const baseMin = Number(m[6] ?? 0);
  const baseS = Number(m[7] ?? 0);

  // Calendar-exact "months since YYYY-MM-DD" (e.g. WOA23 climatology) & "years since YYYY-MM-DD"
  if (unitStr.startsWith('month') || unitStr.startsWith('year')) {
    const mult = unitStr.startsWith('year') ? 12 : 1;
    const baseTotalMonths = baseY * 12 + (baseM - 1);
    const outMY: DecodedDate[] = [];
    let validCount = 0;
    for (let i = 0; i < values.length; i++) {
      const v = Number(values[i]);
      if (!Number.isFinite(v)) {
        outMY.push({ ...NAN_DECODED_DATE });
        continue;
      }
      validCount++;
      const total = baseTotalMonths + Math.floor(v * mult);
      const y = Math.floor(total / 12);
      const mo = ((total % 12) + 12) % 12 + 1;
      const d = Math.max(1, Math.min(28, baseD));
      outMY.push({ year: y, month: mo, day: d, label: `${y}-${String(mo).padStart(2, '0')}`, yearFrac: y + (mo - 0.5) / 12 });
    }
    return validCount > 0 ? outMY : null;
  }

  const secPerUnit = unitStr.startsWith('day')
    ? 86400
    : unitStr.startsWith('hour')
      ? 3600
      : unitStr.startsWith('min')
        ? 60
        : 1;
  const cal = calendar.toLowerCase();
  const out: DecodedDate[] = [];
  let validCount = 0;

  if (cal === '360_day') {
    const baseDays = baseY * 360 + (baseM - 1) * 30 + (baseD - 1) + (baseH * 3600 + baseMin * 60 + baseS) / 86400;
    for (let i = 0; i < values.length; i++) {
      const v = Number(values[i]);
      if (!Number.isFinite(v)) {
        out.push({ ...NAN_DECODED_DATE });
        continue;
      }
      validCount++;
      const total = baseDays + (v * secPerUnit) / 86400;
      const whole = Math.floor(total);
      const y = Math.floor(whole / 360);
      const rem = whole - y * 360;
      const mo = Math.floor(rem / 30) + 1;
      const d = (rem % 30) + 1;
      out.push({
        year: y,
        month: mo,
        day: d,
        label: `${y}-${String(mo).padStart(2, '0')}`,
        yearFrac: y + ((mo - 1) * 30 + d - 0.5) / 360,
      });
    }
    return validCount > 0 ? out : null;
  }

  if (cal === 'noleap' || cal === '365_day') {
    const mdays = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const doyBase = mdays.slice(0, baseM - 1).reduce((a, b) => a + b, 0) + (baseD - 1);
    const baseDays = baseY * 365 + doyBase + (baseH * 3600 + baseMin * 60 + baseS) / 86400;
    for (let i = 0; i < values.length; i++) {
      const v = Number(values[i]);
      if (!Number.isFinite(v)) {
        out.push({ ...NAN_DECODED_DATE });
        continue;
      }
      validCount++;
      const total = baseDays + (v * secPerUnit) / 86400;
      const whole = Math.floor(total);
      const y = Math.floor(whole / 365);
      const doy = whole - y * 365;
      let rem = doy;
      let mo = 1;
      for (let k = 0; k < 12; k++) {
        if (rem < mdays[k]) { mo = k + 1; break; }
        rem -= mdays[k];
      }
      const d = rem + 1;
      out.push({
        year: y,
        month: mo,
        day: d,
        label: `${y}-${String(mo).padStart(2, '0')}`,
        yearFrac: y + (doy + 0.5) / 365,
      });
    }
    return validCount > 0 ? out : null;
  }

  // Handle MATLAB datenum epoch "days since 0000-1-1" (e.g. BOA_Argo)
  // NOTE: Date.UTC(y, ...) maps 0..99 to 1900..1999 in JS — must use setUTCFullYear!
  if (unitStr.startsWith('day') && baseY === 0 && baseM === 1 && baseD === 1) {
    const epoch1 = new Date(0);
    epoch1.setUTCFullYear(1, 0, 1);
    epoch1.setUTCHours(0, 0, 0, 0);
    const baseMs0 = epoch1.getTime() - 366 * 86400 * 1000;
    const out0: DecodedDate[] = [];
    for (let i = 0; i < values.length; i++) {
      const v = Number(values[i]);
      if (!Number.isFinite(v)) {
        out0.push({ ...NAN_DECODED_DATE });
        continue;
      }
      validCount++;
      const dt = new Date(baseMs0 + v * 86400 * 1000);
      const y = dt.getUTCFullYear();
      const mo = dt.getUTCMonth() + 1;
      const d = dt.getUTCDate();
      const daysInYr = isLeapYear(y) ? 366 : 365;
      const startYrDt = new Date(0);
      startYrDt.setUTCFullYear(y, 0, 1);
      startYrDt.setUTCHours(0, 0, 0, 0);
      const doy = (dt.getTime() - startYrDt.getTime()) / 86400000;
      out0.push({
        year: y,
        month: mo,
        day: d,
        label: `${y}-${String(mo).padStart(2, '0')}`,
        yearFrac: y + doy / daysInYr,
      });
    }
    return validCount > 0 ? out0 : null;
  }

  const baseDt = new Date(0);
  baseDt.setUTCFullYear(baseY, baseM - 1, baseD);
  baseDt.setUTCHours(baseH, baseMin, Math.floor(baseS), Math.round((baseS % 1) * 1000));
  const baseMs = baseDt.getTime();
  for (let i = 0; i < values.length; i++) {
    const v = Number(values[i]);
    if (!Number.isFinite(v)) {
      out.push({ ...NAN_DECODED_DATE });
      continue;
    }
    validCount++;
    const dt = new Date(baseMs + v * secPerUnit * 1000);
    const y = dt.getUTCFullYear();
    const mo = dt.getUTCMonth() + 1;
    const d = dt.getUTCDate();
    const daysInYr = isLeapYear(y) ? 366 : 365;
    const startYrDt = new Date(0);
    startYrDt.setUTCFullYear(y, 0, 1);
    startYrDt.setUTCHours(0, 0, 0, 0);
    const doy = (dt.getTime() - startYrDt.getTime()) / 86400000;
    out.push({
      year: y,
      month: mo,
      day: d,
      label: `${y}-${String(mo).padStart(2, '0')}`,
      yearFrac: y + doy / daysInYr,
    });
  }
  return validCount > 0 ? out : null;
}

/** Lanczos approximation of ln(Gamma(z)) accurate to ~1e-15 for z > 0. */
function logGamma(z: number): number {
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm1 = z - 1;
  let x = p[0];
  for (let i = 1; i < p.length; i++) x += p[i] / (zm1 + i);
  const t = zm1 + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x);
}

/** Lentz continued fraction for regularized incomplete beta function. */
function betacf(a: number, b: number, x: number): number {
  const MAXIT = 200;
  const EPS = 3e-12;
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** Regularized incomplete beta function I_x(a, b). */
export function regIncBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x)
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** Exact two-sided Student-t p-value using regularized incomplete beta I_{df/(df+t^2)}(df/2, 1/2). */
export function studentTTwoSidedP(tAbs: number, df: number): number {
  if (!Number.isFinite(df) || df <= 0) return 1;
  if (!Number.isFinite(tAbs)) return 0;
  if (tAbs <= 0) return 1;
  const x = df / (df + tAbs * tAbs);
  return Math.max(0, Math.min(1, regIncBeta(df * 0.5, 0.5, x)));
}

export interface LinearTrend {
  slope: number; // per unit x
  intercept: number;
  r2: number;
  pValue: number;
}

export function computeOLS(xs: number[], ys: number[]): LinearTrend | null {
  let n = 0;
  let sx = 0, sy = 0;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i], y = ys[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    n++; sx += x; sy += y;
  }
  if (n < 3) return null;
  const mx = sx / n;
  const my = sy / n;
  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i], y = ys[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const dx = x - mx;
    const dy = y - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  if (sxx <= 1e-18) return null;
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const r2 = syy > 0 ? Math.max(0, Math.min(1, (sxy * sxy) / (sxx * syy))) : 0;
  const df = Math.max(1, n - 2);
  const sse = Math.max(0, syy - slope * sxy);
  const se = Math.sqrt(sse / (df * sxx));
  const absSlope = Math.abs(slope);
  let pValue: number;
  if (absSlope === 0) {
    pValue = 1;
  } else if (se <= absSlope * 1e-12) {
    pValue = 0;
  } else {
    pValue = studentTTwoSidedP(absSlope / se, df);
  }
  return { slope, intercept, r2, pValue };
}

export interface QCStats {
  totalCount: number;
  validCount: number;
  nanCount: number;
  nanPct: number;
  min: number;
  max: number;
  mean: number;
  std: number;
  median: number;
  p1: number;
  p5: number;
  p95: number;
  p99: number;
  outlierCount: number;
  histCounts: number[];
  histMin: number;
  histMax: number;
}

export function computeQCStats(arr: ArrayLike<number>, bins = 48): QCStats | null {
  const totalCount = arr.length;
  if (totalCount === 0) return null;
  // Subsample cleanly for instant interactive QC on massive 3D cubes (> 250k samples)
  const stride = totalCount > 250000 ? Math.ceil(totalCount / 250000) : 1;
  let validExact = 0;
  let sum = 0;
  let sumSq = 0;
  let min = Infinity;
  let max = -Infinity;
  const samples: number[] = [];

  for (let i = 0; i < totalCount; i++) {
    const v = arr[i];
    if (!Number.isFinite(v)) continue;
    validExact++;
    sum += v;
    sumSq += v * v;
    if (v < min) min = v;
    if (v > max) max = v;
    if (i % stride === 0) samples.push(v);
  }
  const nanCount = totalCount - validExact;
  const nanPct = (nanCount / totalCount) * 100;
  if (validExact === 0 || samples.length === 0) {
    return null;
  }
  const mean = sum / validExact;
  const variance = Math.max(0, sumSq / validExact - mean * mean);
  const std = Math.sqrt(variance);
  samples.sort((a, b) => a - b);
  const q = (p: number) => samples[Math.max(0, Math.min(samples.length - 1, Math.floor(p * (samples.length - 1))))];
  const p1 = q(0.01);
  const p5 = q(0.05);
  const median = q(0.5);
  const p95 = q(0.95);
  const p99 = q(0.99);

  let outlierCount = 0;
  if (std > 1e-12) {
    for (let i = 0; i < totalCount; i++) {
      const v = arr[i];
      if (Number.isFinite(v) && Math.abs(v - mean) > 4 * std) outlierCount++;
    }
  }

  const histCounts = new Array<number>(bins).fill(0);
  const span = max - min;
  const invSpan = span > 0 ? bins / span : 0;
  for (let i = 0; i < samples.length; i++) {
    const b = span > 0 ? Math.max(0, Math.min(bins - 1, Math.floor((samples[i] - min) * invSpan))) : 0;
    histCounts[b]++;
  }

  return {
    totalCount,
    validCount: validExact,
    nanCount,
    nanPct,
    min,
    max,
    mean,
    std,
    median,
    p1,
    p5,
    p95,
    p99,
    outlierCount,
    histCounts,
    histMin: min,
    histMax: max,
  };
}

export interface SeriesResult {
  xValues: number[];
  labels: string[];
  values: number[];
  seasonalCycle?: number[]; // 12 months
  trend: LinearTrend | null;
  slopePerDecade: number | null;
  validPixels: number;
  areaKm2: number;
  mode: 'timeseries' | 'profile';
}

export function computeAreaWeightedSeries(
  arr: ArrayLike<number>,
  shape: number[],
  zArray: ArrayLike<number>,
  yArray: ArrayLike<number>,
  xArray: ArrayLike<number>,
  zUnits: string | undefined,
  basinId: number,
  isDepth: boolean,
  point?: { lon: number; lat: number } | null
): SeriesResult {
  const is3D = shape.length >= 3;
  const nz = is3D ? shape[0] : 1;
  const ny = shape[shape.length - 2];
  const nx = shape[shape.length - 1];
  const stride = ny * nx;
  const dates = !isDepth ? decodeCFTime(zArray, zUnits) : null;

  // Single-station probe mode
  if (point) {
    let bestX = 0, bestDX = Infinity;
    for (let x = 0; x < nx; x++) {
      const dx = Math.abs((((Number(xArray[x]) - point.lon + 540) % 360) - 180));
      if (dx < bestDX) { bestDX = dx; bestX = x; }
    }
    let bestY = 0, bestDY = Infinity;
    for (let y = 0; y < ny; y++) {
      const dy = Math.abs(Number(yArray[y]) - point.lat);
      if (dy < bestDY) { bestDY = dy; bestY = y; }
    }
    const vals: number[] = [];
    const xs: number[] = [];
    const labels: string[] = [];
    for (let z = 0; z < nz; z++) {
      vals.push(Number(arr[z * stride + bestY * nx + bestX]));
      xs.push(dates ? dates[z].yearFrac : Number(zArray[z] ?? z));
      labels.push(dates ? dates[z].label : String(zArray[z] ?? z));
    }
    const trend = !isDepth ? computeOLS(xs, vals) : null;
    const seasonalCycle = dates && nz >= 12 ? computeMonthlyCycle(dates, vals) : undefined;
    return {
      xValues: xs,
      labels,
      values: vals,
      seasonalCycle,
      trend,
      slopePerDecade: trend ? trend.slope * 10 : null,
      validPixels: vals.filter(Number.isFinite).length > 0 ? 1 : 0,
      areaKm2: 0,
      mode: isDepth ? 'profile' : 'timeseries',
    };
  }

  // Basin / Global cos(lat) * dLat[y] area-weighted mean (accurate on non-uniform / Mercator grids)
  const mask2d = buildGridBasinMask(basinId, yArray, xArray);
  const rowWeight = new Float64Array(ny);
  for (let y = 0; y < ny; y++) {
    const cosLat = Math.max(0, Math.cos((Number(yArray[y]) * Math.PI) / 180));
    let dLatLocal = 1;
    if (ny > 1) {
      if (y === 0) {
        dLatLocal = Math.abs(Number(yArray[1]) - Number(yArray[0]));
      } else if (y === ny - 1) {
        dLatLocal = Math.abs(Number(yArray[ny - 1]) - Number(yArray[ny - 2]));
      } else {
        dLatLocal = 0.5 * (
          Math.abs(Number(yArray[y + 1]) - Number(yArray[y])) +
          Math.abs(Number(yArray[y]) - Number(yArray[y - 1]))
        );
      }
      if (!Number.isFinite(dLatLocal) || dLatLocal <= 0) dLatLocal = 1;
    }
    rowWeight[y] = cosLat * dLatLocal;
  }
  let dLon = 1;
  if (nx > 1) {
    const diffs: number[] = [];
    const sampleStep = Math.max(1, Math.floor((nx - 1) / 32));
    for (let x = 1; x < nx; x += sampleStep) {
      let dl = Math.abs(Number(xArray[x]) - Number(xArray[x - 1]));
      if (dl > 180) dl = 360 - dl;
      if (Number.isFinite(dl) && dl > 0) diffs.push(dl);
    }
    if (diffs.length > 0) {
      diffs.sort((a, b) => a - b);
      dLon = diffs[Math.floor(diffs.length / 2)];
    } else {
      dLon = Math.abs(Number(xArray[nx - 1]) - Number(xArray[0])) / (nx - 1) || 1;
    }
  }
  const cellAreaFactor = 111.32 * (111.32 * dLon);

  const vals: number[] = [];
  const xs: number[] = [];
  const labels: string[] = [];
  let maxValidPix = 0;
  let areaKm2 = 0;

  for (let z = 0; z < nz; z++) {
    const off = z * stride;
    let wSum = 0;
    let wTot = 0;
    let vCount = 0;
    for (let y = 0; y < ny; y++) {
      const w = rowWeight[y];
      if (w <= 0) continue;
      const rOff = y * nx;
      for (let x = 0; x < nx; x++) {
        if (!mask2d[rOff + x]) continue;
        const v = Number(arr[off + rOff + x]);
        if (!Number.isFinite(v)) continue;
        wSum += v * w;
        wTot += w;
        vCount++;
      }
    }
    if (vCount > maxValidPix) {
      maxValidPix = vCount;
      areaKm2 = wTot * cellAreaFactor;
    }
    vals.push(wTot > 0 ? wSum / wTot : NaN);
    xs.push(dates ? dates[z].yearFrac : Number(zArray[z] ?? z));
    labels.push(dates ? dates[z].label : String(zArray[z] ?? z));
  }

  const trend = !isDepth ? computeOLS(xs, vals) : null;
  const seasonalCycle = dates && nz >= 12 ? computeMonthlyCycle(dates, vals) : undefined;
  return {
    xValues: xs,
    labels,
    values: vals,
    seasonalCycle,
    trend,
    slopePerDecade: trend ? trend.slope * 10 : null,
    validPixels: maxValidPix,
    areaKm2,
    mode: isDepth ? 'profile' : 'timeseries',
  };
}

function computeMonthlyCycle(dates: DecodedDate[], values: number[]): number[] {
  const sums = new Float64Array(12);
  const cnts = new Uint32Array(12);
  for (let i = 0; i < Math.min(dates.length, values.length); i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    const m = dates[i].month - 1;
    if (!Number.isInteger(m) || m < 0 || m > 11) continue;
    sums[m] += v;
    cnts[m]++;
  }
  return Array.from({ length: 12 }, (_, m) => (cnts[m] > 0 ? sums[m] / cnts[m] : NaN));
}

export type TemporalMode =
  | 'raw'
  | 'climatology'
  | 'anomaly'
  | 'detrended'
  | 'annual'
  | 'djf'
  | 'mam'
  | 'jja'
  | 'son'
  | 'trend';

export interface TemporalFieldResult {
  data: Float32Array;
  shape: number[]; // [ny, nx] for 2D summary maps, or [nz, ny, nx]
  minVal: number;
  maxVal: number;
  /** Optional significance mask (1 where p < 0.05) for trend maps */
  sigMask?: Uint8Array;
  labelZh: string;
  labelEn: string;
}

export function computeTemporalField(
  arr: ArrayLike<number>,
  shape: number[],
  zArray: ArrayLike<number>,
  zUnits: string | undefined,
  mode: TemporalMode
): TemporalFieldResult | null {
  if (shape.length !== 3) return null;
  const [nz, ny, nx] = shape;
  const stride = ny * nx;
  const dates = decodeCFTime(zArray, zUnits);
  const months = dates
    ? dates.map((d) => d.month)
    : Array.from({ length: nz }, (_, i) => (i % 12) + 1);
  const yearFracs = dates
    ? dates.map((d) => d.yearFrac)
    : Array.from({ length: nz }, (_, i) => i / 12);

  if (mode === 'climatology' || mode === 'anomaly') {
    const clim = new Float32Array(12 * stride);
    const cnt = new Uint32Array(12 * stride);
    for (let z = 0; z < nz; z++) {
      const m = months[z] - 1;
      if (!Number.isInteger(m) || m < 0 || m > 11) continue;
      const srcOff = z * stride;
      const dstOff = m * stride;
      for (let i = 0; i < stride; i++) {
        const v = Number(arr[srcOff + i]);
        if (Number.isFinite(v)) {
          clim[dstOff + i] += v;
          cnt[dstOff + i]++;
        }
      }
    }
    for (let i = 0; i < clim.length; i++) {
      clim[i] = cnt[i] > 0 ? clim[i] / cnt[i] : NaN;
    }

    if (mode === 'climatology') {
      const { minVal, maxVal } = finiteMinMax(clim);
      return {
        data: clim,
        shape: [12, ny, nx],
        minVal,
        maxVal,
        labelZh: '月气候态 (12 月)',
        labelEn: 'Monthly Climatology (12 mo)',
      };
    }

    // Anomaly = raw - monthly climatology
    const anom = new Float32Array(nz * stride);
    anom.fill(NaN);
    for (let z = 0; z < nz; z++) {
      const m = months[z] - 1;
      if (!Number.isInteger(m) || m < 0 || m > 11) continue;
      const srcOff = z * stride;
      const cOff = m * stride;
      for (let i = 0; i < stride; i++) {
        const v = Number(arr[srcOff + i]);
        const c = clim[cOff + i];
        anom[srcOff + i] = Number.isFinite(v) && Number.isFinite(c) ? v - c : NaN;
      }
    }
    const { minVal, maxVal } = finiteMinMax(anom);
    return {
      data: anom,
      shape: [nz, ny, nx],
      minVal,
      maxVal,
      labelZh: '去季节距平',
      labelEn: 'Monthly Anomaly',
    };
  }

  if (mode === 'annual' || mode === 'djf' || mode === 'mam' || mode === 'jja' || mode === 'son') {
    const allowed =
      mode === 'annual'
        ? new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
        : mode === 'djf'
          ? new Set([12, 1, 2])
          : mode === 'mam'
            ? new Set([3, 4, 5])
            : mode === 'jja'
              ? new Set([6, 7, 8])
              : new Set([9, 10, 11]);
    const out = new Float32Array(stride);
    const cnt = new Uint32Array(stride);
    for (let z = 0; z < nz; z++) {
      if (!allowed.has(months[z])) continue;
      const off = z * stride;
      for (let i = 0; i < stride; i++) {
        const v = Number(arr[off + i]);
        if (Number.isFinite(v)) {
          out[i] += v;
          cnt[i]++;
        }
      }
    }
    for (let i = 0; i < stride; i++) {
      out[i] = cnt[i] > 0 ? out[i] / cnt[i] : NaN;
    }
    const { minVal, maxVal } = finiteMinMax(out);
    const labels: Record<string, [string, string]> = {
      annual: ['多年平均', 'Long-term Mean'],
      djf: ['DJF 冬季平均', 'DJF Mean'],
      mam: ['MAM 春季平均', 'MAM Mean'],
      jja: ['JJA 夏季平均', 'JJA Mean'],
      son: ['SON 秋季平均', 'SON Mean'],
    };
    return {
      data: out,
      shape: [ny, nx],
      minVal,
      maxVal,
      labelZh: labels[mode][0],
      labelEn: labels[mode][1],
    };
  }

  if (mode === 'detrended') {
    const out = new Float32Array(nz * stride);
    out.fill(NaN);
    const x0 = yearFracs.length > 0 && Number.isFinite(yearFracs[0]) ? yearFracs[0] : 0;
    const uVals = new Float64Array(nz);
    const uSq = new Float64Array(nz);
    const uFinite = new Uint8Array(nz);
    for (let z = 0; z < nz; z++) {
      const xv = yearFracs[z];
      if (Number.isFinite(xv)) {
        const u = xv - x0;
        uVals[z] = u;
        uSq[z] = u * u;
        uFinite[z] = 1;
      }
    }
    const TILE = 4096;
    const nArr = new Uint32Array(TILE);
    const y0Arr = new Float64Array(TILE);
    const suArr = new Float64Array(TILE);
    const suuArr = new Float64Array(TILE);
    const swArr = new Float64Array(TILE);
    const suwArr = new Float64Array(TILE);

    for (let base = 0; base < stride; base += TILE) {
      const len = Math.min(TILE, stride - base);
      nArr.fill(0, 0, len);
      suArr.fill(0, 0, len);
      suuArr.fill(0, 0, len);
      swArr.fill(0, 0, len);
      suwArr.fill(0, 0, len);

      for (let z = 0; z < nz; z++) {
        if (!uFinite[z]) continue;
        const u = uVals[z];
        const uu = uSq[z];
        const rowOff = z * stride + base;
        for (let k = 0; k < len; k++) {
          const v = arr[rowOff + k];
          if (!Number.isFinite(v)) continue;
          const prevN = nArr[k];
          const w = prevN === 0 ? ((y0Arr[k] = v), 0) : v - y0Arr[k];
          nArr[k] = prevN + 1;
          suArr[k] += u;
          suuArr[k] += uu;
          swArr[k] += w;
          suwArr[k] += u * w;
        }
      }

      for (let z = 0; z < nz; z++) {
        if (!uFinite[z]) continue;
        const u = uVals[z];
        const rowOff = z * stride + base;
        for (let k = 0; k < len; k++) {
          const n = nArr[k];
          if (n < 3) continue;
          const v = arr[rowOff + k];
          if (!Number.isFinite(v)) continue;
          const invN = 1 / n;
          const su = suArr[k];
          const sw = swArr[k];
          const sxx = suuArr[k] - su * su * invN;
          if (sxx <= 1e-12) continue;
          const sxy = suwArr[k] - su * sw * invN;
          const slope = sxy / sxx;
          const intercept = y0Arr[k] + (sw - slope * su) * invN;
          out[rowOff + k] = v - (intercept + slope * u);
        }
      }
    }
    const { minVal, maxVal } = finiteMinMax(out);
    return {
      data: out,
      shape: [nz, ny, nx],
      minVal,
      maxVal,
      labelZh: '去线性趋势残差',
      labelEn: 'Detrended Residual',
    };
  }

  if (mode === 'trend') {
    // Cache-tiled, z-outer/i-inner shift-stabilized single-pass OLS (per decade) + p < 0.05 mask.
    // Sequential stride-1 reads eliminate cache thrashing (~6-10x faster than pixel-outer 2-pass OLS)
    // while keeping Float64 shift-stabilized numerical parity (< 1e-11 difference vs 2-pass computeOLS).
    const out = new Float32Array(stride);
    const sigMask = new Uint8Array(stride);
    const x0 = yearFracs.length > 0 && Number.isFinite(yearFracs[0]) ? yearFracs[0] : 0;
    const uVals = new Float64Array(nz);
    const uSq = new Float64Array(nz);
    const uFinite = new Uint8Array(nz);
    for (let z = 0; z < nz; z++) {
      const xv = yearFracs[z];
      if (Number.isFinite(xv)) {
        const u = xv - x0;
        uVals[z] = u;
        uSq[z] = u * u;
        uFinite[z] = 1;
      }
    }

    const TILE = 4096; // 192 KB accumulator working set -> fits inside L2 cache for any grid size
    const nArr = new Uint32Array(TILE);
    const y0Arr = new Float64Array(TILE);
    const suArr = new Float64Array(TILE);
    const suuArr = new Float64Array(TILE);
    const swArr = new Float64Array(TILE);
    const suwArr = new Float64Array(TILE);
    const swwArr = new Float64Array(TILE);

    for (let base = 0; base < stride; base += TILE) {
      const len = Math.min(TILE, stride - base);
      nArr.fill(0, 0, len);
      suArr.fill(0, 0, len);
      suuArr.fill(0, 0, len);
      swArr.fill(0, 0, len);
      suwArr.fill(0, 0, len);
      swwArr.fill(0, 0, len);

      for (let z = 0; z < nz; z++) {
        if (!uFinite[z]) continue;
        const u = uVals[z];
        const uu = uSq[z];
        const rowOff = z * stride + base;
        for (let k = 0; k < len; k++) {
          const v = arr[rowOff + k];
          if (!Number.isFinite(v)) continue;
          const prevN = nArr[k];
          let w: number;
          if (prevN === 0) {
            y0Arr[k] = v;
            w = 0;
          } else {
            w = v - y0Arr[k];
          }
          nArr[k] = prevN + 1;
          suArr[k] += u;
          suuArr[k] += uu;
          swArr[k] += w;
          suwArr[k] += u * w;
          swwArr[k] += w * w;
        }
      }

      for (let k = 0; k < len; k++) {
        const idx = base + k;
        const n = nArr[k];
        if (n < 6) {
          out[idx] = NaN;
          continue;
        }
        const invN = 1 / n;
        const su = suArr[k];
        const sw = swArr[k];
        const sxx = suuArr[k] - su * su * invN;
        if (sxx <= 1e-12) {
          out[idx] = NaN;
          continue;
        }
        const sxy = suwArr[k] - su * sw * invN;
        const syy = Math.max(0, swwArr[k] - sw * sw * invN);
        const slope = sxy / sxx;
        const df = Math.max(1, n - 2);
        const sse = Math.max(0, syy - slope * sxy);
        const se = Math.sqrt(sse / (df * sxx));
        const absSlope = Math.abs(slope);
        let pValue: number;
        if (absSlope === 0) {
          pValue = 1;
        } else if (se <= absSlope * 1e-12) {
          pValue = 0;
        } else {
          pValue = studentTTwoSidedP(absSlope / se, df);
        }
        out[idx] = slope * 10; // per decade
        sigMask[idx] = pValue < 0.05 ? 1 : 0;
      }
    }

    const { minVal, maxVal } = finiteMinMax(out);
    return {
      data: out,
      shape: [ny, nx],
      minVal,
      maxVal,
      sigMask,
      labelZh: '线性趋势 (每 10 年)',
      labelEn: 'Linear Trend (/decade)',
    };
  }

  return null;
}

function finiteMinMax(arr: Float32Array): { minVal: number; maxVal: number } {
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (Number.isFinite(v)) {
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || minVal === maxVal) {
    return { minVal: -1, maxVal: 1 };
  }
  return { minVal, maxVal };
}

function csvEscapeCell(raw: string): string {
  // Neutralize CSV formula injection (Excel / LibreOffice DDE / formula execution)
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function exportSeriesToCsv(
  fileName: string,
  headerX: string,
  headerY: string,
  labels: string[],
  values: number[]
): void {
  const rows = [`${csvEscapeCell(headerX)},${csvEscapeCell(headerY)}`];
  for (let i = 0; i < labels.length; i++) {
    rows.push(`${csvEscapeCell(String(labels[i]))},${Number.isFinite(values[i]) ? values[i] : ''}`);
  }
  const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface LocalBoxStatsResult {
  mean: number | null;
  std: number | null;
  min: number | null;
  max: number | null;
  validCount: number;
  totalCount: number;
  seriesLabels: string[];
  seriesValues: (number | null)[];
  isDepthSeries: boolean;
}

/**
 * Computes cos(lat)-weighted statistics (and a per-depth vertical profile when shape is 3D)
 * directly from an in-memory 2D/3D field (such as a computed 3D multi-year mean or 3D trend).
 * Handles both -180..180 and 0..360 grids as well as antimeridian-crossing longitude boxes.
 */
export function computeLocalBoxStats(params: {
  data: ArrayLike<number>;
  shape: number[];
  rawYArray: ArrayLike<number>;
  xArray: ArrayLike<number>;
  zArray?: ArrayLike<number>;
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
  scaleFactor?: number;
  isDepth?: boolean;
  zUnit?: string;
}): LocalBoxStatsResult {
  const {
    data,
    shape,
    rawYArray,
    xArray,
    zArray,
    latMin,
    latMax,
    lonMin,
    lonMax,
    scaleFactor = 1,
    isDepth = false,
    zUnit = '',
  } = params;
  const is3D = shape.length >= 3;
  const nz = is3D ? shape[0] : 1;
  const ny = shape[shape.length - 2] ?? 0;
  const nx = shape[shape.length - 1] ?? 0;
  const stride = ny * nx;

  const loLat = Math.min(latMin, latMax);
  const hiLat = Math.max(latMin, latMax);

  const norm180 = (lon: number) => {
    let v = ((lon + 180) % 360 + 360) % 360 - 180;
    if (v === -180 && lon > 0) v = 180;
    return v;
  };
  const loLon = norm180(lonMin);
  const hiLon = norm180(lonMax);
  const crossesDateline = lonMin > lonMax || loLon > hiLon;

  const latIndices: number[] = [];
  const latWeights: number[] = [];
  for (let y = 0; y < ny && y < rawYArray.length; y++) {
    const lat = Number(rawYArray[y]);
    if (Number.isFinite(lat) && lat >= loLat && lat <= hiLat) {
      latIndices.push(y);
      latWeights.push(Math.max(1e-6, Math.cos((lat * Math.PI) / 180)));
    }
  }
  const lonIndices: number[] = [];
  for (let x = 0; x < nx && x < xArray.length; x++) {
    const lx = norm180(Number(xArray[x]));
    if (!Number.isFinite(lx)) continue;
    const inside = crossesDateline ? (lx >= loLon || lx <= hiLon) : (lx >= loLon && lx <= hiLon);
    if (inside) lonIndices.push(x);
  }

  let totalW = 0;
  let sumW = 0;
  let sumSqW = 0;
  let minV = Infinity;
  let maxV = -Infinity;
  let validCount = 0;
  const totalCount = nz * latIndices.length * lonIndices.length;

  const seriesLabels: string[] = [];
  const seriesValues: (number | null)[] = [];
  const dates = !isDepth && zArray ? decodeCFTime(zArray, zUnit) : null;
  const shortUnit = isDepth
    ? (/^met(re|er)s?$/i.test(zUnit.trim()) ? 'm' : (zUnit.trim() || 'm'))
    : '';

  for (let z = 0; z < nz; z++) {
    const zOff = z * stride;
    let zW = 0;
    let zSum = 0;
    for (let yi = 0; yi < latIndices.length; yi++) {
      const rowOff = zOff + latIndices[yi] * nx;
      const w = latWeights[yi];
      for (let xi = 0; xi < lonIndices.length; xi++) {
        const raw = Number(data[rowOff + lonIndices[xi]]);
        if (!Number.isFinite(raw)) continue;
        const v = raw * scaleFactor;
        validCount++;
        totalW += w;
        sumW += w * v;
        sumSqW += w * v * v;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
        zW += w;
        zSum += w * v;
      }
    }
    if (nz >= 2) {
      const zv = zArray && z < zArray.length ? Number(zArray[z]) : z;
      const lbl = dates?.[z]?.label
        ?? (isDepth && Number.isFinite(zv)
          ? `${Math.abs(zv) >= 100 ? zv.toFixed(0) : zv.toFixed(1)}${shortUnit ? ` ${shortUnit}` : ''}`
          : String(zv));
      seriesLabels.push(lbl);
      seriesValues.push(zW > 0 ? zSum / zW : null);
    }
  }

  const mean = totalW > 0 ? sumW / totalW : null;
  const variance = mean !== null && totalW > 0 ? Math.max(0, sumSqW / totalW - mean * mean) : null;
  return {
    mean,
    std: variance !== null ? Math.sqrt(variance) : null,
    min: Number.isFinite(minV) ? minV : null,
    max: Number.isFinite(maxV) ? maxV : null,
    validCount,
    totalCount,
    seriesLabels,
    seriesValues,
    isDepthSeries: Boolean(isDepth && nz >= 2),
  };
}
