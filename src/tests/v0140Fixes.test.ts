import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import * as THREE from "three";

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

// Controllable mocks for Starfield's next-themes & @react-three/fiber hooks
const mockThemeState: { theme: string; resolvedTheme: string } = {
  theme: "dark",
  resolvedTheme: "dark",
};

vi.mock("next-themes", () => ({
  useTheme: () => mockThemeState,
}));

let mockCamera: THREE.Camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 1000);
const mockDomElement = document.createElement("canvas");

vi.mock("@react-three/fiber", () => ({
  useThree: () => ({
    camera: mockCamera,
    gl: { domElement: mockDomElement },
    size: { width: 1280, height: 720 },
  }),
  useFrame: () => {},
}));

import { Starfield } from "@/components/plots/Starfield";
import { getAxisDimAxis, getDimAxis, useDimAxis, useGeoDimAxis } from "@/hooks/useDimAxis";
import { GetArray } from "@/data/zarr/GetArray";
import { performFullReset } from "@/lib/resetState";
import {
  clearPersistedPrefs,
  getSavedDefaultCentralLon,
  initPersistedPrefs,
  withSuppressedPrefsSave,
} from "@/lib/persistPrefs";
import Navbar from "@/components/layout/NavBar/Navbar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DEFAULT_CENTRAL_LON, DEFAULT_NATIVE_CRS, parseCentralLon } from "@/data/geo/projectionPresets";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useCacheStore } from "@/stores/CacheStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useLanguageStore } from "@/lib/i18n";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function renderIntoDom(element: React.ReactElement): {
  container: HTMLDivElement;
  rerender: (next: React.ReactElement) => void;
  unmount: () => void;
} {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    rerender: (next) => {
      act(() => {
        root.render(next);
      });
    },
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function makeFake2DContext(): CanvasRenderingContext2D {
  const grad = { addColorStop: () => {} };
  return {
    fillStyle: "",
    globalCompositeOperation: "source-over",
    filter: "none",
    globalAlpha: 1,
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
    fillRect: () => {},
    createImageData: (w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }),
    putImageData: () => {},
    save: () => {},
    restore: () => {},
    drawImage: () => {},
    beginPath: () => {},
    arc: () => {},
    fill: () => {},
  } as unknown as CanvasRenderingContext2D;
}

