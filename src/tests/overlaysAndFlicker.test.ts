import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import fs from "node:fs";
import path from "node:path";
import proj4 from "proj4";

// Mock CSS files transitively imported by UI barrels (Vitest + Next.js PostCSS config)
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

import {
  buildRegionBoxPolylines,
  computeDraggedRegionBox,
  computeProjectionSeamMaxDx,
  mapVolumeDepthToLocalZ,
  projectQcOutlierMarkers,
  sampleStipplingPositions,
  type OverlayProjectionContext,
} from "@/components/plots/RegionAndStippleOverlays";
import { resolveExportSweepCapabilities } from "@/components/elements/ExportCanvas";
import { resolveEffectiveAnimMode } from "@/lib/cinematicCamera";
import { isActiveField3D } from "@/stores/PlotStore";
import { RecordingStudioHud } from "@/components/layout/NavBar/ExportImageSettings";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { DEFAULT_NATIVE_CRS, PROJECTION_PRESETS } from "@/data/geo/projectionPresets";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeNativeCtx(
  plotType: "sphere" | "flat" | "volume",
  overrides: Partial<OverlayProjectionContext> = {}
): OverlayProjectionContext {
  return {
    plotType,
    shape: { x: 2, y: 1, z: 1 },
    borderCompatible: true,
    xBounds: [-180, 180],
    yBounds: [-90, 90],
    unwrappedX: null,
    yArrayAsc: null,
    nonUniformY: false,
    globalLon: true,
    useProjected: false,
    projForward: null,
    polarHemisphere: undefined,
    isDepthVolume: plotType === "volume",
    flipDepthZ: plotType === "volume",
    lonShift: 0,
    xRange: [-1, 1],
    yRange: [-1, 1],
    zRange: [-1, 1],
    ...overrides,
  };
}

function makeProjectedFlatCtx(presetId: string, centralLon: number): OverlayProjectionContext {
  const preset = PROJECTION_PRESETS.find((p) => p.id === presetId)!;
  const destCRS = preset.buildProj(centralLon);
  const tr = proj4(DEFAULT_NATIVE_CRS, destCRS);
  const projForward = (pt: [number, number]): [number, number] => tr.forward(pt);

  // Sample projected bounding box accurately matching ProjectionTexture
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let lat = -85; lat <= 85; lat += 5) {
    if (preset.polarHemisphere === "north" && lat < 0) continue;
    if (preset.polarHemisphere === "south" && lat > 0) continue;
    for (let lon = -180; lon <= 180; lon += 5) {
      try {
        const [x, y] = projForward([lon, lat]);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      } catch {}
    }
  }
  const aspect = (maxY - minY) / Math.max(1e-6, maxX - minX);
  return makeNativeCtx("flat", {
    shape: { x: 2, y: 2 * aspect, z: 1 },
    xBounds: [minX, maxX],
    yBounds: [minY, maxY],
    useProjected: true,
    projForward,
    polarHemisphere: preset.polarHemisphere,
  });
}

