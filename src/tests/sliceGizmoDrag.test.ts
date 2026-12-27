import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
	computeDraggedSlicePos,
	computeSliceWorldAxis,
	createSliceGizmoDragContext,
	type SliceAxis,
	type SliceDragRect,
} from '@/lib/sliceGizmoDrag';

const RECT: SliceDragRect = { left: 0, top: 0, width: 1200, height: 800 };
const SHAPE = { x: 2.0, y: 1.0, z: 1.5 };

function buildParentMatrix(isDepthLayout: boolean, flipY: boolean): THREE.Matrix4 {
	const m = new THREE.Matrix4();
	if (isDepthLayout) {
		m.makeRotationX(-Math.PI / 2);
	}
	if (flipY) {
		m.multiply(new THREE.Matrix4().makeScale(1, -1, 1));
	}
	return m;
}

function sliceHandleWorldPos(
	axis: SliceAxis,
	pos: number,
	shape: { x: number; y: number; z: number },
	flipDepthZ: boolean,
	parentMatrix: THREE.Matrix4,
): THREE.Vector3 {
	const local = new THREE.Vector3();
	if (axis === 'x') {
		local.set((pos - 0.5) * shape.x, shape.y / 2, 0);
	} else if (axis === 'y') {
		// OrthoSlicePlane for y has rotation [pi/2, 0, 0] and handle at [0, h/2, 0] -> (0, 0, shape.z/2)
		local.set(0, (pos - 0.5) * shape.y, shape.z / 2);
	} else {
		local.set(0, shape.y / 2, (flipDepthZ ? 0.5 - pos : pos - 0.5) * shape.z);
	}
	return local.applyMatrix4(parentMatrix);
}

function projectToClientPx(world: THREE.Vector3, camera: THREE.Camera, rect: SliceDragRect): { x: number; y: number } {
	camera.updateMatrixWorld();
	const v = world.clone().project(camera);
	return {
		x: rect.left + (v.x * 0.5 + 0.5) * rect.width,
		y: rect.top + (-v.y * 0.5 + 0.5) * rect.height,
	};
}

function makePerspectiveCam(pos: [number, number, number]): THREE.PerspectiveCamera {
	const cam = new THREE.PerspectiveCamera(50, RECT.width / RECT.height, 0.1, 100);
	cam.position.set(...pos);
	cam.lookAt(0, 0, 0);
	cam.updateMatrixWorld();
	cam.updateProjectionMatrix();
	return cam;
}

function makeOrthoCam(pos: [number, number, number]): THREE.OrthographicCamera {
	const aspect = RECT.width / RECT.height;
	const halfH = 2.5;
	const cam = new THREE.OrthographicCamera(-halfH * aspect, halfH * aspect, halfH, -halfH, 0.1, 100);
	cam.position.set(...pos);
	cam.lookAt(0, 0, 0);
	cam.updateMatrixWorld();
	cam.updateProjectionMatrix();
	return cam;
}

