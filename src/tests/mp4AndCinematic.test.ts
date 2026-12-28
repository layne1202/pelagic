import { describe, it, expect, beforeEach } from "vitest";
import * as THREE from "three";
import fs from "node:fs";
import path from "node:path";
import {
  applyCameraPoseToCamera,
  computeAntiMirrorFlip,
  computeCinematicCameraPose,
  computeStepSchedule,
  computeVolumeDepthRevealZRange,
  easeInOutCubic,
  getAvailableAnimModes,
  resolveEffectiveAnimMode,
  smootherstep,
  type BaseCameraPose,
  type CameraViewKind,
} from "@/lib/cinematicCamera";
import {
  computeFigureLayout,
  validateFigureLayout,
  type ColorbarLocation,
} from "@/lib/figureExport";
import { useImageExportStore } from "@/stores/ImageExportStore";

describe("View-adaptive cinematic camera modes (Item #19)", () => {
  it("exposes strictly view-appropriate modes for Volume, Sphere, and Flat", () => {
    const volModes = getAvailableAnimModes("volume", { hasTime: true, hasDepth: true }).map((m) => m.id);
    expect(volModes).toEqual([
      "time",
      "depth",
      "orbit",
      "orbit_sweep",
      "depth_orbit",
      "cinematic_flyover",
      "polar_spiral",
      "pendulum_showcase",
    ]);
    expect(volModes).not.toContain("pan_zoom_tour");

    const sphereModes = getAvailableAnimModes("sphere", { hasTime: true, hasDepth: true }).map((m) => m.id);
    expect(sphereModes).toEqual([
      "time",
      "depth",
      "orbit",
      "orbit_sweep",
      "cinematic_flyover",
      "polar_spiral",
      "pendulum_showcase",
    ]);
    expect(sphereModes).not.toContain("depth_orbit");
    expect(sphereModes).not.toContain("pan_zoom_tour");

    const flatModes = getAvailableAnimModes("flat", { hasTime: true, hasDepth: true }).map((m) => m.id);
    expect(flatModes).toEqual(["time", "depth"]);
    expect(flatModes).not.toContain("orbit");
    expect(flatModes).not.toContain("polar_spiral");
    expect(flatModes).not.toContain("pendulum_showcase");
    expect(flatModes).not.toContain("cinematic_flyover");
    expect(flatModes).not.toContain("pan_zoom_tour");

    // Respects missing time/depth dimensions cleanly (FlatMap has only data-driven time/depth modes)
    const flatStatic = getAvailableAnimModes("flat", { hasTime: false, hasDepth: false }).map((m) => m.id);
    expect(flatStatic).toEqual([]);

    // Auto fallback when switching plotType
    expect(resolveEffectiveAnimMode("depth_orbit", "flat", { hasTime: false, hasDepth: true })).toBe("depth");
    expect(resolveEffectiveAnimMode("cinematic_flyover", "flat", { hasTime: false, hasDepth: false })).toBe("time");
    expect(resolveEffectiveAnimMode("pan_zoom_tour", "sphere", { hasTime: false, hasDepth: false })).toBe("orbit");
    expect(resolveEffectiveAnimMode("auto", "volume", { hasTime: false, hasDepth: true })).toBe("depth");
  });

  it("produces smooth, finite, continuous trajectories with zero NaNs across ALL modes × views", () => {
    const scenarios: Array<{ viewKind: CameraViewKind; base: BaseCameraPose }> = [
      {
        viewKind: "volume",
        base: {
          position: new THREE.Vector3(-3.2, 2.3, 3.2),
          target: new THREE.Vector3(0, 0, 0),
          up: new THREE.Vector3(0, 1, 0),
          isOrtho: false,
          baseZoom: 1,
        },
      },
      {
        viewKind: "sphere",
        base: {
          position: new THREE.Vector3(0, 0.2, 2.68),
          target: new THREE.Vector3(0, 0, 0),
          up: new THREE.Vector3(0, 1, 0),
          isOrtho: false,
          baseZoom: 1,
        },
      },
      {
        viewKind: "sphere",
        base: {
          position: new THREE.Vector3(0, 0.4, 10),
          target: new THREE.Vector3(0, 0, 0),
          up: new THREE.Vector3(0, 1, 0),
          isOrtho: true,
          baseZoom: 18,
        },
      },
      {
        viewKind: "flat",
        base: {
          position: new THREE.Vector3(0, 0, 10),
          target: new THREE.Vector3(0, 0, 0),
          up: new THREE.Vector3(0, 1, 0),
          isOrtho: true,
          baseZoom: 1,
          flatHalfW: 1.0,
          flatHalfH: 0.5,
        },
      },
    ];

    const N = 60;
    for (const sc of scenarios) {
      const modes = getAvailableAnimModes(sc.viewKind, { hasTime: true, hasDepth: true });
      for (const m of modes) {
        let prevPos: THREE.Vector3 | null = null;
        let prevZoom: number | null = null;
        for (let i = 0; i <= N; i++) {
          const t = i / N;
          const pose = computeCinematicCameraPose({
            mode: m.id,
            viewKind: sc.viewKind,
            t,
            base: sc.base,
            orbitDeg: 360,
          });
          expect(Number.isFinite(pose.position.x)).toBe(true);
          expect(Number.isFinite(pose.position.y)).toBe(true);
          expect(Number.isFinite(pose.position.z)).toBe(true);
          expect(Number.isFinite(pose.target.x)).toBe(true);
          expect(Number.isFinite(pose.target.y)).toBe(true);
          expect(Number.isFinite(pose.target.z)).toBe(true);
          expect(pose.up.length()).toBeCloseTo(1, 4);
          expect(pose.zoomFactor).toBeGreaterThan(0.5);
          expect(pose.zoomFactor).toBeLessThan(3.0);

          // Sphere perspective camera must never clip inside the unit globe
          if (sc.viewKind === "sphere" && !sc.base.isOrtho) {
            expect(pose.position.distanceTo(pose.target)).toBeGreaterThanOrEqual(1.4);
          }

          if (prevPos && prevZoom !== null) {
            const baseR = Math.max(1, sc.base.position.distanceTo(sc.base.target));
            const normJump = pose.position.distanceTo(prevPos) / baseR;
            expect(normJump, `${sc.viewKind}/${m.id} step ${i}`).toBeLessThan(0.22);
            expect(Math.abs(pose.zoomFactor - prevZoom), `${sc.viewKind}/${m.id} zoom step ${i}`).toBeLessThan(0.15);
          }
          prevPos = pose.position.clone();
          prevZoom = pose.zoomFactor;
        }
      }
    }
  });

  it("satisfies exact elevation, azimuth, zoom, and smooth-velocity invariants for every cinema preset", () => {
    const volBase: BaseCameraPose = {
      position: new THREE.Vector3(-3.2, 2.3, 3.2),
      target: new THREE.Vector3(0, 0, 0),
      up: new THREE.Vector3(0, 1, 0),
      isOrtho: false,
      baseZoom: 1,
    };
    const sphereBase: BaseCameraPose = {
      position: new THREE.Vector3(0, 0, 2.68),
      target: new THREE.Vector3(0, 0, 0),
      up: new THREE.Vector3(0, 1, 0),
      isOrtho: false,
      baseZoom: 1,
    };
    const flatBase: BaseCameraPose = {
      position: new THREE.Vector3(0, 0, 10),
      target: new THREE.Vector3(0, 0, 0),
      up: new THREE.Vector3(0, 1, 0),
      isOrtho: true,
      baseZoom: 1,
      flatHalfW: 1.0,
      flatHalfH: 0.5,
    };

    const elevDeg = (p: THREE.Vector3, target: THREE.Vector3) => {
      const off = p.clone().sub(target);
      return (Math.asin(off.y / off.length()) * 180) / Math.PI;
    };

    // 1. Volume polar_spiral: descends monotonically from ~68° down to ~18°
    const sp0 = computeCinematicCameraPose({ mode: "polar_spiral", viewKind: "volume", t: 0, base: volBase });
    const spMid = computeCinematicCameraPose({ mode: "polar_spiral", viewKind: "volume", t: 0.5, base: volBase });
    const sp1 = computeCinematicCameraPose({ mode: "polar_spiral", viewKind: "volume", t: 1, base: volBase });
    expect(elevDeg(sp0.position, sp0.target)).toBeCloseTo(68, 1);
    expect(elevDeg(spMid.position, spMid.target)).toBeCloseTo(43, 1);
    expect(elevDeg(sp1.position, sp1.target)).toBeCloseTo(18, 1);

    // 2. Volume cinematic_flyover: high bird's-eye -> oblique close-up with zero boundary velocity
    const fly0 = computeCinematicCameraPose({ mode: "cinematic_flyover", viewKind: "volume", t: 0, base: volBase });
    const flyEps = computeCinematicCameraPose({ mode: "cinematic_flyover", viewKind: "volume", t: 0.01, base: volBase });
    const fly1 = computeCinematicCameraPose({ mode: "cinematic_flyover", viewKind: "volume", t: 1, base: volBase });
    expect(elevDeg(fly0.position, fly0.target)).toBeGreaterThan(60);
    expect(elevDeg(fly1.position, fly1.target)).toBeLessThan(22);
    expect(fly1.zoomFactor).toBeGreaterThan(fly0.zoomFactor + 0.35);
    expect(flyEps.position.distanceTo(fly0.position)).toBeLessThan(0.01); // smooth zero start velocity!

    // 3. Sphere polar_spiral: North Polar -> Equator -> Southern Ocean
    const g0 = computeCinematicCameraPose({ mode: "polar_spiral", viewKind: "sphere", t: 0, base: sphereBase });
    const gMid = computeCinematicCameraPose({ mode: "polar_spiral", viewKind: "sphere", t: 0.5, base: sphereBase });
    const g1 = computeCinematicCameraPose({ mode: "polar_spiral", viewKind: "sphere", t: 1, base: sphereBase });
    expect(elevDeg(g0.position, g0.target)).toBeGreaterThan(70);
    expect(Math.abs(elevDeg(gMid.position, gMid.target))).toBeLessThan(5);
    expect(elevDeg(g1.position, g1.target)).toBeLessThan(-65);

    // 4. Volume & Sphere pendulum_showcase: seamless loop returning exactly to start at t=1
    const p0 = computeCinematicCameraPose({ mode: "pendulum_showcase", viewKind: "volume", t: 0, base: volBase });
    const pQ = computeCinematicCameraPose({ mode: "pendulum_showcase", viewKind: "volume", t: 0.25, base: volBase });
    const p1 = computeCinematicCameraPose({ mode: "pendulum_showcase", viewKind: "volume", t: 1, base: volBase });
    expect(p0.position.distanceTo(p1.position)).toBeLessThan(1e-5);
    expect(p0.position.distanceTo(pQ.position)).toBeGreaterThan(1.0);

    // 5. Flat pan_zoom_tour: full map -> zoomed west -> zoomed east -> full map pull-back
    const pz0 = computeCinematicCameraPose({ mode: "pan_zoom_tour", viewKind: "flat", t: 0, base: flatBase });
    const pzW = computeCinematicCameraPose({ mode: "pan_zoom_tour", viewKind: "flat", t: 0.30, base: flatBase });
    const pzE = computeCinematicCameraPose({ mode: "pan_zoom_tour", viewKind: "flat", t: 0.70, base: flatBase });
    const pz1 = computeCinematicCameraPose({ mode: "pan_zoom_tour", viewKind: "flat", t: 1, base: flatBase });
    expect(pz0.zoomFactor).toBeCloseTo(1, 5);
    expect(pz0.position.x).toBeCloseTo(0, 5);
    expect(pzW.zoomFactor).toBeGreaterThan(1.7);
    expect(pzW.position.x).toBeLessThan(-0.15);
    expect(pzE.zoomFactor).toBeGreaterThan(1.7);
    expect(pzE.position.x).toBeGreaterThan(0.15);
    expect(pz1.zoomFactor).toBeCloseTo(1, 5);
    expect(pz1.position.x).toBeCloseTo(0, 5);

    // 6. applyCameraPoseToCamera syncs OrthographicCamera zoom properly
    const ortho = new THREE.OrthographicCamera(-1, 1, 0.5, -0.5, 0.1, 100);
    applyCameraPoseToCamera(ortho, pzW, flatBase);
    expect(ortho.zoom).toBeCloseTo(pzW.zoomFactor, 5);
    expect(ortho.position.x).toBeCloseTo(pzW.position.x, 5);

    // 7. Easing endpoints
    expect(easeInOutCubic(0)).toBe(0);
    expect(easeInOutCubic(0.5)).toBeCloseTo(0.5, 6);
    expect(easeInOutCubic(1)).toBe(1);
    expect(smootherstep(0)).toBe(0);
    expect(smootherstep(0.5)).toBeCloseTo(0.5, 6);
    expect(smootherstep(1)).toBe(1);
  });
});