describe("v0.14.0 Fix 1: Starfield hides sky meshes during ALL exports, keeps atmos halo only on dark exports", () => {
  let getContextSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(() => makeFake2DContext() as any);
    mockThemeState.theme = "dark";
    mockThemeState.resolvedTheme = "dark";
    mockCamera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 1000);
    useImageExportStore.setState({ hideAxisControls: false, backdrop: "paper" });
  });

  afterEach(() => {
    getContextSpy.mockRestore();
    useImageExportStore.setState({ hideAxisControls: false, backdrop: "paper" });
  });

  it("renders live dark-mode starfield (ortho quad & perspective sphere) + atmospheric halo and dblclick listener", () => {
    const addListenerSpy = vi.spyOn(mockDomElement, "addEventListener");

    // Orthographic live dark mode
    const orthoView = renderIntoDom(React.createElement(Starfield));
    expect(orthoView.container.querySelector('mesh[name="starfield-sky-quad"]')).not.toBeNull();
    expect(orthoView.container.querySelector('mesh[name="starfield-sky-sphere"]')).toBeNull();
    expect(orthoView.container.querySelector('mesh[name="starfield-atmos-halo"]')).not.toBeNull();
    expect(addListenerSpy.mock.calls.some(([evt]) => evt === "dblclick")).toBe(true);
    orthoView.unmount();

    // Perspective live dark mode
    mockCamera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 1000);
    const perspView = renderIntoDom(React.createElement(Starfield));
    expect(perspView.container.querySelector('mesh[name="starfield-sky-sphere"]')).not.toBeNull();
    expect(perspView.container.querySelector('mesh[name="starfield-sky-quad"]')).toBeNull();
    expect(perspView.container.querySelector('mesh[name="starfield-atmos-halo"]')).not.toBeNull();
    perspView.unmount();

    // Live light mode hides both starfield and halo
    mockThemeState.theme = "light";
    mockThemeState.resolvedTheme = "light";
    const lightView = renderIntoDom(React.createElement(Starfield));
    expect(lightView.container.querySelectorAll("mesh")).toHaveLength(0);
    lightView.unmount();

    addListenerSpy.mockRestore();
  });

  it("NEVER renders starfield sky quad or sphere during dark export, keeping ONLY atmospheric Fresnel limb halo", () => {
    const addListenerSpy = vi.spyOn(mockDomElement, "addEventListener");
    useImageExportStore.setState({ hideAxisControls: true, backdrop: "dark" });

    // Ortho camera dark export
    mockCamera = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 1000);
    const orthoDarkExport = renderIntoDom(React.createElement(Starfield));
    expect(orthoDarkExport.container.querySelector('mesh[name="starfield-sky-quad"]')).toBeNull();
    expect(orthoDarkExport.container.querySelector('mesh[name="starfield-sky-sphere"]')).toBeNull();
    expect(orthoDarkExport.container.querySelector('mesh[name="starfield-atmos-halo"]')).not.toBeNull();
    expect(addListenerSpy.mock.calls.some(([evt]) => evt === "dblclick")).toBe(false);
    orthoDarkExport.unmount();

    // Perspective camera dark export (even when live UI is in light theme)
    mockThemeState.theme = "light";
    mockThemeState.resolvedTheme = "light";
    mockCamera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 1000);
    const perspDarkExport = renderIntoDom(React.createElement(Starfield));
    expect(perspDarkExport.container.querySelector('mesh[name="starfield-sky-quad"]')).toBeNull();
    expect(perspDarkExport.container.querySelector('mesh[name="starfield-sky-sphere"]')).toBeNull();
    expect(perspDarkExport.container.querySelector('mesh[name="starfield-atmos-halo"]')).not.toBeNull();
    perspDarkExport.unmount();

    addListenerSpy.mockRestore();
  });

  it("renders NEITHER starfield NOR atmospheric halo during paper/transparent exports", () => {
    for (const backdrop of ["paper", "transparent"] as const) {
      useImageExportStore.setState({ hideAxisControls: true, backdrop });
      const view = renderIntoDom(React.createElement(Starfield));
      expect(view.container.querySelector('mesh[name="starfield-sky-quad"]')).toBeNull();
      expect(view.container.querySelector('mesh[name="starfield-sky-sphere"]')).toBeNull();
      expect(view.container.querySelector('mesh[name="starfield-atmos-halo"]')).toBeNull();
      expect(view.container.querySelectorAll("mesh")).toHaveLength(0);
      view.unmount();
    }
  });
});