describe("buildRegionBoxPolylines", () => {
  it("builds smooth subdivided 3D polylines on Sphere at r = 1.013 with inner border & corner ticks", () => {
    const ctx = makeNativeCtx("sphere");
    const box = { latMin: -5, latMax: 5, lonMin: -170, lonMax: -120 };
    const res = buildRegionBoxPolylines(box, ctx, 32);

    expect(res.polylines).toHaveLength(4);
    expect(res.innerPolylines).toHaveLength(4);
    expect(res.corners).toHaveLength(4);
    expect(res.cornerTickSegments).toHaveLength(8);

    for (const poly of res.polylines) {
      expect(poly.length).toBe(33);
      for (const [x, y, z] of poly) {
        expect(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)).toBe(true);
        expect(Math.hypot(x, y, z)).toBeCloseTo(1.013, 4);
      }
    }
    for (const poly of res.innerPolylines) {
      for (const [x, y, z] of poly) {
        expect(Math.hypot(x, y, z)).toBeCloseTo(1.0124, 4);
      }
    }
  });

  it("handles antimeridian crossing (160°E -> -150°W) cleanly without horizontal streaks", () => {
    const box = { latMin: -10, latMax: 20, lonMin: 160, lonMax: -150 };

    // 1) Sphere: continuous unbroken 50° arc passing cleanly across 180°
    const sphereRes = buildRegionBoxPolylines(box, makeNativeCtx("sphere"), 32);
    expect(sphereRes.polylines).toHaveLength(4);
    let crossed180 = false;
    for (const poly of sphereRes.polylines) {
      for (let i = 1; i < poly.length; i++) {
        const [x0, y0, z0] = poly[i - 1];
        const [x1, y1, z1] = poly[i];
        expect(Math.hypot(x1 - x0, y1 - y0, z1 - z0)).toBeLessThan(0.15);
        if (x1 < -0.9 && Math.abs(z1) < 0.08) crossed180 = true;
      }
    }
    expect(crossed180).toBe(true);

    // 2) Native FlatMap [-180, 180]: splits BOTH north and south parallels at ±180° (zero streak!)
    const flatRes = buildRegionBoxPolylines(box, makeNativeCtx("flat"), 32);
    // 2 split pieces for south + 2 split pieces for north + 1 west meridian + 1 east meridian = 6 polylines
    expect(flatRes.polylines.length).toBe(6);
    for (const poly of flatRes.polylines) {
      for (let i = 0; i < poly.length; i++) {
        expect(poly[i][2]).toBeCloseTo(0.016, 5);
        if (i > 0) {
          // No single segment jumps across the map!
          expect(Math.abs(poly[i][0] - poly[i - 1][0])).toBeLessThan(0.55);
        }
      }
    }

    // 3) Projected Pacific-centered Robinson (+lon_0=180): unbroken 4 edges in the middle of the Pacific!
    const pacRobinCtx = makeProjectedFlatCtx("robin", 180);
    const pacRobinRes = buildRegionBoxPolylines(box, pacRobinCtx, 32);
    expect(pacRobinRes.polylines).toHaveLength(4);
    for (const poly of pacRobinRes.polylines) {
      expect(poly.length).toBe(33);
      for (let i = 0; i < poly.length; i++) {
        expect(poly[i][2]).toBeCloseTo(0.016, 5);
        if (i > 0) {
          expect(Math.abs(poly[i][0] - poly[i - 1][0])).toBeLessThan(0.2);
        }
      }
    }

    // 4) Projected Atlantic-centered Robinson (+lon_0=0): splits antimeridian box with ZERO streak!
    const atlRobinCtx = makeProjectedFlatCtx("robin", 0);
    const atlRobinRes = buildRegionBoxPolylines(box, atlRobinCtx, 32);
    expect(atlRobinRes.polylines.length).toBeGreaterThanOrEqual(6);
    for (const poly of atlRobinRes.polylines) {
      for (let i = 1; i < poly.length; i++) {
        expect(Math.abs(poly[i][0] - poly[i - 1][0])).toBeLessThan(0.55);
      }
    }
  });

  it("projects cleanly onto Volume top surface (lzTop + 0.016) respecting lonShift and clip ranges", () => {
    const box = { latMin: -10, latMax: 20, lonMin: 160, lonMax: -150 };

    // Depth volume: Rx(-90°) places top surface at world Y = lzTop + 0.016 = 0.5 + 0.016 = 0.516
    // With lonShift = 0.5 (Pacific-centered DataCube), 160°E..-150°W is unbroken in the middle!
    const volPacCtx = makeNativeCtx("volume", {
      shape: { x: 2, y: 1, z: 1 },
      isDepthVolume: true,
      flipDepthZ: true,
      lonShift: 0.5,
    });
    const volPacRes = buildRegionBoxPolylines(box, volPacCtx, 32);
    expect(volPacRes.polylines).toHaveLength(4);
    for (const poly of volPacRes.polylines) {
      for (let i = 0; i < poly.length; i++) {
        expect(poly[i][1]).toBeCloseTo(0.516, 5);
        if (i > 0) {
          expect(Math.abs(poly[i][0] - poly[i - 1][0])).toBeLessThan(0.35);
        }
      }
    }

    // With lonShift = 0 (seam at ±180°), antimeridian box splits cleanly without streaking across the cube!
    const volAtlCtx = makeNativeCtx("volume", {
      shape: { x: 2, y: 1, z: 1 },
      isDepthVolume: true,
      flipDepthZ: true,
      lonShift: 0,
    });
    const volAtlRes = buildRegionBoxPolylines(box, volAtlCtx, 32);
    expect(volAtlRes.polylines.length).toBe(6);
    for (const poly of volAtlRes.polylines) {
      for (let i = 1; i < poly.length; i++) {
        expect(Math.abs(poly[i][0] - poly[i - 1][0])).toBeLessThan(0.7);
      }
    }
  });

  it("keeps native east edge at lon=180 on the right boundary without wrapping to -180", () => {
    const ctx = makeNativeCtx("flat");
    const res = buildRegionBoxPolylines({ latMin: 0, latMax: 30, lonMin: 120, lonMax: 180 }, ctx, 24);
    expect(res.polylines).toHaveLength(4);
    const maxX = Math.max(...res.polylines.flat().map((p) => p[0]));
    const minX = Math.min(...res.polylines.flat().map((p) => p[0]));
    expect(maxX).toBeCloseTo(1.0, 3);
    expect(minX).toBeGreaterThan(0.6);
  });
});

