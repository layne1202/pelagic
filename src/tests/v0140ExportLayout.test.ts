import { describe, it, expect, beforeEach } from "vitest";
import * as THREE from "three";
import {
  applyCameraPoseToCamera,
  computeCinematicCameraPose,
  computeTightExportCameraScale,
  getAvailableAnimModes,
  resolveEffectiveAnimMode,
  type BaseCameraPose,
  type ConcreteAnimMode,
} from "@/lib/cinematicCamera";
import {
  buildFigureSvg,
  buildProjectedCartography,
  computeFigureLayout,
  getExportPalette,
  validateFigureLayout,
  type ExportBackdrop,
  type ExportPlotKind,
  type FigureLayoutMode,
} from "@/lib/figureExport";
import { useImageExportStore, type AnimLayoutMode } from "@/stores/ImageExportStore";

describe("v0.14.0 Export Layout Store Contract & FlatMap Animation Modes", () => {
  beforeEach(() => {
    useImageExportStore.setState({ animLayout: "compact" });
  });

  it("defaults animLayout to compact (Plan B) and switches cleanly across compact / side / cinema", () => {
    expect(useImageExportStore.getState().animLayout).toBe("compact");
    const modes: AnimLayoutMode[] = ["side", "cinema", "compact"];
    for (const m of modes) {
      useImageExportStore.getState().setAnimLayout(m);
      expect(useImageExportStore.getState().animLayout).toBe(m);
    }
  });

  it("restricts FlatMap getAvailableAnimModes strictly to time & depth (zero Ken Burns / Pan & Zoom)", () => {
    const combos: Array<{ hasTime: boolean; hasDepth: boolean; expected: ConcreteAnimMode[] }> = [
      { hasTime: true, hasDepth: true, expected: ["time", "depth"] },
      { hasTime: true, hasDepth: false, expected: ["time"] },
      { hasTime: false, hasDepth: true, expected: ["depth"] },
      { hasTime: false, hasDepth: false, expected: [] },
    ];
    for (const c of combos) {
      const ids = getAvailableAnimModes("flat", { hasTime: c.hasTime, hasDepth: c.hasDepth }).map((m) => m.id);
      expect(ids).toEqual(c.expected);
      expect(ids).not.toContain("cinematic_flyover");
      expect(ids).not.toContain("pan_zoom_tour");
      expect(ids).not.toContain("orbit");
      expect(ids).not.toContain("polar_spiral");
    }

    // Fallback resolution always returns a valid ConcreteAnimMode
    expect(resolveEffectiveAnimMode("cinematic_flyover", "flat", { hasTime: true, hasDepth: true })).toBe("time");
    expect(resolveEffectiveAnimMode("pan_zoom_tour", "flat", { hasTime: false, hasDepth: true })).toBe("depth");
    expect(resolveEffectiveAnimMode("auto", "flat", { hasTime: false, hasDepth: false })).toBe("time");
  });
});

