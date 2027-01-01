// @vitest-environment jsdom
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { render, fireEvent, cleanup, act, waitFor } from "@testing-library/react";

// Mock R3F invalidate + GPU texture makers cleanly in jsdom
vi.mock("@react-three/fiber", () => ({
  invalidate: vi.fn(),
}));
vi.mock("@/gpu/textures", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    ArrayToTexture: vi.fn(() => [{ dispose: vi.fn() }]),
    createDataTexture: vi.fn(),
  };
});

import { OceanAnalysisPanel } from "@/components/elements/OceanAnalysisPanel";
import {
  CUSTOM_REGIONS_STORAGE_KEY,
  RegionBoxTab,
  computeSpatialBoxDistribution,
} from "@/components/elements/RegionBoxTab";
import {
  guessSmartThreshold,
  orderAndTrimSectionCoords,
} from "@/components/elements/VerticalDiagTab";
import { HovmollerPanel } from "@/components/elements/HovmollerPanel";
import {
  ScientificHeatmapChart,
  ScientificLineBandChart,
  buildColormapLUT,
  buildPhysicalAxisMapping,
  computeNiceLevels,
  csvSafeCell as chartCsvSafeCell,
  detectDailyTimeLabels,
  extractMarchingSquaresContours,
  formatAxisCoord,
  physicalFracToRowIndex,
  rowIndexToPhysicalFrac,
} from "@/components/elements/Scientific2DChart";
import { getDisplayUnitOpts, getOperationLabel, shouldFlipFlatY } from "@/components/elements/colorbarUtils";
import { TimeSeriesDrawer, csvSafeCell } from "@/components/elements/TimeSeriesDrawer";
import { DepthProfileDrawer } from "@/components/elements/DepthProfileDrawer";
import {
  IDENTITY_CONVERSION,
  UNIT_PRESETS,
  applyDisplayUnitConversion,
  formatDisplayUnit,
  inverseDisplayUnitConversion,
} from "@/lib/unitConversion";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useCacheStore } from "@/stores/CacheStore";
import { useLanguageStore } from "@/lib/i18n";

if (typeof (globalThis as any).ResizeObserver === "undefined") {
  (globalThis as any).ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof HTMLCanvasElement !== "undefined") {
  HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as any;
}

function seed3DDepthOxygenDataset(opts?: { withOutlier?: boolean }) {
  const nz = 4;
  const ny = 6;
  const nx = 6;
  const depths = [0, 100, 300, 1000];
  const lats = [-50, -30, -10, 10, 30, 50];
  const lons = [100, 120, 140, 160, -160, -120];
  const arr = new Float32Array(nz * ny * nx);

  // Depth profile: 200 at 0m, 100 at 100m, 20 at 300m, 120 at 1000m
  // Linearly crosses 60 umol/kg between 100m (100) and 300m (20) at z = 100 + ((100-60)/80)*200 = 200 m!
  const profileVals = [200, 100, 20, 120];
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        // Tiny deterministic variation so std > 0
        arr[z * ny * nx + y * nx + x] = profileVals[z] + (y - 2.5) * 0.1 + (x - 2.5) * 0.05;
      }
    }
  }
  if (opts?.withOutlier) {
    // Inject a massive |z| > 4σ spike on layer 0 at (lat=10 -> y=3, lon=140 -> x=2)
    arr[0 * ny * nx + 3 * nx + 2] = 950;
  }

  const cache = useCacheStore.getState().cache;
  cache.clear();
  const key = "OXY_test_depth";
  cache.set(key, { data: arr, compressed: false } as any);

  useZarrStore.setState({
    ncModule: null,
    activeCacheKeys: { "test-oxy-3d::OXY": key },
    axisMapping: { z: 0, y: 1, x: 2 },
    ndSlices: [],
  });
  useGlobalStore.setState({
    initStore: "test-oxy-3d",
    plotOn: true,
    isFlat: false,
    variable: "OXY",
    variables: ["OXY"],
    units: ["µmol/kg"],
    dataShape: [nz, ny, nx],
    dimNames: ["depth", "lat", "lon"],
    dimUnits: ["m", "degrees_north", "degrees_east"],
    dimArrays: [depths, lats, lons],
    axisDimArrays: [depths, lats, lons],
    activeIndices: [0, 1, 2],
    scalingFactors: [0],
    valueScales: [{ minVal: 20, maxVal: 200 }],
    zMeta: [
      {
        name: "OXY",
        dimensions: ["depth", "lat", "lon"],
        shape: [nz, ny, nx],
      },
    ],
  });
  useAnalysisStore.setState({
    analysisMode: false,
    analysisArray: new Uint8Array(1),
    analysisShape: [],
    analysisDepthRange: null,
    analysisInfo: undefined,
  });
  usePlotStore.setState({
    showOceanPanel: true,
    oceanPanelTab: "basins",
    selectedBasinId: 0,
    customRegionBox: null,
    boxDrawMode: false,
    temporalMode: "raw",
    temporalSigMask: null,
    origFieldMeta: null,
    qcOutlierMarkers: [],
    showSignificanceStippling: true,
    multiFileInfo: null,
    plotType: "sphere",
    animProg: 0,
    zSlice: [0, null],
  });
}

function seed3DTimeDataset() {
  const nt = 24; // 2 years of monthly data (2000-01..2001-12)
  const ny = 4;
  const nx = 4;
  const times = Array.from({ length: nt }, (_, i) => i);
  const lats = [-20, -5, 5, 20];
  const lons = [120, 150, -160, -120];
  const arr = new Float32Array(nt * ny * nx);
  for (let t = 0; t < nt; t++) {
    const seasonal = 2.0 * Math.sin((2 * Math.PI * (t % 12)) / 12);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        arr[t * ny * nx + y * nx + x] = 20 + 0.15 * t + seasonal + x * 0.2;
      }
    }
  }

  const cache = useCacheStore.getState().cache;
  cache.clear();
  const key = "SST_test_time";
  cache.set(key, { data: arr, compressed: false } as any);

  useZarrStore.setState({
    ncModule: null,
    activeCacheKeys: { "test-sst-time::SST": key },
    axisMapping: { z: 0, y: 1, x: 2 },
    ndSlices: [],
  });
  useGlobalStore.setState({
    initStore: "test-sst-time",
    plotOn: true,
    isFlat: false,
    variable: "SST",
    variables: ["SST"],
    units: ["°C"],
    dataShape: [nt, ny, nx],
    dimNames: ["time", "lat", "lon"],
    dimUnits: ["months since 2000-01-15", "degrees_north", "degrees_east"],
    dimArrays: [times, lats, lons],
    axisDimArrays: [times, lats, lons],
    activeIndices: [0, 1, 2],
    scalingFactors: [0],
    valueScales: [{ minVal: 17, maxVal: 26 }],
    zMeta: [
      {
        name: "SST",
        dimensions: ["time", "lat", "lon"],
        shape: [nt, ny, nx],
      },
    ],
  });
  useAnalysisStore.setState({
    analysisMode: false,
    analysisArray: new Uint8Array(1),
    analysisShape: [],
    analysisDepthRange: null,
    analysisInfo: undefined,
  });
  usePlotStore.setState({
    showOceanPanel: true,
    oceanPanelTab: "temporal",
    selectedBasinId: 0,
    customRegionBox: null,
    boxDrawMode: false,
    temporalMode: "raw",
    temporalSigMask: null,
    origFieldMeta: null,
    qcOutlierMarkers: [],
    showSignificanceStippling: true,
    multiFileInfo: null,
    plotType: "sphere",
    animProg: 0,
    zSlice: [0, null],
  });
}

