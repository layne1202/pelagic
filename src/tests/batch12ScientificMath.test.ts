import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  computeOLS,
  computeOLSAR1,
  computeTheilSenMK,
  computeTemporalField,
  computeQCStatsScoped,
  computeLocalBoxStats,
  decodeCFTime,
  getTimeCalendarFromMeta,
  isLonInBox,
  normalTwoSidedP,
  studentTTwoSidedP,
  welchTwoSampleTest,
} from '@/lib/oceanAnalytics';
import {
  depthUnitToMetersFactor,
  normalizeDepthAxis,
  alignCoordToLength,
  computeLatAreaWeights,
  buildRegionMask2D,
  computeVerticalDiagnosticField,
  computeZonalMeridionalMean,
  computeLocalRegionDepthProfile,
  computeLocalHovmoller,
  encodeFloat32Base64,
  encodeUint8Base64,
} from '@/lib/verticalDiagnostics';
import { isActiveField3D, usePlotStore } from '@/stores/PlotStore';
import { useColormapStore } from '@/stores/ColormapStore';
import { performFullReset, prepareCleanToolMode } from '@/lib/resetState';
import {
  parseWorkspaceProject,
  serializeWorkspaceProject,
} from '@/lib/workspaceProject';
import {
  NativeNetCDFClient,
  clearDatasetScopedState,
} from '@/data/loaders/loadNativeNetCDF';
import { getNCDims } from '@/data/zarr/NCGetters';
import { useZarrStore } from '@/stores/ZarrStore';
import { useGlobalStore } from '@/stores/GlobalStore';
import { useCacheStore } from '@/stores/CacheStore';

