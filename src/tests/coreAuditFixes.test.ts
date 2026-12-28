import { describe, expect, it, vi, beforeEach } from "vitest";
import * as THREE from "three";
import {
  UNIT_PRESETS,
  withSeawaterDensity,
  suggestConversionsForUnit,
  isDeltaFieldMode,
  isPercentFieldMode,
  applyDisplayUnitConversion,
  inverseDisplayUnitConversion,
  formatDisplayUnit,
} from "@/lib/unitConversion";
import {
  normalizeDepthToMeters,
  computeProfileDerivedMetrics,
} from "@/lib/seawater";
import {
  decodeCFTime,
  computeOLS,
  computeTemporalField,
  computeAreaWeightedSeries,
  studentTTwoSidedP,
} from "@/lib/oceanAnalytics";
import { generatePythonPlotScript } from "@/lib/pythonScriptExport";
import { PROJECTION_PRESETS } from "@/data/geo/projectionPresets";
import { sampleCRS } from "@/gpu/textures/ProjectionUtils";
import { isUniformStep, unwrapMonotonicLon } from "@/gpu/textures/ProjectionTexture";
import { CreateTexture } from "@/gpu/textures/TextureMakers";
import { buildIsosurfaceGeometry } from "@/lib/isosurface";
import {
  buildExportFilename,
  computeFigureLayout,
} from "@/lib/figureExport";
import {
  parseWorkspaceProject,
  serializeWorkspaceProject,
} from "@/lib/workspaceProject";
import { performFullReset } from "@/lib/resetState";
import { NCFetcher } from "@/data/zarr/dataFetchers";
import { initPersistedPrefs } from "@/lib/persistPrefs";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useColormapStore } from "@/stores/ColormapStore";

describe("P0-07: unitConversion delta/percent modes, density exponent, and word-boundary regex", () => {
  it("strips offset on delta modes (anomaly/detrended/trend/sub) and bypasses percent mode", () => {
    const k2c = UNIT_PRESETS.find((u) => u.id === "K_to_C")!;
    const c2f = UNIT_PRESETS.find((u) => u.id === "C_to_F")!;

    expect(isDeltaFieldMode("anomaly", null)).toBe(true);
    expect(isDeltaFieldMode("detrended", null)).toBe(true);
    expect(isDeltaFieldMode("trend", null)).toBe(true);
    expect(isDeltaFieldMode("raw", "sub")).toBe(true);
    expect(isDeltaFieldMode("raw", "rsub")).toBe(true);
    expect(isDeltaFieldMode("raw", null)).toBe(false);
    expect(isDeltaFieldMode("climatology", null)).toBe(false);
    expect(isPercentFieldMode("pct")).toBe(true);
    expect(isPercentFieldMode("sub")).toBe(false);

    // +1.5 K anomaly stays +1.5 °C (NOT -271.65 °C!)
    expect(applyDisplayUnitConversion(1.5, k2c, { isDelta: true })).toBeCloseTo(1.5, 6);
    expect(inverseDisplayUnitConversion(1.5, k2c, { isDelta: true })).toBeCloseTo(1.5, 6);

    // +2.0 °C anomaly scales to +3.6 °F without adding +32
    expect(applyDisplayUnitConversion(2.0, c2f, { isDelta: true })).toBeCloseTo(3.6, 6);
    expect(inverseDisplayUnitConversion(3.6, c2f, { isDelta: true })).toBeCloseTo(2.0, 6);

    // Raw mode still applies full affine transform
    expect(applyDisplayUnitConversion(273.15, k2c)).toBeCloseTo(0, 6);
    expect(inverseDisplayUnitConversion(0, k2c)).toBeCloseTo(273.15, 6);

    // Percent mode leaves numeric value untouched and formats unit as '%'
    expect(applyDisplayUnitConversion(12.5, k2c, { isPercent: true })).toBe(12.5);
    expect(inverseDisplayUnitConversion(12.5, k2c, { isPercent: true })).toBe(12.5);
    expect(formatDisplayUnit("K", k2c, { isPercent: true })).toBe("%");
    expect(formatDisplayUnit("K", k2c, { isDelta: true })).toBe("°C");
  });

  it("applies physically correct densityExponent (+1 for umol/kg -> mL/L, -1 for mol/m3 -> umol/kg)", () => {
    const molToUmol = UNIT_PRESETS.find((u) => u.id === "molm3_to_umolkg")!;
    const mmolToUmol = UNIT_PRESETS.find((u) => u.id === "mmolm3_to_umolkg")!;
    const o2ToMll = UNIT_PRESETS.find((u) => u.id === "umolkg_to_mll")!;

    expect(molToUmol.densityExponent).toBe(-1);
    expect(mmolToUmol.densityExponent).toBe(-1);
    expect(o2ToMll.densityExponent).toBe(1);

    const denserMol = withSeawaterDensity(molToUmol, 1027);
    expect(denserMol.scale).toBeCloseTo(1e6 / 1027, 6);

    // mL/L = umol/kg * 0.0223916 * (rho / 1000) -> proportional to rho! (García & Gordon 1992 STP O2)
    const denserO2 = withSeawaterDensity(o2ToMll, 1027);
    expect(denserO2.scale).toBeGreaterThan(o2ToMll.scale);
    expect(denserO2.scale).toBeCloseTo(0.0223916 * 1.027, 8);
  });

  it("never mis-suggests mol/m3 -> umol/kg for umol/m3 or nmol/m3 units", () => {
    expect(suggestConversionsForUnit("umol/m3", "no3").some((u) => u.id === "molm3_to_umolkg")).toBe(false);
    expect(suggestConversionsForUnit("µmol m-3", "po4").some((u) => u.id === "molm3_to_umolkg")).toBe(false);
    expect(suggestConversionsForUnit("nmol m-3", "fe").some((u) => u.id === "molm3_to_umolkg")).toBe(false);

    expect(suggestConversionsForUnit("mol/m3", "dic").some((u) => u.id === "molm3_to_umolkg")).toBe(true);
    expect(suggestConversionsForUnit("mol m-3", "alk").some((u) => u.id === "molm3_to_umolkg")).toBe(true);
    expect(suggestConversionsForUnit("mmol m-3", "o2").some((u) => u.id === "mmolm3_to_umolkg")).toBe(true);
  });
});