describe("v0.14.0 Fix 2: FlatMap coastlines & axes never slice projected axisDimArrays on refetch", () => {
  const projX = Array.from({ length: 1165 }, (_, i) => -20000000 + i * 34364);
  const projY = Array.from({ length: 540 }, (_, i) => -10000000 + i * 37105);
  const rawX = Array.from({ length: 720 }, (_, i) => -179.75 + i * 0.5);
  const rawY = Array.from({ length: 360 }, (_, i) => -89.75 + i * 0.5);
  const timeArr = Array.from({ length: 12 }, (_, i) => i);

  beforeEach(() => {
    useAnalysisStore.setState({ analysisMode: false, analysisDepthRange: null });
    useGlobalStore.setState({
      initStore: "test-multi-file",
      variable: "sst",
      idx4D: 0,
      flipY: false,
      dataShape: [1, 360, 720],
      dimNames: ["time", "lat", "lon"],
      dimUnits: ["months since 2000-01-01", "degrees_north", "degrees_east"],
      dimArrays: [timeArr, rawY, rawX],
      axisDimArrays: [timeArr, projY, projX],
      axisDimNames: ["time", "Y", "X"],
      axisDimUnits: ["months since 2000-01-01", "m", "m"],
      remapTexture: new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType),
    });
    usePlotStore.setState({
      plotType: "flat",
      xSlice: [0, 720],
      ySlice: [0, 360],
      zSlice: [0, null],
    });
    useZarrStore.setState({
      useNC: true,
      compress: false,
      coarsen: false,
      kernelSize: 1,
      kernelDepth: 1,
      axisMapping: { x: 2, y: 1, z: -1 },
      ndSlices: [
        [3, 4],
        [0, 360],
        [0, 720],
      ],
      xSlice: [0, 720],
      ySlice: [0, 360],
      zSlice: [0, 1],
      ncModule: null,
    });
  });

  afterEach(() => {
    useGlobalStore.setState({ remapTexture: undefined });
    useZarrStore.setState({ ncModule: null });
  });

  it("getAxisDimAxis & useDimAxis preserve full projected 1165x540 axisDimArrays even if xSlice=[0,720]", () => {
    // 1) Imperative getAxisDimAxis() never slices projected axisDimArrays
    const imperative = getAxisDimAxis();
    expect(imperative.xArray).toHaveLength(1165);
    expect(imperative.yArray).toHaveLength(540);
    expect(imperative.xArray![1164]).toBe(projX[1164]);
    expect(imperative.yArray![539]).toBe(projY[539]);

    // 2) getDimAxis() STILL slices raw geographic dimArrays normally
    usePlotStore.setState({ xSlice: [10, 110], ySlice: [20, 120] });
    const geoImperative = getDimAxis();
    expect(geoImperative.xArray).toHaveLength(100);
    expect(geoImperative.yArray).toHaveLength(100);
    // And getAxisDimAxis() STILL keeps full projected 1165x540
    expect(getAxisDimAxis().xArray).toHaveLength(1165);
    expect(getAxisDimAxis().yArray).toHaveLength(540);

    // 3) React hooks useDimAxis() and useGeoDimAxis() match (including flipY reversal on full projected yArray)
    let hookDimRes: ReturnType<typeof useDimAxis> | null = null;
    let hookGeoRes: ReturnType<typeof useGeoDimAxis> | null = null;
    const Probe = () => {
      hookDimRes = useDimAxis();
      hookGeoRes = useGeoDimAxis();
      return null;
    };
    useGlobalStore.setState({ flipY: true });
    const view = renderIntoDom(React.createElement(Probe));
    expect(hookDimRes!.xArray).toHaveLength(1165);
    expect(hookDimRes!.yArray).toHaveLength(540);
    expect(hookDimRes!.yArray![0]).toBe(projY[539]);
    expect(hookDimRes!.yArray![539]).toBe(projY[0]);
    expect(hookGeoRes!.xArray).toHaveLength(100);
    expect(hookGeoRes!.yArray).toHaveLength(100);
    view.unmount();

    // 4) Non-reprojected (remapTexture undefined) resumes normal slicing
    useGlobalStore.setState({ remapTexture: undefined, flipY: false });
    expect(getAxisDimAxis().xArray).toHaveLength(100);
    expect(getAxisDimAxis().yArray).toHaveLength(100);
  });

  it("GetArray keeps PlotStore xSlice/ySlice=[0,null] when FlatMap is reprojected while preserving raw ZarrStore slices", async () => {
    const cache = useCacheStore.getState().cache;
    // 4D multi-file shape [12, 1, 360, 720] with axisMapping { x: 3, y: 2, z: 1 } and stepped time slice [3, 4]
    useZarrStore.setState({
      axisMapping: { x: 3, y: 2, z: 1 },
      ndSlices: [
        [3, 4],
        [0, 1],
        [0, 360],
        [0, 720],
      ],
      ncModule: {
        isNative: true,
        getVariableInfo: async () => ({
          shape: [12, 1, 360, 720],
          chunks: [1, 1, 360, 720],
          dtype: "float32",
          attributes: {},
        }),
      },
    });
    const cacheBase = "test-multi-file_sst_3-4_P_P_P";
    cache.set(`${cacheBase}_chunk_z0_y0_x0`, {
      data: new Float32Array(4),
      shape: [1, 360, 720],
      stride: [360 * 720, 720, 1],
      scaling: 0,
      compressed: false,
      coarsened: false,
      kernel: { kernelDepth: undefined, kernelSize: undefined },
      origin: [0, 0, 0],
      sliceStart: [0, 0, 0],
      complete: true,
      range: { min: 1, max: 30 },
    });

    // When FlatMap is reprojected (plotType='flat' + remapTexture active), GetArray must NOT overwrite PlotStore xSlice/ySlice with [0,720]/[0,360]
    await GetArray("sst", { silent: true });
    expect(usePlotStore.getState().xSlice).toEqual([0, null]);
    expect(usePlotStore.getState().ySlice).toEqual([0, null]);
    expect(useZarrStore.getState().xSlice).toEqual([0, 720]);
    expect(useZarrStore.getState().ySlice).toEqual([0, 360]);

    // When FlatMap is NOT reprojected (remapTexture undefined), GetArray commits raw slices to both stores
    useGlobalStore.setState({ remapTexture: undefined });
    await GetArray("sst", { silent: true });
    expect(usePlotStore.getState().xSlice).toEqual([0, 720]);
    expect(usePlotStore.getState().ySlice).toEqual([0, 360]);
    expect(useZarrStore.getState().xSlice).toEqual([0, 720]);
    expect(useZarrStore.getState().ySlice).toEqual([0, 360]);
  });
});