/** Deterministic PRNG (Mulberry32) so statistical tests are 100% reproducible. */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeGaussian(rng: () => number): () => number {
  return () => {
    const u1 = Math.max(1e-12, rng());
    const u2 = rng();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
}

describe('Batch 12: Vertical Diagnostics Engine (verticalDiagnostics.ts)', () => {
  it('converts depth units to meters accurately across cm, mm, km, dbar, and m', () => {
    expect(depthUnitToMetersFactor('m')).toBe(1);
    expect(depthUnitToMetersFactor('meters')).toBe(1);
    expect(depthUnitToMetersFactor('metres')).toBe(1);
    expect(depthUnitToMetersFactor('dbar')).toBe(1);
    expect(depthUnitToMetersFactor('decibars')).toBe(1);
    expect(depthUnitToMetersFactor('cm')).toBe(0.01);
    expect(depthUnitToMetersFactor('centimeters')).toBe(0.01);
    expect(depthUnitToMetersFactor('centimeters below sea surface')).toBe(0.01);
    expect(depthUnitToMetersFactor('mm')).toBe(0.001);
    expect(depthUnitToMetersFactor('millimetres')).toBe(0.001);
    expect(depthUnitToMetersFactor('km')).toBe(1000);
    expect(depthUnitToMetersFactor('kilometers')).toBe(1000);
    expect(depthUnitToMetersFactor(undefined)).toBe(1);
  });

  it('computes exact trapezoidal vertical_mean and column_inventory on linear f(z) = a + b*z including sub-grid bounds and cm/negative depth coords', () => {
    // Analytic linear function f(z) = 10 + 0.04 * z over z in [0, 500] m
    // Integral over [zLo, zHi] = 10*(zHi - zLo) + 0.02*(zHi^2 - zLo^2)
    // Mean over [zLo, zHi]     = 10 + 0.02*(zLo + zHi)
    const depthsM = [0, 20, 80, 200, 500];
    const a = 10;
    const b = 0.04;
    const nz = depthsM.length;
    const ny = 1;
    const nx = 3; // col0: full ocean, col1: shallow shelf (valid only 0..80 m), col2: land (all NaN)
    const data = new Float32Array(nz * ny * nx);

    for (let z = 0; z < nz; z++) {
      const fz = a + b * depthsM[z];
      data[z * 3 + 0] = fz;
      data[z * 3 + 1] = depthsM[z] <= 80 ? fz : NaN;
      data[z * 3 + 2] = NaN;
    }

    // Sub-grid integration bounds [35, 320] m (neither endpoint is a grid level!)
    const zLo = 35;
    const zHi = 320;
    const expectedInvFull = a * (zHi - zLo) + 0.5 * b * (zHi * zHi - zLo * zLo);
    const expectedMeanFull = expectedInvFull / (zHi - zLo);

    // Shallow shelf column integrates only over [35, 80] m
    const expectedInvShelf = a * (80 - zLo) + 0.5 * b * (80 * 80 - zLo * zLo);
    const expectedMeanShelf = expectedInvShelf / (80 - zLo);

    // 1) Standard ascending meters
    const invRes = computeVerticalDiagnosticField({
      data,
      shape: [nz, ny, nx],
      zArray: depthsM,
      zUnit: 'm',
      metric: 'column_inventory',
      depthMin: zLo,
      depthMax: zHi,
      varUnit: 'mmol m-3',
    })!;
    expect(invRes.shape).toEqual([ny, nx]);
    expect(invRes.validPixels).toBe(2);
    expect(invRes.unitSuffix).toBe('mmol m-3·m');
    expect(invRes.data[0]).toBeCloseTo(expectedInvFull, 3);
    expect(invRes.data[1]).toBeCloseTo(expectedInvShelf, 3);
    expect(Number.isNaN(invRes.data[2])).toBe(true);

    const meanRes = computeVerticalDiagnosticField({
      data,
      shape: [nz, ny, nx],
      zArray: depthsM,
      zUnit: 'm',
      metric: 'vertical_mean',
      depthMin: zLo,
      depthMax: zHi,
    })!;
    expect(meanRes.data[0]).toBeCloseTo(expectedMeanFull, 5);
    expect(meanRes.data[1]).toBeCloseTo(expectedMeanShelf, 5);
    expect(Number.isNaN(meanRes.data[2])).toBe(true);

    // 2) CESM/POP-style centimeters (z in cm) -> exact same meters integral!
    const depthsCm = depthsM.map((d) => d * 100);
    const invCm = computeVerticalDiagnosticField({
      data,
      shape: [nz, ny, nx],
      zArray: depthsCm,
      zUnit: 'cm',
      metric: 'column_inventory',
      depthMin: zLo,
      depthMax: zHi,
    })!;
    expect(invCm.data[0]).toBeCloseTo(expectedInvFull, 3);
    expect(invCm.data[1]).toBeCloseTo(expectedInvShelf, 3);

    // 3) Negative-downward descending elevation axis [-500, -200, -80, -20, 0] with reversed data order
    const revDepthsNeg = [...depthsM].reverse().map((d) => -d);
    const revData = new Float32Array(nz * ny * nx);
    for (let z = 0; z < nz; z++) {
      const srcZ = nz - 1 - z;
      for (let i = 0; i < nx; i++) {
        revData[z * nx + i] = data[srcZ * nx + i];
      }
    }
    const normNeg = normalizeDepthAxis(revDepthsNeg, 'm');
    expect(normNeg.wasNegativeDownward).toBe(true);
    expect(Array.from(normNeg.depthsM)).toEqual(depthsM);

    const invNeg = computeVerticalDiagnosticField({
      data: revData,
      shape: [nz, ny, nx],
      zArray: revDepthsNeg,
      zUnit: 'm',
      metric: 'column_inventory',
      depthMin: zLo,
      depthMax: zHi,
    })!;
    expect(invNeg.data[0]).toBeCloseTo(expectedInvFull, 3);
    expect(invNeg.data[1]).toBeCloseTo(expectedInvShelf, 3);
  });

  it('computes exact OMZ (O2 <= 60) upper/lower depth & thickness, D20 isotherm, and min/max depth', () => {
    const depths = [0, 100, 200, 500, 1000];
    const nz = depths.length;
    const nx = 4;
    // col0: classic OMZ [200, 80, 40, 20, 100] -> crosses 60 at z=150 (down) and z=750 (up), thickness=600
    // col1: well-oxygenated [220, 180, 150, 130, 160] -> no OMZ -> upper/lower NaN, thickness=0
    // col2: dual OMZ [100, 40, 80, 40, 100] ->
    //   [0,100]: 100->40 crosses 60 at 66.6667; [100,200]: 40->80 crosses 60 at 150 (len 83.3333)
    //   [200,500]: 80->40 crosses 60 at 350; [500,1000]: 40->100 crosses 60 at 666.6667 (len 316.6667)
    //   upper = 66.6667, lower = 666.6667, total thickness = 400.0
    // col3: land (all NaN)
    const cols = [
      [200, 80, 40, 20, 100],
      [220, 180, 150, 130, 160],
      [100, 40, 80, 40, 100],
      [NaN, NaN, NaN, NaN, NaN],
    ];
    const o2 = new Float32Array(nz * nx);
    for (let z = 0; z < nz; z++) {
      for (let x = 0; x < nx; x++) {
        o2[z * nx + x] = cols[x][z];
      }
    }

    const upper = computeVerticalDiagnosticField({
      data: o2, shape: [nz, 1, nx], zArray: depths, metric: 'iso_upper_depth', threshold: 60, compare: 'le',
    })!;
    const lower = computeVerticalDiagnosticField({
      data: o2, shape: [nz, 1, nx], zArray: depths, metric: 'iso_lower_depth', threshold: 60, compare: 'le',
    })!;
    const thick = computeVerticalDiagnosticField({
      data: o2, shape: [nz, 1, nx], zArray: depths, metric: 'iso_thickness', threshold: 60, compare: 'le',
    })!;

    expect(upper.data[0]).toBeCloseTo(150, 4);
    expect(lower.data[0]).toBeCloseTo(750, 4);
    expect(thick.data[0]).toBeCloseTo(600, 4);

    expect(Number.isNaN(upper.data[1])).toBe(true);
    expect(Number.isNaN(lower.data[1])).toBe(true);
    expect(thick.data[1]).toBe(0);

    expect(upper.data[2]).toBeCloseTo(200 / 3, 4);
    expect(lower.data[2]).toBeCloseTo(2000 / 3, 4);
    expect(thick.data[2]).toBeCloseTo(400, 4);

    expect(Number.isNaN(upper.data[3])).toBe(true);
    expect(Number.isNaN(lower.data[3])).toBe(true);
    expect(Number.isNaN(thick.data[3])).toBe(true);

    // D20 isotherm check (compare: 'eq' and compare: 'ge')
    const tDepths = [0, 50, 150, 300];
    const temp = new Float32Array([26, 23, 17, 10]); // crosses 20 exactly at z = 100 m
    const d20Eq = computeVerticalDiagnosticField({
      data: temp, shape: [4, 1, 1], zArray: tDepths, metric: 'iso_upper_depth', threshold: 20, compare: 'eq',
    })!;
    expect(d20Eq.data[0]).toBeCloseTo(100, 5);

    const d20GeThick = computeVerticalDiagnosticField({
      data: temp, shape: [4, 1, 1], zArray: tDepths, metric: 'iso_thickness', threshold: 20, compare: 'ge',
    })!;
    expect(d20GeThick.data[0]).toBeCloseTo(100, 5);

    // min_depth & max_depth (OMZ core at 500 m, max at 0 m; clipped [100, 400] -> min at 400 m, max at 100 m)
    const minD = computeVerticalDiagnosticField({
      data: o2, shape: [nz, 1, nx], zArray: depths, metric: 'min_depth',
    })!;
    const maxD = computeVerticalDiagnosticField({
      data: o2, shape: [nz, 1, nx], zArray: depths, metric: 'max_depth',
    })!;
    expect(minD.data[0]).toBe(500);
    expect(maxD.data[0]).toBe(0);

    const minClipped = computeVerticalDiagnosticField({
      data: o2, shape: [nz, 1, nx], zArray: depths, metric: 'min_depth', depthMin: 100, depthMax: 400,
    })!;
    expect(minClipped.data[0]).toBe(400);
  });

  it('computes cos(lat)-weighted Zonal & Meridional means (2D & 3D) with basin masks and antimeridian bboxes', () => {
    // 2D grid: lats = [0, 60] (cos weights = [1.0, 0.5]), lons = [-175, -100, 0, 100, 175]
    const lats = [0, 60];
    const lons = [-175, -100, 0, 100, 175];
    const ny = lats.length;
    const nx = lons.length;
    const grid2d = new Float32Array([
      // lat = 0:
      10, 20, 30, 40, 50,
      // lat = 60:
      40, 50, 60, 70, 80,
    ]);

    // 1) Global Zonal mean (2D)
    const zonal = computeZonalMeridionalMean({
      data: grid2d, shape: [ny, nx], yArray: lats, xArray: lons, axis: 'zonal',
    })!;
    expect(zonal.is3D).toBe(false);
    expect(zonal.shape).toEqual([2]);
    expect(zonal.values[0]).toBeCloseTo(30, 5);
    expect(zonal.stds[0]).toBeCloseTo(Math.sqrt(200), 5); // pop std of [10,20,30,40,50]
    expect(zonal.values[1]).toBeCloseTo(60, 5);

    // 2) Global Meridional mean (2D): at x=0 (vals 10 at 0N w=1, 40 at 60N w=0.5)
    // weighted mean = (10*1 + 40*0.5)/1.5 = 20; weighted var = (1*(10-20)^2 + 0.5*(40-20)^2)/1.5 = 200
    const merid = computeZonalMeridionalMean({
      data: grid2d, shape: [ny, nx], yArray: lats, xArray: lons, axis: 'meridional',
    })!;
    expect(merid.values[0]).toBeCloseTo(20, 5);
    expect(merid.stds[0]).toBeCloseTo(Math.sqrt(200), 5);
    expect(merid.values[4]).toBeCloseTo((50 * 1 + 80 * 0.5) / 1.5, 5);

    // 3) Antimeridian-crossing bbox: lonMin=170, lonMax=-170 -> keeps only lons -175 and +175!
    const meridAnti = computeZonalMeridionalMean({
      data: grid2d,
      shape: [ny, nx],
      yArray: lats,
      xArray: lons,
      axis: 'meridional',
      regionType: 'bbox',
      bbox: { latMin: -10, latMax: 70, lonMin: 170, lonMax: -170 },
    })!;
    expect(meridAnti.values[0]).toBeCloseTo(20, 5); // -175 inside
    expect(Number.isNaN(meridAnti.values[1])).toBe(true); // -100 outside
    expect(Number.isNaN(meridAnti.values[2])).toBe(true); // 0 outside
    expect(Number.isNaN(meridAnti.values[3])).toBe(true); // 100 outside
    expect(meridAnti.values[4]).toBeCloseTo(60, 5); // +175 inside

    // 4) 3D Zonal mean with North Pacific basin mask (basinId = 2)
    const bLats = [25, -25]; // 25N vs 25S
    const bLons = [160, -30]; // 160E (Pacific) vs 30W (Atlantic)
    const depths = [0, 500];
    // [z=0]: [[100, 200], [300, 400]], [z=1]: [[10, 20], [30, 40]]
    const vol3d = new Float32Array([100, 200, 300, 400, 10, 20, 30, 40]);
    const zonalBasin = computeZonalMeridionalMean({
      data: vol3d,
      shape: [2, 2, 2],
      yArray: bLats,
      xArray: bLons,
      zArray: depths,
      axis: 'zonal',
      regionType: 'basin',
      basinId: 2, // North Pacific -> only (25N, 160E) is inside!
    })!;
    expect(zonalBasin.is3D).toBe(true);
    expect(zonalBasin.shape).toEqual([2, 2]);
    expect(zonalBasin.values[0 * 2 + 0]).toBeCloseTo(100, 5); // z=0, 25N
    expect(Number.isNaN(zonalBasin.values[0 * 2 + 1])).toBe(true); // z=0, 25S masked out
    expect(zonalBasin.values[1 * 2 + 0]).toBeCloseTo(10, 5); // z=1, 25N
    expect(Number.isNaN(zonalBasin.values[1 * 2 + 1])).toBe(true); // z=1, 25S masked out
  });

  it('computes cos(lat)-weighted regional depth profile (mean & ±1σ) and Hovmoller matrices accurately', () => {
    // 3D depth profile: depths = [0, 10000] cm -> [0, 100] m
    // lats = [0, 60] (cos weights 1.0, 0.5), lons = [150, 160]
    const lats = [0, 60];
    const lons = [150, 160];
    const zCm = [10000, 0]; // intentionally descending cm -> should normalize to ascending [0, 100] m
    // zIdx=0 (100m): lat0=[5, 5], lat60=[20, 20] -> mean=(5*2 + 20*1)/3=10, std=sqrt((2*25+1*100)/3)=sqrt(50)
    // zIdx=1 (0m):   lat0=[10, 10], lat60=[40, 40] -> mean=20, std=sqrt(200)
    const vol = new Float32Array([
      5, 5, 20, 20,
      10, 10, 40, 40,
    ]);

    const prof = computeLocalRegionDepthProfile({
      data: vol,
      shape: [2, 2, 2],
      zArray: zCm,
      zUnit: 'cm',
      yArray: lats,
      xArray: lons,
      regionType: 'global',
    })!;
    expect(prof.depths).toEqual([0, 100]);
    expect(prof.totalCells).toBe(4);
    expect(prof.validCounts).toEqual([4, 4]);
    expect(prof.values[0]).toBeCloseTo(20, 5);
    expect(prof.stds[0]).toBeCloseTo(Math.sqrt(200), 5);
    expect(prof.values[1]).toBeCloseTo(10, 5);
    expect(prof.stds[1]).toBeCloseTo(Math.sqrt(50), 5);

    // Local Hovmoller (lon_time & lat_time)
    const tArr = [0, 31];
    const tUnit = 'days since 2024-01-01';
    const hovLon = computeLocalHovmoller({
      data: vol,
      shape: [2, 2, 2],
      tArray: tArr,
      tUnit,
      yArray: lats,
      xArray: lons,
      axis: 'lon_time',
    })!;
    expect(hovLon.shape).toEqual([2, 2]);
    expect(hovLon.timeLabels).toEqual(['2024-01', '2024-02']);
    expect(hovLon.spaceCoords).toEqual([150, 160]);
    expect(hovLon.values[0 * 2 + 0]).toBeCloseTo(10, 5); // t=0, lon=150
    expect(hovLon.values[1 * 2 + 1]).toBeCloseTo(20, 5); // t=1, lon=160

    const hovLat = computeLocalHovmoller({
      data: vol,
      shape: [2, 2, 2],
      tArray: tArr,
      tUnit,
      yArray: lats,
      xArray: lons,
      axis: 'lat_time',
    })!;
    expect(hovLat.shape).toEqual([2, 2]);
    expect(hovLat.spaceCoords).toEqual([0, 60]);
    expect(hovLat.values[0 * 2 + 0]).toBeCloseTo(5, 5); // t=0, lat=0
    expect(hovLat.values[0 * 2 + 1]).toBeCloseTo(20, 5); // t=0, lat=60
    expect(hovLat.values[1 * 2 + 0]).toBeCloseTo(10, 5); // t=1, lat=0
    expect(hovLat.values[1 * 2 + 1]).toBeCloseTo(40, 5); // t=1, lat=60
  });

  it('encodes Float32Array (incl. sliced subarray & NaNs & large arrays) and Uint8Array to exact RFC 4648 base64', () => {
    const rawBytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255, 42]);
    expect(encodeUint8Base64(rawBytes)).toBe(Buffer.from(rawBytes).toString('base64'));
    // Test sliced subarray with non-zero byteOffset and remainder 1 / 2 / 0
    for (const end of [4, 5, 6]) {
      const slice = rawBytes.subarray(1, end);
      expect(encodeUint8Base64(slice)).toBe(
        Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('base64')
      );
    }

    const baseF32 = new Float32Array([0, -1.5, 3.1415927, NaN, 1e20, -2.5e-8]);
    const subF32 = baseF32.subarray(1, 5);
    const b64 = encodeFloat32Base64(subF32);
    const decodedBuf = Buffer.from(b64, 'base64');
    const roundTrip = new Float32Array(
      decodedBuf.buffer,
      decodedBuf.byteOffset,
      decodedBuf.byteLength / 4
    );
    expect(roundTrip.length).toBe(subF32.length);
    expect(roundTrip[0]).toBe(subF32[0]);
    expect(roundTrip[1]).toBe(subF32[1]);
    expect(Number.isNaN(roundTrip[2])).toBe(true);
    expect(roundTrip[3]).toBe(subF32[3]);

    // Large array (> 40,000 floats -> 160 KB) must not hit call-stack limits
    const large = new Float32Array(40001);
    for (let i = 0; i < large.length; i++) large[i] = i * 0.25 - 5000;
    const largeB64 = encodeFloat32Base64(large);
    expect(largeB64).toBe(Buffer.from(large.buffer).toString('base64'));
  });
});