describe("P1-14: seawater depth unit normalization & negative-down depth handling", () => {
  it("normalizes cm, km, mm, and dbar depth units to meters", () => {
    expect(normalizeDepthToMeters(1000, "cm")).toBeCloseTo(10, 6);
    expect(normalizeDepthToMeters(0.5, "km")).toBeCloseTo(500, 6);
    expect(normalizeDepthToMeters(5000, "mm")).toBeCloseTo(5, 6);
    expect(normalizeDepthToMeters(100, "dbar")).toBeCloseTo(100, 6);
  });

  it("produces identical MLD/thermocline/integral for cm (POP2 z_t) and negative-down depths", () => {
    const depthsM = [0, 10, 20, 40, 60, 100, 200];
    const depthsCm = depthsM.map((d) => d * 100);
    const depthsNeg = depthsM.map((d) => -d);
    const temps = [25, 25, 24.9, 24.2, 18.0, 12.0, 8.0];
    const sal = [35, 35, 35, 35.1, 35.2, 35.0, 34.8];

    const ref = computeProfileDerivedMetrics(depthsM, temps, sal, "degC", "temp", "m");
    const fromCm = computeProfileDerivedMetrics(depthsCm, temps, sal, "degC", "temp", "cm");
    const fromNeg = computeProfileDerivedMetrics(depthsNeg, temps, sal, "degC", "temp", "m");

    expect(fromCm.mldByTemp).toBeCloseTo(ref.mldByTemp!, 5);
    expect(fromCm.mldByDensity).toBeCloseTo(ref.mldByDensity!, 5);
    expect(fromCm.thermoclineDepth).toBeCloseTo(ref.thermoclineDepth!, 5);
    expect(fromCm.columnIntegral).toBeCloseTo(ref.columnIntegral!, 5);

    expect(fromNeg.mldByTemp).toBeCloseTo(ref.mldByTemp!, 5);
    expect(fromNeg.mldByDensity).toBeCloseTo(ref.mldByDensity!, 5);
    expect(fromNeg.thermoclineDepth).toBeCloseTo(ref.thermoclineDepth!, 5);
    expect(fromNeg.columnIntegral).toBeCloseTo(ref.columnIntegral!, 5);
  });
});