describe("computeDraggedRegionBox", () => {
  it("computes normalized boxes, handles antimeridian shortest arc, clamps lat, and ignores tiny < 0.5° clicks", () => {
    // Tiny click ignored
    expect(
      computeDraggedRegionBox({ anchorLat: 10, anchorLon: 120, curLat: 10.2, curLon: 120.1 })
    ).toBeNull();
    expect(
      computeDraggedRegionBox({ anchorLat: 10, anchorLon: 120, curLat: 20, curLon: 120.2 })
    ).toBeNull();

    // Standard drag with 0.1° rounding and [-90, 90] clamping
    expect(
      computeDraggedRegionBox({ anchorLat: 95, anchorLon: 105.04, curLat: -12.36, curLon: 135.06 })
    ).toEqual({ latMin: -12.4, latMax: 90, lonMin: 105, lonMax: 135.1 });

    // Sphere shortest arc across antimeridian (both drag directions!)
    expect(
      computeDraggedRegionBox({
        anchorLat: -5,
        anchorLon: 160,
        curLat: 15,
        curLon: -150,
        useShortestLonArc: true,
      })
    ).toEqual({ latMin: -5, latMax: 15, lonMin: 160, lonMax: -150 });
    expect(
      computeDraggedRegionBox({
        anchorLat: 15,
        anchorLon: -150,
        curLat: -5,
        curLon: 160,
        useShortestLonArc: true,
      })
    ).toEqual({ latMin: -5, latMax: 15, lonMin: 160, lonMax: -150 });

    // Non-polar Pacific FlatMap drag across dateline using flatDeltaX
    expect(
      computeDraggedRegionBox({
        anchorLat: 0,
        anchorLon: 160,
        curLat: 20,
        curLon: -150,
        flatDeltaX: 0.4,
        useShortestLonArc: false,
      })
    ).toEqual({ latMin: 0, latMax: 20, lonMin: 160, lonMax: -150 });
  });
});