describe('Batch 12: Enhanced Temporal Analytics & Layer-Scoped QC (oceanAnalytics.ts)', () => {
  it('computes custom-baseline anomaly accurately (zero baseline mean, exact post-baseline shift)', () => {
    // 20 years monthly (2001..2020 = 240 steps)
    // 2001..2010: seasonal cycle 15 + 5*sin(2*pi*m/12)
    // 2011..2020: seasonal cycle + 2.5 warming shift
    const nYears = 20;
    const nz = nYears * 12;
    const zArr = Array.from({ length: nz }, (_, i) => i);
    const zUnits = 'months since 2001-01-15';
    const data = new Float32Array(nz);
    for (let i = 0; i < nz; i++) {
      const yr = 2001 + Math.floor(i / 12);
      const mo = i % 12;
      const seasonal = 15 + 5 * Math.sin((2 * Math.PI * mo) / 12);
      data[i] = seasonal + (yr >= 2011 ? 2.5 : 0);
    }

    const res = computeTemporalField(data, [nz, 1, 1], zArr, zUnits, 'anomaly', {
      baselineYearStart: 2001,
      baselineYearEnd: 2010,
    })!;
    expect(res.shape).toEqual([nz, 1, 1]);
    for (let i = 0; i < nz; i++) {
      const yr = 2001 + Math.floor(i / 12);
      const expected = yr >= 2011 ? 2.5 : 0;
      expect(res.data[i]).toBeCloseTo(expected, 4);
    }
  });

  it('computes epoch_diff Period B - Period A with exact Welch two-sample t-test & Satterthwaite df', () => {
    // Direct unit check on welchTwoSampleTest against textbook values
    // Group A: n=10, mean=10, var=4; Group B: n=15, mean=13, var=9
    // vA = 0.4, vB = 0.6, se = 1.0, t = 3.0
    // df = (1.0)^2 / (0.16/9 + 0.36/14) = 1 / (0.0177778 + 0.0257143) = 22.9927
    const wt = welchTwoSampleTest(10, 10, 4, 15, 13, 9);
    expect(wt.diff).toBeCloseTo(3, 8);
    expect(wt.tStat).toBeCloseTo(3, 8);
    expect(wt.df).toBeCloseTo(1 / (0.16 / 9 + 0.36 / 14), 6);
    expect(wt.pValue).toBeCloseTo(studentTTwoSidedP(3, wt.df), 12);
    expect(wt.pValue).toBeLessThan(0.01);

    // Spatial 2-pixel epoch_diff (1991-2000 vs 2011-2020, annual steps):
    // pixel 0: strong significant +3.0 jump with low noise (sigMask = 1)
    // pixel 1: tiny +0.1 shift buried in huge ±10 variance (sigMask = 0)
    const years = Array.from({ length: 30 }, (_, i) => 1991 + i); // 1991..2020
    const zArr = years.map((y) => (y - 1991) * 12);
    const zUnits = 'months since 1991-06-15';
    const data = new Float32Array(30 * 2);
    const noisePattern = [-1, 1, -0.5, 0.5, -1.2, 1.2, -0.8, 0.8, -0.3, 0.3];

    for (let i = 0; i < 30; i++) {
      const y = years[i];
      const noise = noisePattern[i % 10];
      // Pixel 0: mean 20 (1991-2000) -> mean 23 (2011-2020), std ~0.85
      data[i * 2 + 0] = (y >= 2011 ? 23 : 20) + noise;
      // Pixel 1: mean 20 (1991-2000) -> mean 20.1 (2011-2020), std ~10.6
      data[i * 2 + 1] = (y >= 2011 ? 20.1 : 20) + noise * 12;
    }

    const res = computeTemporalField(data, [30, 1, 2], zArr, zUnits, 'epoch_diff', {
      epochAStart: 1991,
      epochAEnd: 2000,
      epochBStart: 2011,
      epochBEnd: 2020,
    })!;
    expect(res.shape).toEqual([1, 2]);
    expect(res.data[0]).toBeCloseTo(3.0, 4);
    expect(res.sigMask![0]).toBe(1);
    expect(res.data[1]).toBeCloseTo(0.1, 4);
    expect(res.sigMask![1]).toBe(0);
  });

  it('deseasonalized OLS removes seasonal bias and OLS AR(1) reduces false-positive significance on red noise', () => {
    // 1a) Balanced 5-year (60 months) series with huge ±12°C seasonal cycle and weak +0.5/decade trend:
    // Raw OLS is drowned by seasonal variance (not significant), while deseasonalized OLS removes
    // the seasonal cycle identically (matching anomaly -> trend bit-for-bit; closed-form slope
    // 0.5 * Var(year) / (Var(year) + Var(month/12)) = 0.5 * 2 / (2 + 143/1728) ≈ 0.480134).
    const nzBal = 60;
    const zBal = Array.from({ length: nzBal }, (_, i) => i);
    const uBal = 'months since 2020-01-15';
    const dBal = new Float32Array(nzBal);
    for (let i = 0; i < nzBal; i++) {
      const mo = i % 12;
      const tYr = i / 12;
      dBal[i] = 15 - 12 * Math.cos((2 * Math.PI * mo) / 12) + 0.05 * tYr;
    }
    const rawBal = computeTemporalField(dBal, [nzBal, 1, 1], zBal, uBal, 'trend', {
      deseasonalize: false,
      trendMethod: 'ols',
    })!;
    const desBal = computeTemporalField(dBal, [nzBal, 1, 1], zBal, uBal, 'trend', {
      deseasonalize: true,
      trendMethod: 'ols',
    })!;
    const anomBal = computeTemporalField(dBal, [nzBal, 1, 1], zBal, uBal, 'anomaly')!;
    const trendOfAnom = computeTemporalField(anomBal.data, [nzBal, 1, 1], zBal, uBal, 'trend')!;
    expect(rawBal.sigMask![0]).toBe(0);
    // Exact Frisch-Waugh-Lovell per-month demeaning of both y and t recovers unbiased 0.5/decade
    // (eliminating the ~4% attenuation bias of naive two-step trendOfAnom)
    expect(desBal.data[0]).toBeCloseTo(0.5, 4);
    expect(Math.abs(desBal.data[0] - 0.5)).toBeLessThan(Math.abs(trendOfAnom.data[0] - 0.5));
    expect(desBal.sigMask![0]).toBe(1);

    // 1b) Unbalanced 4.5-year (54 months, ends in summer) series: raw OLS suffers >150% slope bias
    // (+0.76/decade error) and loses significance; deseasonalized OLS removes the bias & recovers significance.
    const nzSeas = 54;
    const zSeas = Array.from({ length: nzSeas }, (_, i) => i);
    const uSeas = 'months since 2020-01-15';
    const dSeas = new Float32Array(nzSeas);
    for (let i = 0; i < nzSeas; i++) {
      const mo = i % 12;
      const tYr = i / 12;
      dSeas[i] = 15 - 12 * Math.cos((2 * Math.PI * mo) / 12) + 0.05 * tYr;
    }
    const rawTrend = computeTemporalField(dSeas, [nzSeas, 1, 1], zSeas, uSeas, 'trend', {
      deseasonalize: false,
      trendMethod: 'ols',
    })!;
    const desTrend = computeTemporalField(dSeas, [nzSeas, 1, 1], zSeas, uSeas, 'trend', {
      deseasonalize: true,
      trendMethod: 'ols',
    })!;
    expect(Math.abs(rawTrend.data[0] - 0.5)).toBeGreaterThan(0.5);
    expect(rawTrend.sigMask![0]).toBe(0);
    expect(Math.abs(desTrend.data[0] - 0.5)).toBeLessThan(0.05);
    expect(desTrend.sigMask![0]).toBe(1);

    // 2) AR(1) red-noise Monte Carlo: 200 synthetic zero-trend AR(1) series with phi = 0.85, n = 120.
    // Naive OLS has a massive false-positive rate (> 40% at alpha=0.05); OLS+AR(1) drastically cuts it!
    const nSeries = 200;
    const nSteps = 120;
    const phi = 0.85;
    const rng = makeRng(20261228);
    const gauss = makeGaussian(rng);
    const zRed = Array.from({ length: nSteps }, (_, i) => i);
    const uRed = 'months since 2010-01-15';
    const redCube = new Float32Array(nSteps * nSeries);

    for (let px = 0; px < nSeries; px++) {
      let x = gauss();
      for (let t = 0; t < nSteps; t++) {
        x = phi * x + Math.sqrt(1 - phi * phi) * gauss();
        redCube[t * nSeries + px] = x;
      }
    }

    const olsRed = computeTemporalField(redCube, [nSteps, 1, nSeries], zRed, uRed, 'trend', {
      trendMethod: 'ols',
    })!;
    const ar1Red = computeTemporalField(redCube, [nSteps, 1, nSeries], zRed, uRed, 'trend', {
      trendMethod: 'ols_ar1',
    })!;

    let olsFP = 0;
    let ar1FP = 0;
    for (let px = 0; px < nSeries; px++) {
      // Slopes must match identically (only SE/df/p-value changes)
      expect(ar1Red.data[px]).toBeCloseTo(olsRed.data[px], 4);
      olsFP += olsRed.sigMask![px];
      ar1FP += ar1Red.sigMask![px];
    }
    expect(olsFP).toBeGreaterThan(70); // Naive OLS severely over-rejects (> 35% vs nominal 5%)
    expect(ar1FP).toBeLessThan(olsFP * 0.45); // AR(1) effective DOF cuts false positives dramatically
    expect(ar1FP).toBeLessThan(35);

    // White-noise / zero autocorrelation check: computeOLSAR1 matches computeOLS when r1 <= 0
    const xs = Array.from({ length: 20 }, (_, i) => i);
    const ysAlt = xs.map((x, i) => 0.2 * x + (i % 2 === 0 ? 1 : -1)); // negative lag-1 residual autocorr
    const trOls = computeOLS(xs, ysAlt)!;
    const trAr1 = computeOLSAR1(xs, ysAlt)!;
    expect(trAr1.r1).toBeLessThan(0);
    expect(trAr1.nEff).toBe(20);
    expect(trAr1.pValue).toBeCloseTo(trOls.pValue, 10);
  });

  it('Theil-Sen + tie-corrected Mann-Kendall resists severe outliers where OLS fails', () => {
    // True linear trend: +2.0 / decade (+0.2 / yr) over 25 years, corrupted by 2 massive endpoint outliers!
    const n = 25;
    const xs = Array.from({ length: n }, (_, i) => 2000 + i);
    const zArr = xs.map((y) => (y - 2000) * 12);
    const zUnits = 'months since 2000-06-15';
    const data = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      data[i] = 10 + 0.2 * i;
    }
    // Corrupt last two points with massive negative sensor glitches (-500)
    data[n - 1] = -500;
    data[n - 2] = -500;

    const ols = computeTemporalField(data, [n, 1, 1], zArr, zUnits, 'trend', {
      trendMethod: 'ols',
    })!;
    const ts = computeTemporalField(data, [n, 1, 1], zArr, zUnits, 'trend', {
      trendMethod: 'theil_sen',
    })!;

    // OLS gets completely flipped negative by the 2 glitches, whereas Theil-Sen stays near +2.0/decade!
    expect(ols.data[0]).toBeLessThan(-50);
    expect(ts.data[0]).toBeCloseTo(2.0, 2);
    expect(ts.sigMask![0]).toBe(1);

    // Exact tie-corrected Mann-Kendall verification against closed-form formula:
    // ys = [1, 1, 2, 2, 2, 5] -> S = 11, Var(S) = (510 - 18 - 66)/18 = 426/18, Z = 10/sqrt(426/18)
    const mk = computeTheilSenMK([0, 1, 2, 3, 4, 5], [1, 1, 2, 2, 2, 5])!;
    expect(mk.sStat).toBe(11);
    expect(mk.varS).toBeCloseTo(426 / 18, 10);
    expect(mk.zMk).toBeCloseTo(10 / Math.sqrt(426 / 18), 10);
    expect(mk.pValue).toBeCloseTo(normalTwoSidedP(Math.abs(mk.zMk)), 10);
    expect(mk.pValue).toBeLessThan(0.05);

    // Verify quickselect median matches exact sort on random & heavily tied series
    const rng = makeRng(42);
    const tx = Array.from({ length: 18 }, (_, i) => i * 0.5);
    const ty = Array.from({ length: 18 }, (_, i) => Math.round(i * 0.3 + rng() * 3));
    const res = computeTheilSenMK(tx, ty)!;
    const bruteSlopes: number[] = [];
    for (let i = 0; i < tx.length - 1; i++) {
      for (let j = i + 1; j < tx.length; j++) {
        bruteSlopes.push((ty[j] - ty[i]) / (tx[j] - tx[i]));
      }
    }
    bruteSlopes.sort((a, b) => a - b);
    const m = bruteSlopes.length;
    const expectedMed =
      m % 2 === 1 ? bruteSlopes[(m - 1) / 2] : 0.5 * (bruteSlopes[m / 2 - 1] + bruteSlopes[m / 2]);
    expect(res.slope).toBeCloseTo(expectedMed, 12);
  });

  it('computes layer-scoped QC stats without mixing surface & deep layers and locates top-25 extreme outliers', () => {
    // 3D ocean temperature volume [nz=2, ny=10, nx=10]:
    // Layer 0 (surface, 0 m): ~25°C ± 0.5°C, with 1 severe outlier at (iy=3, ix=7) = 60°C
    // Layer 1 (abyssal, 3000 m): ~2°C ± 0.1°C, with 30 severe outliers (+10..+39°C) to verify top-25 cap
    const nz = 2;
    const ny = 10;
    const nx = 10;
    const stride = ny * nx;
    const zArr = [0, 3000];
    const yArr = Array.from({ length: ny }, (_, y) => -45 + y * 10);
    const xArr = Array.from({ length: nx }, (_, x) => 100 + x * 5);
    const vol = new Float32Array(nz * stride);

    // Fill surface layer (~25°C)
    for (let i = 0; i < stride; i++) {
      vol[i] = 25 + ((i % 5) - 2) * 0.1;
    }
    const surfSpikeIdx = 3 * nx + 7;
    vol[surfSpikeIdx] = 60;

    // Fill abyssal layer (~2°C) with 30 extreme outliers out of 100? Let's make layer 1 larger or clean:
    // Actually 30 outliers out of 100 shifts std! Let's verify cap on a separate 1000-cell layer so z>4 holds for >25 spikes.
    for (let i = 0; i < stride; i++) {
      vol[stride + i] = 2 + ((i % 5) - 2) * 0.05;
    }
    vol[stride + 2 * nx + 4] = -15;

    // 1) current_layer = 0 (surface): mean ~25.35, NEVER contaminated by 2°C abyssal layer!
    const qcSurf = computeQCStatsScoped({
      arr: vol,
      shape: [nz, ny, nx],
      yArray: yArr,
      xArray: xArr,
      zArray: zArr,
      scope: 'current_layer',
      layerIdx: 0,
    })!;
    expect(qcSurf.scope).toBe('current_layer');
    expect(qcSurf.layerIdx).toBe(0);
    expect(qcSurf.totalCount).toBe(stride);
    expect(qcSurf.min).toBeGreaterThan(24); // Abyssal 2°C & -15°C must NOT leak into surface stats!
    expect(qcSurf.outliers.length).toBe(1);
    expect(qcSurf.outliers[0].lat).toBe(yArr[3]);
    expect(qcSurf.outliers[0].lon).toBe(xArr[7]);
    expect(qcSurf.outliers[0].depth).toBe(0);
    expect(qcSurf.outliers[0].depthIdx).toBe(0);
    expect(qcSurf.outliers[0].value).toBe(60);
    expect(qcSurf.outliers[0].flatIndex).toBe(surfSpikeIdx);
    expect(qcSurf.outliers[0].zScore).toBeGreaterThan(4);

    // 2) current_layer = 1 (abyssal): mean ~1.83, catches the -15°C spike at (iy=2, ix=4, depth=3000)
    const qcDeep = computeQCStatsScoped({
      arr: vol,
      shape: [nz, ny, nx],
      yArray: yArr,
      xArray: xArr,
      zArray: zArr,
      scope: 'current_layer',
      layerIdx: 1,
    })!;
    expect(qcDeep.max).toBeLessThan(3); // Surface 25°C & 60°C must NOT leak into abyssal stats!
    expect(qcDeep.outliers.length).toBe(1);
    expect(qcDeep.outliers[0].lat).toBe(yArr[2]);
    expect(qcDeep.outliers[0].lon).toBe(xArr[4]);
    expect(qcDeep.outliers[0].depth).toBe(3000);
    expect(qcDeep.outliers[0].depthIdx).toBe(1);
    expect(qcDeep.outliers[0].flatIndex).toBe(stride + 2 * nx + 4);
    expect(qcDeep.outliers[0].zScore).toBeLessThan(-4);

    // 3) full_3d spans both layers (totalCount = 200)
    const qcFull = computeQCStatsScoped({
      arr: vol,
      shape: [nz, ny, nx],
      yArray: yArr,
      xArray: xArr,
      zArray: zArr,
      scope: 'full_3d',
    })!;
    expect(qcFull.scope).toBe('full_3d');
    expect(qcFull.totalCount).toBe(2 * stride);
    expect(qcFull.min).toBe(-15);
    expect(qcFull.max).toBe(60);

    // 4) Top-25 cap & descending |zScore| ordering on a 2000-cell field with 40 extreme outliers
    const bigField = new Float32Array(2000).fill(10);
    for (let k = 0; k < 40; k++) {
      bigField[k * 50] = 10 + (k + 1) * 100; // 110, 210, ..., 4010
    }
    const qcCap = computeQCStatsScoped({
      arr: bigField,
      shape: [40, 50],
      scope: 'current_layer',
    })!;
    expect(qcCap.outlierCount).toBeGreaterThan(25);
    expect(qcCap.outliers.length).toBe(25);
    expect(qcCap.outliers[0].value).toBe(4010);
    for (let i = 1; i < qcCap.outliers.length; i++) {
      expect(Math.abs(qcCap.outliers[i - 1].zScore)).toBeGreaterThanOrEqual(
        Math.abs(qcCap.outliers[i].zScore)
      );
    }
  });
});