describe("P1-14: oceanAnalytics CF time alignment, exact Student-t OLS, and Mercator dLat[y] weighting", () => {
  it("preserves 1:1 index alignment on NaN timestamps and includes day in yearFrac for noleap/360_day/year-0", () => {
    const std = decodeCFTime([0, NaN, 31], "days since 2020-01-01", "standard")!;
    expect(std).toHaveLength(3);
    expect(std[0].label).toBe("2020-01");
    expect(Number.isNaN(std[1].yearFrac)).toBe(true);
    expect(std[2].label).toBe("2020-02");

    const nl = decodeCFTime([0, 10, 20], "days since 2000-01-01", "noleap")!;
    expect(nl[1].yearFrac).toBeGreaterThan(nl[0].yearFrac);
    expect(nl[2].yearFrac).toBeGreaterThan(nl[1].yearFrac);
    expect(nl[1].yearFrac - nl[0].yearFrac).toBeCloseTo(10 / 365, 6);

    const d360 = decodeCFTime([0, 10, 20], "days since 2000-01-01", "360_day")!;
    expect(d360[1].yearFrac - d360[0].yearFrac).toBeCloseTo(10 / 360, 6);

    const y0 = decodeCFTime([731961, 731971], "days since 0000-1-1")!;
    expect(y0[1].yearFrac).toBeGreaterThan(y0[0].yearFrac);
  });

  it("computes exact two-sided Student-t p-values and handles perfect/tiny-scale trends accurately", () => {
    // Exact Student-t reference checks
    expect(studentTTwoSidedP(1.0, 1)).toBeCloseTo(0.5, 5);
    expect(studentTTwoSidedP(2.57058, 5)).toBeCloseTo(0.05, 4);
    expect(studentTTwoSidedP(2.0, 30)).toBeCloseTo(0.05463, 4); // > 0.05!

    // Perfect linear trend (sse === 0) must yield pValue === 0, not 1.0!
    const xs = [0, 1, 2, 3, 4, 5, 6, 7];
    const ysPerfect = xs.map((x) => 10 + 2.5 * x);
    const perfect = computeOLS(xs, ysPerfect)!;
    expect(perfect.slope).toBeCloseTo(2.5, 6);
    expect(perfect.pValue).toBe(0);

    // Tiny physical flux (~1e-13) must not be zeroed out by an absolute 1e-12 SE guard
    const ysTiny = xs.map((x, i) => 1e-13 * x + (i % 2 === 0 ? 1e-15 : -1e-15));
    const tiny = computeOLS(xs, ysTiny)!;
    expect(Math.abs(tiny.slope - 1e-13) / 1e-13).toBeLessThan(0.01);
    expect(tiny.pValue).toBeLessThan(1e-4);

    // Pixel-wise trend must also flag perfect & tiny-flux trends as significant
    const nz = 12;
    const zArr = Array.from({ length: nz }, (_, i) => i * 365.25);
    const data = new Float32Array(nz * 2);
    for (let z = 0; z < nz; z++) {
      data[z * 2 + 0] = 20 + 0.5 * z; // perfect slope
      data[z * 2 + 1] = 1e-10 * z + (z % 2 === 0 ? 1e-12 : -1e-12); // tiny flux
    }
    const tf = computeTemporalField(data, [nz, 1, 2], zArr, "days since 2000-01-01", "trend")!;
    expect(tf.sigMask![0]).toBe(1);
    expect(tf.sigMask![1]).toBe(1);
  });

  it("weights non-uniform Mercator-like latitude spacing using local dLat[y]", () => {
    // 1 wide equatorial band (lat=0, dLat≈40°) with value 100 vs 5 tightly packed bands near 60°N (spacing 1°) with value 0
    const lats = [0, 58, 59, 60, 61, 62];
    const lons = [160, 170];
    const ny = lats.length;
    const nx = lons.length;
    const arr = new Float32Array(ny * nx);
    for (let x = 0; x < nx; x++) arr[0 * nx + x] = 100;
    const res = computeAreaWeightedSeries(arr, [1, ny, nx], [0], lats, lons, undefined, 0, false);
    // With local dLat[0] = 58° * cos(0) = 58 vs 5 rows at ~60°N with dLat~1° (except row 1 midpoint 29.5°),
    // local dLat gives much higher weight to the wide equatorial band than uniform dLat (which gave 1 / (1 + 5*0.5) = 28.6)
    expect(res.values[0]).toBeGreaterThan(70);
  });
});

