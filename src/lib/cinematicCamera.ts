import * as THREE from "three";
import type { AnimMode } from "@/stores/ImageExportStore";

export type CameraViewKind = "volume" | "sphere" | "flat" | "point-cloud";
export type ConcreteAnimMode = Exclude<AnimMode, "auto">;

export interface AnimModeOption {
  id: ConcreteAnimMode;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  group: "data" | "camera" | "combo";
  usesTime: boolean;
  usesDepth: boolean;
  usesCameraMotion: boolean;
  /** Default frame count for purely camera-driven animations at standard fps */
  defaultFrames: number;
}

export interface BaseCameraPose {
  position: THREE.Vector3;
  target: THREE.Vector3;
  up: THREE.Vector3;
  isOrtho: boolean;
  baseZoom: number;
  /** Optional flat map world half-width (default 1.0) */
  flatHalfW?: number;
  /** Optional flat map world half-height (default 0.5) */
  flatHalfH?: number;
}

export interface CameraFramePose {
  position: THREE.Vector3;
  target: THREE.Vector3;
  up: THREE.Vector3;
  /** Multiplicative zoom factor (> 1 zooms in, < 1 zooms out). */
  zoomFactor: number;
}

export interface CinematicCameraParams {
  mode: ConcreteAnimMode;
  viewKind: CameraViewKind;
  /** Normalized progress in [0, 1] */
  t: number;
  base: BaseCameraPose;
  /** Total horizontal orbit angle in degrees for orbit / orbit_sweep / depth_orbit */
  orbitDeg?: number;
  /** Reverse horizontal sweep direction when true */
  orbitReverse?: boolean;
}

// ---- CINEMA EASING FUNCTIONS ---- //

export function clamp01(t: number): number {
  if (!Number.isFinite(t)) return 0;
  return t <= 0 ? 0 : t >= 1 ? 1 : t;
}

