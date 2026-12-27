import * as THREE from 'three';

export type SliceAxis = 'x' | 'y' | 'z';

export interface SliceDragRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

export interface SliceGizmoDragContext {
	axis: SliceAxis;
	startPos: number;
	startClientX: number;
	startClientY: number;
	rect: SliceDragRect;
	anchorWorld: THREE.Vector3;
	/** Exact world-space displacement of the slice plane as pos goes from 0 -> 1 */
	worldAxisVec: THREE.Vector3;
	/** Unit direction of worldAxisVec */
	worldAxisDir: THREE.Vector3;
	/** Magnitude of worldAxisVec */
	worldAxisLen: number;
	/** Camera-facing virtual drag plane normal containing worldAxisDir, or null at grazing angles */
	dragPlaneNormal: THREE.Vector3 | null;
	/** Initial drag-plane parameter (in pos units relative to anchorWorld), or null if grazing */
	startPlaneT: number | null;
	/** Exact CSS-pixel displacement of anchorWorld per +1 change in pos */
	screenAxisPx: { x: number; y: number };
	camera: THREE.Camera;
	fallbackUseClientY: boolean;
	fallbackDirSign: number;
}

const _raycaster = new THREE.Raycaster();
const _ndc = new THREE.Vector2();
const _w0 = new THREE.Vector3();
const _hit = new THREE.Vector3();
const _eye = new THREE.Vector3();
const _tangent = new THREE.Vector3();
const _vp = new THREE.Matrix4();
const _pClip = new THREE.Vector4();
const _dClip = new THREE.Vector4();

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/**
 * Computes the exact world-space displacement vector corresponding to moving
 * the slice plane from pos = 0 to pos = 1, automatically incorporating any
 * parent transforms (e.g. depth-cube Rx(-90deg) rotation and flipY scale).
 */
export function computeSliceWorldAxis(
	axis: SliceAxis,
	shape: { x: number; y: number; z: number },
	flipDepthZ: boolean,
	parentMatrixWorld: THREE.Matrix4,
): THREE.Vector3 {
	const p0 = new THREE.Vector3();
	const p1 = new THREE.Vector3();
	if (axis === 'x') {
		p0.set(-0.5 * shape.x, 0, 0);
		p1.set(0.5 * shape.x, 0, 0);
	} else if (axis === 'y') {
		p0.set(0, -0.5 * shape.y, 0);
		p1.set(0, 0.5 * shape.y, 0);
	} else {
		p0.set(0, 0, (flipDepthZ ? 0.5 : -0.5) * shape.z);
		p1.set(0, 0, (flipDepthZ ? -0.5 : 0.5) * shape.z);
	}
	p0.applyMatrix4(parentMatrixWorld);
	p1.applyMatrix4(parentMatrixWorld);
	return p1.sub(p0);
}

/**
 * Analytically computes the screen-space CSS pixel derivative (dx, dy) of
 * anchorWorld per +1 change in slice pos (works for both Perspective & Ortho cameras).
 */
export function computeScreenAxisPx(
	anchorWorld: THREE.Vector3,
	worldAxisVec: THREE.Vector3,
	camera: THREE.Camera,
	rect: { width: number; height: number },
): { x: number; y: number } {
	_vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
	_pClip.set(anchorWorld.x, anchorWorld.y, anchorWorld.z, 1).applyMatrix4(_vp);
	_dClip.set(worldAxisVec.x, worldAxisVec.y, worldAxisVec.z, 0).applyMatrix4(_vp);
	const w = _pClip.w;
	if (!Number.isFinite(w) || Math.abs(w) < 1e-6) {
		return { x: 0, y: 0 };
	}
	const invW2 = 1 / (w * w);
	const dNdcX = (_dClip.x * w - _pClip.x * _dClip.w) * invW2;
	const dNdcY = (_dClip.y * w - _pClip.y * _dClip.w) * invW2;
	return {
		x: dNdcX * (rect.width * 0.5),
		y: -dNdcY * (rect.height * 0.5),
	};
}

/**
 * Builds the normal of the optimal camera-facing drag plane containing
 * worldAxisDir (same geometric construction as Three.js TransformControls):
 * motion perpendicular to the projected axis slides along planeTangent (dot = 0),
 * while motion along the projected axis tracks 1:1 under both perspective & ortho.
 */
function buildCameraFacingDragPlaneNormal(
	anchorWorld: THREE.Vector3,
	worldAxisDir: THREE.Vector3,
	camera: THREE.Camera,
): THREE.Vector3 | null {
	const isOrtho = Boolean((camera as THREE.OrthographicCamera).isOrthographicCamera);
	if (isOrtho) {
		_eye.set(0, 0, 1).transformDirection(camera.matrixWorld).normalize();
	} else {
		_eye.copy(camera.position).sub(anchorWorld);
		if (_eye.lengthSq() < 1e-10) return null;
		_eye.normalize();
	}

	_tangent.crossVectors(worldAxisDir, _eye);
	// sin(theta) < 0.18 (~10.4 deg) => camera looks almost straight down the travel axis
	if (_tangent.length() < 0.18) return null;
	_tangent.normalize();

	const normal = new THREE.Vector3().crossVectors(_tangent, worldAxisDir);
	if (normal.lengthSq() < 1e-10) return null;
	return normal.normalize();
}

/**
 * Intersects the mouse ray through (clientX, clientY) with the camera-facing
 * virtual drag plane and projects (P_hit - anchorWorld) onto worldAxisDir.
 * Returns null if the ray is grazing the plane or intersects behind a perspective camera.
 */