describe("P0-10: pythonScriptExport mticker, all polar/cylindrical projections, and 4D extraIsel", () => {
  it("uses matplotlib.ticker as mticker (never plt.MultipleLocator) and maps all 13 projection presets", () => {
    for (const preset of PROJECTION_PRESETS) {
      const py = generatePythonPlotScript({
        filePath: "E:/Data/test.nc",
        variable: "OXY",
        projection: preset.buildProj(-160),
        centralLon: -160,
        gridStepDeg: 20,
      });
      expect(py).toContain("import matplotlib.ticker as mticker");
      expect(py).toContain("mticker.MultipleLocator(20)");
      expect(py).not.toContain("plt.MultipleLocator");

      if (preset.id === "stere_np") expect(py).toContain("ccrs.NorthPolarStereo");
      if (preset.id === "stere_sp") expect(py).toContain("ccrs.SouthPolarStereo");
      if (preset.id === "laea_np") expect(py).toContain("central_latitude=90");
      if (preset.id === "laea_sp") expect(py).toContain("central_latitude=-90");
      if (preset.id === "cea") expect(py).toContain("ccrs.LambertCylindrical");
    }
  });

  it("includes extraIsel for 4D datasets and notes active basin/temporal mode", () => {
    const py = generatePythonPlotScript({
      filePath: "E:/Data/4d.nc",
      variable: "OXY",
      zDimName: "depth",
      zIndex: 5,
      extraIsel: { time: 12 },
      basinName: "North Pacific",
      temporalMode: "anomaly",
    });
    expect(py).toContain(".isel(time=12, depth=5)");
    expect(py).toContain("North Pacific");
    expect(py).toContain("anomaly");
  });
});

describe("P0-06 & P1-10: JAMSTEC antimeridian unwrapping and seam-safe sampleCRS", () => {
  it("recognizes JAMSTEC [0.5..179.5, -179.5..-0.5] as uniform and unwraps it monotonically", () => {
    const jamstec = [
      ...Array.from({ length: 180 }, (_, i) => 0.5 + i),
      ...Array.from({ length: 180 }, (_, i) => -179.5 + i),
    ];
    expect(isUniformStep(jamstec, true)).toBe(true);
    const res = unwrapMonotonicLon(jamstec);
    expect(res.wasWrapped).toBe(true);
    expect(res.monotonic).toBe(true);
    expect(res.unwrapped[0]).toBeCloseTo(0.5, 6);
    expect(res.unwrapped[180]).toBeCloseTo(180.5, 6);
    expect(res.unwrapped[359]).toBeCloseTo(359.5, 6);

    // Projected meter arrays must NOT be unwrapped
    const meters = [0, 50000, 100000, 150000];
    const mRes = unwrapMonotonicLon(meters);
    expect(mRes.wasWrapped).toBe(false);
    expect(mRes.unwrapped).toEqual(meters);
  });

  it("aligns sampleCRS to texel centers and never interpolates across 180°/0° UV seam jumps", () => {
    const width = 4;
    const height = 2;
    const data = new Uint16Array(width * height * 4);
    // Row 0 & Row 1 have a seam jump between x=1 (u=0.99) and x=2 (u=0.01)
    const uVals = [0.95, 0.99, 0.01, 0.05];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        data[idx] = THREE.DataUtils.toHalfFloat(uVals[x]);
        data[idx + 1] = THREE.DataUtils.toHalfFloat((y + 0.5) / height);
        data[idx + 2] = THREE.DataUtils.toHalfFloat(1);
        data[idx + 3] = THREE.DataUtils.toHalfFloat(1);
      }
    }
    const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);

    // Exact texel center at x=0 -> u=(0+0.5)/4 = 0.125 should sample 0.95 cleanly
    const [uvCenter, validCenter] = sampleCRS(tex, 0.125, 0.25);
    expect(validCenter).toBe(true);
    expect(uvCenter.x).toBeCloseTo(0.95, 2);

    // Right across the seam between x=1 (0.99) and x=2 (0.01) -> u=0.49 (just left of seam)
    // MUST NOT interpolate to ~0.5 (opposite hemisphere!); should snap to nearest valid texel (~0.99)
    const [uvSeamLeft, validLeft] = sampleCRS(tex, 0.49, 0.25);
    expect(validLeft).toBe(true);
    expect(uvSeamLeft.x).toBeGreaterThan(0.9);

    const [uvSeamRight, validRight] = sampleCRS(tex, 0.51, 0.25);
    expect(validRight).toBe(true);
    expect(uvSeamRight.x).toBeLessThan(0.1);
  });
});