export function easeInOutCubic(t: number): number {
  const x = clamp01(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

/** Ken Perlin C² quintic smootherstep: zero first & second derivatives at t=0 and t=1. */
export function smootherstep(t: number): number {
  const x = clamp01(t);
  return x * x * x * (x * (x * 6 - 15) + 10);
}

export function easeInOutSine(t: number): number {
  const x = clamp01(t);
  return -(Math.cos(Math.PI * x) - 1) * 0.5;
}

const DEG2RAD = Math.PI / 180;
const MAX_ELEV_RAD = 82 * DEG2RAD;

function clampElev(rad: number): number {
  return Math.max(-MAX_ELEV_RAD, Math.min(MAX_ELEV_RAD, rad));
}

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function fromSpherical(
  target: THREE.Vector3,
  radius: number,
  azimuthRad: number,
  elevationRad: number
): THREE.Vector3 {
  const el = clampElev(elevationRad);
  const cosEl = Math.cos(el);
  return new THREE.Vector3(
    target.x + radius * cosEl * Math.sin(azimuthRad),
    target.y + radius * Math.sin(el),
    target.z + radius * cosEl * Math.cos(azimuthRad)
  );
}

// ---- VIEW-ADAPTIVE ANIMATION MODE CATALOG ---- //

export function normalizeCameraViewKind(plotType: string | undefined): CameraViewKind {
  if (plotType === "flat") return "flat";
  if (plotType === "sphere") return "sphere";
  if (plotType === "point-cloud") return "point-cloud";
  return "volume";
}

export function getAvailableAnimModes(
  viewKind: CameraViewKind,
  caps: { hasTime: boolean; hasDepth: boolean }
): AnimModeOption[] {
  const { hasTime, hasDepth } = caps;
  const list: AnimModeOption[] = [];

  if (viewKind === "flat") {
    if (hasTime) {
      list.push({
        id: "time",
        labelZh: "随时间演化",
        labelEn: "Time",
        descZh: "按时间步依次演化平面海洋场",
        descEn: "Step cleanly across time frames on the flat map",
        group: "data",
        usesTime: true,
        usesDepth: false,
        usesCameraMotion: false,
        defaultFrames: 48,
      });
    }
    if (hasDepth) {
      list.push({
        id: "depth",
        labelZh: "由浅入深",
        labelEn: "Depth",
        descZh: "从表层逐步下潜至深海展示各水层分布",
        descEn: "Descend smoothly from surface layers to the abyss",
        group: "data",
        usesTime: false,
        usesDepth: true,
        usesCameraMotion: false,
        defaultFrames: 48,
      });
    }
    return list;
  }

  if (viewKind === "sphere") {
    if (hasTime) {
      list.push({
        id: "time",
        labelZh: "随时间演化",
        labelEn: "Time",
        descZh: "保持当前地球视角，随时间演化全球海况",
        descEn: "Animate time evolution on the fixed globe view",
        group: "data",
        usesTime: true,
        usesDepth: false,
        usesCameraMotion: false,
        defaultFrames: 48,
      });
    }
    if (hasDepth) {
      list.push({
        id: "depth",
        labelZh: "随深度分层",
        labelEn: "Depth",
        descZh: "保持当前球面视角，由表层向深海逐层切换",
        descEn: "Step from sea surface down through deep layers on the globe",
        group: "data",
        usesTime: false,
        usesDepth: true,
        usesCameraMotion: false,
        defaultFrames: 48,
      });
    }
    list.push({
      id: "orbit",
      labelZh: "360° 自转",
      labelEn: "360° Spin",
      descZh: "地球平稳匀速 360° 环球展示",
      descEn: "Seamless 360° globe rotation",
      group: "camera",
      usesTime: false,
      usesDepth: false,
      usesCameraMotion: true,
      defaultFrames: 60,
    });
    if (hasTime || hasDepth) {
      list.push({
        id: "orbit_sweep",
        labelZh: "自转 + 演化",
        labelEn: "Spin + Sweep",
        descZh: "地球平稳旋转的同时同步演化时间或深度",
        descEn: "Rotate the globe while stepping through time or depth",
        group: "combo",
        usesTime: hasTime,
        usesDepth: !hasTime && hasDepth,
        usesCameraMotion: true,
        defaultFrames: 60,
      });
    }
    list.push({
      id: "cinematic_flyover",
      labelZh: "低轨掠过",
      labelEn: "LEO Flyby",
      descZh: "卫星低轨视角从全貌推进掠过当前半球",
      descEn: "Satellite orbital dolly-in and regional hemisphere sweep",
      group: "camera",
      usesTime: false,
      usesDepth: false,
      usesCameraMotion: true,
      defaultFrames: 64,
    });
    list.push({
      id: "polar_spiral",
      labelZh: "极地螺旋",
      labelEn: "Polar Spiral",
      descZh: "从北极上空螺旋巡游跨越赤道直至南大洋",
      descEn: "Helical sweep from North Pole across the equator to the Southern Ocean",
      group: "camera",
      usesTime: false,
      usesDepth: false,
      usesCameraMotion: true,
      defaultFrames: 72,
    });
    list.push({
      id: "pendulum_showcase",
      labelZh: "优雅摆镜",
      labelEn: "Pendulum",
      descZh: "±40° 正弦轻柔摆动，适合学术汇报与展播",
      descEn: "Graceful ±40° sinusoidal showcase rock for slides",
      group: "camera",
      usesTime: false,
      usesDepth: false,
      usesCameraMotion: true,
      defaultFrames: 60,
    });
    return list;
  }

  // Volume / Point-Cloud
  if (hasTime) {
    list.push({
      id: "time",
      labelZh: "随时间演化",
      labelEn: "Time",
      descZh: "固定当前三维视角，随时间步演化体渲染",
      descEn: "Animate time evolution with a rock-steady 3D camera",
      group: "data",
      usesTime: true,
      usesDepth: false,
      usesCameraMotion: false,
      defaultFrames: 48,
    });
  }
  if (hasDepth) {
    list.push({
      id: "depth",
      labelZh: "逐层叠加",
      labelEn: "Depth Stack",
      descZh: "从海表逐层向下累积揭示三维深海结构",
      descEn: "Progressively reveal 3D ocean layers from surface to abyss",
      group: "data",
      usesTime: false,
      usesDepth: true,
      usesCameraMotion: false,
      defaultFrames: 48,
    });
  }
  list.push({
    id: "orbit",
    labelZh: "360° 环绕",
    labelEn: "360° Orbit",
    descZh: "围绕三维海体平稳匀速 360° 全景环视",
    descEn: "Seamless 360° turntable orbit around the 3D volume",
    group: "camera",
    usesTime: false,
    usesDepth: false,
    usesCameraMotion: true,
    defaultFrames: 60,
  });
  if (hasTime || hasDepth) {
    list.push({
      id: "orbit_sweep",
      labelZh: "环绕 + 演化",
      labelEn: "Orbit + Sweep",
      descZh: "三维环绕的同时同步推进时间或深度演化",
      descEn: "Orbit smoothly while evolving time or depth",
      group: "combo",
      usesTime: hasTime,
      usesDepth: !hasTime && hasDepth,
      usesCameraMotion: true,
      defaultFrames: 60,
    });
  }
  if (hasDepth) {
    list.push({
      id: "depth_orbit",
      labelZh: "叠加 + 环绕",
      labelEn: "Depth + Orbit",
      descZh: "海表至深海逐层累积揭示的同时平滑环绕运镜",
      descEn: "Simultaneous surface-to-abyss layer reveal and scenic 3D orbit",
      group: "combo",
      usesTime: false,
      usesDepth: true,
      usesCameraMotion: true,
      defaultFrames: 64,
    });
  }
  list.push({
    id: "cinematic_flyover",
    labelZh: "俯冲巡航",
    labelEn: "Flyover",
    descZh: "高空俯瞰平滑俯冲至低角度斜视特写并侧移巡航",
    descEn: "High bird's-eye overview swooping down into a dramatic oblique close-up",
    group: "camera",
    usesTime: false,
    usesDepth: false,
    usesCameraMotion: true,
    defaultFrames: 64,
  });
  list.push({
    id: "polar_spiral",
    labelZh: "螺旋降维",
    labelEn: "Helix Spiral",
    descZh: "从 68° 高仰角螺旋下降至 18° 立体剖面视角",
    descEn: "Helical orbit descending from 68° elevation to an 18° profile view",
    group: "camera",
    usesTime: false,
    usesDepth: false,
    usesCameraMotion: true,
    defaultFrames: 72,
  });
  list.push({
    id: "pendulum_showcase",
    labelZh: "轻柔摆镜",
    labelEn: "Pendulum",
    descZh: "±38° 展厅级柔和往复摆镜，适合答辩与汇报",
    descEn: "Graceful ±38° museum-style showcase rock",
    group: "camera",
    usesTime: false,
    usesDepth: false,
    usesCameraMotion: true,
    defaultFrames: 60,
  });
  return list;
}

export function resolveEffectiveAnimMode(
  requested: AnimMode,
  viewKind: CameraViewKind,
  caps: { hasTime: boolean; hasDepth: boolean }
): ConcreteAnimMode {
  const available = getAvailableAnimModes(viewKind, caps);
  if (requested !== "auto" && available.some((m) => m.id === requested)) {
    return requested;
  }
  if (caps.hasTime && available.some((m) => m.id === "time")) return "time";
  if (caps.hasDepth && available.some((m) => m.id === "depth")) return "depth";
  if (available.some((m) => m.id === "orbit")) return "orbit";
  return available[0]?.id ?? "time";
}

// ---- TIGHT ZERO-CLIP 3D EXPORT CAMERA FRAMING ---- //

const SPHERE_BOUND_RADIUS = 1.11; // Unit Earth (1.0) + atmospheric limb halo (1.085) + tiny safety margin
const VOLUME_BOX_PAD = 1.16;      // Generous safety margin for 3D axis tick labels around the volume cube

/**
 * Computes a tight, zero-clip zoom/distance scale factor for 3D MP4 & static exports.
 *
 * Multiplying Orthographic `baseZoom` by the returned `scale` — or dividing Perspective
 * `baseRadius` by `scale` — guarantees every sampled frame along the full camera trajectory
 * fits strictly within `±targetFill` NDC (zero edge/limb clipping) while enlarging loose
 * desktop cameras so the 3D subject fills ~74%–86% of the export frame height.
 */
export function computeTightExportCameraScale(params: {
  viewKind: CameraViewKind;
  mode: ConcreteAnimMode;
  base: BaseCameraPose;
  boxHalfExtents: [number, number, number];
  aspect: number;
  fovDeg?: number;
  orthoFrustumH?: number;
  orbitDeg?: number;
  orbitReverse?: boolean;
  targetFill?: number;
}): number {
  const { viewKind, mode, base, boxHalfExtents, orbitDeg, orbitReverse } = params;
  if (viewKind === "flat") return 1;

  const safeAspect = Number.isFinite(params.aspect) && params.aspect > 0.05 ? params.aspect : 16 / 9;
  const fill =
    Number.isFinite(params.targetFill) && params.targetFill! > 0.1
      ? Math.max(0.25, Math.min(0.98, params.targetFill!))
      : 0.84;
  const fovRad =
    (Number.isFinite(params.fovDeg) && params.fovDeg! > 1 && params.fovDeg! < 175 ? params.fovDeg! : 50) *
    DEG2RAD;
  const frustumH =
    Number.isFinite(params.orthoFrustumH) && params.orthoFrustumH! > 1e-4 ? params.orthoFrustumH! : 50;

  const isStaticCam = mode === "time" || mode === "depth";
  const sampleCount = isStaticCam ? 1 : 13;

  const hx = Math.abs(boxHalfExtents[0] ?? 1) * VOLUME_BOX_PAD;
  const hy = Math.abs(boxHalfExtents[1] ?? 1) * VOLUME_BOX_PAD;
  const hz = Math.abs(boxHalfExtents[2] ?? 1) * VOLUME_BOX_PAD;
  const corners: [number, number, number][] = [
    [-hx, -hy, -hz],
    [hx, -hy, -hz],
    [-hx, hy, -hz],
    [hx, hy, -hz],
    [-hx, -hy, hz],
    [hx, -hy, hz],
    [-hx, hy, hz],
    [hx, hy, hz],
  ];

  const baseOffset = base.position.clone().sub(base.target);
  const forward = new THREE.Vector3();
  const upCand = new THREE.Vector3();
  const right = new THREE.Vector3();
  const camUp = new THREE.Vector3();
  const altUpZ = new THREE.Vector3(0, 0, 1);
  const altUpX = new THREE.Vector3(1, 0, 0);

  const evalMaxNdc = (scaleCandidate: number): number => {
    const safeScale = Math.max(1e-4, scaleCandidate);
    const scaledBase: BaseCameraPose = base.isOrtho
      ? {
          ...base,
          baseZoom: Math.max(1e-4, (base.baseZoom || 1) * safeScale),
        }
      : {
          ...base,
          position: base.target.clone().addScaledVector(baseOffset, 1 / safeScale),
        };

    const perspZoom = Math.max(0.05, scaledBase.baseZoom || 1);
    const effTanHalfFovY = Math.tan(fovRad * 0.5) / perspZoom;
    const effTanHalfFovX = effTanHalfFovY * safeAspect;

    let maxNdc = 0;
    for (let i = 0; i < sampleCount; i++) {
      const t = sampleCount > 1 ? i / (sampleCount - 1) : 0;
      const pose = computeCinematicCameraPose({
        mode,
        viewKind,
        t,
        base: scaledBase,
        orbitDeg,
        orbitReverse,
      });

      forward.copy(pose.target).sub(pose.position);
      if (forward.lengthSq() < 1e-10) return 10;
      forward.normalize();

      if (pose.up.lengthSq() > 1e-8) {
        upCand.copy(pose.up).normalize();
      } else {
        upCand.set(0, 1, 0);
      }
      right.crossVectors(forward, upCand);
      if (right.lengthSq() < 1e-8) {
        right.crossVectors(forward, Math.abs(forward.z) < 0.9 ? altUpZ : altUpX);
      }
      right.normalize();
      camUp.crossVectors(right, forward).normalize();

      if (scaledBase.isOrtho) {
        const zEff = Math.max(1e-4, scaledBase.baseZoom * pose.zoomFactor);
        const halfH = (frustumH * 0.5) / zEff;
        const halfW = halfH * safeAspect;

        if (viewKind === "sphere") {
          const relX = -pose.position.x;
          const relY = -pose.position.y;
          const relZ = -pose.position.z;
          const cx = relX * right.x + relY * right.y + relZ * right.z;
          const cy = relX * camUp.x + relY * camUp.y + relZ * camUp.z;
          const nx = (Math.abs(cx) + SPHERE_BOUND_RADIUS) / halfW;
          const ny = (Math.abs(cy) + SPHERE_BOUND_RADIUS) / halfH;
          if (nx > maxNdc) maxNdc = nx;
          if (ny > maxNdc) maxNdc = ny;
        } else {
          for (let c = 0; c < 8; c++) {
            const [px, py, pz] = corners[c];
            const rx = px - pose.position.x;
            const ry = py - pose.position.y;
            const rz = pz - pose.position.z;
            const nx = Math.abs(rx * right.x + ry * right.y + rz * right.z) / halfW;
            const ny = Math.abs(rx * camUp.x + ry * camUp.y + rz * camUp.z) / halfH;
            if (nx > maxNdc) maxNdc = nx;
            if (ny > maxNdc) maxNdc = ny;
          }
        }
      } else {
        if (viewKind === "sphere") {
          const relX = -pose.position.x;
          const relY = -pose.position.y;
          const relZ = -pose.position.z;
          const cx = relX * right.x + relY * right.y + relZ * right.z;
          const cy = relX * camUp.x + relY * camUp.y + relZ * camUp.z;
          const depth = relX * forward.x + relY * forward.y + relZ * forward.z;
          const dXZ = Math.hypot(cx, depth);
          const dYZ = Math.hypot(cy, depth);
          if (depth <= 0.05 || dXZ <= SPHERE_BOUND_RADIUS || dYZ <= SPHERE_BOUND_RADIUS) {
            return 10;
          }
          const thetaX = Math.atan2(Math.abs(cx), depth) + Math.asin(SPHERE_BOUND_RADIUS / dXZ);
          const thetaY = Math.atan2(Math.abs(cy), depth) + Math.asin(SPHERE_BOUND_RADIUS / dYZ);
          if (thetaX >= Math.PI * 0.495 || thetaY >= Math.PI * 0.495) {
            return 10;
          }
          const nx = Math.tan(thetaX) / effTanHalfFovX;
          const ny = Math.tan(thetaY) / effTanHalfFovY;
          if (nx > maxNdc) maxNdc = nx;
          if (ny > maxNdc) maxNdc = ny;
        } else {
          for (let c = 0; c < 8; c++) {
            const [px, py, pz] = corners[c];
            const rx = px - pose.position.x;
            const ry = py - pose.position.y;
            const rz = pz - pose.position.z;
            const depth = rx * forward.x + ry * forward.y + rz * forward.z;
            if (depth <= 0.05) return 10;
            const nx = Math.abs(rx * right.x + ry * right.y + rz * right.z) / (depth * effTanHalfFovX);
            const ny = Math.abs(rx * camUp.x + ry * camUp.y + rz * camUp.z) / (depth * effTanHalfFovY);
            if (nx > maxNdc) maxNdc = nx;
            if (ny > maxNdc) maxNdc = ny;
          }
        }
      }
    }
    return maxNdc;
  };

  const MIN_SCALE = 0.65;
  const MAX_SCALE = 2.25;

  if (base.isOrtho) {
    const baseMaxNdc = evalMaxNdc(1);
    return Math.max(MIN_SCALE, Math.min(MAX_SCALE, fill / Math.max(baseMaxNdc, 1e-4)));
  }

  // Perspective: exact monotonic bisection accounts for nonlinear perspective foreshortening
  // so dividing baseRadius by the returned scale strictly satisfies maxNdc <= fill!
  if (evalMaxNdc(MAX_SCALE) <= fill) return MAX_SCALE;
  if (evalMaxNdc(MIN_SCALE) >= fill) return MIN_SCALE;

  let lo = MIN_SCALE;
  let hi = MAX_SCALE;
  for (let iter = 0; iter < 22; iter++) {
    const mid = 0.5 * (lo + hi);
    if (evalMaxNdc(mid) <= fill) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

// ---- PURE CAMERA TRAJECTORY SOLVER ---- //

export function computeCinematicCameraPose(params: CinematicCameraParams): CameraFramePose {
  const { mode, viewKind, base } = params;
  const t = clamp01(params.t);
  const dirSign = params.orbitReverse ? -1 : 1;
  const orbitDeg = Number.isFinite(params.orbitDeg) && params.orbitDeg !== 0 ? params.orbitDeg! : 360;

  const baseTarget = base.target.clone();
  const baseUp = base.up.lengthSq() > 1e-8 ? base.up.clone().normalize() : new THREE.Vector3(0, 1, 0);
  const offset = base.position.clone().sub(baseTarget);
  const baseRadius = Math.max(offset.length(), 1e-3);
  const baseAz = Math.atan2(offset.x, offset.z);
  const baseEl = clampElev(Math.asin(Math.max(-0.999, Math.min(0.999, offset.y / baseRadius))));

  // Static camera modes (time / depth)
  if (mode === "time" || mode === "depth") {
    return {
      position: base.position.clone(),
      target: baseTarget,
      up: baseUp,
      zoomFactor: 1,
    };
  }

  // ---- FLAT MAP CINEMATIC MODES ---- //
  if (viewKind === "flat") {
    const halfW = base.flatHalfW ?? 1.0;
    const halfH = base.flatHalfH ?? 0.5;
    const baseZ = Math.max(Math.abs(base.position.z - baseTarget.z), 2.0);

    if (mode === "pan_zoom_tour") {
      // Smooth C² flat-top zoom envelope: 1.0 -> 1.85 across [0.28..0.72] -> 1.0
      const zoomIn = smootherstep(clamp01(t / 0.28));
      const zoomOut = smootherstep(clamp01((1 - t) / 0.28));
      const zoomWindow = zoomIn * zoomOut;
      const zoomFactor = 1.0 + 0.85 * zoomWindow;

      const sweep = smootherstep(t);
      const panX = (-0.36 + 0.72 * sweep) * zoomWindow * halfW;
      const panY = 0.08 * Math.sin(2 * Math.PI * sweep) * zoomWindow * halfH;
      const zDist = base.isOrtho ? baseZ : baseZ / zoomFactor;

      return {
        position: new THREE.Vector3(baseTarget.x + panX, baseTarget.y + panY, baseTarget.z + zDist),
        target: new THREE.Vector3(baseTarget.x + panX, baseTarget.y + panY, baseTarget.z),
        up: new THREE.Vector3(0, 1, 0),
        zoomFactor,
      };
    }

    // cinematic_flyover (Ken Burns slow push-in on Flat Map)
    const s = smootherstep(t);
    const zoomFactor = 1.0 + 0.58 * s;
    const panX = lerpNum(-0.07 * halfW, 0.06 * halfW, s) * dirSign;
    const panY = lerpNum(0.05 * halfH, -0.04 * halfH, s);
    const zDist = base.isOrtho ? baseZ : baseZ / zoomFactor;

    return {
      position: new THREE.Vector3(baseTarget.x + panX, baseTarget.y + panY, baseTarget.z + zDist),
      target: new THREE.Vector3(baseTarget.x + panX, baseTarget.y + panY, baseTarget.z),
      up: new THREE.Vector3(0, 1, 0),
      zoomFactor,
    };
  }

  // ---- 3D SPHERE / VOLUME / POINT-CLOUD MODES ---- //
  const minSafeRadius = viewKind === "sphere" ? 1.42 : 1.65;
  const safePerspRadius = (zoomFactor: number) =>
    base.isOrtho ? baseRadius : Math.max(minSafeRadius, baseRadius / Math.max(0.25, zoomFactor));

  if (mode === "orbit" || mode === "orbit_sweep") {
    const az = baseAz + dirSign * orbitDeg * DEG2RAD * t;
    return {
      position: fromSpherical(baseTarget, baseRadius, az, baseEl),
      target: baseTarget,
      up: new THREE.Vector3(0, 1, 0),
      zoomFactor: 1,
    };
  }

  if (mode === "depth_orbit") {
    // Gentle blended cinema curve so motion starts smoothly without feeling frozen
    const s = 0.25 * t + 0.75 * easeInOutCubic(t);
    const sweepDeg = orbitDeg === 360 ? 300 : orbitDeg;
    const az = baseAz + dirSign * sweepDeg * DEG2RAD * s;
    const startEl = Math.max(22 * DEG2RAD, Math.min(58 * DEG2RAD, baseEl + 12 * DEG2RAD));
    const endEl = Math.max(14 * DEG2RAD, Math.min(48 * DEG2RAD, baseEl - 4 * DEG2RAD));
    const el = lerpNum(startEl, endEl, smootherstep(t));
    const zoomFactor = 1.0 + 0.06 * Math.sin(Math.PI * s);
    return {
      position: fromSpherical(baseTarget, safePerspRadius(zoomFactor), az, el),
      target: baseTarget,
      up: new THREE.Vector3(0, 1, 0),
      zoomFactor,
    };
  }

  if (mode === "cinematic_flyover") {
    const s = smootherstep(t);
    if (viewKind === "sphere") {
      // Satellite LEO orbital dolly-in & regional hemisphere sweep
      const az = baseAz + dirSign * lerpNum(-38, 42, s) * DEG2RAD;
      const startEl = clampElev(Math.max(-55 * DEG2RAD, Math.min(58 * DEG2RAD, baseEl + 22 * DEG2RAD)));
      const endEl = clampElev(Math.max(-45 * DEG2RAD, Math.min(45 * DEG2RAD, baseEl - 8 * DEG2RAD)));
      const el = lerpNum(startEl, endEl, s);
      const zoomFactor = lerpNum(0.95, 1.24, s);
      return {
        position: fromSpherical(baseTarget, safePerspRadius(zoomFactor), az, el),
        target: baseTarget,
        up: new THREE.Vector3(0, 1, 0),
        zoomFactor,
      };
    }

    // Volume / Point-Cloud: high bird's-eye overview swooping down to dramatic oblique close-up
    const az = baseAz + dirSign * lerpNum(-30, 65, s) * DEG2RAD;
    const el = lerpNum(64 * DEG2RAD, 18 * DEG2RAD, s);
    const zoomFactor = lerpNum(0.86, 1.34, s);
    const lateralDrift = Math.sin(Math.PI * s) * 0.07 * dirSign;
    const target = baseTarget.clone().add(new THREE.Vector3(lateralDrift, -0.04 * s, 0));
    return {
      position: fromSpherical(target, safePerspRadius(zoomFactor), az, el),
      target,
      up: new THREE.Vector3(0, 1, 0),
      zoomFactor,
    };
  }

  if (mode === "polar_spiral") {
    const sAz = easeInOutSine(t);
    const sEl = easeInOutSine(t);
    if (viewKind === "sphere") {
      // North polar view spiraling smoothly across the equator down to the Southern Ocean
      const az = baseAz + dirSign * 360 * DEG2RAD * sAz;
      const el = lerpNum(74 * DEG2RAD, -70 * DEG2RAD, sEl);
      const zoomFactor = 1.0 + 0.08 * Math.sin(Math.PI * t);
      return {
        position: fromSpherical(baseTarget, safePerspRadius(zoomFactor), az, el),
        target: baseTarget,
        up: new THREE.Vector3(0, 1, 0),
        zoomFactor,
      };
    }

    // Volume / Point-Cloud: helical descent from 68° high oblique down to 18° profile view
    const az = baseAz + dirSign * 360 * DEG2RAD * sAz;
    const el = lerpNum(68 * DEG2RAD, 18 * DEG2RAD, sEl);
    const zoomFactor = lerpNum(0.94, 1.14, sEl);
    return {
      position: fromSpherical(baseTarget, safePerspRadius(zoomFactor), az, el),
      target: baseTarget,
      up: new THREE.Vector3(0, 1, 0),
      zoomFactor,
    };
  }

  if (mode === "pendulum_showcase") {
    const ampDeg = viewKind === "sphere" ? 40 : 38;
    const phase = 2 * Math.PI * t;
    const az = baseAz + dirSign * ampDeg * DEG2RAD * Math.sin(phase);
    const elWave = viewKind === "sphere"
      ? 8 * DEG2RAD * Math.sin(phase)
      : 6 * DEG2RAD * Math.sin(2 * phase);
    const el = clampElev(baseEl + elWave);
    const zoomFactor = 1.0 + 0.045 * (1 - Math.cos(phase)) * 0.5;
    return {
      position: fromSpherical(baseTarget, safePerspRadius(zoomFactor), az, el),
      target: baseTarget,
      up: new THREE.Vector3(0, 1, 0),
      zoomFactor,
    };
  }

  return {
    position: base.position.clone(),
    target: baseTarget,
    up: baseUp,
    zoomFactor: 1,
  };
}

export function applyCameraPoseToCamera(
  cam: THREE.PerspectiveCamera | THREE.OrthographicCamera,
  pose: CameraFramePose,
  base: BaseCameraPose
): void {
  cam.position.copy(pose.position);
  cam.up.copy(pose.up);
  cam.lookAt(pose.target);
  if ((cam as THREE.OrthographicCamera).isOrthographicCamera) {
    const ortho = cam as THREE.OrthographicCamera;
    ortho.zoom = Math.max(0.05, base.baseZoom * pose.zoomFactor);
    ortho.updateProjectionMatrix();
  } else {
    const persp = cam as THREE.PerspectiveCamera;
    persp.zoom = base.baseZoom || 1;
    persp.updateProjectionMatrix();
  }
  cam.updateMatrixWorld(true);
}

// ---- CUSTOM RANGE STEP SCHEDULING (ITEM #16) ---- //

export interface StepScheduleResult {
  startIdx: number;
  endIdx: number;
  stepIndices: number[];
}

export function computeStepSchedule(params: {
  totalLen: number;
  range: [number, number] | null;
  maxSteps?: number;
  pingpong?: boolean;
}): StepScheduleResult {
  const safeTotal = Math.max(1, Math.floor(params.totalLen));
  const maxIdx = safeTotal - 1;
  let startIdx = 0;
  let endIdx = maxIdx;

  if (params.range && Number.isFinite(params.range[0]) && Number.isFinite(params.range[1])) {
    const a = Math.max(0, Math.min(maxIdx, Math.round(params.range[0])));
    const b = Math.max(0, Math.min(maxIdx, Math.round(params.range[1])));
    startIdx = Math.min(a, b);
    endIdx = Math.max(a, b);
  }

  const spanCount = endIdx - startIdx + 1;
  const maxSteps = Math.max(2, Math.floor(params.maxSteps ?? 160));
  let stepIndices: number[];

  if (spanCount <= 1) {
    stepIndices = [startIdx];
  } else if (spanCount <= maxSteps) {
    stepIndices = Array.from({ length: spanCount }, (_, i) => startIdx + i);
  } else {
    const raw = Array.from({ length: maxSteps }, (_, i) =>
      startIdx + Math.round((i / (maxSteps - 1)) * (spanCount - 1))
    );
    stepIndices = raw.filter((v, i) => i === 0 || v !== raw[i - 1]);
  }

  if (params.pingpong && stepIndices.length > 2) {
    stepIndices = [...stepIndices, ...stepIndices.slice(1, -1).reverse()];
  }

  return { startIdx, endIdx, stepIndices };
}

// ---- VOLUME DEPTH PROGRESSIVE REVEAL CLIPPING (ITEM #22) ---- //

/**
 * Computes normalized [-1, 1] `zRange` bounds `[zLo, zHi]` that progressively accumulate
 * a 3D ocean volume from the sea surface downward to depth `stepIdx` inside `[dStart, dEnd]`.
 *
 * Matches `uniformUpdater.tsx` + `volumeHelpers.ts`:
 * - When `flipDepthZ === true` (standard ascending depth: index 0 = surface at +Z/top, index N-1 = abyss at -Z/bottom):
 *   `u.flatBounds.z = -zRange[1] * timeRatio`, `u.flatBounds.w = -zRange[0] * timeRatio`.
 *   Keeping `zRange[0]` anchored at `dStart` (surface) and increasing `zRange[1]` from
 *   `dStart + minSlab` toward `dEnd` reveals layers progressively from sea surface downward!
 * - When `flipDepthZ === false` (descending depth: index N-1 = surface at +Z/top, index 0 = abyss at -Z/bottom):
 *   `u.flatBounds.z = zRange[0] * timeRatio`, `u.flatBounds.w = zRange[1] * timeRatio`.
 *   Keeping `zRange[1]` anchored at `dEnd` (surface) and lowering `zRange[0]` from
 *   `dEnd - minSlab` down to `dStart` reveals layers progressively from sea surface downward!
 */
export function computeVolumeDepthRevealZRange(params: {
  depthLen: number;
  dStart: number;
  dEnd: number;
  /** Current step index (integer or fractional) along [dStart, dEnd] */
  stepIdx: number;
  flipDepthZ: boolean;
}): [number, number] {
  const n = Math.max(2, Math.floor(params.depthLen));
  const maxIdx = n - 1;
  const loIdx = Math.max(0, Math.min(maxIdx, Math.min(params.dStart, params.dEnd)));
  const hiIdx = Math.max(0, Math.min(maxIdx, Math.max(params.dStart, params.dEnd)));
  const clampedStep = Math.max(loIdx, Math.min(hiIdx, params.stepIdx));

  const toNorm = (idx: number) => -1 + 2 * (idx / maxIdx);
  const rLo = toNorm(loIdx);
  const rHi = toNorm(hiIdx);
  const spanNorm = Math.max(0, rHi - rLo);
  // Guarantee frame 0 still renders a crisp top surface layer (~1-2 voxels thick)
  const minSlab = Math.min(spanNorm > 0 ? spanNorm : 0.04, Math.max(2 / maxIdx, 0.035));

  if (params.flipDepthZ) {
    // Surface is at loIdx (rLo), abyss is at hiIdx (rHi)
    const curEdge = toNorm(clampedStep);
    const zHi = Math.min(1, Math.max(rLo + minSlab, curEdge));
    return [rLo, Math.min(rHi > rLo ? rHi : Math.min(1, rLo + minSlab), zHi)];
  }

  // flipDepthZ === false: surface is at hiIdx (rHi), abyss is at loIdx (rLo)
  // Progressively sweep downward as stepIdx moves from loIdx -> hiIdx
  const frac = hiIdx > loIdx ? (clampedStep - loIdx) / (hiIdx - loIdx) : 1;
  const curEdge = rHi - frac * (rHi - rLo);
  const zLo = Math.max(-1, Math.min(rHi - minSlab, curEdge));
  return [Math.max(rLo < rHi ? rLo : Math.max(-1, rHi - minSlab), zLo), rHi];
}

// ---- 3D TEXT ANTI-MIRROR ORIENTATION MATH (ITEM #15 BONUS) ---- //

const _nVec = new THREE.Vector3();
const _wPos = new THREE.Vector3();
const _toCam = new THREE.Vector3();
const _wRight = new THREE.Vector3();
const _camRight = new THREE.Vector3();

/**
 * Determines local Y/Z 180° flips for a 3D planar text label so it NEVER appears
 * horizontally mirrored (e.g. `htped`) or upside-down from any 360° camera orbit.
 */
export function computeAntiMirrorFlip(params: {
  parentMatrixWorld: THREE.Matrix4;
  camera: THREE.Camera;
  keepUpright?: boolean;
}): { flipY: boolean; flipZ: boolean } {
  const { parentMatrixWorld, camera, keepUpright = false } = params;
  camera.updateMatrixWorld();

  _nVec.set(0, 0, 1).transformDirection(parentMatrixWorld);
  if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
    _toCam.set(0, 0, 1).transformDirection(camera.matrixWorld);
  } else {
    _wPos.setFromMatrixPosition(parentMatrixWorld);
    _toCam.setFromMatrixPosition(camera.matrixWorld).sub(_wPos);
    if (_toCam.lengthSq() > 1e-10) _toCam.normalize();
  }

  const flipY = _nVec.dot(_toCam) < 0;
  let flipZ = false;

  if (keepUpright) {
    _wRight.set(1, 0, 0).transformDirection(parentMatrixWorld);
    if (flipY) _wRight.negate();
    _camRight.set(1, 0, 0).transformDirection(camera.matrixWorld);
    if (_wRight.dot(_camRight) < -0.05) {
      flipZ = true;
    }
  }

  return { flipY, flipZ };
}
