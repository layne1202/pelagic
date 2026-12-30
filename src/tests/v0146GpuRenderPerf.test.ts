import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import fs from "node:fs";
import path from "node:path";
import * as THREE from "three";
import proj4 from "proj4";

import {
  clearReprojCache,
  fractionalIndex,
  handleIrregularGrid,
  isSeparableCylindricalCRS,
  reproject,
} from "@/gpu/textures/ProjectionTexture";
import { sampleCRS } from "@/gpu/textures/ProjectionUtils";
import { ArrayToTexture } from "@/gpu/textures/TextureMakers";
import { updateTransferLUT } from "@/gpu/tsl/utils/volumeHelpers";
import { DataProcess, CustomShader } from "@/gpu/webGPU";
import { useCoordBounds } from "@/hooks/useCoordBounds";
import { DEFAULT_NATIVE_CRS, PROJECTION_PRESETS } from "@/data/geo/projectionPresets";
import { linspace } from "@/lib/helpers";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { setMockGPUResult } from "./setup";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/** Reference 2D proj4 inverse builder matching ProjectionTexture.ts semantics */
function buildReference2DCylindricalUV(params: {
  xArray: number[];
  yArray: number[];
  nativeCRS: string;
  destCRS: string;
  resolution: number;
  flipY: boolean;
  latClamp?: [number, number];
}) {
  const { xArray, yArray, nativeCRS, destCRS, resolution, flipY, latClamp } = params;
  const proj = proj4(nativeCRS, destCRS);
  const xMinRaw = Math.min(...xArray);
  const xMaxRaw = Math.max(...xArray);
  const yMinRaw = Math.min(...yArray);
  const yMaxRaw = Math.max(...yArray);
  const wrapsLon = xMaxRaw - xMinRaw >= 345;
  const lon0Match = destCRS.match(/\+lon_0=([+-]?\d+(?:\.\d+)?)/);
  const lon0 = lon0Match ? parseFloat(lon0Match[1]) : 0;

  let sampleMinLat = yMinRaw;
  let sampleMaxLat = yMaxRaw;
  if (latClamp) {
    sampleMinLat = Math.max(sampleMinLat, latClamp[0]);
    sampleMaxLat = Math.min(sampleMaxLat, latClamp[1]);
  }
  const sampleLons = linspace(xMinRaw, xMaxRaw, 72);
  if (wrapsLon) sampleLons.push(lon0, lon0 + 179.95, lon0 - 179.95, lon0 + 90, lon0 - 90);
  const sampleLats = linspace(sampleMinLat, sampleMaxLat, 48);
  if (sampleMinLat < 0 && sampleMaxLat > 0) sampleLats.push(0);

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const lat of sampleLats) {
    for (const lon of sampleLons) {
      const [px, py] = proj.forward([lon, lat]);
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
  }
  const aspectRatio = (maxX - minX) / (maxY - minY);
  const targetWidth = Math.ceil(resolution * aspectRatio);
  const targetHeight = resolution;
  const xTicks = linspace(minX, maxX, targetWidth);
  const yTicks = flipY ? linspace(maxY, minY, targetHeight) : linspace(minY, maxY, targetHeight);
  const data = new Uint16Array(targetWidth * targetHeight * 4);
  const fallBackU = (xArray.length - 0.5) / xArray.length;
  const fallBackV = (yArray.length - 0.5) / yArray.length;
  const halfWidth = targetWidth / 2;
  const halfHeight = targetHeight / 2;
  const xLoVal = xArray[0];
  const xHiVal = xArray[xArray.length - 1];
  const wrapGap = xLoVal + 360 - xHiVal;

  const safeInverse = (xy: [number, number], tol = 1e-4): [number, number, number] => {
    try {
      const [lon, lat] = proj.inverse(xy);
      if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 90.001) return [lon, lat, 0];
      const [xc, yc] = proj.forward([lon, lat]);
      if (!Number.isFinite(xc) || !Number.isFinite(yc)) return [lon, lat, 0];
      if (
        Math.abs(xc - xy[0]) > tol * Math.max(1, Math.abs(xy[0])) ||
        Math.abs(yc - xy[1]) > tol * Math.max(1, Math.abs(xy[1]))
      ) {
        return [lon, lat, 0];
      }
      return [lon, lat, 1];
    } catch {
      return [NaN, NaN, 0];
    }
  };

  for (let j = 0; j < targetHeight; j++) {
    for (let i = 0; i < targetWidth; i++) {
      const [x, y, valid] = safeInverse([xTicks[i], yTicks[j]]);
      const latClipped = latClamp ? y < latClamp[0] || y > latClamp[1] : false;
      const yi = fractionalIndex(yArray, y);
      let uVal: number | null = null;
      if (wrapsLon) {
        const w360 = (((x - xLoVal) % 360) + 360) % 360 + xLoVal;
        if (w360 > xHiVal) {
          const frac = wrapGap > 1e-9 ? (w360 - xHiVal) / wrapGap : 0;
          const idxWrap = xArray.length - 1 + frac;
          uVal = ((((idxWrap + 0.5) / xArray.length) % 1) + 1) % 1;
        } else {
          const xi = fractionalIndex(xArray, w360);
          if (xi !== null && Number.isFinite(xi)) uVal = (xi + 0.5) / xArray.length;
        }
      } else {
        const xi = fractionalIndex(xArray, x);
        if (xi !== null && Number.isFinite(xi)) uVal = (xi + 0.5) / xArray.length;
      }
      const inBounds =
        valid === 1 && !latClipped && uVal !== null && yi !== null && Number.isFinite(uVal) && Number.isFinite(yi);
      const u = inBounds ? (uVal as number) : i > halfWidth ? fallBackU : 0;
      const v = inBounds ? ((yi as number) + 0.5) / yArray.length : j > halfHeight ? fallBackV : 0;
      const idx = (j * targetWidth + i) * 4;
      data[idx] = THREE.DataUtils.toHalfFloat(u);
      data[idx + 1] = THREE.DataUtils.toHalfFloat(v);
      data[idx + 2] = THREE.DataUtils.toHalfFloat(Number(inBounds));
    }
  }
  return { data, targetWidth, targetHeight };
}

