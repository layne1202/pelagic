import { describe, expect, it, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { usePlotStore } from "@/stores/PlotStore";
import {
  buildTransectWorldSegments,
  projectTransectPointToWorld,
  type TransectProjectionContext,
} from "@/components/plots/TransectLineOverlay";
import { computeVolumeLonShift, DEFAULT_CENTRAL_LON } from "@/data/geo/projectionPresets";

describe("A->B Transect Volume return flow (PlotStore)", () => {
  beforeEach(() => {
    usePlotStore.setState({
      plotType: "volume",
      useOrtho: false,
      showCrossSection: true,
      crossSectionAxis: "y",
      showSliceX: false,
      showSliceY: true,
      showSliceZ: false,
      transectMode: false,
      transectPoints: [],
      transectReturnView: null,
    });
  });

  it("remembers Volume view when switching to Flat for picking and automatically returns to Volume after picking point B", () => {
    const ps = usePlotStore.getState();
    // Simulate CrossSectionPanel A->B button entering pick flow from Volume
    usePlotStore.setState({
      transectReturnView: { plotType: ps.plotType, useOrtho: ps.useOrtho },
      plotType: "flat",
      useOrtho: true,
    });
    usePlotStore.getState().setTransectMode(true);

    expect(usePlotStore.getState().plotType).toBe("flat");
    expect(usePlotStore.getState().useOrtho).toBe(true);
    expect(usePlotStore.getState().transectMode).toBe(true);

    // Pick point A -> still on Flat waiting for point B
    usePlotStore.getState().addTransectPoint({ lon: 140, lat: 30 });
    expect(usePlotStore.getState().plotType).toBe("flat");
    expect(usePlotStore.getState().transectPoints).toHaveLength(1);
    expect(usePlotStore.getState().transectMode).toBe(true);

    // Pick point B -> automatically returns to Volume (perspective), opens transect cross-section, exits transectMode
    usePlotStore.getState().addTransectPoint({ lon: -140, lat: 10 });
    const after = usePlotStore.getState();
    expect(after.plotType).toBe("volume");
    expect(after.useOrtho).toBe(false);
    expect(after.showCrossSection).toBe(true);
    expect(after.crossSectionAxis).toBe("transect");
    expect(after.transectMode).toBe(false);
    expect(after.transectReturnView).toBeNull();
    expect(after.transectPoints).toHaveLength(2);
    expect(after.showSliceX).toBe(false);
    expect(after.showSliceY).toBe(false);
    expect(after.showSliceZ).toBe(false);
  });

  it("restores Volume view cleanly if user cancels A->B picking via Esc before selecting point B", () => {
    usePlotStore.setState({
      transectReturnView: { plotType: "volume", useOrtho: false },
      plotType: "flat",
      useOrtho: true,
      transectMode: true,
      transectPoints: [{ lon: 140, lat: 30 }],
    });

    usePlotStore.getState().setTransectMode(false);
    const after = usePlotStore.getState();
    expect(after.plotType).toBe("volume");
    expect(after.useOrtho).toBe(false);
    expect(after.transectReturnView).toBeNull();
    expect(after.transectMode).toBe(false);
  });

  it("keeps Sphere or Flat view unchanged when transect picking started there without transectReturnView", () => {
    usePlotStore.setState({
      plotType: "sphere",
      useOrtho: true,
      transectReturnView: null,
      transectMode: true,
      transectPoints: [],
    });

    usePlotStore.getState().addTransectPoint({ lon: 120, lat: 20 });
    usePlotStore.getState().addTransectPoint({ lon: 160, lat: 20 });
    expect(usePlotStore.getState().plotType).toBe("sphere");
    expect(usePlotStore.getState().useOrtho).toBe(true);
    expect(usePlotStore.getState().crossSectionAxis).toBe("transect");
  });
});

describe("A->B Transect 3D Volume top-surface projection & seam splitting", () => {
  const lonShift = computeVolumeLonShift({
    lonMinDeg: -179.75,
    lonMaxDeg: 179.75,
    is360Deg: false,
    centralLon: DEFAULT_CENTRAL_LON, // -160°W Pacific center
  });

  const baseVolumeCtx: TransectProjectionContext = {
    plotType: "volume",
    shape: { x: 2, y: 1.5, z: 2 },
    borderCompatible: true,
    xBounds: [-180, 180],
    yBounds: [-90, 90],
    unwrappedX: null,
    yArrayAsc: null,
    nonUniformY: false,
    globalLon: true,
    useProjected: false,
    projForward: null,
    isDepthVolume: true,
    flipDepthZ: true,
    lonShift,
    xRange: [-1, 1],
    yRange: [-1, 1],
    zRange: [-1, 1],
  };

  it("places A and B points strictly on the TOP surface of a Pacific-centered 3D Depth Volume", () => {
    // At centralLon = -160°W, (-160, 0) must land at x = 0, z = 0, y = halfZ + lift = 1.016
    const center = projectTransectPointToWorld(-160, 0, baseVolumeCtx, 0.016);
    expect(center).not.toBeNull();
    expect(center!.x).toBeCloseTo(0, 3);
    expect(center!.z).toBeCloseTo(0, 3);
    expect(center!.y).toBeCloseTo(1.016, 6);

    // North latitude maps to negative world Z because DataCube applies Rx(-90°): (lx, ly, lz) -> (lx, +lz, -ly)
    const north = projectTransectPointToWorld(-160, 45, baseVolumeCtx, 0.016);
    expect(north).not.toBeNull();
    expect(north!.z).toBeLessThan(0);
    expect(north!.y).toBeCloseTo(1.016, 6);

    // When top zRange is cropped (zRange = [-0.4, 1.0], flipDepthZ = true), surface drops to +0.4 * halfZ + lift
    const cropped = projectTransectPointToWorld(
      -160,
      0,
      { ...baseVolumeCtx, zRange: [-0.4, 1.0] },
      0.012
    );
    expect(cropped).not.toBeNull();
    expect(cropped!.y).toBeCloseTo(0.412, 6);
  });

  it("builds continuous great-circle segments across the Pacific dateline without spurious wrap streaks", () => {
    // Trans-Pacific transect: Tokyo (140°E, 35°N) -> Hawaii (-155°W, 20°N), crossing 180° inside the centered Pacific
    const segs = buildTransectWorldSegments(
      { lon: 140, lat: 35 },
      { lon: -155, lat: 20 },
      baseVolumeCtx,
      64,
      0.012
    );
    expect(segs.length).toBeGreaterThan(60 * 6);
    for (let i = 0; i < segs.length; i += 6) {
      const x0 = segs[i];
      const y0 = segs[i + 1];
      const x1 = segs[i + 3];
      const y1 = segs[i + 4];
      expect(y0).toBeCloseTo(1.012, 6);
      expect(y1).toBeCloseTo(1.012, 6);
      // Every segment step must be small (zero full-width seam jump!)
      expect(Math.abs(x1 - x0)).toBeLessThan(0.2);
    }

    // Transect crossing the Volume's outer wrap edge (~20°E when centralLon=-160°W) splits cleanly with zero streak
    const edgeSegs = buildTransectWorldSegments(
      { lon: 5, lat: 10 },
      { lon: 35, lat: 10 },
      baseVolumeCtx,
      48,
      0.012
    );
    expect(edgeSegs.length).toBeGreaterThan(0);
    for (let i = 0; i < edgeSegs.length; i += 6) {
      expect(Math.abs(edgeSegs[i + 3] - edgeSegs[i])).toBeLessThan(0.4);
    }
  });

  it("wires CrossSectionPanel A->B and Re-pick buttons to save transectReturnView before switching to Flat", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../components/elements/CrossSectionPanel.tsx"),
      "utf8"
    );
    expect(src).toContain("transectReturnView");
    const matches = src.match(/transectReturnView:\s*\{\s*plotType:/g) ?? [];
    expect(matches.length).toBe(2);
  });
});
