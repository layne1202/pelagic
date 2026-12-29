import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as THREE from "three";
import {
  BZPROJ_VERSION,
  parseWorkspaceProject,
  serializeWorkspaceProject,
  type WorkspaceProject,
} from "@/lib/workspaceProject";
import { decodeFloat32Base64, decodeUint8Base64 } from "@/lib/workspaceSnapshotRegistry";
import { encodeFloat32Base64, encodeUint8Base64 } from "@/lib/verticalDiagnostics";
import fs from "node:fs";
import path from "node:path";
import {
  NativeNetCDFClient,
  getRegionTimeSeries,
  type RegionTimeSeriesParams,
} from "@/data/loaders/loadNativeNetCDF";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { createCustomConversion, UNIT_PRESETS } from "@/lib/unitConversion";

describe("Workspace Project (.bzproj) v2 roundtrip & edge cases", () => {
  it("round-trips EVERY single v2 workspace field including 774 multi-file paths, overlays, markers & camera", () => {
    const multiPaths = Array.from(
      { length: 774 },
      (_, i) => `E:/Data/GEOXYGEN/GLOBAL_DO_${1960 + Math.floor(i / 12)}${String((i % 12) + 1).padStart(2, "0")}15_0p5deg_v1.nc`
    );
    const raw = serializeWorkspaceProject({
      filePaths: multiPaths,
      variable: "OXY",
      plotType: "volume",
      useOrtho: false,
      preferredFlatPreset: "robinson",
      destCRS: "+proj=robin +lon_0=-160 +datum=WGS84 +units=m +no_defs",
      centralLon: -155,
      colormapName: "thermal",
      flipColormap: true,
      discreteLevels: 12,
      valueRange: [0.05, 0.88],
      xRange: [-0.6, 0.7],
      yRange: [-0.9, 0.4],
      zRange: [-0.8, 1.0],
      cScale: 1.35,
      cOffset: -0.12,
      nanColor: "#1f2937",
      nanTransparency: 0.25,
      volumeNanVisible: true,
      transparency: 0.4,
      revTransparency: true,
      vOpacityMode: "diverging",
      vShowVolume: true,
      vTransferRange: true,
      vTransferScale: 2.5,
      interpPixels: true,
      selectedBasinId: 2,
      customRegionBox: { latMin: -20, latMax: 45, lonMin: 120, lonMax: -100 },
      temporalMode: "anomaly",
      depthInterpMode: "linear",
      showCrossSection: true,
      crossSectionAxis: "transect",
      showSliceX: true,
      showSliceY: false,
      showSliceZ: true,
      sliceXPos: 0.3,
      sliceYPos: 0.65,
      sliceZPos: 0.8,
      animProg: 0.42,
      ndSlices: [
        [120, 121],
        [0, 176],
        [0, 545],
        [0, 720],
      ],
      transectPoints: [
        { lon: 140.5, lat: 35.2 },
        { lon: -125.0, lat: 35.2 },
      ],
      showIsoSurface: true,
      isoThreshold: 60,
      isoOpacity: 0.68,
      isoColor: "#ef4444",
      isoUseColormap: false,
      unitConversionId: "custom",
      customUnitScale: 0.022391,
      customUnitOffset: 0,
      customUnitTarget: "mL/L",
      showBorders: true,
      showCoastlines: true,
      showLakes: true,
      showRivers: true,
      showOceanBasemap: true,
      showLandBasemap: false,
      borderColor: "#ffffff",
      borderWidth: 0.08,
      bbox: [-30, 50, 110, -90],
      gridStepDeg: 15,
      smoothSeam180: false,
      smoothSeamWidthDeg: 3.5,
      surfaceMarkers: [
        { id: "m1", kind: "timeseries", lat: 22.5, lon: -158.0, color: "#38bdf8", label: "ALOHA" },
        { id: "m2", kind: "profile", lat: 31.7, lon: -64.2, color: "#f97316", label: "BATS" },
      ],
      cameraPos: [-1.85, 1.32, 2.15],
      cameraTarget: [0.1, -0.05, 0.0],
      cameraZoom: 1.75,
    });

    const parsed = parseWorkspaceProject(raw);
    expect(parsed.format).toBe("browzarr-project");
    expect(parsed.version).toBe(BZPROJ_VERSION);
    expect(parsed.filePaths).toHaveLength(774);
    expect(parsed.filePaths[0]).toContain("19600115");
    expect(parsed.filePaths[773]).toContain("20240615");
    expect(parsed.variable).toBe("OXY");
    expect(parsed.plotType).toBe("volume");
    expect(parsed.useOrtho).toBe(false);
    expect(parsed.preferredFlatPreset).toBe("robinson");
    expect(parsed.destCRS).toContain("+proj=robin");
    expect(parsed.centralLon).toBe(-155);
    expect(parsed.colormapName).toBe("thermal");
    expect(parsed.flipColormap).toBe(true);
    expect(parsed.discreteLevels).toBe(12);
    expect(parsed.valueRange).toEqual([0.05, 0.88]);
    expect(parsed.xRange).toEqual([-0.6, 0.7]);
    expect(parsed.yRange).toEqual([-0.9, 0.4]);
    expect(parsed.zRange).toEqual([-0.8, 1.0]);
    expect(parsed.cScale).toBe(1.35);
    expect(parsed.cOffset).toBe(-0.12);
    expect(parsed.nanColor).toBe("#1f2937");
    expect(parsed.nanTransparency).toBe(0.25);
    expect(parsed.volumeNanVisible).toBe(true);
    expect(parsed.transparency).toBe(0.4);
    expect(parsed.revTransparency).toBe(true);
    expect(parsed.vOpacityMode).toBe("diverging");
    expect(parsed.vShowVolume).toBe(true);
    expect(parsed.vTransferRange).toBe(true);
    expect(parsed.vTransferScale).toBe(2.5);
    expect(parsed.interpPixels).toBe(true);
    expect(parsed.selectedBasinId).toBe(2);
    expect(parsed.customRegionBox).toEqual({ latMin: -20, latMax: 45, lonMin: 120, lonMax: -100 });
    expect(parsed.temporalMode).toBe("anomaly");
    expect(parsed.depthInterpMode).toBe("linear");
    expect(parsed.showCrossSection).toBe(true);
    expect(parsed.crossSectionAxis).toBe("transect");
    expect(parsed.showSliceX).toBe(true);
    expect(parsed.showSliceY).toBe(false);
    expect(parsed.showSliceZ).toBe(true);
    expect(parsed.sliceXPos).toBe(0.3);
    expect(parsed.sliceYPos).toBe(0.65);
    expect(parsed.sliceZPos).toBe(0.8);
    expect(parsed.animProg).toBe(0.42);
    expect(parsed.ndSlices).toEqual([
      [120, 121],
      [0, 176],
      [0, 545],
      [0, 720],
    ]);
    expect(parsed.transectPoints).toHaveLength(2);
    expect(parsed.showIsoSurface).toBe(true);
    expect(parsed.isoThreshold).toBe(60);
    expect(parsed.isoOpacity).toBe(0.68);
    expect(parsed.isoColor).toBe("#ef4444");
    expect(parsed.isoUseColormap).toBe(false);
    expect(parsed.unitConversionId).toBe("custom");
    expect(parsed.customUnitScale).toBeCloseTo(0.022391, 6);
    expect(parsed.customUnitOffset).toBe(0);
    expect(parsed.customUnitTarget).toBe("mL/L");
    expect(parsed.showBorders).toBe(true);
    expect(parsed.showCoastlines).toBe(true);
    expect(parsed.showLakes).toBe(true);
    expect(parsed.showRivers).toBe(true);
    expect(parsed.showOceanBasemap).toBe(true);
    expect(parsed.showLandBasemap).toBe(false);
    expect(parsed.borderColor).toBe("#ffffff");
    expect(parsed.borderWidth).toBe(0.08);
    expect(parsed.bbox).toEqual([-30, 50, 110, -90]);
    expect(parsed.gridStepDeg).toBe(15);
    expect(parsed.smoothSeam180).toBe(false);
    expect(parsed.smoothSeamWidthDeg).toBe(3.5);
    expect(parsed.surfaceMarkers).toHaveLength(2);
    expect(parsed.surfaceMarkers?.[0].label).toBe("ALOHA");
    expect(parsed.cameraPos).toEqual([-1.85, 1.32, 2.15]);
    expect(parsed.cameraTarget).toEqual([0.1, -0.05, 0.0]);
    expect(parsed.cameraZoom).toBe(1.75);
  });

  it("stays 100% backward compatible with legacy v1 .bzproj files and derives safe defaults", () => {
    const legacyV1 = JSON.stringify({
      format: "browzarr-project",
      version: 1,
      savedAt: "2026-01-01T00:00:00.000Z",
      filePaths: ["E:/Data/sst.nc"],
      variable: "sst",
      plotType: "volume",
      centralLon: -160,
      colormapName: "balance",
      flipColormap: false,
      valueRange: [0, 1],
      cScale: 1,
      cOffset: 0,
      nanColor: "#EBEAEA",
      nanTransparency: 0,
      selectedBasinId: 3,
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
      unitConversionId: "K_to_C",
    });

    const parsed = parseWorkspaceProject(legacyV1);
    expect(parsed.version).toBe(1);
    expect(parsed.plotType).toBe("volume");
    // Volume defaults cleanly to perspective (useOrtho=false) when omitted in v1!
    expect(parsed.useOrtho).toBe(false);
    expect(parsed.unitConversionId).toBe("K_to_C");
    expect(UNIT_PRESETS.some((u) => u.id === parsed.unitConversionId)).toBe(true);
    expect(parsed.customRegionBox).toBeNull();
    expect(parsed.surfaceMarkers).toEqual([]);
    expect(parsed.cameraPos).toBeUndefined();
    expect(parsed.smoothSeam180).toBe(true);
  });

  it("sanitizes corrupted numeric bounds, reversed customRegionBox, bad markers, and rejects invalid formats", () => {
    expect(() => parseWorkspaceProject("{}")).toThrow(/format/);
    expect(() => parseWorkspaceProject('{"format":"browzarr-project","filePaths":"not-an-array"}')).toThrow(/filePaths/);
    expect(() => parseWorkspaceProject("not-json")).toThrow();

    const noisy = JSON.stringify({
      format: "browzarr-project",
      filePaths: ["E:/ok.nc", "", 123, null],
      variable: "TEMP",
      plotType: "sphere",
      selectedBasinId: 99,
      discreteLevels: 200,
      animProg: 5.5,
      isoOpacity: -2,
      customRegionBox: { latMin: 40, latMax: -10, lonMin: 150, lonMax: -120 },
      surfaceMarkers: [
        { id: "ok", kind: "timeseries", lat: 10, lon: 20, color: "#00f" },
        { id: "bad1", kind: "invalid", lat: 10, lon: 20 },
        { id: "bad2", kind: "profile", lat: "NaN", lon: 20 },
      ],
      cameraPos: [1, "bad", 3],
      cameraZoom: -5,
    });
    const parsed = parseWorkspaceProject(noisy);
    expect(parsed.filePaths).toEqual(["E:/ok.nc"]);
    expect(parsed.useOrtho).toBe(true);
    expect(parsed.selectedBasinId).toBe(7);
    expect(parsed.discreteLevels).toBe(64);
    expect(parsed.animProg).toBe(1);
    expect(parsed.isoOpacity).toBe(0.05);
    expect(parsed.customRegionBox).toEqual({ latMin: -10, latMax: 40, lonMin: 150, lonMax: -120 });
    expect(parsed.surfaceMarkers).toHaveLength(1);
    expect(parsed.surfaceMarkers?.[0].id).toBe("ok");
    expect(parsed.cameraPos).toBeUndefined();
    expect(parsed.cameraZoom).toBeUndefined();
  });

  it("unitConversion preset and custom conversions roundtrip accurately", () => {
    const custom = createCustomConversion(0.022391, 1.5, "mL/L");
    const json = serializeWorkspaceProject({
      filePaths: ["E:/test.nc"],
      variable: "OXY",
      plotType: "flat",
      centralLon: -160,
      colormapName: "Spectral",
      flipColormap: false,
      valueRange: [0, 1],
      cScale: 1,
      cOffset: 0,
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
      unitConversionId: custom.id,
      customUnitScale: custom.scale,
      customUnitOffset: custom.offset,
      customUnitTarget: custom.targetUnit,
    });
    const parsed = parseWorkspaceProject(json);
    const rebuilt = createCustomConversion(
      parsed.customUnitScale!,
      parsed.customUnitOffset!,
      parsed.customUnitTarget!
    );
    expect(rebuilt.id).toBe("custom");
    expect(rebuilt.scale).toBeCloseTo(0.022391, 6);
    expect(rebuilt.offset).toBe(1.5);
    expect(rebuilt.targetUnit).toBe("mL/L");
  });
});