describe("P0-02: TextureMakers chunkSize clamping prevents infinite loop on small Z", () => {
  it("clamps chunkSize >= 1 when shape[0] < textureArrayDepths[0]", () => {
    useGlobalStore.setState({
      textureArrayDepths: [4, 2, 2],
      bivariate: false,
    });
    const data = new Uint8Array(1 * 8 * 16).fill(128);
    const textures3D = CreateTexture([1, 8, 16], data, false);
    expect(textures3D).toBeDefined();
    expect(textures3D!.length).toBeGreaterThan(0);

    const data2D = new Uint8Array(2 * 3).fill(64);
    useGlobalStore.setState({ textureArrayDepths: [4, 8, 8], bivariate: false });
    const textures2D = CreateTexture([2, 3], data2D, false);
    expect(textures2D).toBeDefined();
    expect(textures2D!.length).toBeGreaterThan(0);

    // Restore default depths
    useGlobalStore.setState({ textureArrayDepths: [1, 1, 1] });
  });
});

describe("P0-05 & P1-16: Isosurface lonShift, basinMask, and clipBounds", () => {
  it("shifts x columns according to lonShift and masks out clipped/outside-basin voxels", () => {
    const nz = 4, ny = 4, nx = 8;
    const raw = new Float32Array(nz * ny * nx).fill(0);
    // Put a high-value blob (> 50) at raw column x=1 (left side when lonShift=0)
    for (let z = 1; z <= 2; z++) {
      for (let y = 1; y <= 2; y++) {
        raw[(z * ny + y) * nx + 1] = 100;
        raw[(z * ny + y) * nx + 2] = 100;
      }
    }
    const box = new THREE.Vector3(2, 1, 1);

    const geoUnshifted = buildIsosurfaceGeometry(raw, [nz, ny, nx], box, 50, false, false, 32)!;
    expect(geoUnshifted).not.toBeNull();
    const posUnshifted = geoUnshifted.getAttribute("position") as THREE.BufferAttribute;
    let meanX0 = 0;
    for (let i = 0; i < posUnshifted.count; i++) meanX0 += posUnshifted.getX(i);
    meanX0 /= posUnshifted.count;

    // Shift by +0.5 (half globe) -> raw col 1,2 appear on the opposite side of screen X!
    const geoShifted = buildIsosurfaceGeometry(raw, [nz, ny, nx], box, 50, false, false, 32, {
      lonShift: 0.5,
    })!;
    expect(geoShifted).not.toBeNull();
    const posShifted = geoShifted.getAttribute("position") as THREE.BufferAttribute;
    let meanX1 = 0;
    for (let i = 0; i < posShifted.count; i++) meanX1 += posShifted.getX(i);
    meanX1 /= posShifted.count;

    expect(Math.sign(meanX0)).not.toBe(Math.sign(meanX1));

    // Empty basin mask should eliminate the entire isosurface
    const emptyMask = new Uint8Array(ny * nx).fill(0);
    const geoMasked = buildIsosurfaceGeometry(raw, [nz, ny, nx], box, 50, false, false, 32, {
      basinMask: emptyMask,
    });
    expect(geoMasked).toBeNull();

    // Clipping xRange to right half only should eliminate an unshifted left-side blob
    const geoClipped = buildIsosurfaceGeometry(raw, [nz, ny, nx], box, 50, false, false, 32, {
      clipBounds: { xRange: [0.5, 1], yRange: [-1, 1], zRange: [-1, 1] },
    });
    expect(geoClipped).toBeNull();
  });
});