describe("sampleStipplingPositions & projectQcOutlierMarkers", () => {
  it("strides high-res 0.25° grids cleanly, caps at <= 4,500 points, and emits zero NaNs across all views", () => {
    const ny = 720;
    const nx = 1440;
    const rawYArray = Float32Array.from({ length: ny }, (_, i) => -89.875 + i * 0.25);
    const xArray = Float32Array.from({ length: nx }, (_, i) => -179.875 + i * 0.25);
    const allSig = new Uint8Array(ny * nx);
    allSig.fill(1);

    // Sphere
    const sphereOut = sampleStipplingPositions({
      sigMask: allSig,
      ny,
      nx,
      rawYArray,
      xArray,
      ctx: makeNativeCtx("sphere"),
      targetSpacingDeg: 3.0,
      maxPoints: 4500,
    });
    expect(sphereOut.stepX).toBeGreaterThanOrEqual(10);
    expect(sphereOut.stepY).toBeGreaterThanOrEqual(10);
    expect(sphereOut.count).toBeGreaterThan(1500);
    expect(sphereOut.count).toBeLessThanOrEqual(4500);
    expect(sphereOut.positions.length).toBe(sphereOut.count * 3);
    expect(sphereOut.quaternions.length).toBe(sphereOut.count * 4);

    let hasNorth = false;
    let hasSouth = false;
    for (let i = 0; i < sphereOut.count; i++) {
      const x = sphereOut.positions[i * 3];
      const y = sphereOut.positions[i * 3 + 1];
      const z = sphereOut.positions[i * 3 + 2];
      expect(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)).toBe(true);
      expect(Math.hypot(x, y, z)).toBeCloseTo(1.008, 4);
      if (y > 0.5) hasNorth = true;
      if (y < -0.5) hasSouth = true;
    }
    expect(hasNorth && hasSouth).toBe(true);

    // FlatMap projected Robinson
    const flatOut = sampleStipplingPositions({
      sigMask: allSig,
      ny,
      nx,
      rawYArray,
      xArray,
      ctx: makeProjectedFlatCtx("robin", 180),
      maxPoints: 4500,
    });
    expect(flatOut.count).toBeGreaterThan(1500);
    expect(flatOut.count).toBeLessThanOrEqual(4500);
    for (let i = 0; i < flatOut.count; i++) {
      expect(Number.isFinite(flatOut.positions[i * 3])).toBe(true);
      expect(Number.isFinite(flatOut.positions[i * 3 + 1])).toBe(true);
      expect(flatOut.positions[i * 3 + 2]).toBeCloseTo(0.012, 5);
    }

    // Volume top surface
    const volOut = sampleStipplingPositions({
      sigMask: allSig,
      ny,
      nx,
      rawYArray,
      xArray,
      ctx: makeNativeCtx("volume", { shape: { x: 2, y: 1, z: 1 }, isDepthVolume: true, flipDepthZ: true }),
      maxPoints: 4500,
    });
    expect(volOut.count).toBeGreaterThan(1500);
    expect(volOut.count).toBeLessThanOrEqual(4500);
    for (let i = 0; i < volOut.count; i++) {
      expect(Number.isFinite(volOut.positions[i * 3])).toBe(true);
      expect(volOut.positions[i * 3 + 1]).toBeCloseTo(0.512, 5);
      expect(Number.isFinite(volOut.positions[i * 3 + 2])).toBe(true);
    }
  });

  it("filters strictly by p < 0.05 significance mask and active ocean basin", () => {
    const ny = 60;
    const nx = 120;
    const rawYArray = Float32Array.from({ length: ny }, (_, i) => -88.5 + i * 3);
    const xArray = Float32Array.from({ length: nx }, (_, i) => -178.5 + i * 3);

    // All zeros -> 0 stipple points
    const emptyMask = new Uint8Array(ny * nx);
    const emptyRes = sampleStipplingPositions({
      sigMask: emptyMask,
      ny,
      nx,
      rawYArray,
      xArray,
      ctx: makeNativeCtx("flat"),
    });
    expect(emptyRes.count).toBe(0);

    // Mark only Northern Hemisphere (lat > 20) significant
    const northMask = new Uint8Array(ny * nx);
    for (let yi = 0; yi < ny; yi++) {
      if (rawYArray[yi] > 20) {
        northMask.fill(1, yi * nx, (yi + 1) * nx);
      }
    }
    const northRes = sampleStipplingPositions({
      sigMask: northMask,
      ny,
      nx,
      rawYArray,
      xArray,
      ctx: makeNativeCtx("flat"),
    });
    expect(northRes.count).toBeGreaterThan(50);
    for (let i = 0; i < northRes.count; i++) {
      // Every stippled point lies strictly in northern hemisphere (y > 0)
      expect(northRes.positions[i * 3 + 1]).toBeGreaterThan(0.05);
    }

    // Basin filter (North Pacific = 2) strictly subsets global mask
    const npacRes = sampleStipplingPositions({
      sigMask: northMask,
      ny,
      nx,
      rawYArray,
      xArray,
      ctx: makeNativeCtx("flat"),
      selectedBasinId: 2,
    });
    expect(npacRes.count).toBeGreaterThan(10);
    expect(npacRes.count).toBeLessThan(northRes.count);
  });

  it("projects QC outlier markers onto Sphere, FlatMap, and Volume top surface with zero NaNs", () => {
    const markers = [
      { id: "q1", lat: 30, lon: 140, value: 42.5, zScore: 5.2 },
      { id: "q2", lat: -15, lon: -130, value: -18.1, zScore: -4.7 },
    ];
    const onSphere = projectQcOutlierMarkers(markers, makeNativeCtx("sphere"));
    expect(onSphere).toHaveLength(2);
    for (const m of onSphere) {
      expect(Math.hypot(...m.position)).toBeCloseTo(1.014, 4);
    }

    const onFlat = projectQcOutlierMarkers(markers, makeNativeCtx("flat"));
    expect(onFlat).toHaveLength(2);
    for (const m of onFlat) {
      expect(m.position[2]).toBeCloseTo(0.018, 5);
    }

    const onVol = projectQcOutlierMarkers(markers, makeNativeCtx("volume"));
    expect(onVol).toHaveLength(2);
    for (const m of onVol) {
      expect(m.position[1]).toBeCloseTo(0.518, 5);
    }
  });
});

