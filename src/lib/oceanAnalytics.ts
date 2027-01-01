import { buildGridBasinMask } from './oceanBasins';

export interface DecodedDate {
  year: number;
  month: number; // 1..12
  day: number;
  label: string; // e.g. "2024-01"
  yearFrac: number;
}

const TIME_UNITS_RE = /^\s*(years?|months?|days?|hours?|minutes?|seconds?)\s+since\s+(?:year\s+)?(\d{1,4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2})(?::(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?)?)?/i;

function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function snapNearInt(x: number, tol = 1e-4): number {
  const r = Math.round(x);
  return Math.abs(x - r) <= tol ? r : x;
}

function formatYM(y: number, mo: number): string {
  const yStr = y >= 0 ? String(y).padStart(4, '0') : `-${String(-y).padStart(4, '0')}`;
  return `${yStr}-${String(mo).padStart(2, '0')}`;
}

function julianToJdn(yy: number, mm: number, dd: number): number {
  const a = Math.floor((14 - mm) / 12);
  const y2 = yy + 4800 - a;
  const m2 = mm + 12 * a - 3;
  return dd + Math.floor((153 * m2 + 2) / 5) + 365 * y2 + Math.floor(y2 / 4) - 32083;
}

function jdnToJulian(jdn: number): [number, number, number] {
  const c = jdn + 32082;
  const d0 = Math.floor((4 * c + 3) / 1461);
  const e = c - Math.floor((1461 * d0) / 4);
  const m0 = Math.floor((5 * e + 2) / 153);
  const day = e - Math.floor((153 * m0 + 2) / 5) + 1;
  const month = m0 + 3 - 12 * Math.floor(m0 / 10);
  const year = d0 - 4800 + Math.floor(m0 / 10);
  return [year, month, day];
}

/**
 * Canonical longitude interval inclusion check handling -180..180, 0..360,
 * antimeridian-crossing boxes (e.g. 170..-170, 179.9..-179.9), prime-meridian-crossing boxes
 * (e.g. 350..10), and full-globe spans (signed lonMax - lonMin >= 359.5).
 */
export function isLonInBox(lon: number, lonMin: number, lonMax: number): boolean {
  if (!Number.isFinite(lon) || !Number.isFinite(lonMin) || !Number.isFinite(lonMax)) {
    return false;
  }
  if (lonMax - lonMin >= 359.5) return true;
  const span = (((lonMax - lonMin) % 360) + 360) % 360;
  if (span < 1e-6) {
    return Math.abs(((((lon - lonMin) % 360) + 540) % 360) - 180) <= 1e-6;
  }
  const offset = (((lon - lonMin) % 360) + 360) % 360;
  return offset <= span + 1e-6 || offset >= 360 - 1e-6;
}

function pickCalendarStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

/**
 * Extracts a CF `calendar` attribute from dimension metadata, variable metadata (`zMeta` /
 * `getVariableInfo()`), a `dimName -> dimInfo` record, or `multiFileInfo`.
 */
export function getTimeCalendarFromMeta(
  dimMeta?: Record<string, any> | null,
  dimName?: string
): string | undefined {
  if (!dimMeta || typeof dimMeta !== 'object') return undefined;
  const targetLower = typeof dimName === 'string' && dimName.trim() ? dimName.trim().toLowerCase() : null;

  if (Array.isArray(dimMeta)) {
    if (targetLower) {
      for (const item of dimMeta) {
        if (!item || typeof item !== 'object') continue;
        const n = typeof item.name === 'string' ? item.name.toLowerCase() : '';
        const id = typeof item.id === 'string' ? item.id.toLowerCase() : '';
        if (n === targetLower || id === targetLower) {
          const c = pickCalendarStr(item.calendar) ?? pickCalendarStr(item.attributes?.calendar);
          if (c) return c;
        }
      }
      for (const item of dimMeta) {
        if (!item || typeof item !== 'object') continue;
        const nested = getTimeCalendarFromMeta(item, dimName);
        if (nested) return nested;
      }
    } else {
      for (const item of dimMeta) {
        if (!item || typeof item !== 'object') continue;
        const c = pickCalendarStr(item.calendar) ?? pickCalendarStr(item.attributes?.calendar);
        if (c) return c;
        if (Array.isArray(item.dims)) {
          const nested = getTimeCalendarFromMeta(item, undefined);
          if (nested) return nested;
        }
      }
    }
    return undefined;
  }

  if (targetLower) {
    const exact =
      dimName && Object.prototype.hasOwnProperty.call(dimMeta, dimName)
        ? dimMeta[dimName]
        : undefined;
    const entry =
      exact !== undefined
        ? exact
        : Object.entries(dimMeta).find(([k]) => k.toLowerCase() === targetLower)?.[1];
    if (entry !== undefined && entry !== null) {
      const direct =
        pickCalendarStr(entry) ??
        (typeof entry === 'object'
          ? pickCalendarStr((entry as any).calendar) ?? pickCalendarStr((entry as any).attributes?.calendar)
          : undefined);
      if (direct) return direct;
    }
  }

  if (Array.isArray(dimMeta.dims)) {
    if (targetLower) {
      for (const d of dimMeta.dims) {
        if (!d || typeof d !== 'object') continue;
        const n = typeof d.name === 'string' ? d.name.toLowerCase() : '';
        const id = typeof d.id === 'string' ? d.id.toLowerCase() : '';
        if (n === targetLower || id === targetLower) {
          const c = pickCalendarStr(d.calendar) ?? pickCalendarStr(d.attributes?.calendar);
          if (c) return c;
        }
      }
    }
    let firstCal: string | undefined;
    for (const d of dimMeta.dims) {
      if (!d || typeof d !== 'object') continue;
      const c = pickCalendarStr(d.calendar) ?? pickCalendarStr(d.attributes?.calendar);
      if (!c) continue;
      const u = typeof d.units === 'string' ? d.units.toLowerCase() : '';
      const n = typeof d.name === 'string' ? d.name.toLowerCase() : '';
      if (u.includes('since') || /^(time|t|tstep|date|month|year)/.test(n)) {
        return c;
      }
      if (!firstCal) firstCal = c;
    }
    if (firstCal && !targetLower) return firstCal;
  }

  if (dimMeta.dimMeta && typeof dimMeta.dimMeta === 'object') {
    const c = getTimeCalendarFromMeta(dimMeta.dimMeta, dimName);
    if (c) return c;
  }

  const topCal =
    pickCalendarStr(dimMeta.calendar) ??
    pickCalendarStr(dimMeta.attributes?.calendar) ??
    pickCalendarStr(dimMeta.timeCalendar);
  if (topCal) return topCal;

  if (!targetLower) {
    for (const val of Object.values(dimMeta)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const c = pickCalendarStr((val as any).calendar) ?? pickCalendarStr((val as any).attributes?.calendar);
      if (c) return c;
    }
  }
  return undefined;
}

const NAN_DECODED_DATE: DecodedDate = { year: NaN, month: NaN, day: NaN, label: 'NaN', yearFrac: NaN };

/** Fast CF-calendar aware time decoder (standard / gregorian / proleptic_gregorian / noleap / 365_day /
 * all_leap / 366_day / 360_day / julian, incl. months/years since & 1-4 digit epochs like "days since 1-1-1").
 * Preserves 1:1 index alignment with `values` (inserting NaN slots for non-finite inputs). */