describe("Locked-layout colorbar invariance across animation frames (Item #15)", () => {
  const aspects = [0.55, 0.78, 1.0, 1.35, 1.78, 2.35];
  const resolutions: Array<[number, number]> = [
    [1280, 720],
    [1920, 1080],
  ];
  const cbarLocs: ColorbarLocation[] = ["bottom", "top", "right", "left"];

  it("keeps colorbar width, height, x, y, and titlePos 100% IDENTICAL across all aspect ratios when lockLayout=true", () => {
    for (const [w, h] of resolutions) {
      for (const loc of cbarLocs) {
        const baseline = computeFigureLayout({
          width: w,
          height: h,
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
          cbarLoc: loc,
          cbarNum: 6,
          cbarTitle: "OXY [μmol kg⁻¹]",
          minVal: 0,
          maxVal: 391.3,
          extendArrows: true,
          discreteLevels: 0,
          isProjected: false,
          isPolar: false,
          lockLayout: true,
        });
        expect(baseline.colorbar).not.toBeNull();
        expect(validateFigureLayout(baseline).ok, `baseline ${w}x${h} ${loc}`).toBe(true);

        for (const asp of aspects.slice(1)) {
          const cur = computeFigureLayout({
            width: w,
            height: h,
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
            cbarLoc: loc,
            cbarNum: 6,
            cbarTitle: "OXY [μmol kg⁻¹]",
            minVal: 0,
            maxVal: 391.3,
            extendArrows: true,
            discreteLevels: 0,
            isProjected: false,
            isPolar: false,
            lockLayout: true,
          });
          expect(validateFigureLayout(cur).ok, `${w}x${h} ${loc} asp=${asp}`).toBe(true);
          expect(cur.colorbar!.x).toBe(baseline.colorbar!.x);
          expect(cur.colorbar!.y).toBe(baseline.colorbar!.y);
          expect(cur.colorbar!.w).toBe(baseline.colorbar!.w);
          expect(cur.colorbar!.h).toBe(baseline.colorbar!.h);
          expect(cur.colorbar!.titlePos.x).toBe(baseline.colorbar!.titlePos.x);
          expect(cur.colorbar!.titlePos.y).toBe(baseline.colorbar!.titlePos.y);
          expect(cur.colorbar!.ticks.length).toBe(baseline.colorbar!.ticks.length);
          expect(cur.title!.x).toBe(baseline.title!.x);
          expect(cur.title!.y).toBe(baseline.title!.y);
          expect(cur.subtitle!.x).toBe(baseline.subtitle!.x);
          expect(cur.subtitle!.y).toBe(baseline.subtitle!.y);
        }
      }
    }
  });

  it("confirms unlocked static layout previously varied colorbar width with srcAspect (reproducing OXY_volume_orbit root cause)", () => {
    const endOn = computeFigureLayout({
      width: 1280,
      height: 720,
      plotKind: "volume",
      srcAspect: 0.7,
      title: "OXY",
      subtitle: "",
      includeTitle: true,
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
      extendArrows: false,
      discreteLevels: 0,
      isProjected: false,
      isPolar: false,
      lockLayout: false,
    });
    const broadside = computeFigureLayout({
      width: 1280,
      height: 720,
      plotKind: "volume",
      srcAspect: 2.0,
      title: "OXY",
      subtitle: "",
      includeTitle: true,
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
      extendArrows: false,
      discreteLevels: 0,
      isProjected: false,
      isPolar: false,
      lockLayout: false,
    });
    expect(broadside.colorbar!.w).toBeGreaterThan(endOn.colorbar!.w + 80);
    expect(broadside.colorbar!.w).toBeLessThanOrEqual(380);
  });
});

