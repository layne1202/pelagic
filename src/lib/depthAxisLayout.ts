import * as THREE from "three";

export interface DepthAxisLayoutInput {
  camera: THREE.Camera;
  aspect: number;
  pBot: THREE.Vector3;
  pTop: THREE.Vector3;
  boxCenter: THREE.Vector3;
  maxTickChars: number;
  tickFontSize?: number;
  titleFontSize?: number;
  tickGap?: number;
  titleGap?: number;
}

export interface DepthAxisLayoutResult {
  /** Unit world-space outward vector parallel to screen plane & 90° perpendicular to projected depth axis. */
  outDirWorld: THREE.Vector3;
  /** Outward screen normal components (nx, ny) in aspect-corrected screen space (unit vector). */
  screenNormal: { x: number; y: number };
  /** Billboard in-plane Z rotation (radians in (-π/2, π/2]) keeping title parallel to depth axis & upright. */
  titleAngleRad: number;
  /** Perpendicular distance from depth axis line to the center of a tick label of given char length. */
  tickCenterDist: (charCount: number) => number;
  /** Perpendicular distance from depth axis line to the center of the depth title (strictly outside all ticks). */
  titleCenterDist: number;
  /** Projected length of the depth axis in aspect-corrected NDC units (small when viewed straight top-down). */
  projectedAxisLen: number;
  /** Whether intermediate ticks should be hidden due to extreme top-down foreshortening. */
  severelyForeshortened: boolean;
}

const _camRight = new THREE.Vector3();
const _camUp = new THREE.Vector3();
const _camFwd = new THREE.Vector3();
const _pBotNdc = new THREE.Vector3();
const _pTopNdc = new THREE.Vector3();
const _pMid = new THREE.Vector3();
const _pMidNdc = new THREE.Vector3();
const _pCtrNdc = new THREE.Vector3();

/**
 * Computes camera-adaptive screen-perpendicular placement for 3D Volume depth axis ticks and title.
 *
 * Guarantees mathematically disjoint 2D screen-space slabs for ticks vs title at EVERY camera angle
 * (including steep tilted top-down views where world +X projects nearly parallel to world +Y):
 *   - Ticks occupy perpendicular slab [tickGap, tickGap + |nx|*W_max + |ny|*H_tick]
 *   - Title (rotated parallel to axis tangent) sits strictly outside with >= titleGap clearance.
 */
export function computeDepthAxisScreenLayout(input: DepthAxisLayoutInput): DepthAxisLayoutResult {
  const {
    camera,
    aspect,
    pBot,
    pTop,
    boxCenter,
    maxTickChars,
    tickFontSize = 0.046,
    titleFontSize = 0.075,
    tickGap = 0.085,
    titleGap = 0.10,
  } = input;

  const safeAspect = Number.isFinite(aspect) && aspect > 0.05 ? aspect : 1.6;
  camera.updateMatrixWorld();
  camera.matrixWorld.extractBasis(_camRight, _camUp, _camFwd);
  _camRight.normalize();
  _camUp.normalize();

  _pMid.addVectors(pBot, pTop).multiplyScalar(0.5);
  _pBotNdc.copy(pBot).project(camera);
  _pTopNdc.copy(pTop).project(camera);
  _pMidNdc.copy(_pMid).project(camera);
  _pCtrNdc.copy(boxCenter).project(camera);

  const sxBot = _pBotNdc.x * safeAspect;
  const syBot = _pBotNdc.y;
  const sxTop = _pTopNdc.x * safeAspect;
  const syTop = _pTopNdc.y;
  const sxMid = _pMidNdc.x * safeAspect;
  const syMid = _pMidNdc.y;
  const sxCtr = _pCtrNdc.x * safeAspect;
  const syCtr = _pCtrNdc.y;

  const dx = sxTop - sxBot;
  const dy = syTop - syBot;
  const projectedAxisLen = Math.hypot(dx, dy);

  let tx = 0;
  let ty = 1;
  if (projectedAxisLen > 1e-4) {
    tx = dx / projectedAxisLen;
    ty = dy / projectedAxisLen;
  }

  // Unit screen-plane normal 90° clockwise from axis tangent (points right when axis is vertical up)
  let nx = ty;
  let ny = -tx;

  // Always point outward (away from the volume cube center in screen space)
  const ox = sxMid - sxCtr;
  const oy = syMid - syCtr;
  const dot = ox * nx + oy * ny;
  if (dot < -1e-4 || (Math.abs(dot) <= 1e-4 && nx < 0)) {
    nx = -nx;
    ny = -ny;
  }

  // Convert screen normal back into a unit world-space vector lying in the camera image plane
  const outDirWorld = new THREE.Vector3()
    .addScaledVector(_camRight, nx)
    .addScaledVector(_camUp, ny);
  if (outDirWorld.lengthSq() > 1e-8) {
    outDirWorld.normalize();
  } else {
    outDirWorld.set(1, 0, 0);
  }

  // Keep title parallel to the projected depth axis and strictly right-side up: angle in (-π/2, π/2]
  let titleAngleRad = Math.atan2(ty, tx);
  if (titleAngleRad > Math.PI / 2) titleAngleRad -= Math.PI;
  if (titleAngleRad <= -Math.PI / 2) titleAngleRad += Math.PI;

  const charWidth = tickFontSize * 0.68;
  const tickHeight = tickFontSize * 1.38;
  const titleThickness = titleFontSize * 1.25;
  const absNx = Math.abs(nx);
  const absNy = Math.abs(ny);

  const safeMaxChars = Math.max(1, maxTickChars);
  const maxTickExtent = absNx * (safeMaxChars * charWidth) + absNy * tickHeight;

  const tickCenterDist = (charCount: number) => {
    const w = Math.max(1, charCount) * charWidth;
    return tickGap + 0.5 * (absNx * w + absNy * tickHeight);
  };

  const titleCenterDist = tickGap + maxTickExtent + titleGap + 0.5 * titleThickness;
  const severelyForeshortened = projectedAxisLen < 0.16;

  return {
    outDirWorld,
    screenNormal: { x: nx, y: ny },
    titleAngleRad,
    tickCenterDist,
    titleCenterDist,
    projectedAxisLen,
    severelyForeshortened,
  };
}

/**
 * Resolves the effective native physical threshold for 3D Isosurface extraction.
 *
 * `PlotStore.isoThreshold` is ALWAYS stored in native physical units (`rawStorage * sf`),
 * never in converted display units — UI controls convert only for label display / direct input.
 * If `isoThreshold` is out of the active field's physical `[minV, maxV]` range (e.g. after switching
 * variables, entering anomaly mode, or toggling via Ctrl+K before moving the slider), falls back
 * gracefully to the midpoint (or 60 for oxygen fields when in range).
 */
export function resolveIsosurfacePhysicalThreshold(
  isoThreshold: number,
  minPhys: number,
  maxPhys: number,
  variableName?: string | null
): number {
  const lo = Math.min(minPhys, maxPhys);
  const hi = Math.max(minPhys, maxPhys);
  const span = hi - lo;
  if (Number.isFinite(isoThreshold) && isoThreshold >= lo && isoThreshold <= hi) {
    return isoThreshold;
  }
  if (variableName && /oxy|^do\b|oxygen/i.test(variableName) && 60 >= lo && 60 <= hi) {
    return 60;
  }
  return lo + 0.5 * span;
}