describe('sliceGizmoDrag', () => {
	it('moves latitude (y) slice DOWN on screen when mouse drags DOWN across default and steep views (both flipY=false and flipY=true)', () => {
		const viewCameras = [
			makePerspectiveCam([-4.5, 3, 4.5]),
			makePerspectiveCam([-2.2, 3.8, 3.6]), // steep view similar to user screenshot
		];
		for (const cam of viewCameras) {
			for (const flipY of [false, true]) {
				const parentMatrix = buildParentMatrix(true, flipY);
				const startPos = 0.5;
				const anchor = sliceHandleWorldPos('y', startPos, SHAPE, true, parentMatrix);
				const startPx = projectToClientPx(anchor, cam, RECT);

				const ctx = createSliceGizmoDragContext({
					axis: 'y',
					startPos,
					startClientX: startPx.x,
					startClientY: startPx.y,
					rect: RECT,
					anchorWorld: anchor,
					shape: SHAPE,
					flipDepthZ: true,
					isDepthLayout: true,
					parentMatrixWorld: parentMatrix,
					camera: cam,
				});

				// Drag mouse straight DOWN (+80 px in clientY): handle must move DOWN on screen (never UP)
				const nextPosDown = computeDraggedSlicePos(ctx, startPx.x, startPx.y + 80);
				const movedHandleDown = sliceHandleWorldPos('y', nextPosDown, SHAPE, true, parentMatrix);
				const movedPxDown = projectToClientPx(movedHandleDown, cam, RECT);
				expect(movedPxDown.y).toBeGreaterThan(startPx.y + 5);

				// Drag mouse down-right along the latitude edge (+40 px X, +80 px Y):
				// previously reversed (moved UP because old code blindly added +deltaX!)
				const nextPosDownRight = computeDraggedSlicePos(ctx, startPx.x + 40, startPx.y + 80);
				const movedHandleDR = sliceHandleWorldPos('y', nextPosDownRight, SHAPE, true, parentMatrix);
				const movedPxDR = projectToClientPx(movedHandleDR, cam, RECT);
				expect(movedPxDR.y).toBeGreaterThan(movedPxDown.y);
				expect(movedPxDR.x).toBeGreaterThan(startPx.x + 15);

				// Drag mouse straight UP (-80 px in clientY): handle must move UP on screen
				const nextPosUp = computeDraggedSlicePos(ctx, startPx.x, startPx.y - 80);
				const movedHandleUp = sliceHandleWorldPos('y', nextPosUp, SHAPE, true, parentMatrix);
				const movedPxUp = projectToClientPx(movedHandleUp, cam, RECT);
				expect(movedPxUp.y).toBeLessThan(startPx.y - 5);

				// Dragging strictly perpendicular to the projected screen axis produces ~0 slice motion
				const sLen = Math.hypot(ctx.screenAxisPx.x, ctx.screenAxisPx.y);
				const perpX = (-ctx.screenAxisPx.y / sLen) * 60;
				const perpY = (ctx.screenAxisPx.x / sLen) * 60;
				const nextPosPerp = computeDraggedSlicePos(ctx, startPx.x + perpX, startPx.y + perpY);
				expect(Math.abs(nextPosPerp - startPos)).toBeLessThan(0.02);
			}
		}
	});

	it('tracks exact target positions 1:1 across all axes, layouts, flip flags, and arbitrary camera angles (Perspective & Ortho)', () => {
		const cameras: THREE.Camera[] = [
			makePerspectiveCam([-4.5, 3, 4.5]),
			makePerspectiveCam([4.5, 3, -4.5]), // rotated 180 deg around Y
			makePerspectiveCam([4.2, 2.8, 3.6]),
			makePerspectiveCam([-3.5, -2.5, 4.0]), // viewing from underneath
			makeOrthoCam([-4.5, 3, 4.5]),
			makeOrthoCam([4.5, 3, -4.5]),
		];

		for (const cam of cameras) {
			for (const isDepthLayout of [true, false]) {
				for (const flipY of [false, true]) {
					for (const flipDepthZ of [true, false]) {
						const parentMatrix = buildParentMatrix(isDepthLayout, flipY);
						for (const axis of ['x', 'y', 'z'] as SliceAxis[]) {
							const startPos = 0.35;
							const targetPos = 0.78;
							const anchor = sliceHandleWorldPos(axis, startPos, SHAPE, flipDepthZ, parentMatrix);
							const target = sliceHandleWorldPos(axis, targetPos, SHAPE, flipDepthZ, parentMatrix);
							const startPx = projectToClientPx(anchor, cam, RECT);
							const targetPx = projectToClientPx(target, cam, RECT);

							const ctx = createSliceGizmoDragContext({
								axis,
								startPos,
								startClientX: startPx.x,
								startClientY: startPx.y,
								rect: RECT,
								anchorWorld: anchor,
								shape: SHAPE,
								flipDepthZ,
								isDepthLayout,
								parentMatrixWorld: parentMatrix,
								camera: cam,
							});

							// Zero movement must keep exact startPos
							expect(computeDraggedSlicePos(ctx, startPx.x, startPx.y)).toBeCloseTo(startPos, 5);

							// Dragging directly to the projected screen position of targetPos must hit targetPos accurately
							const resolved = computeDraggedSlicePos(ctx, targetPx.x, targetPx.y);
							expect(resolved).toBeCloseTo(targetPos, 2);
						}
					}
				}
			}
		}
	});

	it('does not snap backward when dragging past a perspective vanishing point', () => {
		const cam = makePerspectiveCam([-1.4, 1.5, 3.0]);
		const parentMatrix = buildParentMatrix(true, false);
		const startPos = 0.5;
		const anchor = sliceHandleWorldPos('y', startPos, SHAPE, true, parentMatrix);
		const startPx = projectToClientPx(anchor, cam, RECT);
		const farEnd = sliceHandleWorldPos('y', 1.0, SHAPE, true, parentMatrix);
		const farPx = projectToClientPx(farEnd, cam, RECT);

		const ctx = createSliceGizmoDragContext({
			axis: 'y',
			startPos,
			startClientX: startPx.x,
			startClientY: startPx.y,
			rect: RECT,
			anchorWorld: anchor,
			shape: SHAPE,
			flipDepthZ: true,
			isDepthLayout: true,
			parentMatrixWorld: parentMatrix,
			camera: cam,
		});

		// Drag far beyond the back edge of the cube in the same screen direction (toward/past vanishing point)
		const dirX = farPx.x - startPx.x;
		const dirY = farPx.y - startPx.y;
		for (const mult of [1.5, 3.0, 10.0, 40.0]) {
			const pos = computeDraggedSlicePos(ctx, startPx.x + dirX * mult, startPx.y + dirY * mult);
			expect(pos).toBeGreaterThanOrEqual(0.95);
			expect(pos).toBeLessThanOrEqual(1.0);
		}
	});

	it('handles dead-on top-down view of depth slice smoothly without NaN or jump', () => {
		const cam = makePerspectiveCam([0, 6, 0.001]);
		const parentMatrix = buildParentMatrix(true, false);
		const anchor = sliceHandleWorldPos('z', 0.5, SHAPE, true, parentMatrix);
		const startPx = projectToClientPx(anchor, cam, RECT);

		const ctx = createSliceGizmoDragContext({
			axis: 'z',
			startPos: 0.5,
			startClientX: startPx.x,
			startClientY: startPx.y,
			rect: RECT,
			anchorWorld: anchor,
			shape: SHAPE,
			flipDepthZ: true,
			isDepthLayout: true,
			parentMatrixWorld: parentMatrix,
			camera: cam,
		});

		const down = computeDraggedSlicePos(ctx, startPx.x, startPx.y + 60);
		const up = computeDraggedSlicePos(ctx, startPx.x, startPx.y - 60);
		expect(Number.isFinite(down)).toBe(true);
		expect(Number.isFinite(up)).toBe(true);
		expect(down).toBeGreaterThan(0.5);
		expect(up).toBeLessThan(0.5);
	});

	it('computes expected world slide axis vectors for depth cube', () => {
		const m = buildParentMatrix(true, false);
		const vx = computeSliceWorldAxis('x', SHAPE, true, m);
		const vy = computeSliceWorldAxis('y', SHAPE, true, m);
		const vz = computeSliceWorldAxis('z', SHAPE, true, m);
		expect(vx.x).toBeCloseTo(SHAPE.x, 5);
		expect(vy.z).toBeCloseTo(-SHAPE.y, 5); // south (+Z) -> north (-Z)
		expect(vz.y).toBeCloseTo(-SHAPE.z, 5); // shallow (+Y) -> deep (-Y)
	});
});
