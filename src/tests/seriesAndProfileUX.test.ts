// @vitest-environment jsdom
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import React from "react";
import { render, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import proj4 from "proj4";
import {
  TimeSeriesDrawer,
  computeDefaultTimeSeriesLayout,
  computeInMemoryRegionTimeSeries,
  computeTimeSeriesStats,
} from "@/components/elements/TimeSeriesDrawer";
import {
  DepthProfileDrawer,
  computeDefaultDepthProfileLayout,
  computeDepthProfileStats,
} from "@/components/elements/DepthProfileDrawer";
import {
  projectSurfaceMarkerToWorld,
  type SurfaceMarkerProjectionContext,
} from "@/components/elements/SurfaceMarkers";
import {
  RegionBoxTab,
  computeSpatialBoxDistribution,
} from "@/components/elements/RegionBoxTab";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useCacheStore } from "@/stores/CacheStore";
import {
  DEFAULT_CENTRAL_LON,
  DEFAULT_NATIVE_CRS,
  PROJECTION_PRESETS,
  computeVolumeLonShift,
} from "@/data/geo/projectionPresets";

// Minimal ResizeObserver polyfill for jsdom
class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === "undefined") {
  (globalThis as any).ResizeObserver = MockResizeObserver;
}

describe("Default TimeSeriesDrawer & DepthProfileDrawer layout non-overlap invariants", () => {
  for (const [vw, vh] of [
    [1920, 1080],
    [1440, 900],
    [1280, 768],
  ] as const) {
    it(`places TimeSeriesDrawer cleanly in lower-left quadrant and DepthProfileDrawer on right at ${vw}x${vh}`, () => {
      const ts = computeDefaultTimeSeriesLayout(vw, vh);
      const dp = computeDefaultDepthProfileLayout(vw, vh);

      // TimeSeriesDrawer clears left toolbar (<= 60px) and bottom-left XYZ gizmo + PointProbe (bottom >= 112px)
      expect(ts.x).toBeGreaterThanOrEqual(68);
      expect(vh - (ts.y + ts.h)).toBeGreaterThanOrEqual(110);
      expect(ts.w).toBeGreaterThanOrEqual(380);
      expect(ts.w).toBeLessThanOrEqual(540);
      expect(ts.h).toBeGreaterThanOrEqual(300);
      expect(ts.h).toBeLessThanOrEqual(345);

      // Leaves center of viewport unobstructed (right edge strictly left of viewport center)
      expect(ts.x + ts.w).toBeLessThan(vw * 0.5);

      // DepthProfileDrawer clears right toolbar (right >= 74px) and top colorbar (top >= 82px)
      expect(dp.y).toBe(82);
      expect(vw - (dp.x + dp.w)).toBeGreaterThanOrEqual(74);
      expect(dp.x).toBeGreaterThan(vw * 0.55);

      // Zero horizontal overlap between TimeSeriesDrawer and DepthProfileDrawer
      expect(ts.x + ts.w).toBeLessThan(dp.x);
    });
  }
});