describe("ProjectionTexture 1D separable cylindrical fast path, guard & LRU caching", () => {
  beforeEach(() => {
    clearReprojCache();
    useGlobalStore.setState({
      borderCompatible: true,
      flipY: false,
      remapTexture: undefined,
      remapBorders: undefined,
      shape: new THREE.Vector3(2, 1, 1),
      dataShape: [90, 180],
      dimNames: ["lat", "lon"],
      dimUnits: ["degrees_north", "degrees_east"],
      axisDimNames: ["lat", "lon"],
      axisDimUnits: ["degrees_north", "degrees_east"],
    });
    usePlotStore.setState({
      plotType: "flat",
      nativeCRS: DEFAULT_NATIVE_CRS,
      is360Deg: false,
      xSlice: [0, null],
      ySlice: [0, null],
      zSlice: [0, null],
    });
    useZarrStore.setState({
      xSlice: [0, null],
      ySlice: [0, null],
    });
  });

  afterEach(() => {
    clearReprojCache();
  });

  it("correctly classifies separable cylindrical CRS and rejects rotated/oblique/non-cylindrical CRS", () => {
    for (const id of ["eqc", "merc", "mill", "cea"]) {
      const preset = PROJECTION_PRESETS.find((p) => p.id === id)!;
      expect(isSeparableCylindricalCRS(DEFAULT_NATIVE_CRS, preset.buildProj(-160))).toBe(true);
      expect(isSeparableCylindricalCRS(DEFAULT_NATIVE_CRS, preset.buildProj(0))).toBe(true);
    }

    // Non-cylindrical presets must NOT hit 1D fast path
    for (const id of ["robin", "moll", "eqearth", "sinu", "vandg", "laea_np", "stere_sp"]) {
      const preset = PROJECTION_PRESETS.find((p) => p.id === id)!;
      expect(isSeparableCylindricalCRS(DEFAULT_NATIVE_CRS, preset.buildProj(-160))).toBe(false);
    }

    // Rotated / oblique / datum-shifted / non-geo-native CRS must NEVER hit 1D fast path
    expect(isSeparableCylindricalCRS(DEFAULT_NATIVE_CRS, "+proj=omerc +lat_0=45 +lonc=0 +alpha=30 +datum=WGS84")).toBe(false);
    expect(isSeparableCylindricalCRS(DEFAULT_NATIVE_CRS, "+proj=eqc +o_proj=longlat +o_lat_p=30 +lon_0=0")).toBe(false);
    expect(isSeparableCylindricalCRS(DEFAULT_NATIVE_CRS, "+proj=merc +lon_0=0 +towgs84=10,20,30")).toBe(false);
    expect(isSeparableCylindricalCRS("+proj=merc +datum=WGS84", "+proj=eqc +lon_0=0 +datum=WGS84")).toBe(false);
  });

  it("produces identical UV output to 2D proj4 inverse across eqc, merc, mill, cea and runs fast", () => {
    const xArray = Array.from({ length: 180 }, (_, i) => -179 + i * 2);
    const yArray = Array.from({ length: 90 }, (_, j) => -89 + j * 2);
    useGlobalStore.setState({
      dimArrays: [yArray, xArray],
      axisDimArrays: [yArray, xArray],
    });

    for (const id of ["eqc", "merc", "mill", "cea"]) {
      const preset = PROJECTION_PRESETS.find((p) => p.id === id)!;
      const destCRS = preset.buildProj(-160);
      usePlotStore.setState({ destCRS, nativeCRS: DEFAULT_NATIVE_CRS, plotType: "flat" });

      const t0 = performance.now();
      reproject(128);
      const elapsedMs = performance.now() - t0;

      const tex = useGlobalStore.getState().remapTexture;
      expect(tex, `${id} remapTexture`).toBeDefined();
      const got = tex!.image.data as Uint16Array;

      const ref = buildReference2DCylindricalUV({
        xArray,
        yArray,
        nativeCRS: DEFAULT_NATIVE_CRS,
        destCRS,
        resolution: 128,
        flipY: false,
        latClamp: preset.latClamp,
      });

      expect(tex!.image.width, `${id} width`).toBe(ref.targetWidth);
      expect(tex!.image.height, `${id} height`).toBe(ref.targetHeight);
      expect(got.length).toBe(ref.data.length);

      // Exact bit-for-bit equality across every pixel
      let mismatches = 0;
      for (let k = 0; k < got.length; k++) {
        if (got[k] !== ref.data[k]) mismatches++;
      }
      expect(mismatches, `${id} UV mismatches vs 2D proj4`).toBe(0);

      // Verify speed at full 360 resolution (< 20 ms after warm-up; allow slight CI headroom on first JIT)
      clearReprojCache();
      const tFast0 = performance.now();
      reproject(360);
      const fastMs = performance.now() - tFast0;
      expect(fastMs, `${id} 360-res 1D fast path runtime`).toBeLessThan(20);
    }
  });

  it("reuses cached DataTexture instances in reprojCache and irregular/inverse UV LRU caches without premature disposal", () => {
    const xArray = Array.from({ length: 72 }, (_, i) => -177.5 + i * 5);
    // Non-uniform Mercator-like latitude spacing triggers irregular/inverse UV caches
    const yArray = Array.from({ length: 36 }, (_, j) => {
      const f = j / 35;
      return -80 + 160 * Math.pow(f, 1.35);
    });
    useGlobalStore.setState({
      dimArrays: [yArray, xArray],
      axisDimArrays: [yArray, xArray],
    });

    const eqc = PROJECTION_PRESETS.find((p) => p.id === "eqc")!.buildProj(-160);
    const merc = PROJECTION_PRESETS.find((p) => p.id === "merc")!.buildProj(-160);

    usePlotStore.setState({ destCRS: eqc, plotType: "flat" });
    reproject(128);
    const eqcTex1 = useGlobalStore.getState().remapTexture!;
    const irregTex1 = useGlobalStore.getState().remapBorders!;
    expect(eqcTex1).toBeDefined();
    expect(irregTex1).toBeDefined();

    // Switch to Mercator, then back to EQC: must return the exact same cached DataTexture instance
    usePlotStore.setState({ destCRS: merc, plotType: "flat" });
    reproject(128);
    usePlotStore.setState({ destCRS: eqc, plotType: "flat" });
    reproject(128);
    const eqcTex2 = useGlobalStore.getState().remapTexture!;
    const irregTex2 = useGlobalStore.getState().remapBorders!;
    expect(eqcTex2).toBe(eqcTex1);
    expect(irregTex2).toBe(irregTex1);

    // Switch to Sphere via reproject() (restores geographic dimArrays -> calls createInverseUV 2048x1024)
    usePlotStore.setState({ plotType: "sphere" });
    reproject(128);
    const invTex1 = useGlobalStore.getState().remapTexture!;
    expect(invTex1).toBeDefined();
    expect(invTex1.image.width).toBe(2048);
    expect(invTex1.image.height).toBe(1024);

    // Toggle away to FlatMap and back to Sphere: must hit inverseUVCache in ~0 ms with exact same DataTexture!
    usePlotStore.setState({ plotType: "flat", destCRS: eqc });
    reproject(128);
    expect(useGlobalStore.getState().remapTexture).toBe(eqcTex1);

    usePlotStore.setState({ plotType: "sphere" });
    const tInv0 = performance.now();
    reproject(128);
    const tInvMs = performance.now() - tInv0;
    const invTex2 = useGlobalStore.getState().remapTexture!;
    expect(invTex2).toBe(invTex1);
    expect(tInvMs).toBeLessThan(10);

    // Direct handleIrregularGrid() hit when already in sphere mode
    useGlobalStore.getState().setRemapTexture(undefined);
    handleIrregularGrid();
    expect(useGlobalStore.getState().remapTexture).toBe(invTex1);
  });

  it("guards fractionalIndex against zero-division on duplicate coordinates", () => {
    expect(fractionalIndex([0, 10, 10, 20], 10)).toBe(1);
    expect(Number.isFinite(fractionalIndex([5, 5, 5], 5)!)).toBe(true);
    expect(fractionalIndex([5, 5, 5], 5)).toBe(0);
    expect(fractionalIndex([0, 10, 20], 15)).toBeCloseTo(1.5, 6);
    expect(fractionalIndex([20, 10, 0], 15)).toBeCloseTo(0.5, 6);
    expect(fractionalIndex([0, 10, 20], -1)).toBeNull();
  });
});

