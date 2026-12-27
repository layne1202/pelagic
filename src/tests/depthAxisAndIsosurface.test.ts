import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  computeDepthAxisScreenLayout,
  resolveIsosurfacePhysicalThreshold,
} from "@/lib/depthAxisLayout";
import { buildIsosurfaceGeometry } from "@/lib/isosurface";
import {
  UNIT_PRESETS,
  applyDisplayUnitConversion,
  inverseDisplayUnitConversion,
} from "@/lib/unitConversion";
import fs from "node:fs";
import path from "node:path";

describe("3D Volume depth axis camera-adaptive non-overlap geometry", () => {
  const pBot = new THREE.Vector3(1, -1, 0.5);
  const pTop = new THREE.Vector3(1, 1, 0.5);
  const boxCenter = new THREE.Vector3(0, 0, 0);
  const sampleTicks = [
    { frac: 1.0, label: "5.02" },
    { frac: 0.72, label: "200" },
    { frac: 0.58, label: "500" },
    { frac: 0.47, label: "1000" },
    { frac: 0.31, label: "2000" },
    { frac: 0.21, label: "3000" },
    { frac: 0.06, label: "5000" },
  ];

  const cameraAngles: Array<{ name: string; pos: [number, number, number] }> = [
    { name: "default isometric", pos: [-3.2, 2.3, 3.2] },
    { name: "steep tilted top-down (user bug screenshot angle)", pos: [-2.1, 4.1, 1.3] },
    { name: "steep oblique right-front", pos: [1.6, 3.8, 2.2] },
    { name: "low grazing side", pos: [-3.8, 0.4, 2.0] },
    { name: "back-left orbit", pos: [-2.8, 2.0, -3.2] },
    { name: "back-right orbit", pos: [3.0, 2.4, -2.5] },
    { name: "looking up from below", pos: [-2.5, -2.8, 2.8] },
  ];

  it("keeps depth title strictly outside all tick labels along screen normal at every camera angle", () => {
    const aspect = 16 / 9;
    for (const cfg of cameraAngles) {
      const cam = new THREE.PerspectiveCamera(50, aspect, 0.1, 100);
      cam.position.set(...cfg.pos);
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld(true);
      cam.updateProjectionMatrix();

      const layout = computeDepthAxisScreenLayout({
        camera: cam,
        aspect,
        pBot,
        pTop,
        boxCenter,
        maxTickChars: 4,
        tickFontSize: 0.046,
        titleFontSize: 0.075,
        tickGap: 0.085,
        titleGap: 0.11,
      });

      // Title must stay upright (never upside-down)
      expect(layout.titleAngleRad).toBeGreaterThan(-Math.PI / 2 - 1e-6);
      expect(layout.titleAngleRad).toBeLessThanOrEqual(Math.PI / 2 + 1e-6);

      // Outward vector must be unit-length and perpendicular to projected depth axis in screen space
      expect(layout.outDirWorld.length()).toBeCloseTo(1, 5);
      const midWorld = new THREE.Vector3().addVectors(pBot, pTop).multiplyScalar(0.5);
      const sBot = pBot.clone().project(cam);
      const sTop = pTop.clone().project(cam);
      const sMid = midWorld.clone().project(cam);
      const sOut = midWorld.clone().addScaledVector(layout.outDirWorld, 0.25).project(cam);
      const axis2 = new THREE.Vector2((sTop.x - sBot.x) * aspect, sTop.y - sBot.y).normalize();
      const out2 = new THREE.Vector2((sOut.x - sMid.x) * aspect, sOut.y - sMid.y).normalize();
      expect(Math.abs(axis2.dot(out2))).toBeLessThan(0.08);

      // Every tick slab's outer edge must stay strictly inside title slab's inner edge
      const titleInnerEdge = layout.titleCenterDist - 0.5 * (0.075 * 1.25);
      for (const tk of sampleTicks) {
        const tickCenter = layout.tickCenterDist(tk.label.length);
        const tickHalfAlongN =
          0.5 *
          (Math.abs(layout.screenNormal.x) * (tk.label.length * 0.046 * 0.68) +
            Math.abs(layout.screenNormal.y) * (0.046 * 1.38));
        const tickOuterEdge = tickCenter + tickHalfAlongN;
        expect(titleInnerEdge - tickOuterEdge, `${cfg.name} tick ${tk.label}`).toBeGreaterThanOrEqual(0.09);
      }
    }
  });

  it("detects extreme top-down foreshortening when looking straight down the depth axis", () => {
    const cam = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 100);
    cam.position.set(1.02, 6.0, 0.52);
    cam.lookAt(1, 0, 0.5);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    const layout = computeDepthAxisScreenLayout({
      camera: cam,
      aspect: 16 / 9,
      pBot,
      pTop,
      boxCenter,
      maxTickChars: 4,
    });
    expect(layout.severelyForeshortened).toBe(true);
  });
});

