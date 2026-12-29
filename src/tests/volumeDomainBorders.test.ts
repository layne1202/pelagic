import { describe, expect, it, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  computeVolumeDepthBorderZ,
  detectVolumeAxisLayout,
  detectVolumeVerticalDomain,
  estimateSurfaceLandOceanCoverage,
  resolveVolumeBorderSurface,
} from "@/lib/axisOrientation";
import { computeVolumeDepthRevealZRange } from "@/lib/cinematicCamera";
import { lookupBasinId } from "@/lib/oceanBasins";
import { usePlotStore } from "@/stores/PlotStore";

function makeGlobalGrid(nz: number, ny = 90, nx = 180) {
  const latArr = Array.from({ length: ny }, (_, j) => -89 + (j * 178) / (ny - 1));
  const lonArr = Array.from({ length: nx }, (_, i) => -179 + (i * 358) / (nx - 1));
  const shape = [nz, ny, nx];
  return { latArr, lonArr, shape, ny, nx };
}

function fillGlobalCube(
  nz: number,
  ny: number,
  nx: number,
  latArr: number[],
  lonArr: number[],
  valueFn: (z: number, isOcean: boolean) => number
): Float32Array {
  const data = new Float32Array(nz * ny * nx);
  const plane = ny * nx;
  for (let j = 0; j < ny; j++) {
    const lat = latArr[j];
    for (let i = 0; i < nx; i++) {
      const isOcean = lookupBasinId(lonArr[i], lat) !== 0;
      for (let k = 0; k < nz; k++) {
        data[k * plane + j * nx + i] = valueFn(k, isOcean);
      }
    }
  }
  return data;
}

describe("estimateSurfaceLandOceanCoverage (fast strided basin sampling)", () => {
  it("distinguishes ocean-masked, global land+ocean, and land-only 3D grids accurately", () => {
    const { latArr, lonArr, shape, ny, nx } = makeGlobalGrid(6, 90, 180);

    // 1. Ocean-masked GEOXYGEN-style OXY(depth, lat, lon): valid on ocean, NaN on land
    const oceanData = fillGlobalCube(6, ny, nx, latArr, lonArr, (_k, isOcean) =>
      isOcean ? 215.0 : NaN
    );
    const oceanCov = estimateSurfaceLandOceanCoverage(oceanData, shape, latArr, lonArr);
    expect(oceanCov.landSamples).toBeGreaterThan(200);
    expect(oceanCov.oceanSamples).toBeGreaterThan(500);
    expect(oceanCov.landValidRatio).toBe(0);
    expect(oceanCov.oceanValidRatio).toBe(1);

    // 2. Global atmospheric O2(depth, lat, lon): valid everywhere over both land & ocean
    const globalAtmosData = fillGlobalCube(6, ny, nx, latArr, lonArr, () => 20.95);
    const globalCov = estimateSurfaceLandOceanCoverage(globalAtmosData, shape, latArr, lonArr);
    expect(globalCov.landValidRatio).toBe(1);
    expect(globalCov.oceanValidRatio).toBe(1);

    // 3. Land-only 3D dataset: valid on continents, NaN on ocean
    const landOnlyData = fillGlobalCube(6, ny, nx, latArr, lonArr, (_k, isOcean) =>
      isOcean ? NaN : 310.0
    );
    const landCov = estimateSurfaceLandOceanCoverage(landOnlyData, shape, latArr, lonArr);
    expect(landCov.landValidRatio).toBe(1);
    expect(landCov.oceanValidRatio).toBe(0);
  });

  it("handles inland regional land-only domains (zero ocean points), fillValue, and seafloor-first fallback", () => {
    // Regional inland China box (28°N..42°N, 92°E..112°E) -> 100% land
    const ny = 30;
    const nx = 40;
    const latArr = Array.from({ length: ny }, (_, j) => 28 + (j * 14) / (ny - 1));
    const lonArr = Array.from({ length: nx }, (_, i) => 92 + (i * 20) / (nx - 1));
    const data = new Float32Array(4 * ny * nx).fill(420.5);
    const cov = estimateSurfaceLandOceanCoverage(data, [4, ny, nx], latArr, lonArr);
    expect(cov.landSamples).toBeGreaterThan(0);
    expect(cov.oceanSamples).toBe(0);
    expect(cov.landValidRatio).toBe(1);
    expect(cov.oceanValidRatio).toBeNull();

    // Seafloor-first ocean cube (z=0 all NaN, z=nz-1 ocean valid, land = fillValue -9999)
    const g = makeGlobalGrid(5, 60, 120);
    const seafloorFirst = fillGlobalCube(5, g.ny, g.nx, g.latArr, g.lonArr, (k, isOcean) => {
      if (k === 0) return NaN;
      return isOcean ? 280.0 : -9999;
    });
    const fbCov = estimateSurfaceLandOceanCoverage(seafloorFirst, g.shape, g.latArr, g.lonArr, {
      fillValue: -9999,
    });
    expect(fbCov.landValidRatio).toBe(0);
    expect(fbCov.oceanValidRatio).toBe(1);
  });

  it("returns null ratios safely for non-geographic projected meter coordinates", () => {
    const latMeters = Array.from({ length: 40 }, (_, j) => -5_000_000 + j * 250_000);
    const lonMeters = Array.from({ length: 40 }, (_, i) => -5_000_000 + i * 250_000);
    const arr = new Float32Array(2 * 40 * 40).fill(1.0);
    const cov = estimateSurfaceLandOceanCoverage(arr, [2, 40, 40], latMeters, lonMeters);
    expect(cov.landValidRatio).toBeNull();
    expect(cov.oceanValidRatio).toBeNull();
  });
});

