import { describe, expect, it, beforeEach, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

// Mock CSS files imported by React components / barrels (Vitest + Next.js PostCSS config)
vi.mock("@/components/layout/css/MainPanel.css", () => ({}));
vi.mock("@/components/layout/css/Navbar.css", () => ({}));
vi.mock("@/components/layout/css/Footer.css", () => ({}));
vi.mock("@/components/layout/css/Colorbar.css", () => ({}));
vi.mock("@/components/layout/css/AxisBars.css", () => ({}));
vi.mock("@/components/layout/css/Analysis.css", () => ({}));
vi.mock("@/components/layout/css/Error.css", () => ({}));
vi.mock("@/components/layout/css/KeyFrames.css", () => ({}));
vi.mock("@/components/layout/css/Loading.css", () => ({}));
vi.mock("@/components/layout/css/MetaData.css", () => ({}));
vi.mock("@/components/layout/css/MiddleSlider.css", () => ({}));
vi.mock("@/components/layout/css/PlotLineButton.css", () => ({}));
vi.mock("@/components/layout/css/PlotLineOptions.css", () => ({}));
vi.mock("@/components/layout/css/ResizeBar.css", () => ({}));
vi.mock("@/components/layout/css/Scalers.css", () => ({}));
vi.mock("@/components/layout/css/ShaderEditor.css", () => ({}));
vi.mock("@/components/layout/css/ShowAnalysis.css", () => ({}));
vi.mock("@/components/layout/css/ShowLinePlot.css", () => ({}));
vi.mock("@/components/layout/css/ThemeSwitch.css", () => ({}));
vi.mock("@/components/layout/css/tweakpane.css", () => ({}));
vi.mock("@/components/layout/css/VariableScroller.css", () => ({}));
vi.mock("@/components/layout/css/WelcomeSplash.css", () => ({}));
vi.mock("@/components/plots/Plots.css", () => ({}));
vi.mock("@/components/plots/plotarea/LinePlot.css", () => ({}));

import { OCEAN_BASINS } from "@/lib/oceanBasins";
import { AboutModal, ABOUT_DESCRIPTION_ZH, ABOUT_DESCRIPTION_EN } from "@/components/elements/AboutModal";
import { ShortcutsModal, SHORTCUTS } from "@/components/elements/ShortcutsModal";
import { PointProbe } from "@/components/elements/PointProbe";
import { OceanAnalysisPanel } from "@/components/elements/OceanAnalysisPanel";
import Navbar from "@/components/layout/NavBar/Navbar";
import { TooltipProvider } from "@/components/ui/tooltip";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function renderIntoDom(element: React.ReactElement): { container: HTMLDivElement; unmount: () => void } {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}
import {
  computeValueCropBounds,
  normalizedCropToDisplayValue,
  displayValueToNormalizedCrop,
  updateValueCropRangeFromDisplay,
} from "@/components/layout/MainPanel/AdjustPlot";
import { performFullReset } from "@/lib/resetState";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useLanguageStore } from "@/lib/i18n";
import { DEFAULT_CENTRAL_LON } from "@/data/geo/projectionPresets";
import { IDENTITY_CONVERSION, UNIT_PRESETS } from "@/lib/unitConversion";

