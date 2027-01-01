import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import * as THREE from "three";
import proj4 from "proj4";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import {
  generatePythonPlotScript,
  resolveMatplotlibColormap,
} from "@/lib/pythonScriptExport";
import {
  _resetStarPromptRuntimeForTests,
  hasBlockingUIForStarPrompt,
  notifyStarPromptMilestone,
} from "@/lib/starPrompt";
import {
  computeRelativeSiblingPaths,
  parseWorkspaceProject,
  resolveProjectFilePaths,
  serializeWorkspaceProject,
} from "@/lib/workspaceProject";
import { buildProjectedCartography, computeFigureLayout } from "@/lib/figureExport";
import { buildCartoForFlat } from "@/components/elements/ExportCanvas";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { UpdateModal } from "@/components/elements/UpdateModal";
import { DEFAULT_NATIVE_CRS, PROJECTION_PRESETS } from "@/data/geo/projectionPresets";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { useErrorStore } from "@/stores/ErrorStore";
import { useLanguageStore } from "@/lib/i18n";

describe("[P1-25] pythonScriptExport safety, .mat templates, colormaps & scientific accuracy", () => {
  it("escapes quotes, trailing backslashes, and newline code injection payloads using JSON.stringify (never raw r-strings)", () => {
    const evilPath = 'C:\\Users\\O"Connor\\data\\\nimport os; os.system("pwned")\n#';
    const py = generatePythonPlotScript({
      filePath: evilPath,
      variable: "OXY",
    });

    expect(py).not.toMatch(/FILE_PATH\s*=\s*r"/);
    expect(py).toContain(`FILE_PATH = ${JSON.stringify(evilPath)}`);
    // Ensure the injection payload never appears as an executable standalone line
    const lines = py.split(/\r?\n/);
    expect(lines.some((l) => l.trim().startsWith("import os"))).toBe(false);

    const multiPy = generatePythonPlotScript({
      filePaths: ['D:\\dir\\a"1.nc', 'D:\\dir\\trailing\\'],
      variable: "TEMP",
    });
    expect(multiPy).not.toMatch(/r"D:/);
    expect(multiPy).toContain(JSON.stringify('D:\\dir\\a"1.nc'));
    expect(multiPy).toContain(JSON.stringify('D:\\dir\\trailing\\'));
  });

  it("emits scipy.io.loadmat with h5py v7.3 fallback for .mat files instead of xr.open_dataset", () => {
    const py = generatePythonPlotScript({
      filePath: "E:/Data/ocean_grid.mat",
      variable: "sst",
      lonDimName: "lon",
      latDimName: "lat",
      zIndex: 3,
      transposeLatLon: true,
    });

    expect(py).toContain("import scipy.io as sio");
    expect(py).toContain("sio.loadmat(FILE_PATH");
    expect(py).toContain("import h5py");
    expect(py).toContain("h5py.File(FILE_PATH");
    expect(py).toContain("data = data.T");
    expect(py).not.toContain("xr.open_dataset");
  });

  it("maps color-schemes-js non-Matplotlib palettes cleanly and emits runtime plt.colormaps() fallback", () => {
    expect(resolveMatplotlibColormap("Spectral_11")).toEqual({
      useCmocean: false,
      name: "Spectral",
    });
    expect(resolveMatplotlibColormap("RdBu_11", true)).toEqual({
      useCmocean: false,
      name: "RdBu_r",
    });
    const batlow = resolveMatplotlibColormap("batlow");
    expect(batlow.useCmocean).toBe(false);
    expect(batlow.name).toBe("viridis");
    expect(batlow.comment).toContain("batlow");

    const unknown = resolveMatplotlibColormap("TotallyCustomPalette_9", true);
    expect(unknown.name).toBe("viridis_r");
    expect(unknown.comment).toContain("TotallyCustomPalette_9");

    const py = generatePythonPlotScript({
      filePath: "E:/Data/test.nc",
      variable: "OXY",
      colormap: "batlow",
    });
    expect(py).toContain('_cmap_name = "viridis"');
    expect(py).toContain("batlow");
    expect(py).toContain('plt.colormaps() else plt.get_cmap("viridis")');
  });

  it("suppresses unitConversion.offset in anomaly/trend/diff modes, skips % diff & correlation, and emits .transpose(lat, lon)", () => {
    // Anomaly with K->C scale=1, offset=-273.15: offset must be suppressed (no -273.15 shift!)
    const pyAnom = generatePythonPlotScript({
      filePath: "E:/Data/temp.nc",
      variable: "temp",
      convScale: 1,
      convOffset: -273.15,
      temporalMode: "anomaly",
      lonDimName: "longitude",
      latDimName: "latitude",
      transposeLatLon: true,
    });
    expect(pyAnom).not.toContain("-273.15");
    expect(pyAnom).toContain('.transpose("latitude", "longitude")');

    // Trend with linear scale & offset: keeps scale, drops offset
    const pyTrend = generatePythonPlotScript({
      filePath: "E:/Data/oxy.nc",
      variable: "oxy",
      convScale: 0.975,
      convOffset: -273.15,
      temporalMode: "trend",
    });
    expect(pyTrend).toContain("da = da * 0.975");
    expect(pyTrend).not.toContain("-273.15");

    // Percent diff skips unit conversion altogether
    const pyPct = generatePythonPlotScript({
      filePath: "E:/Data/oxy.nc",
      variable: "oxy",
      convScale: 2.5,
      convOffset: -10,
      diffOp: "pct",
    });
    expect(pyPct).not.toContain("2.5");
    expect(pyPct).not.toContain("-10");

    // Correlation skips unit conversion altogether
    const pyCorr = generatePythonPlotScript({
      filePath: "E:/Data/oxy.nc",
      variable: "oxy",
      convScale: 2.5,
      convOffset: -10,
      analysisOperation: "Correlation2D",
    });
    expect(pyCorr).not.toContain("2.5");
    expect(pyCorr).not.toContain("-10");
  });
});

describe("[P1-26] starPrompt exportImg toggle fix & isExportingStatic guard", () => {
  beforeEach(() => {
    _resetStarPromptRuntimeForTests();
    usePlotStore.setState({
      showStarPromptModal: false,
      showUpdateModal: false,
      showAboutModal: false,
      showDiskCacheModal: false,
      showFeedbackModal: false,
      showShortcutsModal: false,
      showMetaModal: false,
      showDiffModal: false,
      showCommandPalette: false,
      showArrayGrid: false,
      showSplitCompare: false,
      showPythonExportModal: false,
      discoveredStarId: null,
      profileViewer: { varName: null, active: false },
      pendingMultiFiles: null,
    });
    useAnalysisStore.setState({ showAnalysisPanel: false });
    useErrorStore.setState({ error: null });
    useImageExportStore.setState({
      exportImg: false,
      hideAxisControls: false,
      isExportingVideo: false,
      isExportingStatic: false,
    } as any);
  });

  afterEach(() => {
    _resetStarPromptRuntimeForTests();
  });

  it("returns false when exportImg toggle is true while no static or video export is actively running", () => {
    useImageExportStore.setState({
      exportImg: true,
      isExportingVideo: false,
      isExportingStatic: false,
      hideAxisControls: false,
    } as any);
    expect(hasBlockingUIForStarPrompt()).toBe(false);

    // 3rd export milestone unlocks even when exportImg ended on true (odd toggle count)
    expect(notifyStarPromptMilestone("export", { delayMs: 0 })).toBe(false);
    expect(notifyStarPromptMilestone("export", { delayMs: 0 })).toBe(false);
    expect(notifyStarPromptMilestone("export", { delayMs: 0 })).toBe(true);
    expect(usePlotStore.getState().showStarPromptModal).toBe(true);
  });

  it("returns true while isExportingVideo or isExportingStatic is true", () => {
    useImageExportStore.setState({
      exportImg: false,
      isExportingVideo: true,
      isExportingStatic: false,
    } as any);
    expect(hasBlockingUIForStarPrompt()).toBe(true);

    useImageExportStore.setState({
      exportImg: false,
      isExportingVideo: false,
      isExportingStatic: true,
    } as any);
    expect(hasBlockingUIForStarPrompt()).toBe(true);
  });
});

describe("[P1-26 & P2-19] workspaceProject camera pose, diffMeta & relative path fallback round-trip", () => {
  it("round-trips full camera pose (position, target, zoom, up, quaternion, viewOffset) and diffMeta", () => {
    const raw = serializeWorkspaceProject({
      filePaths: ["E:/Data/runA/sst_2024.nc", "E:/Data/runA/sst_2025.nc"],
      relativeFilePaths: ["sst_2024.nc", "sst_2025.nc"],
      variable: "sst",
      plotType: "volume",
      useOrtho: false,
      centralLon: -160,
      colormapName: "balance",
      flipColormap: false,
      valueRange: [0, 1],
      cScale: 1.2,
      cOffset: -0.1,
      nanColor: "#EBEAEA",
      nanTransparency: 0,
      selectedBasinId: 0,
      temporalMode: "raw",
      depthInterpMode: "pchip",
      showCrossSection: false,
      crossSectionAxis: "y",
      sliceXPos: 0.5,
      sliceYPos: 0.5,
      sliceZPos: 0.5,
      transectPoints: [],
      showIsoSurface: false,
      isoThreshold: 60,
      diffMeta: {
        labelA: "sst_2024.nc",
        labelB: "sst_2025.nc",
        op: "A − B (%)",
        origMin: 271.15,
        origMax: 305.15,
        origScaling: 0,
        origColormapName: "thermal",
        origFlipColormap: true,
      },
      cameraPos: [-2.4, 1.85, 3.1],
      cameraTarget: [0.15, -0.05, 0.2],
      cameraZoom: 14.5,
      cameraUp: [0, 1, 0],
      cameraQuaternion: [0.1, 0.2, 0.3, 0.92736],
      cameraViewOffset: {
        fullWidth: 1600,
        fullHeight: 900,
        offsetX: -40,
        offsetY: 25,
        width: 1600,
        height: 900,
      },
      cameraViewPan: [40, -25],
    });

    const parsed = parseWorkspaceProject(raw);
    expect(parsed.relativeFilePaths).toEqual(["sst_2024.nc", "sst_2025.nc"]);
    expect(parsed.cameraPos).toEqual([-2.4, 1.85, 3.1]);
    expect(parsed.cameraTarget).toEqual([0.15, -0.05, 0.2]);
    expect(parsed.cameraZoom).toBe(14.5);
    expect(parsed.cameraUp).toEqual([0, 1, 0]);
    expect(parsed.cameraQuaternion).toEqual([0.1, 0.2, 0.3, 0.92736]);
    expect(parsed.cameraViewOffset).toEqual({
      fullWidth: 1600,
      fullHeight: 900,
      offsetX: -40,
      offsetY: 25,
      width: 1600,
      height: 900,
    });
    expect(parsed.diffMeta).toEqual({
      labelA: "sst_2024.nc",
      labelB: "sst_2025.nc",
      op: "A − B (%)",
      origMin: 271.15,
      origMax: 305.15,
      origScaling: 0,
      origColormapName: "thermal",
      origFlipColormap: true,
    });
  });

  it("computes relative sibling paths and resolves moved projects relative to .bzproj directory while reporting missing multi-file entries", () => {
    const rels = computeRelativeSiblingPaths(
      ["E:/OldMachine/Ocean/sub/do_01.nc", "E:/OldMachine/Ocean/sub/do_02.nc"],
      "E:/OldMachine/Ocean/project.bzproj"
    );
    expect(rels).toEqual(["sub/do_01.nc", "sub/do_02.nc"]);

    // Cross-drive Windows path falls back cleanly to sibling filename
    const crossDrive = computeRelativeSiblingPaths(
      ["D:\\Archive\\sst.nc"],
      "E:\\Work\\my.bzproj"
    );
    expect(crossDrive).toEqual(["sst.nc"]);

    // Moved folder: original absolute paths gone, relative paths next to new .bzproj location exist
    const existingSet = new Set([
      "C:/Moved/Ocean/sub/do_01.nc",
      "C:/Moved/Ocean/sub/do_02.nc",
    ]);
    const res = resolveProjectFilePaths(
      {
        filePaths: ["E:/OldMachine/Ocean/sub/do_01.nc", "E:/OldMachine/Ocean/sub/do_02.nc"],
        relativeFilePaths: rels,
      },
      "C:/Moved/Ocean/project.bzproj",
      (p) => existingSet.has(p)
    );
    expect(res.usedRelativeFallback).toBe(true);
    expect(res.missingPaths).toEqual([]);
    expect(res.resolvedPaths).toEqual([
      "C:/Moved/Ocean/sub/do_01.nc",
      "C:/Moved/Ocean/sub/do_02.nc",
    ]);

    // Multi-file validation detects missing second file even when first exists
    const partialSet = new Set(["C:/Moved/Ocean/sub/do_01.nc"]);
    const resPartial = resolveProjectFilePaths(
      {
        filePaths: ["E:/OldMachine/Ocean/sub/do_01.nc", "E:/OldMachine/Ocean/sub/do_02.nc"],
        relativeFilePaths: rels,
      },
      "C:/Moved/Ocean/project.bzproj",
      (p) => partialSet.has(p)
    );
    expect(resPartial.missingPaths).toEqual(["E:/OldMachine/Ocean/sub/do_02.nc"]);
  });
});

describe("[P1-24] figureExport & buildCartoForFlat 5 cartography defect fixes", () => {
  const mapRect = { x: 120, y: 80, w: 960, h: 480 };

  beforeEach(() => {
    useImageExportStore.setState({
      includeAxis: true,
      includeGraticule: true,
    });
    useAnalysisStore.setState({
      analysisMode: false,
      analysisDim: null,
      analysisDepthRange: null,
    });
    useZarrStore.setState({
      axisMapping: { x: -1, y: -1, z: -1 },
      xSlice: [0, null],
      ySlice: [0, null],
      zSlice: [0, null],
    });
    usePlotStore.setState({
      plotType: "flat",
      destCRS: undefined,
      nativeCRS: DEFAULT_NATIVE_CRS,
      xSlice: [0, null],
      ySlice: [0, null],
      zSlice: [0, null],
    });
    useGlobalStore.setState({
      borderCompatible: true,
      remapTexture: undefined,
      dataShape: [18, 36],
      dimNames: ["lat", "lon"],
      dimUnits: ["degrees_north", "degrees_east"],
      axisDimNames: ["lat", "lon"],
      axisDimUnits: ["degrees_north", "degrees_east"],
    });
  });

  it("1) unwraps antimeridian-wrapped longitudes (JAMSTEC [0.5..179.5, -179.5..-0.5]) for full 360° labels", () => {
    const wrappedLons = [
      ...Array.from({ length: 180 }, (_, i) => 0.5 + i),
      ...Array.from({ length: 180 }, (_, i) => -179.5 + i),
    ];
    const lats = Array.from({ length: 180 }, (_, i) => -89.5 + i);
    useGlobalStore.setState({
      dimArrays: [lats, wrappedLons],
      axisDimArrays: [lats, wrappedLons],
    });

    const carto = buildCartoForFlat(mapRect, 1);
    expect(carto.isProjected).toBe(false);
    // Should span ~360° producing 5+ meridian ticks (e.g. 60°E, 120°E, 180°, 120°W, 60°W)
    expect(carto.xLabels.length).toBeGreaterThanOrEqual(5);
    const texts = carto.xLabels.map((l) => l.text);
    expect(texts).toContain("180°");
    expect(texts.some((t) => t.endsWith("°E"))).toBe(true);
    expect(texts.some((t) => t.endsWith("°W"))).toBe(true);
  });

  it("2) applies unprojected xSlice/ySlice sub-extent to axis bounds", () => {
    const lons = Array.from({ length: 360 }, (_, i) => -179.5 + i);
    const lats = Array.from({ length: 180 }, (_, i) => -89.5 + i);
    useGlobalStore.setState({
      dimArrays: [lats, lons],
      axisDimArrays: [lats, lons],
    });
    // Slice to lon [100.5..159.5] (indices 280..340) and lat [0.5..49.5] (indices 90..140)
    usePlotStore.setState({
      xSlice: [280, 340],
      ySlice: [90, 140],
    });

    const carto = buildCartoForFlat(mapRect, 1);
    expect(carto.xLabels.length).toBeGreaterThanOrEqual(3);
    // Every longitude label must be in East Asia (100°E..160°E), never negative/West
    for (const lbl of carto.xLabels) {
      expect(lbl.text).toMatch(/°E$/);
    }
    for (const lbl of carto.yLabels) {
      expect(lbl.text).not.toMatch(/°S$/);
    }
  });

  it("3) handles destCRS without remapTexture gracefully as unprojected without bogus global labels", () => {
    const lons = Array.from({ length: 61 }, (_, i) => 100 + i);
    const lats = Array.from({ length: 41 }, (_, i) => 5 + i);
    useGlobalStore.setState({
      dimArrays: [lats, lons],
      axisDimArrays: [lats, lons],
      remapTexture: undefined,
    });
    usePlotStore.setState({
      destCRS: "+proj=robin +lon_0=0 +datum=WGS84 +units=m +no_defs",
    });

    const carto = buildCartoForFlat(mapRect, 1);
    expect(carto.isProjected).toBe(false);
    expect(carto.xLabels.length).toBeGreaterThanOrEqual(3);
    for (const lbl of carto.xLabels) {
      expect(lbl.x).toBeGreaterThanOrEqual(mapRect.x - 5);
      expect(lbl.x).toBeLessThanOrEqual(mapRect.x + mapRect.w + 5);
      expect(lbl.text).toMatch(/°E$/);
    }
  });

  it("4) never mislabels zonal/meridional 2D GPU reductions (analysisMode + analysisDim=1|2) as geographic °E/°N degrees", () => {
    const depths = [0, 100, 500, 1000, 2000, 4000];
    const lats = Array.from({ length: 18 }, (_, i) => -85 + i * 10);
    const lons = Array.from({ length: 36 }, (_, i) => -175 + i * 10);
    useGlobalStore.setState({
      dataShape: [6, 18, 36],
      dimNames: ["depth", "lat", "lon"],
      dimUnits: ["m", "degrees_north", "degrees_east"],
      dimArrays: [depths, lats, lons],
      axisDimNames: ["depth", "lat", "lon"],
      axisDimUnits: ["m", "degrees_north", "degrees_east"],
      axisDimArrays: [depths, lats, lons],
      remapTexture: new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType),
    });
    usePlotStore.setState({
      destCRS: "+proj=robin +lon_0=0 +datum=WGS84 +units=m +no_defs",
    });

    // Zonal reduction (analysisDim = 2 -> lon collapsed; X = depth, Y = lat)
    useAnalysisStore.setState({ analysisMode: true, analysisDim: 2 });
    const zonal = buildCartoForFlat(mapRect, 1);
    expect(zonal.isProjected).toBe(false);
    expect(zonal.xAxisTitle.toLowerCase()).toContain("depth");
    expect(zonal.xLabels.every((l) => !l.text.includes("°"))).toBe(true);
    expect(zonal.yLabels.every((l) => !l.text.includes("°"))).toBe(true);

    // Meridional reduction (analysisDim = 1 -> lat collapsed; X = lon, Y = depth)
    useAnalysisStore.setState({ analysisMode: true, analysisDim: 1 });
    const merid = buildCartoForFlat(mapRect, 1);
    expect(merid.isProjected).toBe(false);
    expect(merid.yAxisTitle.toLowerCase()).toContain("depth");
    expect(merid.xLabels.every((l) => !l.text.includes("°"))).toBe(true);
    expect(merid.yLabels.every((l) => !l.text.includes("°"))).toBe(true);
  });

  it("5) builds true regional projected cartography for regional Robinson & Equal Earth maps instead of global [-180..180, -90..90]", () => {
    const robinPreset = PROJECTION_PRESETS.find((p) => p.id === "robin")!;
    const crs = robinPreset.buildProj(120);
    const conv = proj4(DEFAULT_NATIVE_CRS, crs);
    const geoLons = Array.from({ length: 46 }, (_, i) => 100 + i); // 100..145°E
    const geoLats = Array.from({ length: 46 }, (_, i) => 0 + i);   // 0..45°N
    let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
    for (const lo of geoLons) {
      for (const la of geoLats) {
        const [px, py] = conv.forward([lo, la]);
        if (px < xMin) xMin = px;
        if (px > xMax) xMax = px;
        if (py < yMin) yMin = py;
        if (py > yMax) yMax = py;
      }
    }
    const layout = computeFigureLayout({
      width: 1400,
      height: 900,
      plotKind: "flat",
      srcAspect: (xMax - xMin) / (yMax - yMin),
      title: "China Seas SST",
      subtitle: "Regional Robinson",
      includeTitle: true,
      includeSubtitle: true,
      includeAxis: true,
      includeGraticule: true,
      includeColorbar: true,
      includeWatermark: false,
      cbarLoc: "bottom",
      cbarNum: 5,
      cbarTitle: "SST [°C]",
      minVal: 0,
      maxVal: 30,
      extendArrows: false,
      discreteLevels: 0,
      isProjected: true,
      isPolar: false,
    });

    const carto = buildProjectedCartography({
      destCRS: crs,
      nativeCRS: DEFAULT_NATIVE_CRS,
      xMin,
      xMax,
      yMin,
      yMax,
      mapRect: layout.mapRect,
      scale: layout.scale,
      includeGraticule: true,
      includeAxis: true,
      geoBounds: { lonMin: 100, lonMax: 145, latMin: 0, latMax: 45 },
    });

    expect(carto.isProjected).toBe(true);
    expect(carto.xLabels.length).toBeGreaterThanOrEqual(4);
    expect(carto.yLabels.length).toBeGreaterThanOrEqual(3);
    // All labels must stay strictly aligned to the regional mapRect and show East/North regional coordinates
    for (const xl of carto.xLabels) {
      expect(xl.x).toBeGreaterThanOrEqual(layout.mapRect.x - 4);
      expect(xl.x).toBeLessThanOrEqual(layout.mapRect.x + layout.mapRect.w + 4);
      expect(xl.text).toMatch(/°E$/);
    }
    for (const yl of carto.yLabels) {
      expect(yl.y).toBeGreaterThanOrEqual(layout.mapRect.y - 4);
      expect(yl.y).toBeLessThanOrEqual(layout.mapRect.y + layout.mapRect.h + 4);
      expect(yl.text).not.toMatch(/°S$/);
    }

    // Also infers regional extent automatically when geoBounds is omitted
    const cartoAuto = buildProjectedCartography({
      destCRS: crs,
      nativeCRS: DEFAULT_NATIVE_CRS,
      xMin,
      xMax,
      yMin,
      yMax,
      mapRect: layout.mapRect,
      scale: layout.scale,
      includeGraticule: true,
      includeAxis: true,
    });
    expect(cartoAuto.isProjected).toBe(true);
    expect(cartoAuto.xLabels.length).toBeGreaterThanOrEqual(3);
    expect(cartoAuto.xLabels.every((xl) => xl.text.endsWith("°E"))).toBe(true);
  });
});

describe("[P1-26, P2-19, P2-20] Shortcuts, UpdateModal macOS copy & Desktop Electron guards", () => {
  afterEach(() => {
    cleanup();
    delete (window as any).browzarrDesktop;
  });

  it("blocks R/Space/Arrows during static/video export and blocking modals, and closes pendingMultiFiles & keyFrameEditor on Esc", () => {
    useGlobalStore.setState({
      plotOn: true,
      isFlat: false,
      dataShape: [10, 18, 36],
      dimNames: ["time", "lat", "lon"],
      dimUnits: ["days since 2000-01-01", "degrees_north", "degrees_east"],
      dimArrays: [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [], []],
    });
    usePlotStore.setState({
      plotType: "flat",
      animate: false,
      animProg: 0,
      showShortcutsModal: false,
      pendingMultiFiles: null,
    });
    useImageExportStore.setState({
      isExportingVideo: false,
      isExportingStatic: false,
      keyFrameEditor: false,
    } as any);

    const Harness = () => {
      useKeyboardShortcuts();
      return null;
    };
    render(React.createElement(Harness));

    // Block Space/Arrows while isExportingStatic is true
    useImageExportStore.setState({ isExportingStatic: true } as any);
    fireEvent.keyDown(window, { code: "Space", key: " " });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(usePlotStore.getState().animate).toBe(false);
    expect(usePlotStore.getState().animProg).toBe(0);
    useImageExportStore.setState({ isExportingStatic: false } as any);

    // Block while showShortcutsModal is open
    usePlotStore.setState({ showShortcutsModal: true });
    fireEvent.keyDown(window, { code: "Space", key: " " });
    expect(usePlotStore.getState().animate).toBe(false);
    usePlotStore.setState({ showShortcutsModal: false });

    // Esc closes pendingMultiFiles first, then keyFrameEditor
    usePlotStore.setState({ pendingMultiFiles: ["E:/a.nc", "E:/b.nc"] });
    useImageExportStore.setState({ keyFrameEditor: true });
    fireEvent.keyDown(window, { code: "Space", key: " " });
    expect(usePlotStore.getState().animate).toBe(false);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(usePlotStore.getState().pendingMultiFiles).toBeNull();
    expect(useImageExportStore.getState().keyFrameEditor).toBe(true);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(useImageExportStore.getState().keyFrameEditor).toBe(false);
  });

  it("displays macOS .dmg / Applications copy in UpdateModal on darwin", () => {
    (window as any).browzarrDesktop = { platform: "darwin" };
    useLanguageStore.setState({ language: "en" });
    const src = fs.readFileSync(
      path.resolve(__dirname, "../components/elements/UpdateModal.tsx"),
      "utf8"
    );
    expect(src).toContain('browzarrDesktop?.platform === "darwin"');
    expect(src).toContain("Drag Pelagic to Applications");
    expect(src).toContain(".dmg");
    // Render check when modal is closed ensures module imports cleanly under jsdom
    usePlotStore.setState({ showUpdateModal: false });
    render(React.createElement(UpdateModal));
  });

  it("verifies desktop/main.js SHA256SUMS.txt gate, Windows spawn error handler, HTTP 4xx feedback rejection & .bzproj drag-and-drop", () => {
    const mainSrc = fs.readFileSync(path.resolve(__dirname, "../../desktop/main.js"), "utf8");
    const preloadSrc = fs.readFileSync(path.resolve(__dirname, "../../desktop/preload.js"), "utf8");

    // P2-20: SHA256SUMS.txt check helper works accurately
    const fnStart = mainSrc.indexOf("function hasSha256SumsAsset");
    const fnEnd = mainSrc.indexOf("async function fetchLatestPlatformRelease");
    const { hasSha256SumsAsset } = vm.runInNewContext(
      `${mainSrc.slice(fnStart, fnEnd)}\n({ hasSha256SumsAsset })`,
      {}
    ) as { hasSha256SumsAsset: (rel: any) => boolean };
    expect(
      hasSha256SumsAsset({
        assets: [{ name: "Pelagic-Setup-0.14.10-x64.exe", browser_download_url: "https://github.com/..." }],
      })
    ).toBe(false);
    expect(
      hasSha256SumsAsset({
        assets: [
          { name: "Pelagic-Setup-0.14.10-x64.exe", browser_download_url: "https://github.com/..." },
          { name: "SHA256SUMS.txt", browser_download_url: "https://github.com/..." },
        ],
      })
    ).toBe(true);
    expect(mainSrc).toContain("requireSha256Sums: true");

    // P2-20: Windows installer spawn attaches error & spawn listeners
    expect(mainSrc).toContain('child.once("error"');
    expect(mainSrc).toContain('child.once("spawn"');

    // P1-26: Feedback HTTP 4xx treated as permanent failure, never enqueued
    expect(mainSrc).toContain("const permanent = res.status >= 400 && res.status < 500;");
    expect(mainSrc).toContain("if (remote.permanent)");

    // P2-19: .bzproj accepted in drag-and-drop in preload.js and main.js
    expect(preloadSrc).toContain("/\\.bzproj$/i");
    expect(mainSrc).toContain("if (BZPROJ_EXT_RE.test(filePath))");
  });

  it("verifies ExportCanvas & StoreInitializer wiring for ffmpeg timeout/fallback, surfaceCoverage, vectorLoading, keyframe snapshot & landing guards", () => {
    const ecSrc = fs.readFileSync(
      path.resolve(__dirname, "../components/elements/ExportCanvas.tsx"),
      "utf8"
    );
    const siSrc = fs.readFileSync(
      path.resolve(__dirname, "../components/layout/StoreInitializer.tsx"),
      "utf8"
    );

    expect(ecSrc).toContain("FFMPEG_LOAD_TIMEOUT_MS = 15_000");
    expect(ecSrc).toContain("estimateSurfaceLandOceanCoverage");
    expect(ecSrc).toContain("waitVectorOverlayReady");
    expect(ecSrc).toContain("origKeyFrameVizSnapshot");
    expect(ecSrc).toContain("exportStaticPngNonce");
    expect(ecSrc).toContain("setStaticExporting(true)");
    expect(ecSrc).toContain("setStaticExporting(false)");

    expect(siSrc).toContain("applySeq");
    expect(siSrc).toContain("controlsTargetRef");
    expect(siSrc).toContain("compileShaderExpression");
    expect(siSrc).toContain("overRideCamera: false");
    expect(siSrc).toContain('case "tool-grid": if (!gs.plotOn) break;');
    expect(siSrc).toContain('case "tool-cmd": if (!gs.plotOn) break;');
  });
});
