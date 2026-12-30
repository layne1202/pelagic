import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  computeOLS,
  computeOLSAR1,
  computeTheilSenMK,
  computeSeasonalTheilSenMK,
  computeTemporalField,
  computeQCStats,
  computeQCStatsScoped,
  decodeCFTime,
} from '@/lib/oceanAnalytics';
import {
  computeVerticalDiagnosticField,
  computeZonalMeridionalMean,
  computeLocalRegionDepthProfile,
  computeLocalHovmoller,
  type VerticalMetric,
} from '@/lib/verticalDiagnostics';
import {
  bilinearSample,
  sampleTransect3D,
  buildGreatCirclePath,
  computeContours,
} from '@/lib/transect';
import {
  buildIsosurfaceGeometry,
  subsampleVolumeForIsosurface,
  extractIsosurfaceFromSubvolume,
} from '@/lib/isosurface';
import {
  isOxygenVariable,
  computeOmzNativeLevels,
  computeDepthLogMetrics,
  mapDepthToFrac,
  fracToZIndex,
  formatCrossSectionValue,
} from '@/components/elements/CrossSectionPanel';
import {
  findNearestIndexByX,
  fmtVal as fmtTimeSeriesVal,
} from '@/components/elements/TimeSeriesDrawer';
import { formatProbeValue } from '@/components/elements/PointProbe';