describe("detectVolumeVerticalDomain (ocean depth vs atmosphere height/pressure vs land)", () => {
  it("classifies ocean-masked OXY(depth, lat, lon) as ocean_depth with top borders and flipVerticalZ=true", () => {
    const { latArr, lonArr, shape, ny, nx } = makeGlobalGrid(8, 60, 120);
    const oxyOcean = fillGlobalCube(8, ny, nx, latArr, lonArr, (_k, isOcean) =>
      isOcean ? 180.0 : NaN
    );
    const cov = estimateSurfaceLandOceanCoverage(oxyOcean, shape, latArr, lonArr);
    const info = detectVolumeVerticalDomain({
      dimName: "depth",
      dimUnit: "m",
      zArray: [5, 20, 50, 100, 300, 1000, 3000, 5500],
      landValidRatio: cov.landValidRatio,
      oceanValidRatio: cov.oceanValidRatio,
      varName: "OXY",
    });

    expect(info.domain).toBe("ocean_depth");
    expect(info.defaultBorderSurface).toBe("top");
    expect(info.flipVerticalZ).toBe(true);
    expect(info.axisLabelEn).toBe("depth");
    expect(info.axisLabelZh).toBe("depth");
  });

  it("keeps ocean-only variables (thetao, salinity) and dbar pressure units as ocean_depth even if land has filler zeros", () => {
    const infoThetao = detectVolumeVerticalDomain({
      dimName: "depth",
      dimUnit: "m",
      zArray: [5, 50, 500, 4000],
      landValidRatio: 1.0,
      oceanValidRatio: 1.0,
      varName: "thetao",
    });
    expect(infoThetao.domain).toBe("ocean_depth");
    expect(infoThetao.defaultBorderSurface).toBe("top");
    expect(infoThetao.flipVerticalZ).toBe(true);

    const infoDbar = detectVolumeVerticalDomain({
      dimName: "lev",
      dimUnit: "dbar",
      zArray: [5, 50, 500, 4000],
      landValidRatio: 0.9,
      oceanValidRatio: 1.0,
      varName: "temp",
    });
    expect(infoDbar.domain).toBe("ocean_depth");
    expect(infoDbar.defaultBorderSurface).toBe("top");
    expect(infoDbar.flipVerticalZ).toBe(true);
  });

  it("classifies global land+ocean atmospheric O2 with dim named 'depth' or 'lev' (in m/km) as atmosphere_height at bottom", () => {
    const { latArr, lonArr, shape, ny, nx } = makeGlobalGrid(8, 60, 120);
    const atmosO2 = fillGlobalCube(8, ny, nx, latArr, lonArr, () => 20.95);
    const cov = estimateSurfaceLandOceanCoverage(atmosO2, shape, latArr, lonArr);

    // Dim named "depth" in meters [0..20000]
    const depthNamedAtmos = detectVolumeVerticalDomain({
      dimName: "depth",
      dimUnit: "m",
      zArray: [0, 500, 1500, 3000, 6000, 10000, 15000, 20000],
      landValidRatio: cov.landValidRatio,
      oceanValidRatio: cov.oceanValidRatio,
      varName: "O2",
    });
    expect(depthNamedAtmos.domain).toBe("atmosphere_height");
    expect(depthNamedAtmos.defaultBorderSurface).toBe("bottom");
    expect(depthNamedAtmos.flipVerticalZ).toBe(false);
    expect(depthNamedAtmos.axisLabelEn).toBe("height");
    expect(depthNamedAtmos.axisLabelZh).toBe("高度");

    // Dim named "lev" in km [0..20]
    const levKmAtmos = detectVolumeVerticalDomain({
      dimName: "lev",
      dimUnit: "km",
      zArray: [0, 2, 5, 8, 11, 14, 17, 20],
      landValidRatio: cov.landValidRatio,
      oceanValidRatio: cov.oceanValidRatio,
      varName: "OXY",
    });
    expect(levKmAtmos.domain).toBe("atmosphere_height");
    expect(levKmAtmos.defaultBorderSurface).toBe("bottom");
    expect(levKmAtmos.flipVerticalZ).toBe(false);
    expect(levKmAtmos.axisLabelEn).toBe("height");
    expect(levKmAtmos.axisLabelZh).toBe("高度");

    // Descending atmospheric height [20000..0] must flip so 0 m is at bottom and 20000 m is at top
    const descAtmos = detectVolumeVerticalDomain({
      dimName: "depth",
      dimUnit: "m",
      zArray: [20000, 15000, 10000, 6000, 3000, 1500, 500, 0],
      landValidRatio: cov.landValidRatio,
      oceanValidRatio: cov.oceanValidRatio,
      varName: "O2",
    });
    expect(descAtmos.domain).toBe("atmosphere_height");
    expect(descAtmos.defaultBorderSurface).toBe("bottom");
    expect(descAtmos.flipVerticalZ).toBe(true);
    expect(descAtmos.axisLabelEn).toBe("height");
    expect(descAtmos.axisLabelZh).toBe("高度");
  });

  it("classifies land-only 3D data as land_vertical with bottom borders and 'height'/'高度' labels", () => {
    const { latArr, lonArr, shape, ny, nx } = makeGlobalGrid(6, 60, 120);
    const landOnly = fillGlobalCube(6, ny, nx, latArr, lonArr, (_k, isOcean) =>
      isOcean ? NaN : 412.0
    );
    const cov = estimateSurfaceLandOceanCoverage(landOnly, shape, latArr, lonArr);

    const info = detectVolumeVerticalDomain({
      dimName: "depth",
      dimUnit: "m",
      zArray: [10, 50, 200, 500, 1500, 3000],
      landValidRatio: cov.landValidRatio,
      oceanValidRatio: cov.oceanValidRatio,
      varName: "CO2",
    });
    expect(info.domain).toBe("land_vertical");
    expect(info.defaultBorderSurface).toBe("bottom");
    expect(info.flipVerticalZ).toBe(false);
    expect(info.axisLabelEn).toBe("height");
    expect(info.axisLabelZh).toBe("高度");

    // Inland regional box (oceanValidRatio === null)
    const regional = detectVolumeVerticalDomain({
      dimName: "lev",
      dimUnit: "m",
      zArray: [0, 100, 500, 2000],
      landValidRatio: 0.96,
      oceanValidRatio: null,
      varName: "PM25",
    });
    expect(regional.domain).toBe("land_vertical");
    expect(regional.defaultBorderSurface).toBe("bottom");
    expect(regional.flipVerticalZ).toBe(false);
    expect(regional.axisLabelEn).toBe("height");
    expect(regional.axisLabelZh).toBe("高度");
  });

  it("classifies pressure-level atmospheric data (plev in hPa) at bottom with 1000 hPa at bottom and 10 hPa at top", () => {
    expect(detectVolumeAxisLayout("plev", "hPa")).toBe("depth");
    expect(detectVolumeAxisLayout("isobaric", "mb")).toBe("depth");
    expect(detectVolumeAxisLayout("height", "m")).toBe("depth");

    // Surface-first [1000..10] hPa: 1000 is index 0 -> belongs at bottom -> flipVerticalZ = false
    const surfaceFirst = detectVolumeVerticalDomain({
      dimName: "plev",
      dimUnit: "hPa",
      zArray: [1000, 925, 850, 700, 500, 300, 200, 100, 50, 10],
      varName: "o3",
    });
    expect(surfaceFirst.domain).toBe("atmosphere_pressure");
    expect(surfaceFirst.defaultBorderSurface).toBe("bottom");
    expect(surfaceFirst.flipVerticalZ).toBe(false);
    expect(surfaceFirst.axisLabelEn).toBe("plev");
    expect(surfaceFirst.axisLabelZh).toBe("气压");

    // TOA-first [10..1000] hPa: 10 is index 0 -> must flip so 10 is at top & 1000 at bottom -> flipVerticalZ = true
    const toaFirst = detectVolumeVerticalDomain({
      dimName: "plev",
      dimUnit: "hPa",
      zArray: [10, 50, 100, 200, 300, 500, 700, 850, 925, 1000],
      varName: "o3",
    });
    expect(toaFirst.domain).toBe("atmosphere_pressure");
    expect(toaFirst.defaultBorderSurface).toBe("bottom");
    expect(toaFirst.flipVerticalZ).toBe(true);
    expect(toaFirst.axisLabelEn).toBe("plev");
    expect(toaFirst.axisLabelZh).toBe("气压");

    // Generic dim name "lev" with pressure unit "hPa" gets clean "pressure"/"气压" label
    const genericPres = detectVolumeVerticalDomain({
      dimName: "lev",
      dimUnit: "hPa",
      zArray: [1000, 500, 100],
    });
    expect(genericPres.domain).toBe("atmosphere_pressure");
    expect(genericPres.axisLabelEn).toBe("pressure");
    expect(genericPres.axisLabelZh).toBe("气压");
  });

  it("supports explicit height/altitude dimensions without requiring coverage sampling", () => {
    const h = detectVolumeVerticalDomain({
      dimName: "height",
      dimUnit: "m",
      zArray: [0, 500, 2000, 10000],
    });
    expect(h.domain).toBe("atmosphere_height");
    expect(h.defaultBorderSurface).toBe("bottom");
    expect(h.flipVerticalZ).toBe(false);
    expect(h.axisLabelEn).toBe("height");
    expect(h.axisLabelZh).toBe("高度");
  });
});

