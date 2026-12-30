import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import MemoryLRU from "@/lib/MemoryLRU";
import { pickDefaultCacheBytes, useCacheStore } from "@/stores/CacheStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useZarrStore } from "@/stores/ZarrStore";
import {
  buildUint8DecodeLut,
  createVolumeTextureDecoder,
} from "@/lib/volumeFastDecode";
import { buildGreatCirclePath, sampleTransect3D, sampleTransect3DFn } from "@/lib/transect";
import { subsampleVolumeForIsosurface } from "@/lib/isosurface";
import {
  buildBidirectionalOrder,
  buildVolumeFrameCacheKey,
  clearPlane2DCache,
  clearVolumeFrameCache,
  fetchVolumeFrameCached,
  formatSelectionKeyPart,
  pickDefaultPlane2DCacheBytes,
  pickDefaultVolumeFrameCacheBytes,
  preload2DPlaneSeries,
  preloadMultiFileSeries,
  prefetchMultiFileSlice,
  shouldRecenterPreloadAnchor,
  startPersistentVolumePreloader,
  type PreloadSeriesProgress,
} from "@/data/zarr/GetArray";

describe("Multi-file preload & playback stability (anti-reload regressions)", () => {
  beforeEach(() => {
    clearPlane2DCache();
    clearVolumeFrameCache();
    useCacheStore.getState().cache.clear();
    useCacheStore.getState().setMaxSize(512 * 1024 * 1024);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useZarrStore.setState({ ncModule: null, useNC: false, isSilentFetching: false });
  });

  it("canonicalizes scalar and single-step range selection keys identically", () => {
    expect(formatSelectionKeyPart(0)).toBe("0-1");
    expect(formatSelectionKeyPart([0, 1])).toBe("0-1");
    expect(formatSelectionKeyPart(17)).toBe("17-18");
    expect(formatSelectionKeyPart([17, 18])).toBe("17-18");
    expect(formatSelectionKeyPart([0, 176])).toBe("0-176");
  });

  it("MemoryLRU.peek inspects without altering LRU eviction order", () => {
    const lru = new MemoryLRU<string, Uint8Array>({ maxSize: 20 });
    lru.set("a", new Uint8Array(10));
    lru.set("b", new Uint8Array(10));
    // Peeking 'a' must NOT bump 'a' ahead of 'b'
    expect(lru.peek("a")?.byteLength).toBe(10);
    lru.set("c", new Uint8Array(10));
    expect(lru.has("a")).toBe(false);
    expect(lru.has("b")).toBe(true);
    expect(lru.has("c")).toBe(true);
  });

  it("scales lean hot-frame L1 RAM budgets alongside Disk L2 and fits 774x 2D planes on 32 GB", () => {
    const MB = 1024 * 1024;
    expect(pickDefaultCacheBytes(8)).toBe(512 * MB);
    expect(pickDefaultCacheBytes(12)).toBe(768 * MB);
    expect(pickDefaultCacheBytes(16)).toBe(1280 * MB);
    expect(pickDefaultCacheBytes(32)).toBe(1536 * MB);
    // Lean 1536 MB Electron L1 holds ~9 hot 138 MB 3D frames in RAM while NVMe Disk L2 holds 20-50 GB
    const hotFrames = Math.floor((pickDefaultCacheBytes(32) * 0.88) / (176 * 545 * 720 * 2));
    expect(hotFrames).toBeGreaterThanOrEqual(9);

    expect(pickDefaultPlane2DCacheBytes(8)).toBe(256 * MB);
    expect(pickDefaultPlane2DCacheBytes(16)).toBe(768 * MB);
    expect(pickDefaultPlane2DCacheBytes(32)).toBe(1344 * MB);
    // 90% of 1344 MB = 1209.6 MB -> fits >= 770 months of 545x720 Float32 planes!
    const planes774 = Math.floor((pickDefaultPlane2DCacheBytes(32) * 0.9) / (545 * 720 * 4));
    expect(planes774).toBeGreaterThanOrEqual(770);
  });

  it("shouldRecenterPreloadAnchor NEVER restarts when uncapped & complete, and avoids spurious restarts in sliding window", () => {
    // 1. Uncapped & complete (e.g. 30/30 cached): NEVER restart on play, scrub, or loop wrap
    for (const step of [0, 1, 4, 15, 29]) {
      expect(
        shouldRecenterPreloadAnchor({
          clamped: step,
          anchor: 0,
          length: 30,
          target: 30,
          capped: false,
          complete: true,
          stopPlayback: false,
        })
      ).toBe(false);
      expect(
        shouldRecenterPreloadAnchor({
          clamped: step,
          anchor: 0,
          length: 30,
          target: 30,
          capped: false,
          complete: true,
          stopPlayback: true,
        })
      ).toBe(false);
    }

    // 2. Uncapped & still loading: never interrupt during playback; only recenter on large manual jump (>4)
    expect(
      shouldRecenterPreloadAnchor({
        clamped: 10,
        anchor: 0,
        length: 30,
        target: 30,
        capped: false,
        complete: false,
        stopPlayback: false,
      })
    ).toBe(false);
    expect(
      shouldRecenterPreloadAnchor({
        clamped: 3,
        anchor: 0,
        length: 30,
        target: 30,
        capped: false,
        complete: false,
        stopPlayback: true,
      })
    ).toBe(false);
    expect(
      shouldRecenterPreloadAnchor({
        clamped: 18,
        anchor: 0,
        length: 30,
        target: 30,
        capped: false,
        complete: false,
        stopPlayback: true,
      })
    ).toBe(true);

    // 3. Capped sliding window (target=20 of 774):
    //    - Manual steps within inner radius (floor(20*0.35)=7) do NOT restart
    //    - Playback does NOT trigger at distAhead=0 or < 9, triggers smoothly at >= 9
    expect(
      shouldRecenterPreloadAnchor({
        clamped: 5,
        anchor: 0,
        length: 774,
        target: 20,
        capped: true,
        complete: true,
        stopPlayback: true,
      })
    ).toBe(false);
    expect(
      shouldRecenterPreloadAnchor({
        clamped: 25,
        anchor: 0,
        length: 774,
        target: 20,
        capped: true,
        complete: true,
        stopPlayback: true,
      })
    ).toBe(true);
    expect(
      shouldRecenterPreloadAnchor({
        clamped: 0,
        anchor: 0,
        length: 774,
        target: 20,
        capped: true,
        complete: true,
        stopPlayback: false,
      })
    ).toBe(false);
    expect(
      shouldRecenterPreloadAnchor({
        clamped: 8,
        anchor: 0,
        length: 774,
        target: 20,
        capped: true,
        complete: true,
        stopPlayback: false,
      })
    ).toBe(false);
    expect(
      shouldRecenterPreloadAnchor({
        clamped: 9,
        anchor: 0,
        length: 774,
        target: 20,
        capped: true,
        complete: true,
        stopPlayback: false,
      })
    ).toBe(true);
  });

  it("buildBidirectionalOrder supports forwardBias for capped playback windows", () => {
    const balanced = buildBidirectionalOrder(10, 50, 1, 10, true, false);
    const fwdBiased = buildBidirectionalOrder(10, 50, 1, 10, true, true);
    expect(balanced.slice(0, 6)).toEqual([10, 11, 12, 13, 9, 8]);
    expect(fwdBiased.slice(0, 8)).toEqual([10, 11, 12, 13, 14, 15, 16, 9]);
  });

  it("preloadMultiFileSeries pre-scans CacheStore so cached frames NEVER reset progress to 0 or re-fetch", async () => {
    const storeTag = "local:sess1:test.nc";
    const varName = "OXY";
    const shape = [4, 2, 2, 2]; // [time=4, depth=2, lat=2, lon=2]
    const getSlicedMock = vi.fn().mockRejectedValue(new Error("Should not fetch already-cached frames"));
    const mockClient = {
      isNative: true,
      getSessionId: () => "sess1",
      getVariableInfo: vi.fn().mockResolvedValue({
        shape,
        chunks: [1, 2, 2, 2],
        attributes: {},
        dtype: "float32",
      }),
      getSlicedVariableArray: getSlicedMock,
    };

    useGlobalStore.setState({ initStore: storeTag, variable: varName, idx4D: 0 });
    useZarrStore.setState({
      useNC: true,
      ncModule: mockClient,
      compress: false,
      coarsen: false,
      kernelSize: 2,
      kernelDepth: 2,
      axisMapping: { z: 1, y: 2, x: 3 },
      ndSlices: [
        [0, 1],
        [0, 2],
        [0, 2],
        [0, 2],
      ],
      isSilentFetching: false,
    });

    // Seed all 4 timesteps into CacheStore using canonical key format `t-(t+1)_P_P_P`
    const cache = useCacheStore.getState().cache;
    for (let t = 0; t < 4; t++) {
      cache.set(`${storeTag}_${varName}_${t}-${t + 1}_P_P_P_chunk_z0_y0_x0`, {
        data: new Float16Array(8),
        shape: [2, 2, 2],
        stride: [4, 2, 1],
        scaling: 0,
        compressed: false,
        coarsened: false,
        kernel: { kernelDepth: undefined, kernelSize: undefined },
        origin: [0, 0, 0],
        sliceStart: [0, 0, 0],
        complete: true,
        range: { min: 1, max: 10 },
      });
    }

    const events: PreloadSeriesProgress[] = [];
    const res = await preloadMultiFileSeries(0, 0, 4, {
      onProgress: (p) => events.push(p),
    });

    expect(getSlicedMock).not.toHaveBeenCalled();
    expect(events.length).toBe(1);
    expect(events[0]).toEqual({ done: 4, target: 4, total: 4, complete: true, capped: false });
    expect(res.complete).toBe(true);
    expect(res.done).toBe(4);
  });

  it("preloadMultiFileSeries does NOT mark skipped/failed frames as complete", async () => {
    const storeTag = "local:sess2:test.nc";
    const varName = "OXY";
    const shape = [3, 2, 2, 2];
    const mockClient = {
      isNative: true,
      getSessionId: () => "sess2",
      getVariableInfo: vi.fn().mockResolvedValue({
        shape,
        chunks: [1, 2, 2, 2],
        attributes: {},
        dtype: "float32",
      }),
      getSlicedVariableArray: vi.fn().mockRejectedValue(new Error("Transient disk error")),
    };

    useGlobalStore.setState({ initStore: storeTag, variable: varName, idx4D: 0 });
    useZarrStore.setState({
      useNC: true,
      ncModule: mockClient,
      compress: false,
      coarsen: false,
      kernelSize: 2,
      kernelDepth: 2,
      axisMapping: { z: 1, y: 2, x: 3 },
      ndSlices: [],
      isSilentFetching: false,
    });

    // Only frame 0 cached; frames 1 and 2 fail
    useCacheStore.getState().cache.set(`${storeTag}_${varName}_0-1_P_P_P_chunk_z0_y0_x0`, {
      data: new Float16Array(8),
      shape: [2, 2, 2],
      stride: [4, 2, 1],
      scaling: 0,
      compressed: false,
      coarsened: false,
      kernel: { kernelDepth: undefined, kernelSize: undefined },
      origin: [0, 0, 0],
      sliceStart: [0, 0, 0],
      complete: true,
      range: { min: 1, max: 10 },
    });

    const events: PreloadSeriesProgress[] = [];
    const res = await preloadMultiFileSeries(0, 0, 3, {
      onProgress: (p) => events.push(p),
    });

    // First progress starts at 1 (already cached frame 0), NOT 0!
    expect(events[0].done).toBe(1);
    // Failed frames 1 and 2 must NOT inflate done or produce fake complete=true
    expect(res.done).toBe(1);
    expect(res.complete).toBe(false);
  });

  it("preload2DPlaneSeries does NOT count failed batch items as cached", async () => {
    const storeTag = "local:sess3:test.nc";
    const varName = "OXY";
    const mockClient = {
      isNative: true,
      getSessionId: () => "sess3",
      getVariableInfo: vi.fn().mockResolvedValue({
        shape: [3, 4, 2, 2],
        chunks: [1, 4, 2, 2],
        attributes: {},
        dtype: "float32",
      }),
      getSliceBatchBinary: vi.fn().mockResolvedValue([
        { data: new Float32Array([1, 2, 3, 4]), shape: [1, 1, 2, 2] },
        { data: null, shape: [], error: "transient error" },
        { data: new Float32Array([5, 6, 7, 8]), shape: [1, 1, 2, 2] },
      ]),
    };

    useGlobalStore.setState({ initStore: storeTag, variable: varName, idx4D: 0 });
    useZarrStore.setState({
      useNC: true,
      ncModule: mockClient,
      coarsen: false,
      axisMapping: { z: 1, y: 2, x: 3 },
      ndSlices: [
        [0, 1],
        [0, 4],
        [0, 2],
        [0, 2],
      ],
      isSilentFetching: false,
    });

    const res = await preload2DPlaneSeries(0, 0, 0, 3);
    expect(res.done).toBe(2);
    expect(res.target).toBe(3);
    expect(res.complete).toBe(false);
  });

  it("prefetchMultiFileSlice shares in-flight promises instead of returning premature fake cached", async () => {
    const storeTag = "local:sess4:test.nc";
    const varName = "OXY";
    let rejectFetch!: (e: Error) => void;
    const deferred = new Promise<never>((_res, rej) => {
      rejectFetch = rej;
    });
    const getSlicedMock = vi.fn().mockReturnValue(deferred);
    const mockClient = {
      isNative: true,
      getSessionId: () => "sess4",
      getVariableInfo: vi.fn().mockResolvedValue({
        shape: [3, 2, 2, 2],
        chunks: [1, 2, 2, 2],
        attributes: {},
        dtype: "float32",
      }),
      getSlicedVariableArray: getSlicedMock,
    };

    useGlobalStore.setState({ initStore: storeTag, variable: varName, idx4D: 0 });
    useZarrStore.setState({
      useNC: true,
      ncModule: mockClient,
      compress: false,
      coarsen: false,
      kernelSize: 2,
      kernelDepth: 2,
      axisMapping: { z: 1, y: 2, x: 3 },
      ndSlices: [],
      isSilentFetching: false,
    });

    const p1 = prefetchMultiFileSlice(0, 1);
    const p2 = prefetchMultiFileSlice(0, 1);
    // Let microtasks flush so both enter prefetchMultiFileSlice
    await Promise.resolve();
    await Promise.resolve();
    rejectFetch(new Error("boom"));
    const [r1, r2] = await Promise.all([p1, p2]);
    // Both must observe the real outcome ("skipped"), NOT premature fake "cached", and fetch only once!
    expect(getSlicedMock).toHaveBeenCalledTimes(1);
    expect(r1).toBe("skipped");
    expect(r2).toBe("skipped");
  });

  it("verifies LayerBar, useDataFetcher, FlatMap, and Sphere wiring against anti-reload regressions", () => {
    const lbSrc = fs.readFileSync(path.resolve(__dirname, "../components/elements/LayerBar.tsx"), "utf8");
    const dfSrc = fs.readFileSync(path.resolve(__dirname, "../hooks/useDataFetcher.tsx"), "utf8");
    const fmSrc = fs.readFileSync(path.resolve(__dirname, "../components/plots/FlatMap.tsx"), "utf8");
    const spSrc = fs.readFileSync(path.resolve(__dirname, "../components/plots/Sphere.tsx"), "utf8");

    // LayerBar unifies prefetching: no untracked playback prefetchMultiFileSlice and guards monolithic prefetchSlices
    expect(lbSrc).not.toContain("prefetchMultiFileSlice(");
    expect(lbSrc).toContain("handledByMainPreloader");
    expect(lbSrc).toContain("shouldRecenterPreloadAnchor");
    expect(lbSrc).toContain("total: p.target");

    // useDataFetcher allows Gear-1 on manual Flat/Sphere stepping and does NOT trigger 3D reload on Pause
    expect(dfSrc).not.toContain("psCur.playingCollapsedDim !== null &&\n                    (psCur.plotType === 'flat'");
    expect(dfSrc).not.toContain("if (playingCollapsedDim === null || plotType === 'volume')");
    expect(dfSrc).toContain("forceFullCubeRef");

    // Hover probes validate gear1ActivePlane depth alignment
    expect(fmSrc).toContain("gear1ActivePlane.zIndex === zOffset");
    expect(spSrc).toContain("gear1ActivePlane.zIndex === zSample");

    // Disk L2 Cache modal & desktop IPC wiring
    const dcSrc = fs.readFileSync(path.resolve(__dirname, "../components/elements/DiskCacheModal.tsx"), "utf8");
    const mainSrc = fs.readFileSync(path.resolve(__dirname, "../../desktop/main.js"), "utf8");
    const preloadSrc = fs.readFileSync(path.resolve(__dirname, "../../desktop/preload.js"), "utf8");
    expect(dcSrc).toContain("/api/nc/disk_cache/status");
    expect(dcSrc).toContain("/api/nc/disk_cache/config");
    expect(dcSrc).toContain("/api/nc/disk_cache/clear");
    expect(mainSrc).toContain("PELAGIC_DISK_CACHE_DIR");
    expect(mainSrc).toContain("pelagic:pick-cache-dir");
    expect(mainSrc).toContain("pelagic:open-cache-dir");
    expect(preloadSrc).toContain("pickCacheDir");
    expect(preloadSrc).toContain("openCacheDir");

    // Persistent Volume preloader + DataCube/uniformUpdater zero-stitch-per-frame wiring
    expect(lbSrc).toContain("startPersistentVolumePreloader");
    expect(lbSrc).toContain("volumePreloaderRef");
    // Volume + CrossSection / Isosurface MUST stay on Gear-1.5 fast path (never fall back to 10-frame CacheStore!)
    const volFastBlock = lbSrc.slice(lbSrc.indexOf("const is4DVolumeFastPreload"), lbSrc.indexOf("useEffect", lbSrc.indexOf("const is4DVolumeFastPreload")));
    expect(volFastBlock).not.toContain("!showCrossSection");
    expect(volFastBlock).not.toContain("!showIsoSurface");
    expect(dfSrc).toContain("volumeFastFrameRef");
    expect(dfSrc).toContain("setVolumeFastFrameActive");
    expect(dfSrc).toContain("fetchVolumeFrameCached");
    expect(dfSrc).toContain("seedCurrentVolumeFrameCache");
    const dfFastBlock = dfSrc.slice(dfSrc.indexOf("const canFastVolumeTexPath"), dfSrc.indexOf("if (canFastVolumeTexPath)"));
    expect(dfFastBlock).not.toContain("!psCur.showCrossSection");
    expect(dfFastBlock).not.toContain("!psCur.showIsoSurface");
    const cubeSrc = fs.readFileSync(path.resolve(__dirname, "../components/plots/DataCube.tsx"), "utf8");
    const uuSrc = fs.readFileSync(path.resolve(__dirname, "../gpu/tsl/utils/uniformUpdater.tsx"), "utf8");
    expect(cubeSrc).not.toContain("dataVersion: s.dataVersion");
    expect(uuSrc).not.toContain("dataVersion: s.dataVersion");
  });

  it("decodes Gear-1.5 Uint8/Float16 GPU textures accurately for live CrossSection, Transect & Isosurface", () => {
    const lut = buildUint8DecodeLut(10, 410);
    expect(lut[0]).toBeCloseTo(10, 5);
    expect(lut[127]).toBeCloseTo(210, 4);
    expect(lut[254]).toBeCloseTo(410, 5);
    expect(Number.isNaN(lut[255])).toBe(true);

    const u8 = new Uint8Array([0, 127, 254, 255, 64, 190, 10, 200]);
    const dec = createVolumeTextureDecoder(u8, false, 10, 410);
    expect(dec.length).toBe(8);
    expect(dec.at(0)).toBeCloseTo(10, 4);
    expect(dec.at(2)).toBeCloseTo(410, 4);
    expect(Number.isNaN(dec.at(3))).toBe(true);

    // Verify sampleTransect3DFn matches sampleTransect3D bit-for-bit on decoded values
    const floats = Float32Array.from({ length: u8.length }, (_, i) => dec.at(i));
    const pathPts = buildGreatCirclePath({ lon: 0, lat: 0 }, { lon: 10, lat: 10 }, 5);
    const refT = sampleTransect3D(floats, 2, 2, 2, [0, 10], [0, 10], pathPts, 1, false);
    const fastT = sampleTransect3DFn(dec.at, 2, 2, 2, [0, 10], [0, 10], pathPts, 1, false);
    expect(fastT.length).toBe(refT.length);
    for (let i = 0; i < refT.length; i++) {
      if (Number.isNaN(refT[i])) expect(Number.isNaN(fastT[i])).toBe(true);
      else expect(fastT[i]).toBeCloseTo(refT[i], 5);
    }

    // Verify subsampleVolumeForIsosurface with voxelAt matches float array directly
    const refIso = subsampleVolumeForIsosurface(floats, [2, 2, 2], 56);
    const fastIso = subsampleVolumeForIsosurface(u8, [2, 2, 2], 56, { voxelAt: dec.at });
    expect(fastIso?.grid.length).toBe(refIso?.grid.length);
    for (let i = 0; i < (refIso?.grid.length ?? 0); i++) {
      if (Number.isNaN(refIso!.grid[i])) expect(Number.isNaN(fastIso!.grid[i])).toBe(true);
      else expect(fastIso!.grid[i]).toBeCloseTo(refIso!.grid[i], 5);
    }
  });

  it("allocates adaptive volumeFrameCache budgets fitting >=44 full-res 3D cubes on 32 GB RAM and isolates keys accurately", () => {
    const MB = 1024 * 1024;
    expect(pickDefaultVolumeFrameCacheBytes(8)).toBe(512 * MB);
    expect(pickDefaultVolumeFrameCacheBytes(12)).toBe(896 * MB);
    expect(pickDefaultVolumeFrameCacheBytes(16)).toBe(1536 * MB);
    expect(pickDefaultVolumeFrameCacheBytes(24)).toBe(2304 * MB);
    expect(pickDefaultVolumeFrameCacheBytes(32)).toBe(3200 * MB);

    // 92% of 3200 MiB fits >= 44 frames of 176x545x720 Uint8 (65.86 MiB/frame), so 30 files fit 100% with 0 reloads!
    const frames32 = Math.floor((pickDefaultVolumeFrameCacheBytes(32) * 0.92) / (176 * 545 * 720));
    expect(frames32).toBeGreaterThanOrEqual(44);

    const base = {
      sessionId: "s1",
      varPath: "OXY",
      tIdx: 5,
      zSlice: [0, 176] as [number, number],
      ySlice: [0, 545] as [number, number],
      xSlice: [0, 720] as [number, number],
      minVal: 0,
      maxVal: 400,
      scalingFactor: 0,
      useF16: false,
    };
    const k0 = buildVolumeFrameCacheKey(base);
    expect(buildVolumeFrameCacheKey({ ...base, tIdx: 6 })).not.toBe(k0);
    expect(buildVolumeFrameCacheKey({ ...base, maxVal: 200 })).not.toBe(k0);
    expect(buildVolumeFrameCacheKey({ ...base, scalingFactor: 1 })).not.toBe(k0);
    expect(buildVolumeFrameCacheKey({ ...base, useF16: true })).not.toBe(k0);
    expect(buildVolumeFrameCacheKey({ ...base, extraNonPlottedKey: "0:1" })).not.toBe(k0);
  });

  it("fetchVolumeFrameCached deduplicates concurrent foreground & background requests into 1 network call", async () => {
    let resolveResp!: (v: { data: Uint8Array; cacheHit: boolean; diskL2Enabled: boolean }) => void;
    const deferred = new Promise<{ data: Uint8Array; cacheHit: boolean; diskL2Enabled: boolean }>((r) => {
      resolveResp = r;
    });
    const getVolMock = vi.fn().mockReturnValue(deferred);
    const mockNc = { isNative: true, getVolumeFrameBinary: getVolMock };
    const key = "dedup-vol-key-1";

    const pBg = fetchVolumeFrameCached({
      ncModule: mockNc,
      key,
      varPath: "OXY",
      starts: [2, 0, 0, 0],
      counts: [1, 2, 2, 2],
      minVal: 0,
      maxVal: 100,
      scalingFactor: 0,
      useF16: false,
      expectedElems: 8,
      priority: "background",
    });
    const pFg = fetchVolumeFrameCached({
      ncModule: mockNc,
      key,
      varPath: "OXY",
      starts: [2, 0, 0, 0],
      counts: [1, 2, 2, 2],
      minVal: 0,
      maxVal: 100,
      scalingFactor: 0,
      useF16: false,
      expectedElems: 8,
      priority: "foreground",
    });

    resolveResp({ data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), cacheHit: false, diskL2Enabled: true });
    const [rBg, rFg] = await Promise.all([pBg, pFg]);
    expect(getVolMock).toHaveBeenCalledTimes(1);
    expect(rBg?.data.length).toBe(8);
    expect(rFg?.data.length).toBe(8);

    // Subsequent call hits volumeFrameCache in RAM with 0 extra network calls
    const rHit = await fetchVolumeFrameCached({
      ncModule: mockNc,
      key,
      varPath: "OXY",
      starts: [2, 0, 0, 0],
      counts: [1, 2, 2, 2],
      minVal: 0,
      maxVal: 100,
      scalingFactor: 0,
      useF16: false,
      expectedElems: 8,
      priority: "foreground",
    });
    expect(getVolMock).toHaveBeenCalledTimes(1);
    expect(rHit?.fromCache).toBe(true);
  });

  it("startPersistentVolumePreloader advances monotonically to 100% without aborting in-flight frames on updateAnchor", async () => {
    const storeTag = "local:vol-sess:test.nc";
    const varName = "OXY";
    const totalSteps = 8;
    let abortedCount = 0;
    const fetchedSteps: number[] = [];

    const mockClient = {
      isNative: true,
      getSessionId: () => "vol-sess",
      getVariableInfo: vi.fn().mockResolvedValue({
        shape: [totalSteps, 2, 4, 4],
        chunks: [1, 2, 4, 4],
        attributes: {},
        dtype: "float32",
      }),
      getVolumeFrameBinary: vi.fn().mockImplementation(
        (_var: string, starts: number[], _counts: number[], _params: any, opts?: { signal?: AbortSignal }) =>
          new Promise((resolve, reject) => {
            const onAbort = () => {
              abortedCount++;
              reject(new DOMException("Aborted", "AbortError"));
            };
            opts?.signal?.addEventListener("abort", onAbort, { once: true });
            setTimeout(() => {
              opts?.signal?.removeEventListener("abort", onAbort);
              fetchedSteps.push(starts[0]);
              resolve({ data: new Uint8Array(32).fill(starts[0]), cacheHit: false, diskL2Enabled: true });
            }, 8);
          })
      ),
    };

    useGlobalStore.setState({
      initStore: storeTag,
      variable: varName,
      idx4D: 0,
      valueScales: [{ minVal: 0, maxVal: 400 }],
      scalingFactors: [0],
      useF16Textures: false,
    });
    useZarrStore.setState({
      useNC: true,
      ncModule: mockClient,
      coarsen: false,
      axisMapping: { z: 1, y: 2, x: 3 },
      ndSlices: [
        [0, 1],
        [0, 2],
        [0, 4],
        [0, 4],
      ],
      isSilentFetching: false,
    });

    const events: PreloadSeriesProgress[] = [];
    const donePromise = new Promise<void>((resolve) => {
      const handle = startPersistentVolumePreloader({
        dimIdx: 0,
        length: totalSteps,
        initialAnchor: 0,
        initialDirection: 1,
        initialForwardBias: true,
        onProgress: (p) => {
          events.push(p);
          if (p.complete) {
            handle.stop();
            resolve();
          }
        },
      });
      // Simulate playback stepping forward every 10ms while preloading is in flight!
      setTimeout(() => handle.updateAnchor(2, 1, true), 10);
      setTimeout(() => handle.updateAnchor(5, 1, true), 20);
      setTimeout(() => handle.updateAnchor(7, 1, true), 30);
    });

    await donePromise;
    expect(abortedCount).toBe(0);
    expect(new Set(fetchedSteps).size).toBe(totalSteps);
    // Progress must be strictly monotonic and finish at complete=true (8/8)
    for (let i = 1; i < events.length; i++) {
      expect(events[i].done).toBeGreaterThanOrEqual(events[i - 1].done);
    }
    const last = events[events.length - 1];
    expect(last).toEqual({ done: totalSteps, target: totalSteps, total: totalSteps, complete: true, capped: false });
  });
});