describe("v0.14.0 Fix 3: FlatMap performFullReset restores eqc centered at saved defaultCentralLon", () => {
  const stdLats = Array.from({ length: 18 }, (_, i) => -85 + i * 10);
  const stdLons = Array.from({ length: 36 }, (_, i) => -175 + i * 10);
  const wrappedJamstecLons = [
    ...Array.from({ length: 18 }, (_, i) => 5 + i * 10),
    ...Array.from({ length: 18 }, (_, i) => -175 + i * 10),
  ];

  function setupGlobalFlatDataset(lons: number[]) {
    useZarrStore.setState({
      ndSlices: [],
      axisMapping: { x: -1, y: -1, z: -1 },
      xSlice: [0, null],
      ySlice: [0, null],
      zSlice: [0, null],
      silentReFetchNonce: 0,
    });
    useGlobalStore.setState({
      variable: "temp",
      dataShape: [18, lons.length],
      dimNames: ["lat", "lon"],
      dimUnits: ["degrees_north", "degrees_east"],
      dimArrays: [stdLats, lons],
      axisDimArrays: [stdLats, lons],
      axisDimNames: ["lat", "lon"],
      axisDimUnits: ["degrees_north", "degrees_east"],
      zMeta: [{ name: "temp", shape: [18, lons.length] }],
      valueScales: [{ minVal: 0, maxVal: 30 }],
      scalingFactors: [0],
      isFlat: true,
      borderCompatible: true,
      flipY: false,
      remapTexture: undefined,
    });
    usePlotStore.setState({
      plotType: "flat",
      is360Deg: false,
      xSlice: [0, null],
      ySlice: [0, null],
      zSlice: [0, null],
      origFieldMeta: null,
      diffMeta: null,
    });
  }

  afterEach(() => {
    clearPersistedPrefs();
    window.localStorage.clear();
    useGlobalStore.setState({ remapTexture: undefined });
  });

  it("restores eqc centered at DEFAULT_CENTRAL_LON (-160°) when starting from native (destCRS=undefined)", () => {
    setupGlobalFlatDataset(stdLons);
    usePlotStore.setState({
      destCRS: undefined,
      nativeCRS: undefined,
      preferredFlatPreset: "native",
      centralLon: 0,
    });

    performFullReset();

    const p = usePlotStore.getState();
    expect(p.centralLon).toBe(DEFAULT_CENTRAL_LON);
    expect(p.preferredFlatPreset).toBe("eqc");
    expect(p.nativeCRS).toBe(DEFAULT_NATIVE_CRS);
    expect(p.destCRS).toContain("+proj=eqc");
    expect(parseCentralLon(p.destCRS)).toBe(DEFAULT_CENTRAL_LON);
    expect(useGlobalStore.getState().remapTexture).toBeDefined();
  });

  it("restores eqc centered at DEFAULT_CENTRAL_LON (-160°) when starting from Robinson (preferredFlatPreset='robin')", () => {
    setupGlobalFlatDataset(stdLons);
    usePlotStore.setState({
      nativeCRS: DEFAULT_NATIVE_CRS,
      destCRS: "+proj=robin +lon_0=0 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs",
      preferredFlatPreset: "robin",
      centralLon: 0,
    });

    performFullReset();

    const p = usePlotStore.getState();
    expect(p.centralLon).toBe(DEFAULT_CENTRAL_LON);
    expect(p.preferredFlatPreset).toBe("eqc");
    expect(p.destCRS).toContain("+proj=eqc");
    expect(parseCentralLon(p.destCRS)).toBe(DEFAULT_CENTRAL_LON);
    expect(useGlobalStore.getState().remapTexture).toBeDefined();
  });

  it("detects global coverage on antimeridian-wrapped [0.5..179.5, -179.5..-0.5] longitudes and keeps eqc at -160°", () => {
    setupGlobalFlatDataset(wrappedJamstecLons);
    usePlotStore.setState({
      is360Deg: false,
      nativeCRS: DEFAULT_NATIVE_CRS,
      destCRS: "+proj=eqc +lon_0=0 +datum=WGS84 +units=m +no_defs",
      preferredFlatPreset: "eqc",
      centralLon: 0,
    });

    performFullReset();

    const p = usePlotStore.getState();
    expect(p.centralLon).toBe(DEFAULT_CENTRAL_LON);
    expect(p.preferredFlatPreset).toBe("eqc");
    expect(p.destCRS).toContain("+proj=eqc");
    expect(parseCentralLon(p.destCRS)).toBe(DEFAULT_CENTRAL_LON);
    expect(useGlobalStore.getState().remapTexture).toBeDefined();
  });

  it("respects the user's persisted custom default centralLon loaded via initPersistedPrefs()", async () => {
    window.localStorage.setItem(
      "browzarr-viz-prefs-v2",
      JSON.stringify({
        schemaVersion: 5,
        centralLonVer: 6,
        plot: { centralLon: 150 },
      })
    );
    await initPersistedPrefs();
    expect(getSavedDefaultCentralLon()).toBe(150);

    setupGlobalFlatDataset(stdLons);
    withSuppressedPrefsSave(() => {
      usePlotStore.setState({
        destCRS: undefined,
        preferredFlatPreset: "robin",
        centralLon: 0,
      });
    });

    performFullReset();

    const p = usePlotStore.getState();
    expect(p.centralLon).toBe(150);
    expect(p.preferredFlatPreset).toBe("eqc");
    expect(p.destCRS).toContain("+proj=eqc");
    expect(parseCentralLon(p.destCRS)).toBe(150);

    clearPersistedPrefs();
    expect(getSavedDefaultCentralLon()).toBe(DEFAULT_CENTRAL_LON);
  });
});