describe("ProjectionUtils.sampleCRS inlined fast path & TextureMakers native Float16Array packing", () => {
  it("preserves exact bilinear interpolation and seam-jump fallback in sampleCRS", () => {
    const w = 8, h = 8;
    const data = new Uint16Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        data[idx] = THREE.DataUtils.toHalfFloat((x + 0.5) / w);
        data[idx + 1] = THREE.DataUtils.toHalfFloat((y + 0.5) / h);
        data[idx + 2] = THREE.DataUtils.toHalfFloat(1);
      }
    }
    const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.HalfFloatType);
    const [uv, ok] = sampleCRS(tex, 0.5, 0.5);
    expect(ok).toBe(true);
    expect(uv.x).toBeCloseTo(0.5, 2);
    expect(uv.y).toBeCloseTo(0.5, 2);

    // Seam-jump fallback test (0.98 -> 0.02 across seam snaps to nearest texel instead of interpolating to ~0.5)
    const seamData = new Uint16Array(4 * 4 * 4);
    const uCols = [0.94, 0.98, 0.02, 0.06];
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const idx = (y * 4 + x) * 4;
        seamData[idx] = THREE.DataUtils.toHalfFloat(uCols[x]);
        seamData[idx + 1] = THREE.DataUtils.toHalfFloat((y + 0.5) / 4);
        seamData[idx + 2] = THREE.DataUtils.toHalfFloat(1);
      }
    }
    const seamTex = new THREE.DataTexture(seamData, 4, 4, THREE.RGBAFormat, THREE.HalfFloatType);
    const [uvLeft, okLeft] = sampleCRS(seamTex, 0.49, 0.5);
    expect(okLeft).toBe(true);
    expect(uvLeft.x).toBeGreaterThan(0.9);
    const [uvRight, okRight] = sampleCRS(seamTex, 0.51, 0.5);
    expect(okRight).toBe(true);
    expect(uvRight.x).toBeLessThan(0.1);
  });

  it("packs F16 textures identically with NaN -> 0x7e00 and clamps extreme finite outliers to ±65504", () => {
    useGlobalStore.setState({ textureArrayDepths: [1, 1, 1], bivariate: false });
    const src = new Float32Array([0, 0.5, 1.0, NaN, 1e12, -1e12]);
    const textures = ArrayToTexture({ data: src, shape: [2, 3] }, { minVal: 0, maxVal: 1 }, true);
    expect(textures).toHaveLength(1);
    const packed = textures[0].image.data as Uint16Array;

    expect(THREE.DataUtils.fromHalfFloat(packed[0])).toBeCloseTo(0, 4);
    expect(THREE.DataUtils.fromHalfFloat(packed[1])).toBeCloseTo(0.5, 3);
    expect(THREE.DataUtils.fromHalfFloat(packed[2])).toBeCloseTo(1.0, 4);
    expect(Number.isNaN(THREE.DataUtils.fromHalfFloat(packed[3]))).toBe(true);
    // Extreme values must be clamped to half-float finite max (±65504), never ±Infinity
    expect(THREE.DataUtils.fromHalfFloat(packed[4])).toBe(65504);
    expect(THREE.DataUtils.fromHalfFloat(packed[5])).toBe(-65504);
    textures[0].dispose();
  });
});