export function decodeCFTime(
  values: ArrayLike<number>,
  units?: string,
  calendar?: string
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
      const total = baseTotalMonths + Math.floor(snapNearInt(v * mult));
      const y = Math.floor(total / 12);
      const mo = ((total % 12) + 12) % 12 + 1;
      const d = Math.max(1, Math.min(28, baseD));
      outMY.push({ year: y, month: mo, day: d, label: formatYM(y, mo), yearFrac: y + (mo - 0.5) / 12 });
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
  const cal = (calendar || 'standard').trim().toLowerCase() || 'standard';
  const out: DecodedDate[] = [];
  let validCount = 0;

  if (cal === '360_day' || cal === '360') {
    const baseDays = baseY * 360 + (baseM - 1) * 30 + (baseD - 1) + (baseH * 3600 + baseMin * 60 + baseS) / 86400;
    for (let i = 0; i < values.length; i++) {
      const v = Number(values[i]);
      if (!Number.isFinite(v)) {
        out.push({ ...NAN_DECODED_DATE });
        continue;
      }
      validCount++;
      const vSnap = snapNearInt(v);
      const total = baseDays + (vSnap * secPerUnit) / 86400;
      const whole = Math.floor(total + 1e-9);
      const y = Math.floor(whole / 360);
      const rem = whole - y * 360;
      const mo = Math.floor(rem / 30) + 1;
      const d = (rem % 30) + 1;
      out.push({
        year: y,
        month: mo,
        day: d,
        label: formatYM(y, mo),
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
      const vSnap = snapNearInt(v);
      const total = baseDays + (vSnap * secPerUnit) / 86400;
      const whole = Math.floor(total + 1e-9);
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
        label: formatYM(y, mo),
        yearFrac: y + (doy + 0.5) / 365,
      });
    }
    return validCount > 0 ? out : null;
  }

  if (cal === 'all_leap' || cal === '366_day') {
    const mdays = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const doyBase = mdays.slice(0, baseM - 1).reduce((a, b) => a + b, 0) + (baseD - 1);
    const baseDays = baseY * 366 + doyBase + (baseH * 3600 + baseMin * 60 + baseS) / 86400;
    for (let i = 0; i < values.length; i++) {
      const v = Number(values[i]);
      if (!Number.isFinite(v)) {
        out.push({ ...NAN_DECODED_DATE });
        continue;
      }
      validCount++;
      const vSnap = snapNearInt(v);
      const total = baseDays + (vSnap * secPerUnit) / 86400;
      const whole = Math.floor(total + 1e-9);
      const y = Math.floor(whole / 366);
      const doy = whole - y * 366;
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
        label: formatYM(y, mo),
        yearFrac: y + (doy + 0.5) / 366,
      });
    }
    return validCount > 0 ? out : null;
  }

  if (cal === 'julian') {
    const baseJdn = julianToJdn(baseY, baseM, baseD) + (baseH * 3600 + baseMin * 60 + baseS) / 86400;
    for (let i = 0; i < values.length; i++) {
      const v = Number(values[i]);
      if (!Number.isFinite(v)) {
        out.push({ ...NAN_DECODED_DATE });
        continue;
      }
      validCount++;
      const vSnap = snapNearInt(v);
      const totalJdn = baseJdn + (vSnap * secPerUnit) / 86400;
      const wholeJdn = Math.floor(totalJdn + 1e-9);
      const [y, mo, d] = jdnToJulian(wholeJdn);
      const daysInYr = y % 4 === 0 ? 366 : 365;
      const doy = totalJdn - julianToJdn(y, 1, 1);
      out.push({
        year: y,
        month: mo,
        day: d,
        label: formatYM(y, mo),
        yearFrac: y + doy / daysInYr,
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
      const vSnap = snapNearInt(v);
      const dt = new Date(baseMs0 + vSnap * 86400 * 1000);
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
        label: formatYM(y, mo),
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
    const vSnap = snapNearInt(v);
    const dt = new Date(baseMs + vSnap * secPerUnit * 1000);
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
      label: formatYM(y, mo),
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

/** Complementary error function erfc(x) (Press et al., max fractional error < 1.2e-7). */
function erfcApprox(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t *
                                  (1.48851587 +
                                    t * (-0.82215223 + t * 0.17087277))))))))
    );
  return x >= 0 ? ans : 2 - ans;
}

/** Two-sided standard normal p-value P(|Z| >= zAbs). */
export function normalTwoSidedP(zAbs: number): number {
  if (!Number.isFinite(zAbs)) return 0;
  if (zAbs <= 0) return 1;
  return Math.max(0, Math.min(1, erfcApprox(zAbs / Math.SQRT2)));
}

/** Exact two-sided Student-t p-value using regularized incomplete beta I_{df/(df+t^2)}(df/2, 1/2). */
export function studentTTwoSidedP(tAbs: number, df: number): number {
  if (!Number.isFinite(df) || df <= 0) return 1;
  if (!Number.isFinite(tAbs)) return 0;
  if (tAbs <= 0) return 1;
  const x = df / (df + tAbs * tAbs);
  return Math.max(0, Math.min(1, regIncBeta(df * 0.5, 0.5, x)));
}

export interface WelchTestResult {
  diff: number; // meanB - meanA
  tStat: number;
  df: number;
  pValue: number;
}

/** Welch's two-sample unequal-variance t-test with Welch-Satterthwaite degrees of freedom. */
export function welchTwoSampleTest(
  nA: number,
  meanA: number,
  varA: number,
  nB: number,
  meanB: number,
  varB: number
): WelchTestResult {
  const diff = meanB - meanA;
  if (nA < 2 || nB < 2 || !Number.isFinite(diff)) {
    return { diff, tStat: 0, df: 0, pValue: 1 };
  }
  const vA = Math.max(0, varA) / nA;
  const vB = Math.max(0, varB) / nB;
  const vTot = vA + vB;
  if (vTot <= 0) {
    if (Math.abs(diff) === 0) {
      return { diff: 0, tStat: 0, df: Math.max(1, nA + nB - 2), pValue: 1 };
    }
    return { diff, tStat: Infinity, df: Math.max(1, nA + nB - 2), pValue: 0 };
  }
  const se = Math.sqrt(vTot);
  const tAbs = Math.abs(diff) / se;
  const dfDen = (vA * vA) / (nA - 1) + (vB * vB) / (nB - 1);
  const df = dfDen > 0 ? (vTot * vTot) / dfDen : Math.max(1, nA + nB - 2);
  const pValue = se <= Math.abs(diff) * 1e-12 ? 0 : studentTTwoSidedP(tAbs, df);
  return { diff, tStat: diff / se, df, pValue };
}

export interface LinearTrend {
  slope: number; // per unit x
  intercept: number;
  r2: number;
  pValue: number;
}

export interface LinearTrendAR1 extends LinearTrend {
  r1: number;
  nEff: number;
  dfEff: number;
}

export interface TheilSenMKResult {
  slope: number; // per unit x
  intercept: number;
  sStat: number;
  varS: number;
  zMk: number;
  pValue: number;
}

/** Iterative 3-way-partition quickselect returning exact k-th smallest value in arr[0..len-1]. */
function quickselectFloat64(arr: Float64Array, len: number, k: number): number {
  let left = 0;
  let right = len - 1;
  while (left < right) {
    const mid = (left + right) >>> 1;
    // Median-of-three pivot selection
    const a = arr[left];
    const b = arr[mid];
    const c = arr[right];
    const pivot = a < b ? (b < c ? b : a < c ? c : a) : (a < c ? a : b < c ? c : b);

    let lt = left;
    let i = left;
    let gt = right;
    while (i <= gt) {
      const v = arr[i];
      if (v < pivot) {
        arr[i] = arr[lt];
        arr[lt] = v;
        lt++;
        i++;
      } else if (v > pivot) {
        arr[i] = arr[gt];
        arr[gt] = v;
        gt--;
      } else {
        i++;
      }
    }
    if (k < lt) {
      right = lt - 1;
    } else if (k > gt) {
      left = gt + 1;
    } else {
      return arr[k];
    }
  }
  return arr[left];
}

/** Exact median of arr[0..len-1] in O(len) average time (mutates arr[0..len-1]). */
function exactMedianFloat64(arr: Float64Array, len: number): number {
  if (len <= 0) return NaN;
  if (len === 1) return arr[0];
  const hiIdx = len >>> 1;
  const hiVal = quickselectFloat64(arr, len, hiIdx);
  if ((len & 1) === 1) return hiVal;
  let loVal = -Infinity;
  for (let i = 0; i < hiIdx; i++) {
    if (arr[i] > loVal) loVal = arr[i];
  }
  return 0.5 * (loVal + hiVal);
}

/**
 * OLS linear trend with Santer et al. (2000) / Bretherton et al. (1999) AR(1) effective sample size
 * adjustment for positively autocorrelated residuals.
 * `numParams` specifies total estimated model parameters deducted from effective DOF (default 2:
 * intercept + slope; pass `K + 1` for FWL deseasonalized regressions across `K` calendar months).
 */
export interface OLSAR1Scratch {
  vx: Float64Array;
  vy: Float64Array;
  vIdx: Int32Array;
  res: Float64Array;
}

export interface TheilSenScratch {
  px: Float64Array;
  py: Float64Array;
  sortedY: Float64Array;
  intercepts?: Float64Array;
  bCounts?: Int32Array;
  bOffsets?: Int32Array;
  bCursor?: Int32Array;
  bx?: Float64Array;
  by?: Float64Array;
}

export interface TheilSenOptions {
  skipIntercept?: boolean;
  scratch?: TheilSenScratch;
}

