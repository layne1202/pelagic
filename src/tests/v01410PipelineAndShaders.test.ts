import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import * as THREE from "three";

import { createVolumeTextureDecoder } from "@/lib/volumeFastDecode";
import {
  buildCurrentSliceSignature,
  buildPlane2DCacheKey,
  clearVolumeFrameCache,
  ensureFreshCurrentArray,
  fetchVolumeFrameCached,
  GetArrayReadOnly,
  isCurrentArrayFresh,
  peekCachedVolumeFrame,
} from "@/data/zarr/GetArray";
import { NativeNetCDFClient, clearDatasetScopedState } from "@/data/loaders/loadNativeNetCDF";
import { normalizeLonToRange, unwrapLonAxis, findLonFracOnAxis } from "@/lib/lonWrap";
import { isLonInBox } from "@/lib/oceanAnalytics";
import { normalizeDepthAxis } from "@/lib/verticalDiagnostics";
import { performFullReset } from "@/lib/resetState";
import { createShaders } from "@/gpu/WGSLShaders";
import { DataProcess } from "@/gpu/webGPU";
import { clearReprojCache, reproject } from "@/gpu/textures/ProjectionTexture";
import { DEFAULT_NATIVE_CRS, PROJECTION_PRESETS } from "@/data/geo/projectionPresets";
import { updateTransferLUT } from "@/gpu/tsl/utils/volumeHelpers";
import { useCoordBounds } from "@/hooks/useCoordBounds";
import { coarsenCoordAxis, getDimAxis, lookupCoordByFrac } from "@/hooks/useDimAxis";
import { useZarrStore } from "@/stores/ZarrStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useCacheStore } from "@/stores/CacheStore";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { setMockGPUResult } from "./setup";

const readSrc = (rel: string) => fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