describe('Batch 12: PlotStore & resetState transitions', () => {
  beforeEach(() => {
    usePlotStore.setState({
      oceanPanelTab: 'basins',
      temporalMode: 'raw',
      boxDrawMode: false,
      showSignificanceStippling: true,
      qcOutlierMarkers: [],
      selectTS: false,
      selectProfile: false,
      transectMode: false,
      showOceanPanel: false,
    });
  });

  it('supports new PlotStore states, tabs, temporal modes, and mutual-exclusion picking hygiene', () => {
    const store = usePlotStore.getState();
    expect(store.oceanPanelTab).toBe('basins');
    expect(store.boxDrawMode).toBe(false);
    expect(store.showSignificanceStippling).toBe(true);
    expect(store.qcOutlierMarkers).toEqual([]);

    store.setOceanPanelTab('vertical');
    expect(usePlotStore.getState().oceanPanelTab).toBe('vertical');
    store.setOceanPanelTab('box'); // backward-compatible tab union
    expect(usePlotStore.getState().oceanPanelTab).toBe('box');

    for (const mode of [
      'epoch_diff',
      'vertical_mean',
      'column_inventory',
      'iso_depth',
      'iso_thickness',
    ] as const) {
      usePlotStore.getState().setTemporalMode(mode);
      expect(usePlotStore.getState().temporalMode).toBe(mode);
    }

    // Enabling boxDrawMode turns off competing canvas picking modes
    usePlotStore.getState().setSelectTS(true);
    expect(usePlotStore.getState().selectTS).toBe(true);
    usePlotStore.getState().setBoxDrawMode(true);
    expect(usePlotStore.getState().boxDrawMode).toBe(true);
    expect(usePlotStore.getState().selectTS).toBe(false);
    expect(usePlotStore.getState().selectProfile).toBe(false);
    expect(usePlotStore.getState().transectMode).toBe(false);

    // Enabling selectProfile clears boxDrawMode
    usePlotStore.getState().setSelectProfile(true);
    expect(usePlotStore.getState().boxDrawMode).toBe(false);

    // Stippling toggle & QC outlier markers
    usePlotStore.getState().setShowSignificanceStippling(false);
    expect(usePlotStore.getState().showSignificanceStippling).toBe(false);

    const markers = [
      { id: 'qc-1', lat: 20, lon: 150, depth: 50, value: 99.5, zScore: 8.2 },
    ];
    usePlotStore.getState().setQcOutlierMarkers(markers);
    expect(usePlotStore.getState().qcOutlierMarkers).toEqual(markers);
  });

  it('performFullReset restores boxDrawMode, qcOutlierMarkers, and showSignificanceStippling; prepareCleanToolMode clears boxDrawMode for competing tools', () => {
    usePlotStore.setState({
      showOceanPanel: true,
      oceanPanelTab: 'vertical',
      temporalMode: 'epoch_diff',
      temporalSigMask: new Uint8Array([1, 0, 1]),
      boxDrawMode: true,
      showSignificanceStippling: false,
      qcOutlierMarkers: [{ id: 'o1', lat: 10, lon: 120, value: 88, zScore: 6.4 }],
    });

    // Switching to competing tool mode clears boxDrawMode & hides ocean panel
    prepareCleanToolMode('series');
    expect(usePlotStore.getState().boxDrawMode).toBe(false);
    expect(usePlotStore.getState().showOceanPanel).toBe(false);

    // Re-enable states and verify performFullReset clears everything cleanly
    usePlotStore.setState({
      showOceanPanel: true,
      oceanPanelTab: 'qc',
      temporalMode: 'iso_thickness',
      boxDrawMode: true,
      showSignificanceStippling: false,
      qcOutlierMarkers: [{ id: 'o2', lat: -15, lon: -140, depth: 200, value: -42, zScore: -7.1 }],
    });

    performFullReset();

    const p = usePlotStore.getState();
    expect(p.boxDrawMode).toBe(false);
    expect(p.qcOutlierMarkers).toEqual([]);
    expect(p.focusLonLat).toBeNull();
    expect(p.showSignificanceStippling).toBe(true);
    expect(p.oceanPanelTab).toBe('basins');
    expect(p.temporalMode).toBe('raw');
    expect(p.temporalSigMask).toBeNull();
  });
});

