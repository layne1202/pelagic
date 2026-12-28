// @vitest-environment jsdom
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { render, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import {
  DepthProfileDrawer,
  normalizeStationDepthProfile,
  interpolateProfileAtDepth,
} from "@/components/elements/DepthProfileDrawer";
import { TimeSeriesDrawer } from "@/components/elements/TimeSeriesDrawer";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useCacheStore } from "@/stores/CacheStore";
import { useLanguageStore } from "@/lib/i18n";

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (typeof globalThis.ResizeObserver === "undefined") {
  (globalThis as any).ResizeObserver = MockResizeObserver;
}

function setupSingleFile3DDepthStore() {
  // 3 depth levels (5m, 50m, 200m) x 2 lats (0° eq, 30°N) x 2 lons (-150°W North Pacific, -40°W North Atlantic)
  // Layout: [depth, lat, lon]
  // At 5m:   (0°,-150°)=220, (0°,-40°)=200, (30°,-150°)=240, (30°,-40°)=180
  // At 50m:  (0°,-150°)=160, (0°,-40°)=140, (30°,-150°)=200, (30°,-40°)=120
  // At 200m: (0°,-150°)=90,  (0°,-40°)=70,  (30°,-150°)=130, (30°,-40°)=60
  const arr = new Float32Array([
    220, 200, 240, 180,
    160, 140, 200, 120,
    90, 70, 130, 60,
  ]);
  const storeKey = "local-3d-ds";
  useCacheStore.getState().cache.clear();
  useCacheStore.getState().cache.set(`${storeKey}_OXY`, { data: arr, compressed: false });

  useLanguageStore.setState({ language: "zh" });
  useAnalysisStore.setState({
    analysisMode: false,
    analysisArray: new Uint8Array(1),
    analysisShape: [],
  });
  usePlotStore.setState({
    selectProfile: true,
    selectTS: false,
    showOceanPanel: false,
    boxDrawMode: false,
    multiFileInfo: null,
    surfaceMarkers: [],
    customRegionBox: null,
    temporalMode: "raw",
    diffMeta: null,
  });
  useGlobalStore.setState({
    plotOn: true,
    variable: "OXY",
    units: ["umol/kg"],
    dataShape: [3, 2, 2],
    dimNames: ["depth", "lat", "lon"],
    dimUnits: ["m", "degrees_north", "degrees_east"],
    dimArrays: [
      [5, 50, 200],
      [0, 30],
      [-150, -40],
    ],
    axisDimArrays: [
      [5, 50, 200],
      [0, 30],
      [-150, -40],
    ],
    zMeta: [
      {
        name: "OXY",
        shape: [3, 2, 2],
        dims: [
          { name: "depth", len: 3, units: "m" },
          { name: "lat", len: 2, units: "degrees_north" },
          { name: "lon", len: 2, units: "degrees_east" },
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
    ndSlices: [],
    activeCacheKeys: { [`${storeKey}::OXY`]: `${storeKey}_OXY` },
  });
}

function setupMultiEpoch4DStore(ncModule: any) {
  const storeKey = "multi-epoch-ds";
  useCacheStore.getState().cache.clear();
  useLanguageStore.setState({ language: "zh" });
  useAnalysisStore.setState({
    analysisMode: false,
    analysisArray: new Uint8Array(1),
    analysisShape: [],
  });
  usePlotStore.setState({
    selectProfile: true,
    selectTS: false,
    showOceanPanel: false,
    boxDrawMode: false,
    multiFileInfo: {
      fileCount: 65,
      skippedFiles: [],
      timeDim: "time",
      dateStart: "1960-01",
      dateEnd: "2024-12",
      yearMin: 1960,
      yearMax: 2024,
      tPerFile: 1,
      cadence: "annual",
    },
    surfaceMarkers: [],
    customRegionBox: null,
    temporalMode: "raw",
    diffMeta: null,
  });
  useGlobalStore.setState({
    plotOn: true,
    variable: "OXY",
    units: ["umol/kg"],
    dataShape: [3, 4, 4],
    dimNames: ["time", "depth", "lat", "lon"],
    dimUnits: ["days since 1960-01-01", "m", "degrees_north", "degrees_east"],
    dimArrays: [
      Array.from({ length: 65 }, (_, i) => i * 365),
      [5, 50, 200],
      [-30, 0, 20, 35],
      [-150, -40, 125, 160],
    ],
    axisDimArrays: [
      Array.from({ length: 65 }, (_, i) => i * 365),
      [5, 50, 200],
      [-30, 0, 20, 35],
      [-150, -40, 125, 160],
    ],
    zMeta: [
      {
        name: "OXY",
        shape: [65, 3, 4, 4],
        dims: [
          { name: "time", len: 65, units: "days since 1960-01-01" },
          { name: "depth", len: 3, units: "m" },
          { name: "lat", len: 4, units: "degrees_north" },
          { name: "lon", len: 4, units: "degrees_east" },
        ],
      },
    ],
    scalingFactors: [0],
    borderCompatible: true,
    initStore: storeKey,
    activeIndices: [1, 2, 3],
  });
  useZarrStore.setState({
    ncModule,
    axisMapping: { z: 1, y: 2, x: 3 },
    ndSlices: [
      [0, 1],
      [0, 3],
      [0, 4],
      [0, 4],
    ],
    activeCacheKeys: {},
  });
}

describe("DepthProfileDrawer regional modes (local CPU fallback & native backend)", () => {
  afterEach(() => {
    cleanup();
    useCacheStore.getState().cache.clear();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("extracts Global, Basin, and BBox depth profiles via local CPU fallback with ±1σ envelopes and zero (0, 0) pins", async () => {
    setupSingleFile3DDepthStore();

    const { container, getByText, getByLabelText } = render(React.createElement(DepthProfileDrawer));

    // 1. Switch to Global scope and extract via local computeLocalRegionDepthProfile
    fireEvent.click(getByText("全球"));
    fireEvent.click(getByText("提取"));

    await waitFor(() => {
      expect(container.querySelectorAll("polygon[data-envelope]").length).toBe(1);
    });
    expect(container.textContent).toContain("全球均值");
    expect(getByText("±1σ")).toBeTruthy();

    // ZERO spurious (0, 0) surface markers for regional profiles!
    expect(usePlotStore.getState().surfaceMarkers).toHaveLength(0);

    // Toggle ±1σ envelope OFF -> polygon disappears; toggle back ON -> reappears
    fireEvent.click(getByText("±1σ"));
    expect(container.querySelectorAll("polygon[data-envelope]").length).toBe(0);
    fireEvent.click(getByText("±1σ"));
    expect(container.querySelectorAll("polygon[data-envelope]").length).toBe(1);

    // 2. Switch to Basin scope -> verify full non-truncated names & extract North Pacific (id=2)
    fireEvent.click(getByText("海盆"));
    const basinSel = getByLabelText("选择海盆") as HTMLSelectElement;
    expect(basinSel.textContent).toContain("北太平洋");
    expect(basinSel.textContent).toContain("南太平洋");
    expect(basinSel.textContent).toContain("北大西洋");
    expect(basinSel.textContent).toContain("南大西洋");
    expect(basinSel.textContent).toContain("印度洋");
    expect(basinSel.textContent).toContain("南大洋");
    expect(basinSel.textContent).toContain("北冰洋");

    fireEvent.change(basinSel, { target: { value: "2" } });
    fireEvent.click(getByText("提取"));

    await waitFor(() => {
      expect(container.textContent).toContain("北太平洋");
    });

    // 3. Switch to Region Box scope, set bounds covering both cells at lat 0..35, lon -160..-30, and extract
    fireEvent.click(getByText("区域"));
    fireEvent.change(getByLabelText("南纬"), { target: { value: "-5" } });
    fireEvent.change(getByLabelText("北纬"), { target: { value: "35" } });
    fireEvent.change(getByLabelText("西经"), { target: { value: "-160" } });
    fireEvent.change(getByLabelText("东经"), { target: { value: "-30" } });
    fireEvent.click(getByText("提取"));

    await waitFor(() => {
      expect(container.textContent).toContain("框选[");
    });

    // All 3 regional profiles overlaid; STILL zero spurious surface markers!
    expect(usePlotStore.getState().surfaceMarkers).toHaveLength(0);
    // PlotStore.customRegionBox synced bidirectionally
    expect(usePlotStore.getState().customRegionBox).toEqual({
      latMin: -5,
      latMax: 35,
      lonMin: -160,
      lonMax: -30,
    });
  });

  it("extracts Global, Basin, and BBox profiles via mocked native ncModule.getRegionProfile", async () => {
    const getRegionProfile = vi.fn().mockImplementation(async (params: any) => ({
      mode: params.mode,
      label: params.mode === "basin" ? "North Atlantic" : params.mode === "bbox" ? "Region Box" : "Global",
      unit: "umol/kg",
      depthUnit: "m",
      depths: [5, 50, 200],
      values: params.mode === "basin" ? [230, 185, 130] : [210, 165, 105],
      stds: [12, 18, 22],
      validCounts: [120, 115, 90],
      totalCells: 120,
      stepCount: 1,
      elapsedMs: 4,
    }));
    setupMultiEpoch4DStore({ isNative: true, getRegionProfile });

    const { container, getByText, getByLabelText } = render(React.createElement(DepthProfileDrawer));

    fireEvent.click(getByText("全球"));
    fireEvent.click(getByText("提取"));
    await waitFor(() => expect(getRegionProfile).toHaveBeenCalledTimes(1));
    expect(getRegionProfile).toHaveBeenLastCalledWith(
      expect.objectContaining({ variable: "OXY", mode: "global", timeIdx: 0, yearStart: null, yearEnd: null })
    );

    fireEvent.click(getByText("海盆"));
    fireEvent.change(getByLabelText("选择海盆"), { target: { value: "3" } });
    fireEvent.click(getByText("提取"));
    await waitFor(() => expect(getRegionProfile).toHaveBeenCalledTimes(2));
    expect(getRegionProfile).toHaveBeenLastCalledWith(
      expect.objectContaining({ variable: "OXY", mode: "basin", basinId: 3 })
    );

    fireEvent.click(getByText("区域"));
    fireEvent.change(getByLabelText("南纬"), { target: { value: "10" } });
    fireEvent.change(getByLabelText("北纬"), { target: { value: "40" } });
    fireEvent.change(getByLabelText("西经"), { target: { value: "115" } });
    fireEvent.change(getByLabelText("东经"), { target: { value: "145" } });
    fireEvent.click(getByText("提取"));
    await waitFor(() => expect(getRegionProfile).toHaveBeenCalledTimes(3));
    expect(getRegionProfile).toHaveBeenLastCalledWith(
      expect.objectContaining({ variable: "OXY", mode: "bbox", bbox: [10, 40, 115, 145] })
    );

    expect(container.querySelectorAll("polygon[data-envelope]").length).toBe(3);
    expect(usePlotStore.getState().surfaceMarkers).toHaveLength(0);
  });

  it("overlays 1960–1969 vs 2015–2024 multi-epoch curves with ±1σ SVG envelopes, live 2-curve Δ tooltip, and zero (0, 0) pins", async () => {
    const getRegionProfile = vi.fn().mockImplementation(async (params: any) => {
      const isEarly = params.yearStart === 1960 && params.yearEnd === 1969;
      return {
        mode: params.mode,
        label: "Global",
        unit: "umol/kg",
        depthUnit: "m",
        depths: [5, 50, 200],
        values: isEarly ? [220, 170, 120] : [212, 160, 108],
        stds: isEarly ? [14, 20, 16] : [13, 19, 15],
        validCounts: [500, 480, 420],
        totalCells: 500,
        stepCount: 10,
        elapsedMs: 12,
      };
    });
    setupMultiEpoch4DStore({ isNative: true, getRegionProfile });

    const { container, getByText, getByLabelText } = render(React.createElement(DepthProfileDrawer));

    // Switch to Global + Epoch Mean mode
    fireEvent.click(getByText("全球"));
    fireEvent.click(getByText("年代均值"));

    // Quick preset pills for span >= 15 yrs (1960..2024)
    expect(getByText("前10年")).toBeTruthy();
    expect(getByText("近10年")).toBeTruthy();

    // 1st epoch: 1960–1969 (click 前10年 preset & Extract)
    fireEvent.click(getByText("前10年"));
    expect((getByLabelText("起始年份") as HTMLInputElement).value).toBe("1960");
    expect((getByLabelText("结束年份") as HTMLInputElement).value).toBe("1969");
    fireEvent.click(getByText("提取"));

    await waitFor(() => expect(getRegionProfile).toHaveBeenCalledTimes(1));
    expect(getRegionProfile).toHaveBeenLastCalledWith(
      expect.objectContaining({
        variable: "OXY",
        mode: "global",
        timeIdx: null,
        yearStart: 1960,
        yearEnd: 1969,
        stride: 1,
      })
    );

    // 2nd epoch: 2015–2024 (click 近10年 preset & Extract)
    fireEvent.click(getByText("近10年"));
    expect((getByLabelText("起始年份") as HTMLInputElement).value).toBe("2015");
    expect((getByLabelText("结束年份") as HTMLInputElement).value).toBe("2024");
    fireEvent.click(getByText("提取"));

    await waitFor(() => expect(getRegionProfile).toHaveBeenCalledTimes(2));
    expect(getRegionProfile).toHaveBeenLastCalledWith(
      expect.objectContaining({
        variable: "OXY",
        mode: "global",
        timeIdx: null,
        yearStart: 2015,
        yearEnd: 2024,
        stride: 1,
      })
    );

    // BOTH epoch curves + BOTH translucent ±1σ SVG polygon envelopes must be rendered simultaneously!
    await waitFor(() => {
      const polygons = container.querySelectorAll("polygon[data-envelope]");
      expect(polygons.length).toBe(2);
      expect(polygons[0].getAttribute("fill-opacity")).toBe("0.14");
      expect(polygons[1].getAttribute("fill-opacity")).toBe("0.14");
    });
    expect(container.textContent).toContain("1960–1969");
    expect(container.textContent).toContain("2015–2024");

    // ZERO spurious (0, 0) surface markers!
    expect(usePlotStore.getState().surfaceMarkers).toHaveLength(0);

    // Hover over SVG to trigger live ±1σ + Δ (2 − 1) tooltip
    const svg = container.querySelector('svg[data-chart="depth-profile"]')!;
    expect(svg).toBeTruthy();
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 360,
      bottom: 310,
      width: 360,
      height: 310,
      toJSON: () => {},
    } as DOMRect);
    fireEvent.mouseMove(svg, { clientX: 180, clientY: 160 });

    await waitFor(() => {
      expect(container.textContent).toContain("±");
      expect(container.textContent).toContain("Δ (2 − 1):");
    });

    // Verify CSV export includes mean and std columns for regional/epoch profiles
    let capturedBlob: Blob | null = null;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((b: Blob) => {
      capturedBlob = b;
      return "blob:mock-csv";
    }) as any;
    URL.revokeObjectURL = vi.fn() as any;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      fireEvent.click(getByText("CSV"));
      expect(capturedBlob).not.toBeNull();
      const csvText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(capturedBlob!);
      });
      const headerLine = csvText.split("\n")[0];
      expect(headerLine).toContain("_mean");
      expect(headerLine).toContain("_std");
      expect(csvText).toContain("1960–1969");
      expect(csvText).toContain("2015–2024");
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("handles pelagic:open-depth-profile deep-link to open drawer, sync scope, and auto-extract", async () => {
    const getRegionProfile = vi.fn().mockResolvedValue({
      mode: "basin",
      label: "North Atlantic",
      unit: "umol/kg",
      depthUnit: "m",
      depths: [5, 50, 200],
      values: [235, 190, 140],
      stds: [11, 16, 19],
      validCounts: [200, 195, 180],
      totalCells: 200,
      stepCount: 1,
      elapsedMs: 5,
    });
    setupMultiEpoch4DStore({ isNative: true, getRegionProfile });
    // Start with drawer CLOSED
    usePlotStore.setState({ selectProfile: false });

    const { container, getByLabelText } = render(React.createElement(DepthProfileDrawer));
    expect(container.firstChild).toBeNull();

    // Dispatch deep-link from OceanAnalysisPanel -> opens drawer, sets Basin = 3, auto-extracts
    act(() => {
      window.dispatchEvent(
        new CustomEvent("pelagic:open-depth-profile", {
          detail: { mode: "basin", basinId: 3, autoExtract: true },
        })
      );
    });

    await waitFor(() => expect(usePlotStore.getState().selectProfile).toBe(true));
    await waitFor(() => expect(getRegionProfile).toHaveBeenCalledTimes(1));
    expect(getRegionProfile).toHaveBeenLastCalledWith(
      expect.objectContaining({ variable: "OXY", mode: "basin", basinId: 3 })
    );
    expect((getByLabelText("选择海盆") as HTMLSelectElement).value).toBe("3");
    expect(container.textContent).toContain("北大西洋");

    // Deep-link to bbox with autoExtract: false -> syncs inputs without calling backend again
    act(() => {
      window.dispatchEvent(
        new CustomEvent("pelagic:open-depth-profile", {
          detail: {
            mode: "bbox",
            bbox: { latMin: 12, latMax: 36, lonMin: 118, lonMax: 148 },
            autoExtract: false,
          },
        })
      );
    });

    await waitFor(() => {
      expect((getByLabelText("南纬") as HTMLInputElement).value).toBe("12");
      expect((getByLabelText("北纬") as HTMLInputElement).value).toBe("36");
      expect((getByLabelText("西经") as HTMLInputElement).value).toBe("118");
      expect((getByLabelText("东经") as HTMLInputElement).value).toBe("148");
    });
    expect(getRegionProfile).toHaveBeenCalledTimes(1);
  });

  it("supports 主图拉框 in DepthProfileDrawer and repopulates bbox on pelagic:region-box-drawn", async () => {
    setupSingleFile3DDepthStore();
    const { getByText, getByLabelText } = render(React.createElement(DepthProfileDrawer));

    fireEvent.click(getByText("区域"));
    fireEvent.click(getByText("主图拉框"));
    expect(usePlotStore.getState().boxDrawMode).toBe(true);

    // Simulate map completing a drag-box selection
    act(() => {
      usePlotStore.getState().setBoxDrawMode(false);
      window.dispatchEvent(
        new CustomEvent("pelagic:region-box-drawn", {
          detail: { latMin: 8.25, latMax: 34.75, lonMin: 112.5, lonMax: 142.5 },
        })
      );
    });

    await waitFor(() => expect(usePlotStore.getState().selectProfile).toBe(true));
    expect((getByLabelText("南纬") as HTMLInputElement).value).toBe("8.25");
    expect((getByLabelText("北纬") as HTMLInputElement).value).toBe("34.75");
    expect((getByLabelText("西经") as HTMLInputElement).value).toBe("112.5");
    expect((getByLabelText("东经") as HTMLInputElement).value).toBe("142.5");
  });
});

describe("TimeSeriesDrawer Draw Box toggle, pelagic:region-box-drawn & pelagic:open-timeseries deep-link", () => {
  afterEach(() => {
    cleanup();
  });

  it("toggles boxDrawMode via 主图拉框 button and populates Lat/Lon inputs on pelagic:region-box-drawn", async () => {
    const getRegionTimeSeries = vi.fn().mockResolvedValue({
      mode: "bbox",
      label: "Region Box",
      depth: 5,
      depthUnit: "m",
      unit: "umol/kg",
      labels: ["1960-01", "1961-01", "1962-01", "1963-01"],
      xValues: [1960, 1961, 1962, 1963],
      values: [200, 199, 198, 197],
      validCount: 4,
      cellCount: 80,
      trend: null,
    });
    setupMultiEpoch4DStore({ isNative: true, getRegionTimeSeries });
    usePlotStore.setState({ selectProfile: false, selectTS: true, boxDrawMode: false });

    const { getByText, getByLabelText } = render(React.createElement(TimeSeriesDrawer));

    // Switch to 自定义区域 mode -> click 主图拉框
    fireEvent.click(getByText("自定义区域"));
    fireEvent.click(getByText("主图拉框"));
    expect(usePlotStore.getState().boxDrawMode).toBe(true);

    // Map finishes drawing box -> dispatches pelagic:region-box-drawn
    act(() => {
      usePlotStore.getState().setBoxDrawMode(false);
      window.dispatchEvent(
        new CustomEvent("pelagic:region-box-drawn", {
          detail: { latMin: 15, latMax: 42, lonMin: 120, lonMax: 155 },
        })
      );
    });

    // TimeSeriesDrawer restores cleanly and reflects exact drawn coordinates
    await waitFor(() => expect(usePlotStore.getState().selectTS).toBe(true));
    expect((getByLabelText("南纬") as HTMLInputElement).value).toBe("15");
    expect((getByLabelText("北纬") as HTMLInputElement).value).toBe("42");
    expect((getByLabelText("西经") as HTMLInputElement).value).toBe("120");
    expect((getByLabelText("东经") as HTMLInputElement).value).toBe("155");
    expect(usePlotStore.getState().customRegionBox).toEqual({
      latMin: 15,
      latMax: 42,
      lonMin: 120,
      lonMax: 155,
    });
  });

  it("handles pelagic:open-timeseries deep-link for basin and bbox scopes with autoExtract", async () => {
    const getRegionTimeSeries = vi.fn().mockResolvedValue({
      mode: "basin",
      label: "北太平洋",
      depth: 5,
      depthUnit: "m",
      unit: "umol/kg",
      labels: ["1960-01", "1961-01", "1962-01", "1963-01"],
      xValues: [1960, 1961, 1962, 1963],
      values: [205, 203, 201, 198],
      validCount: 4,
      cellCount: 400,
      trend: null,
    });
    setupMultiEpoch4DStore({ isNative: true, getRegionTimeSeries });
    // Start with TimeSeriesDrawer closed
    usePlotStore.setState({ selectProfile: false, selectTS: false });

    const { container, getByLabelText } = render(React.createElement(TimeSeriesDrawer));
    expect(container.firstChild).toBeNull();

    // Open & auto-extract North Pacific (basinId = 2)
    act(() => {
      window.dispatchEvent(
        new CustomEvent("pelagic:open-timeseries", {
          detail: { mode: "basin", basinId: 2, autoExtract: true },
        })
      );
    });

    await waitFor(() => expect(usePlotStore.getState().selectTS).toBe(true));
    await waitFor(() => expect(getRegionTimeSeries).toHaveBeenCalledTimes(1));
    expect(getRegionTimeSeries).toHaveBeenLastCalledWith(
      expect.objectContaining({ variable: "OXY", mode: "basin", basinId: 2 })
    );
    expect((getByLabelText("选择海盆") as HTMLSelectElement).value).toBe("2");

    // Open & auto-extract custom region box
    act(() => {
      window.dispatchEvent(
        new CustomEvent("pelagic:open-timeseries", {
          detail: {
            mode: "bbox",
            bbox: { latMin: -5, latMax: 5, lonMin: -170, lonMax: -120 },
            autoExtract: true,
          },
        })
      );
    });

    await waitFor(() => expect(getRegionTimeSeries).toHaveBeenCalledTimes(2));
    expect(getRegionTimeSeries).toHaveBeenLastCalledWith(
      expect.objectContaining({ variable: "OXY", mode: "bbox", bbox: [-5, 5, -170, -120] })
    );
  });
});

describe("DepthProfileDrawer scientific normalization, singlePoint epoch, CF calendars & daily stride", () => {
  afterEach(() => {
    cleanup();
    useCacheStore.getState().cache.clear();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("normalizes mixed cm (CESM POP2) local point + meter global overlay into aligned positive-down meters with exact hover Δ and CSV", async () => {
    // CESM POP2 z_t in centimeters: [500, 5000, 20000] cm == [5, 50, 200] m
    // At 5m (500cm):   (0,-150)=220, (0,-40)=200, (30,-150)=240, (30,-40)=180
    // At 50m (5000cm): (0,-150)=160, (0,-40)=140, (30,-150)=200, (30,-40)=120
    // At 200m (20000cm): (0,-150)=90, (0,-40)=70, (30,-150)=130, (30,-40)=60
    const arr = new Float32Array([
      220, 200, 240, 180,
      160, 140, 200, 120,
      90, 70, 130, 60,
    ]);
    const storeKey = "cesm-pop2-cm-ds";
    useCacheStore.getState().cache.clear();
    useCacheStore.getState().cache.set(`${storeKey}_OXY`, { data: arr, compressed: false });

    useLanguageStore.setState({ language: "zh" });
    useAnalysisStore.setState({ analysisMode: false, analysisArray: new Uint8Array(1), analysisShape: [] });
    usePlotStore.setState({
      selectProfile: true,
      selectTS: false,
      showOceanPanel: false,
      boxDrawMode: false,
      multiFileInfo: null,
      surfaceMarkers: [],
      customRegionBox: null,
      temporalMode: "raw",
      diffMeta: null,
      zSlice: [0, null],
      ySlice: [0, null],
      xSlice: [0, null],
    });
    useGlobalStore.setState({
      plotOn: true,
      variable: "OXY",
      units: ["umol/kg"],
      dataShape: [3, 2, 2],
      dimNames: ["z_t", "lat", "lon"],
      dimUnits: ["cm", "degrees_north", "degrees_east"],
      dimArrays: [
        [500, 5000, 20000],
        [0, 30],
        [-150, -40],
      ],
      axisDimArrays: [
        [500, 5000, 20000],
        [0, 30],
        [-150, -40],
      ],
      zMeta: [
        {
          name: "OXY",
          shape: [3, 2, 2],
          dims: [
            { name: "z_t", len: 3, units: "cm" },
            { name: "lat", len: 2, units: "degrees_north" },
            { name: "lon", len: 2, units: "degrees_east" },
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
      ndSlices: [],
      zSlice: [0, null],
      activeCacheKeys: { [`${storeKey}::OXY`]: `${storeKey}_OXY` },
    });

    const { container, getByText } = render(React.createElement(DepthProfileDrawer));

    // 1. Extract single-point local profile at (0°, -150°) -> values [220, 160, 90] at [5, 50, 200] m
    act(() => {
      window.dispatchEvent(new CustomEvent("pelagic:pick-depth-profile", { detail: { lat: 0, lon: -150 } }));
    });
    await waitFor(() => {
      const svg = container.querySelector('svg[data-chart="depth-profile"]');
      expect(svg).toBeTruthy();
      // Y-axis label MUST be meters, never cm, and no 20000/20k cm tick!
      expect(svg!.textContent).toContain("z_t [m]");
      expect(svg!.textContent).not.toContain("20k");
      expect(svg!.textContent).not.toContain("20000");
    });

    // 2. Overlay Global mean (also normalized to [5, 50, 200] m)
    fireEvent.click(getByText("全球"));
    fireEvent.click(getByText("提取"));
    await waitFor(() => {
      expect(container.textContent).toContain("全球均值");
    });

    // Hover near top (5 m) -> verify live Δ (2 − 1) compares 5 m against 5 m (NOT 500 cm vs 5 m!)
    // At 5 m: point=(0,-150)=220; global cos(lat)-weighted mean = (1*(220+200) + cos(30)*(240+180)) / (2 + 2*cos(30)) = 210
    // Expected Δ (2 − 1) = 210 - 220 = -10.000
    const svg = container.querySelector('svg[data-chart="depth-profile"]')!;
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 360,
      bottom: 310,
      width: 360,
      height: 310,
      toJSON: () => {},
    } as DOMRect);
    fireEvent.mouseMove(svg, { clientX: 180, clientY: 42 });

    await waitFor(() => {
      expect(container.textContent).toContain("z_t: 5 m");
      expect(container.textContent).toContain("Δ (2 − 1):");
      expect(container.textContent).toContain("-10.000");
    });

    // Verify CSV export writes aligned meter depths (5, 50, 200) under z_t_m header
    let capturedBlob: Blob | null = null;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((b: Blob) => {
      capturedBlob = b;
      return "blob:mock-cm-csv";
    }) as any;
    URL.revokeObjectURL = vi.fn() as any;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      fireEvent.click(getByText("CSV"));
      expect(capturedBlob).not.toBeNull();
      const csvText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(capturedBlob!);
      });
      const lines = csvText.trim().split("\n");
      expect(lines[0].startsWith("z_t_m,")).toBe(true);
      const r1 = lines[1].split(",").map(Number);
      const r2 = lines[2].split(",").map(Number);
      const r3 = lines[3].split(",").map(Number);
      const cos30 = Math.cos(Math.PI / 6);
      const expectedGlobal50 = (150 + cos30 * 160) / (1 + cos30);
      const expectedGlobal200 = (80 + cos30 * 95) / (1 + cos30);
      expect(r1[0]).toBeCloseTo(5, 6);
      expect(r1[1]).toBeCloseTo(220, 4);
      expect(r1[2]).toBeCloseTo(210, 4);
      expect(r2[0]).toBeCloseTo(50, 6);
      expect(r2[1]).toBeCloseTo(160, 4);
      expect(r2[2]).toBeCloseTo(expectedGlobal50, 4);
      expect(r3[0]).toBeCloseTo(200, 6);
      expect(r3[1]).toBeCloseTo(90, 4);
      expect(r3[2]).toBeCloseTo(expectedGlobal200, 4);
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("normalizes negative-down bottom-up ROMS profiles to ascending positive-down meters with correct surface/bottom values", async () => {
    // Pure helper verification first (negative-down bottom-to-surface + stds + counts + null depth guard)
    const norm = normalizeStationDepthProfile({
      depths: [-200, -50, -10, 0, null],
      values: [4.0, 12.0, 20.0, 26.0, 999],
      stds: [0.5, 1.0, 1.5, 2.0, 99],
      counts: [10, 20, 30, 40, 50],
      depthUnit: "m",
    });
    expect(norm.depthUnit).toBe("m");
    expect(norm.depths).toEqual([0, 10, 50, 200]);
    expect(norm.values).toEqual([26.0, 20.0, 12.0, 4.0]);
    expect(norm.stds).toEqual([2.0, 1.5, 1.0, 0.5]);
    expect(norm.counts).toEqual([40, 30, 20, 10]);
    expect(norm.surfaceVal).toBe(26.0);
    expect(norm.bottomVal).toBe(4.0);
    expect(interpolateProfileAtDepth(norm.depths, norm.values, 30)).toBeCloseTo(16.0, 6);
    expect(interpolateProfileAtDepth(norm.depths, norm.values, 500)).toBeNull();

    // End-to-end rendered DepthProfileDrawer with ROMS negative-down backend response
    const getPointProfile = vi.fn().mockResolvedValue({
      variable: "TEMP",
      lat: 20,
      lon: 125,
      latIdx: 2,
      lonIdx: 2,
      timeIdx: 0,
      timeLabel: "2020-01",
      depthUnit: "m",
      unit: "degC",
      depths: [-200, -50, -10, 0],
      values: [4.0, 12.0, 20.0, 26.0],
      validCount: 4,
      totalCount: 4,
      min: 4.0,
      max: 26.0,
      mean: 15.5,
      surfaceVal: 4.0,
      bottomVal: 26.0,
      elapsedMs: 1,
    });
    setupMultiEpoch4DStore({ isNative: true, getPointProfile });
    useGlobalStore.setState({
      variable: "TEMP",
      units: ["degC"],
      dimNames: ["time", "s_rho", "lat", "lon"],
      dimUnits: ["days since 2020-01-01", "m", "degrees_north", "degrees_east"],
      dimArrays: [
        [0, 365],
        [-200, -50, -10, 0],
        [-30, 0, 20, 35],
        [-150, -40, 125, 160],
      ],
      axisDimArrays: [
        [0, 365],
        [-200, -50, -10, 0],
        [-30, 0, 20, 35],
        [-150, -40, 125, 160],
      ],
      zMeta: [
        {
          name: "TEMP",
          shape: [2, 4, 4, 4],
          dims: [
            { name: "time", len: 2, units: "days since 2020-01-01" },
            { name: "s_rho", len: 4, units: "m" },
            { name: "lat", len: 4, units: "degrees_north" },
            { name: "lon", len: 4, units: "degrees_east" },
          ],
        },
      ],
    });

    const { container, getByText } = render(React.createElement(DepthProfileDrawer));
    act(() => {
      window.dispatchEvent(new CustomEvent("pelagic:pick-depth-profile", { detail: { lat: 20, lon: 125 } }));
    });
    await waitFor(() => expect(getPointProfile).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      // Surface MUST be 26.00 (0m), Bottom MUST be 4.00 (200m), and Log toggle enabled for positive meters!
      expect(container.textContent).toContain("表 26.00");
      expect(container.textContent).toContain("底 4.00");
      expect(getByText("线性")).toBeTruthy();
    });
  });

  it("uses singlePoint: true, pointLat, pointLon (no synthesized bbox) for Point + Multi-Epoch and suppresses zero-width ±0 bands", async () => {
    const getRegionProfile = vi.fn().mockResolvedValue({
      mode: "bbox",
      label: "Point (20.0, 125.0)",
      unit: "umol/kg",
      depthUnit: "m",
      depths: [5, 50, 200],
      values: [215, 165, 105],
      stds: [0, 0, 0],
      validCounts: [1, 1, 1],
      totalCells: 1,
      stepCount: 10,
      elapsedMs: 6,
    });
    setupMultiEpoch4DStore({ isNative: true, getRegionProfile });

    const { container, getByText, queryByText } = render(React.createElement(DepthProfileDrawer));

    // Switch timeMode to Epoch Mean while staying on Point scope
    fireEvent.click(getByText("年代均值"));
    act(() => {
      window.dispatchEvent(new CustomEvent("pelagic:pick-depth-profile", { detail: { lat: 20, lon: 125 } }));
    });

    await waitFor(() => expect(getRegionProfile).toHaveBeenCalledTimes(1));
    const callArg = getRegionProfile.mock.calls[0][0];
    expect(callArg).toMatchObject({
      variable: "OXY",
      singlePoint: true,
      pointLat: 20,
      pointLon: 125,
      timeIdx: null,
    });
    expect(callArg.bbox).toBeUndefined();

    // Zero-width ±0 envelope MUST be suppressed!
    expect(container.querySelectorAll("polygon[data-envelope]").length).toBe(0);
    expect(queryByText("±1σ")).toBeNull();

    // Hovering MUST NOT display "± 0"
    const svg = container.querySelector('svg[data-chart="depth-profile"]')!;
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 360,
      bottom: 310,
      width: 360,
      height: 310,
      toJSON: () => {},
    } as DOMRect);
    fireEvent.mouseMove(svg, { clientX: 180, clientY: 50 });
    await waitFor(() => {
      expect(container.textContent).toContain("depth: 5 m");
      expect(container.textContent).not.toContain("±");
    });
  });

  it("decodes 360_day and noleap CF calendars in DepthProfileDrawer and shows daily stride labels for daily cadence", () => {
    // 1. 360_day calendar: 0, 360, 720 days since 2000-01-01 -> 2000-01, 2001-01, 2002-01 (Gregorian would drift to 2000-12 / 2001-12!)
    setupMultiEpoch4DStore({ isNative: true, getRegionProfile: vi.fn() });
    usePlotStore.setState({
      multiFileInfo: {
        fileCount: 730,
        skippedFiles: [],
        timeDim: "time",
        dateStart: "2000-01-01",
        dateEnd: "2001-12-30",
        yearMin: 2000,
        yearMax: 2001,
        tPerFile: 1,
        cadence: "daily",
      },
    });
    useGlobalStore.setState({
      dimNames: ["time", "depth", "lat", "lon"],
      dimUnits: ["days since 2000-01-01", "m", "degrees_north", "degrees_east"],
      dimArrays: [
        [0, 360, 720],
        [5, 50, 200],
        [-30, 0, 20, 35],
        [-150, -40, 125, 160],
      ],
      zMeta: [
        {
          name: "OXY",
          shape: [3, 3, 4, 4],
          dims: [
            { name: "time", len: 3, units: "days since 2000-01-01", calendar: "360_day" },
            { name: "depth", len: 3, units: "m" },
            { name: "lat", len: 4, units: "degrees_north" },
            { name: "lon", len: 4, units: "degrees_east" },
          ],
        },
      ],
    });

    const { getByLabelText, getByText, unmount } = render(React.createElement(DepthProfileDrawer));
    const timeSel = getByLabelText("时间步选择") as HTMLSelectElement;
    expect(timeSel.textContent).toContain("2000-01");
    expect(timeSel.textContent).toContain("2001-01");
    expect(timeSel.textContent).toContain("2002-01");

    // Verify daily cadence stride labels (NOT monthly 逐月/逐季!)
    fireEvent.click(getByText("年代均值"));
    const strideSel = getByLabelText("采样步长") as HTMLSelectElement;
    expect(strideSel.textContent).toContain("逐日");
    expect(strideSel.textContent).toContain("5日");
    expect(strideSel.textContent).not.toContain("逐月");
    unmount();

    // 2. noleap calendar across leap year 2020: 0, 365 days since 2020-01-01 -> 2020-01, 2021-01 (standard would be 2020-12!)
    useGlobalStore.setState({
      dimUnits: ["days since 2020-01-01", "m", "degrees_north", "degrees_east"],
      dimArrays: [
        [0, 365],
        [5, 50, 200],
        [-30, 0, 20, 35],
        [-150, -40, 125, 160],
      ],
      zMeta: [
        {
          name: "OXY",
          shape: [2, 3, 4, 4],
          dims: [
            { name: "time", len: 2, units: "days since 2020-01-01", calendar: "noleap" },
            { name: "depth", len: 3, units: "m" },
            { name: "lat", len: 4, units: "degrees_north" },
            { name: "lon", len: 4, units: "degrees_east" },
          ],
        },
      ],
    });
    usePlotStore.setState({ multiFileInfo: null });
    const r2 = render(React.createElement(DepthProfileDrawer));
    const timeSel2 = r2.getByLabelText("时间步选择") as HTMLSelectElement;
    expect(timeSel2.textContent).toContain("2020-01");
    expect(timeSel2.textContent).toContain("2021-01");
    expect(timeSel2.textContent).not.toContain("2020-12");
  });
});