describe("Batch 12 Analytics Workbench UI & Interactive Scientific Charts", () => {
  beforeEach(() => {
    useLanguageStore.setState({ language: "zh" });
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("OceanAnalysisPanel renders 4 clean tabs (区域/垂向/时空/质检) with zero duplicate pick buttons or mini-chart in Basins", () => {
    seed3DDepthOxygenDataset();
    const { container, getByText, queryByText } = render(React.createElement(OceanAnalysisPanel));

    // Exact 4 clean tabs
    const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
    expect(tabs).toHaveLength(4);
    expect(tabs.map((t) => t.textContent?.trim())).toEqual(["区域", "垂向", "时空", "质检"]);

    // Duplicate pick buttons & cramped static mini-chart MUST be removed from Basins
    expect(queryByText("时间序列选点")).toBeNull();
    expect(queryByText("深度廓线选点")).toBeNull();
    expect(queryByText("均值廓线")).toBeNull();
    expect(queryByText("均值序列")).toBeNull();

    // Clean 1-click deep-links present in Basins + unified RegionBoxTab below
    const dpEvents: any[] = [];
    const onDp = (e: Event) => dpEvents.push((e as CustomEvent).detail);
    window.addEventListener("pelagic:open-depth-profile", onDp);

    fireEvent.click(getByText("北太平洋"));
    expect(usePlotStore.getState().selectedBasinId).toBe(2);

    fireEvent.click(getByText("深度廓线对比"));
    expect(dpEvents).toHaveLength(1);
    expect(dpEvents[0]).toEqual({ mode: "basin", basinId: 2, autoExtract: true });
    window.removeEventListener("pelagic:open-depth-profile", onDp);

    // Marginal Sea presets + Draw on Map toggle + localStorage bookmarking in unified Region tab
    expect(getByText("南海")).toBeTruthy();
    expect(getByText("东海")).toBeTruthy();
    expect(getByText("黑潮延伸体")).toBeTruthy();
    expect(getByText("地中海")).toBeTruthy();
    expect(getByText("阿拉伯海")).toBeTruthy();

    fireEvent.click(getByText("在主图拉框"));
    expect(usePlotStore.getState().boxDrawMode).toBe(true);

    // Backward-compat: setting oceanPanelTab='box' renders unified Region tab seamlessly
    act(() => {
      usePlotStore.getState().setOceanPanelTab("box");
    });
    expect(getByText("大洋海盆")).toBeTruthy();
    expect(getByText("边缘海 & 框选研究区")).toBeTruthy();
  });

  it("RegionBoxTab saves & deletes custom bookmarks in localStorage and dispatches open-timeseries / open-depth-profile", () => {
    seed3DTimeDataset();
    const tsEvents: any[] = [];
    const onTs = (e: Event) => tsEvents.push((e as CustomEvent).detail);
    window.addEventListener("pelagic:open-timeseries", onTs);

    const { getByText, getByPlaceholderText, getByLabelText, queryByText } = render(
      React.createElement(RegionBoxTab)
    );

    fireEvent.click(getByText("南海"));
    expect(usePlotStore.getState().customRegionBox).toEqual({
      latMin: 3,
      latMax: 24,
      lonMin: 105,
      lonMax: 122,
    });

    // Save custom bookmark into pelagic-custom-regions-v1
    fireEvent.click(getByText("收藏"));
    fireEvent.change(getByPlaceholderText(/输入研究区名称/), { target: { value: "我的南海框" } });
    fireEvent.click(getByText("保存"));

    expect(getByText("我的南海框")).toBeTruthy();
    const rawSaved = window.localStorage.getItem(CUSTOM_REGIONS_STORAGE_KEY);
    expect(rawSaved).toContain("我的南海框");

    // Delete bookmark cleanly
    fireEvent.click(getByLabelText("Delete 我的南海框"));
    expect(queryByText("我的南海框")).toBeNull();

    // Deep-link to Time Series
    fireEvent.click(getByText("送入时间序列"));
    expect(tsEvents).toHaveLength(1);
    expect(tsEvents[0]).toMatchObject({
      mode: "bbox",
      bbox: [3, 24, 105, 122],
      autoExtract: true,
    });
    window.removeEventListener("pelagic:open-timeseries", onTs);
  });

  it("VerticalDiagTab triggers vertical mean, isosurface depth & zonal section and updates AnalysisStore / PlotStore", () => {
    seed3DDepthOxygenDataset();
    usePlotStore.setState({ oceanPanelTab: "vertical" });

    const { getByText, container } = render(React.createElement(OceanAnalysisPanel));

    // 1. Vertical Mean
    fireEvent.click(getByText("生成二维空间场"));
    expect(useAnalysisStore.getState().analysisMode).toBe(true);
    expect(usePlotStore.getState().temporalMode).toBe("vertical_mean");
    expect(usePlotStore.getState().plotType).toBe("flat");
    expect(useAnalysisStore.getState().analysisShape).toEqual([1, 6, 6]);

    // Shared derived-field banner appears with Export .nc & Restore
    expect(getByText("导出 .nc")).toBeTruthy();

    // 2. Isosurface Depth (smart default threshold = 60 for OXY -> crosses at 200 m!)
    fireEvent.click(getByText("等值面 / OMZ"));
    const threshInput = container.querySelector('input[type="number"][step="any"]') as HTMLInputElement;
    expect(threshInput).not.toBeNull();
    expect(threshInput.value).toBe("60");

    fireEvent.click(getByText("生成空间分布图"));
    expect(usePlotStore.getState().temporalMode).toBe("iso_depth");
    const isoArr = useAnalysisStore.getState().analysisArray;
    expect(isoArr.length).toBe(36);
    // Pixel (0,0) has profile [199.625, 99.625, 19.625, 119.625] -> exact crossing at 199.0625 m
    expect(Number(isoArr[0])).toBeCloseTo(199.0625, 3);

    // 3. Zonal Mean Section renders ScientificHeatmapChart
    fireEvent.click(getByText("纬/经向剖面"));
    fireEvent.click(getByText("绘制剖面"));
    expect(container.querySelector("canvas")).not.toBeNull();
    expect(getByText("等值线")).toBeTruthy();

    // 4. Restore original field cleanly
    fireEvent.click(getByText("恢复原始场"));
    expect(useAnalysisStore.getState().analysisMode).toBe(false);
    expect(usePlotStore.getState().temporalMode).toBe("raw");
  });

  it("OceanAnalysisPanel QC tab switches 仅当前深度层 vs 全 3D 体积, populates qcOutlierMarkers, and focuses camera", () => {
    seed3DDepthOxygenDataset({ withOutlier: true });
    usePlotStore.setState({ oceanPanelTab: "qc", animProg: 0 });

    const { getByText } = render(React.createElement(OceanAnalysisPanel));

    // Scope buttons present for 3D data; outlier detected on layer 0
    expect(getByText("仅当前深度层")).toBeTruthy();
    expect(getByText("全 3D 体积")).toBeTruthy();
    expect(getByText("主图高亮离群点")).toBeTruthy();

    // Toggle highlight ON -> populates PlotStore.qcOutlierMarkers
    fireEvent.click(getByText("主图高亮离群点"));
    const markersLayer0 = usePlotStore.getState().qcOutlierMarkers;
    expect(markersLayer0.length).toBeGreaterThanOrEqual(1);
    expect(markersLayer0[0].lat).toBe(10);
    expect(markersLayer0[0].lon).toBe(140);
    expect(Math.abs(markersLayer0[0].zScore)).toBeGreaterThan(4);

    // Click outlier coordinate row -> dispatches unified focusLonLat target (works in Sphere, Flat & Volume)
    const prevSeq = usePlotStore.getState().focusLonLat?.seq ?? 0;
    fireEvent.click(getByText(/10\.0°N 140\.0°E/));
    const focusTarget = usePlotStore.getState().focusLonLat;
    expect(focusTarget).not.toBeNull();
    expect(focusTarget!.seq).toBeGreaterThan(prevSeq);
    expect(focusTarget!.lon).toBe(140);
    expect(focusTarget!.lat).toBe(10);
    expect(focusTarget!.depthIdx).toBe(0);

    // Switch to 全 3D 体积 -> stats & markers recompute cleanly
    fireEvent.click(getByText("全 3D 体积"));
    expect(usePlotStore.getState().qcOutlierMarkers.length).toBeGreaterThanOrEqual(1);

    // Toggle highlight OFF -> clears PlotStore.qcOutlierMarkers
    fireEvent.click(getByText("主图高亮离群点"));
    expect(usePlotStore.getState().qcOutlierMarkers).toEqual([]);
  });

  it("OceanAnalysisPanel Temporal tab runs Epoch Diff, Robust Trend & local Hovmöller diagram", async () => {
    seed3DTimeDataset();
    const { getByText, container } = render(React.createElement(OceanAnalysisPanel));

    // Toggle robust trend options & run Theil-Sen trend
    fireEvent.click(getByText("趋势去季节循环"));
    fireEvent.click(getByText("Theil-Sen"));
    fireEvent.click(getByText("线性趋势/10yr"));

    await waitFor(() => expect(useAnalysisStore.getState().analysisMode).toBe(true));
    expect(usePlotStore.getState().temporalMode).toBe("trend");
    expect(usePlotStore.getState().temporalSigMask).not.toBeNull();

    // Significance stippling toggle syncs with PlotStore
    fireEvent.click(getByText("p < 0.05 打点"));
    expect(usePlotStore.getState().showSignificanceStippling).toBe(false);

    // Run local Lon-Time Hovmöller diagram
    fireEvent.click(getByText("生成霍夫莫勒图"));
    expect(container.querySelector("canvas")).not.toBeNull();
  });

  it("Scientific2DChart renders heatmap with marching-squares contours and 1D line-band SVG without runtime errors", () => {
    const lut = buildColormapLUT("Spectral", false, 0);
    expect(lut.length).toBe(256 * 3);

    const levels = computeNiceLevels(0, 100, 5);
    expect(levels.length).toBeGreaterThanOrEqual(3);

    const matrix: (number | null)[][] = [
      [10, 25, 45, null],
      [15, 40, 65, 85],
      [20, 55, 80, 95],
      [25, 70, 90, 100],
    ];
    const contours = extractMarchingSquaresContours(matrix, [30, 60]);
    expect(contours.length).toBe(2);
    expect(contours[0].segments.length).toBeGreaterThan(0);
    expect(contours[1].segments.length).toBeGreaterThan(0);

    const { container: hmContainer, getByText } = render(
      React.createElement(ScientificHeatmapChart, {
        title: "Zonal O₂ Section",
        subtitle: "Global · 4 × 4",
        data: matrix,
        xValues: [-60, -20, 20, 60],
        yValues: [0, 300, 1000, 2500],
        xAxisLabel: "Latitude",
        yAxisLabel: "Depth (m)",
        unit: "µmol/kg",
        invertY: true,
        defaultContours: true,
      })
    );

    expect(hmContainer.querySelector("canvas")).not.toBeNull();
    expect(hmContainer.querySelector('svg[data-chart-svg="heatmap"]')).not.toBeNull();
    // Contours path rendered & toggleable
    expect(hmContainer.querySelectorAll('[data-contour-layer="true"] path').length).toBeGreaterThan(0);
    fireEvent.click(getByText("等值线"));
    expect(hmContainer.querySelectorAll('[data-contour-layer="true"] path').length).toBe(0);

    const { container: lbContainer } = render(
      React.createElement(ScientificLineBandChart, {
        title: "OMZ Volume Evolution",
        xValues: [2000, 2005, 2010, 2015],
        values: [1.2e6, 1.35e6, 1.48e6, 1.62e6],
        stdValues: [0.1e6, 0.12e6, 0.11e6, 0.14e6],
        xAxisLabel: "Year",
        yAxisLabel: "Volume",
        unit: "km³",
        trend: { slope: 2.8e4, intercept: -5.48e7, label: "+2.8e5 km³/10yr · p=0.002" },
      })
    );

    const lbSvg = lbContainer.querySelector('svg[data-chart-svg="lineband"]');
    expect(lbSvg).not.toBeNull();
    // Main line path + ±1σ shaded band path + dashed trend line
    expect(lbSvg!.querySelectorAll("path").length).toBeGreaterThanOrEqual(2);
    expect(lbSvg!.querySelectorAll('line[stroke="#f97316"]').length).toBe(1);
  });
});

describe("Audit Regression Fixes (#2, #3, #8, #10, #12, #14)", () => {
  beforeEach(() => {
    useLanguageStore.setState({ language: "zh" });
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("Fix #1/#2: getDisplayUnitOpts handles epoch_diff, iso_depth, iso_thickness, and column_inventory cleanly", () => {
    const kToC = UNIT_PRESETS.find((p) => p.id === "K_to_C")!;
    const molToMmol = UNIT_PRESETS.find((p) => p.id === "molm3_to_mmolm3")!;

    // epoch_diff is a delta field: scale-only, no -273.15 zero-point offset
    const epochOpts = getDisplayUnitOpts("epoch_diff");
    expect(epochOpts.isDelta).toBe(true);
    expect(epochOpts.isPercent).toBe(false);
    expect(applyDisplayUnitConversion(1.5, kToC, epochOpts)).toBeCloseTo(1.5, 6);

    // iso_depth & iso_thickness bypass variable conversion and override unit to meters ("m")
    for (const mode of ["iso_depth", "iso_thickness"] as const) {
      const opts = getDisplayUnitOpts(mode);
      expect(opts).toEqual({
        isDelta: false,
        isPercent: false,
        bypassConversion: true,
        overrideUnit: "m",
      });
      expect(applyDisplayUnitConversion(250, kToC, opts)).toBe(250);
      expect(formatDisplayUnit("K", kToC, opts)).toBe("m");
    }

    // column_inventory disables affine offsets (K -> °C ignored) while scaling multiplicative presets + "·m"
    const invOpts = getDisplayUnitOpts("column_inventory");
    expect(invOpts).toEqual({
      isDelta: false,
      isPercent: false,
      disableOffset: true,
      unitSuffix: "·m",
    });
    expect(applyDisplayUnitConversion(500, kToC, invOpts)).toBe(500);
    expect(formatDisplayUnit("K", kToC, invOpts)).toBe("K·m");
    expect(applyDisplayUnitConversion(2, molToMmol, invOpts)).toBeCloseTo(2000, 6);
    expect(formatDisplayUnit("mol/m3", molToMmol, invOpts)).toBe("mmol m⁻³·m");
  });

  it("Fix #3: shouldFlipFlatY preserves flipY for 2D/3D derived fields (axis=null/0) and disables it only for axis reductions", () => {
    expect(shouldFlipFlatY(false, null, true)).toBe(true);
    expect(shouldFlipFlatY(true, null, true)).toBe(true);
    expect(shouldFlipFlatY(true, 0, true)).toBe(true);
    expect(shouldFlipFlatY(true, 1, true)).toBe(false);
    expect(shouldFlipFlatY(true, 2, true)).toBe(false);
    expect(shouldFlipFlatY(true, null, false)).toBe(false);
  });

  it("Fix #8: getOperationLabel translates all temporal and vertical diagnostic modes in ZH and EN", () => {
    expect(getOperationLabel("epoch_diff", true)).toBe("时期差值");
    expect(getOperationLabel("epoch_diff", false)).toBe("Epoch Diff");
    expect(getOperationLabel("vertical_mean", true)).toBe("垂向平均");
    expect(getOperationLabel("vertical_mean", false)).toBe("Vertical Mean");
    expect(getOperationLabel("column_inventory", true)).toBe("柱积分");
    expect(getOperationLabel("column_inventory", false)).toBe("Column Inventory");
    expect(getOperationLabel("iso_depth", true)).toBe("等值面深度");
    expect(getOperationLabel("iso_depth", false)).toBe("Isosurface Depth");
    expect(getOperationLabel("iso_thickness", true)).toBe("等值层厚度");
    expect(getOperationLabel("iso_thickness", false)).toBe("Isosurface Thickness");
    // Already human-formatted operation strings pass through intact
    expect(getOperationLabel("垂向平均 (0–1000 m)", true)).toBe("垂向平均 (0–1000 m)");
  });

  it("Fix #10: setBoxDrawMode(true) auto-switches Volume / Point-Cloud / Displaced views to clean Flat ortho", () => {
    usePlotStore.setState({
      plotType: "volume",
      useOrtho: false,
      displaceFaces: false,
      boxDrawMode: false,
      selectTS: true,
      selectProfile: true,
      transectMode: true,
    });
    usePlotStore.getState().setBoxDrawMode(true);
    expect(usePlotStore.getState()).toMatchObject({
      plotType: "flat",
      useOrtho: true,
      displaceFaces: false,
      boxDrawMode: true,
      selectTS: false,
      selectProfile: false,
      transectMode: false,
    });

    // Point-cloud also auto-switches to flat
    usePlotStore.setState({ plotType: "point-cloud", useOrtho: false, boxDrawMode: false });
    usePlotStore.getState().setBoxDrawMode(true);
    expect(usePlotStore.getState().plotType).toBe("flat");
    expect(usePlotStore.getState().useOrtho).toBe(true);

    // Displaced flat/sphere disables displaceFaces and switches to flat ortho
    usePlotStore.setState({ plotType: "sphere", displaceFaces: true, useOrtho: false, boxDrawMode: false });
    usePlotStore.getState().setBoxDrawMode(true);
    expect(usePlotStore.getState()).toMatchObject({
      plotType: "flat",
      useOrtho: true,
      displaceFaces: false,
      boxDrawMode: true,
    });

    // Undisplaced sphere stays on sphere
    usePlotStore.setState({ plotType: "sphere", displaceFaces: false, boxDrawMode: false });
    usePlotStore.getState().setBoxDrawMode(true);
    expect(usePlotStore.getState().plotType).toBe("sphere");
    expect(usePlotStore.getState().boxDrawMode).toBe(true);
  });

  it("Fix #12: csvSafeCell and multi-curve CSV exports neutralize formula injection and RFC-4180 quote special chars", async () => {
    expect(csvSafeCell("=SUM(A1:A5)")).toBe("'=SUM(A1:A5)");
    expect(csvSafeCell("+cmd|' /C calc'!A0")).toBe("'+cmd|' /C calc'!A0");
    expect(csvSafeCell("-cmd|' /C calc'!A0")).toBe("'-cmd|' /C calc'!A0");
    expect(csvSafeCell("-1+1")).toBe("'-1+1");
    expect(csvSafeCell("@SUM(1+1)")).toBe("'@SUM(1+1)");
    expect(csvSafeCell("\t=1")).toBe("'\t=1");
    expect(csvSafeCell("region,1")).toBe('"region,1"');
    expect(csvSafeCell('a"b')).toBe('"a""b"');
    expect(csvSafeCell("=1,2")).toBe('"\'=1,2"');
    // Plain negative finite numbers remain parseable numeric cells
    expect(csvSafeCell("-12.34")).toBe("-12.34");
    expect(csvSafeCell("-1.5e-4")).toBe("-1.5e-4");

    // End-to-end multi-curve CSV export in TimeSeriesDrawer with formula-prefixed variable name
    seed3DTimeDataset();
    const tsKey = "SST_test_time";
    useZarrStore.setState({
      activeCacheKeys: { "test-sst-time::=CMD_VAR": tsKey },
    });
    useGlobalStore.setState({
      variable: "=CMD_VAR",
      variables: ["=CMD_VAR"],
      zMeta: [{ name: "=CMD_VAR", dimensions: ["time", "lat", "lon"], shape: [24, 4, 4] }],
    });
    usePlotStore.setState({ selectTS: true, showOceanPanel: false });

    const { getByText } = render(React.createElement(TimeSeriesDrawer));
    // Extract Global curve + Basin curve (2 curves triggers multi-curve CSV builder)
    fireEvent.click(getByText("全球均值"));
    fireEvent.click(getByText("提取全球均值"));
    fireEvent.click(getByText("海盆均值"));
    fireEvent.click(getByText("提取海盆"));

    let capturedBlob: Blob | null = null;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((b: Blob) => {
      capturedBlob = b;
      return "blob:mock-ts-csv";
    }) as any;
    URL.revokeObjectURL = vi.fn() as any;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      await waitFor(() => expect(getByText("CSV")).toBeTruthy());
      fireEvent.click(getByText("CSV"));
      expect(capturedBlob).not.toBeNull();
      const csvText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(capturedBlob!);
      });
      const headerCols = csvText.split("\n")[0].split(",");
      expect(headerCols[0]).toBe("time");
      expect(headerCols[1].startsWith("'=CMD_VAR")).toBe(true);
      expect(headerCols[2].startsWith("'=CMD_VAR")).toBe(true);

      // End-to-end DepthProfileDrawer regional std-band CSV export with formula-prefixed variable name
      cleanup();
      capturedBlob = null;
      seed3DDepthOxygenDataset();
      useZarrStore.setState({
        activeCacheKeys: { "test-oxy-3d::+EVIL_O2": "OXY_test_depth" },
      });
      useGlobalStore.setState({
        variable: "+EVIL_O2",
        variables: ["+EVIL_O2"],
        zMeta: [{ name: "+EVIL_O2", dimensions: ["depth", "lat", "lon"], shape: [4, 6, 6] }],
      });
      usePlotStore.setState({ selectProfile: true, selectTS: false, showOceanPanel: false });

      const { getByText: getDpText } = render(React.createElement(DepthProfileDrawer));
      fireEvent.click(getDpText("全球"));
      fireEvent.click(getDpText("提取"));
      await waitFor(() => expect(getDpText("CSV")).toBeTruthy());
      fireEvent.click(getDpText("CSV"));
      expect(capturedBlob).not.toBeNull();
      const dpCsvText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(capturedBlob!);
      });
      const dpHeaderCols = dpCsvText.split("\n")[0].split(",");
      expect(dpHeaderCols[1].startsWith("'+EVIL_O2")).toBe(true);
      expect(dpHeaderCols[1]).toContain("_mean");
      expect(dpHeaderCols[2].startsWith("'+EVIL_O2")).toBe(true);
      expect(dpHeaderCols[2]).toContain("_std");
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("Fix #14: cancelling boxDrawMode (Esc) clears awaitingBoxDrawRef, reopens drawer, and never hijacks future RegionBoxTab draws", async () => {
    // 1. TimeSeriesDrawer
    seed3DTimeDataset();
    usePlotStore.setState({ selectTS: true, selectProfile: false, showOceanPanel: false, boxDrawMode: false });

    const { getByText: getTsText } = render(React.createElement(TimeSeriesDrawer));
    fireEvent.click(getTsText("自定义区域"));
    fireEvent.click(getTsText("主图拉框"));
    expect(usePlotStore.getState().boxDrawMode).toBe(true);
    expect(usePlotStore.getState().selectTS).toBe(false);

    // Simulate Escape cancelling boxDrawMode without emitting pelagic:region-box-drawn
    act(() => {
      usePlotStore.getState().setBoxDrawMode(false);
    });
    await waitFor(() => expect(usePlotStore.getState().selectTS).toBe(true));

    // Close drawer, then simulate a subsequent RegionBoxTab drag-box completing -> must NOT reopen TimeSeriesDrawer!
    act(() => {
      usePlotStore.getState().setSelectTS(false);
    });
    act(() => {
      window.dispatchEvent(
        new CustomEvent("pelagic:region-box-drawn", {
          detail: { latMin: 5, latMax: 20, lonMin: 110, lonMax: 130 },
        })
      );
    });
    expect(usePlotStore.getState().selectTS).toBe(false);

    cleanup();

    // 2. DepthProfileDrawer
    seed3DDepthOxygenDataset();
    usePlotStore.setState({ selectProfile: true, selectTS: false, showOceanPanel: false, boxDrawMode: false });

    const { getByText: getDpText } = render(React.createElement(DepthProfileDrawer));
    fireEvent.click(getDpText("区域"));
    fireEvent.click(getDpText("主图拉框"));
    expect(usePlotStore.getState().boxDrawMode).toBe(true);
    expect(usePlotStore.getState().selectProfile).toBe(false);

    act(() => {
      usePlotStore.getState().setBoxDrawMode(false);
    });
    await waitFor(() => expect(usePlotStore.getState().selectProfile).toBe(true));

    act(() => {
      usePlotStore.getState().setSelectProfile(false);
    });
    act(() => {
      window.dispatchEvent(
        new CustomEvent("pelagic:region-box-drawn", {
          detail: { latMin: 5, latMax: 20, lonMin: 110, lonMax: 130 },
        })
      );
    });
    expect(usePlotStore.getState().selectProfile).toBe(false);
  });
});

describe("Audit Fixes: Workbench Scientific, Units, Depth Spacing, Contours & UX", () => {
  beforeEach(() => {
    useLanguageStore.setState({ language: "zh" });
    usePlotStore.setState({
      unitConversion: IDENTITY_CONVERSION,
      diffMeta: null,
      origFieldMeta: null,
      focusLonLat: null,
      showCrossSection: false,
      showSliceX: false,
      showSliceY: false,
      showSliceZ: false,
      coarsen: false,
    });
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("P0-2: guessSmartThreshold is unit- & bounds-aware and VerticalDiagTab converts display threshold back to native units", () => {
    const kToC = UNIT_PRESETS.find((p) => p.id === "K_to_C")!;
    const molToUmol = UNIT_PRESETS.find((p) => p.id === "molm3_to_umolkg")!;

    // O2 unit-aware defaults
    expect(guessSmartThreshold("o2", new Float32Array([0.01, 0.15, 0.25]), 1, "mol m-3")).toBeCloseTo(0.06, 4);
    expect(guessSmartThreshold("o2", new Float32Array([0.5, 2.5, 5.0]), 1, "mL/L")).toBeCloseTo(1.34, 2);
    expect(guessSmartThreshold("o2", new Float32Array([0.5, 4.0, 8.0]), 1, "mg/L")).toBeCloseTo(1.92, 2);
    expect(guessSmartThreshold("doxy", new Float32Array([10, 120, 240]), 1, "µmol/kg")).toBe(60);

    // O2 mol/m³ displayed as µmol/kg converts 0.06 -> ~58.54
    const dispO2 = guessSmartThreshold("o2", new Float32Array([0.01, 0.15, 0.25]), 1, "mol/m3", molToUmol);
    expect(dispO2).toBeCloseTo(0.06 * (1e6 / 1025), 1);

    // Temperature K -> 293.15 native, 20 when K_to_C display conversion active
    expect(guessSmartThreshold("thetao", new Float32Array([275, 288, 302]), 1, "K")).toBeCloseTo(293.15, 2);
    expect(guessSmartThreshold("thetao", new Float32Array([275, 288, 302]), 1, "K", kToC)).toBeCloseTo(20, 2);

    // Out-of-bounds domain default falls back to data median (e.g. cold polar waters -1..4 °C)
    expect(guessSmartThreshold("thetao", new Float32Array([-1, 0.5, 1.5, 2.5, 4.0]), 1, "°C")).toBeCloseTo(1.5, 2);

    // End-to-end UI check: O2 stored in mol/m³ with molm3_to_umolkg active
    seed3DDepthOxygenDataset();
    // Rewrite cache with O2 in mol/m³: [0.20, 0.10, 0.02, 0.12] at depths [0, 100, 300, 1000]
    const nz = 4, ny = 6, nx = 6;
    const molArr = new Float32Array(nz * ny * nx);
    const profMol = [0.2, 0.1, 0.02, 0.12];
    for (let z = 0; z < nz; z++) {
      for (let i = 0; i < ny * nx; i++) molArr[z * ny * nx + i] = profMol[z];
    }
    useCacheStore.getState().cache.set("OXY_test_depth", { data: molArr, compressed: false } as any);
    useGlobalStore.setState({ units: ["mol m-3"], valueScales: [{ minVal: 0.02, maxVal: 0.2 }] });
    usePlotStore.setState({ oceanPanelTab: "vertical", unitConversion: molToUmol });

    const { getByText, container } = render(React.createElement(OceanAnalysisPanel));
    fireEvent.click(getByText("等值面 / OMZ"));

    // Label displays active display unit (µmol kg⁻¹)
    expect(container.textContent).toContain("µmol kg⁻¹");

    // User enters 60 µmol/kg -> converts back to native 60 * 1025 / 1e6 = 0.0615 mol/m³
    // Profile goes from 0.10 (100m) to 0.02 (300m): crossing = 100 + ((0.10 - 0.0615) / 0.08) * 200 = 196.25 m
    const threshInput = container.querySelector('input[type="number"][step="any"]') as HTMLInputElement;
    fireEvent.change(threshInput, { target: { value: "60" } });
    fireEvent.click(getByText("生成空间分布图"));

    const expectedNative = inverseDisplayUnitConversion(60, molToUmol, { isDelta: false, isPercent: false });
    expect(expectedNative).toBeCloseTo(0.0615, 6);
    const expectedDepth = 100 + ((0.1 - expectedNative) / 0.08) * 200;
    expect(Number(useAnalysisStore.getState().analysisArray[0])).toBeCloseTo(expectedDepth, 2);
  });

  it("P1-3: Scientific2DChart supports physical depth spacing, accurate inverse mouse lookup & Physical/Index toggle", () => {
    const woaDepths = [0, 10, 50, 100, 500, 1000, 2000, 5000];
    const map = buildPhysicalAxisMapping(woaDepths);
    expect(map.isValid).toBe(true);
    expect(map.isNonUniform).toBe(true);
    expect(map.edges).toEqual([0, 5, 30, 75, 300, 750, 1500, 3500, 5000]);

    // Forward physical mapping
    expect(rowIndexToPhysicalFrac(0, map)).toBeCloseTo(0, 6);
    expect(rowIndexToPhysicalFrac(4, map)).toBeCloseTo(500 / 5000, 6);
    expect(rowIndexToPhysicalFrac(6, map)).toBeCloseTo(2000 / 5000, 6);
    expect(rowIndexToPhysicalFrac(7, map)).toBeCloseTo(1, 6);
    // Midpoint between row 4 (500m) and row 5 (1000m) = 750m -> 0.15
    expect(rowIndexToPhysicalFrac(4.5, map)).toBeCloseTo(0.15, 6);

    // Inverse mouse hover lookup
    expect(physicalFracToRowIndex(0, map)).toBe(0);
    expect(physicalFracToRowIndex(0.1, map)).toBe(4); // 500 m -> [300, 750]
    expect(physicalFracToRowIndex(0.5, map)).toBe(6); // 2500 m -> [1500, 3500]
    expect(physicalFracToRowIndex(0.9, map)).toBe(7); // 4500 m -> [3500, 5000]

    // Component defaults to Physical Depth pill when depth is non-uniform & toggles to Index
    const mat = woaDepths.map((z) => [z * 0.01, z * 0.02, z * 0.03]);
    const { container } = render(
      React.createElement(ScientificHeatmapChart, {
        title: "WOA Depth Section",
        data: mat,
        xValues: [-40, 0, 40],
        yValues: woaDepths,
        xAxisLabel: "Latitude",
        yAxisLabel: "Depth (m)",
        invertY: true,
      })
    );
    const toggleBtn = container.querySelector('[data-y-scale-toggle="true"]') as HTMLButtonElement;
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn.textContent).toContain("物理深度");
    fireEvent.click(toggleBtn);
    expect(toggleBtn.textContent).toContain("索引等距");
  });

  it("P2-10 & P3: Marching Squares covers right/bottom boundary strips, daily labels keep YYYY-MM-DD, CSV preserves negatives, trend clipped", () => {
    // 166x166 triggers rStep = cStep = 2; previously `r < rows - rStep` stopped at 162->164 and dropped row/col 165 completely!
    const rows = 166;
    const cols = 166;
    const mat: (number | null)[][] = Array.from({ length: rows }, (_, r) =>
      Array.from({ length: cols }, (_, c) => (r === rows - 1 || c === cols - 1 ? 100 : 0))
    );
    const groups = extractMarchingSquaresContours(mat, [50]);
    expect(groups).toHaveLength(1);
    const maxX = Math.max(...groups[0].segments.flatMap((s) => [s.x0, s.x1]));
    const maxY = Math.max(...groups[0].segments.flatMap((s) => [s.y0, s.y1]));
    expect(maxX).toBeGreaterThan(cols - 2);
    expect(maxY).toBeGreaterThan(rows - 2);

    // Daily vs monthly date resolution
    const dailyLabels = ["2020-01-01", "2020-01-02", "2020-01-03", "2020-01-04"];
    const monthlyLabels = ["2020-01-15", "2020-02-15", "2020-03-15", "2020-04-15"];
    expect(detectDailyTimeLabels(dailyLabels)).toBe(true);
    expect(detectDailyTimeLabels(monthlyLabels)).toBe(false);
    expect(formatAxisCoord(2020.005, "2020-01-02", "Time", true)).toBe("2020-01-02");
    expect(formatAxisCoord(2020.04, "2020-01-15", "Time", false)).toBe("2020-01");

    // CSV safe quoting preserves plain negative numbers while neutralizing formulas
    expect(chartCsvSafeCell("-45.25")).toBe("-45.25");
    expect(chartCsvSafeCell("=CMD()")).toBe("'=CMD()");
    expect(chartCsvSafeCell("-1+2")).toBe("'-1+2");

    // LineBandChart clips trend line inside plot rect
    const { container } = render(
      React.createElement(ScientificLineBandChart, {
        title: "Clipped Trend",
        xValues: [2000, 2001, 2002],
        values: [10, 11, 12],
        xAxisLabel: "Year",
        yAxisLabel: "Val",
        trend: { slope: 50, intercept: -100000 },
      })
    );
    expect(container.querySelector("clipPath")).not.toBeNull();
    const trendLine = container.querySelector('line[stroke="#f97316"]');
    expect(trendLine?.closest("[clip-path]")).not.toBeNull();
  });

  it("P1-4: Std respects bypassConversion on iso_depth and avoids -273.15 offset on K->°C in both QC and RegionBoxTab", () => {
    const molToUmol = UNIT_PRESETS.find((p) => p.id === "molm3_to_umolkg")!;
    const kToC = UNIT_PRESETS.find((p) => p.id === "K_to_C")!;

    // 1. iso_depth with mol/m³ -> µmol/kg (975.6x scale): Std MUST stay in meters (~5 m, NOT ~4878 m!)
    seed3DDepthOxygenDataset();
    const depthField = new Float32Array(36);
    for (let i = 0; i < 36; i++) depthField[i] = 200 + (i % 2 === 0 ? -5 : 5);
    useAnalysisStore.setState({
      analysisMode: true,
      analysisArray: depthField,
      analysisShape: [1, 6, 6],
      analysisInfo: { operation: "Isosurface Depth", kernelOp: undefined } as any,
    });
    usePlotStore.setState({
      oceanPanelTab: "qc",
      temporalMode: "iso_depth",
      unitConversion: molToUmol,
    });

    const { container, unmount } = render(React.createElement(OceanAnalysisPanel));
    // Std card value must be 5.000 (not 4878)
    const qcCards = Array.from(container.querySelectorAll("div")).filter(
      (el) => el.textContent?.startsWith("标准差") && el.children.length === 2
    );
    expect(qcCards.length).toBeGreaterThan(0);
    expect(Number(qcCards[0].children[1].textContent)).toBeCloseTo(5, 1);
    unmount();

    // 2. raw Kelvin dataset with K -> °C: Std in RegionBoxTab must be ~2.0 (NOT -271.15!)
    seed3DDepthOxygenDataset();
    const kelvArr = new Float32Array(4 * 6 * 6);
    for (let i = 0; i < kelvArr.length; i++) kelvArr[i] = 290 + (i % 2 === 0 ? -2 : 2);
    useCacheStore.getState().cache.set("OXY_test_depth", { data: kelvArr, compressed: false } as any);
    useGlobalStore.setState({ units: ["K"], valueScales: [{ minVal: 288, maxVal: 292 }] });
    usePlotStore.setState({
      temporalMode: "raw",
      unitConversion: kToC,
      customRegionBox: { latMin: -50, latMax: 50, lonMin: -180, lonMax: 180 },
    });

    const { getByText, container: rbContainer } = render(React.createElement(RegionBoxTab));
    fireEvent.click(getByText("空间区域统计"));
    const stdRow = Array.from(rbContainer.querySelectorAll("div")).find(
      (el) => el.children.length === 2 && el.children[0].textContent === "标准差"
    );
    expect(stdRow).toBeTruthy();
    const stdParsed = Number(stdRow!.children[1].textContent);
    expect(stdParsed).toBeCloseTo(2, 1);
    expect(stdParsed).toBeGreaterThan(0);
  });

  it("P1-5, P2-8 & P3: RegionBoxTab supports local draft editing without mid-keystroke snap, isLonInBox full/antimeridian boxes, and two-pass variance", () => {
    // 1. High-offset two-pass variance & canonical isLonInBox (0..360 full globe + antimeridian)
    const lats = [-10, 10];
    const lons360 = [150, 170, 190, 210];
    const bigOffset = 1e7;
    const data = new Float32Array([
      bigOffset + 0, bigOffset + 2, bigOffset + 4, bigOffset + 6,
      bigOffset + 0, bigOffset + 2, bigOffset + 4, bigOffset + 6,
    ]);
    // Full globe 0..360 must include all 4 columns (old norm180 collapsed 0..360 to 0..0!)
    const fullDist = computeSpatialBoxDistribution({
      data,
      shape: [2, 4],
      rawYArray: lats,
      xArray: lons360,
      latMin: -20,
      latMax: 20,
      lonMin: 0,
      lonMax: 360,
    });
    expect(fullDist.validCount).toBe(8);
    expect(fullDist.mean).toBeCloseTo(bigOffset + 3, 4);
    // Exact population std of {0, 2, 4, 6} = sqrt(5) ≈ 2.236068 (one-pass sumSq/n - mean^2 loses precision at 1e7)
    expect(fullDist.std).toBeCloseTo(Math.sqrt(5), 3);

    // Antimeridian crossing 160°E..-160°W (= 160..200) includes 170 and 190
    const antiDist = computeSpatialBoxDistribution({
      data,
      shape: [2, 4],
      rawYArray: lats,
      xArray: lons360,
      latMin: -20,
      latMax: 20,
      lonMin: 160,
      lonMax: -160,
    });
    expect(antiDist.validCount).toBe(4);
    expect(antiDist.mean).toBeCloseTo(bigOffset + 3, 4);

    // 2. Draft inputs: clearing to "" and typing "-30" does NOT mutate store to 0 mid-keystroke
    seed3DTimeDataset();
    usePlotStore.setState({
      customRegionBox: { latMin: -5, latMax: 5, lonMin: -170, lonMax: -120 },
    });
    const { getByLabelText } = render(React.createElement(RegionBoxTab));
    const latMinInput = getByLabelText("南纬 (Lat Min)") as HTMLInputElement;

    fireEvent.change(latMinInput, { target: { value: "" } });
    expect(latMinInput.value).toBe("");
    // Store must NOT have snapped to 0°!
    expect(usePlotStore.getState().customRegionBox?.latMin).toBe(-5);

    fireEvent.change(latMinInput, { target: { value: "-" } });
    expect(latMinInput.value).toBe("-");
    expect(usePlotStore.getState().customRegionBox?.latMin).toBe(-5);

    fireEvent.change(latMinInput, { target: { value: "-30" } });
    fireEvent.blur(latMinInput);
    expect(usePlotStore.getState().customRegionBox?.latMin).toBe(-30);
  });

  it("P0-1, P0-5, P1-8, P1-9, P1-11, P2-3 & P2-7: OceanAnalysisPanel enforces stride=1 on seasonal/anomaly, closes cross-section on 2D, preserves pre-diff meta, validates epochs, and hides Export .nc on non-spatial dims", async () => {
    seed3DDepthOxygenDataset();
    const getTemporalField = vi.fn(async (_params: any, _opts?: any) => ({
      data: new Float32Array(36).fill(1.5),
      sigMask: null,
      meta: {
        shape: [6, 6],
        is3D: false,
        minVal: 1,
        maxVal: 2,
        sampledCount: 240,
        effectiveSampledCount: 120,
        totalFiles: 240,
        elapsedMs: 120,
        labelZh: "距平",
        labelEn: "Anomaly",
      },
    }));
    useZarrStore.setState({
      ncModule: { isNative: true, getTemporalField } as any,
    });
    usePlotStore.setState({
      oceanPanelTab: "temporal",
      zSlice: [2, null],
      showCrossSection: true,
      showSliceX: true,
      showSliceY: true,
      diffMeta: {
        labelA: "A",
        labelB: "B",
        op: "sub",
        origMin: 10,
        origMax: 300,
        origScaling: 1,
        origColormapName: "viridis",
        origFlipColormap: true,
      },
      multiFileInfo: {
        fileCount: 240,
        skippedFiles: [],
        timeDim: "time",
        dateStart: "2000-01",
        dateEnd: "2019-12",
        yearMin: 2000,
        yearMax: 2019,
        tPerFile: 1,
        cadence: "monthly",
        availableMonths: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      },
    });

    const { getByText, queryByText } = render(React.createElement(OceanAnalysisPanel));

    // P0-1 + P0-2 + P1-8 + P2-7: Anomaly forces stride=1, defaults to current-step anomaly
    // (avoiding identical target==baseline 0.0 no-op), and adds zSlice[0]=2 offset
    fireEvent.click(getByText("去季节距平"));
    await waitFor(() => expect(getTemporalField).toHaveBeenCalledTimes(1));
    const callArg = getTemporalField.mock.calls[0][0];
    expect(callArg.stride).toBe(1);
    expect(callArg.targetYearStart).toBeNull();
    expect(callArg.targetYearEnd).toBeNull();
    expect(callArg.targetTimeIdx).toBe(0);
    expect(callArg.depthIdx).toBe(2); // zSlice[0] = 2 offset applied!

    // P0-5: Cross-section closed on 2D derived field
    expect(usePlotStore.getState().showCrossSection).toBe(false);
    expect(usePlotStore.getState().showSliceX).toBe(false);
    expect(usePlotStore.getState().showSliceY).toBe(false);

    // P1-11: Pre-diff origFieldMeta preserved from diffMeta.orig*
    expect(usePlotStore.getState().diffMeta).toBeNull();
    expect(usePlotStore.getState().origFieldMeta).toMatchObject({
      minVal: 10,
      maxVal: 300,
      scaling: 1,
      colormapName: "viridis",
      flipColormap: true,
    });

    // P2-4: Honest effectiveSampledCount / totalFiles displayed
    expect(getByText(/120\/240/)).toBeTruthy();

    // P1-9: Non-spatial GPU analysisDim = 1 hides spatial Export .nc button
    act(() => {
      useAnalysisStore.setState({ analysisDim: 1 });
    });
    expect(queryByText("导出 .nc")).toBeNull();

    // P2-3: Overlapping epochs display amber warning; invalid epochAStart > epochAEnd blocks execution
    fireEvent.click(getByText("时期对比 (B−A)"));
    await waitFor(() => expect(getTemporalField).toHaveBeenCalledTimes(2));
    const epochSection = getByText("时期 A").closest("div")!.parentElement!;
    const epochInputs = Array.from(epochSection.querySelectorAll('input[type="number"]')) as HTMLInputElement[];
    expect(epochInputs).toHaveLength(4);
    const [aStartEl, aEndEl, bStartEl, bEndEl] = epochInputs;
    fireEvent.change(aStartEl, { target: { value: "2000" } });
    fireEvent.change(aEndEl, { target: { value: "2012" } });
    fireEvent.change(bStartEl, { target: { value: "2010" } });
    fireEvent.change(bEndEl, { target: { value: "2019" } });
    expect(document.body.textContent).toContain("年份重叠");

    // Invalid range (start > end) disables Compute Epoch Diff button
    fireEvent.change(aStartEl, { target: { value: "2015" } });
    fireEvent.change(aEndEl, { target: { value: "2005" } });
    const computeEpochBtn = getByText("计算时期差 (B − A)").closest("button") as HTMLButtonElement;
    expect(computeEpochBtn.disabled).toBe(true);
  });

  it("P2-9, P2-11 & P1-14: QC labels time axis dynamically, 3D time cube plots 1D section (not Lat×Depth), and single-file 4D OMZ aborts stale requests", async () => {
    // 1. QC tab on 3D time cube labels scope button as "仅当前时间步" (not "仅当前深度层")
    seed3DTimeDataset();
    usePlotStore.setState({ oceanPanelTab: "qc" });
    const { getByText, queryByText, unmount } = render(React.createElement(OceanAnalysisPanel));
    expect(getByText("仅当前时间步")).toBeTruthy();
    expect(queryByText("仅当前深度层")).toBeNull();

    // 2. Vertical Section on 3D time cube produces 1D ±1σ curve (NOT fake 2D "Lat × Depth" heatmap!)
    fireEvent.click(getByText("垂向"));
    fireEvent.click(getByText("绘制剖面"));
    expect(document.querySelector('svg[data-chart-svg="lineband"]')).not.toBeNull();
    expect(document.querySelector('svg[data-chart-svg="heatmap"]')).toBeNull();
    unmount();

    // 3. Single-file 4D dataset enables OMZ volume series & aborts previous in-flight request on unmount
    seed3DDepthOxygenDataset();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(val: any) => void> = [];
    const getOmzVolumeSeries = vi.fn(
      (_params: any, opts?: { signal?: AbortSignal }) =>
        new Promise<any>((resolve) => {
          if (opts?.signal) signals.push(opts.signal);
          resolvers.push(resolve);
        })
    );
    useZarrStore.setState({
      ncModule: { isNative: true, getOmzVolumeSeries } as any,
    });
    useGlobalStore.setState({
      zMeta: [
        {
          name: "OXY",
          dimensions: ["time", "depth", "lat", "lon"],
          shape: [12, 4, 6, 6],
          dims: [
            { name: "time", len: 12, units: "months since 2020-01-01" },
            { name: "depth", len: 4, units: "m" },
            { name: "lat", len: 6, units: "degrees_north" },
            { name: "lon", len: 6, units: "degrees_east" },
          ],
        },
      ],
    });
    usePlotStore.setState({
      oceanPanelTab: "vertical",
      multiFileInfo: null, // Single-file 4D!
    });

    const { getByText: getVText } = render(React.createElement(OceanAnalysisPanel));
    fireEvent.click(getVText("等值面 / OMZ"));
    const omzBtn = getVText(/统计总体积/);
    fireEvent.click(omzBtn);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    // Unmount aborts the in-flight OMZ request cleanly
    cleanup();
    expect(signals[0].aborted).toBe(true);
    // Resolve stale promise after abort -> ignored cleanly without throwing
    resolvers[0]?.({
      mode: "global",
      label: "Stale",
      unit: "µmol/kg",
      threshold: 60,
      compare: "le",
      labels: [],
      xValues: [],
      volumeKm3: [],
      areaKm2: [],
      inventory: [],
      volumeTrend: null,
      areaTrend: null,
      validCount: 0,
      elapsedMs: 1,
    });
  });

  it("P2-2 & P2-11: HovmollerPanel live-converts cached raw values on K->°C switch, and Vertical section unwraps antimeridian & handles 3D time cubes cleanly", async () => {
    // 1. Antimeridian unwrapping & NaN margin trimming
    const lons = [-170, -150, -130, -100, 0, 100, 150, 170];
    // Valid data ONLY in 150..170 and -170..-130 (Pacific crossing dateline)
    const valid = [true, true, true, false, false, false, true, true];
    const ordered = orderAndTrimSectionCoords({
      coords: lons,
      hasFiniteAtIndex: valid,
      isLongitude: true,
    });
    expect(ordered.map((o) => o.c)).toEqual([150, 170, 190, 210, 230]);

    // 2. Hovmoller live unit conversion: stored raw Kelvin (288 K), switching to K->°C updates chart live without 288 °C
    seed3DTimeDataset();
    const kArr = new Float32Array(24 * 4 * 4).fill(288.15);
    useCacheStore.getState().cache.set("SST_test_time", { data: kArr, compressed: false } as any);
    useGlobalStore.setState({ units: ["K"], valueScales: [{ minVal: 280, maxVal: 300 }] });

    const { getByText, container } = render(React.createElement(HovmollerPanel));
    fireEvent.click(getByText("生成霍夫莫勒图"));
    // Initially in K (~288.15)
    expect(container.textContent).toContain("K");

    // Switch display unit to K -> °C: colorbar min/max updates live to ~15 °C (NOT 288 °C!)
    const kToC = UNIT_PRESETS.find((p) => p.id === "K_to_C")!;
    act(() => {
      usePlotStore.getState().setUnitConversion(kToC);
    });
    expect(container.textContent).toContain("°C");
    expect(container.textContent).not.toContain("288");
  });
});