describe("v0.14.0 Tight Zero-Clip 3D Export Camera Framing (computeTightExportCameraScale)", () => {
  const aspect16x9 = 16 / 9;
  const fovDeg = 50;
  const orthoFrustumH = 50;
  const targetFill = 0.84;

  function measureActualMaxNdcWithThreeCamera(params: {
    viewKind: "volume" | "sphere";
    mode: ConcreteAnimMode;
    scaledBase: BaseCameraPose;
    boxHalfExtents: [number, number, number];
    aspect: number;
  }): number {
    const { viewKind, mode, scaledBase, boxHalfExtents, aspect } = params;
    const cam: THREE.PerspectiveCamera | THREE.OrthographicCamera = scaledBase.isOrtho
      ? new THREE.OrthographicCamera(
          (-orthoFrustumH * aspect) / 2,
          (orthoFrustumH * aspect) / 2,
          orthoFrustumH / 2,
          -orthoFrustumH / 2,
          0.05,
          500
        )
      : new THREE.PerspectiveCamera(fovDeg, aspect, 0.05, 500);

    const pad = 1.16;
    const [hx, hy, hz] = [boxHalfExtents[0] * pad, boxHalfExtents[1] * pad, boxHalfExtents[2] * pad];
    const corners: THREE.Vector3[] = [];
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        for (const sz of [-1, 1]) {
          corners.push(new THREE.Vector3(sx * hx, sy * hy, sz * hz));
        }
      }
    }

    const sampleCount = mode === "time" || mode === "depth" ? 1 : 13;
    let maxNdc = 0;

    for (let i = 0; i < sampleCount; i++) {
      const t = sampleCount > 1 ? i / (sampleCount - 1) : 0;
      const pose = computeCinematicCameraPose({
        mode,
        viewKind,
        t,
        base: scaledBase,
        orbitDeg: 360,
      });
      applyCameraPoseToCamera(cam, pose, scaledBase);

      if (viewKind === "volume") {
        for (const corner of corners) {
          const p = corner.clone().project(cam);
          maxNdc = Math.max(maxNdc, Math.abs(p.x), Math.abs(p.y));
        }
      } else {
        // Sample 26 points on the R = 1.11 bounding sphere + exact right/up tangent silhouette points
        const R = 1.11;
        const right = new THREE.Vector3(1, 0, 0).transformDirection(cam.matrixWorld);
        const up = new THREE.Vector3(0, 1, 0).transformDirection(cam.matrixWorld);
        const fwd = new THREE.Vector3(0, 0, -1).transformDirection(cam.matrixWorld);
        const dist = cam.position.length();
        const sinA = scaledBase.isOrtho ? 0 : Math.min(0.99, R / Math.max(R + 0.01, dist));
        const cosA = Math.sqrt(Math.max(0, 1 - sinA * sinA));
        // True silhouette ring facing camera
        for (let k = 0; k < 24; k++) {
          const phi = (k / 24) * Math.PI * 2;
          const pt = new THREE.Vector3()
            .addScaledVector(fwd, -R * sinA)
            .addScaledVector(right, R * cosA * Math.cos(phi))
            .addScaledVector(up, R * cosA * Math.sin(phi));
          const p = pt.project(cam);
          maxNdc = Math.max(maxNdc, Math.abs(p.x), Math.abs(p.y));
        }
      }
    }
    return maxNdc;
  }

  it("enlarges loose desktop cameras cleanly and guarantees zero clipping across all Volume modes (Ortho & Perspective)", () => {
    const boxHalfExtents: [number, number, number] = [1.0, 0.55, 0.35];
    const looseOrtho: BaseCameraPose = {
      position: new THREE.Vector3(-4.5, 3.2, 4.5),
      target: new THREE.Vector3(0, 0, 0),
      up: new THREE.Vector3(0, 1, 0),
      isOrtho: true,
      baseZoom: 11, // Loose desktop zoom (~48% frame fill)
    };
    const loosePersp: BaseCameraPose = {
      position: new THREE.Vector3(-4.8, 3.4, 4.8),
      target: new THREE.Vector3(0, 0, 0),
      up: new THREE.Vector3(0, 1, 0),
      isOrtho: false,
      baseZoom: 1,
    };

    const modes: ConcreteAnimMode[] = [
      "time",
      "depth",
      "orbit",
      "cinematic_flyover",
      "polar_spiral",
      "pendulum_showcase",
      "depth_orbit",
    ];

    for (const base of [looseOrtho, loosePersp]) {
      for (const mode of modes) {
        const scale = computeTightExportCameraScale({
          viewKind: "volume",
          mode,
          base,
          boxHalfExtents,
          aspect: aspect16x9,
          fovDeg,
          orthoFrustumH,
          orbitDeg: 360,
          targetFill,
        });

        expect(scale, `volume/${base.isOrtho ? "ortho" : "persp"}/${mode}`).toBeGreaterThan(1.05);
        expect(scale).toBeLessThanOrEqual(2.25);

        const scaledBase: BaseCameraPose = base.isOrtho
          ? { ...base, baseZoom: base.baseZoom * scale }
          : {
              ...base,
              position: base.target.clone().add(base.position.clone().sub(base.target).divideScalar(scale)),
            };

        const actualMaxNdc = measureActualMaxNdcWithThreeCamera({
          viewKind: "volume",
          mode,
          scaledBase,
          boxHalfExtents,
          aspect: aspect16x9,
        });

        // Zero clipping across ALL 13 sampled frames!
        expect(actualMaxNdc, `maxNdc volume/${base.isOrtho ? "ortho" : "persp"}/${mode}`).toBeLessThanOrEqual(
          targetFill + 0.005
        );
        // Tight framing achieved (subject enlarged well beyond loose ~48%)
        if (scale < 2.24) {
          expect(actualMaxNdc).toBeGreaterThanOrEqual(targetFill - 0.02);
        }
      }
    }
  });

  it("enlarges loose desktop cameras cleanly and guarantees zero limb clipping across all Sphere modes (Ortho & Perspective)", () => {
    const looseSphereOrtho: BaseCameraPose = {
      position: new THREE.Vector3(0, 0.35, 10),
      target: new THREE.Vector3(0, 0, 0),
      up: new THREE.Vector3(0, 1, 0),
      isOrtho: true,
      baseZoom: 11.5, // Loose desktop globe (~51% height)
    };
    const looseSpherePersp: BaseCameraPose = {
      position: new THREE.Vector3(0, 0.4, 5.4),
      target: new THREE.Vector3(0, 0, 0),
      up: new THREE.Vector3(0, 1, 0),
      isOrtho: false,
      baseZoom: 1,
    };

    const modes: ConcreteAnimMode[] = [
      "time",
      "orbit",
      "cinematic_flyover",
      "polar_spiral",
      "pendulum_showcase",
    ];

    for (const base of [looseSphereOrtho, looseSpherePersp]) {
      for (const mode of modes) {
        const scale = computeTightExportCameraScale({
          viewKind: "sphere",
          mode,
          base,
          boxHalfExtents: [1, 1, 1],
          aspect: aspect16x9,
          fovDeg,
          orthoFrustumH,
          orbitDeg: 360,
          targetFill,
        });

        expect(scale, `sphere/${base.isOrtho ? "ortho" : "persp"}/${mode}`).toBeGreaterThanOrEqual(0.65);
        expect(scale).toBeLessThanOrEqual(2.25);
        if (mode !== "cinematic_flyover") {
          expect(scale, `enlarge sphere/${base.isOrtho ? "ortho" : "persp"}/${mode}`).toBeGreaterThan(1.1);
        }

        const scaledBase: BaseCameraPose = base.isOrtho
          ? { ...base, baseZoom: base.baseZoom * scale }
          : {
              ...base,
              position: base.target.clone().add(base.position.clone().sub(base.target).divideScalar(scale)),
            };

        const actualMaxNdc = measureActualMaxNdcWithThreeCamera({
          viewKind: "sphere",
          mode,
          scaledBase,
          boxHalfExtents: [1, 1, 1],
          aspect: aspect16x9,
        });

        expect(actualMaxNdc, `maxNdc sphere/${base.isOrtho ? "ortho" : "persp"}/${mode}`).toBeLessThanOrEqual(
          targetFill + 0.005
        );
        if (scale > 0.66 && scale < 2.24) {
          expect(actualMaxNdc).toBeGreaterThanOrEqual(targetFill - 0.02);
        }
      }
    }
  });

  it("pulls back overly zoomed-in cameras smoothly and returns 1 for flat maps", () => {
    const tooCloseOrtho: BaseCameraPose = {
      position: new THREE.Vector3(0, 0, 10),
      target: new THREE.Vector3(0, 0, 0),
      up: new THREE.Vector3(0, 1, 0),
      isOrtho: true,
      baseZoom: 26, // Sphere would exceed NDC 1.15!
    };
    const scaleBack = computeTightExportCameraScale({
      viewKind: "sphere",
      mode: "orbit",
      base: tooCloseOrtho,
      boxHalfExtents: [1, 1, 1],
      aspect: aspect16x9,
      orthoFrustumH,
      targetFill,
    });
    expect(scaleBack).toBeLessThan(0.8);
    expect(scaleBack).toBeGreaterThanOrEqual(0.65);

    const flatScale = computeTightExportCameraScale({
      viewKind: "flat",
      mode: "time",
      base: tooCloseOrtho,
      boxHalfExtents: [1, 0.5, 0],
      aspect: aspect16x9,
    });
    expect(flatScale).toBe(1);
  });
});