describe("useCoordBounds referential stability across unrelated re-renders", () => {
  it("returns identical object & array references when unrelated PlotStore fields tick (e.g. animProg/hoverCoord)", () => {
    useGlobalStore.setState({ borderCompatible: true, flipY: false });
    usePlotStore.setState({
      lonExtent: [-179.5, 179.5],
      latExtent: [-89.5, 89.5],
      lonResolution: 1,
      latResolution: 1,
      animProg: 0,
    });

    const snapshots: Array<{ lonBounds: number[]; latBounds: number[] }> = [];
    function Probe({ tick }: { tick: number }) {
      const bounds = useCoordBounds();
      snapshots.push(bounds);
      return React.createElement("div", null, `${tick}:${bounds.lonBounds[0]}`);
    }

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    act(() => {
      root.render(React.createElement(Probe, { tick: 0 }));
    });
    // Trigger unrelated store updates and parent re-renders
    act(() => {
      usePlotStore.setState({ animProg: 0.25, hoverCoord: { axis: "z", fracX: 0.4, fracY: 0.6 } });
      root.render(React.createElement(Probe, { tick: 1 }));
    });
    act(() => {
      usePlotStore.setState({ animProg: 0.5, hoverCoord: { axis: "z", fracX: 0.7, fracY: 0.2 } });
      root.render(React.createElement(Probe, { tick: 2 }));
    });

    expect(snapshots.length).toBeGreaterThanOrEqual(3);
    const first = snapshots[0];
    const last = snapshots[snapshots.length - 1];
    expect(last).toBe(first);
    expect(last.lonBounds).toBe(first.lonBounds);
    expect(last.latBounds).toBe(first.latBounds);
    expect(first.lonBounds[0]).toBeCloseTo(-Math.PI, 6);
    expect(first.lonBounds[1]).toBeCloseTo(Math.PI, 6);

    act(() => {
      root.unmount();
    });
    host.remove();
  });
});