describe("ImageExportStore & Zero-Flicker MP4 Studio Veil", () => {
  beforeEach(() => {
    useImageExportStore.setState({
      isExportingVideo: false,
      frozenBackdropUrl: null,
      exportVideoProgress: null,
    });
  });

  afterEach(() => {
    useImageExportStore.setState({
      isExportingVideo: false,
      frozenBackdropUrl: null,
      exportVideoProgress: null,
    });
  });

  it("manages frozenBackdropUrl lifecycle cleanly in ImageExportStore", () => {
    expect(useImageExportStore.getState().frozenBackdropUrl).toBeNull();
    const fakeUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
    useImageExportStore.getState().setFrozenBackdropUrl(fakeUrl);
    expect(useImageExportStore.getState().frozenBackdropUrl).toBe(fakeUrl);
    useImageExportStore.getState().setFrozenBackdropUrl(null);
    expect(useImageExportStore.getState().frozenBackdropUrl).toBeNull();
  });

  it("renders RecordingStudioHud with 100% opaque zero-flicker veil and static frozen backdrop image", () => {
    const fakeUrl = "data:image/jpeg;base64,TESTBACKDROP";
    useImageExportStore.setState({
      isExportingVideo: true,
      frozenBackdropUrl: fakeUrl,
      exportVideoProgress: { current: 12, total: 60, stage: "Rendering 2020-06" },
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(
        React.createElement(RecordingStudioHud, {
          zh: false,
          modeLabel: "Orbit",
          resolution: "720p",
          fps: 12,
        })
      );
    });

    const veil = document.body.querySelector('[data-testid="recording-studio-veil"]') as HTMLElement | null;
    expect(veil).not.toBeNull();
    expect(veil!.className).toContain("bg-[#e6edf5]");
    expect(veil!.className).toContain("dark:bg-[#080d18]");
    // Must NEVER use translucent background over live WebGPU canvas!
    expect(veil!.className).not.toContain("bg-background/");
    expect(veil!.className).not.toContain("backdrop-blur");

    const bgImg = veil!.querySelector('img[aria-hidden="true"]') as HTMLImageElement | null;
    expect(bgImg).not.toBeNull();
    expect(bgImg!.getAttribute("src")).toBe(fakeUrl);
    expect(bgImg!.className).toContain("blur-xl");

    act(() => {
      root.unmount();
    });
    host.remove();
  });

  it("enforces start/end zero-flicker sequencing in ExportCanvas.tsx", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../components/elements/ExportCanvas.tsx"), "utf8");
    const captureIdx = src.indexOf("captureFrozenViewportBackdrop(gl, scene, camera)");
    const setExportingTrueIdx = src.indexOf("isExportingVideo: true,");
    const setQualityIdx = src.indexOf("setQuality(ex.preview ? 180 : 520)");
    const restoreSizeIdx = src.lastIndexOf("gl.setSize(origSize.x, origSize.y, false);");
    const clearVeilIdx = src.indexOf("frozenBackdropUrl: null");

    expect(captureIdx).toBeGreaterThan(-1);
    expect(setExportingTrueIdx).toBeGreaterThan(captureIdx);
    expect(setQualityIdx).toBeGreaterThan(setExportingTrueIdx);
    expect(clearVeilIdx).toBeGreaterThan(-1);
    // In MP4 finally block, gl.setSize + gl.render + waitReactFlush occur BEFORE clearing frozenBackdropUrl/isExportingVideo
    const mp4FinallyStart = src.indexOf("Restore scene overlays, controls, quality, and WebGPU swapchain");
    const mp4FinallyChunk = src.slice(mp4FinallyStart, mp4FinallyStart + 1500);
    expect(mp4FinallyChunk.indexOf("isExportingVideo: false")).toBeGreaterThan(-1);
    expect(mp4FinallyChunk.indexOf("gl.setSize(origSize.x, origSize.y, false)")).toBeLessThan(
      mp4FinallyChunk.indexOf("isExportingVideo: false")
    );
    expect(mp4FinallyChunk.indexOf("await waitReactFlush()")).toBeLessThan(
      mp4FinallyChunk.indexOf("isExportingVideo: false")
    );
    expect(mp4FinallyChunk).toContain("gl.render(scene, camera)");
    expect(mp4FinallyChunk).toContain("frozenBackdropUrl: null");
    expect(restoreSizeIdx).toBeGreaterThan(-1);
    // Stipple synchronization guard: 2-rAF waitFrames(2) flush occurs before captureWebGPUFrame in MP4 & Multi-Panel loops
    expect(src.split("await waitFrames(2)").length - 1).toBeGreaterThanOrEqual(2);
  });
});