describe("3D Isosurface threshold under unit conversion (no double-inverse)", () => {
  const buildKelvinTempCube = () => {
    const nz = 12, ny = 12, nx = 12;
    const raw = new Float32Array(nz * ny * nx);
    // Depth gradient: surface ~301 K (27.85 °C) cooling linearly to deep ~274 K (0.85 °C)
    for (let k = 0; k < nz; k++) {
      const tempK = 301.0 - (k / (nz - 1)) * 27.0;
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          raw[k * ny * nx + j * nx + i] = tempK + Math.sin(i * 0.4) * 1.5;
        }
      }
    }
    return { raw, shape: [nz, ny, nx] as [number, number, number], minK: 272.5, maxK: 302.5 };
  };

  it("produces non-empty 3D isosurface mesh for 9.22 °C after K -> °C unit conversion", () => {
    const { raw, shape, minK, maxK } = buildKelvinTempCube();
    const k2c = UNIT_PRESETS.find((u) => u.id === "K_to_C")!;
    expect(k2c).toBeTruthy();

    // User types 9.22 °C (or drags slider to 9.22 °C) -> stored in PlotStore as native Kelvin (282.37 K)
    const storedNativeK = inverseDisplayUnitConversion(9.22, k2c);
    expect(storedNativeK).toBeCloseTo(282.37, 2);
    expect(applyDisplayUnitConversion(storedNativeK, k2c)).toBeCloseTo(9.22, 2);

    // IsosurfaceMesh resolves native physical threshold directly (NO second inverseDisplayUnitConversion!)
    const phys = resolveIsosurfacePhysicalThreshold(storedNativeK, minK, maxK, "temp");
    expect(phys).toBeCloseTo(282.37, 2);

    const geo = buildIsosurfaceGeometry(raw, shape, new THREE.Vector3(2, 1, 2), phys, true, false, 24);
    expect(geo).not.toBeNull();
    expect(geo!.attributes.position.count).toBeGreaterThan(20);
    geo!.dispose();

    // Confirm the OLD double-inverse value (282.37 + 273.15 = 555.52 K) would have produced empty geometry
    const brokenDoubleInverse = inverseDisplayUnitConversion(storedNativeK, k2c);
    expect(brokenDoubleInverse).toBeCloseTo(555.52, 2);
    const brokenGeo = buildIsosurfaceGeometry(raw, shape, new THREE.Vector3(2, 1, 2), brokenDoubleInverse, true, false, 24);
    expect(brokenGeo).toBeNull();
  });

  it("handles multiplicative unit conversion (mol/m³ -> µmol/kg) identically", () => {
    const molToUmol = UNIT_PRESETS.find((u) => u.id === "molm3_to_umolkg")!;
    const minMol = 0.0, maxMol = 0.35;
    // User types 150 µmol/kg -> stored in native mol/m³ (~0.15375)
    const storedMol = inverseDisplayUnitConversion(150, molToUmol);
    const phys = resolveIsosurfacePhysicalThreshold(storedMol, minMol, maxMol, "o2");
    expect(phys).toBeCloseTo(storedMol, 6);
    expect(applyDisplayUnitConversion(phys, molToUmol)).toBeCloseTo(150, 2);
  });

  it("auto-centers out-of-range default isoThreshold (e.g. 60 on Kelvin data toggled via Ctrl+K)", () => {
    const phys = resolveIsosurfacePhysicalThreshold(60, 272.5, 302.5, "thetao");
    expect(phys).toBeCloseTo(287.5, 4);
  });

  it("IsosurfaceMesh.tsx no longer double-applies inverseDisplayUnitConversion", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../components/plots/IsosurfaceMesh.tsx"), "utf8");
    expect(src).not.toContain("inverseDisplayUnitConversion");
    expect(src).toContain("resolveIsosurfacePhysicalThreshold");
  });
});