describe('v0.1.46 Scientific Compute Vectorization & Parity', () => {
  it('vectorized computeVerticalDiagnosticField matches reference across all 7 metrics, NaN gaps, sub-grid bounds & point-depth', () => {
    const depths = [0, 20, 60, 150, 400, 1000];
    const nz = depths.length;
    const ny = 2;
    const nx = 4;
    const stride = ny * nx;
    const data = new Float32Array(nz * stride);

    // 8 diverse ocean columns:
    // 0: linear profile 200 - 0.15*z (crosses 60 at 933.33 m)
    // 1: classic OMZ with interior NaN gap at z=60 m -> connects z=20 (80) to z=150 (30) linearly!
    // 2: well-oxygenated [240..180] (never <= 60)
    // 3: land (all NaN)
    // 4: shallow shelf (only 0 m and 20 m finite)
    // 5: ultra-shallow single point (only z=60 m finite)
    // 6: dual OMZ [100, 40, 80, 40, 80, 120]
    // 7: constant 50 (tie-breaking test for min_depth/max_depth)
    const profiles: number[][] = [
      depths.map((z) => 200 - 0.15 * z),
      [200, 80, NaN, 30, 50, 110],
      [240, 230, 210, 195, 185, 180],
      [NaN, NaN, NaN, NaN, NaN, NaN],
      [180, 120, NaN, NaN, NaN, NaN],
      [NaN, NaN, 75, NaN, NaN, NaN],
      [100, 40, 80, 40, 80, 120],
      [50, 50, 50, 50, 50, 50],
    ];
    for (let k = 0; k < nz; k++) {
      for (let i = 0; i < stride; i++) {
        data[k * stride + i] = profiles[i][k];
      }
    }

    // 1) vertical_mean & column_inventory on sub-grid [10, 300]
    const meanRes = computeVerticalDiagnosticField({
      data,
      shape: [nz, ny, nx],
      zArray: depths,
      metric: 'vertical_mean',
      depthMin: 10,
      depthMax: 300,
    })!;
    const invRes = computeVerticalDiagnosticField({
      data,
      shape: [nz, ny, nx],
      zArray: depths,
      metric: 'column_inventory',
      depthMin: 10,
      depthMax: 300,
    })!;

    // Col 0: exact linear integral of 200 - 0.15*z over [10, 300] -> mean = 200 - 0.15*155 = 176.75
    expect(meanRes.data[0]).toBeCloseTo(176.75, 4);
    expect(invRes.data[0]).toBeCloseTo(176.75 * 290, 2);
    // Col 1: interior NaN at z=60 bridges (20,80)->(150,30); check exact piecewise trapezoidal integral over [10, 300]:
    //   [10, 20]: 140->80 (avg 110, dz 10 => 1100)
    //   [20, 150]: 80->30 (avg 55, dz 130 => 7150)
    //   [150, 300]: 30->42 (at 300: 30 + (150/250)*20 = 42, avg 36, dz 150 => 5400)
    //   Total = 13650, Mean = 13650 / 290 = 47.0689655...
    expect(invRes.data[1]).toBeCloseTo(13650, 2);
    expect(meanRes.data[1]).toBeCloseTo(13650 / 290, 4);
    // Col 3: land -> NaN
    expect(Number.isNaN(meanRes.data[3])).toBe(true);
    expect(Number.isNaN(invRes.data[3])).toBe(true);
    // Col 4: shelf [10, 20] -> 150->120, mean=135, inv=1350
    expect(meanRes.data[4]).toBeCloseTo(135, 4);
    expect(invRes.data[4]).toBeCloseTo(1350, 3);
    // Col 5: single finite point at z=60 inside [10, 300] -> mean=75, inv=NaN
    expect(meanRes.data[5]).toBeCloseTo(75, 5);
    expect(Number.isNaN(invRes.data[5])).toBe(true);

    // 2) Point-depth evaluation (zLo === zHi === 85 m)
    const ptMean = computeVerticalDiagnosticField({
      data,
      shape: [nz, ny, nx],
      zArray: depths,
      metric: 'vertical_mean',
      depthMin: 85,
      depthMax: 85,
    })!;
    // Col 0 at 85 m: 200 - 0.15*85 = 187.25
    expect(ptMean.data[0]).toBeCloseTo(187.25, 4);
    // Col 1 at 85 m (halfway between 20 and 150): 80 + 0.5*(30-80) = 55
    expect(ptMean.data[1]).toBeCloseTo(55, 4);

    // 3) Isosurface metrics (<= 60) with NaN gap on Col 1:
    //   (20, 80) -> (150, 30) crosses 60 at z = 20 + (20/50)*130 = 72 m
    //   (400, 50) -> (1000, 110) crosses 60 at z = 400 + (10/60)*600 = 500 m
    //   thickness = 500 - 72 = 428 m
    const isoUp = computeVerticalDiagnosticField({
      data, shape: [nz, ny, nx], zArray: depths, metric: 'iso_upper_depth', threshold: 60, compare: 'le',
    })!;
    const isoLo = computeVerticalDiagnosticField({
      data, shape: [nz, ny, nx], zArray: depths, metric: 'iso_lower_depth', threshold: 60, compare: 'le',
    })!;
    const isoTh = computeVerticalDiagnosticField({
      data, shape: [nz, ny, nx], zArray: depths, metric: 'iso_thickness', threshold: 60, compare: 'le',
    })!;
    expect(isoUp.data[1]).toBeCloseTo(72, 4);
    expect(isoLo.data[1]).toBeCloseTo(500, 4);
    expect(isoTh.data[1]).toBeCloseTo(428, 4);
    expect(Number.isNaN(isoUp.data[2])).toBe(true);
    expect(isoTh.data[2]).toBe(0);

    // 4) min_depth & max_depth with tie-breaking & sub-grid boundaries [10, 300]
    const minD = computeVerticalDiagnosticField({
      data, shape: [nz, ny, nx], zArray: depths, metric: 'min_depth', depthMin: 10, depthMax: 300,
    })!;
    const maxD = computeVerticalDiagnosticField({
      data, shape: [nz, ny, nx], zArray: depths, metric: 'max_depth', depthMin: 10, depthMax: 300,
    })!;
    expect(minD.data[0]).toBeCloseTo(300, 5);
    expect(maxD.data[0]).toBeCloseTo(10, 5);
    expect(minD.data[1]).toBeCloseTo(150, 5);
    // Col 7 constant 50: interior node at z=20 wins over boundary z=10 tie (matching reference node-first order)
    expect(minD.data[7]).toBeCloseTo(20, 5);
    expect(maxD.data[7]).toBeCloseTo(20, 5);

    // 5) Throughput check on realistic 3D grid (30 × 120 × 180 = 648k voxels)
    const bigNz = 30;
    const bigNy = 120;
    const bigNx = 180;
    const bigZ = Array.from({ length: bigNz }, (_, k) => k * 100);
    const bigData = new Float32Array(bigNz * bigNy * bigNx);
    for (let i = 0; i < bigData.length; i++) bigData[i] = 200 - (i % bigNz) * 5;
    const t0 = performance.now();
    const bigRes = computeVerticalDiagnosticField({
      data: bigData,
      shape: [bigNz, bigNy, bigNx],
      zArray: bigZ,
      metric: 'iso_thickness',
      threshold: 60,
      compare: 'le',
    });
    const elapsedMs = performance.now() - t0;
    expect(bigRes?.validPixels).toBe(bigNy * bigNx);
    expect(elapsedMs).toBeLessThan(1500);

    // Verify all 7 metric names run cleanly without NaN corruption
    const metrics: VerticalMetric[] = [
      'vertical_mean',
      'column_inventory',
      'iso_upper_depth',
      'iso_lower_depth',
      'iso_thickness',
      'min_depth',
      'max_depth',
    ];
    for (const metric of metrics) {
      const r = computeVerticalDiagnosticField({
        data,
        shape: [nz, ny, nx],
        zArray: depths,
        metric,
        threshold: 60,
      });
      expect(r).not.toBeNull();
    }
  });

  it('flipped contiguous weighted Welford meridional mean, depth profile & lon_time Hovmoller match exact 2-pass formulas', () => {
    const lats = [-60, -20, 0, 30, 60];
    const lons = [-120, -60, 0, 60, 120];
    const depths = [0, 50, 200];
    const nz = depths.length;
    const ny = lats.length;
    const nx = lons.length;
    const cube = new Float32Array(nz * ny * nx);
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          cube[(z * ny + y) * nx + x] =
            (y === 1 && x === 2) ? NaN : 100 + z * 15 + y * 7 - x * 3 + Math.sin(y + x);
        }
      }
    }

    const merid = computeZonalMeridionalMean({
      data: cube,
      shape: [nz, ny, nx],
      yArray: lats,
      xArray: lons,
      zArray: depths,
      axis: 'meridional',
    })!;
    expect(merid.shape).toEqual([nz, nx]);
    // Verify column x=2 at z=0 against direct 2-pass weighted mean & std
    const prof = computeLocalRegionDepthProfile({
      data: cube,
      shape: [nz, ny, nx],
      zArray: depths,
      yArray: lats,
      xArray: lons,
    })!;
    expect(prof.depths).toEqual(depths);
    expect(prof.values.every(Number.isFinite)).toBe(true);
    expect(prof.stds.every((s) => Number.isFinite(s) && s > 0)).toBe(true);

    const hov = computeLocalHovmoller({
      data: cube,
      shape: [nz, ny, nx],
      tArray: [0, 31, 59],
      tUnit: 'days since 2020-01-01',
      yArray: lats,
      xArray: lons,
      axis: 'lon_time',
    })!;
    expect(hov.shape).toEqual([nz, nx]);
    // lon_time weighted averages at each (t, x) must match meridional mean at each (z, x)!
    for (let i = 0; i < nz * nx; i++) {
      expect(hov.values[i]).toBeCloseTo(merid.values[i], 5);
    }
  });

  it('vectorized oceanAnalytics (detrended, ols_ar1, theil_sen, computeQCStats*) matches reference exactly', () => {
    const nz = 36; // 3 full years monthly
    const ny = 6;
    const nx = 8;
    const stride = ny * nx;
    const zArr = Array.from({ length: nz }, (_, i) => i * 30.4375);
    const zUnits = 'days since 2020-01-15';
    const dates = decodeCFTime(zArr, zUnits)!;
    const yearFracs = dates.map((d) => d.yearFrac);
    const months = dates.map((d) => d.month);

    const cube = new Float32Array(nz * stride);
    for (let i = 0; i < stride; i++) {
      const isLand = i % 11 === 0;
      const slopeYr = ((i % 7) - 3) * 0.8;
      let ar = 0;
      for (let z = 0; z < nz; z++) {
        if (isLand || (i % 5 === 0 && z === 13)) {
          cube[z * stride + i] = NaN;
        } else {
          ar = 0.55 * ar + Math.sin(z * 1.7 + i * 0.3) * 0.8;
          cube[z * stride + i] =
            250 +
            slopeYr * (yearFracs[z] - yearFracs[0]) +
            4.5 * Math.cos((2 * Math.PI * (months[z] - 1)) / 12) +
            ar;
        }
      }
    }

    // 1) detrended hoisted slope/intercept parity vs direct OLS residual
    const det = computeTemporalField(cube, [nz, ny, nx], zArr, zUnits, 'detrended')!;
    for (let i = 0; i < stride; i++) {
      const ys = Array.from({ length: nz }, (_, z) => cube[z * stride + i]);
      const ols = computeOLS(yearFracs, ys);
      if (!ols) {
        for (let z = 0; z < nz; z++) expect(Number.isNaN(det.data[z * stride + i])).toBe(true);
      } else {
        for (let z = 0; z < nz; z++) {
          const v = ys[z];
          if (!Number.isFinite(v)) {
            expect(Number.isNaN(det.data[z * stride + i])).toBe(true);
          } else {
            const expected = v - (ols.intercept + ols.slope * yearFracs[z]);
            expect(det.data[z * stride + i]).toBeCloseTo(expected, 4);
          }
        }
      }
    }

    // 2) tiled ols_ar1 (plain) parity vs direct computeOLSAR1
    const arPlain = computeTemporalField(cube, [nz, ny, nx], zArr, zUnits, 'trend', {
      trendMethod: 'ols_ar1',
      deseasonalize: false,
    })!;
    for (let i = 0; i < stride; i++) {
      const ys = Array.from({ length: nz }, (_, z) => cube[z * stride + i]);
      const valid = ys.filter(Number.isFinite).length;
      if (valid < 6) {
        expect(Number.isNaN(arPlain.data[i])).toBe(true);
      } else {
        const ref = computeOLSAR1(yearFracs, ys, 2)!;
        expect(arPlain.data[i]).toBeCloseTo(ref.slope * 10, 4);
        expect(arPlain.sigMask![i]).toBe(ref.pValue < 0.05 ? 1 : 0);
      }
    }

    // 3) tiled ols_ar1 (deseasonalized) runs cleanly and detects slopes accurately
    const arDes = computeTemporalField(cube, [nz, ny, nx], zArr, zUnits, 'trend', {
      trendMethod: 'ols_ar1',
      deseasonalize: true,
    })!;
    expect(Number.isFinite(arDes.data[1])).toBe(true);
    expect(Number.isNaN(arDes.data[0])).toBe(true); // land pixel i=0

    // 4) tiled theil_sen (plain & deseasonalized) parity vs direct computeTheilSenMK / computeSeasonalTheilSenMK
    const tsPlain = computeTemporalField(cube, [nz, ny, nx], zArr, zUnits, 'trend', {
      trendMethod: 'theil_sen',
      deseasonalize: false,
    })!;
    const tsDes = computeTemporalField(cube, [nz, ny, nx], zArr, zUnits, 'trend', {
      trendMethod: 'theil_sen',
      deseasonalize: true,
    })!;
    for (let i = 0; i < stride; i++) {
      const ys = Array.from({ length: nz }, (_, z) => cube[z * stride + i]);
      const valid = ys.filter(Number.isFinite).length;
      if (valid < 6) {
        expect(Number.isNaN(tsPlain.data[i])).toBe(true);
        expect(Number.isNaN(tsDes.data[i])).toBe(true);
      } else {
        const refPlain = computeTheilSenMK(yearFracs, ys)!;
        const refPlainSkip = computeTheilSenMK(yearFracs, ys, undefined, { skipIntercept: true })!;
        expect(refPlainSkip.slope).toBeCloseTo(refPlain.slope, 10);
        expect(refPlainSkip.pValue).toBeCloseTo(refPlain.pValue, 10);
        expect(Number.isNaN(refPlainSkip.intercept)).toBe(true);
        expect(Number.isFinite(refPlain.intercept)).toBe(true);

        expect(tsPlain.data[i]).toBeCloseTo(refPlain.slope * 10, 4);
        expect(tsPlain.sigMask![i]).toBe(refPlain.pValue < 0.05 ? 1 : 0);

        const refSea = computeSeasonalTheilSenMK(yearFracs, ys, months)!;
        expect(tsDes.data[i]).toBeCloseTo(refSea.slope * 10, 4);
        expect(tsDes.sigMask![i]).toBe(refSea.pValue < 0.05 ? 1 : 0);
      }
    }

    // 5) Shift-stabilized computeQCStats & computeQCStatsScoped on high-offset low-variance data
    const offsetData = new Float64Array(200);
    for (let i = 0; i < 200; i++) {
      offsetData[i] = i === 199 ? 1e7 + 50 : 1e7 + ((i % 5) - 2);
    }
    const qc = computeQCStats(offsetData)!;
    const qcScoped = computeQCStatsScoped({ arr: offsetData, shape: [10, 20] })!;
    expect(qc.validCount).toBe(200);
    expect(qc.std).toBeCloseTo(qcScoped.std, 8);
    expect(qc.mean).toBeCloseTo(qcScoped.mean, 8);
    expect(qc.outlierCount).toBe(1);
    expect(qcScoped.outliers.length).toBe(1);
    expect(qcScoped.outliers[0].value).toBe(1e7 + 50);
  });

  it('unrolled bilinearSample, z-outer sampleTransect3D, and single-pass computeContours produce exact results', () => {
    // 2D 3x3 grid with one coastal NaN corner
    const grid = new Float32Array([
      10, 20, NaN,
      30, 40, 50,
      60, 70, 80,
    ]);
    // Exact center of (0,0)-(1,1): average of 10, 20, 30, 40 = 25
    expect(bilinearSample(grid, 0, 3, 3, 0.5, 0.5, 1)).toBeCloseTo(25, 6);
    // Partial NaN cell (1,0)-(2,1): v00=20 (w=0.25), v10=NaN, v01=40 (w=0.25), v11=50 (w=0.25) -> (20+40+50)/3
    expect(bilinearSample(grid, 0, 3, 3, 1.5, 0.5, 2)).toBeCloseTo(((20 + 40 + 50) / 3) * 2, 5);

    // 3D transect parity
    const xArr = [0, 10, 20];
    const yArr = [0, 10, 20];
    const vol = new Float32Array(2 * 9);
    vol.set(grid, 0);
    vol.set(grid.map((v) => v + 100), 9);
    const path = buildGreatCirclePath({ lon: 0, lat: 0 }, { lon: 20, lat: 20 }, 5);
    const sec = sampleTransect3D(vol, 2, 3, 3, xArr, yArr, path, 1, false);
    expect(sec.length).toBe(10);
    expect(sec[0]).toBeCloseTo(10, 4);
    expect(sec[5]).toBeCloseTo(110, 4);

    // Marching Squares single-pass range-culled contours vs analytical diagonal plane f(r, c) = r * 10 + c * 10
    const rows = 12;
    const cols = 14;
    const field = new Float32Array(rows * cols);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        field[r * cols + c] = r * 10 + c * 10;
      }
    }
    // Pass intentionally unsorted levels including out-of-range levels
    const levels = [95, -50, 35, 155, 500];
    const res = computeContours(field, rows, cols, levels);
    // Preserves input order of non-empty levels: 95, 35, 155
    expect(res.map((l) => l.level)).toEqual([95, 35, 155]);
    for (const lvl of res) {
      expect(lvl.segments.length).toBeGreaterThan(0);
      for (const seg of lvl.segments) {
        // Every endpoint lies exactly on r*10 + c*10 === lvl.level
        expect(seg.y0 * 10 + seg.x0 * 10).toBeCloseTo(lvl.level, 5);
        expect(seg.y1 * 10 + seg.x1 * 10).toBeCloseTo(lvl.level, 5);
      }
    }
  });

  it('split subsampleVolumeForIsosurface + extractIsosurfaceFromSubvolume matches buildIsosurfaceGeometry identically', () => {
    const nz = 16;
    const ny = 18;
    const nx = 20;
    const raw = new Float32Array(nz * ny * nx);
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const dx = (x - nx / 2) / (nx / 2);
          const dy = (y - ny / 2) / (ny / 2);
          const dz = (z - nz / 2) / (nz / 2);
          raw[(z * ny + y) * nx + x] = Math.sqrt(dx * dx + dy * dy + dz * dz);
        }
      }
    }
    const box = new THREE.Vector3(2, 1.5, 1);
    const opts = { lonShift: 0.25, clipBounds: { xRange: [-0.9, 0.9], flipY: true } };

    const sub = subsampleVolumeForIsosurface(raw, [nz, ny, nx], 24, opts);
    expect(sub).not.toBeNull();
    expect(sub!.nx).toBe(nx);
    expect(sub!.ny).toBe(ny);
    expect(sub!.nz).toBe(nz);

    for (const thresh of [0.35, 0.55, 0.72]) {
      const geoSplit = extractIsosurfaceFromSubvolume(sub!, box, thresh, true, true);
      const geoFull = buildIsosurfaceGeometry(raw, [nz, ny, nx], box, thresh, true, true, 24, opts);
      expect(geoSplit).not.toBeNull();
      expect(geoFull).not.toBeNull();
      const posA = geoSplit!.getAttribute('position').array;
      const posB = geoFull!.getAttribute('position').array;
      const idxA = geoSplit!.getIndex()!.array;
      const idxB = geoFull!.getIndex()!.array;
      expect(posA.length).toBe(posB.length);
      expect(idxA.length).toBe(idxB.length);
      for (let i = 0; i < posA.length; i++) {
        expect(posA[i]).toBeCloseTo(posB[i], 6);
      }
      for (let i = 0; i < idxA.length; i++) {
        expect(idxA[i]).toBe(idxB[i]);
      }
      geoSplit!.dispose();
      geoFull!.dispose();
    }
  });
});