/** Stable in-place sort of parallel typed coordinate arrays `(px, py)` by ascending `px`. */
function sortPairsByX(px: Float64Array, py: Float64Array, start: number, count: number): void {
  if (count <= 1) return;
  if (count <= 32) {
    for (let i = start + 1; i < start + count; i++) {
      const kx = px[i];
      const ky = py[i];
      let j = i - 1;
      while (j >= start && px[j] > kx) {
        px[j + 1] = px[j];
        py[j + 1] = py[j];
        j--;
      }
      px[j + 1] = kx;
      py[j + 1] = ky;
    }
    return;
  }
  // Bottom-up stable merge sort (only triggered when input x values are not monotonic)
  const tx = new Float64Array(count);
  const ty = new Float64Array(count);
  for (let width = 1; width < count; width <<= 1) {
    for (let left = 0; left < count; left += width << 1) {
      const mid = Math.min(left + width, count);
      const right = Math.min(left + (width << 1), count);
      let i = left;
      let j = mid;
      let k = left;
      while (i < mid && j < right) {
        if (px[start + i] <= px[start + j]) {
          tx[k] = px[start + i];
          ty[k] = py[start + i];
          i++;
        } else {
          tx[k] = px[start + j];
          ty[k] = py[start + j];
          j++;
        }
        k++;
      }
      while (i < mid) {
        tx[k] = px[start + i];
        ty[k] = py[start + i];
        i++;
        k++;
      }
      while (j < right) {
        tx[k] = px[start + j];
        ty[k] = py[start + j];
        j++;
        k++;
      }
      for (let m = left; m < right; m++) {
        px[start + m] = tx[m];
        py[start + m] = ty[m];
      }
    }
  }
}

export function computeOLSAR1(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  numParams = 2,
  scratch?: OLSAR1Scratch
): LinearTrendAR1 | null {
  const len = Math.min(xs.length, ys.length);
  const vx = scratch && scratch.vx.length >= len ? scratch.vx : new Float64Array(len);
  const vy = scratch && scratch.vy.length >= len ? scratch.vy : new Float64Array(len);
  const vIdx = scratch && scratch.vIdx.length >= len ? scratch.vIdx : new Int32Array(len);
  let n = 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < len; i++) {
    const x = Number(xs[i]);
    const y = Number(ys[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    vx[n] = x;
    vy[n] = y;
    vIdx[n] = i;
    sx += x;
    sy += y;
    n++;
  }
  const dfParams = Math.max(2, Math.trunc(numParams));
  if (n <= dfParams) return null;
  const mx = sx / n;
  const my = sy / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = vx[i] - mx;
    const dy = vy[i] - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  if (sxx <= 1e-18) return null;
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const r2 = syy > 0 ? Math.max(0, Math.min(1, (sxy * sxy) / (sxx * syy))) : 0;
  const sse = Math.max(0, syy - slope * sxy);

  // Residuals & lag-1 autocorrelation across consecutive index pairs
  const res = scratch && scratch.res.length >= n ? scratch.res : new Float64Array(n);
  for (let i = 0; i < n; i++) {
    res[i] = vy[i] - (intercept + slope * vx[i]);
  }
  let pairCount = 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 1; i < n; i++) {
    if (vIdx[i] === vIdx[i - 1] + 1) {
      sumA += res[i - 1];
      sumB += res[i];
      pairCount++;
    }
  }
  let r1 = 0;
  if (pairCount >= 3) {
    const meanA = sumA / pairCount;
    const meanB = sumB / pairCount;
    let num = 0;
    let denA = 0;
    let denB = 0;
    for (let i = 1; i < n; i++) {
      if (vIdx[i] === vIdx[i - 1] + 1) {
        const da = res[i - 1] - meanA;
        const db = res[i] - meanB;
        num += da * db;
        denA += da * da;
        denB += db * db;
      }
    }
    const den = Math.sqrt(denA * denB);
    if (den > 1e-24) {
      r1 = Math.max(-0.95, Math.min(0.95, num / den));
    }
  }

  const r1Pos = Math.max(0, Math.min(0.95, r1));
  const nEff = (n * (1 - r1Pos)) / (1 + r1Pos);
  const dfEff = Math.max(1, nEff - dfParams);
  const seEff = Math.sqrt(sse / (dfEff * sxx));
  const absSlope = Math.abs(slope);
  let pValue: number;
  if (absSlope === 0) {
    pValue = 1;
  } else if (seEff <= absSlope * 1e-12) {
    pValue = 0;
  } else {
    pValue = studentTTwoSidedP(absSlope / seEff, dfEff);
  }
  return { slope, intercept, r2, pValue, r1, nEff, dfEff };
}

/**
 * Theil-Sen median pairwise slope estimator + tie-corrected Mann-Kendall trend test.
 * Resistant to extreme outliers (breakdown point ~29.3%).
 */