describe("UI Polish — Ocean Basins, PointProbe, Analytics, About, Shortcuts, Value-Crop & Full Reset", () => {
  beforeEach(() => {
    useLanguageStore.setState({ language: "zh" });
    useZarrStore.setState({
      ndSlices: [],
      axisMapping: { x: -1, y: -1, z: -1 },
      silentReFetchNonce: 0,
    });
    useGlobalStore.setState({
      variable: "temp",
      dataShape: [12, 18, 36],
      dimNames: ["time", "lat", "lon"],
      dimUnits: ["months since 2000-01-01", "degrees_north", "degrees_east"],
      dimArrays: [
        Array.from({ length: 12 }, (_, i) => i),
        Array.from({ length: 18 }, (_, i) => -85 + i * 10),
        Array.from({ length: 36 }, (_, i) => -175 + i * 10),
      ],
      zMeta: [{ name: "temp", shape: [12, 18, 36] }],
      valueScales: [{ minVal: 0, maxVal: 100 }],
      scalingFactors: [0],
      timeSeries: {},
      dimCoords: {},
      isFlat: false,
      borderCompatible: true,
      units: ["°C"],
    });
  });

  it("OCEAN_BASINS uses full unambiguous Chinese names with zero misleading 2-char abbreviations", () => {
    const forbiddenShort = new Set(["南大", "北大", "北太", "南太"]);
    const shortLabels = OCEAN_BASINS.map((b) => b.shortZh);
    for (const bad of forbiddenShort) {
      expect(shortLabels).not.toContain(bad);
    }
    expect(shortLabels).toEqual([
      "全球",
      "北太平洋",
      "南太平洋",
      "北大西洋",
      "南大西洋",
      "印度洋",
      "南大洋",
      "北冰洋",
    ]);
    // English names are distinct (no duplicate first-word collisions)
    const enNames = OCEAN_BASINS.map((b) => b.nameEn);
    expect(new Set(enNames).size).toBe(OCEAN_BASINS.length);
  });

  it("OceanAnalysisPanel renders spacious 2-column full basin names and removes the T-S tab (4 tabs total)", () => {
    usePlotStore.setState({
      showOceanPanel: true,
      oceanPanelTab: "basins",
      selectedBasinId: 0,
    });

    const viewZh = renderIntoDom(React.createElement(OceanAnalysisPanel));
    const htmlZh = viewZh.container.innerHTML;
    expect(htmlZh).toContain("grid-cols-4");
    expect(htmlZh).not.toContain("grid-cols-5");
    expect(htmlZh).not.toContain(">T-S<");
    expect(htmlZh).toContain("grid-cols-2");
    for (const name of ["北太平洋", "南太平洋", "北大西洋", "南大西洋", "印度洋", "南大洋", "北冰洋"]) {
      expect(htmlZh).toContain(name);
    }
    viewZh.unmount();

    useLanguageStore.setState({ language: "en" });
    const viewEn = renderIntoDom(React.createElement(OceanAnalysisPanel));
    const htmlEn = viewEn.container.innerHTML;
    expect(htmlEn).toContain("Region");
    expect(htmlEn).not.toContain(">T-S<");
    for (const name of ["North Pacific", "South Pacific", "North Atlantic", "South Atlantic", "Indian Ocean", "Southern Ocean", "Arctic Ocean"]) {
      expect(htmlEn).toContain(name);
    }
    viewEn.unmount();
  });

  it("PointProbe removes cramped 390px/410px overflow-hidden clipping and renders full value & pinned actions cleanly", () => {
    useGlobalStore.setState({
      variable: "o2",
      dataShape: [33, 180, 360],
      dimNames: ["time", "depth", "lat", "lon"],
      dimUnits: ["months since 2000-01-01", "m", "degrees_north", "degrees_east"],
      zMeta: [{ name: "o2", shape: [12, 33, 180, 360] }],
    });
    usePlotStore.setState({
      probePinned: true,
      layerBarVisible: true,
      probeInfo: {
        lat: 0.79,
        lon: 148.3,
        value: 198.42,
        unit: "µmol/kg",
        dimLabel: "depth=1",
        basinId: 2,
        x: 200,
        y: 200,
      },
    });

    const view = renderIntoDom(React.createElement(PointProbe));
    const html = view.container.innerHTML;
    expect(html).not.toContain("max-w-[390px]");
    expect(html).not.toContain("max-w-[min(410px");
    expect(html).not.toContain("overflow-hidden");
    expect(html).toContain("flex-wrap");
    expect(html).toContain("198.42");
    expect(html).toContain("北太平洋");
    expect(html).toContain("序列");
    expect(html).toContain("廓线");
    expect(html).toContain("取消固定");
    view.unmount();
  });

  it("AboutModal and ShortcutsModal render exact requested wording and Ctrl + Right-Drag pan hint", () => {
    expect(ABOUT_DESCRIPTION_ZH).toBe(
      "面向大气海洋与地球科学领域的高性能 NetCDF4 / HDF5 / MAT 与 WebGPU 可视化二次开发的桌面端产品。"
    );
    expect(ABOUT_DESCRIPTION_EN).toContain("atmospheric, marine, and Earth sciences");

    usePlotStore.setState({ showAboutModal: true, showShortcutsModal: true });
    const aboutView = renderIntoDom(React.createElement(AboutModal));
    expect(document.body.innerHTML).toContain(ABOUT_DESCRIPTION_ZH);
    aboutView.unmount();

    const shortcutsZh = renderIntoDom(React.createElement(ShortcutsModal));
    expect(document.body.innerHTML).toContain("右键拖拽");
    expect(document.body.innerHTML).toContain("平移主图视图");
    shortcutsZh.unmount();

    useLanguageStore.setState({ language: "en" });
    const shortcutsEn = renderIntoDom(React.createElement(ShortcutsModal));
    expect(document.body.innerHTML).toContain("Right-Drag");
    expect(document.body.innerHTML).toContain("Pan / move main view");
    shortcutsEn.unmount();
    usePlotStore.setState({ showAboutModal: false, showShortcutsModal: false });
  });

  it("Navbar reset button runs performFullReset directly in one click without a confirmation dialog", () => {
    useGlobalStore.setState({ plotOn: true, variables: ["temp"] });
    usePlotStore.setState({ selectedBasinId: 7 });
    const prevResetNonce = usePlotStore.getState().resetNonce;

    const navView = renderIntoDom(
      React.createElement(TooltipProvider, null, React.createElement(Navbar))
    );
    const resetTrigger = navView.container.querySelector('button[aria-label="重置并还原初始状态"]') as HTMLButtonElement | null;
    expect(resetTrigger).not.toBeNull();

    // Clicking toolbar Reset immediately executes performFullReset with zero confirmation dialog
    act(() => {
      resetTrigger!.click();
    });
    expect(document.body.querySelector("dialog")).toBeNull();
    expect(usePlotStore.getState().selectedBasinId).toBe(0);
    expect(usePlotStore.getState().resetNonce).toBe(prevResetNonce + 1);
    navView.unmount();
  });

  it("ShortcutsModal includes Ctrl + Right-Drag pan entry in both zh and en", () => {
    const panRow = SHORTCUTS.find(
      (r) => r.labelZh.includes("平移主图视图") || r.labelEn.toLowerCase().includes("pan / move main view")
    );
    expect(panRow).toBeDefined();
    expect(panRow?.keysZh).toEqual(["Ctrl", "右键拖拽"]);
    expect(panRow?.keysEn).toEqual(["Ctrl", "Right-Drag"]);
    expect(panRow?.labelZh).toBe("平移主图视图");
    expect(panRow?.labelEn).toBe("Pan / move main view");
  });

  it("value-cropping converts physical <-> normalized bounds accurately (including K -> °C unit conversion, cScale/cOffset & scalingFactors)", () => {
    // 1. Standard physical range [0, 350] with identity unit conversion
    const baseBounds = computeValueCropBounds({
      valueScales: { minVal: 0, maxVal: 350 },
      scalingFactorExp: 0,
      cScale: 1,
      cOffset: 0,
      unitConversion: IDENTITY_CONVERSION,
    });
    expect(baseBounds.dispMin).toBeCloseTo(0, 6);
    expect(baseBounds.dispMax).toBeCloseTo(350, 6);

    const norm60 = displayValueToNormalizedCrop(60, baseBounds, IDENTITY_CONVERSION);
    expect(norm60).toBeCloseTo(60 / 350, 6);
    expect(normalizedCropToDisplayValue(norm60, baseBounds, IDENTITY_CONVERSION)).toBeCloseTo(60, 5);

    // 2. Temperature in Kelvin (271.15 K .. 305.15 K) displayed in °C (-2 °C .. 32 °C)
    const kToC = UNIT_PRESETS.find((u) => u.id === "K_to_C")!;
    const tempBounds = computeValueCropBounds({
      valueScales: { minVal: 271.15, maxVal: 305.15 },
      scalingFactorExp: 0,
      cScale: 1,
      cOffset: 0,
      unitConversion: kToC,
      unitOpts: { isDelta: false, isPercent: false },
    });
    expect(tempBounds.dispMin).toBeCloseTo(-2, 5);
    expect(tempBounds.dispMax).toBeCloseTo(32, 5);

    const normMin5C = displayValueToNormalizedCrop(5, tempBounds, kToC, { isDelta: false, isPercent: false });
    const normMax25C = displayValueToNormalizedCrop(25, tempBounds, kToC, { isDelta: false, isPercent: false });
    expect(normMin5C).toBeCloseTo(7 / 34, 6);
    expect(normMax25C).toBeCloseTo(27 / 34, 6);
    expect(normalizedCropToDisplayValue(normMin5C, tempBounds, kToC, { isDelta: false, isPercent: false })).toBeCloseTo(5, 5);
    expect(normalizedCropToDisplayValue(normMax25C, tempBounds, kToC, { isDelta: false, isPercent: false })).toBeCloseTo(25, 5);

    // 3. Delta anomaly mode with K -> °C (must NOT apply -273.15 offset!)
    const deltaBounds = computeValueCropBounds({
      valueScales: { minVal: -4, maxVal: 4 },
      unitConversion: kToC,
      unitOpts: { isDelta: true, isPercent: false },
    });
    const normDelta = displayValueToNormalizedCrop(2, deltaBounds, kToC, { isDelta: true, isPercent: false });
    expect(normDelta).toBeCloseTo(0.75, 6);
    expect(normalizedCropToDisplayValue(normDelta, deltaBounds, kToC, { isDelta: true, isPercent: false })).toBeCloseTo(2, 5);

    // 4. Value crop bounds stay anchored to true raw physical range even when Colorbar is stretched (cScale=2, cOffset=-0.25)
    const stretchedBounds = computeValueCropBounds({
      valueScales: { minVal: 0, maxVal: 1000 },
      scalingFactorExp: -1, // 0..100 physical
      cScale: 2,
      cOffset: -0.25,
      unitConversion: IDENTITY_CONVERSION,
    });
    expect(stretchedBounds.physMin).toBeCloseTo(0, 5);
    expect(stretchedBounds.physMax).toBeCloseTo(100, 5);
    const midNorm = displayValueToNormalizedCrop(50, stretchedBounds, IDENTITY_CONVERSION);
    expect(midNorm).toBeCloseTo(0.5, 6);

    // 5. Clamping & min <= max ordering invariant
    const clampedOut = updateValueCropRangeFromDisplay([0.2, 0.8], "min", -999, baseBounds, IDENTITY_CONVERSION);
    expect(clampedOut).toEqual([0, 0.8]);

    const clampedHigh = updateValueCropRangeFromDisplay([0.2, 0.8], "max", 9999, baseBounds, IDENTITY_CONVERSION);
    expect(clampedHigh).toEqual([0.2, 1]);

    // Typing min > current max maintains min <= max
    const crossedMin = updateValueCropRangeFromDisplay([0.1, 0.4], "min", 280, baseBounds, IDENTITY_CONVERSION);
    expect(crossedMin[0]).toBeCloseTo(0.8, 6);
    expect(crossedMin[1]).toBeCloseTo(0.8, 6);
    expect(crossedMin[0]).toBeLessThanOrEqual(crossedMin[1]);

    // Typing max < current min maintains min <= max
    const crossedMax = updateValueCropRangeFromDisplay([0.6, 0.9], "max", 70, baseBounds, IDENTITY_CONVERSION);
    expect(crossedMax[0]).toBeCloseTo(0.2, 6);
    expect(crossedMax[1]).toBeCloseTo(0.2, 6);
    expect(crossedMax[0]).toBeLessThanOrEqual(crossedMax[1]);
  });

  it("performFullReset completely resets plot, markers, box, basemaps, centralLon, temporal/export cancellation, resetNonce & stepped collapsed slices", () => {
    const kToC = UNIT_PRESETS.find((u) => u.id === "K_to_C")!;
    const prevAbort = usePlotStore.getState().abortTemporalNonce;
    const prevResetNonce = usePlotStore.getState().resetNonce;
    const prevCancelExport = useImageExportStore.getState().exportCancelNonce;
    const prevResetCam = usePlotStore.getState().resetCamera;

    // Simulate 4D merged time dataset stepped to frame 142
    useGlobalStore.setState({
      variable: "o2",
      dataShape: [33, 180, 360],
      dimNames: ["time", "depth", "lat", "lon"],
      zMeta: [{ name: "o2", shape: [774, 33, 180, 360] }],
      timeSeries: { s1: { x: [1, 2] } },
      dimCoords: { s1: { first: { name: "lat", loc: 0, units: "deg" }, second: { name: "lon", loc: 0, units: "deg" }, plot: { units: "u" } } },
    });
    useZarrStore.setState({
      axisMapping: { x: 3, y: 2, z: 1 },
      ndSlices: [[142, 143], [0, 33], [0, 180], [0, 360]],
      silentReFetchNonce: 0,
    });
    useImageExportStore.setState({ animate: true });
    useAnalysisStore.setState({
      analysisMode: true,
      analysisShape: [1, 180, 360],
      showAnalysisPanel: true,
      useEditor: true,
    });
    useColormapStore.getState().setDiscreteLevels(10);
    usePlotStore.setState({
      surfaceMarkers: [{ id: "m1", kind: "timeseries", lat: 10, lon: 150, color: "#38bdf8" }],
      customRegionBox: { latMin: -10, latMax: 10, lonMin: 120, lonMax: 180 },
      playbackStatus: { loading: true, label: "Loading 142/774" },
      valueRange: [0.15, 0.75],
      xRange: [-0.5, 0.5],
      yRange: [-0.4, 0.6],
      zRange: [-0.8, 0.2],
      centralLon: 20,
      selectedBasinId: 7,
      temporalMode: "anomaly",
      temporalSigMask: new Uint8Array([1, 0, 1]),
      unitConversion: kToC,
      showLakes: true,
      showRivers: true,
      showBorders: true,
      showCoastlines: false,
      showOceanBasemap: true,
      showLandBasemap: false,
      showIsoSurface: true,
      showVectorOverlay: true,
      showCrossSection: true,
      showSliceX: true,
      showSliceY: true,
      showSliceZ: true,
      sliceXPos: 0.2,
      sliceYPos: 0.8,
      sliceZPos: 0.3,
      cScale: 2.5,
      cOffset: -0.3,
      transparency: 4,
      revTransparency: true,
      nanTransparency: 0.5,
      nanColor: "#112233",
      volumeNanVisible: true,
      vShowVolume: false,
      vOpacityMode: "diverging",
      vTransferRange: true,
      vTransferScale: 2.2,
      quality: 600,
      useRayMarch: true,
      volumeMode: "max",
      animate: true,
      playingCollapsedDim: 0,
      rotateFlat: true,
      animProg: 0.65,
      probePinned: true,
      probeInfo: { lon: 140, lat: 15, value: 22.3, basinId: 2, x: 100, y: 100 },
      selectTS: true,
      selectProfile: false,
      exportBbox: [100, 140, 0, 40],
      oceanPanelTab: "qc",
    });

    performFullReset();

    const p = usePlotStore.getState();
    const ex = useImageExportStore.getState();
    const z = useZarrStore.getState();
    const a = useAnalysisStore.getState();
    const g = useGlobalStore.getState();
    const c = useColormapStore.getState();

    // Dataset & variable remain intact
    expect(g.variable).toBe("o2");

    // Tasks cancelled / stopped
    expect(p.abortTemporalNonce).toBe(prevAbort + 1);
    expect(ex.exportCancelNonce).toBe(prevCancelExport + 1);
    expect(ex.animate).toBe(false);
    expect(p.animate).toBe(false);
    expect(p.playingCollapsedDim).toBeNull();
    expect(p.rotateFlat).toBe(false);
    expect(p.playbackStatus).toBeNull();

    // Markers, box, drawers & resetNonce
    expect(p.surfaceMarkers).toEqual([]);
    expect(p.customRegionBox).toBeNull();
    expect(p.selectTS).toBe(false);
    expect(p.selectProfile).toBe(false);
    expect(p.resetNonce).toBe(prevResetNonce + 1);

    // Ranges, centralLon, basemaps, overlays, rendering defaults
    expect(p.valueRange).toEqual([0, 1]);
    expect(p.xRange).toEqual([-1, 1]);
    expect(p.yRange).toEqual([-1, 1]);
    expect(p.zRange).toEqual([-1, 1]);
    expect(p.centralLon).toBe(DEFAULT_CENTRAL_LON);
    expect(p.selectedBasinId).toBe(0);
    expect(p.temporalMode).toBe("raw");
    expect(p.temporalSigMask).toBeNull();
    expect(p.unitConversion).toEqual(IDENTITY_CONVERSION);
    expect(p.showLakes).toBe(false);
    expect(p.showRivers).toBe(false);
    expect(p.showBorders).toBe(false);
    expect(p.showCoastlines).toBe(true);
    expect(p.showOceanBasemap).toBe(false);
    expect(p.showLandBasemap).toBe(true);
    expect(p.showIsoSurface).toBe(false);
    expect(p.showVectorOverlay).toBe(false);
    expect(p.showCrossSection).toBe(false);
    expect(p.showSliceX).toBe(false);
    expect(p.showSliceY).toBe(false);
    expect(p.showSliceZ).toBe(false);
    expect(p.sliceXPos).toBe(0.5);
    expect(p.sliceYPos).toBe(0.5);
    expect(p.sliceZPos).toBe(0.5);
    expect(p.cScale).toBe(1);
    expect(p.cOffset).toBe(0);
    expect(p.transparency).toBe(0);
    expect(p.revTransparency).toBe(false);
    expect(p.nanTransparency).toBe(0);
    expect(p.nanColor).toBe("#EBEAEA");
    expect(p.volumeNanVisible).toBe(false);
    expect(p.vShowVolume).toBe(true);
    expect(p.vOpacityMode).toBe("linear");
    expect(p.vTransferRange).toBe(false);
    expect(p.vTransferScale).toBe(1);
    expect(p.quality).toBe(200);
    expect(p.useRayMarch).toBe(false);
    expect(p.volumeMode).toBe("additive");
    expect(p.animProg).toBe(0);
    expect(p.probePinned).toBe(false);
    expect(p.probeInfo).toBeNull();
    expect(p.exportBbox).toBeNull();
    expect(p.oceanPanelTab).toBe("basins");
    expect(p.resetCamera).toBe(!prevResetCam);

    // Analysis, Colormap & Global transient curves cleared
    expect(a.analysisMode).toBe(false);
    expect(a.showAnalysisPanel).toBe(false);
    expect(a.useEditor).toBe(false);
    expect(c.discreteLevels).toBe(0);
    expect(g.timeSeries).toEqual({});
    expect(g.dimCoords).toEqual({});

    // Stepped collapsed time slice reset back to frame 0 and triggered silent refetch
    expect(z.ndSlices[0]).toEqual([0, 1]);
    expect(z.silentReFetchNonce).toBe(1);

    // Calling reset again when already at frame 0 must NOT trigger a redundant refetch
    performFullReset();
    expect(useZarrStore.getState().silentReFetchNonce).toBe(1);
  });
});