describe("Volume progressive surface-to-abyss depth reveal (Item #22)", () => {
  it("progressively reveals standard ascending ocean depth (flipDepthZ=true) from surface down to abyss", () => {
    const depthLen = 42;
    const frames = Array.from({ length: depthLen }, (_, step) =>
      computeVolumeDepthRevealZRange({
        depthLen,
        dStart: 0,
        dEnd: depthLen - 1,
        stepIdx: step,
        flipDepthZ: true,
      })
    );

    // Frame 0: thin top sea-surface slab anchored at -1
    expect(frames[0][0]).toBeCloseTo(-1, 6);
    expect(frames[0][1]).toBeGreaterThan(-1);
    expect(frames[0][1]).toBeLessThan(-0.85);

    // Strictly monotonic downward accumulation with fixed surface anchor
    for (let i = 1; i < frames.length; i++) {
      expect(frames[i][0]).toBeCloseTo(-1, 6);
      expect(frames[i][1]).toBeGreaterThanOrEqual(frames[i - 1][1] - 1e-9);
    }

    // Final frame reveals entire ocean column [-1, 1]
    expect(frames[frames.length - 1][0]).toBeCloseTo(-1, 6);
    expect(frames[frames.length - 1][1]).toBeCloseTo(1, 6);
  });

  it("respects custom animDepthRange sub-intervals [dStart, dEnd] cleanly", () => {
    const depthLen = 42;
    const dStart = 5;
    const dEnd = 25;
    const rStart = -1 + 2 * (dStart / (depthLen - 1));
    const rEnd = -1 + 2 * (dEnd / (depthLen - 1));

    const f0 = computeVolumeDepthRevealZRange({ depthLen, dStart, dEnd, stepIdx: dStart, flipDepthZ: true });
    const fMid = computeVolumeDepthRevealZRange({ depthLen, dStart, dEnd, stepIdx: 15, flipDepthZ: true });
    const fLast = computeVolumeDepthRevealZRange({ depthLen, dStart, dEnd, stepIdx: dEnd, flipDepthZ: true });

    expect(f0[0]).toBeCloseTo(rStart, 6);
    expect(f0[1]).toBeGreaterThan(rStart);
    expect(f0[1]).toBeLessThan(fMid[1]);
    expect(fMid[1]).toBeLessThan(fLast[1]);
    expect(fLast[0]).toBeCloseTo(rStart, 6);
    expect(fLast[1]).toBeCloseTo(rEnd, 6);
  });

  it("reveals surface-to-abyss properly even when flipDepthZ=false (descending depth arrays)", () => {
    const depthLen = 21;
    const f0 = computeVolumeDepthRevealZRange({ depthLen, dStart: 0, dEnd: 20, stepIdx: 0, flipDepthZ: false });
    const fMid = computeVolumeDepthRevealZRange({ depthLen, dStart: 0, dEnd: 20, stepIdx: 10, flipDepthZ: false });
    const fLast = computeVolumeDepthRevealZRange({ depthLen, dStart: 0, dEnd: 20, stepIdx: 20, flipDepthZ: false });

    // Surface anchored at +1, bottom sweeps downward from ~+0.9 to -1
    expect(f0[1]).toBeCloseTo(1, 6);
    expect(f0[0]).toBeGreaterThan(0.8);
    expect(fMid[1]).toBeCloseTo(1, 6);
    expect(fMid[0]).toBeCloseTo(0, 6);
    expect(fLast[1]).toBeCloseTo(1, 6);
    expect(fLast[0]).toBeCloseTo(-1, 6);
  });
});