describe("Area-weighted Global / Ocean Basin / Custom Region Box time series calculation", () => {
  it("computes exact cos(lat)-weighted global mean time series with linear trend", () => {
    // 4 timesteps x 2 latitudes (0° equator, 60°N) x 2 longitudes (-150°, 150°)
    // cos(0°) = 1.0, cos(60°) = 0.5 -> weighted mean = (1.0 * vEq + 0.5 * v60) / 1.5
    const lats = [0, 60];
    const lons = [-150, 150];
    const times = [0, 365, 730, 1095]; // 4 annual steps from 2000-01-01
    const raw = new Float32Array(4 * 2 * 2);
    for (let t = 0; t < 4; t++) {
      const vEq = 20 + t * 1.0; // equator
      const v60 = 5 + t * 1.0; // 60°N
      raw[t * 4 + 0 * 2 + 0] = vEq;
      raw[t * 4 + 0 * 2 + 1] = vEq;
      raw[t * 4 + 1 * 2 + 0] = v60;
      raw[t * 4 + 1 * 2 + 1] = v60;
    }

    const res = computeInMemoryRegionTimeSeries({
      rawArr: raw,
      shape: [4, 2, 2],
      rawYArray: lats,
      xArray: lons,
      timeArray: times,
      timeUnit: "days since 2000-01-01",
      mode: "global",
      zh: false,
    });

    expect(res.validCount).toBe(4);
    expect(res.cellCount).toBe(4);
    // Expected weighted mean at t=0: (20*1 + 5*0.5)/1.5 = 15.0 (NOT unweighted 12.5!)
    expect(res.values[0]).toBeCloseTo(15.0, 5);
    expect(res.values[1]).toBeCloseTo(16.0, 5);
    expect(res.values[2]).toBeCloseTo(17.0, 5);
    expect(res.values[3]).toBeCloseTo(18.0, 5);
    expect(res.trend).not.toBeNull();
    expect(res.trend!.slopePerYear).toBeCloseTo(1.0, 1);
  });

  it("isolates Ocean Basin cells accurately (North Pacific vs North Atlantic)", () => {
    // 2 timesteps x 2 lats x 2 lons:
    // (30°N, -150°W) = North Pacific (id=2), value 100
    // (30°N, -40°W)  = North Atlantic (id=3), value 300
    const lats = [30];
    const lons = [-150, -40];
    const raw = new Float32Array([100, 300, 110, 310]);

    const npac = computeInMemoryRegionTimeSeries({
      rawArr: raw,
      shape: [2, 1, 2],
      rawYArray: lats,
      xArray: lons,
      timeArray: [0, 1],
      mode: "basin",
      basinId: 2,
      zh: true,
    });
    expect(npac.label).toBe("北太平洋");
    expect(npac.values[0]).toBeCloseTo(100, 5);
    expect(npac.values[1]).toBeCloseTo(110, 5);

    const natl = computeInMemoryRegionTimeSeries({
      rawArr: raw,
      shape: [2, 1, 2],
      rawYArray: lats,
      xArray: lons,
      timeArray: [0, 1],
      mode: "basin",
      basinId: 3,
      zh: true,
    });
    expect(natl.label).toBe("北大西洋");
    expect(natl.values[0]).toBeCloseTo(300, 5);
    expect(natl.values[1]).toBeCloseTo(310, 5);
  });

  it("handles Custom Region Box including 0..360 grids and antimeridian-crossing boxes", () => {
    // 0..360 longitude grid: 160°E, 175°E, 190°E (-170°W), 210°E (-150°W), 300°E (-60°W)
    const lats = [0];
    const lons = [160, 175, 190, 210, 300];
    // 2 timesteps; cells at 175°E and 190°E (-170°W) have values 10 and 30; others 999
    const raw = new Float32Array([999, 10, 30, 999, 999, 999, 20, 40, 999, 999]);

    // Antimeridian-crossing box: 170°E to -165°W (includes 175°E and 190°E = -170°W)
    const res = computeInMemoryRegionTimeSeries({
      rawArr: raw,
      shape: [2, 1, 5],
      rawYArray: lats,
      xArray: lons,
      timeArray: [0, 1],
      mode: "bbox",
      bbox: [-5, 5, 170, -165],
      zh: false,
    });

    expect(res.cellCount).toBe(2);
    expect(res.values[0]).toBeCloseTo(20, 5);
    expect(res.values[1]).toBeCloseTo(30, 5);
  });

  it("uses canonical isLonInBox for prime-meridian crossing (350..10) and full-globe (0..360) boxes", () => {
    // 0..360 longitude grid: 5°E, 90°E, 180°E, 270°E, 355°E (-5°W)
    const lats = [0];
    const lons = [5, 90, 180, 270, 355];
    const raw = new Float32Array([
      10, 999, 999, 999, 30,
      20, 999, 999, 999, 40,
    ]);

    // Prime-meridian crossing box 350..10 (20° span): MUST include ONLY 355°E & 5°E (2 cells, NOT all 5!)
    const cross0 = computeInMemoryRegionTimeSeries({
      rawArr: raw,
      shape: [2, 1, 5],
      rawYArray: lats,
      xArray: lons,
      timeArray: [0, 1],
      mode: "bbox",
      bbox: [-10, 10, 350, 10],
      zh: false,
    });
    expect(cross0.cellCount).toBe(2);
    expect(cross0.values[0]).toBeCloseTo(20, 5);
    expect(cross0.values[1]).toBeCloseTo(30, 5);

    // Full-globe 0..360 box on half-degree 0..360 grid (no exact lon=0 cell): MUST include ALL 5 cells (NOT 0!)
    const lonsHalf = [0.5, 90.5, 180.5, 270.5, 359.5];
    const rawAll = new Float32Array([10, 20, 30, 40, 50, 15, 25, 35, 45, 55]);
    const full360 = computeInMemoryRegionTimeSeries({
      rawArr: rawAll,
      shape: [2, 1, 5],
      rawYArray: lats,
      xArray: lonsHalf,
      timeArray: [0, 1],
      mode: "bbox",
      bbox: [-10, 10, 0, 360],
      zh: false,
    });
    expect(full360.cellCount).toBe(5);
    expect(full360.values[0]).toBeCloseTo(30, 5);
    expect(full360.values[1]).toBeCloseTo(35, 5);
  });

  it("decodes 360_day and noleap CF calendars in computeInMemoryRegionTimeSeries", () => {
    const raw = new Float32Array([10, 20, 30]);
    const res360 = computeInMemoryRegionTimeSeries({
      rawArr: raw,
      shape: [3, 1, 1],
      rawYArray: [0],
      xArray: [150],
      timeArray: [0, 360, 720],
      timeUnit: "days since 2000-01-01",
      timeCalendar: "360_day",
      mode: "global",
      zh: false,
    });
    expect(res360.labels).toEqual(["2000-01", "2001-01", "2002-01"]);

    const resNoLeap = computeInMemoryRegionTimeSeries({
      rawArr: raw,
      shape: [3, 1, 1],
      rawYArray: [0],
      xArray: [150],
      timeArray: [0, 365, 730],
      timeUnit: "days since 2020-01-01",
      timeCalendar: "noleap",
      mode: "global",
      zh: false,
    });
    expect(resNoLeap.labels).toEqual(["2020-01", "2021-01", "2022-01"]);
  });
});