describe("v0.14.10 Core Pipeline, Cache Coherence & WebGPU Shaders", () => {
  beforeEach(() => {
    clearVolumeFrameCache();
    clearReprojCache();
    useCacheStore.getState().clearCache();
    useZarrStore.setState({ axisMapping: { x: -1, y: -1, z: -1 } });
  });

  // =========================================================================
  // 1. P0-1: volumeFastDecode live useF16 toggle without RangeError
  // =========================================================================
  describe("P0-1: createVolumeTextureDecoder live useF16 toggle safety", () => {
    it("decodes Uint8Array cleanly even when useF16 is toggled live to true (zero RangeError)", () => {
      // Odd-length Uint8Array would immediately throw RangeError if wrapped in Float16Array
      const u8 = new Uint8Array([0, 127, 254, 255, 64]);
      expect(() => createVolumeTextureDecoder(u8, true, 10, 20)).not.toThrow();
      const dec = createVolumeTextureDecoder(u8, true, 10, 20);
      expect(dec.length).toBe(5);
      expect(dec.at(0)).toBeCloseTo(10, 5);
      expect(dec.at(1)).toBeCloseTo(15, 5);
      expect(dec.at(2)).toBeCloseTo(20, 5);
      expect(Number.isNaN(dec.at(3))).toBe(true);
    });

    it("decodes Uint16Array half-float backing cleanly even when useF16 is toggled live to false", () => {
      const u16 = new Uint16Array([
        THREE.DataUtils.toHalfFloat(0.0),
        THREE.DataUtils.toHalfFloat(0.5),
        THREE.DataUtils.toHalfFloat(1.0),
        THREE.DataUtils.toHalfFloat(NaN),
      ]);
      const dec = createVolumeTextureDecoder(u16, false, -5, 15);
      expect(dec.at(0)).toBeCloseTo(-5, 3);
      expect(dec.at(1)).toBeCloseTo(5, 3);
      expect(dec.at(2)).toBeCloseTo(15, 3);
      expect(Number.isNaN(dec.at(3))).toBe(true);
    });
  });

  // =========================================================================
  // 2. P0-6: buildPlane2DCacheKey 5D uniqueness & extraDimKey
  // =========================================================================
  describe("P0-6: buildPlane2DCacheKey 5D uniqueness", () => {
    it("produces distinct keys for 5D collapsed dims [member, time] even when tIdx matches", () => {
      const base = {
        sessionId: "sess-5d",
        varPath: "OXY",
        zIdx: 2,
        tIdx: 5,
        coarsen: false,
        ySlice: [0, 180] as [number, number],
        xSlice: [0, 360] as [number, number],
      };
      const kMember0 = buildPlane2DCacheKey({ ...base, extraDimKey: "0=0,1=5" });
      const kMember1 = buildPlane2DCacheKey({ ...base, extraDimKey: "0=1,1=5" });
      const kTime6 = buildPlane2DCacheKey({ ...base, tIdx: 6, extraDimKey: "0=0,1=6" });
      expect(kMember0).not.toBe(kMember1);
      expect(kMember0).not.toBe(kTime6);
      expect(kMember0).toContain("|0=0,1=5");
      expect(kMember1).toContain("|0=1,1=5");

      // Legacy 4D callers without extraDimKey remain backward-compatible
      const kLegacy = buildPlane2DCacheKey(base);
      expect(kLegacy).toBe("sess-5d|OXY|2|5|0|0-180|0-360");
    });

    it("useDataFetcher passes full collapsed-dim extraDimKey and guards Gear-1 on analysis panels", () => {
      const fetcherSrc = readSrc("hooks/useDataFetcher.tsx");
      expect(fetcherSrc).toContain("!psCur.showOceanPanel");
      expect(fetcherSrc).toContain("!asCur.showAnalysisPanel");
      expect(fetcherSrc).toContain("extraDimKey");
      expect(fetcherSrc).toContain("setCachedSliceSignature('')");
      expect(fetcherSrc).toContain("setCachedSliceSignature(buildCurrentSliceSignature(variable))");
      expect(fetcherSrc).toContain("silentReFetchNonce, dataVersion");
    });
  });

  // =========================================================================
  // 3. P2-4: volumeCacheEpoch post-clear stale-write prevention
  // =========================================================================
  describe("P2-4: volumeCacheEpoch prevents post-clear stale writes", () => {
    it("drops in-flight fetchVolumeFrameCached result if clearVolumeFrameCache() runs before resolution", async () => {
      let resolveFetch!: (val: { data: Uint8Array; diskL2Enabled?: boolean }) => void;
      const pending = new Promise<{ data: Uint8Array; diskL2Enabled?: boolean }>((r) => {
        resolveFetch = r;
      });
      const fakeNc = {
        isNative: true,
        getVolumeFrameBinary: vi.fn(() => pending),
      };
      const key = "sess-old|OXY|t=1|0-2|0-2|0-2|0|10|sf=0|u8";

      const p = fetchVolumeFrameCached({
        ncModule: fakeNc,
        key,
        varPath: "OXY",
        starts: [1, 0, 0, 0],
        counts: [1, 2, 2, 2],
        minVal: 0,
        maxVal: 10,
        scalingFactor: 0,
        useF16: false,
        expectedElems: 8,
        priority: "background",
      });

      // Clear cache while fetch is still in flight (e.g. variable or dataset switch)
      clearVolumeFrameCache();

      // Now old fetch resolves
      resolveFetch({ data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) });
      const res = await p;

      expect(res).toBeNull();
      expect(peekCachedVolumeFrame(key)).toBeUndefined();
    });
  });

  // =========================================================================
  // 4. Shared Store & GetArray Contracts + P0-7 + P1-14
  // =========================================================================
  describe("Shared store & GetArray contracts (ZarrStore, PlotStore, ImageExportStore, GetArrayReadOnly, ensureFreshCurrentArray)", () => {
    it("ZarrStore.triggerSilentReFetch atomically sets isSilentFetching=true and bumps silentReFetchNonce", () => {
      useZarrStore.setState({ isSilentFetching: false, silentReFetchNonce: 10, cachedSliceSignature: "" });
      useZarrStore.getState().triggerSilentReFetch();
      const zs = useZarrStore.getState();
      expect(zs.isSilentFetching).toBe(true);
      expect(zs.silentReFetchNonce).toBe(11);

      zs.setCachedSliceSignature("sig-123");
      expect(useZarrStore.getState().cachedSliceSignature).toBe("sig-123");
    });

    it("PlotStore exposes geoFocusExtent, vectorLoading, and linear depthInterpMode default", () => {
      const freshPlot = usePlotStore.getState();
      expect(freshPlot.geoFocusExtent).toBeDefined();
      expect(typeof freshPlot.setGeoFocusExtent).toBe("function");
      expect(typeof freshPlot.setVectorLoading).toBe("function");
      // Default in initial store creation & after performFullReset is 'linear'
      performFullReset();
      expect(usePlotStore.getState().depthInterpMode).toBe("linear");
      expect(usePlotStore.getState().geoFocusExtent).toEqual({ lon: null, lat: null });
      expect(usePlotStore.getState().vectorLoading).toBe(false);

      usePlotStore.getState().setGeoFocusExtent({ lon: [120, 260], lat: [-30, 30] });
      usePlotStore.getState().setVectorLoading(true);
      expect(usePlotStore.getState().geoFocusExtent).toEqual({ lon: [120, 260], lat: [-30, 30] });
      expect(usePlotStore.getState().vectorLoading).toBe(true);
    });

    it("ImageExportStore exposes isExportingStatic, controlsTargetRef, and triggerStaticPngExport", () => {
      useImageExportStore.setState({ animate: true, exportStaticPngNonce: 0, isExportingStatic: false });
      const targetRef = { current: new THREE.Vector3(1, 2, 3) };
      useImageExportStore.getState().setControlsTargetRef(targetRef);
      useImageExportStore.getState().setIsExportingStatic(true);
      useImageExportStore.getState().triggerStaticPngExport();

      const es = useImageExportStore.getState();
      expect(es.isExportingStatic).toBe(true);
      expect(es.controlsTargetRef).toBe(targetRef);
      expect(es.animate).toBe(false);
      expect(es.exportStaticPngNonce).toBe(1);
    });

    it("ensureFreshCurrentArray hydrates CacheStore when stale and updates cachedSliceSignature", async () => {
      const mockSlice = new Float32Array([10, 20, 30, 40]);
      const getSliced = vi.fn(async () => mockSlice);
      useGlobalStore.setState({
        initStore: "local:s-fresh:test.nc",
        variable: "TEMP",
        dataShape: [2, 2],
        strides: [2, 1],
        scalingFactors: [0],
      });
      useZarrStore.setState({
        useNC: true,
        useGT: false,
        coarsen: false,
        axisMapping: { x: 2, y: 1, z: -1 },
        ndSlices: [[3, 4], [0, 2], [0, 2]],
        zSlice: [0, 1],
        ySlice: [0, 2],
        xSlice: [0, 2],
        cachedSliceSignature: "",
        activeCacheKeys: {},
        ncModule: {
          isNative: true,
          getSessionId: () => "s-fresh",
          getVariableInfo: async () => ({
            shape: [12, 2, 2],
            chunks: [1, 2, 2],
            dtype: "float32",
            attributes: {},
          }),
          getSlicedVariableArray: getSliced,
        },
      });

      expect(isCurrentArrayFresh("TEMP")).toBe(false);
      const arr1 = await ensureFreshCurrentArray("TEMP");
      expect(Array.from(arr1)).toEqual([10, 20, 30, 40]);
      expect(getSliced).toHaveBeenCalledTimes(1);
      expect(isCurrentArrayFresh("TEMP")).toBe(true);
      expect(useZarrStore.getState().cachedSliceSignature).toBe(buildCurrentSliceSignature("TEMP"));

      // Second call hits CacheStore directly without re-fetching
      const arr2 = await ensureFreshCurrentArray("TEMP");
      expect(Array.from(arr2)).toEqual([10, 20, 30, 40]);
      expect(getSliced).toHaveBeenCalledTimes(1);
    });

    it("P1-14: GetArrayReadOnly reads a second variable without mutating ZarrStore or GlobalStore", async () => {
      const origChunks = { x: [0, 1], y: [0, 1], z: [0, 1] };
      const origActiveKeys = { "local:s-ro:test.nc::TEMP": "local:s-ro:test.nc_TEMP_0-1_P_P" };
      useGlobalStore.setState({
        initStore: "local:s-ro:test.nc",
        variable: "TEMP",
        dataShape: [2, 3, 4],
        strides: [12, 4, 1],
      });
      useZarrStore.setState({
        useNC: true,
        coarsen: false,
        axisMapping: { z: 0, y: 1, x: 2 },
        ndSlices: [[0, 2], [0, 3], [0, 4]],
        zSlice: [0, 2],
        ySlice: [0, 3],
        xSlice: [0, 4],
        currentChunks: origChunks,
        activeCacheKeys: origActiveKeys,
        arraySize: 24,
        cachedSliceSignature: "primary-sig",
        ncModule: {
          isNative: true,
          getSessionId: () => "s-ro",
          getVariableInfo: async () => ({
            // Incompatible 2D variable with smaller dimensions
            shape: [2, 2],
            chunks: [2, 2],
            dtype: "float32",
            attributes: {},
          }),
          getSlicedVariableArray: async () => new Float32Array([1, 2, 3, 4]),
        },
      });

      const res = await GetArrayReadOnly("MASK_2D");
      expect(res).not.toBeNull();
      expect(res!.shape).toEqual([2, 2]);
      expect(Array.from(res!.data)).toEqual([1, 2, 3, 4]);

      // Global stores MUST remain 100% untouched!
      const gs = useGlobalStore.getState();
      const zs = useZarrStore.getState();
      expect(gs.dataShape).toEqual([2, 3, 4]);
      expect(gs.strides).toEqual([12, 4, 1]);
      expect(zs.currentChunks).toEqual(origChunks);
      expect(zs.activeCacheKeys).toEqual(origActiveKeys);
      expect(zs.zSlice).toEqual([0, 2]);
      expect(zs.ySlice).toEqual([0, 3]);
      expect(zs.xSlice).toEqual([0, 4]);
      expect(zs.arraySize).toBe(24);
      expect(zs.cachedSliceSignature).toBe("primary-sig");
    });
  });

  // =========================================================================
  // 5. P2-15: lonWrap & isLonInBox narrow antimeridian box
  // =========================================================================
  describe("P2-15: lonWrap & isLonInBox narrow antimeridian strip vs full globe", () => {
    it("does NOT expand narrow antimeridian strip 179.9..-179.9 into the full 360° globe", () => {
      expect(isLonInBox(180, 179.9, -179.9)).toBe(true);
      expect(isLonInBox(-180, 179.9, -179.9)).toBe(true);
      expect(isLonInBox(179.95, 179.9, -179.9)).toBe(true);
      expect(isLonInBox(-179.95, 179.9, -179.9)).toBe(true);
      // Points outside the 0.2° strip MUST be rejected!
      expect(isLonInBox(0, 179.9, -179.9)).toBe(false);
      expect(isLonInBox(90, 179.9, -179.9)).toBe(false);
      expect(isLonInBox(-90, 179.9, -179.9)).toBe(false);
      expect(isLonInBox(179.0, 179.9, -179.9)).toBe(false);
      expect(isLonInBox(-179.0, 179.9, -179.9)).toBe(false);

      // True full-globe signed spans still include all longitudes
      expect(isLonInBox(0, -180, 180)).toBe(true);
      expect(isLonInBox(180, 0, 360)).toBe(true);
      expect(isLonInBox(-120, 0, 360)).toBe(true);
    });

    it("normalizeLonToRange and findLonFracOnAxis handle regional 0..360 grids cleanly", () => {
      const pacificLons = Array.from({ length: 15 }, (_, i) => 120 + i * 10); // 120..260
      expect(normalizeLonToRange(-150, 120, 260)).toBeCloseTo(210, 6);
      expect(normalizeLonToRange(150, 120, 260)).toBeCloseTo(150, 6);
      expect(findLonFracOnAxis(-150, pacificLons)).toBeCloseTo(9, 5); // 210 is index 9
      expect(findLonFracOnAxis(0, pacificLons)).toBe(-1); // Atlantic outside 120..260
      const u = unwrapLonAxis([170, 175, 180, -175, -170]);
      expect(u.wrapped).toBe(true);
      expect(u.values).toEqual([170, 175, 180, 185, 190]);
    });
  });

  // =========================================================================
  // 6. P1-3 & P2-10: ProjectionTexture regional 0..360 & laea_sp/vandg roundtrip
  // =========================================================================
  describe("P1-3 & P2-10: ProjectionTexture regional 0..360 & polar/vandg safety", () => {
    it("preserves western hemisphere cells (lon > 180°) of regional 120..260 grid across projections", () => {
      const lons = Array.from({ length: 29 }, (_, i) => 120 + i * 5); // 120..260°E (crosses 180°)
      const lats = Array.from({ length: 13 }, (_, i) => -30 + i * 5); // -30..30°N

      const testedPresets = ["eqc", "robin", "moll", "merc", "vandg", "eqearth"];
      for (const id of testedPresets) {
        clearReprojCache();
        const preset = PROJECTION_PRESETS.find((p) => p.id === id)!;
        useGlobalStore.setState({
          dimArrays: [lats, lons],
          axisDimArrays: [lats, lons],
          dimNames: ["lat", "lon"],
          axisDimNames: ["lat", "lon"],
          dimUnits: ["degrees_north", "degrees_east"],
          axisDimUnits: ["degrees_north", "degrees_east"],
          activeIndices: [0, 1],
          dataShape: [lats.length, lons.length],
          borderCompatible: true,
          flipY: false,
          remapTexture: undefined,
          remapBorders: undefined,
        });
        useZarrStore.setState({ xSlice: [0, null], ySlice: [0, null], zSlice: [0, null] });
        usePlotStore.setState({
          plotType: "flat",
          is360Deg: true,
          coarsen: false,
          kernel: { kernelDepth: 1, kernelSize: 1 },
          xSlice: [0, null],
          ySlice: [0, null],
          zSlice: [0, null],
          nativeCRS: DEFAULT_NATIVE_CRS,
          destCRS: preset.buildProj(-160),
        });

        reproject(64);
        const tex = useGlobalStore.getState().remapTexture;
        expect(tex, `${id} remapTexture`).toBeDefined();
        const data = tex!.image.data as Uint16Array;
        const w = tex!.image.width;
        const h = tex!.image.height;

        let validEastHalf = 0; // u < 0.5 (120..190°E)
        let validWestHalf = 0; // u > 0.5 (190..260°E, i.e. -170..-100°W!)
        for (let idx = 0; idx < w * h * 4; idx += 4) {
          const valid = THREE.DataUtils.fromHalfFloat(data[idx + 2]);
          if (valid > 0.5) {
            const u = THREE.DataUtils.fromHalfFloat(data[idx]);
            if (u < 0.45) validEastHalf++;
            if (u > 0.55) validWestHalf++;
          }
        }
        expect(validEastHalf, `${id} east half (120..180°)`).toBeGreaterThan(20);
        expect(validWestHalf, `${id} west half (180..260°)`).toBeGreaterThan(20);
      }
    });

    it("handles laea_sp South Pole origin and vandg origin without holes or opposite-hemisphere artifacts", () => {
      const lons = Array.from({ length: 36 }, (_, i) => -175 + i * 10);
      const lats = Array.from({ length: 19 }, (_, i) => -90 + i * 10);

      for (const id of ["laea_sp", "vandg"] as const) {
        clearReprojCache();
        const preset = PROJECTION_PRESETS.find((p) => p.id === id)!;
        useGlobalStore.setState({
          dimArrays: [lats, lons],
          axisDimArrays: [lats, lons],
          dimNames: ["lat", "lon"],
          axisDimNames: ["lat", "lon"],
          dimUnits: ["degrees_north", "degrees_east"],
          axisDimUnits: ["degrees_north", "degrees_east"],
          activeIndices: [0, 1],
          dataShape: [lats.length, lons.length],
          borderCompatible: true,
          flipY: false,
          remapTexture: undefined,
          remapBorders: undefined,
        });
        useZarrStore.setState({ xSlice: [0, null], ySlice: [0, null], zSlice: [0, null] });
        usePlotStore.setState({
          plotType: "flat",
          is360Deg: false,
          coarsen: false,
          kernel: { kernelDepth: 1, kernelSize: 1 },
          xSlice: [0, null],
          ySlice: [0, null],
          zSlice: [0, null],
          nativeCRS: DEFAULT_NATIVE_CRS,
          destCRS: preset.buildProj(-160),
        });

        // Odd resolution (65) puts a sample directly at projected origin (0, 0)
        reproject(65);
        const tex = useGlobalStore.getState().remapTexture!;
        expect(tex).toBeDefined();
        const data = tex.image.data as Uint16Array;
        const w = tex.image.width;
        const h = tex.image.height;
        const cx = Math.floor(w / 2);
        const cy = Math.floor(h / 2);
        const centerValid = THREE.DataUtils.fromHalfFloat(data[(cy * w + cx) * 4 + 2]);
        expect(centerValid, `${id} center (0,0) must remain valid`).toBe(1);

        // Corner pixels outside circular disk MUST be invalid (no opposite-hemisphere fold)
        const cornerValid = THREE.DataUtils.fromHalfFloat(data[2]);
        expect(cornerValid, `${id} corner outside disk must be invalid`).toBe(0);
      }
    });

    it("preserves cropped PlotStore xSlice/ySlice during reproject so getDimAxis picking bounds stay consistent", () => {
      const lons = Array.from({ length: 36 }, (_, i) => -175 + i * 10);
      const lats = Array.from({ length: 18 }, (_, i) => -85 + i * 10);
      const preset = PROJECTION_PRESETS.find((p) => p.id === "robin")!;

      useGlobalStore.setState({
        dimArrays: [lats, lons],
        axisDimArrays: [lats, lons],
        dimNames: ["lat", "lon"],
        axisDimNames: ["lat", "lon"],
        dimUnits: ["degrees_north", "degrees_east"],
        axisDimUnits: ["degrees_north", "degrees_east"],
        activeIndices: [0, 1],
        dataShape: [10, 15],
        borderCompatible: true,
        flipY: false,
        remapTexture: undefined,
        remapBorders: undefined,
      });
      useZarrStore.setState({ xSlice: [5, 20], ySlice: [4, 14], zSlice: [0, null] });
      usePlotStore.setState({
        plotType: "flat",
        is360Deg: false,
        coarsen: false,
        kernel: { kernelDepth: 1, kernelSize: 1 },
        xSlice: [5, 20],
        ySlice: [4, 14],
        zSlice: [0, null],
        nativeCRS: DEFAULT_NATIVE_CRS,
        destCRS: preset.buildProj(0),
      });

      reproject(64);
      const geo = getDimAxis();
      expect(geo.xArray).toHaveLength(15);
      expect(geo.yArray).toHaveLength(10);
      expect(geo.xArray![0]).toBe(lons[5]);
      expect(geo.yArray![0]).toBe(lats[4]);
    });
  });

  // =========================================================================
  // 7. P2-17: verticalDiagnostics mixed-sign negative depth flip
  // =========================================================================
  describe("P2-17: verticalDiagnostics mixed-sign negative depth axis", () => {
    it("flips negative-downward depth axis when majority/median is negative even with positive surface bin", () => {
      const mixedNeg = [0.5, 0, -5, -20, -100, -500];
      const norm = normalizeDepthAxis(mixedNeg, "m");
      expect(norm.wasNegativeDownward).toBe(true);
      expect(Array.from(norm.depthsM)).toEqual([-0.5, 0, 5, 20, 100, 500]);
      expect(Array.from(norm.origIndices)).toEqual([0, 1, 2, 3, 4, 5]);

      // Positive-downward axis with minor negative noise stays positive-downward
      const mostlyPos = [-0.5, 5, 20, 100, 500];
      const normPos = normalizeDepthAxis(mostlyPos, "m");
      expect(normPos.wasNegativeDownward).toBe(false);
    });
  });

  // =========================================================================
  // 8. P1-5, P1-6, P1-9, P2-11, P2-18: Focus Bounds, Transfer LUT, Coarsen, Reset, NetCDF Export
  // =========================================================================
  describe("P1-5 / P1-6 / P1-9 / P2-11 / P2-18 pipeline behaviors", () => {
    it("P1-5: useCoordBounds keeps physical lonBounds/latBounds independent of geoFocusExtent", () => {
      useGlobalStore.setState({ borderCompatible: true, flipY: false });
      usePlotStore.setState({
        lonExtent: [-179.5, 179.5],
        latExtent: [-89.5, 89.5],
        lonResolution: 1,
        latResolution: 1,
        geoFocusExtent: { lon: [120, 260], lat: [-30, 30] },
      });

      let captured: ReturnType<typeof useCoordBounds> | null = null;
      function Probe() {
        captured = useCoordBounds();
        return null;
      }
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      act(() => {
        root.render(React.createElement(Probe));
      });

      expect(captured!.lonBounds[0]).toBeCloseTo(-Math.PI, 6);
      expect(captured!.lonBounds[1]).toBeCloseTo(Math.PI, 6);
      expect(captured!.focusActive).toBe(true);
      expect(captured!.focusLonBounds[0]).toBeCloseTo((120 * Math.PI) / 180, 6);
      expect(captured!.focusLonBounds[1]).toBeCloseTo((140 * Math.PI) / 180, 6);
      expect(captured!.focusLatBounds[0]).toBeCloseTo((-30 * Math.PI) / 180, 6);
      expect(captured!.focusLatBounds[1]).toBeCloseTo((30 * Math.PI) / 180, 6);

      act(() => {
        root.unmount();
      });
      host.remove();
    });

    it("P1-6: updateTransferLUT maps threshold through cScale/cOffset to prevent double-clipping under Fit Colorbar", () => {
      const tex = new THREE.DataTexture(new Uint16Array(256 * 4), 256, 1, THREE.RGBAFormat, THREE.HalfFloatType);
      // Value crop [0.2, 0.8] + Fit Colorbar (cScale = 1/0.6, cOffset = -0.2/0.6) -> d0=0, d1=1
      updateTransferLUT(tex, {
        cmap: (d) => [d, d, d],
        threshold: [0.2, 0.8],
        useClipScale: true,
        revTransparency: false,
        transparency: 1.0,
        opacityMag: 1.0,
        opacityMode: "linear",
        cScale: 1 / 0.6,
        cOffset: -0.2 / 0.6,
      });
      const data = tex.image.data as Uint16Array;
      // At d = 0.1 (which corresponds to rawNorm = 0.26, inside [0.2, 0.8]):
      // Old buggy double-clip clamped (0.1 - 0.2)/0.6 -> 0.001! Fixed LUT gives ~0.10.
      const idx10 = Math.round(0.1 * 255);
      const alphaAt01 = THREE.DataUtils.fromHalfFloat(data[idx10 * 4 + 3]);
      expect(alphaAt01).toBeGreaterThan(0.08);
      expect(alphaAt01).toBeCloseTo(0.1, 1);

      // Diverging mode midpoint stays cleanly centered at d = 0.5
      updateTransferLUT(tex, {
        cmap: (d) => [d, d, d],
        threshold: [0.2, 0.8],
        useClipScale: true,
        revTransparency: false,
        transparency: 0,
        opacityMag: 1.0,
        opacityMode: "diverging",
        cScale: 1 / 0.6,
        cOffset: -0.2 / 0.6,
      });
      const midAlpha = THREE.DataUtils.fromHalfFloat(data[128 * 4 + 3]);
      const edgeAlpha = THREE.DataUtils.fromHalfFloat(data[255 * 4 + 3]);
      expect(midAlpha).toBeLessThan(0.02);
      expect(edgeAlpha).toBeCloseTo(1.0, 2);
      tex.dispose();

      // FlatBlocks & SphereBlocks clip against pre-stretch rawNorm instead of post-stretch strength
      const blockHelpersSrc = readSrc("gpu/tsl/utils/blockHelpers.ts");
      const flatBlocksSrc = readSrc("gpu/tsl/flatBlocks.ts");
      const sphereBlocksSrc = readSrc("gpu/tsl/sphereBlocks.ts");
      expect(blockHelpersSrc).toContain("rawNorm");
      expect(flatBlocksSrc).toContain("rawNorm.lessThan(u.threshold.x)");
      expect(sphereBlocksSrc).toContain("rawNorm.lessThan(u.threshold.x)");
    });

    it("P1-9: coarsenCoordAxis matches coarsen3DArray sampling and lookupCoordByFrac interpolates cleanly", () => {
      const axis = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
      expect(coarsenCoordAxis(axis, 2)).toEqual([1, 3, 5, 7, 9]);
      expect(coarsenCoordAxis(axis, 3)).toEqual([1, 4, 7]);
      expect(lookupCoordByFrac([10, 20, 30], 0.5)).toBeCloseTo(20, 6);
      expect(lookupCoordByFrac([10, 20, 30], 0.25)).toBeCloseTo(15, 6);
    });

    it("P2-11: performFullReset resets transferFunc to identity, clears nativeCRS and geoFocusExtent", () => {
      useGlobalStore.setState({
        transferFunc: (x: number) => Math.log10(Math.max(1e-6, x)),
      });
      usePlotStore.setState({
        nativeCRS: "+proj=longlat +datum=WGS84 +no_defs",
        destCRS: undefined,
        plotType: "sphere",
        geoFocusExtent: { lon: [100, 160], lat: [0, 40] },
        depthInterpMode: "pchip",
      });
      useAnalysisStore.setState({
        analysisMode: true,
        analysisShape: [10, 20],
      });

      performFullReset();

      expect(useGlobalStore.getState().transferFunc(42)).toBe(42);
      expect(usePlotStore.getState().nativeCRS).toBeUndefined();
      expect(usePlotStore.getState().geoFocusExtent).toEqual({ lon: null, lat: null });
      expect(usePlotStore.getState().depthInterpMode).toBe("linear");
      expect(useAnalysisStore.getState().analysisMode).toBe(false);
    });

    it("P2-18: exportDerivedNetCDF sends sigMaskByteLength/dataByteLength and clearDatasetScopedState clears vector state", async () => {
      const origFetch = globalThis.fetch;
      let decodedMeta: any = null;
      globalThis.fetch = vi.fn(async (_url: any, init: any) => {
        decodedMeta = JSON.parse(decodeURIComponent(init.headers["X-Export-Meta"]));
        return new Response(
          JSON.stringify({ ok: true, outPath: decodedMeta.outPath, bytesWritten: 64, shape: [2, 2], variable: "OXY", hasSigMask: true }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as any;

      try {
        const client = new NativeNetCDFClient(
          { ok: true, sessionId: "s-nc", path: "E:/a.nc", fileName: "a.nc", variables: {}, globalAttributes: {}, fullMetadata: [] },
          "tok"
        );
        await client.exportDerivedNetCDF({
          variable: "OXY",
          outPath: "E:/derived.nc",
          data: new Float32Array([1, 2, 3, 4]),
          sigMask: new Uint8Array([1, 0, 1, 0]),
          shape: [2, 2],
          operation: "trend",
        });
        expect(decodedMeta.dataByteLength).toBe(16);
        expect(decodedMeta.sigMaskByteLength).toBe(4);
        expect(decodedMeta.dataBytes).toBe(16);
        expect(decodedMeta.sigBytes).toBe(4);
      } finally {
        globalThis.fetch = origFetch;
      }

      usePlotStore.setState({
        showVectorOverlay: true,
        vectorUName: "uo",
        vectorVName: "vo",
        vectorLoading: true,
        geoFocusExtent: { lon: [100, 150], lat: [0, 30] },
      });
      clearDatasetScopedState();
      const ps = usePlotStore.getState();
      expect(ps.showVectorOverlay).toBe(false);
      expect(ps.vectorUName).toBeNull();
      expect(ps.vectorVName).toBeNull();
      expect(ps.vectorLoading).toBe(false);
      expect(ps.geoFocusExtent).toEqual({ lon: null, lat: null });
    });
  });

  // =========================================================================
  // 9. P0-8, P0-9, P1-13, P2-17: WGSL Shader Source & WebGPU Uniform Assertions
  // =========================================================================
  describe("P0-8 / P0-9 / P1-13 / P2-17: WGSL shaders & WebGPU dispatch correctness", () => {
    it("CorrelationConvolution, CovarianceConvolution, TwoVarLinearSlopeConvolution use real strides & inclusive kernel loops", () => {
      const shaders = createShaders("f32", { wgx: 4, wgy: 4, wgz: 4 });
      for (const name of [
        "CorrelationConvolution",
        "CovarianceConvolution",
        "TwoVarLinearSlopeConvolution",
      ] as const) {
        const src = shaders[name];
        // Real uniform strides instead of broken workGroups.x * 4 stride math
        expect(src, `${name} real strides`).toContain("outX * xStride + outY * yStride + outZ * zStride");
        expect(src, `${name} no workGroups.x * 4`).not.toContain("workGroups.x * 4");
        expect(src, `${name} no total_threads_per_slice`).not.toContain("total_threads_per_slice");
        // Bounds guard
        expect(src, `${name} bounds guard`).toContain("if (outX >= xSize || outY >= ySize || outZ >= zSize)");
        // Inclusive kernel loops and safe kernelDepth=1 radius
        expect(src, `${name} z_radius`).toContain("(max(kernelDepth, 1u) - 1u) / 2u");
        expect(src, `${name} kx <=`).toContain("kx <= xy_radius");
        expect(src, `${name} ky <=`).toContain("ky <= xy_radius");
        expect(src, `${name} kz <=`).toContain("kz <= z_radius");
      }
    });

    it("CUMSUM3D uses inclusive prefix-sum loops (<= outZ / <= outY / <= outX) and remaps 2D reduceDim by +1", async () => {
      const shaders = createShaders("f32", { wgx: 16, wgy: 16, wgz: 1 });
      const src = shaders.CUMSUM3D;
      expect(src).toContain("z <= outZ");
      expect(src).toContain("y <= outY");
      expect(src).toContain("x <= outX");
      expect(src).not.toContain("z < outZ");
      expect(src).not.toContain("y < outY");
      expect(src).not.toContain("x < outX");

      // Verify webGPU.ts remaps reduceDim by +1 on 2D [ny, nx] inputs for CUMSUM3D
      const adapter = await navigator.gpu.requestAdapter();
      const device = (await adapter!.requestDevice()) as any;
      const writeBufSpy = device.queue.writeBuffer as ReturnType<typeof vi.fn>;
      writeBufSpy.mockClear();

      setMockGPUResult([1, 2, 3, 5, 7, 9]);
      await DataProcess(
        new Float32Array([1, 2, 3, 4, 5, 6]),
        undefined,
        { shape: [2, 3], strides: [3, 1] },
        "CUMSUM3D",
        undefined,
        { size: 1, depth: 1 },
        0, // reduceDim=0 on 2D [ny, nx] means Y axis -> must be remapped to 1
        false
      );

      // Uniform buffer is the last writeBuffer call (binding 2): params.reduceDim is u32 at byte offset 6*4 = 24
      const uniformCall = writeBufSpy.mock.calls.find(
        (call: any[]) => call[2] instanceof ArrayBuffer && call[2].byteLength >= 32
      );
      expect(uniformCall).toBeDefined();
      const u32 = new Uint32Array(uniformCall![2] as ArrayBuffer);
      // Struct Params: [0]=xStride, [1]=yStride, [2]=zStride, [3]=xSize, [4]=ySize, [5]=zSize, [6]=reduceDim, [7]=reverse
      expect(u32[3]).toBe(3); // xSize = nx
      expect(u32[4]).toBe(2); // ySize = ny
      expect(u32[5]).toBe(1); // zSize = 1 (padded)
      expect(u32[6]).toBe(1); // remapped reduceDim: 0 + 1 = 1 (Y axis!)
    });

    it("LinearSlopeReduction computes true valid-only meanX/sumXX (no dimLength/2) and supports reverseAxis", () => {
      const shaders = createShaders("f32", { wgx: 16, wgy: 16, wgz: 1 });
      const src = shaders.LinearSlopeReduction;
      expect(src).not.toContain("f32(dimLength)/2");
      expect(src).not.toContain("dimLength / 2");
      expect(src).toContain("reverseAxis: u32");
      expect(src).toContain("select(f32(i), f32(dimLength - 1u - i), reverseAxis != 0u)");
      expect(src).toContain("let meanX: f32 = sumX / n;");
      expect(src).toContain("sumXX += dx * dx;");
      expect(src).toContain("sumXY += dx * dy;");
      expect(src).toContain("max(1e-12, 1e-9 * scale)");
    });

    it("TwoVarLinearSlope* and Correlation* shaders use scale-relative tolerance (no fixed +1e-4 or epsilon=1e-6)", () => {
      const shaders = createShaders("f16", { wgx: 4, wgy: 4, wgz: 4 });
      for (const name of [
        "TwoVarLinearSlopeReduction",
        "TwoVarLinearSlopeConvolution",
        "CorrelationReduction",
        "CorrelationConvolution",
      ] as const) {
        const src = shaders[name];
        expect(src, `${name} no +1e-4`).not.toContain("+1e-4");
        expect(src, `${name} no fixed epsilon 1e-6`).not.toContain("let epsilon = 1e-6");
        expect(src, `${name} scale-relative tol`).toContain("max(1e-12, 1e-9 * scale)");
      }
    });
  });
});
