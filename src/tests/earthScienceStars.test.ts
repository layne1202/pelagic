import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as THREE from "three";
import fs from "node:fs";
import path from "node:path";
import {
  EARTH_SCIENCE_STARS,
  ORTHO_QUAD_OVERSCAN,
  SKY_SPHERE_RADIUS,
  STARFIELD_CANVAS_HEIGHT,
  STARFIELD_CANVAS_WIDTH,
  STAR_KELVIN_PALETTE,
  computeMinStarSeparationDeg,
  computeOrthoStarfieldUVTransform,
  findHitEarthScienceStar,
  greatCircleAngularSepDeg,
  projectStarToOrthoScreenPixel,
  rayHitsSphere,
  screenPointToSkyUV,
  starCelestialToUV,
  starUVToCanvasPixel,
  starUVToSkySpherePoint,
} from "@/data/earthScienceStars";
import {
  PELAGIC_DISCOVERED_STARS_KEY,
  StarDiscoveryModal,
} from "@/components/elements/StarDiscoveryModal";
import { ABOUT_DESCRIPTION_ZH, AboutModal } from "@/components/elements/AboutModal";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { usePlotStore } from "@/stores/PlotStore";
import { useLanguageStore } from "@/lib/i18n";

function makeOrthoCameraLookingAtDir(
  dir: THREE.Vector3,
  viewportW: number,
  viewportH: number,
  zoom = 16,
  panOffsetPx: [number, number] = [0, 0]
) {
  const aspect = viewportW / viewportH;
  const frustum = 50;
  const cam = new THREE.OrthographicCamera(
    (-frustum * aspect) / 2,
    (frustum * aspect) / 2,
    frustum / 2,
    -frustum / 2,
    0.1,
    2000
  );
  cam.zoom = zoom;
  // Camera sits at -dir * 10 looking toward origin along +dir
  const unitDir = dir.clone().normalize();
  cam.position.copy(unitDir).multiplyScalar(-10);
  cam.up.set(0, 1, 0);
  cam.lookAt(0, 0, 0);
  if (panOffsetPx[0] !== 0 || panOffsetPx[1] !== 0) {
    cam.setViewOffset(viewportW, viewportH, -panOffsetPx[0], -panOffsetPx[1], viewportW, viewportH);
  }
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld(true);
  return cam;
}

function makePerspectiveCameraLookingAtDir(
  dir: THREE.Vector3,
  viewportW: number,
  viewportH: number,
  distance = 3.2,
  panOffsetPx: [number, number] = [0, 0]
) {
  const cam = new THREE.PerspectiveCamera(50, viewportW / viewportH, 0.1, 2000);
  const unitDir = dir.clone().normalize();
  cam.position.copy(unitDir).multiplyScalar(-distance);
  cam.up.set(0, 1, 0);
  cam.lookAt(0, 0, 0);
  if (panOffsetPx[0] !== 0 || panOffsetPx[1] !== 0) {
    cam.setViewOffset(viewportW, viewportH, -panOffsetPx[0], -panOffsetPx[1], viewportW, viewportH);
  }
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld(true);
  return cam;
}