describe("Surface marker coordinate projection math (Sphere, FlatMap, Volume top surface)", () => {
  const baseCtx = (): SurfaceMarkerProjectionContext => ({
    plotType: "sphere",
    shape: { x: 2, y: 1, z: 2 },
    borderCompatible: true,
    xBounds: [-180, 180],
    yBounds: [-90, 90],
    unwrappedX: [-180, 180],
    yArrayAsc: [-90, 90],
    nonUniformY: false,
    globalLon: true,
    useProjected: false,
    projForward: null,
    polarHemisphere: undefined,
    isDepthVolume: true,
    flipDepthZ: true,
    lonShift: 0,
    xRange: [-1, 1],
    yRange: [-1, 1],
    zRange: [-1, 1],
  });

  it("places Sphere markers strictly on the surface at radius 1.012 matching Pelagic longitude sign", () => {
    const ctx = baseCtx();
    const eq0 = projectSurfaceMarkerToWorld({ lat: 0, lon: 0 }, ctx);
    expect(eq0).not.toBeNull();
    const r0 = Math.hypot(...eq0!.position);
    expect(r0).toBeCloseTo(1.012, 5);
    expect(eq0!.position[0]).toBeCloseTo(1.012, 5);
    expect(eq0!.position[1]).toBeCloseTo(0, 5);
    expect(eq0!.position[2]).toBeCloseTo(0, 5);

    const pole = projectSurfaceMarkerToWorld({ lat: 90, lon: 45 }, ctx);
    expect(pole).not.toBeNull();
    expect(pole!.position[1]).toBeCloseTo(1.012, 5);

    // 90°E -> radLon = -π/2 -> z = -r (matches Sphere.tsx: lonDeg = -atan2(z, x))
    const e90 = projectSurfaceMarkerToWorld({ lat: 0, lon: 90 }, ctx);
    expect(e90).not.toBeNull();
    expect(e90!.position[2]).toBeCloseTo(-1.012, 5);
  });

  it("places FlatMap markers at z = +0.015 honoring centralLon in projected EQC", () => {
    const eqcPreset = PROJECTION_PRESETS.find((p) => p.id === "eqc")!;
    const destCRS = eqcPreset.buildProj(DEFAULT_CENTRAL_LON); // -160°W centered
    const converter = proj4(DEFAULT_NATIVE_CRS, destCRS);
    const [xLeft] = converter.forward([19.999, 0]); // ~left edge of -160° centered map
    const [xRight] = converter.forward([20.001, 0]); // ~right edge
    const maxAbsX = Math.max(Math.abs(xLeft), Math.abs(xRight));
    const [, yTop] = converter.forward([DEFAULT_CENTRAL_LON, 90]);

    const ctx: SurfaceMarkerProjectionContext = {
      ...baseCtx(),
      plotType: "flat",
      useProjected: true,
      xBounds: [-maxAbsX, maxAbsX],
      yBounds: [-yTop, yTop],
      projForward: (pt) => converter.forward(pt),
    };

    // Marker at centralLon (-160°W, 0°) MUST project to x = 0, y = 0, z = +0.015!
    const center = projectSurfaceMarkerToWorld({ lat: 0, lon: DEFAULT_CENTRAL_LON }, ctx);
    expect(center).not.toBeNull();
    expect(center!.position[0]).toBeCloseTo(0, 3);
    expect(center!.position[1]).toBeCloseTo(0, 3);
    expect(center!.position[2]).toBeCloseTo(0.015, 5);

    // Marker at 148.5°E (left of -160°W central meridian by 51.5° -> fx = (180 - 51.5)/360 = 0.3569)
    const wp = projectSurfaceMarkerToWorld({ lat: 0, lon: 148.5 }, ctx);
    expect(wp).not.toBeNull();
    expect(wp!.position[0]).toBeCloseTo(-1 + 2 * (128.5 / 360), 2);
    expect(wp!.position[2]).toBeCloseTo(0.015, 5);
  });

  it("places Volume markers STRICTLY on the TOP surface (y = topSurfaceY + 0.015) honoring centralLon and zRange", () => {
    const lonShift = computeVolumeLonShift({
      lonMinDeg: -180,
      lonMaxDeg: 180,
      is360Deg: false,
      centralLon: DEFAULT_CENTRAL_LON, // -160°W
    });
    const ctx: SurfaceMarkerProjectionContext = {
      ...baseCtx(),
      plotType: "volume",
      shape: { x: 2, y: 1, z: 2 },
      isDepthVolume: true,
      flipDepthZ: true,
      lonShift,
      zRange: [-1, 1],
    };

    // At centralLon (-160°W) & equator (0°): world x = 0, world y = +1.015 (TOP SURFACE!), world z = 0
    const center = projectSurfaceMarkerToWorld({ lat: 0, lon: DEFAULT_CENTRAL_LON }, ctx);
    expect(center).not.toBeNull();
    expect(center!.position[0]).toBeCloseTo(0, 4);
    expect(center!.position[1]).toBeCloseTo(1.015, 5);
    expect(center!.position[2]).toBeCloseTo(0, 4);

    // At 148.5°E, 45°N: world x = (-0.5 + 128.5/360) * 2, world y = 1.015 (strictly top!), world z < 0 (north = back)
    const st = projectSurfaceMarkerToWorld({ lat: 45, lon: 148.5 }, ctx);
    expect(st).not.toBeNull();
    expect(st!.position[0]).toBeCloseTo((128.5 / 360 - 0.5) * 2, 3);
    expect(st!.position[1]).toBeCloseTo(1.015, 5);
    expect(st!.position[2]).toBeCloseTo(-0.25, 4);

    // When top of depth volume is clipped (zRange = [-0.5, 1]), marker tracks the clipped top surface (+0.515)
    const clipped = projectSurfaceMarkerToWorld(
      { lat: 0, lon: DEFAULT_CENTRAL_LON },
      { ...ctx, zRange: [-0.5, 1] }
    );
    expect(clipped).not.toBeNull();
    expect(clipped!.position[1]).toBeCloseTo(0.515, 5);
  });
});