describe("v0.14.0 Fix 4: Navbar Reset button executes performFullReset directly in 1 click with zero <dialog>", () => {
  beforeEach(() => {
    clearPersistedPrefs();
    useLanguageStore.setState({ language: "zh" });
    useGlobalStore.setState({
      plotOn: true,
      variables: ["temp"],
      variable: "temp",
      dataShape: [18, 36],
      dimNames: ["lat", "lon"],
      dimUnits: ["degrees_north", "degrees_east"],
      dimArrays: [
        Array.from({ length: 18 }, (_, i) => -85 + i * 10),
        Array.from({ length: 36 }, (_, i) => -175 + i * 10),
      ],
      borderCompatible: true,
      isFlat: true,
    });
    usePlotStore.setState({
      plotType: "flat",
      selectedBasinId: 5,
      preferredFlatPreset: "robin",
      destCRS: "+proj=robin +lon_0=0 +datum=WGS84 +units=m +no_defs",
      centralLon: 0,
      xSlice: [0, null],
      ySlice: [0, null],
      zSlice: [0, null],
    });
  });

  it("triggers full reset on the very first click and renders no confirmation dialog", () => {
    const prevResetNonce = usePlotStore.getState().resetNonce;
    const navView = renderIntoDom(
      React.createElement(TooltipProvider, null, React.createElement(Navbar))
    );

    const resetBtn = navView.container.querySelector(
      'button[aria-label="重置并还原初始状态"]'
    ) as HTMLButtonElement | null;
    expect(resetBtn).not.toBeNull();
    expect(document.body.querySelector("dialog")).toBeNull();

    act(() => {
      resetBtn!.click();
    });

    expect(document.body.querySelector("dialog")).toBeNull();
    const p = usePlotStore.getState();
    expect(p.resetNonce).toBe(prevResetNonce + 1);
    expect(p.selectedBasinId).toBe(0);
    expect(p.preferredFlatPreset).toBe("eqc");
    expect(p.centralLon).toBe(DEFAULT_CENTRAL_LON);
    expect(p.destCRS).toContain("+proj=eqc");
    expect(parseCentralLon(p.destCRS)).toBe(DEFAULT_CENTRAL_LON);

    navView.unmount();
  });
});