describe("EARTH_SCIENCE_STARS curated catalog & celestial geometry", () => {
  it("contains exactly 11 unique stars (10 breakthroughs + Pelagic project star) with complete bilingual metadata & indistinguishable visual params", () => {
    expect(EARTH_SCIENCE_STARS).toHaveLength(11);
    const ids = new Set(EARTH_SCIENCE_STARS.map((s) => s.id));
    expect(ids.size).toBe(11);

    const pelagicStar = EARTH_SCIENCE_STARS.find((s) => s.id === "pelagic-2026");
    expect(pelagicStar).toBeTruthy();
    const pelagicJoined = [
      pelagicStar!.titleZh,
      pelagicStar!.titleEn,
      pelagicStar!.pioneersZh,
      pelagicStar!.pioneersEn,
      pelagicStar!.summaryZh,
      pelagicStar!.summaryEn,
      pelagicStar!.impactZh,
      pelagicStar!.impactEn,
    ].join(" ");
    expect(pelagicJoined).toContain("Wang Zhenguo");
    expect(pelagicJoined).not.toMatch(/browzarr/i);
    expect(pelagicJoined).not.toMatch(/qian/i);

    const paletteKeys = new Set(STAR_KELVIN_PALETTE.map((c) => c.join(",")));

    for (const star of EARTH_SCIENCE_STARS) {
      expect(star.id.trim().length).toBeGreaterThan(0);
      expect(star.year.trim().length).toBeGreaterThan(0);
      expect(star.constellationCode).toMatch(/^PEL-\d{2} · \d{4}$/);
      expect(star.fieldZh.trim().length).toBeGreaterThan(0);
      expect(star.fieldEn.trim().length).toBeGreaterThan(0);
      expect(star.titleZh.trim().length).toBeGreaterThan(0);
      expect(star.titleEn.trim().length).toBeGreaterThan(0);
      expect(star.pioneersZh.trim().length).toBeGreaterThan(0);
      expect(star.pioneersEn.trim().length).toBeGreaterThan(0);
      expect(star.summaryZh.trim().length).toBeGreaterThan(20);
      expect(star.summaryEn.trim().length).toBeGreaterThan(20);
      expect(star.impactZh.trim().length).toBeGreaterThan(10);
      expect(star.impactEn.trim().length).toBeGreaterThan(10);

      // Reachable latitude band (never buried at extreme poles) and clean interior longitudes
      expect(star.celestialLatDeg).toBeGreaterThanOrEqual(-58);
      expect(star.celestialLatDeg).toBeLessThanOrEqual(58);
      expect(star.celestialLonDeg).toBeGreaterThan(-180);
      expect(star.celestialLonDeg).toBeLessThan(180);

      // Strictly indistinguishable Kelvin palette & bright guide-star radius range
      expect(paletteKeys.has(star.rgb.join(","))).toBe(true);
      expect(star.coreRadiusPx).toBeGreaterThanOrEqual(1.45);
      expect(star.coreRadiusPx).toBeLessThanOrEqual(2.3);
    }
  });

  it("enforces minimum pairwise great-circle angular separation >= 42° across all 11 stars", () => {
    const minSep = computeMinStarSeparationDeg(EARTH_SCIENCE_STARS);
    expect(minSep).toBeGreaterThanOrEqual(42);

    for (let i = 0; i < EARTH_SCIENCE_STARS.length; i++) {
      for (let j = i + 1; j < EARTH_SCIENCE_STARS.length; j++) {
        const sep = greatCircleAngularSepDeg(
          EARTH_SCIENCE_STARS[i].celestialLonDeg,
          EARTH_SCIENCE_STARS[i].celestialLatDeg,
          EARTH_SCIENCE_STARS[j].celestialLonDeg,
          EARTH_SCIENCE_STARS[j].celestialLatDeg
        );
        expect(sep).toBeGreaterThanOrEqual(42);
      }
    }
  });

  it("maps celestial coordinates to equirectangular UV & flipY canvas pixels consistently", () => {
    expect(starCelestialToUV(-180, -90)).toEqual({ u: 0, v: 0 });
    expect(starCelestialToUV(0, 0)).toEqual({ u: 0.5, v: 0.5 });
    expect(starCelestialToUV(90, 90)).toEqual({ u: 0.75, v: 1 });

    // Three.js CanvasTexture flipY=true: v=1 is top of canvas (y=0), v=0 is bottom (y=height)
    expect(starUVToCanvasPixel(0.5, 1)).toEqual({ x: STARFIELD_CANVAS_WIDTH * 0.5, y: 0 });
    expect(starUVToCanvasPixel(0.25, 0)).toEqual({
      x: STARFIELD_CANVAS_WIDTH * 0.25,
      y: STARFIELD_CANVAS_HEIGHT,
    });
  });

  it("roundtrips Orthographic projection & hit-testing for every single star, ignores Earth globe & empty sky", () => {
    const viewportW = 1440;
    const viewportH = 900;
    const zoom = 16;

    for (const star of EARTH_SCIENCE_STARS) {
      const { u: starU, v: starV } = starCelestialToUV(star.celestialLonDeg, star.celestialLatDeg);
      // Aim camera ~35° east of the star so the star sits cleanly in the dark sky to the left of Earth!
      const camLonRad = ((star.celestialLonDeg + 35) * Math.PI) / 180;
      const camLatRad = (star.celestialLatDeg * 0.65 * Math.PI) / 180;
      const lookDir = new THREE.Vector3(
        Math.cos(camLatRad) * Math.cos(camLonRad),
        Math.sin(camLatRad),
        Math.cos(camLatRad) * Math.sin(camLonRad)
      ).normalize();

      const cam = makeOrthoCameraLookingAtDir(lookDir, viewportW, viewportH, zoom, [45, -20]);
      const actualDir = new THREE.Vector3();
      cam.getWorldDirection(actualDir).normalize();

      const uvTransform = computeOrthoStarfieldUVTransform({
        dirX: actualDir.x,
        dirY: actualDir.y,
        dirZ: actualDir.z,
        viewportWidth: viewportW,
        viewportHeight: viewportH,
        zoom: cam.zoom,
      });

      const projected = projectStarToOrthoScreenPixel({
        starU,
        starV,
        viewportWidth: viewportW,
        viewportHeight: viewportH,
        ...uvTransform,
        overscan: ORTHO_QUAD_OVERSCAN,
      });
      expect(projected).not.toBeNull();
      const { x: clickX, y: clickY } = projected!;

      // 1) screenPointToSkyUV roundtrip must recover (starU, starV) exactly
      const nx = (clickX / viewportW) * 2 - 1;
      const ny = 1 - (clickY / viewportH) * 2;
      const recovered = screenPointToSkyUV({
        mode: "ortho",
        nx,
        ny,
        ...uvTransform,
        overscan: ORTHO_QUAD_OVERSCAN,
      });
      expect(recovered).not.toBeNull();
      const wrappedDu = Math.abs((((recovered!.u - starU + 1.5) % 1) + 1) % 1 - 0.5);
      expect(wrappedDu).toBeLessThan(1e-6);
      expect(Math.abs(recovered!.v - starV)).toBeLessThan(1e-6);

      // 2) findHitEarthScienceStar at exact projected pixel hits THIS exact star
      const rayOrigin = new THREE.Vector3(nx, ny, -1).unproject(cam);
      const hit = findHitEarthScienceStar({
        clickX,
        clickY,
        viewportWidth: viewportW,
        viewportHeight: viewportH,
        worldRay: {
          origin: [rayOrigin.x, rayOrigin.y, rayOrigin.z],
          direction: [actualDir.x, actualDir.y, actualDir.z],
        },
        sky: {
          mode: "ortho",
          ...uvTransform,
          overscan: ORTHO_QUAD_OVERSCAN,
        },
      });
      expect(hit).not.toBeNull();
      expect(hit!.star.id).toBe(star.id);
      expect(hit!.distancePx).toBeLessThan(1e-3);

      // 3) Double-clicking empty sky 80px away misses cleanly
      const missX = Math.max(20, Math.min(viewportW - 20, clickX + (clickX > viewportW / 2 ? -80 : 80)));
      const missY = Math.max(20, Math.min(viewportH - 20, clickY + (clickY > viewportH / 2 ? -80 : 80)));
      const missNx = (missX / viewportW) * 2 - 1;
      const missNy = 1 - (missY / viewportH) * 2;
      const missOrigin = new THREE.Vector3(missNx, missNy, -1).unproject(cam);
      const missHit = findHitEarthScienceStar({
        clickX: missX,
        clickY: missY,
        viewportWidth: viewportW,
        viewportHeight: viewportH,
        worldRay: {
          origin: [missOrigin.x, missOrigin.y, missOrigin.z],
          direction: [actualDir.x, actualDir.y, actualDir.z],
        },
        sky: {
          mode: "ortho",
          ...uvTransform,
          overscan: ORTHO_QUAD_OVERSCAN,
        },
      });
      expect(missHit).toBeNull();
    }

    // 4) Star directly behind the Earth globe is NEVER triggered (even with exact UV alignment)
    const testStar = EARTH_SCIENCE_STARS[0];
    const { u: su, v: sv } = starCelestialToUV(testStar.celestialLonDeg, testStar.celestialLatDeg);
    const cam = makeOrthoCameraLookingAtDir(new THREE.Vector3(0, 0, -1), viewportW, viewportH, zoom, [90, -40]);
    const actualDir = new THREE.Vector3();
    cam.getWorldDirection(actualDir).normalize();
    // Project Earth's center (0,0,0) to screen pixels after pan
    const earthNdc = new THREE.Vector3(0, 0, 0).project(cam);
    const earthPxX = (earthNdc.x + 1) * 0.5 * viewportW;
    const earthPxY = (1 - earthNdc.y) * 0.5 * viewportH;
    const earthRayOrigin = new THREE.Vector3(earthNdc.x, earthNdc.y, -1).unproject(cam);
    expect(
      rayHitsSphere(
        [earthRayOrigin.x, earthRayOrigin.y, earthRayOrigin.z],
        [actualDir.x, actualDir.y, actualDir.z]
      )
    ).toBe(true);
    // Construct a UV transform that places testStar right behind the Earth's projected pixel!
    const uSpan = 0.35;
    const vSpan = 0.42;
    const uGeomAtEarth = 0.5 + earthNdc.x / (2 * ORTHO_QUAD_OVERSCAN);
    const vGeomAtEarth = 0.5 + earthNdc.y / (2 * ORTHO_QUAD_OVERSCAN);
    const uOffset = (((su - uGeomAtEarth * uSpan) % 1) + 1) % 1;
    const vOffset = Math.max(0, Math.min(1 - vSpan, sv - vGeomAtEarth * vSpan));
    const occludedHit = findHitEarthScienceStar({
      clickX: earthPxX,
      clickY: earthPxY,
      viewportWidth: viewportW,
      viewportHeight: viewportH,
      worldRay: {
        origin: [earthRayOrigin.x, earthRayOrigin.y, earthRayOrigin.z],
        direction: [actualDir.x, actualDir.y, actualDir.z],
      },
      sky: {
        mode: "ortho",
        uSpan,
        vSpan,
        uOffset,
        vOffset,
        overscan: ORTHO_QUAD_OVERSCAN,
      },
    });
    expect(occludedHit).toBeNull();
  });

  it("roundtrips Perspective sky-sphere projection & hit-testing for every star, ignores Earth & behind-camera stars", () => {
    const viewportW = 1440;
    const viewportH = 900;

    for (const star of EARTH_SCIENCE_STARS) {
      const { u: starU, v: starV } = starCelestialToUV(star.celestialLonDeg, star.celestialLatDeg);
      const [sx, sy, sz] = starUVToSkySpherePoint(starU, starV, SKY_SPHERE_RADIUS);
      const starVec = new THREE.Vector3(sx, sy, sz);
      const starDir = starVec.clone().normalize();

      // Rotate look direction by a TRUE 27° great-circle angle away from starDir
      // (strictly outside Earth's ~19.4° angular limb at dist=3.1, well inside ~36° half-horizontal FOV)
      const upRef = Math.abs(starDir.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
      const horizTangent = new THREE.Vector3().crossVectors(upRef, starDir).normalize();
      const rotAxis = new THREE.Vector3().crossVectors(starDir, horizTangent).normalize();
      const lookDir = starDir.clone().applyAxisAngle(rotAxis, THREE.MathUtils.degToRad(27)).normalize();

      const cam = makePerspectiveCameraLookingAtDir(lookDir, viewportW, viewportH, 3.1, [-30, 15]);
      const camPos = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
      const camFwd = new THREE.Vector3();
      cam.getWorldDirection(camFwd).normalize();

      // Project star's exact 3D position on R=90 sky sphere into screen CSS pixels
      const projVec = starVec.clone().project(cam);
      const clickX = (projVec.x + 1) * 0.5 * viewportW;
      const clickY = (1 - projVec.y) * 0.5 * viewportH;
      expect(clickX).toBeGreaterThan(0);
      expect(clickX).toBeLessThan(viewportW);
      expect(clickY).toBeGreaterThan(0);
      expect(clickY).toBeLessThan(viewportH);

      // Build exact world ray through (clickX, clickY)
      const rayDir = new THREE.Vector3(projVec.x, projVec.y, 0.5).unproject(cam).sub(camPos).normalize();

      // 1) screenPointToSkyUV recovers (starU, starV) accurately
      const recovered = screenPointToSkyUV({
        mode: "perspective",
        ray: {
          origin: [camPos.x, camPos.y, camPos.z],
          direction: [rayDir.x, rayDir.y, rayDir.z],
        },
        skyRadius: SKY_SPHERE_RADIUS,
      });
      expect(recovered).not.toBeNull();
      const wrappedDu = Math.abs((((recovered!.u - starU + 1.5) % 1) + 1) % 1 - 0.5);
      expect(wrappedDu).toBeLessThan(1e-5);
      expect(Math.abs(recovered!.v - starV)).toBeLessThan(1e-5);

      // 2) findHitEarthScienceStar hits THAT exact star (and also hits within 16px tolerance)
      const projectWorldToNdc = (x: number, y: number, z: number) => {
        const pt = new THREE.Vector3(x, y, z);
        if (pt.clone().sub(camPos).dot(camFwd) <= 0) return null;
        pt.project(cam);
        return { nx: pt.x, ny: pt.y, nz: pt.z };
      };
      const hit = findHitEarthScienceStar({
        clickX,
        clickY,
        viewportWidth: viewportW,
        viewportHeight: viewportH,
        worldRay: {
          origin: [camPos.x, camPos.y, camPos.z],
          direction: [rayDir.x, rayDir.y, rayDir.z],
        },
        sky: {
          mode: "perspective",
          skyRadius: SKY_SPHERE_RADIUS,
          projectWorldToNdc,
        },
      });
      expect(hit).not.toBeNull();
      expect(hit!.star.id).toBe(star.id);
      expect(hit!.distancePx).toBeLessThan(1e-3);

      // 2b) Empty sky far away (85px away from the star) misses cleanly
      const missX = Math.max(12, Math.min(viewportW - 12, clickX + (clickX > viewportW / 2 ? -85 : 85)));
      const missY = Math.max(12, Math.min(viewportH - 12, clickY + (clickY > viewportH / 2 ? -85 : 85)));
      const missNx = (missX / viewportW) * 2 - 1;
      const missNy = 1 - (missY / viewportH) * 2;
      const missDir = new THREE.Vector3(missNx, missNy, 0.5).unproject(cam).sub(camPos).normalize();
      const missHit = findHitEarthScienceStar({
        clickX: missX,
        clickY: missY,
        viewportWidth: viewportW,
        viewportHeight: viewportH,
        worldRay: {
          origin: [camPos.x, camPos.y, camPos.z],
          direction: [missDir.x, missDir.y, missDir.z],
        },
        sky: {
          mode: "perspective",
          skyRadius: SKY_SPHERE_RADIUS,
          projectWorldToNdc,
        },
      });
      expect(missHit).toBeNull();
    }

    // 3) Star directly behind the Earth in Perspective mode MUST be ignored
    const star = EARTH_SCIENCE_STARS[2];
    const { u: su, v: sv } = starCelestialToUV(star.celestialLonDeg, star.celestialLatDeg);
    const [sx, sy, sz] = starUVToSkySpherePoint(su, sv, SKY_SPHERE_RADIUS);
    const lookRightAtStar = new THREE.Vector3(sx, sy, sz).normalize();
    const cam = makePerspectiveCameraLookingAtDir(lookRightAtStar, viewportW, viewportH, 3.0);
    const camPos = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
    const camFwd = new THREE.Vector3();
    cam.getWorldDirection(camFwd).normalize();
    const occludedHit = findHitEarthScienceStar({
      clickX: viewportW / 2,
      clickY: viewportH / 2,
      viewportWidth: viewportW,
      viewportHeight: viewportH,
      worldRay: {
        origin: [camPos.x, camPos.y, camPos.z],
        direction: [camFwd.x, camFwd.y, camFwd.z],
      },
      sky: {
        mode: "perspective",
        skyRadius: SKY_SPHERE_RADIUS,
        projectWorldToNdc: (x, y, z) => {
          const pt = new THREE.Vector3(x, y, z);
          if (pt.clone().sub(camPos).dot(camFwd) <= 0) return null;
          pt.project(cam);
          return { nx: pt.x, ny: pt.y, nz: pt.z };
        },
      },
    });
    expect(occludedHit).toBeNull();
  });
});

describe("StarDiscoveryModal, keyboard Esc close, AboutModal & Help menu GitHub Star", () => {
  beforeEach(() => {
    window.localStorage.clear();
    usePlotStore.setState({ discoveredStarId: null, showAboutModal: false });
    useLanguageStore.setState({ language: "zh" });
  });

  afterEach(() => {
    cleanup();
    usePlotStore.setState({ discoveredStarId: null, showAboutModal: false });
  });

  it("renders StarDiscoveryModal for a discovered star, persists progress, and never leaks undiscovered titles", () => {
    const target = EARTH_SCIENCE_STARS.find((s) => s.id === "hydrothermal-vents-1977")!;
    usePlotStore.setState({ discoveredStarId: target.id });

    render(React.createElement(StarDiscoveryModal));

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText(target.titleZh)).toBeTruthy();
    expect(screen.getByText(target.constellationCode)).toBeTruthy();
    expect(screen.getByText(target.impactZh)).toBeTruthy();
    expect(screen.getByText("已探索 1 / 11 颗地学星辰")).toBeTruthy();

    // Persistence under pelagic_discovered_stars_v1
    expect(JSON.parse(window.localStorage.getItem(PELAGIC_DISCOVERED_STARS_KEY) || "[]")).toEqual([
      target.id,
    ]);

    // Strict privacy/spoiler check: ZERO undiscovered star titles appear anywhere in rendered HTML
    const html = document.body.innerHTML;
    for (const other of EARTH_SCIENCE_STARS) {
      if (other.id === target.id) continue;
      expect(html).not.toContain(other.titleZh);
      expect(html).not.toContain(other.titleEn);
    }

    // Discovering a second star enables Prev/Next revisiting ONLY among discovered stars
    const second = EARTH_SCIENCE_STARS.find((s) => s.id === "keeling-curve-1958")!;
    act(() => {
      usePlotStore.setState({ discoveredStarId: second.id });
    });
    expect(screen.getByText(second.titleZh)).toBeTruthy();
    expect(screen.getByText("已探索 2 / 11 颗地学星辰")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "上一颗已探索星辰" }));
    expect(usePlotStore.getState().discoveredStarId).toBe(target.id);
  });

  it("closes discoveredStarId cleanly on Escape key via useKeyboardShortcuts", () => {
    const Harness = () => {
      useKeyboardShortcuts();
      return React.createElement(StarDiscoveryModal);
    };
    usePlotStore.setState({ discoveredStarId: "argo-array-2000" });
    render(React.createElement(Harness));
    expect(screen.getByRole("dialog")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(usePlotStore.getState().discoveredStarId).toBeNull();
  });

  it("renders AboutModal with prominent GitHub Star button, hides Author/Origin rows, and preserves exact ABOUT_DESCRIPTION_ZH", () => {
    usePlotStore.setState({ showAboutModal: true });
    render(React.createElement(AboutModal));

    expect(screen.getByText(ABOUT_DESCRIPTION_ZH)).toBeTruthy();
    expect(screen.queryByText("作者")).toBeNull();
    expect(screen.queryByText("开发说明")).toBeNull();
    expect(screen.queryByText("基于 Browzarr 二次开发")).toBeNull();
    const starLink = screen.getByRole("link", { name: /去 GitHub 点亮 Star/i });
    expect(starLink.getAttribute("href")).toBe("https://github.com/layne1202/pelagic");
    expect(starLink.getAttribute("target")).toBe("_blank");
    expect(starLink.getAttribute("rel")).toContain("noopener");

    act(() => {
      useLanguageStore.setState({ language: "en" });
    });
    expect(screen.queryByText("Author")).toBeNull();
    expect(screen.queryByText("Origin")).toBeNull();
    expect(screen.queryByText("Based on Browzarr")).toBeNull();
    expect(screen.getByRole("link", { name: /Star on GitHub/i }).getAttribute("href")).toBe(
      "https://github.com/layne1202/pelagic"
    );
  });

  it("wires Help menu Star on GitHub item in desktop/main.js and dblclick-only listener in Starfield.tsx", () => {
    const mainSrc = fs.readFileSync(path.resolve(__dirname, "../../desktop/main.js"), "utf8");
    expect(mainSrc).toContain('en ? "Star on GitHub ⭐" : "在 GitHub 点亮 Star ⭐"');
    expect(mainSrc).toContain('shell.openExternal("https://github.com/layne1202/pelagic")');

    const starfieldSrc = fs.readFileSync(
      path.resolve(__dirname, "../components/plots/Starfield.tsx"),
      "utf8"
    );
    expect(starfieldSrc).toContain('addEventListener("dblclick"');
    expect(starfieldSrc).not.toContain('addEventListener("click"');
    expect(starfieldSrc).toContain("EARTH_SCIENCE_STARS");
  });
});