describe("Summary stats helpers (TimeSeries, DepthProfile cline depth, SpatialBox distribution)", () => {
  it("computes TimeSeries summary stats accurately", () => {
    const s = computeTimeSeriesStats([10, 20, null, 30]);
    expect(s).not.toBeNull();
    expect(s!.n).toBe(3);
    expect(s!.mean).toBeCloseTo(20, 6);
    expect(s!.min).toBe(10);
    expect(s!.max).toBe(30);
    expect(s!.std).toBeCloseTo(Math.sqrt(200 / 3), 6);

    // Centered two-pass Float64 variance resists catastrophic cancellation for large-offset data
    const offsetSeries = computeTimeSeriesStats([1e9 + 1, 1e9 + 2, 1e9 + 3]);
    expect(offsetSeries).not.toBeNull();
    expect(offsetSeries!.std).toBeCloseTo(Math.sqrt(2 / 3), 6);

    const offsetProfile = computeDepthProfileStats([5, 50, 200], [1e9 + 1, 1e9 + 2, 1e9 + 3]);
    expect(offsetProfile).not.toBeNull();
    expect(offsetProfile!.std).toBeCloseTo(Math.sqrt(2 / 3), 6);
  });

  it("computes DepthProfile surface/bottom, extrema, and thermocline max-gradient depth", () => {
    // Sharp drop between 50m (25°C) and 100m (10°C) -> max |dT/dz| at midpoint 75m!
    const depths = [5, 50, 100, 500, 2000];
    const temps = [26, 25, 10, 6, 2];
    const stats = computeDepthProfileStats(depths, temps);
    expect(stats).not.toBeNull();
    expect(stats!.surfaceVal).toBe(26);
    expect(stats!.bottomVal).toBe(2);
    expect(stats!.minVal).toBe(2);
    expect(stats!.minDepth).toBe(2000);
    expect(stats!.maxVal).toBe(26);
    expect(stats!.maxDepth).toBe(5);
    expect(stats!.maxGradDepth).toBeCloseTo(75, 5);
  });

  it("computes SpatialBox percentiles and histogram cleanly", () => {
    const data = new Float32Array([10, 20, 30, 40]);
    const dist = computeSpatialBoxDistribution({
      data,
      shape: [2, 2],
      rawYArray: [0, 0],
      xArray: [120, 130],
      latMin: -10,
      latMax: 10,
      lonMin: 115,
      lonMax: 135,
      bins: 8,
    });
    expect(dist.validCount).toBe(4);
    expect(dist.mean).toBeCloseTo(25, 5);
    expect(dist.min).toBe(10);
    expect(dist.max).toBe(40);
    expect(dist.histCounts.reduce((a, b) => a + b, 0)).toBe(4);
  });
});