describe("Custom animTimeRange step scheduling & cancel/lock invariants (Items #16 & #17)", () => {
  beforeEach(() => {
    useImageExportStore.setState({
      animTimeRange: null,
      animDepthRange: null,
      isExportingVideo: false,
      exportVideoProgress: null,
    });
  });

  it("maps custom animTimeRange accurately with clamping, striding, and pingpong", () => {
    // Exact sub-range (e.g., 1997-1998 El Nino slice inside 774-month multi-file series)
    const sub = computeStepSchedule({ totalLen: 774, range: [444, 467], maxSteps: 160, pingpong: false });
    expect(sub.startIdx).toBe(444);
    expect(sub.endIdx).toBe(467);
    expect(sub.stepIndices.length).toBe(24);
    expect(sub.stepIndices[0]).toBe(444);
    expect(sub.stepIndices[23]).toBe(467);

    // Inverted / out-of-bounds range is clamped safely
    const clamped = computeStepSchedule({ totalLen: 50, range: [999, 10], maxSteps: 160 });
    expect(clamped.startIdx).toBe(10);
    expect(clamped.endIdx).toBe(49);
    expect(clamped.stepIndices.length).toBe(40);

    // Huge full range auto-strides cleanly to <= 160 preserving exact endpoints
    const strided = computeStepSchedule({ totalLen: 774, range: null, maxSteps: 160 });
    expect(strided.stepIndices.length).toBeLessThanOrEqual(160);
    expect(strided.stepIndices[0]).toBe(0);
    expect(strided.stepIndices[strided.stepIndices.length - 1]).toBe(773);
    for (let i = 1; i < strided.stepIndices.length; i++) {
      expect(strided.stepIndices[i]).toBeGreaterThan(strided.stepIndices[i - 1]);
    }

    // Ping-pong returns cleanly without duplicating turnaround frame
    const pp = computeStepSchedule({ totalLen: 20, range: [5, 8], pingpong: true });
    expect(pp.stepIndices).toEqual([5, 6, 7, 8, 7, 6]);
  });

  it("maintains ImageExportStore cancel nonce & video mutex state invariants", () => {
    const s0 = useImageExportStore.getState();
    const initialNonce = s0.exportCancelNonce;
    s0.setIsExportingVideo(true);
    s0.setExportVideoProgress({ current: 14, total: 60, stage: "Rendering 1974-03" });
    s0.setAnimTimeRange([12, 36]);
    s0.setAnimDepthRange([0, 20]);

    const s1 = useImageExportStore.getState();
    expect(s1.isExportingVideo).toBe(true);
    expect(s1.exportVideoProgress?.current).toBe(14);
    expect(s1.animTimeRange).toEqual([12, 36]);
    expect(s1.animDepthRange).toEqual([0, 20]);

    s1.requestCancelExport();
    expect(useImageExportStore.getState().exportCancelNonce).toBe(initialNonce + 1);
  });

  it("verifies ExportCanvas enforces mutex lock, cancel subscription, lockLayout, and clean restoration", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../components/elements/ExportCanvas.tsx"), "utf8");
    expect(src).toContain("useImageExportStore.getState().isExportingVideo");
    expect(src).toContain("exportCancelNonce");
    expect(src).toContain("lockLayout: true");
    expect(src).toContain("computeVolumeDepthRevealZRange");
    expect(src).toContain("computeCinematicCameraPose");
    expect(src).toContain("u.flatBounds.value.copy(origFlatBounds)");
    expect(src).toContain("liveControls.enabled = false");
  });
});

