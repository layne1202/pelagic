import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useColormapStore } from '@/stores/ColormapStore';
import { useImageExportStore } from '@/stores/ImageExportStore';
import { UVCube } from '@/components/plots';
import { uniformUpdater } from '@/gpu/tsl/utils/uniformUpdater';
import * as u from '@/gpu/tsl/utils/uniforms';
import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three/webgpu';
import { useShallow } from 'zustand/shallow';
import { createVolumeMaterial, createOrthoSliceMaterial } from '@/gpu/tsl';
import { updateTransferLUT } from '@/gpu/tsl/utils/volumeHelpers';
import { sampleColormap } from '@/gpu/textures/colormap';
import { ColumnMeshes } from './TransectMeshes';
import { IsosurfaceMesh } from './IsosurfaceMesh';
import { useThree } from '@react-three/fiber';
import { safeInvalidate as invalidate } from '@/lib/safeInvalidate';
import { useAxisIndices, useDimAxis, useGeoDimAxis } from '@/hooks';
import {
	detectVolumeAxisLayout,
	detectVolumeVerticalDomain,
	estimateSurfaceLandOceanCoverage,
} from '@/lib/axisOrientation';
import { GetCurrentArray } from '@/lib/helpers';
import { formatLonLabel, screenFracToLon } from '@/data/geo/projectionPresets';
import {
	computeDraggedSlicePos,
	createSliceGizmoDragContext,
	type SliceGizmoDragContext,
} from '@/lib/sliceGizmoDrag';

const SliceOutline = ({ width, height, color }: { width: number; height: number; color: string }) => {
	const geo = useMemo(() => {
		const pts = [
			new THREE.Vector3(-width / 2, -height / 2, 0),
			new THREE.Vector3(width / 2, -height / 2, 0),
			new THREE.Vector3(width / 2, height / 2, 0),
			new THREE.Vector3(-width / 2, height / 2, 0),
			new THREE.Vector3(-width / 2, -height / 2, 0),
		];
		return new THREE.BufferGeometry().setFromPoints(pts);
	}, [width, height]);
	const mat = useMemo(() => new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9, depthWrite: false }), [color]);
	const lineObj = useMemo(() => {
		const line = new THREE.Line(geo, mat);
		line.renderOrder = 3;
		return line;
	}, [geo, mat]);
	useEffect(() => () => { geo.dispose(); mat.dispose(); }, [geo, mat]);
	return <primitive object={lineObj} />;
};

const EMPTY_TF_LUT_PLACEHOLDER = (() => {
	const t = new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
	t.minFilter = t.magFilter = THREE.LinearFilter;
	t.needsUpdate = true;
	return t;
})();

const deferDisposeTexture = (tex: THREE.DataTexture | null) => {
	if (!tex) return;
	const disposeSafely = () => {
		try { tex.dispose(); } catch {}
	};
	if (typeof requestAnimationFrame === 'function') {
		requestAnimationFrame(() => requestAnimationFrame(disposeSafely));
	} else {
		setTimeout(disposeSafely, 50);
	}
};

const HoverCrosshairDot = ({
	axis,
	width,
	height,
	flipDepthZ,
	flipY,
}: {
	axis: 'x' | 'y' | 'z';
	width: number;
	height: number;
	flipDepthZ: boolean;
	flipY: boolean;
}) => {
	const hoverCoord = usePlotStore(s => s.hoverCoord);
	const geo = useMemo(() => new THREE.SphereGeometry(Math.max(width, height) * 0.014, 14, 14), [width, height]);
	const mat = useMemo(() => new THREE.MeshBasicMaterial({ color: '#fef08a', depthTest: false, transparent: true, opacity: 0.95 }), []);
	useEffect(() => () => { geo.dispose(); mat.dispose(); }, [geo, mat]);
	if (!hoverCoord || hoverCoord.axis !== axis) return null;
	let lx = 0, ly = 0;
	const fy = hoverCoord.fracY ?? 0.5;
	const yf = flipY ? 1 - fy : fy;
	if (axis === 'y') {
		lx = ((hoverCoord.fracX ?? 0.5) - 0.5) * width;
		const zf = hoverCoord.fracZ ?? 0.5;
		ly = ((flipDepthZ ? 1 - zf : zf) - 0.5) * height;
	} else if (axis === 'x') {
		const zf = hoverCoord.fracZ ?? 0.5;
		lx = ((flipDepthZ ? 1 - zf : zf) - 0.5) * width;
		ly = (yf - 0.5) * height;
	} else {
		lx = ((hoverCoord.fracX ?? 0.5) - 0.5) * width;
		ly = (yf - 0.5) * height;
	}
	return <mesh position={[lx, ly, 0]} geometry={geo} material={mat} renderOrder={10} />;
};