describe("resolveVolumeBorderSurface & PlotStore volumeBorderPlacement override", () => {
  beforeEach(() => {
    usePlotStore.setState({ volumeBorderPlacement: "auto" });
  });

  it("follows auto defaults and lets manual top/bottom override cleanly", () => {
    expect(resolveVolumeBorderSurface("auto", "top")).toBe("top");
    expect(resolveVolumeBorderSurface("auto", "bottom")).toBe("bottom");
    expect(resolveVolumeBorderSurface(undefined, "bottom")).toBe("bottom");

    expect(resolveVolumeBorderSurface("top", "bottom")).toBe("top");
    expect(resolveVolumeBorderSurface("bottom", "top")).toBe("bottom");

    expect(usePlotStore.getState().volumeBorderPlacement).toBe("auto");
    usePlotStore.getState().setVolumeBorderPlacement("bottom");
    expect(
      resolveVolumeBorderSurface(usePlotStore.getState().volumeBorderPlacement, "top")
    ).toBe("bottom");
    usePlotStore.getState().setVolumeBorderPlacement("top");
    expect(
      resolveVolumeBorderSurface(usePlotStore.getState().volumeBorderPlacement, "bottom")
    ).toBe("top");
  });
});

describe("Component integration checks for CountryBorders, AxisLines, and UVCube", () => {
  it("wires CountryBorders with domain-aware bottom placement, architectural ground plate, and high-contrast strokes", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../components/plots/CountryBorders.tsx"),
      "utf8"
    );
    expect(src).toContain("detectVolumeVerticalDomain");
    expect(src).toContain("estimateSurfaceLandOceanCoverage");
    expect(src).toContain("resolveVolumeBorderSurface");
    expect(src).toContain("computeVolumeDepthBorderZ");
    expect(src).toContain("volumeBorderPlacement");
    expect(src).toContain("0.004");
    expect(src).toContain("#0b1220");
    expect(src).toContain("#f1f5f9");
    expect(src).toContain("#cbd5e1");
    expect(src).toContain("#1e293b");
    expect(src).toContain("depthWrite: false");
  });

  it("pins ocean top coastlines strictly to the sea surface across every frame of progressive depth-stack reveal", () => {
    const depthLen = 176;
    const depthScale = 1.0; // shape.z / 2 for standard 2-unit cube
    const frames = [0, 5, 30, 88, 140, 175];

    for (const stepIdx of frames) {
      const zRange = computeVolumeDepthRevealZRange({
        depthLen,
        dStart: 0,
        dEnd: depthLen - 1,
        stepIdx,
        flipDepthZ: true,
      });
      const borderZ = computeVolumeDepthBorderZ({
        borderSurface: "top",
        flipVerticalZ: true,
        zRange,
        depthScale,
      });
      // Volume rendered bounds in local Z: [volBottom, volTop]
      const volBottom = -zRange[1] * depthScale;
      const volTop = -zRange[0] * depthScale;

      // Coastline must stay rigidly anchored at the top sea surface (+1.004) on EVERY frame,
      // strictly above volTop (zero piercing, zero detachment below the slab).
      expect(volTop).toBeCloseTo(1.0, 6);
      expect(borderZ).toBeCloseTo(1.004, 6);
      expect(borderZ).toBeGreaterThan(volTop);
      expect(borderZ).toBeGreaterThan(volBottom);
    }

    // Sub-range depth reveal (e.g., 200 m -> 5300 m, starting at dStart=20):
    // Coastline stays anchored to the revealed top face -zRange[0] * depthScale + 0.004.
    const subStartRange = computeVolumeDepthRevealZRange({
      depthLen,
      dStart: 20,
      dEnd: 175,
      stepIdx: 20,
      flipDepthZ: true,
    });
    const subEndRange = computeVolumeDepthRevealZRange({
      depthLen,
      dStart: 20,
      dEnd: 175,
      stepIdx: 175,
      flipDepthZ: true,
    });
    const expectedTop = -subStartRange[0] * depthScale + 0.004;
    expect(
      computeVolumeDepthBorderZ({
        borderSurface: "top",
        flipVerticalZ: true,
        zRange: subStartRange,
        depthScale,
      })
    ).toBeCloseTo(expectedTop, 6);
    expect(
      computeVolumeDepthBorderZ({
        borderSurface: "top",
        flipVerticalZ: true,
        zRange: subEndRange,
        depthScale,
      })
    ).toBeCloseTo(expectedTop, 6);

    // Non-flipped ocean depth (descending zArray: flipVerticalZ = false) keeps top at +zRange[1] * depthScale + 0.004
    const nonFlipRange = computeVolumeDepthRevealZRange({
      depthLen: 40,
      dStart: 0,
      dEnd: 39,
      stepIdx: 0,
      flipDepthZ: false,
    });
    expect(
      computeVolumeDepthBorderZ({
        borderSurface: "top",
        flipVerticalZ: false,
        zRange: nonFlipRange,
        depthScale,
      })
    ).toBeCloseTo(1.004, 6);

    // Atmospheric bottom placement stays strictly below bottom face for both ascending & descending vertical axes
    expect(
      computeVolumeDepthBorderZ({
        borderSurface: "bottom",
        flipVerticalZ: false,
        zRange: [-1, 0.2],
        depthScale: 1.5,
      })
    ).toBeCloseTo(-1.504, 6);
    expect(
      computeVolumeDepthBorderZ({
        borderSurface: "bottom",
        flipVerticalZ: true,
        zRange: [-1, 0.2],
        depthScale: 1.5,
      })
    ).toBeCloseTo(-0.304, 6);
  });

  it("wires UVCube to synchronize domain-aware flipVerticalZ into u.flipDepthZ.value", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../components/plots/UVCube.tsx"),
      "utf8"
    );
    expect(src).toContain("detectVolumeVerticalDomain");
    expect(src).toContain("estimateSurfaceLandOceanCoverage");
    expect(src).toContain("u.flipDepthZ.value");
  });

  it("wires AxisLines to use domain-aware verticalAxisTitle and flipVerticalZ-aligned ticks", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../components/plots/AxisLines.tsx"),
      "utf8"
    );
    expect(src).toContain("detectVolumeVerticalDomain");
    expect(src).toContain("estimateSurfaceLandOceanCoverage");
    expect(src).toContain("verticalAxisTitle");
    expect(src).toContain("verticalDomain.flipVerticalZ");
  });
});