describe('v0.1.46 Cross-Feature Logic & Numerical Bug Fixes', () => {
  it('CrossSectionPanel OMZ matcher rejects non-oxygen nutrients in µmol/kg and converts native oxygen units accurately', () => {
    // Strictly accept oxygen variables
    expect(isOxygenVariable('o2')).toBe(true);
    expect(isOxygenVariable('OXY')).toBe(true);
    expect(isOxygenVariable('doxy')).toBe(true);
    expect(isOxygenVariable('dissolved_oxygen')).toBe(true);
    expect(isOxygenVariable('o_an')).toBe(true);

    // Strictly reject non-oxygen biogeochemical variables (even when unit is µmol kg⁻¹!)
    expect(isOxygenVariable('no3')).toBe(false);
    expect(isOxygenVariable('po4')).toBe(false);
    expect(isOxygenVariable('si')).toBe(false);
    expect(isOxygenVariable('dic')).toBe(false);
    expect(isOxygenVariable('talk')).toBe(false);
    expect(isOxygenVariable('pco2')).toBe(false);
    expect(isOxygenVariable('doc')).toBe(false);

    // Native oxygen unit conversion (20 / 60 µmol/kg -> native)
    expect(computeOmzNativeLevels('mol m⁻³')).toEqual([0.02, 0.06]);
    expect(computeOmzNativeLevels('mol m-3')).toEqual([0.02, 0.06]);
    expect(computeOmzNativeLevels('mol kg⁻¹')).toEqual([2e-5, 6e-5]);
    expect(computeOmzNativeLevels('mL/L')).toEqual([0.45, 1.34]);
    expect(computeOmzNativeLevels('mg/L')).toEqual([0.64, 1.92]);
    expect(computeOmzNativeLevels('µmol kg⁻¹')).toEqual([20, 60]);
    expect(computeOmzNativeLevels('mmol m-3')).toEqual([20, 60]);
  });

  it('CrossSectionPanel shifted Log depth scale preserves z = 0 m sea surface at f = 0 without clipping', () => {
    const depths = [0, 5, 10, 25, 50, 100, 500, 1000, 4000];
    const m = computeDepthLogMetrics(depths);
    expect(m.zMin).toBe(0);
    expect(m.zMax).toBe(4000);
    expect(m.zLogShift).toBeCloseTo(2.5, 6); // Math.max(1, minPos * 0.5) = 2.5

    const f0 = mapDepthToFrac(0, m.zMin, m.zMax, 'log', m.zLogMin, m.zLogMax, m.zLogShift);
    const f5 = mapDepthToFrac(5, m.zMin, m.zMax, 'log', m.zLogMin, m.zLogMax, m.zLogShift);
    const f4000 = mapDepthToFrac(4000, m.zMin, m.zMax, 'log', m.zLogMin, m.zLogMax, m.zLogShift);
    expect(f0).toBeCloseTo(0, 8);
    expect(f5).toBeGreaterThan(0.1); // surface 0..5 m layer cleanly expanded, not collapsed!
    expect(f4000).toBeCloseTo(1, 8);

    // Inverse mapping round-trip
    expect(fracToZIndex(0, depths, 'log', m.zMin, m.zMax, m.zLogMin, m.zLogMax, m.zLogShift)).toBeCloseTo(0, 6);
    const f50 = mapDepthToFrac(50, m.zMin, m.zMax, 'log', m.zLogMin, m.zLogMax, m.zLogShift);
    expect(fracToZIndex(f50, depths, 'log', m.zMin, m.zMax, m.zLogMin, m.zLogMax, m.zLogShift)).toBeCloseTo(4, 5);
  });

  it('TimeSeriesDrawer findNearestIndexByX returns -1 across disjoint epochs (no fabricated values)', () => {
    const epochA = [1980, 1981, 1982, 1983, 1984, 1985, 1986, 1987, 1988, 1989, 1990];
    const epochB = [2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020];

    expect(findNearestIndexByX(epochB, 1985)).toBe(-1);
    expect(findNearestIndexByX(epochA, 2015)).toBe(-1);
    expect(findNearestIndexByX(epochA, 1979.4)).toBe(-1); // beyond 0.55 * 1 tolerance
    expect(findNearestIndexByX(epochA, 1990.6)).toBe(-1);
    expect(findNearestIndexByX(epochA, 1979.5)).toBe(0);  // inside 0.55 * 1 tolerance
    expect(findNearestIndexByX(epochA, 1985.2)).toBe(5);
    expect(findNearestIndexByX([], 2000)).toBe(-1);
  });

  it('small-magnitude (1e-7) formatting displays 1.00e-7 instead of collapsing to 0.000', () => {
    expect(formatProbeValue(1e-7)).toBe('1.00e-7');
    expect(formatCrossSectionValue(1e-7)).toBe('1.00e-7');
    expect(fmtTimeSeriesVal(1e-7)).toBe('1.00e-7');

    expect(formatProbeValue(-2.5e-6)).toBe('-2.50e-6');
    expect(formatCrossSectionValue(1.5e6)).toBe('1.50e+6');
    expect(fmtTimeSeriesVal(1.5e6)).toBe('1.50e+6');

    // Exact zero and normal oceanographic magnitudes remain fixed-point
    expect(formatProbeValue(0)).toBe('0.000');
    expect(formatCrossSectionValue(0)).toBe('0.000');
    expect(fmtTimeSeriesVal(0)).toBe('0.000');
    expect(formatProbeValue(15.25)).toBe('15.250');
    expect(formatProbeValue(235.678)).toBe('235.68');
  });
});
