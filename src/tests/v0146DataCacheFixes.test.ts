import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import MemoryLRU from "@/lib/MemoryLRU";
import { coarsen3DArray, calculateStrides } from "@/lib/arrayMath";
import { GetCurrentArray, clearCurrentArrayMemo } from "@/lib/helpers";
import { estimateSurfaceLandOceanCoverage } from "@/lib/axisOrientation";
import { performFullReset } from "@/lib/resetState";
import { parseWorkspaceProject, serializeWorkspaceProject } from "@/lib/workspaceProject";
import { UNIT_PRESETS, withSeawaterDensity } from "@/lib/unitConversion";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { useCacheStore } from "@/stores/CacheStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { usePlotStore } from "@/stores/PlotStore";
import { NCFetcher } from "@/data/zarr/dataFetchers";
import { buildBidirectionalOrder, buildPlane2DCacheKey, clearPlane2DCache, getCached2DPlane, setCached2DPlane } from "@/data/zarr/GetArray";
import { NativeNetCDFClient, loadNativeNetCDF } from "@/data/loaders/loadNativeNetCDF";
import { processChunk } from "@/workers/tasks/processChunk";
import { lookupBasinId } from "@/lib/oceanBasins";

describe("v0.14.6 Data Pipeline, Cache, Math & Persistence Fixes", () => {
  beforeEach(() => {
    clearCurrentArrayMemo();
    clearPlane2DCache();
    useCacheStore.getState().cache.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useZarrStore.setState({ ncModule: null, useNC: false });
  });

  describe("1. coarsen3DArray exact output length & zero-shear element alignment", () => {
    it("produces exact floor(dim/factor) counts with zero row shear for dim=8, factor=3", () => {
      // dim % factor = 8 % 3 = 2 > floor(3/2) = 1 (previously wrote 3 elems/row instead of 2!)
      const shape: [number, number, number] = [2, 8, 8];
      const strides = calculateStrides(shape) as [number, number, number];
      const src = new Float16Array(2 * 8 * 8);
      for (let z = 0; z < 2; z++) {
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            src[z * strides[0] + y * strides[1] + x] = z * 100 + y * 10 + x;
          }
        }
      }

      const outZ = Math.floor(2 / 1); // 2
      const outY = Math.floor(8 / 3); // 2
      const outX = Math.floor(8 / 3); // 2
      const expectedLen = outZ * outY * outX; // 8
      const out = coarsen3DArray(src, shape, strides, 3, 1, expectedLen);

      expect(out.length).toBe(expectedLen);
      // Sampled coords: y in {1, 4}, x in {1, 4} (NEVER x=7 or y=7!)
      expect(Array.from(out)).toEqual([
        0 * 100 + 1 * 10 + 1,
        0 * 100 + 1 * 10 + 4,
        0 * 100 + 4 * 10 + 1,
        0 * 100 + 4 * 10 + 4,
        1 * 100 + 1 * 10 + 1,
        1 * 100 + 1 * 10 + 4,
        1 * 100 + 4 * 10 + 1,
        1 * 100 + 4 * 10 + 4,
      ]);
    });

    it("aligns every row cleanly for GEOXYGEN-scale dim=545, factor=3 (545 % 3 = 2 > 1)", () => {
      const dimZ = 1;
      const dimY = 545;
      const dimX = 545;
      const shape: [number, number, number] = [dimZ, dimY, dimX];
      const strides = calculateStrides(shape) as [number, number, number];
      const src = new Float16Array(dimY * dimX);
      // Encode row index directly so any 1-pixel shear immediately corrupts row values
      for (let y = 0; y < dimY; y++) {
        for (let x = 0; x < dimX; x++) {
          src[y * dimX + x] = y;
        }
      }

      const outY = Math.floor(dimY / 3); // 181
      const outX = Math.floor(dimX / 3); // 181
      const out = coarsen3DArray(src, shape, strides, 3, 1, outY * outX);
      expect(out.length).toBe(outY * outX);

      // Every single element in output row oy must equal original row (1 + oy * 3)
      for (let oy = 0; oy < outY; oy++) {
        const expectedRowVal = 1 + oy * 3;
        expect(out[oy * outX]).toBe(expectedRowVal);
        expect(out[oy * outX + outX - 1]).toBe(expectedRowVal);
      }
    });
  });

  describe("2. MemoryLRU pinned-key protection & non-self-eviction", () => {
    it("never evicts pinned keys during set() or resize(), and never self-evicts an oversized entry", () => {
      const lru = new MemoryLRU<string, Uint8Array>({ maxSize: 100 });
      lru.set("meta", new Uint8Array(40));
      lru.pin("meta");
      lru.set("old1", new Uint8Array(40));
      lru.set("old2", new Uint8Array(40));

      // meta (pinned) survives; old1 evicted; old2 kept
      expect(lru.has("meta")).toBe(true);
      expect(lru.has("old1")).toBe(false);
      expect(lru.has("old2")).toBe(true);
      expect(lru.totalSize).toBe(80);

      // Inserting a single oversized entry (250 > maxSize=100) evicts unpinned old2
      // but MUST preserve both pinned "meta" and the just-inserted "giant" itself!
      lru.set("giant", new Uint8Array(250));
      expect(lru.has("meta")).toBe(true);
      expect(lru.has("giant")).toBe(true);
      expect(lru.has("old2")).toBe(false);
      expect(lru.totalSize).toBe(290);

      // resize() respects pinned keys without infinite looping
      lru.setPinnedKeys(["meta"]);
      // giant was unpinned and totalSize (290) > maxSize (100), so setPinnedKeys evicts giant cleanly
      expect(lru.has("meta")).toBe(true);
      expect(lru.has("giant")).toBe(false);
      expect(lru.totalSize).toBe(40);

      // unpinning allows normal eviction
      lru.unpin("meta");
      lru.resize(20);
      expect(lru.has("meta")).toBe(false);
      expect(lru.totalSize).toBe(0);
    });
  });

  describe("3. GetCurrentArray() zero-copy single-chunk fast path & stitched-buffer memo", () => {
    it("returns the exact single-chunk Float32Array reference with zero copy and preserves values > 65504", () => {
      const cache = useCacheStore.getState().cache;
      const f32 = new Float32Array([10.5, 65504, 123456.75, -99999.25, 0, 42]);
      useGlobalStore.setState({
        initStore: "local:gt",
        variable: "dem",
        dataShape: [2, 3],
        strides: [3, 1],
      });
      useZarrStore.setState({
        arraySize: 6,
        currentChunks: { x: [0, 1], y: [0, 1], z: [0, 1] },
        ndSlices: [],
        activeCacheKeys: { "local:gt::dem": "local:gt_dem" },
      });
      cache.set("local:gt_dem_chunk_z0_y0_x0", {
        data: f32,
        shape: [2, 3],
        stride: [3, 1],
        origin: [0, 0, 0],
        sliceStart: [0, 0, 0],
        compressed: false,
        complete: true,
      });

      const arr = GetCurrentArray();
      expect(arr).toBe(f32); // exact reference, zero allocation!
      expect(arr).toBeInstanceOf(Float32Array);
      expect(arr[2]).toBeCloseTo(123456.75, 2);
      expect(arr[3]).toBeCloseTo(-99999.25, 2);
    });

    it("caches stitched multi-chunk buffer across repeat calls and invalidates on chunk replacement or cache clear", () => {
      const cache = useCacheStore.getState().cache;
      useGlobalStore.setState({
        initStore: "local:nc",
        variable: "oxy",
        dataShape: [2, 2, 2],
        strides: [4, 2, 1],
      });
      useZarrStore.setState({
        arraySize: 8,
        currentChunks: { z: [0, 2], y: [0, 1], x: [0, 1] },
        ndSlices: [],
        activeCacheKeys: { "local:nc::oxy": "local:nc_oxy_0-1" },
      });
      cache.set("local:nc_oxy_0-1_chunk_z0_y0_x0", {
        data: new Float16Array([1, 2, 3, 4]),
        shape: [1, 2, 2],
        stride: [4, 2, 1],
        origin: [0, 0, 0],
        sliceStart: [0, 0, 0],
        compressed: false,
        complete: true,
      });
      cache.set("local:nc_oxy_0-1_chunk_z1_y0_x0", {
        data: new Float16Array([5, 6, 7, 8]),
        shape: [1, 2, 2],
        stride: [4, 2, 1],
        origin: [1, 0, 0],
        sliceStart: [0, 0, 0],
        compressed: false,
        complete: true,
      });

      const first = GetCurrentArray();
      const second = GetCurrentArray();
      expect(second).toBe(first); // memo hit: exact same TypedArray reference
      expect(Array.from(first)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      // Replacing chunk 1 invalidates the memo automatically
      cache.set("local:nc_oxy_0-1_chunk_z1_y0_x0", {
        data: new Float16Array([50, 60, 70, 80]),
        shape: [1, 2, 2],
        stride: [4, 2, 1],
        origin: [1, 0, 0],
        sliceStart: [0, 0, 0],
        compressed: false,
        complete: true,
      });
      const third = GetCurrentArray();
      expect(third).not.toBe(first);
      expect(Array.from(third)).toEqual([1, 2, 3, 4, 50, 60, 70, 80]);

      // Clearing cache invalidates the memo (returns fresh NaN-filled array)
      cache.clear();
      const fourth = GetCurrentArray();
      expect(fourth).not.toBe(third);
      expect(Number.isNaN(fourth[0])).toBe(true);
    });
  });

  describe("4. GlobalStore updateTimeSeries/updateDimCoords, dataVersion & gear1ActivePlane", () => {
    it("overwrites stale keys with newer entries and keeps the 10 newest keys", () => {
      useGlobalStore.setState({ timeSeries: {}, dimCoords: {} });
      useGlobalStore.getState().updateTimeSeries({ a: { v: 1 }, b: { v: 2 } });
      useGlobalStore.getState().updateTimeSeries({ a: { v: 99 }, c: { v: 3 } });
      expect(useGlobalStore.getState().timeSeries.a).toEqual({ v: 99 });
      expect(useGlobalStore.getState().timeSeries.b).toEqual({ v: 2 });
      expect(useGlobalStore.getState().timeSeries.c).toEqual({ v: 3 });

      // Adding 10 fresh keys caps total size at 10 while dropping oldest
      const batch: Record<string, Record<string, any>> = {};
      for (let i = 0; i < 10; i++) batch[`k${i}`] = { v: i };
      useGlobalStore.getState().updateTimeSeries(batch);
      expect(Object.keys(useGlobalStore.getState().timeSeries)).toHaveLength(10);
      expect(useGlobalStore.getState().timeSeries.b).toBeUndefined();

      const coord1 = { first: { name: "lat", loc: 10, units: "deg" }, second: { name: "lon", loc: 20, units: "deg" }, plot: { units: "C" } };
      const coord2 = { first: { name: "lat", loc: 45, units: "deg" }, second: { name: "lon", loc: 120, units: "deg" }, plot: { units: "C" } };
      useGlobalStore.getState().updateDimCoords({ p1: coord1 });
      useGlobalStore.getState().updateDimCoords({ p1: coord2 });
      expect(useGlobalStore.getState().dimCoords.p1.first.loc).toBe(45);
    });

    it("bumps dataVersion monotonically and stores/clears gear1ActivePlane", () => {
      const v0 = useGlobalStore.getState().dataVersion;
      useGlobalStore.getState().bumpDataVersion();
      expect(useGlobalStore.getState().dataVersion).toBe(v0 + 1);

      const plane = new Float32Array([1, 2, 3, 4]);
      useGlobalStore.getState().setGear1ActivePlane({
        key: "s1|OXY|0|12|0|0-2|0-2",
        data: plane,
        ny: 2,
        nx: 2,
        zIndex: 0,
      });
      expect(useGlobalStore.getState().gear1ActivePlane?.data).toBe(plane);
      expect(useGlobalStore.getState().gear1ActivePlane?.zIndex).toBe(0);

      useGlobalStore.getState().setGear1ActivePlane(null);
      expect(useGlobalStore.getState().gear1ActivePlane).toBeNull();
    });
  });

  describe("5. NCFetcher 4D virtual Z-axis chunking (<=64 MB slabs + native chunk snapping)", () => {
    it("chunks 4D [12, 100, 720, 1440] along Z into <=16M-elem (~64 MB float32) slabs and snaps to varInfo.chunks[zAxis]", async () => {
      // Without explicit native Z chunks: plane = 720*1440 = 1,036,800 -> floor(16,000,000 / 1,036,800) = 15
      useZarrStore.setState({
        ncModule: {
          isNative: true,
          getVariableInfo: async () => ({
            shape: [12, 100, 720, 1440],
            dtype: "float32",
            attributes: {},
          }),
        },
      });
      const metaUnsnapped = await NCFetcher().getMetadata("thetao");
      expect(metaUnsnapped.chunkShape).toEqual([1, 15, 720, 1440]);
      const slabElems = metaUnsnapped.chunkShape.reduce((a: number, b: number) => a * b, 1);
      expect(slabElems).toBeLessThanOrEqual(16_000_000);
      expect(slabElems * 4).toBeLessThanOrEqual(64_000_000);

      // With native HDF5 chunks [1, 4, 720, 1440]: snaps slab depth 15 -> 12 (multiple of 4)
      useZarrStore.setState({
        ncModule: {
          isNative: true,
          getVariableInfo: async () => ({
            shape: [12, 100, 720, 1440],
            chunks: [1, 4, 720, 1440],
            dtype: "float32",
            attributes: {},
          }),
        },
      });
      const metaSnapped = await NCFetcher().getMetadata("thetao");
      expect(metaSnapped.chunkShape).toEqual([1, 12, 720, 1440]);
      expect(metaSnapped.chunkShape[1] % 4).toBe(0);
      expect(metaSnapped.chunkShape.reduce((a: number, b: number) => a * b, 1) * 4).toBeLessThanOrEqual(64_000_000);
    });
  });

  describe("6. workspaceProject unitDensityRef roundtrip & resetState preserving originalScalingFactor", () => {
    it("round-trips unitDensityRef cleanly and reconstructs exact seawater density scale via withSeawaterDensity", () => {
      const basePreset = UNIT_PRESETS.find((u) => u.id === "molm3_to_umolkg")!;
      const customDensityConv = withSeawaterDensity(basePreset, 1027.5);
      const raw = serializeWorkspaceProject({
        filePaths: ["E:/o2.nc"],
        variable: "o2",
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
        unitConversionId: customDensityConv.id,
        unitDensityRef: customDensityConv.densityRef,
      });

      const parsed = parseWorkspaceProject(raw);
      expect(parsed.unitConversionId).toBe("molm3_to_umolkg");
      expect(parsed.unitDensityRef).toBe(1027.5);

      const rebuilt = withSeawaterDensity(basePreset, parsed.unitDensityRef!);
      expect(rebuilt.densityRef).toBe(1027.5);
      expect(rebuilt.scale).toBeCloseTo(1e6 / 1027.5, 6);

      // Out-of-bounds density is rejected safely
      const badDensity = parseWorkspaceProject(
        JSON.stringify({ format: "browzarr-project", filePaths: [], unitDensityRef: 50 })
      );
      expect(badDensity.unitDensityRef).toBeUndefined();
    });

    it("performFullReset preserves AnalysisStore.originalScalingFactor while dataset stays loaded", () => {
      useGlobalStore.setState({
        variable: "fgco2",
        dataShape: [12, 18, 36],
        dimNames: ["time", "lat", "lon"],
        dimUnits: ["months since 2000-01-01", "degrees_north", "degrees_east"],
        dimArrays: [
          Array.from({ length: 12 }, (_, i) => i),
          Array.from({ length: 18 }, (_, i) => -85 + i * 10),
          Array.from({ length: 36 }, (_, i) => -175 + i * 10),
        ],
        zMeta: [{ name: "fgco2", shape: [12, 18, 36] }],
      });
      useAnalysisStore.setState({
        analysisMode: true,
        originalScalingFactor: -7,
        valueScalesOrig: { minVal: -1, maxVal: 1 },
      });

      performFullReset();

      expect(useAnalysisStore.getState().analysisMode).toBe(false);
      expect(useAnalysisStore.getState().valueScalesOrig).toBeNull();
      expect(useAnalysisStore.getState().originalScalingFactor).toBe(-7);
    });
  });

  describe("7. NativeNetCDFClient priority header, slice_batch, binary export & open failure safety", () => {
    const origFetch = globalThis.fetch;

    afterEach(() => {
      globalThis.fetch = origFetch;
    });

    it("sends X-Priority header on getSliceBinary and unpacks X-Batch-Meta + Float32Array subviews on getSliceBatchBinary", async () => {
      const seenHeaders: Record<string, string>[] = [];
      const batchPayload = new Float32Array([1, 2, 3, 4, 10, 20, 30, 40]);
      globalThis.fetch = vi.fn(async (url: any, init: any) => {
        seenHeaders.push(init?.headers ?? {});
        if (String(url) === "/api/nc/slice") {
          return new Response(new Float32Array([7, 8]).buffer, {
            status: 200,
            headers: { "X-Dtype": "float32" },
          });
        }
        if (String(url) === "/api/nc/slice_batch") {
          return new Response(batchPayload.buffer.slice(0), {
            status: 200,
            headers: {
              "Content-Type": "application/octet-stream",
              "X-Batch-Meta": JSON.stringify([
                { byteOffset: 0, byteLength: 16, shape: [2, 2], min: 1, max: 4, nanCount: 0 },
                { byteOffset: 16, byteLength: 16, shape: [2, 2], min: 10, max: 40, nanCount: 0 },
              ]),
            },
          });
        }
        return new Response("not found", { status: 404 });
      }) as any;

      const client = new NativeNetCDFClient(
        { ok: true, sessionId: "s-prio", path: "E:/a.nc", fileName: "a.nc", variables: {}, globalAttributes: {}, fullMetadata: [] },
        "tok"
      );

      await client.getSliceBinary("OXY", [0, 0, 0], [1, 1, 2], { priority: "background" });
      expect(seenHeaders[0]["X-Priority"]).toBe("background");

      const batchRes = await client.getSliceBatchBinary(
        "OXY",
        [
          { start: [0, 0, 0, 0], count: [1, 1, 2, 2] },
          { start: [1, 0, 0, 0], count: [1, 1, 2, 2] },
        ],
        { priority: "background" }
      );
      expect(seenHeaders[1]["X-Priority"]).toBe("background");
      expect(batchRes).toHaveLength(2);
      expect(Array.from(batchRes[0].data!)).toEqual([1, 2, 3, 4]);
      expect(Array.from(batchRes[1].data!)).toEqual([10, 20, 30, 40]);
    });

    it("sends raw binary + X-Export-Meta on exportDerivedNetCDF and falls back to JSON on HTTP 415", async () => {
      let binaryReceived = false;
      let decodedMeta: any = null;
      let rawBytesLen = 0;

      globalThis.fetch = vi.fn(async (url: any, init: any) => {
        if (String(url) === "/api/nc/export_nc" && init?.headers?.["Content-Type"] === "application/octet-stream") {
          binaryReceived = true;
          decodedMeta = JSON.parse(decodeURIComponent(init.headers["X-Export-Meta"]));
          rawBytesLen = (init.body as Uint8Array).byteLength;
          return new Response(
            JSON.stringify({ ok: true, outPath: decodedMeta.outPath, bytesWritten: 64, shape: decodedMeta.shape, variable: decodedMeta.variable, hasSigMask: true }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ ok: false, error: "unexpected" }), { status: 400 });
      }) as any;

      const client = new NativeNetCDFClient(
        { ok: true, sessionId: "s-exp", path: "E:/a.nc", fileName: "a.nc", variables: {}, globalAttributes: {}, fullMetadata: [] },
        "tok"
      );
      const out = await client.exportDerivedNetCDF({
        variable: "OXY",
        outPath: "E:/out.nc",
        data: new Float32Array([1, 2, 3, 4]),
        sigMask: new Uint8Array([1, 0, 1, 0]),
        shape: [2, 2],
        operation: "trend",
      });
      expect(binaryReceived).toBe(true);
      expect(decodedMeta.dataBytes).toBe(16);
      expect(decodedMeta.sigBytes).toBe(4);
      expect(rawBytesLen).toBe(20);
      expect(out.hasSigMask).toBe(true);

      // Verify graceful JSON fallback if older backend returns 415
      let fellBackToJson = false;
      globalThis.fetch = vi.fn(async (url: any, init: any) => {
        if (init?.headers?.["Content-Type"] === "application/octet-stream") {
          return new Response("Unsupported Media Type", { status: 415 });
        }
        if (String(url) === "/api/nc/export_derived_nc") {
          fellBackToJson = true;
          const body = JSON.parse(String(init.body));
          return new Response(
            JSON.stringify({ ok: true, outPath: body.outPath, bytesWritten: 32, shape: body.shape, variable: body.variable, hasSigMask: false }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("not found", { status: 404 });
      }) as any;

      const fallbackOut = await client.exportDerivedNetCDF({
        variable: "OXY",
        outPath: "E:/out_legacy.nc",
        data: new Float32Array([1, 2, 3, 4]),
        shape: [2, 2],
        operation: "mean",
      });
      expect(fellBackToJson).toBe(true);
      expect(fallbackOut.outPath).toBe("E:/out_legacy.nc");
    });

    it("clears stale prevClient from ZarrStore if /api/nc/open fails after replaceSessionId was sent", async () => {
      const prevClient = new NativeNetCDFClient(
        { ok: true, sessionId: "old-sid", path: "E:/old.nc", fileName: "old.nc", variables: {}, globalAttributes: {}, fullMetadata: [] },
        "tok"
      );
      useZarrStore.setState({ ncModule: prevClient, useNC: true });
      usePlotStore.setState({ activeFilePaths: ["E:/old.nc"] });

      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify({ ok: false, error: "File not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        })
      ) as any;

      const ok = await loadNativeNetCDF("E:/missing.nc", "tok");
      expect(ok).toBe(false);
      expect(useZarrStore.getState().ncModule).toBeNull();
      expect(prevClient.isClosed()).toBe(true);
      expect(useGlobalStore.getState().status).toContain("File not found");
    });
  });

  describe("8. Bidirectional playhead ordering, processChunk in-place masking, coverage memo & static wiring", () => {
    it("generates playhead-centered bidirectional priority order (+1,+2,+3,-1,-2,+4...)", () => {
      expect(buildBidirectionalOrder(10, 100, 1, 8, false)).toEqual([11, 12, 13, 9, 8, 14, 15, 16]);
      expect(buildBidirectionalOrder(10, 100, -1, 8, false)).toEqual([9, 8, 7, 11, 12, 6, 5, 4]);
      expect(buildBidirectionalOrder(0, 5, 1, 5, true)).toEqual([0, 1, 2, 3, 4]);

      const key = buildPlane2DCacheKey({
        sessionId: "s1",
        varPath: "OXY",
        zIdx: 3,
        tIdx: 11,
        coarsen: false,
        ySlice: [0, 2],
        xSlice: [0, 2],
      });
      setCached2DPlane(key, new Float32Array([1, 2, 3, 4]));
      expect(Array.from(getCached2DPlane(key)!)).toEqual([1, 2, 3, 4]);
    });

    it("masks fillValue in-place on owned Float32Array in processChunk without allocating a duplicate copy", async () => {
      const f32 = new Float32Array([10, -999, 20, -999]);
      const out = await processChunk({
        raw: { data: f32, shape: [2, 2], stride: [2, 1] },
        fillValue: -999,
        scalingFactor: undefined,
        coarsen: false,
        compress: false,
        hasZ: false,
        kernelInfo: { kernelSize: 1, kernelDepth: 1 },
        indices: { zIndexInRaw: -1, yIndexInRaw: 0, xIndexInRaw: 1 },
      });
      expect(Number.isNaN(f32[1])).toBe(true); // mutated in-place
      expect(out.range).toEqual({ min: 10, max: 20 });
      expect(Number.isNaN((out.chunkF16 as Float16Array)[1])).toBe(true);
    });

    it("memoizes estimateSurfaceLandOceanCoverage cleanly while respecting option changes", () => {
      const ny = 20;
      const nx = 40;
      const latArr = Array.from({ length: ny }, (_, j) => -80 + (j * 160) / (ny - 1));
      const lonArr = Array.from({ length: nx }, (_, i) => -175 + (i * 350) / (nx - 1));
      const data = new Float32Array(ny * nx);
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          data[j * nx + i] = lookupBasinId(lonArr[i], latArr[j]) !== 0 ? 150 : -9999;
        }
      }
      const r1 = estimateSurfaceLandOceanCoverage(data, [1, ny, nx], latArr, lonArr);
      const r2 = estimateSurfaceLandOceanCoverage(data, [1, ny, nx], latArr, lonArr);
      const rMasked = estimateSurfaceLandOceanCoverage(data, [1, ny, nx], latArr, lonArr, { fillValue: -9999 });
      expect(r1).toEqual(r2);
      expect(r1.landValidRatio).toBe(1);
      expect(rMasked.landValidRatio).toBe(0);
      expect(rMasked.oceanValidRatio).toBe(1);
    });

    it("verifies StoreInitializer, useDataFetcher, and LayerBar persistence & cleanup wiring", () => {
      const siSrc = fs.readFileSync(path.resolve(__dirname, "../components/layout/StoreInitializer.tsx"), "utf8");
      const dfSrc = fs.readFileSync(path.resolve(__dirname, "../hooks/useDataFetcher.tsx"), "utf8");
      const lbSrc = fs.readFileSync(path.resolve(__dirname, "../components/elements/LayerBar.tsx"), "utf8");

      // Cold-start .bzproj waits for initPersistedPrefs()
      expect(siSrc).toMatch(/const applyProject = async \(raw: string\) => \{\s*await initPersistedPrefs\(\);/);
      expect(siSrc).toContain("unitDensityRef");

      // .bzproj useF16Textures applied BEFORE createDataTexture() and 2D derivedField does NOT force isFlat=true
      const f16Idx = dfSrc.indexOf("pendingProjectRestore.useF16Textures");
      const cdtIdx = dfSrc.indexOf("createDataTexture();");
      expect(f16Idx).toBeGreaterThan(-1);
      expect(f16Idx).toBeLessThan(cdtIdx);
      expect(dfSrc).not.toContain("if (is2DField) setIsFlat(true)");
      expect(dfSrc).toContain("withSeawaterDensity");
      expect(dfSrc).toContain("bumpDataVersion()");
      expect(dfSrc).toContain("setGear1ActivePlane");
      expect(dfSrc).toContain("setPinnedKeys");

      // LayerBar clears playbackStatus on preload cleanup and sets isSilentFetching atomically
      expect(lbSrc).toContain("preload2DPlaneSeries");
      expect(lbSrc).toContain("isSilentFetching: true");
      expect(lbSrc).toMatch(/controller\.abort\(\);\s*usePlotStore\.getState\(\)\.setPlaybackStatus\(null\);/);
    });
  });
});