describe("webGPU.ts buffer lifecycle cleanup in finally & compute pipeline caching", () => {
  it("destroys all GPU buffers in finally even on mapAsync error and caches pipelines per device", async () => {
    const adapter = await navigator.gpu.requestAdapter();
    const device = (await adapter!.requestDevice()) as any;
    device.createComputePipeline.mockClear();

    const createdBuffers: Array<{ destroy: ReturnType<typeof vi.fn>; unmap: ReturnType<typeof vi.fn> }> = [];
    const origCreateBuffer = device.createBuffer;
    device.createBuffer = vi.fn(() => {
      const b = {
        mapAsync: vi.fn().mockResolvedValue(undefined),
        getMappedRange: vi.fn(() => new Float32Array([1, 2, 3]).buffer),
        unmap: vi.fn(),
        destroy: vi.fn(),
      };
      createdBuffers.push(b);
      return b;
    });

    try {
      setMockGPUResult([1, 2, 3]);
      const arr = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      await DataProcess(arr, undefined, { shape: [3, 3, 1], strides: [3, 1, 1] }, "Mean", undefined, { size: 1, depth: 1 }, 0, undefined);
      const callsAfterFirst = device.createComputePipeline.mock.calls.length;
      // All 4 buffers from first run must be destroyed
      expect(createdBuffers.length).toBe(4);
      for (const b of createdBuffers) expect(b.destroy).toHaveBeenCalledTimes(1);

      // Second identical DataProcess call must hit pipelineCache (0 new createComputePipeline calls!)
      await DataProcess(arr, undefined, { shape: [3, 3, 1], strides: [3, 1, 1] }, "Mean", undefined, { size: 1, depth: 1 }, 0, undefined);
      expect(device.createComputePipeline.mock.calls.length).toBe(callsAfterFirst);
      expect(createdBuffers.length).toBe(8);
      for (const b of createdBuffers.slice(4)) expect(b.destroy).toHaveBeenCalledTimes(1);

      // Simulate mapAsync rejection: every buffer created before error MUST still be destroyed in finally!
      device.createBuffer = vi.fn(() => {
        const b = {
          mapAsync: vi.fn().mockRejectedValue(new Error("simulated GPU map failure")),
          getMappedRange: vi.fn(),
          unmap: vi.fn(),
          destroy: vi.fn(),
        };
        createdBuffers.push(b);
        return b;
      });
      await expect(
        DataProcess(arr, undefined, { shape: [3, 3, 1], strides: [3, 1, 1] }, "Mean", undefined, { size: 1, depth: 1 }, 0, undefined)
      ).rejects.toThrow("simulated GPU map failure");
      for (const b of createdBuffers.slice(8)) expect(b.destroy).toHaveBeenCalledTimes(1);

      // Verify CustomShader also destroys all 4 buffers in finally & caches pipeline
      const simpleWGSL = `
        struct Params { xStride: u32, yStride: u32, zStride: u32, xSize: u32, ySize: u32, zSize: u32, workGroups: vec3<u32>, kernelDepth: u32, kernelSize: u32, reduceDim: u32, dimLength: u32 };
        @group(0) @binding(0) var<storage, read> inputData: array<f32>;
        @group(0) @binding(1) var<storage, read_write> outputData: array<f32>;
        @group(0) @binding(2) var<uniform> params: Params;
        @compute @workgroup_size(16, 16, 1) fn main() {}
      `;
      const customBufs: Array<{ destroy: ReturnType<typeof vi.fn> }> = [];
      device.createBuffer = vi.fn(() => {
        const b = {
          mapAsync: vi.fn().mockResolvedValue(undefined),
          getMappedRange: vi.fn(() => new Float32Array(9).buffer),
          unmap: vi.fn(),
          destroy: vi.fn(),
        };
        customBufs.push(b);
        return b;
      });
      const beforeCustomPipes = device.createComputePipeline.mock.calls.length;
      await CustomShader(arr, { dataShape: [3, 3], outputShape: [3, 3], strides: [3, 1] }, { kernelSize: 1, kernelDepth: 1 }, 0, simpleWGSL);
      expect(device.createComputePipeline.mock.calls.length).toBe(beforeCustomPipes + 1);
      expect(customBufs.length).toBe(4);
      for (const b of customBufs) expect(b.destroy).toHaveBeenCalledTimes(1);

      // Repeating CustomShader with same WGSL must reuse cached pipeline
      await CustomShader(arr, { dataShape: [3, 3], outputShape: [3, 3], strides: [3, 1] }, { kernelSize: 1, kernelDepth: 1 }, 0, simpleWGSL);
      expect(device.createComputePipeline.mock.calls.length).toBe(beforeCustomPipes + 1);
      for (const b of customBufs.slice(4)) expect(b.destroy).toHaveBeenCalledTimes(1);
    } finally {
      device.createBuffer = origCreateBuffer;
    }
  });
});