describe("TimeSeriesDrawer interaction: NO auto-extract when changing depth", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    usePlotStore.setState({
      selectTS: true,
      selectProfile: false,
      multiFileInfo: {
        fileCount: 24,
        skippedFiles: [],
        timeDim: "time",
        dateStart: "2000-01",
        dateEnd: "2001-12",
        yearMin: 2000,
        yearMax: 2001,
        tPerFile: 1,
        cadence: "monthly",
      },
      surfaceMarkers: [],
      customRegionBox: null,
    });
    useGlobalStore.setState({
      plotOn: true,
      variable: "OXY",
      units: ["umol/kg"],
      dataShape: [3, 4, 4],
      dimNames: ["time", "depth", "lat", "lon"],
      dimUnits: ["days since 2000-01-01", "m", "degrees_north", "degrees_east"],
      dimArrays: [
        Array.from({ length: 24 }, (_, i) => i * 30),
        [5, 50, 200],
        [-30, -10, 10, 30],
        [120, 140, 160, 180],
      ],
      axisDimArrays: [
        Array.from({ length: 24 }, (_, i) => i * 30),
        [5, 50, 200],
        [-30, -10, 10, 30],
        [120, 140, 160, 180],
      ],
      zMeta: [{ name: "OXY", shape: [24, 3, 4, 4] }],
      scalingFactors: [0],
      borderCompatible: true,
      initStore: "test-ds",
      activeIndices: [1, 2, 3],
    });
  });

  it("does NOT call getPointTimeSeries automatically when changing depth dropdown", async () => {
    const getPointTimeSeries = vi.fn().mockResolvedValue({
      variable: "OXY",
      lat: 10,
      lon: 140,
      latIdx: 2,
      lonIdx: 1,
      depth: 5,
      depthIdx: 0,
      depthUnit: "m",
      unit: "umol/kg",
      labels: ["2000-01", "2000-02", "2000-03", "2000-04"],
      xValues: [2000.0, 2000.08, 2000.16, 2000.25],
      values: [200, 202, 198, 205],
      validCount: 4,
      sampledCount: 4,
      totalCount: 4,
      trend: null,
      elapsedMs: 1,
    });
    useZarrStore.setState({
      ncModule: { getPointTimeSeries } as any,
      axisMapping: { z: 1, y: 2, x: 3 },
    });

    const { getByLabelText, getByPlaceholderText, getByText } = render(React.createElement(TimeSeriesDrawer));

    // Enter lat/lon and explicitly click Extract
    fireEvent.change(getByPlaceholderText("0.0"), { target: { value: "10" } });
    fireEvent.change(getByPlaceholderText("-150.0"), { target: { value: "140" } });
    fireEvent.click(getByText("提取"));

    await waitFor(() => expect(getPointTimeSeries).toHaveBeenCalledTimes(1));
    expect(getPointTimeSeries).toHaveBeenLastCalledWith(expect.objectContaining({ depthIdx: 0 }));

    // Now change depth selector from #1 (0) to #3 (2) -> MUST NOT trigger any auto-extraction!
    const depthSelect = getByLabelText("深度层") as HTMLSelectElement;
    fireEvent.change(depthSelect, { target: { value: "2" } });
    expect(depthSelect.value).toBe("2");

    // Wait a tick and verify ZERO additional extraction calls happened
    await new Promise((r) => setTimeout(r, 30));
    expect(getPointTimeSeries).toHaveBeenCalledTimes(1);

    // Explicitly clicking Extract now uses the newly chosen depthIdx = 2
    fireEvent.click(getByText("提取"));
    await waitFor(() => expect(getPointTimeSeries).toHaveBeenCalledTimes(2));
    expect(getPointTimeSeries).toHaveBeenLastCalledWith(expect.objectContaining({ depthIdx: 2 }));

    // Verify surface marker was synced to PlotStore
    const markers = usePlotStore.getState().surfaceMarkers;
    expect(markers.some((m) => m.kind === "timeseries" && m.lat === 10 && m.lon === 140)).toBe(true);
  });

  it("unifies RegionBoxTab with TimeSeriesDrawer via customRegionBox and one-click bridge button", () => {
    const dispatched: any[] = [];
    const listener = (ev: Event) => dispatched.push((ev as CustomEvent).detail);
    window.addEventListener("pelagic:open-timeseries", listener);

    const { getByText } = render(React.createElement(RegionBoxTab));
    fireEvent.click(getByText("黑潮延伸体"));
    expect(usePlotStore.getState().customRegionBox).toEqual({
      latMin: 28,
      latMax: 42,
      lonMin: 140,
      lonMax: 175,
    });

    fireEvent.click(getByText("送入时间序列"));
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      mode: "bbox",
      bbox: [28, 42, 140, 175],
      latMin: 28,
      latMax: 42,
      lonMin: 140,
      lonMax: 175,
      autoExtract: true,
    });

    window.removeEventListener("pelagic:open-timeseries", listener);
  });

  it("extracts Basin mean via getRegionTimeSeries, overlays with Point curve, and clears markers on resetNonce", async () => {
    const getPointTimeSeries = vi.fn().mockResolvedValue({
      variable: "OXY",
      lat: 10,
      lon: 140,
      latIdx: 2,
      lonIdx: 1,
      depth: 5,
      depthIdx: 0,
      depthUnit: "m",
      unit: "umol/kg",
      labels: ["2000-01", "2000-02", "2000-03", "2000-04"],
      xValues: [2000.0, 2000.08, 2000.16, 2000.25],
      values: [200, 202, 198, 205],
      validCount: 4,
      sampledCount: 4,
      totalCount: 4,
      trend: null,
      elapsedMs: 1,
    });
    const getRegionTimeSeries = vi.fn().mockResolvedValue({
      mode: "basin",
      label: "北太平洋",
      depth: 50,
      depthUnit: "m",
      unit: "umol/kg",
      labels: ["2000-01", "2000-02", "2000-03", "2000-04"],
      xValues: [2000.0, 2000.08, 2000.16, 2000.25],
      values: [180, 182, 181, 185],
      validCount: 4,
      cellCount: 320,
      trend: null,
    });
    useZarrStore.setState({
      ncModule: { getPointTimeSeries, getRegionTimeSeries } as any,
      axisMapping: { z: 1, y: 2, x: 3 },
    });

    const { getByPlaceholderText, getByText, getByLabelText } = render(React.createElement(TimeSeriesDrawer));

    // Plot point curve
    fireEvent.change(getByPlaceholderText("0.0"), { target: { value: "10" } });
    fireEvent.change(getByPlaceholderText("-150.0"), { target: { value: "140" } });
    fireEvent.click(getByText("提取"));
    await waitFor(() => expect(getPointTimeSeries).toHaveBeenCalledTimes(1));

    // Switch to Basin mode, select Indian Ocean (id=4), and extract
    fireEvent.click(getByText("海盆均值"));
    const basinSelect = getByLabelText("选择海盆") as HTMLSelectElement;
    // Verify unambiguous full basin names are present
    expect(basinSelect.textContent).toContain("北太平洋");
    expect(basinSelect.textContent).toContain("南太平洋");
    expect(basinSelect.textContent).toContain("北大西洋");
    expect(basinSelect.textContent).toContain("南大西洋");
    expect(basinSelect.textContent).toContain("印度洋");
    expect(basinSelect.textContent).toContain("南大洋");
    expect(basinSelect.textContent).toContain("北冰洋");

    fireEvent.change(basinSelect, { target: { value: "4" } });
    fireEvent.click(getByText("提取海盆"));
    await waitFor(() => expect(getRegionTimeSeries).toHaveBeenCalledTimes(1));
    expect(getRegionTimeSeries).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: "basin", basinId: 4 })
    );

    // Point marker should remain synced while basin curve is overlaid
    expect(usePlotStore.getState().surfaceMarkers).toHaveLength(1);

    // Full reset via resetNonce clears both curves and surface markers
    act(() => {
      usePlotStore.getState().bumpResetNonce();
    });
    await waitFor(() => expect(usePlotStore.getState().surfaceMarkers).toHaveLength(0));
  });

  it("DepthProfileDrawer supports map-pick pause/resume toggle and syncs distinct profile surface markers", async () => {
    const getPointProfile = vi.fn().mockResolvedValue({
      variable: "OXY",
      lat: 10,
      lon: 140,
      latIdx: 2,
      lonIdx: 1,
      timeIdx: 0,
      timeLabel: "2000-01",
      depthUnit: "m",
      unit: "umol/kg",
      depths: [5, 50, 200],
      values: [210, 175, 110],
      validCount: 3,
      totalCount: 3,
      min: 110,
      max: 210,
      mean: 165,
      surfaceVal: 210,
      bottomVal: 110,
      elapsedMs: 1,
    });
    usePlotStore.setState({ selectTS: false, selectProfile: true, surfaceMarkers: [] });
    useZarrStore.setState({
      ncModule: { getPointProfile } as any,
      axisMapping: { z: 1, y: 2, x: 3 },
      ndSlices: [
        [0, 1],
        [0, 3],
        [0, 4],
        [0, 4],
      ],
    });

    const { getByText } = render(React.createElement(DepthProfileDrawer));

    // Picking is active by default -> map click extracts profile & adds a 'profile' marker
    act(() => {
      window.dispatchEvent(new CustomEvent("pelagic:pick-depth-profile", { detail: { lat: 10, lon: 140 } }));
    });
    await waitFor(() => expect(getPointProfile).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const m = usePlotStore.getState().surfaceMarkers;
      expect(m.some((x) => x.kind === "profile" && x.lat === 10 && x.lon === 140)).toBe(true);
    });

    // Toggle map-picking OFF -> subsequent map click must be ignored
    fireEvent.click(getByText("选点"));
    act(() => {
      window.dispatchEvent(new CustomEvent("pelagic:pick-depth-profile", { detail: { lat: -10, lon: 160 } }));
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(getPointProfile).toHaveBeenCalledTimes(1);

    // Toggle map-picking back ON -> map click extracts again
    fireEvent.click(getByText("选点"));
    act(() => {
      window.dispatchEvent(new CustomEvent("pelagic:pick-depth-profile", { detail: { lat: -10, lon: 160 } }));
    });
    await waitFor(() => expect(getPointProfile).toHaveBeenCalledTimes(2));
  });

  it("applies active zSlice[0] offset to backend depthIdx in TimeSeriesDrawer for point and region endpoints", async () => {
    const getPointTimeSeries = vi.fn().mockResolvedValue({
      variable: "OXY",
      lat: 10,
      lon: 140,
      latIdx: 2,
      lonIdx: 1,
      depth: 40,
      depthIdx: 7,
      depthUnit: "m",
      unit: "umol/kg",
      labels: ["2000-01", "2000-02", "2000-03", "2000-04"],
      xValues: [2000.0, 2000.08, 2000.16, 2000.25],
      values: [190, 192, 189, 195],
      validCount: 4,
      sampledCount: 4,
      totalCount: 4,
      trend: null,
      elapsedMs: 1,
    });
    const getRegionTimeSeries = vi.fn().mockResolvedValue({
      mode: "global",
      label: "Global Mean",
      depth: 40,
      depthUnit: "m",
      unit: "umol/kg",
      labels: ["2000-01", "2000-02", "2000-03", "2000-04"],
      xValues: [2000.0, 2000.08, 2000.16, 2000.25],
      values: [175, 176, 174, 178],
      validCount: 4,
      cellCount: 16,
      trend: null,
    });

    // 12 depth levels [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60], sliced to [5, 10] => displays [30, 35, 40, 45, 50]
    const allDepths = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60];
    usePlotStore.setState({
      selectTS: true,
      selectProfile: false,
      zSlice: [5, 10],
      surfaceMarkers: [],
      customRegionBox: null,
    });
    useGlobalStore.setState({
      plotOn: true,
      variable: "OXY",
      units: ["umol/kg"],
      dataShape: [5, 4, 4],
      dimNames: ["time", "depth", "lat", "lon"],
      dimUnits: ["days since 2000-01-01", "m", "degrees_north", "degrees_east"],
      dimArrays: [
        Array.from({ length: 24 }, (_, i) => i * 30),
        allDepths,
        [-30, -10, 10, 30],
        [120, 140, 160, 180],
      ],
      axisDimArrays: [
        Array.from({ length: 24 }, (_, i) => i * 30),
        allDepths,
        [-30, -10, 10, 30],
        [120, 140, 160, 180],
      ],
      zMeta: [{ name: "OXY", shape: [24, 12, 4, 4] }],
    });
    useZarrStore.setState({
      ncModule: { getPointTimeSeries, getRegionTimeSeries } as any,
      axisMapping: { z: 1, y: 2, x: 3 },
      zSlice: [5, 10],
      ndSlices: [
        [0, 1],
        [5, 10],
        [0, 4],
        [0, 4],
      ],
    });

    const { getByLabelText, getByPlaceholderText, getByText } = render(React.createElement(TimeSeriesDrawer));

    // Select 3rd layer in sliced dropdown (local idx = 2 => 40.0 m => true dataset depthIdx = 5 + 2 = 7!)
    const depthSelect = getByLabelText("深度层") as HTMLSelectElement;
    expect(depthSelect.options[2].textContent).toContain("40.0");
    fireEvent.change(depthSelect, { target: { value: "2" } });

    // Point time series MUST send depthIdx: 7
    fireEvent.change(getByPlaceholderText("0.0"), { target: { value: "10" } });
    fireEvent.change(getByPlaceholderText("-150.0"), { target: { value: "140" } });
    fireEvent.click(getByText("提取"));
    await waitFor(() => expect(getPointTimeSeries).toHaveBeenCalledTimes(1));
    expect(getPointTimeSeries).toHaveBeenLastCalledWith(expect.objectContaining({ depthIdx: 7 }));

    // Global region time series MUST also send depthIdx: 7
    fireEvent.click(getByText("全球均值"));
    fireEvent.click(getByText("提取全球均值"));
    await waitFor(() => expect(getRegionTimeSeries).toHaveBeenCalledTimes(1));
    expect(getRegionTimeSeries).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "global", depthIdx: 7 }));
  });

  it("decodes noleap CF calendar metadata in TimeSeriesDrawer in-memory extraction", async () => {
    // 3 annual steps on noleap calendar across leap year 2020: days [0, 365, 730] since 2020-01-01
    // Standard Gregorian would decode 365 -> 2020-12 and 730 -> 2021-12; noleap MUST yield 2020-01, 2021-01, 2022-01!
    const raw = new Float32Array([200, 205, 210]);
    const storeKey = "noleap-ts-ds";
    useCacheStore.getState().cache.clear();
    useCacheStore.getState().cache.set(`${storeKey}_OXY`, { data: raw, compressed: false });

    usePlotStore.setState({
      selectTS: true,
      selectProfile: false,
      multiFileInfo: null,
      zSlice: [0, null],
      ySlice: [0, null],
      xSlice: [0, null],
      surfaceMarkers: [],
      customRegionBox: null,
    });
    useGlobalStore.setState({
      plotOn: true,
      variable: "OXY",
      units: ["umol/kg"],
      dataShape: [3, 1, 1],
      dimNames: ["time", "lat", "lon"],
      dimUnits: ["days since 2020-01-01", "degrees_north", "degrees_east"],
      dimArrays: [[0, 365, 730], [10], [140]],
      axisDimArrays: [[0, 365, 730], [10], [140]],
      zMeta: [
        {
          name: "OXY",
          shape: [3, 1, 1],
          dims: [
            { name: "time", len: 3, units: "days since 2020-01-01", calendar: "noleap" },
            { name: "lat", len: 1, units: "degrees_north" },
            { name: "lon", len: 1, units: "degrees_east" },
          ],
        },
      ],
      scalingFactors: [0],
      borderCompatible: true,
      initStore: storeKey,
      activeIndices: [0, 1, 2],
    });
    useZarrStore.setState({
      ncModule: null,
      axisMapping: { z: 0, y: 1, x: 2 },
      zSlice: [0, null],
      ndSlices: [],
      activeCacheKeys: { [`${storeKey}::OXY`]: `${storeKey}_OXY` },
    });

    const { container, getByPlaceholderText, getByText } = render(React.createElement(TimeSeriesDrawer));
    fireEvent.change(getByPlaceholderText("0.0"), { target: { value: "10" } });
    fireEvent.change(getByPlaceholderText("-150.0"), { target: { value: "140" } });
    fireEvent.click(getByText("提取"));

    await waitFor(() => {
      const svg = container.querySelector('svg[data-chart="time-series"]');
      expect(svg).toBeTruthy();
      expect(svg!.textContent).toContain("2020-01");
      expect(svg!.textContent).toContain("2022-01");
      expect(svg!.textContent).not.toContain("2021-12");
    });

    useCacheStore.getState().cache.clear();
  });
});