export function computeTheilSenMK(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  slopeScratch?: Float64Array,
  opts?: TheilSenOptions
): TheilSenMKResult | null {
  const len = Math.min(xs.length, ys.length);
  const sc = opts?.scratch;
  const px = sc && sc.px.length >= len ? sc.px : new Float64Array(len);
  const py = sc && sc.py.length >= len ? sc.py : new Float64Array(len);
  let n = 0;
  let isSorted = true;
  let prevX = -Infinity;
  for (let i = 0; i < len; i++) {
    const x = Number(xs[i]);
    const y = Number(ys[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < prevX) isSorted = false;
    prevX = x;
    px[n] = x;
    py[n] = y;
    n++;
  }
  if (n < 3) return null;
  if (!isSorted) {
    sortPairsByX(px, py, 0, n);
  }

  const maxPairs = (n * (n - 1)) / 2;
  const slopes =
    slopeScratch && slopeScratch.length >= maxPairs ? slopeScratch : new Float64Array(maxPairs);
  let m = 0;
  let sStat = 0;

  for (let i = 0; i < n - 1; i++) {
    const xi = px[i];
    const yi = py[i];
    for (let j = i + 1; j < n; j++) {
      const dx = px[j] - xi;
      const dy = py[j] - yi;
      if (dy > 0) sStat++;
      else if (dy < 0) sStat--;
      if (dx > 1e-12) {
        slopes[m++] = dy / dx;
      }
    }
  }
  if (m === 0) return null;
  const slope = exactMedianFloat64(slopes, m);

  // Tie-corrected Mann-Kendall variance
  const sortedYBuf = sc && sc.sortedY.length >= n ? sc.sortedY : new Float64Array(n);
  const sortedY = sortedYBuf.length === n ? sortedYBuf : sortedYBuf.subarray(0, n);
  for (let i = 0; i < n; i++) sortedY[i] = py[i];
  sortedY.sort();
  let tieCorrection = 0;
  let runStart = 0;
  while (runStart < n) {
    let runEnd = runStart + 1;
    while (runEnd < n && sortedY[runEnd] === sortedY[runStart]) runEnd++;
    const tp = runEnd - runStart;
    if (tp >= 2) {
      tieCorrection += tp * (tp - 1) * (2 * tp + 5);
    }
    runStart = runEnd;
  }
  const varS = Math.max(0, (n * (n - 1) * (2 * n + 5) - tieCorrection) / 18);
  let zMk = 0;
  if (varS > 0) {
    if (sStat > 0) zMk = (sStat - 1) / Math.sqrt(varS);
    else if (sStat < 0) zMk = (sStat + 1) / Math.sqrt(varS);
  }
  const pValue = normalTwoSidedP(Math.abs(zMk));

  // Conover / Sen intercept: median(y_i - slope * x_i) (skipped in grid-field trend when unused)
  let intercept = NaN;
  if (!opts?.skipIntercept) {
    const intercepts =
      sc?.intercepts && sc.intercepts.length >= n ? sc.intercepts : new Float64Array(n);
    for (let i = 0; i < n; i++) {
      intercepts[i] = py[i] - slope * px[i];
    }
    intercept = exactMedianFloat64(intercepts, n);
  }

  return { slope, intercept, sStat, varS, zMk, pValue };
}

/**
 * Hirsch-Slack-Smith (1982) Seasonal Theil-Sen median slope + Seasonal Mann-Kendall test.
 * Computes pairwise slopes and Kendall S strictly within each calendar month (1..12) so seasonal
 * cycles never bias or attenuate slopes, with exact per-month tie-variance correction.
 */
export function computeSeasonalTheilSenMK(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  months: ArrayLike<number>,
  slopeScratch?: Float64Array,
  opts?: TheilSenOptions
): TheilSenMKResult | null {
  const len = Math.min(xs.length, ys.length, months.length);
  const sc = opts?.scratch;
  const bCounts = sc?.bCounts && sc.bCounts.length >= 12 ? sc.bCounts : new Int32Array(12);
  const bOffsets = sc?.bOffsets && sc.bOffsets.length >= 12 ? sc.bOffsets : new Int32Array(12);
  const bCursor = sc?.bCursor && sc.bCursor.length >= 12 ? sc.bCursor : new Int32Array(12);
  bCounts.fill(0, 0, 12);

  let validCount = 0;
  for (let i = 0; i < len; i++) {
    const x = Number(xs[i]);
    const y = Number(ys[i]);
    const mo = Number(months[i]) - 1;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isInteger(mo) || mo < 0 || mo > 11) continue;
    bCounts[mo]++;
    validCount++;
  }
  if (validCount < 3) return null;

  let maxPairs = 0;
  let off = 0;
  for (let mo = 0; mo < 12; mo++) {
    bOffsets[mo] = off;
    bCursor[mo] = off;
    const nm = bCounts[mo];
    off += nm;
    if (nm >= 2) maxPairs += (nm * (nm - 1)) / 2;
  }
  if (maxPairs === 0) return null;

  const bx = sc?.bx && sc.bx.length >= validCount ? sc.bx : new Float64Array(validCount);
  const by = sc?.by && sc.by.length >= validCount ? sc.by : new Float64Array(validCount);
  for (let i = 0; i < len; i++) {
    const x = Number(xs[i]);
    const y = Number(ys[i]);
    const mo = Number(months[i]) - 1;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isInteger(mo) || mo < 0 || mo > 11) continue;
    const pos = bCursor[mo]++;
    bx[pos] = x;
    by[pos] = y;
  }

  const slopes =
    slopeScratch && slopeScratch.length >= maxPairs ? slopeScratch : new Float64Array(maxPairs);
  const sortedYBuf = sc && sc.sortedY.length >= validCount ? sc.sortedY : new Float64Array(validCount);
  let m = 0;
  let sStat = 0;
  let varNum = 0;

  for (let mo = 0; mo < 12; mo++) {
    const nm = bCounts[mo];
    if (nm < 2) continue;
    const start = bOffsets[mo];

    let isSorted = true;
    for (let i = 1; i < nm; i++) {
      if (bx[start + i] < bx[start + i - 1]) {
        isSorted = false;
        break;
      }
    }
    if (!isSorted) {
      sortPairsByX(bx, by, start, nm);
    }

    for (let i = 0; i < nm - 1; i++) {
      const xi = bx[start + i];
      const yi = by[start + i];
      for (let j = i + 1; j < nm; j++) {
        const dx = bx[start + j] - xi;
        if (dx <= 1e-12) continue;
        const dy = by[start + j] - yi;
        if (dy > 0) sStat++;
        else if (dy < 0) sStat--;
        slopes[m++] = dy / dx;
      }
    }

    // Per-month tie-corrected Mann-Kendall variance numerator
    const sortedY = sortedYBuf.subarray(0, nm);
    for (let i = 0; i < nm; i++) sortedY[i] = by[start + i];
    sortedY.sort();
    let tieCorrection = 0;
    let runStart = 0;
    while (runStart < nm) {
      let runEnd = runStart + 1;
      while (runEnd < nm && sortedY[runEnd] === sortedY[runStart]) runEnd++;
      const tp = runEnd - runStart;
      if (tp >= 2) {
        tieCorrection += tp * (tp - 1) * (2 * tp + 5);
      }
      runStart = runEnd;
    }
    varNum += nm * (nm - 1) * (2 * nm + 5) - tieCorrection;
  }

  if (m === 0) return null;
  const slope = exactMedianFloat64(slopes, m);
  const varS = Math.max(0, varNum / 18);
  let zMk = 0;
  if (varS > 0) {
    if (sStat > 0) zMk = (sStat - 1) / Math.sqrt(varS);
    else if (sStat < 0) zMk = (sStat + 1) / Math.sqrt(varS);
  }
  const pValue = normalTwoSidedP(Math.abs(zMk));

  let intercept = NaN;
  if (!opts?.skipIntercept) {
    const intercepts =
      sc?.intercepts && sc.intercepts.length >= validCount ? sc.intercepts : new Float64Array(validCount);
    for (let i = 0; i < validCount; i++) {
      intercepts[i] = by[i] - slope * bx[i];
    }
    intercept = exactMedianFloat64(intercepts, validCount);
  }

  return { slope, intercept, sStat, varS, zMk, pValue };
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
  const maxSamples = Math.ceil(totalCount / stride);
  const sampleBuf = new Float64Array(maxSamples);
  let sampleCount = 0;
  let validExact = 0;
  let v0 = 0;
  let sumD = 0;
  let sumD2 = 0;
  let min = Infinity;
  let max = -Infinity;
  let nextSampleIdx = 0;

  for (let i = 0; i < totalCount; i++) {
    const takeSample = i === nextSampleIdx;
    if (takeSample) nextSampleIdx += stride;
    const v = Number(arr[i]);
    if (!Number.isFinite(v)) continue;
    if (validExact === 0) v0 = v;
    const d = v - v0;
    sumD += d;
    sumD2 += d * d;
    validExact++;
    if (v < min) min = v;
    if (v > max) max = v;
    if (takeSample) sampleBuf[sampleCount++] = v;
  }
  const nanCount = totalCount - validExact;
  const nanPct = (nanCount / totalCount) * 100;
  if (validExact === 0 || sampleCount === 0) {
    return null;
  }
  const meanD = sumD / validExact;
  const mean = v0 + meanD;
  const variance = Math.max(0, sumD2 / validExact - meanD * meanD);
  const std = Math.sqrt(variance);
  const samples = sampleBuf.subarray(0, sampleCount);
  samples.sort();
  const q = (p: number) => samples[Math.max(0, Math.min(sampleCount - 1, Math.floor(p * (sampleCount - 1))))];
  const p1 = q(0.01);
  const p5 = q(0.05);
  const median = q(0.5);
  const p95 = q(0.95);
  const p99 = q(0.99);

  let outlierCount = 0;
  if (std > 1e-12) {
    const thresh = 4 * std;
    for (let i = 0; i < totalCount; i++) {
      const v = Number(arr[i]);
      if (Number.isFinite(v) && Math.abs(v - mean) > thresh) outlierCount++;
    }
  }

  const histCounts = new Array<number>(bins).fill(0);
  const span = max - min;
  const invSpan = span > 0 ? bins / span : 0;
  for (let i = 0; i < sampleCount; i++) {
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

export interface QCOutlierItem {
  lat: number;
  lon: number;
  depth?: number;
  depthIdx?: number;
  value: number;
  zScore: number;
  flatIndex: number;
}

export interface QCStatsScoped extends QCStats {
  scope: 'current_layer' | 'full_3d';
  layerIdx?: number;
  outliers: QCOutlierItem[];
}

export interface QCStatsScopedParams {
  arr: ArrayLike<number>;
  shape: number[];
  yArray?: ArrayLike<number>;
  xArray?: ArrayLike<number>;
  zArray?: ArrayLike<number>;
  scope?: 'current_layer' | 'full_3d';
  layerIdx?: number;
  bins?: number;
  zThreshold?: number;
  maxOutliers?: number;
}

/**
 * Computes layer-scoped or full-volume QC statistics plus the top extreme spatial outliers
 * (capped at `maxOutliers`, default 25, with `|zScore| > zThreshold`, default 4).
 * When `scope === 'current_layer'` on 3D volumes, strictly analyzes only `layerIdx` so
 * surface and abyssal distributions are never conflated.
 */
export function computeQCStatsScoped(params: QCStatsScopedParams): QCStatsScoped | null {
  const {
    arr,
    shape,
    yArray,
    xArray,
    zArray,
    bins = 48,
    zThreshold = 4,
    maxOutliers = 25,
  } = params;

  const is3D = shape.length >= 3;
  const nz = is3D ? shape.slice(0, -2).reduce((a, b) => a * b, 1) : 1;
  const ny = shape.length >= 2 ? shape[shape.length - 2] : 1;
  const nx = shape.length >= 1 ? shape[shape.length - 1] : arr.length;
  const stride = ny * nx;
  if (arr.length === 0 || stride <= 0) return null;

  const requestedScope = params.scope ?? 'current_layer';
  const effectiveScope: 'current_layer' | 'full_3d' = is3D && nz > 1 ? requestedScope : 'current_layer';
  const clampedLayer = is3D
    ? Math.max(0, Math.min(nz - 1, Math.floor(params.layerIdx ?? 0)))
    : 0;

  const startIdx = effectiveScope === 'current_layer' && is3D ? clampedLayer * stride : 0;
  const endIdx =
    effectiveScope === 'current_layer' && is3D
      ? Math.min(arr.length, startIdx + stride)
      : Math.min(arr.length, nz * stride);
  const totalCount = Math.max(0, endIdx - startIdx);
  if (totalCount === 0) return null;

  const sampleStride = totalCount > 250000 ? Math.ceil(totalCount / 250000) : 1;
  const maxSamples = Math.ceil(totalCount / sampleStride);
  const sampleBuf = new Float64Array(maxSamples);
  let sampleCount = 0;
  let validExact = 0;
  let v0 = 0;
  let sumD = 0;
  let sumD2 = 0;
  let min = Infinity;
  let max = -Infinity;
  let nextSampleIdx = startIdx;

  for (let idx = startIdx; idx < endIdx; idx++) {
    const takeSample = idx === nextSampleIdx;
    if (takeSample) nextSampleIdx += sampleStride;
    const v = Number(arr[idx]);
    if (!Number.isFinite(v)) continue;
    if (validExact === 0) v0 = v;
    const d = v - v0;
    sumD += d;
    sumD2 += d * d;
    validExact++;
    if (v < min) min = v;
    if (v > max) max = v;
    if (takeSample) sampleBuf[sampleCount++] = v;
  }

  const nanCount = totalCount - validExact;
  const nanPct = (nanCount / totalCount) * 100;
  if (validExact === 0 || sampleCount === 0) return null;

  const meanD = sumD / validExact;
  const mean = v0 + meanD;
  const variance = Math.max(0, sumD2 / validExact - meanD * meanD);
  const std = Math.sqrt(variance);
  const samples = sampleBuf.subarray(0, sampleCount);
  samples.sort();
  const q = (p: number) =>
    samples[Math.max(0, Math.min(sampleCount - 1, Math.floor(p * (sampleCount - 1))))];
  const p1 = q(0.01);
  const p5 = q(0.05);
  const median = q(0.5);
  const p95 = q(0.95);
  const p99 = q(0.99);

  let outlierCount = 0;
  const topOutliers: QCOutlierItem[] = [];
  let minTopAbsZ = -Infinity;
  let minTopPos = -1;

  if (std > 1e-12 && maxOutliers > 0) {
    const invStd = 1 / std;
    for (let idx = startIdx; idx < endIdx; idx++) {
      const v = Number(arr[idx]);
      if (!Number.isFinite(v)) continue;
      const zScore = (v - mean) * invStd;
      const absZ = Math.abs(zScore);
      if (absZ <= zThreshold) continue;
      outlierCount++;

      if (topOutliers.length < maxOutliers || absZ > minTopAbsZ) {
        const iz = is3D ? Math.floor(idx / stride) : 0;
        const rem = idx - iz * stride;
        const iy = Math.floor(rem / nx);
        const ix = rem - iy * nx;
        const lat = yArray && iy < yArray.length ? Number(yArray[iy]) : iy;
        const lon = xArray && ix < xArray.length ? Number(xArray[ix]) : ix;
        const depth = is3D && zArray && iz < zArray.length ? Number(zArray[iz]) : undefined;
        const item: QCOutlierItem = {
          lat,
          lon,
          ...(is3D ? { depthIdx: iz } : {}),
          ...(depth !== undefined && Number.isFinite(depth) ? { depth } : {}),
          value: v,
          zScore,
          flatIndex: idx,
        };

        if (topOutliers.length < maxOutliers) {
          topOutliers.push(item);
          if (topOutliers.length === maxOutliers) {
            minTopAbsZ = Infinity;
            minTopPos = 0;
            for (let t = 0; t < topOutliers.length; t++) {
              const az = Math.abs(topOutliers[t].zScore);
              if (az < minTopAbsZ) {
                minTopAbsZ = az;
                minTopPos = t;
              }
            }
          }
        } else {
          topOutliers[minTopPos] = item;
          minTopAbsZ = Infinity;
          minTopPos = 0;
          for (let t = 0; t < topOutliers.length; t++) {
            const az = Math.abs(topOutliers[t].zScore);
            if (az < minTopAbsZ) {
              minTopAbsZ = az;
              minTopPos = t;
            }
          }
        }
      }
    }
    topOutliers.sort((a, b) => Math.abs(b.zScore) - Math.abs(a.zScore));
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
    scope: effectiveScope,
    ...(is3D && effectiveScope === 'current_layer' ? { layerIdx: clampedLayer } : {}),
    outliers: topOutliers,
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
  point?: { lon: number; lat: number } | null,
  zCalendar?: string
): SeriesResult {
  const is3D = shape.length >= 3;
  const nz = is3D ? shape[0] : 1;
  const ny = shape[shape.length - 2];
  const nx = shape[shape.length - 1];
  const stride = ny * nx;
  const dates = !isDepth ? decodeCFTime(zArray, zUnits, zCalendar) : null;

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
  | 'trend'
  | 'epoch_diff'
  | 'vertical_mean'
  | 'column_inventory'
  | 'iso_depth'
  | 'iso_thickness';

export type TrendMethod = 'ols' | 'ols_ar1' | 'theil_sen';

export interface TemporalComputeOptions {
  /** Custom climatology baseline start year (inclusive) for `anomaly` / `climatology`. */
  baselineYearStart?: number;
  /** Custom climatology baseline end year (inclusive) for `anomaly` / `climatology`. */
  baselineYearEnd?: number;
  /** Optional target start year (inclusive) for `anomaly` (sub-selects output steps). */
  targetYearStart?: number;
  /** Optional target end year (inclusive) for `anomaly` (sub-selects output steps). */
  targetYearEnd?: number;
  /** Period A start year (inclusive) for `epoch_diff` (computes Period B - Period A). */
  epochAStart?: number;
  /** Period A end year (inclusive) for `epoch_diff`. */
  epochAEnd?: number;
  /** Period B start year (inclusive) for `epoch_diff`. */
  epochBStart?: number;
  /** Period B end year (inclusive) for `epoch_diff`. */
  epochBEnd?: number;
  /** Subtract per-calendar-month mean per grid cell before fitting `trend`. */
  deseasonalize?: boolean;
  /** Statistical trend estimator & significance test for `trend` (default `'ols'`). */
  trendMethod?: TrendMethod;
  /** Significance level alpha for `sigMask` (default 0.05). */
  alpha?: number;
  /** Optional CF calendar string (e.g. '360_day', 'noleap', 'all_leap', 'julian', 'standard'). */
  calendar?: string;
}

export interface TemporalFieldResult {
  data: Float32Array;
  shape: number[]; // [ny, nx] for 2D summary maps, or [nz, ny, nx]
  minVal: number;
  maxVal: number;
  /** Optional significance mask (1 where p < alpha, default p < 0.05) for trend / epoch_diff maps */
  sigMask?: Uint8Array;
  labelZh: string;
  labelEn: string;
  /** Effective number of time steps used (reported when Theil-Sen uniformly strides > 160 steps). */
  effectiveSampledCount?: number;
  /** True when epochA and epochB overlap in `epoch_diff`. */
  overlapWarning?: boolean;
  /** Optional diagnostic notice (e.g. subsampling or epoch overlap). */
  notice?: string;
  /** Original time indices retained when `anomaly` filters by targetYearStart/targetYearEnd. */
  selectedTimeIndices?: number[];
}

const MAX_LOCAL_THEIL_SEN_STEPS = 160;

export function computeTemporalField(
  arr: ArrayLike<number>,
  shape: number[],
  zArray: ArrayLike<number>,
  zUnits: string | undefined,
  mode: TemporalMode,
  opts?: TemporalComputeOptions
): TemporalFieldResult | null {
  if (shape.length !== 3) return null;
  const [nz, ny, nx] = shape;
  const stride = ny * nx;
  const dates = decodeCFTime(zArray, zUnits, opts?.calendar);
  const months = dates
    ? dates.map((d) => d.month)
    : Array.from({ length: nz }, (_, i) => (i % 12) + 1);
  const yearFracs = dates
    ? dates.map((d) => d.yearFrac)
    : Array.from({ length: nz }, (_, i) => i / 12);
  const years = dates
    ? dates.map((d) => d.year)
    : Array.from({ length: nz }, (_, i) => {
        const raw = Number(zArray[i]);
        return Number.isFinite(raw) && raw >= 1000 && raw <= 3000 ? Math.floor(raw) : Math.floor(i / 12);
      });
  const alpha = opts?.alpha !== undefined && Number.isFinite(opts.alpha) ? opts.alpha : 0.05;

  if (mode === 'climatology' || mode === 'anomaly') {
    const hasStart = opts?.baselineYearStart !== undefined && Number.isFinite(opts.baselineYearStart);
    const hasEnd = opts?.baselineYearEnd !== undefined && Number.isFinite(opts.baselineYearEnd);
    const hasCustomBase = hasStart || hasEnd;
    let bLo = hasStart ? opts!.baselineYearStart! : -Infinity;
    let bHi = hasEnd ? opts!.baselineYearEnd! : Infinity;
    if (bLo > bHi) {
      const tmp = bLo;
      bLo = bHi;
      bHi = tmp;
    }

    const clim = new Float32Array(12 * stride);
    const cnt = new Uint32Array(12 * stride);
    let baseStepCount = 0;
    for (let z = 0; z < nz; z++) {
      if (hasCustomBase) {
        const y = years[z];
        if (!Number.isFinite(y) || y < bLo || y > bHi) continue;
      }
      const m = months[z] - 1;
      if (!Number.isInteger(m) || m < 0 || m > 11) continue;
      baseStepCount++;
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
    const baseTag = hasCustomBase
      ? `${Number.isFinite(bLo) ? bLo : '…'}–${Number.isFinite(bHi) ? bHi : '…'}`
      : '';
    if (baseStepCount < 1) {
      throw new Error(
        hasCustomBase
          ? `Baseline period (${baseTag}) contains 0 valid time steps; adjust baseline years to match the dataset.`
          : 'No valid time steps available to compute climatology/anomaly.'
      );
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
        labelZh: hasCustomBase ? `月气候态 (${baseTag})` : '月气候态 (12 月)',
        labelEn: hasCustomBase ? `Monthly Climatology (${baseTag})` : 'Monthly Climatology (12 mo)',
      };
    }

    // Anomaly = raw - monthly climatology (computed over full period or custom baseline,
    // optionally filtered to targetYearStart..targetYearEnd)
    const hasTStart = opts?.targetYearStart !== undefined && Number.isFinite(opts.targetYearStart);
    const hasTEnd = opts?.targetYearEnd !== undefined && Number.isFinite(opts.targetYearEnd);
    const hasTargetFilter = hasTStart || hasTEnd;
    let tLo = hasTStart ? opts!.targetYearStart! : -Infinity;
    let tHi = hasTEnd ? opts!.targetYearEnd! : Infinity;
    if (tLo > tHi) {
      const tmp = tLo;
      tLo = tHi;
      tHi = tmp;
    }
    const targetIndices: number[] = [];
    for (let z = 0; z < nz; z++) {
      if (hasTargetFilter) {
        const y = years[z];
        if (!Number.isFinite(y) || y < tLo || y > tHi) continue;
      }
      targetIndices.push(z);
    }
    const targetTag = hasTargetFilter
      ? `${Number.isFinite(tLo) ? tLo : '…'}–${Number.isFinite(tHi) ? tHi : '…'}`
      : '';
    if (targetIndices.length < 1) {
      throw new Error(
        `Target period (${targetTag}) contains 0 valid time steps; adjust target years to match the dataset.`
      );
    }

    const outNz = targetIndices.length;
    const anom = new Float32Array(outNz * stride);
    anom.fill(NaN);
    for (let outZ = 0; outZ < outNz; outZ++) {
      const z = targetIndices[outZ];
      const m = months[z] - 1;
      if (!Number.isInteger(m) || m < 0 || m > 11) continue;
      const srcOff = z * stride;
      const dstOff = outZ * stride;
      const cOff = m * stride;
      for (let i = 0; i < stride; i++) {
        const v = Number(arr[srcOff + i]);
        const c = clim[cOff + i];
        anom[dstOff + i] = Number.isFinite(v) && Number.isFinite(c) ? v - c : NaN;
      }
    }
    const { minVal, maxVal } = finiteMinMax(anom);
    const tagZhParts: string[] = [];
    const tagEnParts: string[] = [];
    if (hasTargetFilter) {
      tagZhParts.push(targetTag);
      tagEnParts.push(targetTag);
    }
    if (hasCustomBase) {
      tagZhParts.push(`${baseTag} 基准`);
      tagEnParts.push(`${baseTag} base`);
    }
    return {
      data: anom,
      shape: [outNz, ny, nx],
      minVal,
      maxVal,
      ...(hasTargetFilter ? { selectedTimeIndices: targetIndices } : {}),
      labelZh: tagZhParts.length ? `去季节距平 (${tagZhParts.join(', ')})` : '去季节距平',
      labelEn: tagEnParts.length ? `Monthly Anomaly (${tagEnParts.join(', ')})` : 'Monthly Anomaly',
    };
  }

  if (mode === 'epoch_diff') {
    const hasA =
      (opts?.epochAStart !== undefined && Number.isFinite(opts.epochAStart)) ||
      (opts?.epochAEnd !== undefined && Number.isFinite(opts.epochAEnd));
    const hasB =
      (opts?.epochBStart !== undefined && Number.isFinite(opts.epochBStart)) ||
      (opts?.epochBEnd !== undefined && Number.isFinite(opts.epochBEnd));

    const inA = new Uint8Array(nz);
    const inB = new Uint8Array(nz);
    let aLabel = '';
    let bLabel = '';
    let rangeOverlaps = false;

    if (hasA || hasB) {
      let aLo = opts?.epochAStart !== undefined && Number.isFinite(opts.epochAStart) ? opts.epochAStart : -Infinity;
      let aHi = opts?.epochAEnd !== undefined && Number.isFinite(opts.epochAEnd) ? opts.epochAEnd : Infinity;
      if (aLo > aHi) [aLo, aHi] = [aHi, aLo];

      let bLo = opts?.epochBStart !== undefined && Number.isFinite(opts.epochBStart) ? opts.epochBStart : -Infinity;
      let bHi = opts?.epochBEnd !== undefined && Number.isFinite(opts.epochBEnd) ? opts.epochBEnd : Infinity;
      if (bLo > bHi) [bLo, bHi] = [bHi, bLo];

      rangeOverlaps = aLo <= bHi && bLo <= aHi;

      for (let z = 0; z < nz; z++) {
        const y = years[z];
        if (!Number.isFinite(y)) continue;
        if (y >= aLo && y <= aHi) inA[z] = 1;
        if (y >= bLo && y <= bHi) inB[z] = 1;
      }
      aLabel = `${Number.isFinite(aLo) ? aLo : '…'}–${Number.isFinite(aHi) ? aHi : '…'}`;
      bLabel = `${Number.isFinite(bLo) ? bLo : '…'}–${Number.isFinite(bHi) ? bHi : '…'}`;
    } else {
      const mid = Math.floor(nz / 2);
      for (let z = 0; z < nz; z++) {
        if (z < mid) inA[z] = 1;
        else inB[z] = 1;
      }
      aLabel = 'P1';
      bLabel = 'P2';
    }

    let stepsA = 0;
    let stepsB = 0;
    let overlapSteps = 0;
    for (let z = 0; z < nz; z++) {
      if (inA[z]) stepsA++;
      if (inB[z]) stepsB++;
      if (inA[z] && inB[z]) overlapSteps++;
    }
    if (stepsA < 2 || stepsB < 2) {
      throw new Error(
        `Epoch difference requires at least 2 valid time steps in both periods (Period A [${aLabel}]: ${stepsA}, Period B [${bLabel}]: ${stepsB}).`
      );
    }
    const overlapWarning = overlapSteps > 0 || rangeOverlaps;

    const out = new Float32Array(stride);
    const sigMask = new Uint8Array(stride);
    const TILE = 4096;
    const nA = new Uint32Array(TILE);
    const meanA = new Float64Array(TILE);
    const m2A = new Float64Array(TILE);
    const nB = new Uint32Array(TILE);
    const meanB = new Float64Array(TILE);
    const m2B = new Float64Array(TILE);

    for (let base = 0; base < stride; base += TILE) {
      const len = Math.min(TILE, stride - base);
      nA.fill(0, 0, len);
      meanA.fill(0, 0, len);
      m2A.fill(0, 0, len);
      nB.fill(0, 0, len);
      meanB.fill(0, 0, len);
      m2B.fill(0, 0, len);

      for (let z = 0; z < nz; z++) {
        const isA = inA[z] === 1;
        const isB = inB[z] === 1;
        if (!isA && !isB) continue;
        const rowOff = z * stride + base;
        for (let k = 0; k < len; k++) {
          const v = Number(arr[rowOff + k]);
          if (!Number.isFinite(v)) continue;
          if (isA) {
            const n = nA[k] + 1;
            nA[k] = n;
            const d = v - meanA[k];
            const m = meanA[k] + d / n;
            meanA[k] = m;
            m2A[k] += d * (v - m);
          }
          if (isB) {
            const n = nB[k] + 1;
            nB[k] = n;
            const d = v - meanB[k];
            const m = meanB[k] + d / n;
            meanB[k] = m;
            m2B[k] += d * (v - m);
          }
        }
      }

      for (let k = 0; k < len; k++) {
        const idx = base + k;
        const cntA = nA[k];
        const cntB = nB[k];
        if (cntA === 0 || cntB === 0) {
          out[idx] = NaN;
          continue;
        }
        const diff = meanB[k] - meanA[k];
        out[idx] = diff;
        if (cntA >= 2 && cntB >= 2) {
          const varA = m2A[k] / (cntA - 1);
          const varB = m2B[k] / (cntB - 1);
          const test = welchTwoSampleTest(cntA, meanA[k], varA, cntB, meanB[k], varB);
          sigMask[idx] = test.pValue < alpha ? 1 : 0;
        }
      }
    }

    const { minVal, maxVal } = finiteMinMax(out);
    return {
      data: out,
      shape: [ny, nx],
      minVal,
      maxVal,
      sigMask,
      overlapWarning,
      ...(overlapWarning
        ? { notice: `Epoch A (${aLabel}) and Epoch B (${bLabel}) overlap (${overlapSteps} shared steps); two-sample Welch test assumes independent samples.` }
        : {}),
      labelZh: `时期差值 (${bLabel} − ${aLabel})`,
      labelEn: `Epoch Diff (${bLabel} − ${aLabel})`,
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
    const slopeArr = new Float64Array(TILE);
    const interceptArr = new Float64Array(TILE);
    const regValid = new Uint8Array(TILE);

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

      // Hoist per-pixel regression parameters once per tile (instead of recomputing nz times)
      for (let k = 0; k < len; k++) {
        const n = nArr[k];
        if (n < 3) {
          regValid[k] = 0;
          continue;
        }
        const invN = 1 / n;
        const su = suArr[k];
        const sxx = suuArr[k] - su * su * invN;
        if (sxx <= 1e-12) {
          regValid[k] = 0;
          continue;
        }
        const sw = swArr[k];
        const sxy = suwArr[k] - su * sw * invN;
        const slope = sxy / sxx;
        slopeArr[k] = slope;
        interceptArr[k] = y0Arr[k] + (sw - slope * su) * invN;
        regValid[k] = 1;
      }

      for (let z = 0; z < nz; z++) {
        if (!uFinite[z]) continue;
        const u = uVals[z];
        const rowOff = z * stride + base;
        for (let k = 0; k < len; k++) {
          if (!regValid[k]) continue;
          const v = arr[rowOff + k];
          if (!Number.isFinite(v)) continue;
          out[rowOff + k] = v - (interceptArr[k] + slopeArr[k] * u);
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
    const trendMethod: TrendMethod = opts?.trendMethod ?? 'ols';
    const deseasonalize = Boolean(opts?.deseasonalize);
    const out = new Float32Array(stride);
    const sigMask = new Uint8Array(stride);
    const x0 = yearFracs.length > 0 && Number.isFinite(yearFracs[0]) ? yearFracs[0] : 0;
    const uVals = new Float64Array(nz);
    const uSq = new Float64Array(nz);
    const uFinite = new Uint8Array(nz);
    let finiteTimeSteps = 0;
    for (let z = 0; z < nz; z++) {
      const xv = yearFracs[z];
      if (Number.isFinite(xv)) {
        const u = xv - x0;
        uVals[z] = u;
        uSq[z] = u * u;
        uFinite[z] = 1;
        finiteTimeSteps++;
      }
    }

    // P1-2: Deseasonalized trend requires >= 24 time steps (>= 2 full annual cycles)
    // so per-calendar-month demeaning does not collapse every month to zero variance.
    if (deseasonalize && finiteTimeSteps < 24) {
      throw new Error(
        `Deseasonalized trend requires at least 24 valid time steps (>= 2 full annual cycles); got ${finiteTimeSteps}.`
      );
    }

    const TILE = 4096; // 192 KB accumulator working set -> fits inside L2 cache for any grid size

    // Helper buffers for Frisch-Waugh-Lovell monthly demeaning of BOTH y and t when deseasonalize=true
    const climSum = deseasonalize ? new Float64Array(12 * TILE) : null;
    const climXSum = deseasonalize ? new Float64Array(12 * TILE) : null;
    const climCnt = deseasonalize ? new Uint32Array(12 * TILE) : null;
    let effectiveSampledCount: number | undefined;
    let trendNotice: string | undefined;

    if (trendMethod === 'ols') {
      // Cache-tiled, z-outer/i-inner shift-stabilized single-pass OLS (per decade) + p < alpha mask.
      // When deseasonalize=true, applies exact Frisch-Waugh-Lovell per-calendar-month demeaning of
      // BOTH y and t and deducts the actual distinct calendar months K (df = n - K - 1).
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

        if (deseasonalize && climSum && climXSum && climCnt) {
          climSum.fill(0);
          climXSum.fill(0);
          climCnt.fill(0);
          for (let z = 0; z < nz; z++) {
            if (!uFinite[z]) continue;
            const m = months[z] - 1;
            if (!Number.isInteger(m) || m < 0 || m > 11) continue;
            const u = uVals[z];
            const cBase = m * TILE;
            const rowOff = z * stride + base;
            for (let k = 0; k < len; k++) {
              const v = Number(arr[rowOff + k]);
              if (Number.isFinite(v)) {
                climSum[cBase + k] += v;
                climXSum[cBase + k] += u;
                climCnt[cBase + k]++;
              }
            }
          }
          for (let m = 0; m < 12; m++) {
            const cBase = m * TILE;
            for (let k = 0; k < len; k++) {
              const c = climCnt[cBase + k];
              if (c > 0) {
                climSum[cBase + k] /= c;
                climXSum[cBase + k] /= c;
              } else {
                climSum[cBase + k] = NaN;
                climXSum[cBase + k] = 0;
              }
            }
          }
        }

        for (let z = 0; z < nz; z++) {
          if (!uFinite[z]) continue;
          const uRaw = uVals[z];
          const uuRaw = uSq[z];
          const rowOff = z * stride + base;
          const m = deseasonalize ? months[z] - 1 : -1;
          const validMonth = !deseasonalize || (Number.isInteger(m) && m >= 0 && m <= 11);
          if (!validMonth) continue;
          const cBase = m * TILE;

          for (let k = 0; k < len; k++) {
            let v = Number(arr[rowOff + k]);
            if (!Number.isFinite(v)) continue;
            let u = uRaw;
            let uu = uuRaw;
            if (deseasonalize && climSum && climXSum) {
              const c = climSum[cBase + k];
              if (!Number.isFinite(c)) continue;
              v -= c;
              u = uRaw - climXSum[cBase + k];
              uu = u * u;
            }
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
          let df = n - 2;
          if (deseasonalize && climCnt) {
            let kMonths = 0;
            for (let m = 0; m < 12; m++) {
              if (climCnt[m * TILE + k] > 0) kMonths++;
            }
            df = n - kMonths - 1;
            if (df < 1) {
              out[idx] = NaN;
              continue;
            }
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
          sigMask[idx] = pValue < alpha ? 1 : 0;
        }
      }
    } else if (trendMethod === 'ols_ar1') {
      // Cache-tiled OLS slope + Santer et al. (2000) lag-1 residual autocorrelation effective DOF test.
      // Gather z-outer/k-inner into a contiguous [AR_TILE × nz] buffer so per-pixel regressions hit L1 cache.
      const AR_TILE = 256;
      const tileY = new Float64Array(AR_TILE * nz);
      const validCntArr = new Uint32Array(AR_TILE);
      const yBuf = new Float64Array(nz);
      const xBuf = new Float64Array(nz);
      const baseXBuf = new Float64Array(nz);
      for (let z = 0; z < nz; z++) {
        baseXBuf[z] = uFinite[z] ? uVals[z] : NaN;
      }
      const mSum = new Float64Array(12);
      const mXSum = new Float64Array(12);
      const mCnt = new Uint32Array(12);
      const olsScratch: OLSAR1Scratch = {
        vx: new Float64Array(nz),
        vy: new Float64Array(nz),
        vIdx: new Int32Array(nz),
        res: new Float64Array(nz),
      };

      for (let base = 0; base < stride; base += AR_TILE) {
        const len = Math.min(AR_TILE, stride - base);
        validCntArr.fill(0, 0, len);

        for (let z = 0; z < nz; z++) {
          const rowOff = z * stride + base;
          if (!uFinite[z]) {
            for (let k = 0; k < len; k++) tileY[k * nz + z] = NaN;
          } else {
            for (let k = 0; k < len; k++) {
              const v = Number(arr[rowOff + k]);
              tileY[k * nz + z] = v;
              if (Number.isFinite(v)) validCntArr[k]++;
            }
          }
        }

        for (let k = 0; k < len; k++) {
          const idx = base + k;
          if (validCntArr[k] < 6) {
            out[idx] = NaN;
            continue;
          }
          const pOff = k * nz;
          if (!deseasonalize) {
            const pixelY = tileY.subarray(pOff, pOff + nz);
            const tr = computeOLSAR1(baseXBuf, pixelY, 2, olsScratch);
            if (!tr) {
              out[idx] = NaN;
              continue;
            }
            out[idx] = tr.slope * 10;
            sigMask[idx] = tr.pValue < alpha ? 1 : 0;
            continue;
          }

          mSum.fill(0);
          mXSum.fill(0);
          mCnt.fill(0);
          for (let z = 0; z < nz; z++) {
            if (!uFinite[z]) continue;
            const m = months[z] - 1;
            if (!Number.isInteger(m) || m < 0 || m > 11) continue;
            const v = tileY[pOff + z];
            if (Number.isFinite(v)) {
              mSum[m] += v;
              mXSum[m] += uVals[z];
              mCnt[m]++;
            }
          }
          let kMonths = 0;
          for (let m = 0; m < 12; m++) {
            if (mCnt[m] > 0) {
              mSum[m] /= mCnt[m];
              mXSum[m] /= mCnt[m];
              kMonths++;
            } else {
              mSum[m] = NaN;
              mXSum[m] = 0;
            }
          }

          let validCount = 0;
          for (let z = 0; z < nz; z++) {
            if (!uFinite[z]) {
              xBuf[z] = NaN;
              yBuf[z] = NaN;
              continue;
            }
            let v = tileY[pOff + z];
            let xUse = uVals[z];
            const m = months[z] - 1;
            if (!Number.isInteger(m) || m < 0 || m > 11 || !Number.isFinite(mSum[m])) {
              v = NaN;
              xUse = NaN;
            } else if (Number.isFinite(v)) {
              v -= mSum[m];
              xUse -= mXSum[m];
            }
            xBuf[z] = xUse;
            yBuf[z] = v;
            if (Number.isFinite(v) && Number.isFinite(xUse)) validCount++;
          }

          const numParams = kMonths + 1;
          if (validCount < 6 || validCount <= numParams) {
            out[idx] = NaN;
            continue;
          }
          const tr = computeOLSAR1(xBuf, yBuf, numParams, olsScratch);
          if (!tr) {
            out[idx] = NaN;
            continue;
          }
          out[idx] = tr.slope * 10;
          sigMask[idx] = tr.pValue < alpha ? 1 : 0;
        }
      }
    } else {
      // trendMethod === 'theil_sen': median pairwise slope (per decade) + tie-corrected Mann-Kendall
      // (or Hirsch-Slack-Smith Seasonal Theil-Sen + Seasonal Mann-Kendall when deseasonalize=true).
      // P0-7: Cap synchronous local time steps at <= 160 via uniform striding so long single-file
      // time series never block the main UI thread, and report effectiveSampledCount honestly.
      const sampledIndices: number[] = [];
      if (nz > MAX_LOCAL_THEIL_SEN_STEPS) {
        let lastIdx = -1;
        for (let s = 0; s < MAX_LOCAL_THEIL_SEN_STEPS; s++) {
          const zIdx = Math.round((s * (nz - 1)) / (MAX_LOCAL_THEIL_SEN_STEPS - 1));
          if (zIdx !== lastIdx) {
            sampledIndices.push(zIdx);
            lastIdx = zIdx;
          }
        }
      } else {
        for (let z = 0; z < nz; z++) sampledIndices.push(z);
      }
      const tEff = sampledIndices.length;
      effectiveSampledCount = tEff;
      if (tEff < nz) {
        trendNotice = `Subsampled ${tEff}/${nz} evenly spaced time steps for interactive Theil-Sen computation.`;
      }

      const TS_TILE = 256;
      const tileY = new Float64Array(TS_TILE * tEff);
      const validCntArr = new Uint32Array(TS_TILE);
      const xBuf = new Float64Array(tEff);
      const mBuf = new Int32Array(tEff);
      for (let s = 0; s < tEff; s++) {
        const z = sampledIndices[s];
        xBuf[s] = uFinite[z] ? uVals[z] : NaN;
        mBuf[s] = months[z];
      }
      const slopeScratch = new Float64Array(Math.max(1, (tEff * (tEff - 1)) / 2));
      const tsScratch: TheilSenScratch = {
        px: new Float64Array(tEff),
        py: new Float64Array(tEff),
        sortedY: new Float64Array(tEff),
        bCounts: new Int32Array(12),
        bOffsets: new Int32Array(12),
        bCursor: new Int32Array(12),
        bx: new Float64Array(tEff),
        by: new Float64Array(tEff),
      };
      const tsOpts: TheilSenOptions = { skipIntercept: true, scratch: tsScratch };

      for (let base = 0; base < stride; base += TS_TILE) {
        const len = Math.min(TS_TILE, stride - base);
        validCntArr.fill(0, 0, len);

        for (let s = 0; s < tEff; s++) {
          const z = sampledIndices[s];
          const rowOff = z * stride + base;
          if (!uFinite[z]) {
            for (let k = 0; k < len; k++) tileY[k * tEff + s] = NaN;
          } else {
            for (let k = 0; k < len; k++) {
              const v = Number(arr[rowOff + k]);
              tileY[k * tEff + s] = v;
              if (Number.isFinite(v)) validCntArr[k]++;
            }
          }
        }

        for (let k = 0; k < len; k++) {
          const idx = base + k;
          if (validCntArr[k] < 6) {
            out[idx] = NaN;
            continue;
          }
          const pixelY = tileY.subarray(k * tEff, k * tEff + tEff);
          const ts = deseasonalize
            ? computeSeasonalTheilSenMK(xBuf, pixelY, mBuf, slopeScratch, tsOpts)
            : computeTheilSenMK(xBuf, pixelY, slopeScratch, tsOpts);
          if (!ts) {
            out[idx] = NaN;
            continue;
          }
          out[idx] = ts.slope * 10;
          sigMask[idx] = ts.pValue < alpha ? 1 : 0;
        }
      }
    }

    const { minVal, maxVal } = finiteMinMax(out);
    const desTagZh = deseasonalize ? '去季节' : '';
    const desTagEn = deseasonalize ? 'Deseasonalized ' : '';
    const labelZh =
      trendMethod === 'theil_sen'
        ? `${desTagZh}Theil-Sen 趋势 (每 10 年)`
        : trendMethod === 'ols_ar1'
          ? `${desTagZh}线性趋势 AR(1) (每 10 年)`
          : `${desTagZh}线性趋势 (每 10 年)`;
    const labelEn =
      trendMethod === 'theil_sen'
        ? `${desTagEn}Theil-Sen Trend (/decade)`
        : trendMethod === 'ols_ar1'
          ? `${desTagEn}Linear Trend AR(1) (/decade)`
          : `${desTagEn}Linear Trend (/decade)`;

    return {
      data: out,
      shape: [ny, nx],
      minVal,
      maxVal,
      sigMask,
      ...(effectiveSampledCount !== undefined ? { effectiveSampledCount } : {}),
      ...(trendNotice ? { notice: trendNotice } : {}),
      labelZh,
      labelEn,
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
  zCalendar?: string;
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
    zCalendar,
  } = params;
  const is3D = shape.length >= 3;
  const nz = is3D ? shape[0] : 1;
  const ny = shape[shape.length - 2] ?? 0;
  const nx = shape[shape.length - 1] ?? 0;
  const stride = ny * nx;

  const loLat = Math.min(latMin, latMax);
  const hiLat = Math.max(latMin, latMax);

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
    const lx = Number(xArray[x]);
    if (isLonInBox(lx, lonMin, lonMax)) lonIndices.push(x);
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
  const dates = !isDepth && zArray ? decodeCFTime(zArray, zUnit, zCalendar) : null;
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