describe("Shader, transfer LUT, and plot component correctness checks", () => {
  const readSrc = (rel: string) =>
    fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

  it("updates transfer LUT in-place without allocating a new DataTexture", () => {
    const tex = new THREE.DataTexture(new Uint16Array(256 * 4), 256, 1, THREE.RGBAFormat, THREE.HalfFloatType);
    const bufRef = tex.image.data;
    const out = updateTransferLUT(tex, {
      cmap: (d) => [d, 0.5, 1 - d],
      threshold: [0, 1],
      useClipScale: false,
      revTransparency: false,
      transparency: 0.5,
      opacityMag: 2,
      opacityMode: "linear",
    });
    expect(out).toBe(tex);
    expect(out.image.data).toBe(bufRef);
    const lastAlpha = THREE.DataUtils.fromHalfFloat((out.image.data as Uint16Array)[255 * 4 + 3]);
    expect(lastAlpha).toBeCloseTo(1.0, 2);
    tex.dispose();
  });

  it("fixes sphere.ts latitude cosine factor, volumeHelpers.ts Porter-Duff NaN alpha & level(0), flatMap.ts level(0), and volume.ts 1024 step cap", () => {
    const sphereSrc = readSrc("gpu/tsl/sphere.ts");
    expect(sphereSrc).toContain("cos( maskUV.y.sub( 0.5 ).mul( Math.PI ) )");
    expect(sphereSrc).not.toContain("cos( maskUV.y )");

    const volHelpersSrc = readSrc("gpu/tsl/utils/volumeHelpers.ts");
    expect(volHelpersSrc).toContain("u.maskTexture.sample(maskUV).level(0).r");
    // Porter-Duff front-to-back NaN alpha accumulation multiplies nanA by (1.0 - alphaAcc)
    expect(volHelpersSrc).toContain("remOpacity.mul(nanA)");
    expect(volHelpersSrc).not.toContain("alphaAcc.addAssign(nanA)");
    // getLocalCoord3D moved inside If(u.bivariate) branch in sampleVoxel
    const sampleVoxelBlock = volHelpersSrc.slice(volHelpersSrc.indexOf("export const sampleVoxel"));
    const ifBiIdx = sampleVoxelBlock.indexOf("If(u.bivariate");
    const local3dIdx = sampleVoxelBlock.indexOf("h.getLocalCoord3D(texCoord)");
    expect(ifBiIdx).toBeGreaterThan(-1);
    expect(local3dIdx).toBeGreaterThan(ifBiIdx);

    const flatMapSrc = readSrc("gpu/tsl/flatMap.ts");
    expect(flatMapSrc).toContain("u.maskTexture.sample(thisUV).level(0).r");

    const volumeSrc = readSrc("gpu/tsl/volume.ts");
    const marchBlock = volumeSrc.slice(volumeSrc.indexOf("const marchTraverse"));
    expect(marchBlock).toContain("min(rawSteps, int(1024))");
  });

  it("verifies PointCloud / 500 alignment, DataCube persistent LUT & unified flipDepthZ, uniformUpdater placeholder, and React thrash fixes", () => {
    const pcSrc = readSrc("components/plots/PointCloud.tsx");
    expect(pcSrc).toContain("nx / 500");
    expect(pcSrc).toContain("1 / 500");
    expect(pcSrc).not.toContain("nx / 100");
    expect(pcSrc).not.toContain("1 / 100");

    const dataCubeSrc = readSrc("components/plots/DataCube.tsx");
    expect(dataCubeSrc).toContain("updateTransferLUT");
    expect(dataCubeSrc).toContain("detectVolumeVerticalDomain");
    expect(dataCubeSrc).toContain("estimateSurfaceLandOceanCoverage");

    const uniformUpdSrc = readSrc("gpu/tsl/utils/uniformUpdater.tsx");
    expect(uniformUpdSrc).toContain("EMPTY_MAP_2D_PLACEHOLDER");
    expect(uniformUpdSrc).toContain("EMPTY_MAP_3D_PLACEHOLDER");
    expect(uniformUpdSrc).toContain("detectVolumeVerticalDomain");

    const axisSrc = readSrc("components/plots/AxisLines.tsx");
    expect(axisSrc).not.toMatch(/useShallow\s*\(\s*s\s*=>\s*s\s*\)/);
    expect(axisSrc).toContain("if (plotType === 'sphere'");

    const transectSrc = readSrc("components/plots/TransectMeshes.tsx");
    expect(transectSrc).not.toMatch(/useShallow\s*\(\s*s\s*=>\s*s\s*\)/);

    const canvasTextSrc = readSrc("components/plots/utils/CanvasText.tsx");
    expect(canvasTextSrc).toContain("[content, color, font, resolution]");

    const plotPointsSrc = readSrc("components/plots/plotarea/PlotPoints.tsx");
    expect(plotPointsSrc).toContain("geometry.dispose()");
    expect(plotPointsSrc).toContain("material.dispose()");

    const bordersSrc = readSrc("components/plots/CountryBorders.tsx");
    const reprojectFn = bordersSrc.slice(
      bordersSrc.indexOf("function Reproject("),
      bordersSrc.indexOf("function Spherize(")
    );
    expect(reprojectFn).not.toContain("useGlobalStore.getState()");

    const isoSrc = readSrc("components/plots/IsosurfaceMesh.tsx");
    expect(isoSrc).toContain("subsampleVolumeForIsosurface");
    expect(isoSrc).toContain("extractIsosurfaceFromSubvolume");
    expect(isoSrc).toContain("dataVersion");
    expect(isoSrc).not.toContain("silentReFetchNonce");

    const sparseSrc = readSrc("components/plots/SparsePointsOverlay.tsx");
    expect(sparseSrc).toContain("dataVersion");
  });
});