describe("Dynamic High-Latitude Seam Split, Volume Depth Z, Clipping & Static 2D MP4 Guard", () => {
  it("computes latitude-aware maxDx and prevents horizontal Arctic streaks at lat=80° on Sinusoidal & Mollweide", () => {
    const sinuCtx = makeProjectedFlatCtx("sinu", 0);
    const mollCtx = makeProjectedFlatCtx("moll", 0);

    const sinuEqMaxDx = computeProjectionSeamMaxDx(0, sinuCtx);
    const sinu80MaxDx = computeProjectionSeamMaxDx(80, sinuCtx);
    const moll80MaxDx = computeProjectionSeamMaxDx(80, mollCtx);

    expect(sinuEqMaxDx).toBeCloseTo(0.55, 2);
    expect(sinu80MaxDx).toBeGreaterThanOrEqual(0.10);
    expect(sinu80MaxDx).toBeLessThan(0.20);
    expect(moll80MaxDx).toBeGreaterThanOrEqual(0.10);
    expect(moll80MaxDx).toBeLessThan(0.25);

    const arcticAntimeridianBox = { latMin: 78, latMax: 82, lonMin: 160, lonMax: -150 };

    for (const [ctx, maxAllowedDx] of [
      [sinuCtx, sinu80MaxDx],
      [mollCtx, moll80MaxDx],
    ] as const) {
      const res = buildRegionBoxPolylines(arcticAntimeridianBox, ctx, 32);
      // Both north (82°) and south (78°) parallels MUST split cleanly at ±180° (>= 6 polylines total)
      expect(res.polylines.length).toBeGreaterThanOrEqual(6);
      for (const poly of res.polylines) {
        for (let i = 1; i < poly.length; i++) {
          expect(Math.abs(poly[i][0] - poly[i - 1][0])).toBeLessThanOrEqual(maxAllowedDx + 0.05);
        }
      }
    }
  });

  it("maps QC outlier Volume depth Z cleanly for flipVerticalZ=true (ocean) and flipVerticalZ=false (atmosphere) + zRange clip", () => {
    // Direct pure helper checks
    const oceanTop = mapVolumeDepthToLocalZ({ depthIdx: 0, nz: 11, halfZ: 1, flipVerticalZ: true });
    const oceanMid = mapVolumeDepthToLocalZ({ depthIdx: 5, nz: 11, halfZ: 1, flipVerticalZ: true });
    const oceanBot = mapVolumeDepthToLocalZ({ depthIdx: 10, nz: 11, halfZ: 1, flipVerticalZ: true });
    expect(oceanTop.lz).toBeCloseTo(1.0, 5);
    expect(oceanMid.lz).toBeCloseTo(0.0, 5);
    expect(oceanBot.lz).toBeCloseTo(-1.0, 5);
    expect(oceanBot.clipped).toBe(false);

    const atmBot = mapVolumeDepthToLocalZ({ depthIdx: 0, nz: 11, halfZ: 1, flipVerticalZ: false });
    const atmMid = mapVolumeDepthToLocalZ({ depthIdx: 5, nz: 11, halfZ: 1, flipVerticalZ: false });
    const atmTop = mapVolumeDepthToLocalZ({ depthIdx: 10, nz: 11, halfZ: 1, flipVerticalZ: false });
    expect(atmBot.lz).toBeCloseTo(-1.0, 5);
    expect(atmMid.lz).toBeCloseTo(0.0, 5);
    expect(atmTop.lz).toBeCloseTo(1.0, 5);

    const markers = [
      { id: "shallow", lat: 10, lon: 120, depthIdx: 0, value: 25, zScore: 4.5 },
      { id: "mid", lat: 10, lon: 120, depthIdx: 5, value: 12, zScore: 4.8 },
      { id: "deep", lat: 10, lon: 120, depthIdx: 10, value: 2, zScore: 5.1 },
    ];

    // Ocean depth volume (Rx(-90°): world Y = lz)
    const oceanCtx = makeNativeCtx("volume", {
      shape: { x: 2, y: 1, z: 2 },
      isDepthVolume: true,
      flipDepthZ: true,
      nz: 11,
    });
    const oceanProj = projectQcOutlierMarkers(markers, oceanCtx);
    expect(oceanProj).toHaveLength(3);
    expect(oceanProj[0].position[1]).toBeCloseTo(1.0, 5);
    expect(oceanProj[1].position[1]).toBeCloseTo(0.0, 5);
    expect(oceanProj[2].position[1]).toBeCloseTo(-1.0, 5);

    // Atmospheric height volume (positive-up: flipDepthZ = false)
    const atmCtx = makeNativeCtx("volume", {
      shape: { x: 2, y: 1, z: 2 },
      isDepthVolume: true,
      flipDepthZ: false,
      nz: 11,
    });
    const atmProj = projectQcOutlierMarkers(markers, atmCtx);
    expect(atmProj).toHaveLength(3);
    expect(atmProj[0].position[1]).toBeCloseTo(-1.0, 5);
    expect(atmProj[1].position[1]).toBeCloseTo(0.0, 5);
    expect(atmProj[2].position[1]).toBeCloseTo(1.0, 5);

    // Active zRange clip [-0.5, 0.5] keeps only mid-depth outlier (zNorm = 0), clips surface & deep
    const clippedProj = projectQcOutlierMarkers(markers, {
      ...oceanCtx,
      zRange: [-0.5, 0.5],
    });
    expect(clippedProj).toHaveLength(1);
    expect(clippedProj[0].position[1]).toBeCloseTo(0.0, 5);

    // Physical `depth` fallback via ctx.zArray (when depthIdx is absent, e.g. QcOutlierMarker.depth)
    const physMarkers = [
      { id: "surf", lat: 10, lon: 120, depth: 0, value: 24, zScore: 4.3 },
      { id: "abyss", lat: 10, lon: 120, depth: 4000, value: 1.5, zScore: -4.9 },
    ];
    const physProj = projectQcOutlierMarkers(physMarkers, {
      ...oceanCtx,
      zArray: [0, 500, 1000, 2000, 4000],
      nz: 5,
    });
    expect(physProj).toHaveLength(2);
    expect(physProj[0].position[1]).toBeCloseTo(1.0, 5);
    expect(physProj[1].position[1]).toBeCloseTo(-1.0, 5);
  });

  it("clips Volume stippling by zRange and valueRange, and maps coarsened Zarr grids across all 4 quadrants", () => {
    const nz = 5;
    const ny = 20;
    const nx = 40;
    const rawY = Float32Array.from({ length: ny }, (_, i) => -85.5 + i * 9);
    const rawX = Float32Array.from({ length: nx }, (_, i) => -175.5 + i * 9);
    const sig3D = new Uint8Array(nz * ny * nx);
    sig3D.fill(1);

    // zRange clip: zLayerIdx = 0 has zNorm = -1, outside [0, 1] -> clipped to 0 points
    const volClippedOut = sampleStipplingPositions({
      sigMask: sig3D,
      ny,
      nx,
      rawYArray: rawY,
      xArray: rawX,
      ctx: makeNativeCtx("volume", { zRange: [0, 1] }),
      zLayerIdx: 0,
    });
    expect(volClippedOut.count).toBe(0);

    // zLayerIdx = 4 has zNorm = +1, inside [0, 1] -> visible
    const volClippedIn = sampleStipplingPositions({
      sigMask: sig3D,
      ny,
      nx,
      rawYArray: rawY,
      xArray: rawX,
      ctx: makeNativeCtx("volume", { zRange: [0, 1] }),
      zLayerIdx: 4,
    });
    expect(volClippedIn.count).toBeGreaterThan(20);

    // valueRange clip: only right half (xi >= nx/2) has high values 90, left half has 10
    const fieldVals = new Float32Array(nz * ny * nx);
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          fieldVals[z * ny * nx + y * nx + x] = x >= nx / 2 ? 90 : 10;
        }
      }
    }
    const volValClipped = sampleStipplingPositions({
      sigMask: sig3D,
      ny,
      nx,
      rawYArray: rawY,
      xArray: rawX,
      ctx: makeNativeCtx("volume"),
      zLayerIdx: 0,
      fieldValues: fieldVals,
      valueScale: { minVal: 0, maxVal: 100 },
      valueRange: [0.6, 1.0],
    });
    expect(volValClipped.count).toBeGreaterThan(10);
    // Every kept point must come from eastern half (world x > 0)
    for (let i = 0; i < volValClipped.count; i++) {
      expect(volValClipped.positions[i * 3]).toBeGreaterThan(-0.05);
    }

    // Coarsened Zarr grid: full coords are 180x360 while mask is coarsened 90x180 -> must span all 4 quadrants!
    const fullY = Float32Array.from({ length: 180 }, (_, i) => -89.5 + i);
    const fullX = Float32Array.from({ length: 360 }, (_, i) => -179.5 + i);
    const coarseMask = new Uint8Array(90 * 180);
    coarseMask.fill(1);
    const coarseRes = sampleStipplingPositions({
      sigMask: coarseMask,
      ny: 90,
      nx: 180,
      rawYArray: fullY,
      xArray: fullX,
      ctx: makeNativeCtx("flat"),
    });
    let hasNE = false, hasNW = false, hasSE = false, hasSW = false;
    for (let i = 0; i < coarseRes.count; i++) {
      const px = coarseRes.positions[i * 3];
      const py = coarseRes.positions[i * 3 + 1];
      if (px > 0.3 && py > 0.15) hasNE = true;
      if (px < -0.3 && py > 0.15) hasNW = true;
      if (px > 0.3 && py < -0.15) hasSE = true;
      if (px < -0.3 && py < -0.15) hasSW = true;
    }
    expect(hasNE && hasNW && hasSE && hasSW).toBe(true);
  });

  it("lifts flat markers above displaceFaces surface and clamps polar border bleed", () => {
    const displacedFlatCtx = makeNativeCtx("flat", {
      displaceFaces: true,
      displacement: 4,
    });
    const m = projectQcOutlierMarkers([{ id: "d1", lat: 15, lon: 120 }], displacedFlatCtx);
    expect(m).toHaveLength(1);
    expect(m[0].position[2]).toBeCloseTo(0.018 + (0.05 * 4 + 0.015), 5);

    const npCtx = makeProjectedFlatCtx("stere_np", 0);
    // Southern hemisphere marker must be rejected (zero bleed past equator)
    expect(projectQcOutlierMarkers([{ id: "sh", lat: -5, lon: 10 }], npCtx)).toHaveLength(0);
    // Northern hemisphere marker stays strictly inside [-1, 1]
    const nh = projectQcOutlierMarkers([{ id: "nh", lat: 70, lon: 45 }], npCtx);
    expect(nh).toHaveLength(1);
    expect(Math.abs(nh[0].position[0])).toBeLessThanOrEqual(1);
    expect(Math.abs(nh[0].position[1])).toBeLessThanOrEqual(1);
  });

  it("disables Time/Depth sweeps for static 2D derived fields in MP4 & Multi-Panel exports and gates 3D views", () => {
    // Static 2D derived field: [1, 180, 360] -> both sweeps disabled, Sphere falls back to orbit!
    const static2DCaps = resolveExportSweepCapabilities({
      analysisMode: true,
      analysisShape: [1, 180, 360],
      temporalMode: "annual",
      hasTimeSeries: true,
      hasDepthProfile: true,
    });
    expect(static2DCaps).toEqual({
      isStatic2DDerived: true,
      canTimeSweep: false,
      canDepthSweep: false,
    });
    expect(
      resolveEffectiveAnimMode("time", "sphere", {
        hasTime: static2DCaps.canTimeSweep,
        hasDepth: static2DCaps.canDepthSweep,
      })
    ).toBe("orbit");
    expect(isActiveField3D(false, true, [1, 180, 360])).toBe(false);
    expect(isActiveField3D(false, true, [180, 360])).toBe(false);

    // Multi-depth 3D derived field: [20, 180, 360] -> depth sweep allowed, collapsed time sweep blocked!
    const derived3DCaps = resolveExportSweepCapabilities({
      analysisMode: true,
      analysisShape: [20, 180, 360],
      temporalMode: "annual",
      hasTimeSeries: true,
      hasDepthProfile: true,
    });
    expect(derived3DCaps).toEqual({
      isStatic2DDerived: false,
      canTimeSweep: false,
      canDepthSweep: true,
    });
    expect(isActiveField3D(false, true, [20, 180, 360])).toBe(true);

    // Raw 4D dataset: both sweeps preserved
    const rawCaps = resolveExportSweepCapabilities({
      analysisMode: false,
      analysisShape: [],
      temporalMode: "raw",
      hasTimeSeries: true,
      hasDepthProfile: true,
    });
    expect(rawCaps).toEqual({
      isStatic2DDerived: false,
      canTimeSweep: true,
      canDepthSweep: true,
    });
  });
});