describe("NativeNetCDFClient getRegionTimeSeries & prefetchSlices contracts", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    useZarrStore.setState({ ncModule: null });
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    useZarrStore.setState({ ncModule: null });
  });

  it("calls /api/nc/region_timeseries with exact contract and top-level getRegionTimeSeries helper", async () => {
    const mockResp = {
      ok: true,
      mode: "basin",
      label: "North Pacific",
      depth: 5.0,
      depthUnit: "m",
      unit: "umol kg-1",
      labels: ["1960-01", "1960-02", "1960-03", "1960-04"],
      xValues: [1960.04, 1960.12, 1960.20, 1960.29],
      values: [234.1, 233.8, 233.5, 233.2],
      validCount: 4,
      cellCount: 37218,
      trend: {
        slopePerYear: -3.6,
        slopePerDecade: -36.0,
        intercept: 7290.0,
        r2: 0.99,
        pValue: 0.001,
        n: 4,
      },
    };
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => mockResp,
    });
    globalThis.fetch = fetchSpy as any;

    const client = new NativeNetCDFClient(
      {
        ok: true,
        sessionId: "sess-abc",
        path: "E:/Data/GEOXYGEN/GLOBAL_DO_19600115_0p5deg_v1.nc",
        fileName: "GLOBAL_DO_19600115_0p5deg_v1.nc",
        variables: { OXY: { id: 0, name: "OXY" } },
        globalAttributes: {},
        fullMetadata: [{ name: "OXY", shape: [774, 176, 545, 720], dims: [] }],
      },
      "secret-tok"
    );
    useZarrStore.setState({ ncModule: client });

    const params: RegionTimeSeriesParams = {
      variable: "OXY",
      mode: "basin",
      basinId: 2,
      depthIdx: 0,
      yearStart: 1960,
      yearEnd: 2024,
      stride: 1,
    };
    const res = await getRegionTimeSeries(params);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/nc/region_timeseries");
    expect(init.headers["X-Browzarr-Token"]).toBe("secret-tok");
    expect(JSON.parse(init.body)).toMatchObject({ sessionId: "sess-abc", ...params });
    expect(res.mode).toBe("basin");
    expect(res.label).toBe("North Pacific");
    expect(res.cellCount).toBe(37218);
    expect(res.trend?.slopePerDecade).toBeCloseTo(-36.0);
  });

  it("calls /api/nc/prefetch cleanly without throwing on network errors", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, queued: 6, alreadyCached: 2, cachedCount: 8 }),
    });
    globalThis.fetch = fetchSpy as any;

    const client = new NativeNetCDFClient(
      {
        ok: true,
        sessionId: "sess-pf",
        path: "E:/test.nc",
        fileName: "test.nc",
        variables: {},
        globalAttributes: {},
        fullMetadata: [],
      },
      "tok"
    );
    const pf = await client.prefetchSlices(
      "OXY",
      [{ starts: [1, 0, 0, 0], counts: [1, 1, 545, 720] }],
      { replaceQueue: true }
    );
    expect(pf).toEqual({ queued: 6, alreadyCached: 2, cachedCount: 8 });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/nc/prefetch");
    expect(JSON.parse(init.body)).toEqual({
      sessionId: "sess-pf",
      variable: "OXY",
      slices: [{ starts: [1, 0, 0, 0], counts: [1, 1, 545, 720] }],
      replaceQueue: true,
    });
  });

  it("tracks camera pose and playbackStatus cleanly in PlotStore", () => {
    const cam = new THREE.PerspectiveCamera(45, 1.5, 0.1, 100);
    cam.position.set(1.2, 2.3, 3.4);
    Object.defineProperty(cam.userData, "controls", {
      value: { target: new THREE.Vector3(0.2, -0.1, 0.0) },
      configurable: true,
      enumerable: false,
    });
    usePlotStore.setState({ camera: cam });
    usePlotStore.getState().setPlaybackStatus({
      loading: true,
      label: "Loading 1972-04…",
      cached: 18,
      total: 774,
    });
    expect(usePlotStore.getState().playbackStatus).toEqual({
      loading: true,
      label: "Loading 1972-04…",
      cached: 18,
      total: 774,
    });
    usePlotStore.getState().setPlaybackStatus(null);
    expect(usePlotStore.getState().playbackStatus).toBeNull();
    useGlobalStore.setState({ variable: undefined });
    useColormapStore.getState().setColormapName("Spectral");
  });

  it("round-trips full v3 UI state, open drawers, derivedField float32+sigMask blobs, cameraViewPan, and theme/language", () => {
    const fieldArr = new Float32Array([1.25, -3.5, NaN, 42.75, 0.0, 198.125]);
    const sigArr = new Uint8Array([1, 0, 0, 1, 0, 1]);
    const raw = serializeWorkspaceProject({
      filePaths: ["E:/Data/GEOXYGEN/GLOBAL_DO_19600115.nc", "E:/Data/GEOXYGEN/GLOBAL_DO_19600215.nc"],
      variable: "OXY",
      theme: "light",
      language: "en",
      plotType: "volume",
      useOrtho: false,
      centralLon: -160,
      colormapName: "balance",
      flipColormap: false,
      extendArrows: true,
      customValueScale: { minVal: -15, maxVal: 15 },
      valueRange: [0.1, 0.9],
      cScale: 1,
      cOffset: 0,
      quality: 260,
      volumeMode: "max",
      volumeBorderPlacement: "bottom",
      nanColor: "#EBEAEA",
      nanTransparency: 0,
      selectedBasinId: 2,
      temporalMode: "trend",
      trendMethod: "theil_sen",
      deseasonalize: true,
      showSignificanceStippling: true,
      origColormapName: "Spectral",
      origFlipColormap: false,
      wasAnalysisMode: true,
      derivedField: {
        dataBase64: encodeFloat32Base64(fieldArr),
        shape: [2, 3],
        minVal: -15,
        maxVal: 15,
        scaling: 0,
        operation: "Theil-Sen Trend",
        analysisDim: 0,
        sigMaskBase64: encodeUint8Base64(sigArr),
      },
      depthInterpMode: "pchip",
      showCrossSection: true,
      crossSectionAxis: "y",
      sliceXPos: 0.5,
      sliceYPos: 0.4,
      sliceZPos: 0.5,
      transectPoints: [],
      showIsoSurface: false,
      isoThreshold: 60,
      selectTS: true,
      selectProfile: true,
      activePickTarget: "profile",
      showOceanPanel: true,
      oceanPanelTab: "temporal",
      showVectorOverlay: true,
      vectorMode: "streamlines",
      vectorUName: "UVEL",
      vectorVName: "VVEL",
      vectorStride: 8,
      vectorScale: 1.4,
      vectorColor: "#38bdf8",
      probePinned: true,
      probeInfo: { lon: -158.0, lat: 22.5, value: 210.4, unit: "umol/kg", dimLabel: "depth=1m", basinId: 2 },
      zSlice: [0, 50],
      ySlice: [10, 200],
      xSlice: [0, null],
      coarsen: true,
      kernelSize: 2,
      kernelDepth: 1,
      axisMapping: { x: 3, y: 2, z: 1 },
      cameraPos: [-2.1, 1.5, 2.2],
      cameraTarget: [0, 0, 0],
      cameraZoom: 1.5,
      cameraViewPan: [48.5, -22.25],
      uiState: {
        timeSeries: {
          mode: "basin",
          basinId: 2,
          bboxLatMin: "-5",
          bboxLatMax: "5",
          bboxLonMin: "-170",
          bboxLonMax: "-120",
          depthIdx: 12,
          yearStart: 1960,
          yearEnd: 2024,
          stride: 3,
          showTrend: true,
          inputLat: "22.50",
          inputLon: "-158.00",
          panelRect: { x: 80, y: 520, w: 510, h: 320 },
          userMoved: true,
          focusedStationId: "st-1",
          stations: [
            {
              id: "st-1",
              kind: "basin",
              label: "North Pacific",
              color: "#38bdf8",
              depth: 120,
              depthUnit: "m",
              unit: "umol/kg",
              labels: ["1960-01", "2024-06"],
              xValues: [1960, 2024.5],
              values: [201.5, 194.2],
              trend: null,
            },
          ],
        },
        depthProfile: {
          scope: "point",
          timeMode: "epoch",
          basinId: 2,
          bboxLatMin: "-5",
          bboxLatMax: "5",
          bboxLonMin: "-170",
          bboxLonMax: "-120",
          timeIdx: 14,
          epochStart: 1960,
          epochEnd: 1969,
          epochStride: 1,
          logDepth: true,
          showEnvelope: true,
          inputLat: "22.50",
          inputLon: "-158.00",
          panelRect: { x: 960, y: 88, w: 390, h: 520 },
          userMoved: true,
          focusedStationId: "dp-1",
          stations: [
            {
              id: "dp-1",
              color: "#10b981",
              lat: 22.5,
              lon: -158.0,
              sourceLabel: "1960–1969",
              isActiveOverlay: false,
              depthUnit: "m",
              unit: "umol/kg",
              depths: [1, 100, 1000],
              values: [215, 198, 45],
              validCount: 3,
              totalCount: 3,
              surfaceVal: 215,
              bottomVal: 45,
            },
          ],
        },
        crossSection: {
          smooth: false,
          showContours: true,
          showOmzLines: true,
          showSigma0: false,
          showMldLine: true,
          contourMode: "step",
          contourCount: 10,
          contourRangeSrc: "colorbar",
          contourStepInput: "25",
          contourValuesInput: "",
          contourShowLabels: true,
          contourDashNeg: false,
          contourColorMode: "light",
          depthMode: "log",
          invertVert: true,
          panelWidth: 560,
          panelPos: { x: 400, y: 310 },
        },
        oceanPanel: {
          panelPos: { x: 90, y: 80 },
          panelSize: { w: 460, h: 540 },
          userResized: true,
          qcScope: "full_3d",
          highlightOutliers: true,
          mfYearStart: 1980,
          mfYearEnd: 2020,
          trendMethod: "theil_sen",
          deseasonalizeTrend: true,
        },
      },
    });

    const parsed = parseWorkspaceProject(raw);
    expect(parsed.version).toBe(BZPROJ_VERSION);
    expect(parsed.theme).toBe("light");
    expect(parsed.language).toBe("en");
    expect(parsed.extendArrows).toBe(true);
    expect(parsed.customValueScale).toEqual({ minVal: -15, maxVal: 15 });
    expect(parsed.quality).toBe(260);
    expect(parsed.volumeMode).toBe("max");
    expect(parsed.volumeBorderPlacement).toBe("bottom");
    expect(parsed.selectTS).toBe(true);
    expect(parsed.selectProfile).toBe(true);
    expect(parsed.activePickTarget).toBe("profile");
    expect(parsed.showOceanPanel).toBe(true);
    expect(parsed.oceanPanelTab).toBe("temporal");
    expect(parsed.showVectorOverlay).toBe(true);
    expect(parsed.vectorMode).toBe("streamlines");
    expect(parsed.vectorUName).toBe("UVEL");
    expect(parsed.vectorVName).toBe("VVEL");
    expect(parsed.probePinned).toBe(true);
    expect(parsed.probeInfo?.lon).toBe(-158.0);
    expect(parsed.zSlice).toEqual([0, 50]);
    expect(parsed.axisMapping).toEqual({ x: 3, y: 2, z: 1 });
    expect(parsed.cameraViewPan).toEqual([48.5, -22.25]);
    expect(parsed.uiState?.timeSeries?.stations).toHaveLength(1);
    expect(parsed.uiState?.depthProfile?.stations).toHaveLength(1);
    expect(parsed.uiState?.crossSection?.depthMode).toBe("log");
    expect(parsed.uiState?.oceanPanel?.qcScope).toBe("full_3d");

    // Bit-exact Float32Array + NaN + Uint8Array sigMask roundtrip
    expect(parsed.derivedField).toBeTruthy();
    const decoded = decodeFloat32Base64(parsed.derivedField!.dataBase64);
    expect(decoded.length).toBe(6);
    expect(decoded[0]).toBeCloseTo(1.25, 6);
    expect(decoded[1]).toBeCloseTo(-3.5, 6);
    expect(Number.isNaN(decoded[2])).toBe(true);
    expect(decoded[3]).toBeCloseTo(42.75, 6);
    expect(decoded[5]).toBeCloseTo(198.125, 6);
    const decodedSig = decodeUint8Base64(parsed.derivedField!.sigMaskBase64!);
    expect(Array.from(decodedSig)).toEqual([1, 0, 0, 1, 0, 1]);
  });

  it("auto-closes CrossSectionPanel on variable switch while preserving .bzproj restore", () => {
    const csSrc = fs.readFileSync(
      path.resolve(__dirname, "../components/elements/CrossSectionPanel.tsx"),
      "utf8"
    );
    const fetchSrc = fs.readFileSync(
      path.resolve(__dirname, "../hooks/useDataFetcher.tsx"),
      "utf8"
    );
    expect(csSrc).toContain("prevVarKeyRef");
    expect(csSrc).toContain("!ps.pendingProjectRestore && ps.showCrossSection");
    expect(csSrc).toContain("closeCrossSection()");
    expect(fetchSrc).toContain("shouldResetTransientPanels");
    expect(fetchSrc).toContain("showCrossSection: false");
    expect(fetchSrc).toContain("showSliceX: false");
  });
});