const OrthoSlicePlane = ({
	axis,
	pos,
	shape,
	flipDepthZ,
	flipY,
	isDepthLayout,
}: {
	axis: 'x' | 'y' | 'z';
	pos: number;
	shape: THREE.Vector3;
	flipDepthZ: boolean;
	flipY: boolean;
	isDepthLayout: boolean;
}) => {
	const { colorScale, centralLon, is360Deg, setSliceXPos, setSliceYPos, setSliceZPos, setSliceDragLabel } = usePlotStore(useShallow(s => ({
		colorScale: s.colorScale, centralLon: s.centralLon, is360Deg: s.is360Deg,
		setSliceXPos: s.setSliceXPos, setSliceYPos: s.setSliceYPos, setSliceZPos: s.setSliceZPos, setSliceDragLabel: s.setSliceDragLabel,
	})));
	const { isExportingVideo, isExportingStatic, hideAxisControls } = useImageExportStore(useShallow(s => ({
		isExportingVideo: s.isExportingVideo,
		isExportingStatic: s.isExportingStatic,
		hideAxisControls: s.hideAxisControls,
	})));
	const hideGizmo = Boolean(isExportingVideo || isExportingStatic || hideAxisControls);
	const { xArray, yArray, zArray } = useDimAxis();
	const { dimNames, mapVersion } = useGlobalStore(useShallow(s => ({ dimNames: s.dimNames, mapVersion: s.mapVersion })));
	const { xIdx, yIdx, zIdx } = useAxisIndices();
	const { gl, camera } = useThree();
	const sliceGroupRef = useRef<THREE.Group>(null);
	const draggingRef = useRef<SliceGizmoDragContext | null>(null);
	const cleanupDragRef = useRef<(() => void) | null>(null);
	const { material, sliceOffset } = useMemo(
		() => createOrthoSliceMaterial(axis),
		[axis, colorScale, mapVersion]
	);

	const [w, h, position, rotation, frameColor]: [number, number, [number, number, number], [number, number, number], string] = useMemo(() => {
		const clamped = Math.max(0, Math.min(1, pos));
		if (axis === 'x') {
			return [shape.z, shape.y, [(clamped - 0.5) * shape.x, 0, 0], [0, -Math.PI / 2, 0], '#fb923c'];
		}
		if (axis === 'y') {
			return [shape.x, shape.z, [0, (clamped - 0.5) * shape.y, 0], [Math.PI / 2, 0, 0], '#34d399'];
		}
		return [shape.x, shape.y, [0, 0, (flipDepthZ ? 0.5 - clamped : clamped - 0.5) * shape.z], [0, 0, 0], '#38bdf8'];
	}, [axis, pos, shape.x, shape.y, shape.z, flipDepthZ]);

	const geo = useMemo(() => new THREE.PlaneGeometry(w, h), [w, h]);
	const handleGeo = useMemo(() => new THREE.BoxGeometry(Math.max(w * 0.14, 0.14), Math.max(h * 0.018, 0.028), 0.024), [w, h]);
	const handleMat = useMemo(() => new THREE.MeshBasicMaterial({ color: frameColor, transparent: true, opacity: 0.72, depthWrite: false }), [frameColor]);

	useEffect(() => {
		sliceOffset.value = Math.max(0, Math.min(1, pos));
		invalidate();
	}, [pos, sliceOffset]);

	useEffect(() => () => { cleanupDragRef.current?.(); }, []);
	useEffect(() => () => { material.dispose(); }, [material]);
	useEffect(() => () => { geo.dispose(); }, [geo]);
	useEffect(() => () => { handleGeo.dispose(); handleMat.dispose(); }, [handleGeo, handleMat]);

	// Direct 3D Slice Gizmo drag handler (exact 3D ray-to-line tracking + screen-axis projection fallback)
	const startGizmoDrag = (e: any) => {
		const ev = e.nativeEvent as PointerEvent;
		if (ev && typeof ev.button === 'number' && ev.button !== 0) return;
		e.stopPropagation();
		cleanupDragRef.current?.();
		const dom = gl.domElement;
		const controls = (camera as any)?.userData?.controls;
		if (controls) controls.enabled = false;
		document.body.style.cursor = 'grabbing';

		const parent = sliceGroupRef.current?.parent;
		let parentMatrixWorld: THREE.Matrix4;
		if (parent) {
			parent.updateWorldMatrix(true, false);
			parentMatrixWorld = parent.matrixWorld.clone();
		} else {
			parentMatrixWorld = new THREE.Matrix4();
			if (isDepthLayout) {
				parentMatrixWorld.makeRotationX(-Math.PI / 2);
			}
			if (flipY) {
				parentMatrixWorld.multiply(new THREE.Matrix4().makeScale(1, -1, 1));
			}
		}

		const anchorWorld = e.point
			? new THREE.Vector3(e.point.x, e.point.y, e.point.z)
			: new THREE.Vector3(position[0], position[1], position[2]).applyMatrix4(parentMatrixWorld);

		const domRect = dom.getBoundingClientRect();
		const dragCtx = createSliceGizmoDragContext({
			axis,
			startPos: pos,
			startClientX: ev.clientX,
			startClientY: ev.clientY,
			rect: {
				left: domRect.left,
				top: domRect.top,
				width: domRect.width || dom.clientWidth || 1,
				height: domRect.height || dom.clientHeight || 1,
			},
			anchorWorld,
			shape,
			flipDepthZ,
			isDepthLayout,
			parentMatrixWorld,
			camera,
		});
		draggingRef.current = dragCtx;

		const formatBadge = (p: number) => {
			const arr = axis === 'x' ? xArray : axis === 'y' ? yArray : zArray;
			const nm = axis === 'x' ? dimNames[xIdx] : axis === 'y' ? dimNames[yIdx] : dimNames[zIdx];
			if (axis === 'x' && arr && arr.length >= 2) {
				const span = Math.abs(Number(arr[arr.length - 1]) - Number(arr[0]));
				if (is360Deg || span >= 350) {
					return `${nm ?? 'lon'}: ${formatLonLabel(screenFracToLon(p, centralLon))}`;
				}
			}
			const rawIdx = arr && arr.length > 0 ? Math.max(0, Math.min(arr.length - 1, Math.round(p * (arr.length - 1)))) : 0;
			// OrthoSlicePlane sits inside <group scale={[1, flipY ? -1 : 1, 1]}>;
			// when flipY is true, pos=0 hits north (raw row 0) while yArray from useDimAxis() is ascending south->north.
			const idx = axis === 'y' && flipY && arr && arr.length > 0 ? (arr.length - 1 - rawIdx) : rawIdx;
			const val = arr?.[idx];
			return `${nm ?? axis.toUpperCase()}: ${Number.isFinite(val) ? Number(val).toFixed(1) : idx}`;
		};
		setSliceDragLabel(formatBadge(dragCtx.startPos));

		const onMove = (me: PointerEvent) => {
			const ctx = draggingRef.current;
			if (!ctx) return;
			const next = computeDraggedSlicePos(ctx, me.clientX, me.clientY);
			if (axis === 'x') setSliceXPos(next);
			else if (axis === 'y') setSliceYPos(next);
			else setSliceZPos(next);
			setSliceDragLabel(formatBadge(next));
			invalidate();
		};
		const endDrag = () => {
			draggingRef.current = null;
			if (controls) controls.enabled = true;
			document.body.style.cursor = '';
			setSliceDragLabel(null);
			window.removeEventListener('pointermove', onMove);
			window.removeEventListener('pointerup', endDrag);
			window.removeEventListener('pointercancel', endDrag);
			window.removeEventListener('blur', endDrag);
			cleanupDragRef.current = null;
		};
		cleanupDragRef.current = endDrag;
		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', endDrag);
		window.addEventListener('pointercancel', endDrag);
		window.addEventListener('blur', endDrag);
	};

	return (
		<group ref={sliceGroupRef} position={position} rotation={rotation}>
			<mesh geometry={geo} material={material} renderOrder={2} />
			<SliceOutline width={w} height={h} color={frameColor} />
			<HoverCrosshairDot axis={axis} width={w} height={h} flipDepthZ={flipDepthZ} flipY={flipY} />
			{/* Interactive 3D slice drag handle on top edge (hidden during static/video exports) */}
			{!hideGizmo && (
				<mesh
					position={[0, h / 2, 0]}
					geometry={handleGeo}
					material={handleMat}
					renderOrder={4}
					onPointerDown={startGizmoDrag}
					onPointerOver={() => { document.body.style.cursor = 'grab'; }}
					onPointerOut={() => { if (!draggingRef.current) document.body.style.cursor = ''; }}
				/>
			)}
		</group>
	);
};