describe("3D Axis label anti-mirror orientation across 360° orbit (OXY_volume_orbit htped fix)", () => {
  it("prevents back-face horizontal mirroring from every 360° azimuth and elevation", () => {
    const parentMat = new THREE.Matrix4().makeTranslation(1, 0, 0.5);
    const cam = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);

    for (const elevDeg of [-35, 0, 25, 60]) {
      const el = (elevDeg * Math.PI) / 180;
      for (let azDeg = 0; azDeg < 360; azDeg += 10) {
        const az = (azDeg * Math.PI) / 180;
        cam.position.set(
          4.5 * Math.cos(el) * Math.sin(az),
          4.5 * Math.sin(el),
          4.5 * Math.cos(el) * Math.cos(az)
        );
        cam.lookAt(0, 0, 0);
        cam.updateMatrixWorld(true);

        const { flipY } = computeAntiMirrorFlip({ parentMatrixWorld: parentMat, camera: cam });
        const meshLocalMat = new THREE.Matrix4().makeRotationY(flipY ? Math.PI : 0);
        const meshWorldMat = new THREE.Matrix4().multiplyMatrices(parentMat, meshLocalMat);
        const effNormal = new THREE.Vector3(0, 0, 1).transformDirection(meshWorldMat);
        const toCam = cam.position.clone().sub(new THREE.Vector3(1, 0, 0.5)).normalize();
        expect(effNormal.dot(toCam), `az=${azDeg} elev=${elevDeg}`).toBeGreaterThanOrEqual(-1e-6);
      }
    }
  });

  it("keeps horizontal floor axis labels reading left-to-right across full 360° orbit when keepUpright=true", () => {
    const floorMat = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
    const cam = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);

    for (let azDeg = 0; azDeg < 360; azDeg += 15) {
      const az = (azDeg * Math.PI) / 180;
      cam.position.set(4 * Math.sin(az), 2.5, 4 * Math.cos(az));
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld(true);

      const { flipY, flipZ } = computeAntiMirrorFlip({
        parentMatrixWorld: floorMat,
        camera: cam,
        keepUpright: true,
      });
      const meshLocalMat = new THREE.Matrix4().makeRotationFromEuler(
        new THREE.Euler(0, flipY ? Math.PI : 0, flipZ ? Math.PI : 0)
      );
      const meshWorldMat = new THREE.Matrix4().multiplyMatrices(floorMat, meshLocalMat);
      const effRight = new THREE.Vector3(1, 0, 0).transformDirection(meshWorldMat);
      const camRight = new THREE.Vector3(1, 0, 0).transformDirection(cam.matrixWorld);
      expect(effRight.dot(camRight), `az=${azDeg}`).toBeGreaterThanOrEqual(-0.06);
    }
  });

  it("verifies DepthAxisTicksAndTitle no longer relies on drei's live-camera-only Billboard", () => {
    const axisSrc = fs.readFileSync(path.resolve(__dirname, "../components/plots/AxisLines.tsx"), "utf8");
    expect(axisSrc).not.toContain("<Billboard>");
    expect(axisSrc).toContain("onBeforeCameraRender={handleBeforeCameraRender}");
    expect(axisSrc).toContain("orientBillboardToCamera");
  });
});