function intersectDragPlanePosOffset(
	clientX: number,
	clientY: number,
	rect: SliceDragRect,
	camera: THREE.Camera,
	anchorWorld: THREE.Vector3,
	worldAxisDir: THREE.Vector3,
	worldAxisLen: number,
	dragPlaneNormal: THREE.Vector3,
): number | null {
	if (rect.width <= 0 || rect.height <= 0 || worldAxisLen <= 1e-6) return null;
	_ndc.set(
		((clientX - rect.left) / rect.width) * 2 - 1,
		-(((clientY - rect.top) / rect.height) * 2 - 1),
	);
	_raycaster.setFromCamera(_ndc, camera);
	const rayOrigin = _raycaster.ray.origin;
	const rayDir = _raycaster.ray.direction;

	const denom = rayDir.dot(dragPlaneNormal);
	if (!Number.isFinite(denom) || Math.abs(denom) < 0.08) return null;

	_w0.subVectors(anchorWorld, rayOrigin);
	const s = _w0.dot(dragPlaneNormal) / denom;
	const isOrtho = Boolean((camera as THREE.OrthographicCamera).isOrthographicCamera);
	if (!Number.isFinite(s) || (!isOrtho && s <= 0)) return null;

	// P_hit - anchorWorld = (rayOrigin + s * rayDir) - anchorWorld = s * rayDir - w0
	_hit.copy(rayDir).multiplyScalar(s).sub(_w0);
	const lambda = _hit.dot(worldAxisDir);
	if (!Number.isFinite(lambda)) return null;
	return lambda / worldAxisLen;
}

export function createSliceGizmoDragContext(params: {
	axis: SliceAxis;
	startPos: number;
	startClientX: number;
	startClientY: number;
	rect: SliceDragRect;
	anchorWorld: THREE.Vector3;
	shape: { x: number; y: number; z: number };
	flipDepthZ: boolean;
	isDepthLayout: boolean;
	parentMatrixWorld: THREE.Matrix4;
	camera: THREE.Camera;
}): SliceGizmoDragContext {
	const {
		axis,
		startPos,
		startClientX,
		startClientY,
		rect,
		anchorWorld,
		shape,
		flipDepthZ,
		isDepthLayout,
		parentMatrixWorld,
		camera,
	} = params;

	camera.updateMatrixWorld();
	const worldAxisVec = computeSliceWorldAxis(axis, shape, flipDepthZ, parentMatrixWorld);
	const worldAxisLen = worldAxisVec.length();
	const worldAxisDir =
		worldAxisLen > 1e-6 ? worldAxisVec.clone().divideScalar(worldAxisLen) : new THREE.Vector3(1, 0, 0);
	const anchorClone = anchorWorld.clone();
	const screenAxisPx = computeScreenAxisPx(anchorClone, worldAxisVec, camera, rect);
	const dragPlaneNormal = buildCameraFacingDragPlaneNormal(anchorClone, worldAxisDir, camera);
	const startPlaneT = dragPlaneNormal
		? intersectDragPlanePosOffset(
				startClientX,
				startClientY,
				rect,
				camera,
				anchorClone,
				worldAxisDir,
				worldAxisLen,
				dragPlaneNormal,
			)
		: null;
	const fallbackUseClientY = axis === 'z' && isDepthLayout;
	const fallbackDirSign = fallbackUseClientY ? (flipDepthZ ? 1 : -1) : 1;

	return {
		axis,
		startPos: clamp01(startPos),
		startClientX,
		startClientY,
		rect,
		anchorWorld: anchorClone,
		worldAxisVec,
		worldAxisDir,
		worldAxisLen,
		dragPlaneNormal,
		startPlaneT,
		screenAxisPx,
		camera,
		fallbackUseClientY,
		fallbackDirSign,
	};
}

/**
 * Computes the new slice position in [0, 1] for a pointermove event.
 * Intersects the mouse ray with the camera-facing virtual drag plane containing
 * the slice travel axis (exact 1:1 cursor tracking with zero cross-axis skew),
 * falling back seamlessly to the analytical screen-projected axis tangent near
 * grazing angles or past a perspective vanishing point.
 */
export function computeDraggedSlicePos(
	ctx: SliceGizmoDragContext,
	clientX: number,
	clientY: number,
): number {
	if (ctx.dragPlaneNormal && ctx.startPlaneT !== null) {
		const curPlaneT = intersectDragPlanePosOffset(
			clientX,
			clientY,
			ctx.rect,
			ctx.camera,
			ctx.anchorWorld,
			ctx.worldAxisDir,
			ctx.worldAxisLen,
			ctx.dragPlaneNormal,
		);
		if (curPlaneT !== null) {
			return clamp01(ctx.startPos + (curPlaneT - ctx.startPlaneT));
		}
	}

	const dx = clientX - ctx.startClientX;
	const dy = clientY - ctx.startClientY;
	const sx = ctx.screenAxisPx.x;
	const sy = ctx.screenAxisPx.y;
	const screenLen = Math.hypot(sx, sy);

	if (screenLen >= 6) {
		const projPx = (dx * sx + dy * sy) / screenLen;
		const effSpanPx = Math.max(screenLen, 160);
		return clamp01(ctx.startPos + projPx / effSpanPx);
	}

	const deltaPx = ctx.fallbackUseClientY ? dy : dx;
	const spanPx = Math.max(240, (ctx.fallbackUseClientY ? ctx.rect.height : ctx.rect.width) * 0.42);
	return clamp01(ctx.startPos + (deltaPx * ctx.fallbackDirSign) / spanPx);
}