describe("P2-04, P2-05, P2-15 & User Preferences: Stores, resetState, branding, and .bzproj", () => {
  beforeEach(() => {
    useGlobalStore.setState({
      dataShape: [10, 18, 36],
      isFlat: false,
      valueScales: [{ minVal: 0, maxVal: 100 }],
      scalingFactors: [0],
    });
  });

  it("keeps smoothSeam180 default true, monotonic ZarrStore.ReFetch, and GlobalStore.mapVersion", () => {
    expect(usePlotStore.getState().smoothSeam180).toBe(true);

    const before = useZarrStore.getState().reFetch;
    useZarrStore.getState().ReFetch();
    useZarrStore.getState().ReFetch();
    expect(useZarrStore.getState().reFetch).toBe(before + 2);

    const mv0 = useGlobalStore.getState().mapVersion;
    useGlobalStore.getState().bumpMapVersion();
    expect(useGlobalStore.getState().mapVersion).toBe(mv0 + 1);
  });

  it("performFullReset cleans all Analysis/Plot/Colormap fields, restores GPU analysis scales, and bumps abortTemporalNonce", () => {
    const prevNonce = usePlotStore.getState().abortTemporalNonce;
    useAnalysisStore.setState({
      analysisMode: true,
      analysisDim: 0,
      analysisShape: [18, 36],
      valueScalesOrig: { minVal: 10, maxVal: 50 },
      originalScalingFactor: -2,
      showAnalysisPanel: true,
      useEditor: true,
    });
    useGlobalStore.setState({
      isFlat: true,
      valueScales: [{ minVal: -1, maxVal: 1 }],
      scalingFactors: [0],
    });
    usePlotStore.setState({
      maskValue: 2,
      fillValue: -999,
      colorScale: "log",
      playingCollapsedDim: 0,
      showArrayGrid: true,
      showSplitCompare: true,
      showPythonExportModal: true,
      profileViewer: { varName: "TEMP", active: true },
    });
    useColormapStore.getState().setDiscreteLevels(8);

    performFullReset();

    const a = useAnalysisStore.getState();
    const p = usePlotStore.getState();
    const g = useGlobalStore.getState();
    const c = useColormapStore.getState();

    expect(a.analysisMode).toBe(false);
    expect(a.analysisDim).toBeNull();
    expect(a.analysisShape).toEqual([]);
    expect(a.valueScalesOrig).toBeNull();
    expect(a.originalScalingFactor).toBeNull();
    expect(a.showAnalysisPanel).toBe(false);
    expect(a.useEditor).toBe(false);

    expect(p.maskValue).toBe(0);
    expect(p.fillValue).toBeUndefined();
    expect(p.colorScale).toBeUndefined();
    expect(p.playingCollapsedDim).toBeNull();
    expect(p.showArrayGrid).toBe(false);
    expect(p.showSplitCompare).toBe(false);
    expect(p.showPythonExportModal).toBe(false);
    expect(p.profileViewer).toEqual({ varName: null, active: false });
    expect(p.abortTemporalNonce).toBe(prevNonce + 1);

    expect(c.discreteLevels).toBe(0);
    expect(g.isFlat).toBe(false);
    expect(g.valueScales[0]).toEqual({ minVal: 10, maxVal: 50 });
    expect(g.scalingFactors[0]).toBe(-2);
  });

  it("uses Pelagic branding in figureExport and clean descriptions in projectionPresets", () => {
    expect(buildExportFilename(undefined, "flat", undefined, undefined, "png")).toBe("pelagic_flat.png");
    const layout = computeFigureLayout({
      width: 1000,
      height: 600,
      plotKind: "flat",
      srcAspect: 2,
      title: "Test",
      subtitle: "",
      includeTitle: true,
      includeSubtitle: false,
      includeAxis: false,
      includeGraticule: false,
      includeColorbar: false,
      includeWatermark: true,
      cbarLoc: "bottom",
      cbarNum: 5,
      cbarTitle: "",
      minVal: 0,
      maxVal: 1,
      extendArrows: false,
      discreteLevels: 0,
      isProjected: false,
      isPolar: false,
    });
    expect(layout.watermark?.text).toBe("Pelagic");

    const robin = PROJECTION_PRESETS.find((p) => p.id === "robin")!;
    expect(robin.descZh).not.toContain("附图同款");
    expect(robin.descEn).not.toContain("Matches attached figure");
  });

  it("round-trips extended .bzproj fields cleanly with safe defaults", () => {
    const raw = serializeWorkspaceProject({
      filePaths: ["E:/Data/test.nc"],
      variable: "TEMP",
      plotType: "flat",
      centralLon: -160,
      colormapName: "thermal",
      flipColormap: false,
      discreteLevels: 10,
      valueRange: [0.1, 0.9],
      xRange: [-0.5, 0.5],
      yRange: [-0.8, 0.8],
      zRange: [-1, 0.5],
      cScale: 1.2,
      cOffset: 0.1,
      nanColor: "#EBEAEA",
      nanTransparency: 0,
      volumeNanVisible: true,
      selectedBasinId: 2,
      temporalMode: "anomaly",
      depthInterpMode: "linear",
      showCrossSection: true,
      crossSectionAxis: "z",
      showSliceX: false,
      showSliceY: false,
      showSliceZ: true,
      sliceXPos: 0.4,
      sliceYPos: 0.6,
      sliceZPos: 0.25,
      animProg: 0.5,
      ndSlices: [[2, 3], [0, 10]],
      transectPoints: [],
      showIsoSurface: true,
      isoThreshold: 60,
      unitConversionId: "custom",
      customUnitScale: 1.8,
      customUnitOffset: 32,
      customUnitTarget: "°F",
    });
    const parsed = parseWorkspaceProject(raw);
    expect(parsed.discreteLevels).toBe(10);
    expect(parsed.volumeNanVisible).toBe(true);
    expect(parsed.xRange).toEqual([-0.5, 0.5]);
    expect(parsed.showSliceZ).toBe(true);
    expect(parsed.animProg).toBe(0.5);
    expect(parsed.ndSlices).toEqual([[2, 3], [0, 10]]);
    expect(parsed.customUnitScale).toBe(1.8);
    expect(parsed.customUnitOffset).toBe(32);
    expect(parsed.customUnitTarget).toBe("°F");
    expect(parsed.smoothSeam180).toBe(true);
  });

  it("disposes replaced remap textures via GlobalStore.setRemapTexture/setRemapBorders", () => {
    vi.useFakeTimers();
    const tex1 = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    const tex2 = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    const spy1 = vi.spyOn(tex1, "dispose");
    const spy2 = vi.spyOn(tex2, "dispose");

    useGlobalStore.getState().setRemapTexture(tex1);
    useGlobalStore.getState().setRemapTexture(tex2);
    expect(spy1).not.toHaveBeenCalled(); // deferred, not synchronous!
    vi.runAllTimers();
    expect(spy1).toHaveBeenCalledTimes(1);
    expect(spy2).not.toHaveBeenCalled();

    useGlobalStore.getState().setRemapTexture(undefined);
    vi.runAllTimers();
    expect(spy2).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("P0-08: NCFetcher returns fillValue=NaN for native backend and keeps _FillValue for non-native WASM", async () => {
    const fakeInfo = {
      shape: [4, 4],
      chunks: [4, 4],
      dtype: "float32",
      attributes: { _FillValue: 0, scale_factor: 0.01, add_offset: 273.15 },
    };
    useZarrStore.setState({
      ncModule: {
        isNative: true,
        getVariableInfo: async () => fakeInfo,
      },
    });
    const nativeMeta = await NCFetcher().getMetadata("sst");
    expect(Number.isNaN(nativeMeta.fillValue)).toBe(true);

    useZarrStore.setState({
      ncModule: {
        isNative: false,
        getVariableInfo: async () => fakeInfo,
      },
    });
    const wasmMeta = await NCFetcher().getMetadata("sst");
    expect(wasmMeta.fillValue).toBe(0);
    useZarrStore.setState({ ncModule: null });
  });

  it("P2-02: ColormapStore defers previous colormap texture disposal asynchronously (never synchronous)", () => {
    vi.useFakeTimers();
    const prevTex = useColormapStore.getState().colormap;
    const disposeSpy = vi.spyOn(prevTex, "dispose");

    useColormapStore.getState().setColormapName("viridis");
    expect(disposeSpy).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("P1-08: initPersistedPrefs returns a Promise", async () => {
    const p = initPersistedPrefs();
    expect(p).toBeInstanceOf(Promise);
    await expect(p).resolves.toBeUndefined();
  });
});