export const DataCube = () => {
	const {
		shape, flipY, dimNames, dimUnits, mapVersion, dataShape, borderCompatible,
		initStore, variable, mainTextures,
	} = useGlobalStore(useShallow(s => ({
		shape: s.shape,
		flipY: s.flipY,
		dimNames: s.dimNames,
		dimUnits: s.dimUnits,
		mapVersion: s.mapVersion,
		dataShape: s.dataShape,
		borderCompatible: s.borderCompatible,
		initStore: s.initStore,
		variable: s.variable,
		mainTextures: s.mainTextures,
	})));
	const {
		useOrtho, valueRange, useRayMarch, volumeMode, transparency,
		vTransferScale, vTransferRange, vOpacityMode, vShowVolume,
		revTransparency, colorScale, fillValue,
		showSliceX, showSliceY, showSliceZ, sliceXPos, sliceYPos, sliceZPos,
	} = usePlotStore(useShallow(s => ({
		useOrtho: s.useOrtho, valueRange: s.valueRange, useRayMarch: s.useRayMarch, volumeMode: s.volumeMode,
		transparency: s.transparency, vTransferScale: s.vTransferScale, vTransferRange: s.vTransferRange,
		vOpacityMode: s.vOpacityMode, vShowVolume: s.vShowVolume,
		revTransparency: s.revTransparency, colorScale: s.colorScale, fillValue: s.fillValue,
		showSliceX: s.showSliceX, showSliceY: s.showSliceY, showSliceZ: s.showSliceZ,
		sliceXPos: s.sliceXPos, sliceYPos: s.sliceYPos, sliceZPos: s.sliceZPos,
	})));
	const { zIdx } = useAxisIndices();
	const { zArray } = useDimAxis();
	const { rawYArray: geoRawYArray, xArray: geoXArray } = useGeoDimAxis();
	const volLayout = useMemo(() => detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]), [dimNames, dimUnits, zIdx]);
	const isDepthLayout = volLayout === 'depth';
	const surfaceCoverage = useMemo(() => {
		if (!isDepthLayout || !borderCompatible) return null;
		try {
			const raw = GetCurrentArray();
			return estimateSurfaceLandOceanCoverage(raw, dataShape, geoRawYArray, geoXArray, { fillValue });
		} catch {
			return null;
		}
		// Land/ocean coverage is static across timesteps for the same dataset & variable;
		// intentionally omit `dataVersion` so Volume time playback never triggers a 138 MB
		// GetCurrentArray() stitch on every timestep!
	}, [initStore, variable, dataShape, borderCompatible, isDepthLayout, geoRawYArray, geoXArray, fillValue, mainTextures]);
	const verticalDomain = useMemo(
		() =>
			detectVolumeVerticalDomain({
				dimName: dimNames[zIdx],
				dimUnit: dimUnits[zIdx],
				zArray,
				landValidRatio: surfaceCoverage?.landValidRatio ?? null,
				oceanValidRatio: surfaceCoverage?.oceanValidRatio ?? null,
				varName: variable,
			}),
		[dimNames, dimUnits, zIdx, zArray, surfaceCoverage, variable]
	);
	const flipDepthZ = useMemo(
		() => isDepthLayout && verticalDomain.flipVerticalZ,
		[isDepthLayout, verticalDomain.flipVerticalZ]
	);
	// Subscribe directly to colormap store so switching/flipping colormaps always rebuilds tfLUT immediately
	const { colormap, colormapName, flipColormap } = useColormapStore(useShallow(s => ({
		colormap: s.colormap, colormapName: s.colormapName, flipColormap: s.flipColormap
	})));

	const shaderMaterial = useMemo(
		() => createVolumeMaterial(useRayMarch ? 'raymarch' : 'dda', volumeMode, useOrtho),
		[useRayMarch, volumeMode, useOrtho, colorScale, mapVersion]
	);
	const geometry = useMemo(() => new THREE.BoxGeometry(shape.x, shape.y, shape.z), [shape]);
	// Keep ONE persistent 256x1 RGBA16F transfer-function texture and update its buffer in-place per slider tick
	const tfLutTexture = useMemo(() => {
		const tex = new THREE.DataTexture(new Uint16Array(256 * 4), 256, 1, THREE.RGBAFormat, THREE.HalfFloatType);
		tex.minFilter = tex.magFilter = THREE.LinearFilter;
		return tex;
	}, []);

	// --- UPDATE TRANSFER LUT IN-PLACE (zero DataTexture / THREE.Color allocations per slider tick) --- //
	useEffect(() => {
		const cmapFunc = (val: number) => sampleColormap(val, colormap as THREE.DataTexture);
		updateTransferLUT(tfLutTexture, {
			cmap: cmapFunc,
			threshold: valueRange as [number, number],
			revTransparency,
			transparency,
			opacityMag: vTransferScale,
			useClipScale: vTransferRange,
			opacityMode: vOpacityMode,
		});
		if (u.tfLUT.value !== tfLutTexture) {
			u.tfLUT.value = tfLutTexture;
		}
		invalidate();
	}, [tfLutTexture, valueRange, revTransparency, transparency, vTransferScale, vTransferRange, vOpacityMode, colormap, colormapName, flipColormap]);

	useEffect(() => () => {
		if (u.tfLUT.value === tfLutTexture) {
			u.tfLUT.value = EMPTY_TF_LUT_PLACEHOLDER;
		}
		deferDisposeTexture(tfLutTexture);
	}, [tfLutTexture]);

	uniformUpdater();
	// --- CLEANUP --- //
	useEffect(() => () => { shaderMaterial.dispose(); }, [shaderMaterial]);
	useEffect(() => () => { geometry.dispose(); }, [geometry]);

	return (
		// Depth cube (Rx(-90°)): X = lon (left→right), Y = lat (front→back), Z = depth (vertical, shallow top → deep bottom)
		// Time cube (unrotated): X = lon (left→right), Y = time (front→back), Z = lat (vertical, south bottom → north top)
		<group rotation={[isDepthLayout ? -Math.PI / 2 : 0, 0, 0]}>
			<ColumnMeshes />
			<UVCube />
			<group scale={[1, flipY ? -1 : 1, 1]}>
				{vShowVolume && <mesh geometry={geometry} material={shaderMaterial} />}
				{showSliceX && <OrthoSlicePlane axis="x" pos={sliceXPos} shape={shape} flipDepthZ={flipDepthZ} flipY={flipY} isDepthLayout={isDepthLayout} />}
				{showSliceY && <OrthoSlicePlane axis="y" pos={sliceYPos} shape={shape} flipDepthZ={flipDepthZ} flipY={flipY} isDepthLayout={isDepthLayout} />}
				{showSliceZ && <OrthoSlicePlane axis="z" pos={sliceZPos} shape={shape} flipDepthZ={flipDepthZ} flipY={flipY} isDepthLayout={isDepthLayout} />}
				<IsosurfaceMesh flipDepthZ={flipDepthZ} flipY={flipY} />
			</group>
		</group>
	);
};