describe("v0.14.0 Multi-Mode Publication Layout Engine (Compact Plan B, Side Plan A, Cinema Plan C)", () => {
  it("enforces compact 3D horizontal colorbar width <= 380 px at 1280×720 and generous ~575 px stage height", () => {
    for (const pk of ["volume", "sphere", "point-cloud"] as ExportPlotKind[]) {
      for (const lockLayout of [true, false]) {
        const layout = computeFigureLayout({
          width: 1280,
          height: 720,
          plotKind: pk,
          srcAspect: 1.5,
          title: "OXY",
          subtitle: "depth 5–5500 m",
          includeTitle: true,
          includeSubtitle: true,
          includeAxis: false,
          includeGraticule: false,
          includeColorbar: true,
          includeWatermark: false,
          cbarLoc: "bottom",
          cbarNum: 6,
          cbarTitle: "OXY [μmol kg⁻¹]",
          minVal: 0,
          maxVal: 391.3,
          extendArrows: true,
          discreteLevels: 0,
          isProjected: false,
          isPolar: false,
          lockLayout,
          layoutMode: "compact",
        });

        expect(validateFigureLayout(layout).ok, `${pk} lock=${lockLayout}`).toBe(true);
        expect(layout.colorbar).not.toBeNull();
        expect(layout.colorbar!.w, `${pk} lock=${lockLayout} cbW`).toBeLessThanOrEqual(380);
        expect(layout.colorbar!.w).toBeGreaterThanOrEqual(210);
        expect(layout.colorbar!.h).toBeLessThanOrEqual(12);
        expect(layout.mapRect.h).toBeGreaterThanOrEqual(560);
      }
    }
  });

  it("renders Plan A (side) cleanly on 3D views with left header, stacked horizontal-top vertical colorbar, and full expansion when header hidden", () => {
    const withHeader = computeFigureLayout({
      width: 1280,
      height: 720,
      plotKind: "volume",
      srcAspect: 1.3,
      title: "Dissolved Oxygen",
      subtitle: "depth 5–5500 m",
      includeTitle: true,
      includeSubtitle: true,
      includeAxis: false,
      includeGraticule: false,
      includeColorbar: true,
      includeWatermark: false,
      cbarLoc: "bottom",
      cbarNum: 6,
      cbarTitle: "OXY [μmol kg⁻¹]",
      minVal: 0,
      maxVal: 391.3,
      extendArrows: true,
      discreteLevels: 0,
      isProjected: false,
      isPolar: false,
      lockLayout: true,
      layoutMode: "side",
    });

    expect(validateFigureLayout(withHeader).ok).toBe(true);
    expect(withHeader.title?.align).toBe("left");
    expect(withHeader.subtitle?.align).toBe("left");
    expect(withHeader.colorbar?.orientation).toBe("vertical");
    expect(withHeader.colorbar?.titleStyle).toBe("horizontal-top");
    expect(withHeader.colorbar?.tickSide).toBe("right");
    expect(withHeader.colorbar?.titleRotateDeg).toBe(0);
    expect(withHeader.colorbar?.titleText).toBe("OXY");
    expect(withHeader.colorbar?.unitText).toBe("[μmol kg⁻¹]");
    // Verify generous >= 12px clearance above top tick / arrow
    const topTick = withHeader.colorbar!.tickBoxes[withHeader.colorbar!.tickBoxes.length - 1];
    expect(topTick.y - (withHeader.colorbar!.titleBox.y + withHeader.colorbar!.titleBox.h)).toBeGreaterThanOrEqual(12);

    // SVG export renders left-aligned title + stacked colorbar name & unit cleanly
    const svg = buildFigureSvg(
      withHeader,
      getExportPalette("paper"),
      "data:image/png;base64,AA==",
      null,
      ["#2b83ba", "#ffffbf", "#d7191c"]
    );
    expect(svg).toContain('text-anchor="start"');
    expect(svg).toContain(">OXY</text>");
    expect(svg).toContain(">[μmol kg⁻¹]</text>");
    expect(svg).not.toContain("NaN");
    expect(svg).not.toContain("undefined");

    // When BOTH title & subtitle are false, mapRect expands symmetrically across the left+center stage
    const noHeader = computeFigureLayout({
      width: 1280,
      height: 720,
      plotKind: "volume",
      srcAspect: 1.5,
      title: "Dissolved Oxygen",
      subtitle: "depth 5–5500 m",
      includeTitle: false,
      includeSubtitle: false,
      includeAxis: false,
      includeGraticule: false,
      includeColorbar: true,
      includeWatermark: false,
      cbarLoc: "bottom",
      cbarNum: 6,
      cbarTitle: "OXY [μmol kg⁻¹]",
      minVal: 0,
      maxVal: 391.3,
      extendArrows: true,
      discreteLevels: 0,
      isProjected: false,
      isPolar: false,
      lockLayout: true,
      layoutMode: "side",
    });
    expect(validateFigureLayout(noHeader).ok).toBe(true);
    expect(noHeader.title).toBeNull();
    expect(noHeader.subtitle).toBeNull();
    expect(noHeader.mapRect.w).toBeGreaterThan(withHeader.mapRect.w + 100);
    expect(noHeader.mapRect.x).toBeLessThan(withHeader.mapRect.x - 100);
  });

  it("renders Plan C (cinema) cleanly on 3D views with ~86% height stage, left gutter header, and compact 3–4 tick bottom-right colorbar", () => {
    const layout = computeFigureLayout({
      width: 1280,
      height: 720,
      plotKind: "sphere",
      srcAspect: 1.3,
      title: "Global Sea Surface fCO₂",
      subtitle: "2024-12 · Monthly Climatology",
      includeTitle: true,
      includeSubtitle: true,
      includeAxis: false,
      includeGraticule: false,
      includeColorbar: true,
      includeWatermark: false,
      cbarLoc: "bottom",
      cbarNum: 6,
      cbarTitle: "fCO₂ [μatm]",
      minVal: 120,
      maxVal: 600,
      extendArrows: true,
      discreteLevels: 0,
      isProjected: false,
      isPolar: false,
      lockLayout: true,
      layoutMode: "cinema",
    });

    expect(validateFigureLayout(layout).ok).toBe(true);
    expect(layout.title?.align).toBe("left");
    expect(layout.subtitle?.align).toBe("left");
    expect(layout.mapRect.h / 720).toBeGreaterThanOrEqual(0.83);
    expect(layout.colorbar).not.toBeNull();
    expect(layout.colorbar!.orientation).toBe("horizontal");
    expect(layout.colorbar!.w).toBeGreaterThanOrEqual(220);
    expect(layout.colorbar!.w).toBeLessThanOrEqual(280);
    expect(layout.colorbar!.h).toBeLessThanOrEqual(11);
    expect(layout.colorbar!.ticks.length).toBeGreaterThanOrEqual(3);
    expect(layout.colorbar!.ticks.length).toBeLessThanOrEqual(4);
    expect(layout.colorbar!.x).toBeGreaterThan(1280 * 0.65);
    expect(layout.colorbar!.y).toBeGreaterThan(720 * 0.88);
  });

  it("handles unitless/empty colorbar titles in side mode and compact/side/cinema on narrow canvases without collisions", () => {
    for (const cbarTitle of ["", "Mask", "Temperature (°C)"]) {
      const layout = computeFigureLayout({
        width: 1280,
        height: 720,
        plotKind: "volume",
        srcAspect: 1.2,
        title: "Test",
        subtitle: "",
        includeTitle: true,
        includeSubtitle: false,
        includeAxis: false,
        includeGraticule: false,
        includeColorbar: true,
        includeWatermark: true,
        cbarLoc: "bottom",
        cbarNum: 5,
        cbarTitle,
        minVal: 0,
        maxVal: 100,
        extendArrows: false,
        discreteLevels: 0,
        isProjected: false,
        isPolar: false,
        layoutMode: "side",
      });
      expect(validateFigureLayout(layout).ok, `side cbarTitle="${cbarTitle}"`).toBe(true);
    }

    for (const mode of ["compact", "side", "cinema"] as FigureLayoutMode[]) {
      for (const [w, h] of [[640, 480], [1000, 1000]] as Array<[number, number]>) {
        const layout = computeFigureLayout({
          width: w,
          height: h,
          plotKind: "sphere",
          srcAspect: 1.0,
          title: "Global Ocean Surface fCO₂ Concentration",
          subtitle: "2024-12 · Pacific Basin",
          includeTitle: true,
          includeSubtitle: true,
          includeAxis: false,
          includeGraticule: false,
          includeColorbar: true,
          includeWatermark: true,
          cbarLoc: "bottom",
          cbarNum: 6,
          cbarTitle: "Flux [mol m⁻² yr⁻¹]",
          minVal: -2.4e-9,
          maxVal: 2.4e-9,
          extendArrows: true,
          discreteLevels: 0,
          isProjected: false,
          isPolar: false,
          layoutMode: mode,
        });
        expect(validateFigureLayout(layout).ok, `${mode} ${w}x${h}`).toBe(true);
      }
    }
  });

  it("gracefully falls back FlatMap to compact even if side or cinema is requested", () => {
    for (const mode of ["side", "cinema"] as FigureLayoutMode[]) {
      const layout = computeFigureLayout({
        width: 1280,
        height: 720,
        plotKind: "flat",
        srcAspect: 2.0,
        title: "fCO₂",
        subtitle: "2024-12",
        includeTitle: true,
        includeSubtitle: true,
        includeAxis: true,
        includeGraticule: true,
        includeColorbar: true,
        includeWatermark: false,
        cbarLoc: "bottom",
        cbarNum: 6,
        cbarTitle: "fCO₂ [μatm]",
        minVal: 120,
        maxVal: 600,
        extendArrows: true,
        discreteLevels: 0,
        isProjected: false,
        isPolar: false,
        layoutMode: mode,
      });
      expect(layout.layoutMode).toBe("compact");
      expect(layout.title?.align).toBe("center");
      expect(validateFigureLayout(layout).ok).toBe(true);
    }
  });

  it("passes comprehensive zero-overlap / zero-OOB / zero-tick-collision matrix across compact, side, cinema × 720p/1080p × backdrops × header toggles × Flat/Volume/Sphere", () => {
    const layoutModes: FigureLayoutMode[] = ["compact", "side", "cinema"];
    const plotKinds: ExportPlotKind[] = ["flat", "volume", "sphere"];
    const resolutions: Array<[number, number]> = [
      [1280, 720],
      [1920, 1080],
    ];
    const backdrops: ExportBackdrop[] = ["paper", "dark", "transparent"];
    const headerCombos: Array<[boolean, boolean]> = [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ];

    const failures: string[] = [];
    let checked = 0;

    for (const layoutMode of layoutModes) {
      for (const plotKind of plotKinds) {
        for (const [w, h] of resolutions) {
          for (const [includeTitle, includeSubtitle] of headerCombos) {
            for (const backdrop of backdrops) {
              checked++;
              const srcAspect = plotKind === "flat" ? 2.0 : plotKind === "sphere" ? 1.0 : 1.35;
              const layout = computeFigureLayout({
                width: w,
                height: h,
                plotKind,
                srcAspect,
                title: "Global Ocean Dissolved Oxygen Concentration",
                subtitle: "depth 5–5500 m · 2024-12 · Pacific",
                includeTitle,
                includeSubtitle,
                includeAxis: plotKind === "flat",
                includeGraticule: plotKind === "flat",
                includeColorbar: true,
                includeWatermark: checked % 3 === 0,
                cbarLoc: "bottom",
                cbarNum: 6,
                cbarTitle: "OXY [μmol kg⁻¹]",
                minVal: 0,
                maxVal: 391.3,
                extendArrows: true,
                discreteLevels: checked % 4 === 0 ? 10 : 0,
                isProjected: false,
                isPolar: false,
                lockLayout: checked % 2 === 0,
                layoutMode,
              });

              const carto =
                plotKind === "flat"
                  ? buildProjectedCartography({
                      xMin: -180,
                      xMax: 180,
                      yMin: -90,
                      yMax: 90,
                      mapRect: layout.mapRect,
                      scale: layout.scale,
                      includeGraticule: true,
                      includeAxis: true,
                    })
                  : undefined;

              const val = validateFigureLayout(layout, carto);
              if (!val.ok) {
                failures.push(
                  `${layoutMode}/${plotKind}/${w}x${h}/t=${includeTitle},s=${includeSubtitle}/${backdrop}: overlaps=[${val.overlaps.join(",")}] oob=[${val.outOfBounds.join(",")}] ticks=${val.tickCollisions}`
                );
              }

              // Also validate SVG output on every backdrop
              if (checked % 4 === 0) {
                const svg = buildFigureSvg(
                  layout,
                  getExportPalette(backdrop),
                  "data:image/png;base64,AA==",
                  carto ?? null,
                  ["#2b83ba", "#ffffbf", "#d7191c"]
                );
                if (!svg.includes("<svg") || svg.includes("NaN") || svg.includes("undefined")) {
                  failures.push(`invalid SVG for ${layoutMode}/${plotKind}/${w}x${h}/${backdrop}`);
                }
              }
            }
          }
        }
      }
    }

    expect(checked).toBe(216);
    expect(failures).toEqual([]);
  });

  it("keeps locked-layout colorbar and header 100% invariant across varying srcAspect in side and cinema modes", () => {
    const aspects = [0.65, 1.0, 1.45, 2.0];
    for (const mode of ["side", "cinema"] as FigureLayoutMode[]) {
      const base = computeFigureLayout({
        width: 1280,
        height: 720,
        plotKind: "volume",
        srcAspect: aspects[0],
        title: "OXY",
        subtitle: "depth 5–5500 m",
        includeTitle: true,
        includeSubtitle: true,
        includeAxis: false,
        includeGraticule: false,
        includeColorbar: true,
        includeWatermark: false,
        cbarLoc: "bottom",
        cbarNum: 6,
        cbarTitle: "OXY [μmol kg⁻¹]",
        minVal: 0,
        maxVal: 391.3,
        extendArrows: true,
        discreteLevels: 0,
        isProjected: false,
        isPolar: false,
        lockLayout: true,
        layoutMode: mode,
      });
      for (const asp of aspects.slice(1)) {
        const cur = computeFigureLayout({
          width: 1280,
          height: 720,
          plotKind: "volume",
          srcAspect: asp,
          title: "OXY",
          subtitle: "depth 5–5500 m",
          includeTitle: true,
          includeSubtitle: true,
          includeAxis: false,
          includeGraticule: false,
          includeColorbar: true,
          includeWatermark: false,
          cbarLoc: "bottom",
          cbarNum: 6,
          cbarTitle: "OXY [μmol kg⁻¹]",
          minVal: 0,
          maxVal: 391.3,
          extendArrows: true,
          discreteLevels: 0,
          isProjected: false,
          isPolar: false,
          lockLayout: true,
          layoutMode: mode,
        });
        expect(validateFigureLayout(cur).ok, `${mode} asp=${asp}`).toBe(true);
        expect(cur.colorbar!.x).toBe(base.colorbar!.x);
        expect(cur.colorbar!.y).toBe(base.colorbar!.y);
        expect(cur.colorbar!.w).toBe(base.colorbar!.w);
        expect(cur.colorbar!.h).toBe(base.colorbar!.h);
        expect(cur.title!.x).toBe(base.title!.x);
        expect(cur.title!.y).toBe(base.title!.y);
      }
    }
  });
});