describe('Audit Fixes: CF Calendar, Longitude Boxes, FWL DOF, Guards, Coarsened Grids & Persistence', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it('P1-1: decodes 360_day (165-yr zero drift), noleap, all_leap, julian, days since 1-1-1, and float32 near-integers', () => {
    // 1) 360_day over 165 years (1850..2015): 165 * 360 = 59400 days -> exact 2015-01-01, zero drift
    const d360 = decodeCFTime([0, 30, 59400], 'days since 1850-01-01', '360_day')!;
    expect(d360[0]).toMatchObject({ year: 1850, month: 1, day: 1, label: '1850-01' });
    expect(d360[1]).toMatchObject({ year: 1850, month: 2, day: 1, label: '1850-02' });
    expect(d360[2]).toMatchObject({ year: 2015, month: 1, day: 1, label: '2015-01' });

    // 2) noleap / 365_day 40-day check across Feb in leap year 2000 (Feb has 28 days, NOT 29!)
    const dNl = decodeCFTime([0, 40], 'days since 2000-02-01', 'noleap')!;
    expect(dNl[0]).toMatchObject({ year: 2000, month: 2, day: 1 });
    expect(dNl[1]).toMatchObject({ year: 2000, month: 3, day: 13, label: '2000-03' });

    // 3) all_leap / 366_day: non-leap year 2001 still has Feb 29 (day 59) and 366 days/year
    const dAllLeap = decodeCFTime([59, 60, 366], 'days since 2001-01-01', 'all_leap')!;
    expect(dAllLeap[0]).toMatchObject({ year: 2001, month: 2, day: 29 });
    expect(dAllLeap[1]).toMatchObject({ year: 2001, month: 3, day: 1 });
    expect(dAllLeap[2]).toMatchObject({ year: 2002, month: 1, day: 1 });

    // 4) julian: century year 1900 IS a leap year (Feb 29 exists!)
    const dJul = decodeCFTime([59, 60], 'days since 1900-01-01', 'julian')!;
    expect(dJul[0]).toMatchObject({ year: 1900, month: 2, day: 29 });
    expect(dJul[1]).toMatchObject({ year: 1900, month: 3, day: 1 });

    // 5) days since 1-1-1: must NOT trigger JS Date.UTC(1) -> 1901 bug!
    const dY1 = decodeCFTime([0, 365, 738885], 'days since 1-1-1', 'standard')!;
    expect(dY1[0]).toMatchObject({ year: 1, month: 1, day: 1, label: '0001-01' });
    expect(dY1[1]).toMatchObject({ year: 2, month: 1, day: 1, label: '0002-01' });
    expect(dY1[2]).toMatchObject({ year: 2024, month: 1, day: 1, label: '2024-01' });

    // 6) Float32 rounding edge: 11.999999 months or days snaps cleanly to 12, while 86399s stays 23:59:59
    const dF32Mo = decodeCFTime([0, 11.999999], 'months since 2020-01-15')!;
    expect(dF32Mo[1]).toMatchObject({ year: 2021, month: 1, label: '2021-01' });

    const dF32Day = decodeCFTime([11.999999], 'days since 2020-01-01')!;
    expect(dF32Day[0]).toMatchObject({ year: 2020, month: 1, day: 13 });

    const dSec = decodeCFTime([86399], 'seconds since 2020-01-01 00:00:00')!;
    expect(dSec[0]).toMatchObject({ year: 2020, month: 1, day: 1 });

    // 7) getTimeCalendarFromMeta extracts calendar from variableInfo, dimMeta map, and multiFileInfo
    expect(
      getTimeCalendarFromMeta(
        {
          name: 'o2',
          dims: [
            { name: 'time', units: 'days since 1850-01-01', calendar: '360_day' },
            { name: 'lat', units: 'degrees_north', calendar: null },
          ],
        },
        'time'
      )
    ).toBe('360_day');
    expect(getTimeCalendarFromMeta({ time: { calendar: 'noleap' } }, 'time')).toBe('noleap');
    expect(getTimeCalendarFromMeta({ timeCalendar: 'all_leap' })).toBe('all_leap');
  });

  it('P1-5: isLonInBox & region masks handle 350..10, 170..-170, 0..360, -180..180, and mixed conventions accurately', () => {
    // Prime-meridian crossing box 350..10 (0..360 convention)
    expect(isLonInBox(355, 350, 10)).toBe(true);
    expect(isLonInBox(0, 350, 10)).toBe(true);
    expect(isLonInBox(-5, 350, 10)).toBe(true);
    expect(isLonInBox(10, 350, 10)).toBe(true);
    expect(isLonInBox(180, 350, 10)).toBe(false);
    expect(isLonInBox(20, 350, 10)).toBe(false);

    // Antimeridian crossing box 170..-170
    expect(isLonInBox(175, 170, -170)).toBe(true);
    expect(isLonInBox(180, 170, -170)).toBe(true);
    expect(isLonInBox(-180, 170, -170)).toBe(true);
    expect(isLonInBox(-175, 170, -170)).toBe(true);
    expect(isLonInBox(185, 170, -170)).toBe(true);
    expect(isLonInBox(0, 170, -170)).toBe(false);

    // Full-globe boxes (0..360 and -180..180)
    for (const lon of [-180, -90, 0, 90, 180, 270, 359]) {
      expect(isLonInBox(lon, 0, 360)).toBe(true);
      expect(isLonInBox(lon, -180, 180)).toBe(true);
    }

    // buildRegionMask2D & computeLocalBoxStats honor prime-meridian 350..10 on -180..180 grid
    const lats = [0];
    const lons = [-170, -5, 0, 5, 170];
    const mask = buildRegionMask2D(lats, lons, {
      regionType: 'bbox',
      bbox: { latMin: -10, latMax: 10, lonMin: 350, lonMax: 10 },
    });
    expect(Array.from(mask)).toEqual([0, 1, 1, 1, 0]);

    const box = computeLocalBoxStats({
      data: new Float32Array([100, 10, 20, 30, 100]),
      shape: [1, 5],
      rawYArray: lats,
      xArray: lons,
      latMin: -10,
      latMax: 10,
      lonMin: 350,
      lonMax: 10,
    });
    expect(box.validCount).toBe(3);
    expect(box.mean).toBeCloseTo(20, 5);
  });

  it('P1-2 & P0-7: FWL deseasonalized OLS & AR(1) deduct df = n - K - 1, enforce n >= 24, clip r1 <= 0.95, and cap local Theil-Sen at <= 160 steps', () => {
    // 1) Guard: deseasonalize on 12-month dataset throws explicit error instead of silent all-NaN
    const d12 = new Float32Array(12).fill(20);
    const z12 = Array.from({ length: 12 }, (_, i) => i);
    expect(() =>
      computeTemporalField(d12, [12, 1, 1], z12, 'months since 2020-01-15', 'trend', {
        deseasonalize: true,
        trendMethod: 'ols',
      })
    ).toThrow(/24/);

    // 2) Exact FWL df = n - K - 1 test on n = 24, K = 12 (true df = 11 vs buggy df = 22):
    // In 2-year monthly data, each month m has 2 points at t0 = m/12 and t1 = 1 + m/12.
    // FWL demeaning gives x_tilde = -0.5 (yr 0) and +0.5 (yr 1) -> Sxx = 24 * 0.25 = 6.0.
    // With alternating month residual noise e_m = (-1)^m * A (year 0: -e_m, year 1: +e_m -> sum = 0),
    // slope = trueSlope, SSE = 24 * (A/2)^2? Let's compute directly:
    // y(yr=0, m) = seas[m] - 0.5*slope - (-1)^m * d; y(yr=1, m) = seas[m] + 0.5*slope + (-1)^m * d
    // => y_tilde = (+/-)(0.5*slope + (-1)^m * d), sxy = 6*slope, slope_hat = slope,
    // residual r = +/- (-1)^m * d -> SSE = 24 * d^2!
    // Under buggy df = 22: SE_buggy = sqrt((24*d^2)/(22*6)) = sqrt(4/22)*d, t_buggy = slope / SE_buggy.
    // Under exact df = 11: SE_exact = sqrt((24*d^2)/(11*6)) = sqrt(4/11)*d = sqrt(2)*SE_buggy, t_exact = t_buggy / sqrt(2).
    // Pick slope = 1.0, d such that t_buggy = 2.55 (p(2.55, 22) = 0.018 < 0.05) => t_exact = 1.803 (p(1.803, 11) = 0.099 > 0.05)!
    const n24 = 24;
    const z24 = Array.from({ length: n24 }, (_, i) => i);
    const slopeTrue = 1.0;
    const dNoise = slopeTrue / (2.55 * Math.sqrt(4 / 22));
    const d24 = new Float32Array(n24 * 2); // px0: borderline (sig under df=22, NOT sig under df=11); px1: strong (sig under df=11)
    for (let i = 0; i < n24; i++) {
      const yr = Math.floor(i / 12);
      const mo = i % 12;
      const signYr = yr === 0 ? -1 : 1;
      const seas = 15 + 8 * Math.sin((2 * Math.PI * mo) / 12);
      const alt = mo % 2 === 0 ? 1 : -1;
      d24[i * 2 + 0] = seas + signYr * (0.5 * slopeTrue + alt * dNoise);
      d24[i * 2 + 1] = seas + signYr * (0.5 * slopeTrue + alt * (dNoise * 0.5)); // t_exact = 3.61 (p = 0.004 < 0.05)
    }
    const fwlOls = computeTemporalField(d24, [n24, 1, 2], z24, 'months since 2020-01-15', 'trend', {
      deseasonalize: true,
      trendMethod: 'ols',
    })!;
    expect(fwlOls.data[0]).toBeCloseTo(10.0, 3);
    expect(fwlOls.sigMask![0]).toBe(0); // Would wrongly be 1 if df were n - 2 = 22!
    expect(fwlOls.sigMask![1]).toBe(1);

    const fwlAr1 = computeTemporalField(d24, [n24, 1, 2], z24, 'months since 2020-01-15', 'trend', {
      deseasonalize: true,
      trendMethod: 'ols_ar1',
    })!;
    expect(fwlAr1.data[0]).toBeCloseTo(10.0, 3);
    expect(fwlAr1.sigMask![0]).toBe(0);
    expect(fwlAr1.sigMask![1]).toBe(1);

    // 3) AR(1) r1 clip unified at 0.95 & numParams deduction
    const nLong = 200;
    const xLong = Array.from({ length: nLong }, (_, i) => i);
    // Smooth sinusoidal residual has lag-1 autocorrelation > 0.995
    const ySmooth = xLong.map((x) => 10 + Math.sin((2 * Math.PI * x) / nLong) * 50);
    const ar1Clipped = computeOLSAR1(xLong, ySmooth)!;
    expect(ar1Clipped.r1).toBeCloseTo(0.95, 6);
    expect(ar1Clipped.r1).toBeLessThanOrEqual(0.95);
    const ar1WithK = computeOLSAR1(xLong, ySmooth.map((_, i) => i * 0.1 + (i % 2 === 0 ? 1 : -1)), 13)!;
    expect(ar1WithK.dfEff).toBeCloseTo(nLong - 13, 6);

    // 4) P0-7: Local Theil-Sen freeze guard caps synchronous time steps at <= 160 & reports effectiveSampledCount
    const nzLong = 360;
    const zLong = Array.from({ length: nzLong }, (_, i) => i);
    const dLong = new Float32Array(nzLong);
    for (let i = 0; i < nzLong; i++) {
      dLong[i] = 10 + 0.02 * i + 2 * Math.sin((2 * Math.PI * (i % 12)) / 12); // +0.24/yr = +2.4/decade
    }
    const tsLong = computeTemporalField(dLong, [nzLong, 1, 1], zLong, 'months since 1990-01-15', 'trend', {
      trendMethod: 'theil_sen',
      deseasonalize: true,
    })!;
    expect(tsLong.effectiveSampledCount).toBeLessThanOrEqual(160);
    expect(tsLong.effectiveSampledCount).toBe(160);
    expect(tsLong.data[0]).toBeCloseTo(2.4, 2);
    expect(tsLong.sigMask![0]).toBe(1);
  });

  it('P1-8 & P2-3: supports local anomaly target year range, guards empty baseline/epochs, and flags epoch overlap', () => {
    const nz = 120; // 10 years: 2011..2020
    const zArr = Array.from({ length: nz }, (_, i) => i);
    const u = 'months since 2011-01-15';
    const data = new Float32Array(nz);
    for (let i = 0; i < nz; i++) {
      const yr = 2011 + Math.floor(i / 12);
      data[i] = 10 + 3 * Math.cos((2 * Math.PI * (i % 12)) / 12) + (yr >= 2016 ? 1.5 : 0);
    }

    // Target year range sub-selects 2018..2020 (36 steps) relative to 2011..2015 baseline
    const anomSub = computeTemporalField(data, [nz, 1, 1], zArr, u, 'anomaly', {
      baselineYearStart: 2011,
      baselineYearEnd: 2015,
      targetYearStart: 2018,
      targetYearEnd: 2020,
    })!;
    expect(anomSub.shape).toEqual([36, 1, 1]);
    expect(anomSub.selectedTimeIndices).toHaveLength(36);
    for (let i = 0; i < 36; i++) {
      expect(anomSub.data[i]).toBeCloseTo(1.5, 4);
    }

    // Empty baseline & empty target throw explicit descriptive errors (never silent all-NaN)
    expect(() =>
      computeTemporalField(data, [nz, 1, 1], zArr, u, 'anomaly', {
        baselineYearStart: 1950,
        baselineYearEnd: 1960,
      })
    ).toThrow(/Baseline period/);
    expect(() =>
      computeTemporalField(data, [nz, 1, 1], zArr, u, 'anomaly', {
        baselineYearStart: 2011,
        baselineYearEnd: 2015,
        targetYearStart: 2050,
        targetYearEnd: 2060,
      })
    ).toThrow(/Target period/);

    // Epoch diff: < 2 steps throws; overlapping epochs flag overlapWarning=true; disjoint flag false
    expect(() =>
      computeTemporalField(data, [nz, 1, 1], zArr, u, 'epoch_diff', {
        epochAStart: 1980,
        epochAEnd: 1990,
        epochBStart: 2016,
        epochBEnd: 2020,
      })
    ).toThrow(/at least 2/);

    const epOverlap = computeTemporalField(data, [nz, 1, 1], zArr, u, 'epoch_diff', {
      epochAStart: 2011,
      epochAEnd: 2017,
      epochBStart: 2015,
      epochBEnd: 2020,
    })!;
    expect(epOverlap.overlapWarning).toBe(true);
    expect(epOverlap.notice).toMatch(/overlap/i);

    const epDisjoint = computeTemporalField(data, [nz, 1, 1], zArr, u, 'epoch_diff', {
      epochAStart: 2011,
      epochAEnd: 2015,
      epochBStart: 2016,
      epochBEnd: 2020,
    })!;
    expect(epDisjoint.overlapWarning).toBe(false);
    expect(epDisjoint.data[0]).toBeCloseTo(1.5, 4);
  });

  it('P1-10, P2-11 & P3: normalizes descriptive/hPa/cm/negative depths, subsamples coarsened coords, and weights non-uniform dlat', () => {
    // 1) Extended depth units (cm, dm, mm, km, dbar, hPa, Pa, descriptive CF strings) & negative-down
    expect(depthUnitToMetersFactor('dm')).toBe(0.1);
    expect(depthUnitToMetersFactor('hPa')).toBe(0.01);
    expect(depthUnitToMetersFactor('hectopascals')).toBe(0.01);
    expect(depthUnitToMetersFactor('Pa')).toBe(1e-4);
    expect(depthUnitToMetersFactor('pressure in hPa')).toBe(0.01);
    expect(depthUnitToMetersFactor('centimeters below sea surface')).toBe(0.01);
    expect(depthUnitToMetersFactor('decibars (dbar)')).toBe(1);

    const normNegCm = normalizeDepthAxis([-50000, -10000, 0], 'centimeters below sea surface');
    expect(normNegCm.wasNegativeDownward).toBe(true);
    expect(Array.from(normNegCm.depthsM)).toEqual([0, 100, 500]);
    expect(Array.from(normNegCm.origIndices)).toEqual([2, 1, 0]);

    // 2) P1-10: Coarsened 3D cube (shape [3, 2, 2], full coords length [5, 4, 4]) spans full domain
    const fullZ = [0, 100, 200, 300, 400]; // coarsened nz=3 -> alignedZ = [0, 200, 400]
    expect(Array.from(alignCoordToLength(fullZ, 3))).toEqual([0, 200, 400]);

    const coarseData = new Float32Array([
      // z=0 (0 m): value 10
      10, 10, 10, 10,
      // z=1 (200 m): value 10
      10, 10, 10, 10,
      // z=2 (400 m): value 10
      10, 10, 10, 10,
    ]);
    // Column inventory of constant 10 over 0..400 m MUST be 4000 (not 2000 from reading fullZ[0..2]=[0,100,200]!)
    const coarseInv = computeVerticalDiagnosticField({
      data: coarseData,
      shape: [3, 2, 2],
      zArray: fullZ,
      zUnit: 'm',
      metric: 'column_inventory',
    })!;
    expect(coarseInv.data[0]).toBeCloseTo(4000, 4);

    // Coarsened spatial coords in computeZonalMeridionalMean
    const fullLats = [-60, -20, 20, 60];
    const fullLons = [100, 120, 140, 160];
    const zmCoarse = computeZonalMeridionalMean({
      data: coarseData,
      shape: [3, 2, 2],
      zArray: fullZ,
      yArray: fullLats,
      xArray: fullLons,
      axis: 'zonal',
    })!;
    expect(zmCoarse.coords).toEqual([-60, 60]);
    expect(zmCoarse.zCoords).toEqual([0, 200, 400]);

    // 3) P2-11: Non-uniform latitude grid multiplies cos(lat) by midpoint-edge |dLat|
    const mercLats = [0, 58, 59, 60, 61, 62];
    const weights = computeLatAreaWeights(mercLats);
    expect(weights[0]).toBeCloseTo(58 * Math.cos(0), 5);
    expect(weights[2]).toBeCloseTo(1 * Math.cos((59 * Math.PI) / 180), 5);

    const ny = mercLats.length;
    const nx = 2;
    const mercField = new Float32Array(ny * nx);
    for (let x = 0; x < nx; x++) mercField[0 * nx + x] = 100; // wide equatorial band = 100, dense 60N rows = 0
    const meridMerc = computeZonalMeridionalMean({
      data: mercField,
      shape: [ny, nx],
      yArray: mercLats,
      xArray: [150, 160],
      axis: 'meridional',
    })!;
    // Without |dlat| weighting, value was 1/(1 + 5*0.5) * 100 = 28.6; with |dlat| it is > 70!
    expect(meridMerc.values[0]).toBeGreaterThan(70);

    const profMerc = computeLocalRegionDepthProfile({
      data: mercField,
      shape: [1, ny, nx],
      zArray: [0],
      yArray: mercLats,
      xArray: [150, 160],
    })!;
    expect(profMerc.values[0]).toBeGreaterThan(70);

    const hovMerc = computeLocalHovmoller({
      data: mercField,
      shape: [1, ny, nx],
      tArray: [0],
      tUnit: 'days since 1850-01-01',
      tCalendar: '360_day',
      yArray: mercLats,
      xArray: [150, 160],
      axis: 'lon_time',
    })!;
    expect(hovMerc.values[0]).toBeGreaterThan(70);
    expect(hovMerc.timeLabels[0]).toBe('1850-01');

    // 4) P3 parity: zLo === zHi between grid levels & negative depthMin on positive-down axis
    const zGrid = [0, 100, 200];
    const colField = new Float32Array([20, 10, 0]);
    const ptMean = computeVerticalDiagnosticField({
      data: colField,
      shape: [3, 1, 1],
      zArray: zGrid,
      metric: 'vertical_mean',
      depthMin: 50,
      depthMax: 50,
    })!;
    expect(ptMean.data[0]).toBeCloseTo(15, 5);

    const ptIso = computeVerticalDiagnosticField({
      data: colField,
      shape: [3, 1, 1],
      zArray: zGrid,
      metric: 'iso_upper_depth',
      threshold: 15,
      compare: 'eq',
      depthMin: 50,
      depthMax: 50,
    })!;
    expect(ptIso.data[0]).toBeCloseTo(50, 5);

    // Negative depthMin=-10 with positive depthMax=100 clamps to surface 0 (not +10!)
    const negMinClamped = computeVerticalDiagnosticField({
      data: colField,
      shape: [3, 1, 1],
      zArray: zGrid,
      metric: 'column_inventory',
      depthMin: -10,
      depthMax: 100,
    })!;
    expect(negMinClamped.data[0]).toBeCloseTo(1500, 4); // integral of 20..10 over 0..100 m = 1500
  });

  it('Contracts & Persistence: isActiveField3D, focusLonLat seq, setPlotType boxDrawMode reset, clearDatasetScopedState, loader forwarding & .bzproj Batch 2 round-trip', async () => {
    // 1) isActiveField3D
    expect(isActiveField3D(true, false, [12, 180, 360])).toBe(false);
    expect(isActiveField3D(false, false, [1, 180, 360])).toBe(true);
    expect(isActiveField3D(false, true, [1, 180, 360])).toBe(false);
    expect(isActiveField3D(false, true, [180, 360])).toBe(false);
    expect(isActiveField3D(false, true, [12, 180, 360])).toBe(true);
    expect(isActiveField3D(false, true, [])).toBe(true);
    expect(isActiveField3D(false, true, null)).toBe(true);

    // 2) focusLonLat monotonic seq & setPlotType resetting boxDrawMode (P1-14)
    usePlotStore.setState({ plotType: 'flat', boxDrawMode: true, focusLonLat: null });
    usePlotStore.getState().setFocusLonLat({ lon: 140, lat: 20, depthIdx: 3 });
    const f1 = usePlotStore.getState().focusLonLat!;
    expect(f1).toMatchObject({ lon: 140, lat: 20, depthIdx: 3 });
    expect(f1.seq).toBeGreaterThan(0);

    usePlotStore.getState().setFocusLonLat(null);
    expect(usePlotStore.getState().focusLonLat).toBeNull();
    usePlotStore.getState().setFocusLonLat({ lon: -30, lat: -10 });
    const f2 = usePlotStore.getState().focusLonLat!;
    expect(f2.seq).toBeGreaterThan(f1.seq);

    // Switching flat <-> sphere preserves boxDrawMode; switching to volume/point-cloud clears it
    usePlotStore.getState().setPlotType('sphere');
    expect(usePlotStore.getState().boxDrawMode).toBe(true);
    usePlotStore.getState().setPlotType('volume');
    expect(usePlotStore.getState().boxDrawMode).toBe(false);

    // 3) P1-13 & P0-6: clearDatasetScopedState clears markers/boxDrawMode/focusLonLat & restores origFieldMeta colormap
    useColormapStore.getState().setColormapName('balance');
    usePlotStore.setState({
      boxDrawMode: true,
      qcOutlierMarkers: [{ id: 'q1', lat: 5, lon: 120, value: 99, zScore: 6 }],
      origFieldMeta: {
        minVal: 0,
        maxVal: 300,
        scaling: 0,
        colormapName: 'Spectral',
        flipColormap: false,
      },
    });
    usePlotStore.getState().setFocusLonLat({ lon: 120, lat: 5 });
    clearDatasetScopedState();
    expect(usePlotStore.getState().boxDrawMode).toBe(false);
    expect(usePlotStore.getState().qcOutlierMarkers).toEqual([]);
    expect(usePlotStore.getState().focusLonLat).toBeNull();
    expect(usePlotStore.getState().origFieldMeta).toBeNull();
    expect(useColormapStore.getState().colormapName).toBe('Spectral');

    // 4) NativeNetCDFClient preserves calendar & forwards optional request fields cleanly
    const mockCalls: Array<{ url: string; body: any }> = [];
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      mockCalls.push({ url: String(url), body });
      if (String(url).includes('/api/nc/export_derived_nc')) {
        return new Response(
          JSON.stringify({ ok: true, outPath: body.outPath, bytesWritten: 128, shape: body.shape, variable: body.variable, hasSigMask: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (String(url).includes('/api/nc/region_profile')) {
        return new Response(
          JSON.stringify({ ok: true, mode: body.mode, label: 'Point', unit: 'C', depthUnit: 'm', depths: [0], values: [20], stds: [0], validCounts: [1], totalCells: 1, stepCount: 1, elapsedMs: 1 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(new Float32Array([1.5]).buffer, {
        status: 200,
        headers: { 'X-Meta': JSON.stringify({ shape: [1, 1], effectiveSampledCount: 160, overlapWarning: true, mkVarianceMethod: 'hirsch_slack', sigBytes: 0 }) },
      });
    }) as any;

    const client = new NativeNetCDFClient(
      {
        ok: true,
        sessionId: 's1',
        path: 'E:/test.nc',
        fileName: 'test.nc',
        variables: { o2: {} },
        globalAttributes: {},
        fullMetadata: [
          { name: 'time', attributes: { units: 'days since 1850-01-01', calendar: '360_day' }, dims: [] },
          { name: 'o2', dims: [{ name: 'time', id: 'time', len: 12, units: 'days since 1850-01-01', calendar: null }] },
        ],
      },
      'tok'
    );
    const o2Info = await client.getVariableInfo('o2');
    expect(o2Info.dims[0].calendar).toBe('360_day');

    const tfOut = await client.getTemporalField({
      variable: 'o2',
      mode: 'anomaly',
      targetYearStart: 2015,
      targetYearEnd: 2020,
    });
    expect(tfOut.meta.effectiveSampledCount).toBe(160);
    expect(tfOut.meta.overlapWarning).toBe(true);
    expect(tfOut.meta.mkVarianceMethod).toBe('hirsch_slack');
    expect(mockCalls[0].body).toMatchObject({ targetYearStart: 2015, targetYearEnd: 2020 });

    await client.exportDerivedNetCDF({
      variable: 'o2',
      outPath: 'E:/out.nc',
      data: new Float32Array([1, 2, 3, 4]),
      shape: [2, 2],
      operation: 'trend',
      latVals: [-10, 10],
      lonVals: [120, 140],
      zVals: [0],
      depthStart: 0,
      depthEnd: 100,
    });
    expect(mockCalls[1].body).toMatchObject({
      latVals: [-10, 10],
      lonVals: [120, 140],
      zVals: [0],
      depthStart: 0,
      depthEnd: 100,
    });

    await client.getRegionProfile({
      variable: 'o2',
      mode: 'bbox',
      singlePoint: true,
      pointLat: 22.5,
      pointLon: -158.0,
    });
    expect(mockCalls[2].body).toMatchObject({
      singlePoint: true,
      pointLat: 22.5,
      pointLon: -158.0,
    });

    // 5) P1-12: .bzproj Batch 2 temporal params & stippling round-trip
    const savedJson = serializeWorkspaceProject({
      filePaths: ['E:/sst.nc'],
      variable: 'sst',
      plotType: 'flat',
      centralLon: -160,
      colormapName: 'balance',
      flipColormap: false,
      valueRange: [0, 1],
      cScale: 0.6,
      cOffset: 0.4,
      nanColor: '#EBEAEA',
      nanTransparency: 0,
      selectedBasinId: 0,
      temporalMode: 'epoch_diff',
      baselineYearStart: 1981,
      baselineYearEnd: 2010,
      targetYearStart: 2015,
      targetYearEnd: 2024,
      epochAStart: 1991,
      epochAEnd: 2000,
      epochBStart: 2011,
      epochBEnd: 2020,
      trendMethod: 'ols_ar1',
      deseasonalize: true,
      showSignificanceStippling: false,
      origColormapName: 'Spectral',
      origFlipColormap: true,
      wasAnalysisMode: true,
      depthInterpMode: 'pchip',
      showCrossSection: false,
      crossSectionAxis: 'y',
      sliceXPos: 0.5,
      sliceYPos: 0.5,
      sliceZPos: 0.5,
      transectPoints: [],
      showIsoSurface: false,
      isoThreshold: 60,
    });
    const parsedProj = parseWorkspaceProject(savedJson);
    expect(parsedProj.baselineYearStart).toBe(1981);
    expect(parsedProj.baselineYearEnd).toBe(2010);
    expect(parsedProj.targetYearStart).toBe(2015);
    expect(parsedProj.targetYearEnd).toBe(2024);
    expect(parsedProj.epochAStart).toBe(1991);
    expect(parsedProj.epochAEnd).toBe(2000);
    expect(parsedProj.epochBStart).toBe(2011);
    expect(parsedProj.epochBEnd).toBe(2020);
    expect(parsedProj.trendMethod).toBe('ols_ar1');
    expect(parsedProj.deseasonalize).toBe(true);
    expect(parsedProj.showSignificanceStippling).toBe(false);
    expect(parsedProj.origColormapName).toBe('Spectral');
    expect(parsedProj.origFlipColormap).toBe(true);
    expect(parsedProj.wasAnalysisMode).toBe(true);

    // 6) P1-1: getNCDims preserves calendar attribute on dimCalendars and dimMeta
    useCacheStore.getState().cache.clear();
    useGlobalStore.setState({
      initStore: 'nc-cal-test',
      zMeta: [{ name: 'time', attributes: { calendar: '360_day', units: 'days since 1850-01-01' } }],
    });
    useZarrStore.setState({
      ncModule: {
        getVariableInfo: async () => ({
          name: 'o2',
          shape: [2, 2],
          dims: [
            { name: 'time', id: 'time', len: 2, units: 'days since 1850-01-01', calendar: null },
            { name: 'lat', id: 'lat', len: 2, units: 'degrees_north', calendar: null },
          ],
        }),
        getVariableArray: async () => new Float32Array([0, 30]),
      } as any,
    });
    const ncDims = await getNCDims('o2');
    expect(ncDims.dimCalendars).toEqual(['360_day', null]);
    expect(ncDims.dimMeta.time.calendar).toBe('360_day');
    expect(getTimeCalendarFromMeta(ncDims.dimMeta, 'time')).toBe('360_day');
  });
});
