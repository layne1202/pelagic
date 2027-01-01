import { OrbitControls } from '@react-three/drei';
import React, { useMemo, useRef, useEffect, useCallback } from 'react';
import * as THREE from 'three/webgpu';
import proj4 from 'proj4';
import { PointCloud, DataCube, FlatMap, Sphere, CountryBorders, AxisLines, SphereBlocks, FlatBlocks, KeyFramePreviewer } from '@/components/plots';
import { Canvas, useThree } from '@react-three/fiber';
import { ArrayToTexture, createDataTexture } from '@/gpu/textures';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useColormapStore } from '@/stores/ColormapStore';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useImageExportStore } from '@/stores/ImageExportStore';
import { useShallow } from 'zustand/shallow';
import { Navbar, Colorbar, ExportExtent, ShaderEditor, KeyFrames, AxisBars } from '../ui';
import { overLayTunnel } from '@/components/elements/InfoViewer';
import { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import ExportCanvas from '@/components/elements/ExportCanvas';
import { CrossSectionPanel } from '@/components/elements/CrossSectionPanel';
import { TimeSeriesDrawer } from '@/components/elements/TimeSeriesDrawer';
import { DepthProfileDrawer } from '@/components/elements/DepthProfileDrawer';
import { PointProbe } from '@/components/elements/PointProbe';
import { LayerBar } from '@/components/elements/LayerBar';
import { OceanAnalysisPanel } from '@/components/elements/OceanAnalysisPanel';
import { MetadataModal } from '@/components/elements/MetadataModal';
import { StarDiscoveryModal } from '@/components/elements/StarDiscoveryModal';
import { DiffModal } from '@/components/elements/DiffModal';
import { SparsePointsOverlay } from '@/components/plots/SparsePointsOverlay';
import { CommandPalette } from '@/components/elements/CommandPalette';
import { ArrayGridModal } from '@/components/elements/ArrayGridModal';
import { SplitCompareModal } from '@/components/elements/SplitCompareModal';
import { PythonExportModal } from '@/components/elements/PythonExportModal';
import { VectorPanel } from '@/components/elements/VectorPanel';
import { VectorOverlay } from '@/components/plots/VectorOverlay';
import { TransectLineOverlay } from '@/components/plots/TransectLineOverlay';
import { SurfaceMarkers } from '@/components/elements/SurfaceMarkers';
import { RegionAndStippleOverlays, normLon180 } from '@/components/plots/RegionAndStippleOverlays';
import { Starfield, prewarmStarfield } from '@/components/plots/Starfield';
import AnalysisOptions from '@/components/layout/MainPanel/AnalysisOptions';
import { createDataTexture as reloadDataTex } from '@/gpu/textures';
import { getAxisDimAxis, getDimAxis, useAxisIndices, useDataFetcher } from '@/hooks';
import { getAxisIndices } from '@/hooks/useAxisIndices';
import { reproject, resetProjection, unwrapMonotonicLon } from '@/gpu/textures/ProjectionTexture';
import { GetCurrentArray } from '@/lib/helpers';
import { isCurrentArrayFresh, ensureFreshCurrentArray } from '@/data/zarr/GetArray';
import { unwrapLonAxis } from '@/lib/lonWrap';
import { syncDestCRSCentralLon } from '@/components/elements/CentralMeridianControl';
import * as u from '@/gpu/tsl/utils/uniforms'
import { useT } from '@/lib/i18n';
import { detectVolumeAxisLayout, getToolSeriesCapabilities } from '@/lib/axisOrientation';
import { findAdjacentValidSlice, setSparseViewModeAsync } from '@/lib/sparseComposite';
import { markRendererReady, safeInvalidate as invalidate } from '@/lib/safeInvalidate';

import { DEFAULT_CENTRAL_LON, DEFAULT_NATIVE_CRS, PROJECTION_PRESETS, computeSphereFocus, computeVolumeLonShift, detectPresetId, lonLatToSphereDir } from '@/data/geo/projectionPresets';
import { computeAdaptiveResetMetrics, lerpLogScale } from '@/lib/cameraTransitions';
import { workspaceSnapshotRegistry } from '@/lib/workspaceSnapshotRegistry';

const SliceDragBadge = () => {
  const lbl = usePlotStore(s => s.sliceDragLabel);
  const hasSparse = usePlotStore(s => Boolean(s.sparseInfo));
  if (!lbl) return null;
  return (
    <div className={`fixed ${hasSparse ? 'top-[142px]' : 'top-[124px]'} left-1/2 -translate-x-1/2 z-[75] px-3 py-1 rounded-full bg-popover text-popover-foreground border border-primary/40 shadow-lg text-xs font-mono tabular-nums pointer-events-none`}>
      {lbl}
    </div>
  );
};

const SparseNoticeBadge = () => {
  const { t } = useT();
  const zh = t.plot === '绘图';
  const sparseInfo = usePlotStore(s => s.sparseInfo);
  const sparseViewMode = usePlotStore(s => s.sparseViewMode);
  const sparseBoost = usePlotStore(s => s.sparseBoost);
  const setSparseBoost = usePlotStore(s => s.setSparseBoost);
  const animProg = usePlotStore(s => s.animProg);
  const setAnimProg = usePlotStore(s => s.setAnimProg);
  const plotType = usePlotStore(s => s.plotType);
  if (!sparseInfo) return null;

  const nz = sparseInfo.validCounts.length;
  const maxIdx = Math.max(0, nz - 1);
  const curIdx = Math.max(0, Math.min(maxIdx, Math.round(animProg * maxIdx)));
  const curValid = sparseInfo.validCounts[curIdx] ?? sparseInfo.validCount;
  const curPct = sparseInfo.totalCount > 0 ? (curValid / sparseInfo.totalCount) * 100 : sparseInfo.validPct;
  const isEmpty = sparseViewMode === 'slice' && curValid === 0;
  const prevValid = nz > 1 ? findAdjacentValidSlice(sparseInfo.validCounts, curIdx, -1) : null;
  const nextValid = nz > 1 ? findAdjacentValidSlice(sparseInfo.validCounts, curIdx, 1) : null;
  const jumpTo = (idx: number | null) => {
    if (idx === null || maxIdx <= 0) return;
    usePlotStore.setState({ animate: false });
    setAnimProg(idx / maxIdx);
    invalidate();
  };

  return (
    <div className="fixed top-[88px] left-1/2 -translate-x-1/2 z-[64] flex flex-wrap items-center justify-center gap-1.5 rounded-full border border-sky-500/35 bg-popover/92 backdrop-blur-xl px-2.5 py-1 text-[11px] font-medium text-popover-foreground shadow-md max-w-[calc(100vw-160px)]">
      <span className={`size-2 rounded-full shrink-0 ${isEmpty ? 'bg-amber-400' : 'bg-sky-400'}`} />
      {sparseViewMode === 'composite' ? (
        <span className="tabular-nums whitespace-nowrap">
          {zh
            ? `全期合成 · ${sparseInfo.everValidCount.toLocaleString()} 格 (${sparseInfo.everValidPct.toFixed(1)}%)`
            : `Composite · ${sparseInfo.everValidCount.toLocaleString()} cells (${sparseInfo.everValidPct.toFixed(1)}%)`}
        </span>
      ) : (
        <span className="tabular-nums whitespace-nowrap">
          {isEmpty
            ? (zh ? '此月无观测 (0%)' : 'Empty month (0%)')
            : (zh
              ? `稀疏观测 ${curValid.toLocaleString()} 格 (${curPct.toFixed(2)}%)`
              : `Sparse ${curValid.toLocaleString()} cells (${curPct.toFixed(2)}%)`)}
        </span>
      )}

      {nz > 1 && (
        <div className="inline-flex items-center rounded-full bg-muted/70 p-0.5 ml-0.5">
          <button
            type="button"
            onClick={() => setSparseViewModeAsync('slice')}
            className={`px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer transition-colors ${
              sparseViewMode === 'slice' ? 'bg-background text-foreground shadow-sm font-semibold' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {zh ? '单月' : 'Slice'}
          </button>
          <button
            type="button"
            onClick={() => setSparseViewModeAsync('composite')}
            className={`px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer transition-colors ${
              sparseViewMode === 'composite' ? 'bg-sky-500/20 text-sky-700 dark:text-sky-300 font-semibold' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {zh ? '全期合成' : 'Composite'}
          </button>
        </div>
      )}

      {sparseViewMode === 'slice' && nz > 1 && (
        <div className="inline-flex items-center gap-0.5">
          <button
            type="button"
            disabled={prevValid === null}
            onClick={() => jumpTo(prevValid)}
            title={zh ? '跳到上一个有效观测月' : 'Previous non-empty month'}
            className="h-5 px-1.5 rounded-full bg-muted/60 hover:bg-muted disabled:opacity-30 text-[10px] cursor-pointer"
          >
            ◀
          </button>
          <button
            type="button"
            disabled={curIdx === sparseInfo.peakIdx}
            onClick={() => jumpTo(sparseInfo.peakIdx)}
            title={zh ? '跳到观测覆盖最多的月份' : 'Jump to peak coverage month'}
            className="h-5 px-2 rounded-full bg-muted/60 hover:bg-muted disabled:opacity-35 text-[10px] cursor-pointer whitespace-nowrap"
          >
            {zh ? '峰值月' : 'Peak'}
          </button>
          <button
            type="button"
            disabled={nextValid === null}
            onClick={() => jumpTo(nextValid)}
            title={zh ? '跳到下一个有效观测月' : 'Next non-empty month'}
            className="h-5 px-1.5 rounded-full bg-muted/60 hover:bg-muted disabled:opacity-30 text-[10px] cursor-pointer"
          >
            ▶
          </button>
        </div>
      )}

      {sparseViewMode === 'slice' && !isEmpty && plotType === 'flat' && (
        <button
          type="button"
          onClick={() => setSparseBoost(!sparseBoost)}
          className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold cursor-pointer transition-colors whitespace-nowrap ${
            sparseBoost
              ? 'bg-sky-500/20 text-sky-700 dark:text-sky-300 border border-sky-500/40 dark:border-sky-400/40'
              : 'bg-muted/70 text-muted-foreground hover:text-foreground border border-border/60'
          }`}
        >
          {sparseBoost ? (zh ? '点位增强' : 'Boost ON') : (zh ? '原始像元' : 'Raw Cells')}
        </button>
      )}
    </div>
  );
};

const TransectNotice = () =>{
  const { t } = useT()
  const zh = t.plot === '绘图'
  const selectTS = usePlotStore(s => s.selectTS)
  const selectProfile = usePlotStore(s => s.selectProfile)
  const activePickTarget = usePlotStore(s => s.activePickTarget)
  const multiFileInfo = usePlotStore(s => s.multiFileInfo)
  const transectMode = usePlotStore(s => s.transectMode)
  const transectPts = usePlotStore(s => s.transectPoints)
  const boxDrawMode = usePlotStore(s => s.boxDrawMode)
  const { dataShape, dimNames, dimUnits, zMeta, variable } = useGlobalStore(useShallow(s => ({
    dataShape: s.dataShape, dimNames: s.dimNames, dimUnits: s.dimUnits, zMeta: s.zMeta, variable: s.variable
  })))
  const { zIdx } = useAxisIndices()
  const cap = getToolSeriesCapabilities({
    dataShape, dimNames, dimUnits, zIdx, zMeta, variable, multiFileInfo,
  })
  return (
    <>
    {selectTS && activePickTarget === 'timeseries' && cap.hasTimeSeries && (
      <div className="transect-notice">
        {zh ? '时间序列选点模式：点击提取随时间变化曲线（可连续多点对比，Esc 退出）' : 'Time Series Mode: click to sample time series (multi-point supported, Esc to exit)'}
      </div>
    )}
    {selectProfile && activePickTarget === 'profile' && cap.hasDepthProfile && (
      <div className="transect-notice" style={{ background: 'rgba(16,185,129,0.92)' }}>
        {zh ? '深度廓线选点模式：点击提取垂直深度廓线（可连续多点对比，Esc 退出）' : 'Depth Profile Mode: click to sample vertical profile (multi-point supported, Esc to exit)'}
      </div>
    )}
    {transectMode && (
      <div className="transect-notice" style={{ background: 'rgba(14,165,233,0.92)' }}>
        {transectPts.length === 0
          ? (zh ? '任意断面选点：点击起点 A（Esc 取消）' : 'Transect Mode: click start point A (Esc to cancel)')
          : (zh ? '任意断面选点：点击终点 B（Esc 取消）' : 'Transect Mode: click end point B (Esc to cancel)')}
      </div>
    )}
    {boxDrawMode && (
      <div className="transect-notice" style={{ background: 'rgba(14,165,233,0.92)' }}>
        {zh
          ? '框选模式：在主图上按住左键拖拽划定研究区域（Esc 退出）'
          : 'Region Box Mode: click and drag on the map to draw a region (Esc to exit)'}
      </div>
    )}
    </>
  )
}

const DiffBadge = () => {
  const { t } = useT()
  const zh = t.plot === '绘图'
  const diffMeta = usePlotStore(s => s.diffMeta)
  if (!diffMeta) return null
  const handleExit = async () => {
    usePlotStore.setState({ diffMeta: null, cScale: 1, cOffset: 0 })
    useAnalysisStore.setState({ analysisMode: false, analysisArray: new Uint8Array(1) })
    useGlobalStore.setState({
      valueScales: [{ minVal: diffMeta.origMin, maxVal: diffMeta.origMax }],
      scalingFactors: [diffMeta.origScaling],
    })
    if (diffMeta.origColormapName) {
      const cm = useColormapStore.getState()
      cm.setFlipColormap(Boolean(diffMeta.origFlipColormap))
      cm.setColormapName(diffMeta.origColormapName)
    }
    await reloadDataTex()
  }
  return (
    <div className="fixed top-[90px] right-4 z-[65] max-w-[min(440px,calc(100vw-32px))] flex items-center gap-2 rounded-full bg-popover/90 text-popover-foreground border border-primary/40 backdrop-blur-xl px-3.5 py-1.5 text-xs font-medium shadow-lg">
      <span className="w-2 h-2 rounded-full bg-primary shrink-0" />
      <span className="truncate">{zh ? `对比模式：${diffMeta.op} (${diffMeta.labelA} vs ${diffMeta.labelB})` : `Diff: ${diffMeta.op} (${diffMeta.labelA} vs ${diffMeta.labelB})`}</span>
      <button type="button" className="ml-1 shrink-0 px-2 py-0.5 rounded-full bg-secondary hover:bg-accent text-secondary-foreground cursor-pointer font-semibold text-[11px] transition-colors" onClick={handleExit}>
        {zh ? '退出' : 'Exit'}
      </button>
    </div>
  )
}
const FLAT_FRUSTUM_SIZE = 50;

function computeSphereRatio(viewportH: number): number {
  const safeH = Math.max(viewportH, 300);
  // Keep generous top/bottom clearance so the globe (incl. atmospheric halo)
  // never overlaps the Colorbar or bottom LayerBar playback controls.
  return Math.max(0.48, Math.min(0.75, (safeH - 228) / safeH));
}

function computeSphereDistance(viewportH: number, fovDeg = 50): number {
  const ratio = computeSphereRatio(viewportH);
  const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(fovDeg / 2));
  const tanTheta = ratio * tanHalfFov;
  return Math.sqrt(1 / (tanTheta * tanTheta) + 1);
}

function computeFlatOrthoZoom(aspect: number, mapW: number, mapH: number): number {
  const safeW = Math.max(mapW, 0.1);
  const safeH = Math.max(mapH, 0.1);
  // Leave generous clearance for colorbar, X-axis ticks/label, bottom LayerBar & sidebars
  const zoomW = (FLAT_FRUSTUM_SIZE * aspect) / (safeW / 0.58);
  const zoomH = FLAT_FRUSTUM_SIZE / (safeH / 0.50);
  return Math.max(10, Math.min(zoomW, zoomH));
}

function computeFlatPerspDistance(aspect: number, mapW: number, mapH: number, fovDeg = 50): number {
  const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(fovDeg / 2));
  const distH = (mapH / 0.54) / (2 * tanHalfFov);
  const distW = (mapW / 0.62) / (2 * tanHalfFov * Math.max(aspect, 0.1));
  return Math.max(2.0, distH, distW);
}

function computeSphereOrthoZoom(viewportH: number): number {
  return (FLAT_FRUSTUM_SIZE * computeSphereRatio(viewportH)) / 2.0;
}

const Orbiter = ({isFlat} : {isFlat  : boolean}) =>{
  const {resetCamera, useOrtho, displaceFaces, cameraPosition, overRideCamera, plotType, centralLon, cameraPreset, cameraZoomReq, focusLonLat, lonExtent, latExtent, geoFocusExtent, boxDrawMode} = usePlotStore(useShallow(s => ({
    resetCamera: s.resetCamera, useOrtho: s.useOrtho, displaceFaces: s.displaceFaces,
    cameraPosition: s.cameraPosition, overRideCamera: s.overRideCamera, plotType: s.plotType,
    centralLon: s.centralLon, cameraPreset: s.cameraPreset, cameraZoomReq: s.cameraZoomReq, focusLonLat: s.focusLonLat,
    lonExtent: s.lonExtent, latExtent: s.latExtent, geoFocusExtent: s.geoFocusExtent,
    boxDrawMode: s.boxDrawMode
  })))
  const { shape, plotOn, borderCompatible } = useGlobalStore(useShallow(s => ({
    shape: s.shape, plotOn: s.plotOn, borderCompatible: s.borderCompatible
  })))
  const usesCenteredPan = plotType === 'sphere' || plotType === 'volume' || plotType === 'point-cloud';
  const effectiveLonExtent: [number, number] = geoFocusExtent?.lon ?? lonExtent;
  const effectiveLatExtent: [number, number] = geoFocusExtent?.lat ?? latExtent;
  const getSphereFocus = () =>
    computeSphereFocus({
      borderCompatible,
      lonExtent: effectiveLonExtent,
      latExtent: effectiveLatExtent,
      defaultCentralLon: centralLon,
      fullGlobeDist: computeSphereDistance(size.height),
    });
  const setCameraRef = useImageExportStore(s => s.setCameraRef)
  const setControlsTargetRef = useImageExportStore(s => s.setControlsTargetRef)
  const orbitRef = useRef<OrbitControlsImpl | null>(null)
  const controlsTargetRef = useRef<THREE.Vector3 | null>(null)
  const hasMounted = useRef(false);
  const prevResetCameraRef = useRef<boolean>(resetCamera);
  const cameraRef = useRef<THREE.Camera | null>(null)
  const animCancelRef = useRef<number | null>(null)
  const viewPanRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  const lastHandledPresetNonceRef = useRef<number>(0)
  const lastHandledFocusSeqRef = useRef<number>(0)
  const {set, camera, size, gl} = useThree()

  const applyViewPan = (cam: THREE.Camera | null, px: number, py: number) => {
    if (!cam) return;
    const c = cam as THREE.PerspectiveCamera | THREE.OrthographicCamera;
    const w = Math.max(size.width, 1);
    const h = Math.max(size.height, 1);
    if (Math.abs(px) < 0.05 && Math.abs(py) < 0.05) {
      if (c.view?.enabled) c.clearViewOffset();
    } else {
      c.setViewOffset(w, h, -px, -py, w, h);
    }
    c.updateProjectionMatrix();
  };

  const get3DBoxDimensions = (): [number, number, number] => {
    const gsLive = useGlobalStore.getState();
    const liveShape = gsLive.shape;
    if (plotType === 'point-cloud') {
      const ds = gsLive.dataShape;
      const nz = ds.length >= 3 ? Math.max(1, ds[0] ?? 1) : 1;
      const ny = ds.length >= 3 ? Math.max(1, ds[1] ?? 1) : Math.max(1, ds[0] ?? 1);
      const nx = ds.length >= 3 ? Math.max(1, ds[2] ?? 1) : Math.max(1, ds[1] ?? 1);
      const globalScale = nx / 500;
      const timeScale = usePlotStore.getState().timeScale || 1;
      const bx = Math.max(1.2, 2 * globalScale);
      const by = Math.max(0.8, 2 * (ny / nx) * globalScale);
      const bz = Math.max(0.8, 2 * (nz / nx) * timeScale * globalScale);
      return [bx, by, bz];
    }
    return [liveShape.x || 2, liveShape.y || 1, Math.max(liveShape.z || 2, 2)];
  };

  const computeVolumeDistance = () => {
    // Adaptive distance based on LIVE bounding box + viewport aspect so right ticks stay clear of toolbar
    const [bx, by, bz] = get3DBoxDimensions();
    const radius = Math.hypot(bx, by, bz) * 0.56;
    const aspect = size.width / Math.max(size.height, 1);
    const vFov = THREE.MathUtils.degToRad(50);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
    const minHalf = Math.min(vFov, hFov) / 2;
    const minDist = plotType === 'point-cloud' ? 2.6 : 4.6;
    return Math.max(minDist, (radius / Math.sin(minHalf)) * 1.18);
  };

  const getTargetOrthoZoom = () => {
    const liveShape = useGlobalStore.getState().shape;
    const aspect = size.width / Math.max(size.height, 1);
    const mapH = liveShape.x > 0 ? 2 * (liveShape.y / liveShape.x) : 1;
    if (plotType === 'flat' || isFlat) return computeFlatOrthoZoom(aspect, 2, mapH);
    if (plotType === 'sphere') {
      const f = getSphereFocus();
      return computeSphereOrthoZoom(size.height) * f.orthoZoomMult;
    }
    const [bx, by, bz] = get3DBoxDimensions();
    const radius = Math.hypot(bx, by, bz);
    return Math.max(6, Math.min(24, (FLAT_FRUSTUM_SIZE * 0.62) / Math.max(radius, 1.4)));
  };
  const getTargetPerspDistance = () => {
    const liveShape = useGlobalStore.getState().shape;
    const aspect = size.width / Math.max(size.height, 1);
    const mapH = liveShape.x > 0 ? 2 * (liveShape.y / liveShape.x) : 1;
    if (plotType === 'sphere') return getSphereFocus().perspDist;
    if (plotType === 'flat' || isFlat) return computeFlatPerspDistance(aspect, 2, mapH);
    return computeVolumeDistance();
  };

  // Smooth luxury S-curve easing (gentle launch + long velvety feather-stop deceleration)
  const easeCinema = (t: number) => {
    // Blend gentle ease-in ramp (first 15%) with silky quartic ease-out tail
    const p = Math.max(0, Math.min(1, t));
    return p < 0.5
      ? 4 * p * p * p
      : 1 - Math.pow(-2 * p + 2, 3) / 2;
  };
  const easeSilkOut = (t: number) => {
    const p = Math.max(0, Math.min(1, t));
    // Soft quadratic onset into smooth cubic-quartic tail (never feels shoved!)
    return 1 - Math.pow(1 - p, 2.8) * (1 - p * 0.25 * (1 - p));
  };
  const slerpDir = (a: THREE.Vector3, b: THREE.Vector3, t: number): THREE.Vector3 => {
    const na = a.clone().normalize();
    const nb = b.clone().normalize();
    const dot = Math.max(-1, Math.min(1, na.dot(nb)));
    if (dot > 0.9995) return na.lerp(nb, t).normalize();
    // Antipodal guard: sweep smoothly horizontally (along equator) instead of wobbling over the pole
    if (dot < -0.999) {
      let axis = new THREE.Vector3(0, 1, 0).cross(na);
      if (axis.lengthSq() < 1e-4) axis = new THREE.Vector3(1, 0, 0).cross(na);
      axis.normalize();
      return na.clone().applyAxisAngle(axis, Math.PI * t).normalize();
    }
    const theta = Math.acos(dot);
    const sinTheta = Math.sin(theta);
    if (sinTheta < 1e-5) return na.lerp(nb, t).normalize();
    const wA = Math.sin((1 - t) * theta) / sinTheta;
    const wB = Math.sin(t * theta) / sinTheta;
    return new THREE.Vector3(
      na.x * wA + nb.x * wB,
      na.y * wA + nb.y * wB,
      na.z * wA + nb.z * wB
    ).normalize();
  };

  // Frame-hitch-proof animation driver: absorbs shader-compile stalls completely
  // and keeps frame deltas silky <= 33.3ms so Sphere reveals never stutter or skip.
  const runCameraTimeline = (duration: number, onFrame: (rawT: number) => void, skipWarmup = false) => {
    if (animCancelRef.current !== null) {
      cancelAnimationFrame(animCancelRef.current);
      animCancelRef.current = null;
    }
    let elapsed = 0;
    let lastTime = 0;
    let warmupFrames = skipWarmup ? 0 : 3;
    const initControls = orbitRef.current;
    if (initControls) initControls.enableDamping = false;
    onFrame(0);

    const restoreDamping = () => {
      if (orbitRef.current) orbitRef.current.enableDamping = true;
    };

    const step = (time: number) => {
      if (warmupFrames > 0) {
        warmupFrames--;
        lastTime = time;
        onFrame(0);
        animCancelRef.current = requestAnimationFrame(step);
        return;
      }
      const rawDt = lastTime > 0 ? Math.max(0, time - lastTime) : 16.67;
      lastTime = time;
      if (skipWarmup) {
        // In-place Reset (shaders already compiled): track real wall-clock elapsed time
        // so the glide ALWAYS completes on schedule even on heavy grids / lower FPS.
        elapsed = Math.min(duration, elapsed + Math.min(rawDt, 250));
      } else {
        // First-mount reveal: absorb one-off GPU shader-compile stalls (>120ms)
        if (rawDt > 120) {
          animCancelRef.current = requestAnimationFrame(step);
          return;
        }
        elapsed = Math.min(duration, elapsed + Math.min(rawDt, 33.34));
      }
      const rawT = duration > 0 ? elapsed / duration : 1;
      onFrame(rawT);
      if (rawT < 1) {
        animCancelRef.current = requestAnimationFrame(step);
      } else {
        animCancelRef.current = null;
        restoreDamping();
      }
    };
    animCancelRef.current = requestAnimationFrame(step);
  };

  // Smooth great-circle camera orbit animation for AxisBars / Basin / View->Camera Angles presets
  const startCameraAnim = (endDir: THREE.Vector3, _endUp: THREE.Vector3, duration = 950) => {
    const initControls = orbitRef.current;
    const initCam = cameraRef.current ?? initControls?.object;
    if (!initControls || !initCam) return;
    const isFlatTarget = plotType === 'flat' || isFlat;
    const startTarget = initControls.target.clone();
    const endTarget = new THREE.Vector3(0, 0, 0);
    const startOffset = initCam.position.clone().sub(startTarget);
    const startDist = Math.max(startOffset.length(), 1e-4);
    const endDirN = endDir.clone().normalize();
    // On Flat 2D maps, never sweep edge-on across the plane when arriving from Sphere/Volume
    const rawStartDir = startOffset.divideScalar(startDist);
    const startDir = isFlatTarget && rawStartDir.dot(endDirN) < 0.92 ? endDirN.clone() : rawStartDir;
    // Always keep cam.up aligned to world +Y so OrbitControls' cached up-quaternion never flips or locks!
    const startUp = initCam.up.lengthSq() > 1e-8 ? initCam.up.clone().normalize() : new THREE.Vector3(0, 1, 0);
    const safeEndUp = new THREE.Vector3(0, 1, 0);
    const targetZoomInit = getTargetOrthoZoom();
    const startZoom = isFlatTarget && rawStartDir.dot(endDirN) < 0.92
      ? targetZoomInit * 0.78
      : Math.max(1e-4, (initCam as THREE.OrthographicCamera).zoom ?? targetZoomInit);
    const startPanX = viewPanRef.current.x;
    const startPanY = viewPanRef.current.y;

    runCameraTimeline(duration, (rawT) => {
      const controls = orbitRef.current;
      const cam = cameraRef.current ?? controls?.object;
      if (!controls || !cam) return;
      const isOrthoCam = Boolean((cam as THREE.OrthographicCamera).isOrthographicCamera);
      const t = easeCinema(rawT);
      const tScale = easeSilkOut(rawT);
      const endDistNow = isOrthoCam ? 10 : getTargetPerspDistance();
      const targetZoomNow = getTargetOrthoZoom();
      const dir = slerpDir(startDir, endDirN, t);
      const curTarget = startTarget.clone().lerp(endTarget, t);
      if (isOrthoCam) {
        const z = lerpLogScale(startZoom, targetZoomNow, tScale);
        (cam as THREE.OrthographicCamera).zoom = z;
        cam.position.copy(curTarget).add(dir.multiplyScalar(10));
      } else {
        const dist = lerpLogScale(startDist, endDistNow, tScale);
        cam.position.copy(curTarget).add(dir.multiplyScalar(dist));
      }
      controls.target.copy(curTarget);
      cam.up.lerpVectors(startUp, safeEndUp, t);
      if (cam.up.lengthSq() < 1e-8) cam.up.set(0, 1, 0);
      else cam.up.normalize();

      if (startPanX !== 0 || startPanY !== 0) {
        const px = THREE.MathUtils.lerp(startPanX, 0, tScale);
        const py = THREE.MathUtils.lerp(startPanY, 0, tScale);
        viewPanRef.current = { x: px, y: py };
        applyViewPan(cam, px, py);
      } else if (isOrthoCam) {
        (cam as THREE.OrthographicCamera).updateProjectionMatrix();
      }
      controls.update();
      invalidate();
    }, true);
  };

  // Smooth flat-map XY pan strictly preserving +Z orthographic/top-down orientation (NEVER rotates camera off +Z!)
  const startFlatFocusAnim = (targetX: number, targetY: number, duration = 680) => {
    const initControls = orbitRef.current;
    const initCam = cameraRef.current ?? initControls?.object;
    if (!initControls || !initCam) return;
    const isOrthoInit = Boolean((initCam as THREE.OrthographicCamera).isOrthographicCamera);
    const startTarget = initControls.target.clone();
    const startPos = initCam.position.clone();
    const endCamZ = isOrthoInit
      ? (startPos.z > 0.5 ? startPos.z : 10)
      : (startPos.z > 0.5 ? startPos.z : getTargetPerspDistance());
    const baseZoom = getTargetOrthoZoom();
    const startZoom = isOrthoInit
      ? Math.max(1e-4, (initCam as THREE.OrthographicCamera).zoom || baseZoom)
      : baseZoom;
    const endZoom = Math.max(startZoom, baseZoom * 1.35);

    runCameraTimeline(duration, (rawT) => {
      const controls = orbitRef.current;
      const cam = cameraRef.current ?? controls?.object;
      if (!controls || !cam) return;
      const isOrthoCam = Boolean((cam as THREE.OrthographicCamera).isOrthographicCamera);
      const t = easeCinema(rawT);
      const tScale = easeSilkOut(rawT);
      const curX = THREE.MathUtils.lerp(startTarget.x, targetX, t);
      const curY = THREE.MathUtils.lerp(startTarget.y, targetY, t);
      const curZ = THREE.MathUtils.lerp(startPos.z, endCamZ, t);
      controls.target.set(curX, curY, 0);
      cam.position.set(curX, curY, curZ);
      cam.up.set(0, 1, 0);
      if (isOrthoCam) {
        const oCam = cam as THREE.OrthographicCamera;
        oCam.zoom = lerpLogScale(startZoom, endZoom, tScale);
        oCam.updateProjectionMatrix();
      }
      controls.update();
      invalidate();
    }, true);
  };

  // Compute flat-map (x, y) scene target respecting active projection (destCRS), centralLon, and data bounds
  const computeFlatFocusSceneXY = (lon: number, lat: number): [number, number] => {
    const gs = useGlobalStore.getState();
    const ps = usePlotStore.getState();
    const halfW = 1;
    const halfH = gs.shape.x > 0 ? gs.shape.y / gs.shape.x : 0.5;
    const useProjected = Boolean(ps.destCRS && gs.remapTexture);

    const axisSrc = useProjected ? getAxisDimAxis() : getDimAxis();
    const xa = axisSrc.xArray;
    const ya = axisSrc.yArray;

    let xBounds: [number, number] = [-180, 180];
    let yBounds: [number, number] = [-90, 90];
    let unwrappedX: number[] | null = null;
    let isGlobal = gs.borderCompatible && ps.is360Deg;

    if (xa?.length >= 2 && ya?.length >= 2) {
      let workX: number[];
      let wasWrapped = false;
      if (!useProjected) {
        const uw = unwrapMonotonicLon(xa);
        workX = uw.unwrapped;
        wasWrapped = uw.wasWrapped;
      } else {
        workX = Array.from(xa, Number);
      }
      const xMin = Math.min(workX[0], workX[workX.length - 1]);
      const xMax = Math.max(workX[0], workX[workX.length - 1]);
      const yMin = Math.min(Number(ya[0]), Number(ya[ya.length - 1]));
      const yMax = Math.max(Number(ya[0]), Number(ya[ya.length - 1]));
      const dx = (xMax - xMin) / Math.max(1, workX.length - 1) / 2;
      const dy = (yMax - yMin) / Math.max(1, ya.length - 1) / 2;
      xBounds = [xMin - dx, xMax + dx];
      yBounds = [yMin - dy, yMax + dy];
      unwrappedX = workX;
      isGlobal = gs.borderCompatible && (ps.is360Deg || wasWrapped || xMax - xMin >= 350);
    }

    const xSpan = xBounds[1] - xBounds[0];
    const ySpan = yBounds[1] - yBounds[0];
    if (!Number.isFinite(xSpan) || !Number.isFinite(ySpan) || Math.abs(xSpan) < 1e-12 || Math.abs(ySpan) < 1e-12) {
      return [0, 0];
    }

    let fx = 0.5;
    let fy = 0.5;
    if (useProjected && ps.destCRS) {
      const presetId = detectPresetId(ps.destCRS);
      const polarHem = PROJECTION_PRESETS.find((pr) => pr.id === presetId)?.polarHemisphere;
      if ((polarHem === 'north' && lat < 0) || (polarHem === 'south' && lat > 0)) {
        return [0, 0];
      }
      const safeLat = !polarHem && Math.abs(lat) > 89.5 ? Math.sign(lat) * 89.5 : lat;
      try {
        const fwd = proj4(ps.nativeCRS || DEFAULT_NATIVE_CRS, ps.destCRS).forward([normLon180(lon), safeLat]);
        if (Number.isFinite(fwd[0]) && Number.isFinite(fwd[1])) {
          fx = (fwd[0] - xBounds[0]) / xSpan;
          fy = (fwd[1] - yBounds[0]) / ySpan;
        }
      } catch {
        return [0, 0];
      }
    } else {
      let px = lon;
      if (isGlobal) {
        if (lon < xBounds[0] - 1e-6 || lon > xBounds[1] + 1e-6) {
          px = ((((lon - xBounds[0]) % 360) + 360) % 360) + xBounds[0];
        }
      } else if (gs.borderCompatible && xBounds[0] >= 0 && lon < 0) {
        px = lon + 360;
      } else if (gs.borderCompatible && xBounds[1] <= 181 && lon > 180) {
        px = lon - 360;
      }
      if (unwrappedX && unwrappedX.length >= 2 && unwrappedX[0] > unwrappedX[unwrappedX.length - 1]) {
        fx = 1 - (px - xBounds[0]) / xSpan;
      } else {
        fx = (px - xBounds[0]) / xSpan;
      }
      fy = (lat - yBounds[0]) / ySpan;
    }

    if (!Number.isFinite(fx) || !Number.isFinite(fy)) return [0, 0];
    fx = Math.max(0, Math.min(1, fx));
    fy = Math.max(0, Math.min(1, fy));
    return [-halfW + fx * (2 * halfW), -halfH + fy * (2 * halfH)];
  };

  // Compute an upright 3D viewing direction looking at the Volume / Point-Cloud cube
  // (ALWAYS keeps dir.y > 0 so camera never flips underneath the cube for lat < 0!)
  const computeVolumeFocusDir = (lon: number, lat: number): THREE.Vector3 => {
    const gs = useGlobalStore.getState();
    const ps = usePlotStore.getState();
    const { zIdx } = getAxisIndices();
    const isDepthVol = detectVolumeAxisLayout(gs.dimNames[zIdx], gs.dimUnits[zIdx]) === 'depth';
    const dimSrc = getDimAxis();
    const xa = dimSrc.xArray;
    const ya = dimSrc.yArray;

    let xBounds: [number, number] = [-180, 180];
    let yBounds: [number, number] = [-90, 90];
    let isGlobal = gs.borderCompatible && ps.is360Deg;
    if (xa?.length >= 2 && ya?.length >= 2) {
      const uw = unwrapMonotonicLon(xa);
      const xMin = Math.min(uw.unwrapped[0], uw.unwrapped[uw.unwrapped.length - 1]);
      const xMax = Math.max(uw.unwrapped[0], uw.unwrapped[uw.unwrapped.length - 1]);
      const yMin = Math.min(Number(ya[0]), Number(ya[ya.length - 1]));
      const yMax = Math.max(Number(ya[0]), Number(ya[ya.length - 1]));
      xBounds = [xMin, xMax];
      yBounds = [yMin, yMax];
      isGlobal = gs.borderCompatible && (ps.is360Deg || uw.wasWrapped || xMax - xMin >= 350);
    }

    const xSpan = Math.max(1e-6, xBounds[1] - xBounds[0]);
    const ySpan = Math.max(1e-6, yBounds[1] - yBounds[0]);
    let px = lon;
    if (isGlobal) {
      px = ((((lon - xBounds[0]) % 360) + 360) % 360) + xBounds[0];
    } else if (gs.borderCompatible && xBounds[0] >= 0 && lon < 0) {
      px = lon + 360;
    } else if (gs.borderCompatible && xBounds[1] <= 181 && lon > 180) {
      px = lon - 360;
    }
    let fx = (px - xBounds[0]) / xSpan;
    if (gs.borderCompatible && !gs.remapTexture) {
      const lonShift = computeVolumeLonShift({
        lonMinDeg: xBounds[0],
        lonMaxDeg: xBounds[1],
        is360Deg: ps.is360Deg,
        centralLon: ps.centralLon,
      });
      if (lonShift !== 0) fx = (((fx - lonShift) % 1) + 1) % 1;
    }
    const fy = Math.max(0, Math.min(1, (lat - yBounds[0]) / ySpan));
    const lx = (Math.max(0, Math.min(1, fx)) - 0.5) * (gs.shape.x || 2);
    const ly = (fy - 0.5) * (gs.shape.y || 1);

    if (isDepthVol) {
      // Depth cube rotated Rx(-90°): world X = lx, world Z = -ly, world Y = upright (+Y = top)
      const hx = Math.abs(lx) > 0.12 ? lx : -0.85;
      const hz = Math.abs(ly) > 0.10 ? -ly : 0.85;
      const hLen = Math.max(1e-4, Math.hypot(hx, hz));
      // Keep positive elevation (~35°) so camera is strictly upright above the cube
      return new THREE.Vector3((hx / hLen) * 0.82, 0.58, (hz / hLen) * 0.82).normalize();
    }
    // Time cube (unrotated): X = lon, Y = lat, Z = time (+Z front); keep Y >= 0.45 so camera stays upright
    const hx = (Math.max(0, Math.min(1, fx)) - 0.5) * 1.4;
    return new THREE.Vector3(Math.abs(hx) > 0.1 ? hx : -0.65, 0.55, 1.0).normalize();
  };

  // Smooth zoom step for View -> Zoom In / Zoom Out / Actual Size (zooms 3D/2D camera, never HTML UI!)
  const startZoomAnim = (mode: 'in' | 'out' | 'reset', duration = 260) => {
    const initControls = orbitRef.current;
    const initCam = cameraRef.current ?? initControls?.object;
    if (!initControls || !initCam) return;
    const target = initControls.target.clone();
    const offset = initCam.position.clone().sub(target);
    const startDist = Math.max(offset.length(), 1e-4);
    const dir = offset.divideScalar(startDist);
    const ZOOM_STEP = 1.28;
    const initIsOrtho = Boolean((initCam as THREE.OrthographicCamera).isOrthographicCamera);

    if (initIsOrtho) {
      const startZoom = Math.max(1, (initCam as THREE.OrthographicCamera).zoom || getTargetOrthoZoom());
      const endZoom =
        mode === 'reset'
          ? getTargetOrthoZoom()
          : Math.max(1, Math.min(3000, mode === 'in' ? startZoom * ZOOM_STEP : startZoom / ZOOM_STEP));
      runCameraTimeline(duration, (rawT) => {
        const controls = orbitRef.current;
        const cam = cameraRef.current ?? controls?.object;
        if (!controls || !cam || !(cam as THREE.OrthographicCamera).isOrthographicCamera) return;
        const oCam = cam as THREE.OrthographicCamera;
        const t = easeSilkOut(rawT);
        oCam.zoom = lerpLogScale(startZoom, endZoom, t);
        oCam.updateProjectionMatrix();
        controls.update();
        invalidate();
      }, true);
    } else {
      const endDist =
        mode === 'reset'
          ? getTargetPerspDistance()
          : Math.max(1.35, Math.min(48, mode === 'in' ? startDist / ZOOM_STEP : startDist * ZOOM_STEP));
      runCameraTimeline(duration, (rawT) => {
        const controls = orbitRef.current;
        const cam = cameraRef.current ?? controls?.object;
        if (!controls || !cam) return;
        const t = easeSilkOut(rawT);
        const d = lerpLogScale(startDist, endDist, t);
        cam.position.copy(target).add(dir.clone().multiplyScalar(d));
        controls.update();
        invalidate();
      }, true);
    }
  };

  // Cancel any in-progress reset animation immediately if user drags/zooms (survives OrbitControls recreation!)
  // Also engage adaptive interactive LOD on 3D Volume raymarching during drag for silky 60-120fps rotation.
  const lodRestoreTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleOrbitStart = useCallback(() => {
    if (animCancelRef.current !== null) {
      cancelAnimationFrame(animCancelRef.current);
      animCancelRef.current = null;
    }
    if (orbitRef.current) orbitRef.current.enableDamping = true;
    if (lodRestoreTimerRef.current) {
      clearTimeout(lodRestoreTimerRef.current);
      lodRestoreTimerRef.current = null;
    }
    const ps = usePlotStore.getState();
    if (ps.plotType === 'volume') {
      const fastSteps = Math.max(40, Math.min(ps.quality, 64));
      if (u.steps.value > fastSteps) {
        u.steps.value = fastSteps;
        invalidate();
      }
    }
  }, []);

  const handleOrbitEnd = useCallback(() => {
    const ps = usePlotStore.getState();
    if (ps.plotType !== 'volume') return;
    if (lodRestoreTimerRef.current) clearTimeout(lodRestoreTimerRef.current);
    lodRestoreTimerRef.current = setTimeout(() => {
      lodRestoreTimerRef.current = null;
      const curQ = usePlotStore.getState().quality;
      if (u.steps.value !== curQ) {
        u.steps.value = curQ;
        invalidate();
      }
    }, 110);
  }, []);

  useEffect(() => () => {
    if (lodRestoreTimerRef.current) clearTimeout(lodRestoreTimerRef.current);
  }, []);

  // Sphere globe arrival:
  // - Global data: majestic 2.6s ~165° orbital glide settling at (centralLon, 0°)
  // - Regional / Polar / Antimeridian data: graceful 2.2s ~88° sweep zooming smoothly onto true data center
  const startSphereRevealAnim = (fallbackLon: number) => {
    const initControls = orbitRef.current;
    const initCam = cameraRef.current ?? initControls?.object;
    if (!initControls || !initCam) return;
    const initIsOrtho = Boolean((initCam as THREE.OrthographicCamera).isOrthographicCamera);
    const focus = computeSphereFocus({
      borderCompatible,
      lonExtent: effectiveLonExtent,
      latExtent: effectiveLatExtent,
      defaultCentralLon: fallbackLon,
      fullGlobeDist: computeSphereDistance(size.height),
    });
    const fullDist = computeSphereDistance(size.height);
    const startLon = focus.centerLon - focus.revealSweepDeg;
    const startLat = focus.isGlobal
      ? 21
      : Math.max(-68, Math.min(68, focus.centerLat + (focus.centerLat >= 0 ? -12 : 12)));
    const endLat = focus.centerLat;
    const startDist = initIsOrtho ? 10 : Math.max(fullDist * 1.18, focus.perspDist * 1.48);
    const initEndZoom = computeSphereOrthoZoom(size.height) * focus.orthoZoomMult;
    const startZoom = initEndZoom / (focus.isGlobal ? 1.38 : 1.55);
    const startUp = new THREE.Vector3(0, 1, 0);
    const endUp = new THREE.Vector3(0, 1, 0);
    const startPanX = viewPanRef.current.x;
    const startPanY = viewPanRef.current.y;

    runCameraTimeline(focus.revealDurationMs, (rawT) => {
      const controls = orbitRef.current;
      const cam = cameraRef.current ?? controls?.object;
      if (!controls || !cam) return;
      const isOrthoCam = Boolean((cam as THREE.OrthographicCamera).isOrthographicCamera);
      const t = easeCinema(rawT);
      const tZoom = easeSilkOut(rawT);
      const endDistNow = isOrthoCam ? 10 : focus.perspDist;
      const endZoomNow = computeSphereOrthoZoom(size.height) * focus.orthoZoomMult;
      const lon = THREE.MathUtils.lerp(startLon, focus.centerLon, t);
      const lat = THREE.MathUtils.lerp(startLat, endLat, t);
      const [dx, dy, dz] = lonLatToSphereDir(lon, lat);
      const dir = new THREE.Vector3(dx, dy, dz).normalize();
      const dist = THREE.MathUtils.lerp(startDist, endDistNow, tZoom);
      cam.position.copy(dir.multiplyScalar(dist));
      cam.up.lerpVectors(startUp, endUp, t);
      if (cam.up.lengthSq() < 1e-8) cam.up.set(0, 1, 0);
      else cam.up.normalize();
      controls.target.set(0, 0, 0);
      if (isOrthoCam) {
        (cam as THREE.OrthographicCamera).zoom = THREE.MathUtils.lerp(startZoom, endZoomNow, tZoom);
      }
      if (startPanX !== 0 || startPanY !== 0) {
        const px = THREE.MathUtils.lerp(startPanX, 0, tZoom);
        const py = THREE.MathUtils.lerp(startPanY, 0, tZoom);
        viewPanRef.current = { x: px, y: py };
        applyViewPan(cam, px, py);
      } else {
        viewPanRef.current = { x: 0, y: 0 };
        applyViewPan(cam, 0, 0);
      }
      if (isOrthoCam) {
        (cam as THREE.OrthographicCamera).updateProjectionMatrix();
      }
      controls.update();
      invalidate();
    });
  };

  // Flat map arrival: unhurried 1.4s real painted atlas-unfold zoom-in & gentle vertical lift
  const startFlatRevealAnim = (duration = 1400) => {
    const initControls = orbitRef.current;
    const initCam = cameraRef.current ?? initControls?.object;
    if (!initControls || !initCam) return;
    const initIsOrtho = Boolean((initCam as THREE.OrthographicCamera).isOrthographicCamera);
    const initEndDist = initIsOrtho ? 10 : getTargetPerspDistance();
    const startDist = initIsOrtho ? 10 : initEndDist * 1.55;
    const initEndZoom = getTargetOrthoZoom();
    const startZoom = initEndZoom / 1.52;
    const startY = -0.36;
    const startX = -0.14;
    initCam.up.set(0, 1, 0);

    runCameraTimeline(duration, (rawT) => {
      const controls = orbitRef.current;
      const cam = cameraRef.current ?? controls?.object;
      if (!controls || !cam) return;
      const isOrthoCam = Boolean((cam as THREE.OrthographicCamera).isOrthographicCamera);
      const t = easeCinema(rawT);
      const endDistNow = isOrthoCam ? 10 : getTargetPerspDistance();
      const endZoomNow = getTargetOrthoZoom();
      const x = THREE.MathUtils.lerp(startX, 0, t);
      const y = THREE.MathUtils.lerp(startY, 0, t);
      const dist = THREE.MathUtils.lerp(startDist, endDistNow, t);
      cam.position.set(x, y, dist);
      cam.up.set(0, 1, 0);
      controls.target.set(x * 0.65, y * 0.65, 0);
      if (isOrthoCam) {
        (cam as THREE.OrthographicCamera).zoom = THREE.MathUtils.lerp(startZoom, endZoomNow, t);
        (cam as THREE.OrthographicCamera).updateProjectionMatrix();
      }
      controls.update();
      invalidate();
    });
  };

  // Volume cube arrival: dramatic 1.9s real painted ~95° spherical-arc fly-in to isometric 3/4 view
  const startVolumeRevealAnim = (duration = 1900) => {
    const initControls = orbitRef.current;
    const initCam = cameraRef.current ?? initControls?.object;
    if (!initControls || !initCam) return;
    const initIsOrtho = Boolean((initCam as THREE.OrthographicCamera).isOrthographicCamera);
    const initEndDist = initIsOrtho ? 10 : computeVolumeDistance();
    const startDist = initIsOrtho ? 10 : initEndDist * 1.48;
    const initEndZoom = getTargetOrthoZoom();
    const startZoom = initEndZoom / 1.4;
    const startDir = new THREE.Vector3(0.92, 0.22, 1.28).normalize();
    const endDir = new THREE.Vector3(-1, 0.72, 1).normalize();
    const startUp = new THREE.Vector3(0, 1, 0);
    const endUp = new THREE.Vector3(0, 1, 0);

    runCameraTimeline(duration, (rawT) => {
      const controls = orbitRef.current;
      const cam = cameraRef.current ?? controls?.object;
      if (!controls || !cam) return;
      const isOrthoCam = Boolean((cam as THREE.OrthographicCamera).isOrthographicCamera);
      const t = easeCinema(rawT);
      const tDist = easeSilkOut(rawT);
      const endDistNow = isOrthoCam ? 10 : computeVolumeDistance();
      const endZoomNow = getTargetOrthoZoom();
      const dir = slerpDir(startDir, endDir, t);
      const dist = THREE.MathUtils.lerp(startDist, endDistNow, tDist);
      cam.position.copy(dir.multiplyScalar(dist));
      cam.up.lerpVectors(startUp, endUp, t);
      if (cam.up.lengthSq() < 1e-8) cam.up.set(0, 1, 0);
      else cam.up.normalize();
      controls.target.set(0, 0, 0);
      if (isOrthoCam) {
        (cam as THREE.OrthographicCamera).zoom = THREE.MathUtils.lerp(startZoom, endZoomNow, tDist);
        (cam as THREE.OrthographicCamera).updateProjectionMatrix();
      }
      controls.update();
      invalidate();
    });
  };

  // Adaptive, seamless Reset transition: always starts from the EXACT live camera pose
  // (angle, zoom/distance, target, up, sphere frustum pan) and glides smoothly to default
  // with zero cut, duration proportional to actual delta, and log-space zoom interpolation.
  const startAdaptiveResetAnim = () => {
    const initControls = orbitRef.current;
    const initCam = cameraRef.current ?? initControls?.object;
    if (!initControls || !initCam) return;
    const initIsOrtho = Boolean((initCam as THREE.OrthographicCamera).isOrthographicCamera);

    const isSphere = plotType === 'sphere' && !isFlat;
    const isFlatView = plotType === 'flat' || isFlat;
    const startTarget = initControls.target.clone();
    const endTarget = new THREE.Vector3(0, 0, 0);
    const startOffset = initCam.position.clone().sub(startTarget);
    const startDist = Math.max(startOffset.length(), 1e-4);
    const startDir = startOffset.divideScalar(startDist);
    const startUp = initCam.up.lengthSq() > 1e-8 ? initCam.up.clone().normalize() : new THREE.Vector3(0, 1, 0);
    const endUp = new THREE.Vector3(0, 1, 0);

    let endDir: THREE.Vector3;
    let endDistNow: number;
    let endZoomNow: number;

    if (isSphere) {
      const focus = computeSphereFocus({
        borderCompatible,
        lonExtent: effectiveLonExtent,
        latExtent: effectiveLatExtent,
        defaultCentralLon: centralLon,
        fullGlobeDist: computeSphereDistance(size.height),
      });
      const [dx, dy, dz] = lonLatToSphereDir(focus.centerLon, focus.centerLat);
      endDir = new THREE.Vector3(dx, dy, dz).normalize();
      endDistNow = initIsOrtho ? 10 : focus.perspDist;
      endZoomNow = computeSphereOrthoZoom(size.height) * focus.orthoZoomMult;
    } else if (isFlatView) {
      endDir = new THREE.Vector3(0, 0, 1);
      endDistNow = initIsOrtho ? 10 : getTargetPerspDistance();
      endZoomNow = getTargetOrthoZoom();
    } else {
      endDir = new THREE.Vector3(-1, 0.72, 1).normalize();
      endDistNow = initIsOrtho ? 10 : computeVolumeDistance();
      endZoomNow = getTargetOrthoZoom();
    }

    const startPanX = usesCenteredPan ? viewPanRef.current.x : 0;
    const startPanY = usesCenteredPan ? viewPanRef.current.y : 0;
    const startZoom = initIsOrtho
      ? Math.max(1e-4, (initCam as THREE.OrthographicCamera).zoom ?? endZoomNow)
      : endZoomNow;

    const dot = Math.max(-1, Math.min(1, startDir.dot(endDir)));
    const angleRad = Math.acos(dot);
    const panNorm = usesCenteredPan
      ? Math.hypot(startPanX / Math.max(size.width, 1), startPanY / Math.max(size.height, 1)) * 2.5
      : startTarget.distanceTo(endTarget) / Math.max(isFlatView ? 1.0 : 2.0, 0.5);

    const metrics = computeAdaptiveResetMetrics({
      angleRad,
      startScale: initIsOrtho ? startZoom : startDist,
      endScale: initIsOrtho ? endZoomNow : endDistNow,
      panNorm,
      isSphere,
    });

    runCameraTimeline(metrics.durationMs, (rawT) => {
      const controls = orbitRef.current;
      const cam = cameraRef.current ?? controls?.object;
      if (!controls || !cam) return;
      const isOrthoCam = Boolean((cam as THREE.OrthographicCamera).isOrthographicCamera);
      const t = easeCinema(rawT);
      const tScale = easeSilkOut(rawT);
      const dir = slerpDir(startDir, endDir, t);
      const breath = metrics.arcBreath > 0 ? Math.sin(Math.PI * rawT) * metrics.arcBreath : 0;

      const curTarget = startTarget.clone().lerp(endTarget, t);
      if (isOrthoCam) {
        const zBase = lerpLogScale(startZoom, endZoomNow, tScale);
        (cam as THREE.OrthographicCamera).zoom = zBase / (1 + breath);
        cam.position.copy(curTarget).add(dir.multiplyScalar(10));
        (cam as THREE.OrthographicCamera).updateProjectionMatrix();
      } else {
        const dBase = lerpLogScale(startDist, endDistNow, tScale);
        cam.position.copy(curTarget).add(dir.multiplyScalar(dBase * (1 + breath)));
      }

      controls.target.copy(curTarget);
      cam.up.lerpVectors(startUp, endUp, t);
      if (cam.up.lengthSq() < 1e-8) cam.up.set(0, 1, 0);
      else cam.up.normalize();

      if (usesCenteredPan) {
        const px = THREE.MathUtils.lerp(startPanX, 0, tScale);
        const py = THREE.MathUtils.lerp(startPanY, 0, tScale);
        viewPanRef.current = { x: px, y: py };
        applyViewPan(cam, px, py);
      }

      controls.update();
      invalidate();
    }, true);
  };

  // Cancel any running animation cleanly only on unmount; expose viewPan capture/restore for .bzproj
  useEffect(() => {
    workspaceSnapshotRegistry.captureCameraViewPan = () => {
      const { x, y } = viewPanRef.current;
      return Math.abs(x) >= 0.05 || Math.abs(y) >= 0.05
        ? [Math.round(x * 100) / 100, Math.round(y * 100) / 100]
        : null;
    };
    workspaceSnapshotRegistry.applyCameraViewPan = (pan: [number, number]) => {
      const px = Number.isFinite(pan[0]) ? pan[0] : 0;
      const py = Number.isFinite(pan[1]) ? pan[1] : 0;
      viewPanRef.current = { x: px, y: py };
      applyViewPan(cameraRef.current, px, py);
      invalidate();
    };
    return () => {
      workspaceSnapshotRegistry.captureCameraViewPan = null;
      workspaceSnapshotRegistry.applyCameraViewPan = null;
      if (animCancelRef.current !== null) {
        cancelAnimationFrame(animCancelRef.current);
        animCancelRef.current = null;
      }
      if (orbitRef.current) orbitRef.current.enableDamping = true;
    };
  }, []);

  // ---- 1) Switch Perspective <-> Orthographic FIRST so downstream reveal/preset effects use the active camera ---- //
  useEffect(()=>{
    if (animCancelRef.current !== null) {
      cancelAnimationFrame(animCancelRef.current);
      animCancelRef.current = null;
    }
    if (orbitRef.current) orbitRef.current.enableDamping = true;
    const prevCam = cameraRef.current ?? camera;
    const target = orbitRef.current?.target?.clone() || new THREE.Vector3(0, 0, 0);
    const direction = prevCam.position.clone().sub(target);
    if (direction.lengthSq() < 1e-8) direction.set(0, 0, 1);
    else direction.normalize();

    let newCamera;
    const aspect = size.width / Math.max(size.height, 1)
    if (useOrtho){
      newCamera = new THREE.OrthographicCamera()
      
      const frustumSize = FLAT_FRUSTUM_SIZE
      newCamera.left = -frustumSize * aspect / 2
      newCamera.right = frustumSize * aspect / 2
      newCamera.top = frustumSize / 2
      newCamera.bottom = -frustumSize / 2
      newCamera.zoom = getTargetOrthoZoom();
      
      newCamera.up.set(0, 1, 0)
      newCamera.position.copy(target).add(direction.multiplyScalar(10))
      newCamera.lookAt(target)
      
      newCamera.updateProjectionMatrix()
    } else {
      newCamera = new THREE.PerspectiveCamera(50, aspect)
      newCamera.up.set(0, 1, 0)
      const dist = getTargetPerspDistance()
      newCamera.position.copy(target).add(direction.multiplyScalar(dist))
      newCamera.lookAt(target)
    }
    cameraRef.current = newCamera
    setCameraRef(cameraRef)
    usePlotStore.setState({ camera: newCamera })
    if (usesCenteredPan) {
      applyViewPan(newCamera, viewPanRef.current.x, viewPanRef.current.y)
    } else {
      viewPanRef.current = { x: 0, y: 0 }
    }
    set({ camera: newCamera})
    if (orbitRef.current) {
      orbitRef.current.object = newCamera
      orbitRef.current.target.copy(target)
      orbitRef.current.update()
      controlsTargetRef.current = orbitRef.current.target
      setControlsTargetRef?.(controlsTargetRef)
    }
    invalidate()
  },[useOrtho])

  // ---- Screen-space view-offset panning on Sphere, Volume & PointCloud so controls.target ALWAYS stays at (0,0,0) ---- //
  // Moving the globe or 3D cube across the viewport NEVER shifts its rotation pivot!
  useEffect(() => {
    const dom = gl?.domElement;
    if (!dom) return;
    if (!usesCenteredPan) {
      if (viewPanRef.current.x !== 0 || viewPanRef.current.y !== 0) {
        viewPanRef.current = { x: 0, y: 0 };
        applyViewPan(cameraRef.current, 0, 0);
        invalidate();
      }
      return;
    }

    let panning = false;
    let lastX = 0;
    let lastY = 0;
    let activePointerId: number | null = null;

    const onPointerDown = (e: PointerEvent) => {
      // Right-drag, middle-drag, or Shift+left-drag pans smoothly via frustum viewOffset
      const isPanGesture = e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey);
      if (!isPanGesture) return;
      if (animCancelRef.current !== null) {
        cancelAnimationFrame(animCancelRef.current);
        animCancelRef.current = null;
      }
      if (orbitRef.current) orbitRef.current.enableDamping = true;
      panning = true;
      activePointerId = e.pointerId;
      lastX = e.clientX;
      lastY = e.clientY;
      e.stopPropagation();
      e.preventDefault();
      try { dom.setPointerCapture(e.pointerId); } catch {}
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!panning || e.pointerId !== activePointerId) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      const maxX = Math.max(200, size.width * 0.65);
      const maxY = Math.max(200, size.height * 0.65);
      const nx = Math.max(-maxX, Math.min(maxX, viewPanRef.current.x + dx));
      const ny = Math.max(-maxY, Math.min(maxY, viewPanRef.current.y + dy));
      viewPanRef.current = { x: nx, y: ny };
      applyViewPan(cameraRef.current, nx, ny);
      e.stopPropagation();
      invalidate();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!panning || e.pointerId !== activePointerId) return;
      panning = false;
      activePointerId = null;
      try { dom.releasePointerCapture(e.pointerId); } catch {}
    };

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };

    dom.addEventListener('pointerdown', onPointerDown, true);
    dom.addEventListener('pointermove', onPointerMove, true);
    dom.addEventListener('pointerup', onPointerUp, true);
    dom.addEventListener('pointercancel', onPointerUp, true);
    dom.addEventListener('contextmenu', onContextMenu);
    return () => {
      dom.removeEventListener('pointerdown', onPointerDown, true);
      dom.removeEventListener('pointermove', onPointerMove, true);
      dom.removeEventListener('pointerup', onPointerUp, true);
      dom.removeEventListener('pointercancel', onPointerUp, true);
      dom.removeEventListener('contextmenu', onContextMenu);
    };
  }, [gl, usesCenteredPan, size.width, size.height]);

  // ---- Keep Orthographic frustum & Perspective aspect/viewOffset in sync on window resize ---- //
  useEffect(()=>{
    const cam = cameraRef.current as THREE.OrthographicCamera | THREE.PerspectiveCamera | null;
    if (!cam) return;
    const aspect = size.width / Math.max(size.height, 1);
    if ((cam as THREE.OrthographicCamera).isOrthographicCamera) {
      const oCam = cam as THREE.OrthographicCamera;
      oCam.left = -FLAT_FRUSTUM_SIZE * aspect / 2;
      oCam.right = FLAT_FRUSTUM_SIZE * aspect / 2;
      oCam.top = FLAT_FRUSTUM_SIZE / 2;
      oCam.bottom = -FLAT_FRUSTUM_SIZE / 2;
      if (usesCenteredPan) {
        applyViewPan(oCam, viewPanRef.current.x, viewPanRef.current.y);
      } else {
        oCam.updateProjectionMatrix();
      }
      invalidate();
    } else if ((cam as THREE.PerspectiveCamera).isPerspectiveCamera) {
      const pCam = cam as THREE.PerspectiveCamera;
      pCam.aspect = aspect;
      if (
        usesCenteredPan &&
        (Math.abs(viewPanRef.current.x) >= 0.05 || Math.abs(viewPanRef.current.y) >= 0.05 || pCam.view?.enabled)
      ) {
        applyViewPan(pCam, viewPanRef.current.x, viewPanRef.current.y);
      } else {
        pCam.updateProjectionMatrix();
      }
      invalidate();
    }
  }, [size.width, size.height, useOrtho, usesCenteredPan]);

  // ---- 2) Auto-fit camera cleanly with silky reveal animations on open & view-mode switch ---- //
  const prevAnimKeyRef = useRef<{ plotOn: boolean; plotType: string }>({ plotOn: false, plotType: '' });
  useEffect(()=>{
    const cam = cameraRef.current;
    const controls = orbitRef.current;
    if (!cam || !plotOn) {
      prevAnimKeyRef.current = { plotOn: false, plotType };
      return;
    }
    const prev = prevAnimKeyRef.current;
    const shouldReveal = !prev.plotOn || prev.plotType !== plotType;
    prevAnimKeyRef.current = { plotOn: true, plotType };

    const isOrthoCam = Boolean((cam as THREE.OrthographicCamera).isOrthographicCamera);

    // When a resetCamera glide (e.g. performFullReset) is pending in this same commit,
    // skip the instant hard camera snap so Effect #3 glides smoothly from the ACTUAL live pose!
    if (hasMounted.current && resetCamera !== prevResetCameraRef.current) {
      if (isOrthoCam) {
        const oCam = cam as THREE.OrthographicCamera;
        const aspect = size.width / Math.max(size.height, 1);
        oCam.left = -FLAT_FRUSTUM_SIZE * aspect / 2;
        oCam.right = FLAT_FRUSTUM_SIZE * aspect / 2;
        oCam.top = FLAT_FRUSTUM_SIZE / 2;
        oCam.bottom = -FLAT_FRUSTUM_SIZE / 2;
        oCam.updateProjectionMatrix();
      }
      return;
    }

    // When restoring a .bzproj workspace with an explicit saved camera pose, skip the
    // reveal fly-in animation so the saved view snaps back instantaneously with zero flash.
    if (usePlotStore.getState().overRideCamera) {
      if (isOrthoCam) {
        const oCam = cam as THREE.OrthographicCamera;
        const aspect = size.width / Math.max(size.height, 1);
        oCam.left = -FLAT_FRUSTUM_SIZE * aspect / 2;
        oCam.right = FLAT_FRUSTUM_SIZE * aspect / 2;
        oCam.top = FLAT_FRUSTUM_SIZE / 2;
        oCam.bottom = -FLAT_FRUSTUM_SIZE / 2;
        oCam.updateProjectionMatrix();
      }
      return;
    }

    // Always clear any residual view-offset pan when switching between view modes
    if (shouldReveal && (viewPanRef.current.x !== 0 || viewPanRef.current.y !== 0)) {
      viewPanRef.current = { x: 0, y: 0 };
      applyViewPan(cam, 0, 0);
    }

    // If a View -> Camera Angles preset was requested alongside a plotType switch,
    // let the cameraPreset effect below own the animation instead of overwriting it with reveal!
    const hasPendingPreset = Boolean(cameraPreset && cameraPreset.nonce !== lastHandledPresetNonceRef.current);
    if (hasPendingPreset) {
      if (plotType === 'flat' || isFlat) {
        if (isOrthoCam) {
          const oCam = cam as THREE.OrthographicCamera;
          const aspect = size.width / Math.max(size.height, 1);
          oCam.left = -FLAT_FRUSTUM_SIZE * aspect / 2;
          oCam.right = FLAT_FRUSTUM_SIZE * aspect / 2;
          oCam.top = FLAT_FRUSTUM_SIZE / 2;
          oCam.bottom = -FLAT_FRUSTUM_SIZE / 2;
          oCam.updateProjectionMatrix();
        }
      }
      return;
    }

    if (plotType === 'flat' || isFlat) {
      if (isOrthoCam) {
        const oCam = cam as THREE.OrthographicCamera;
        const aspect = size.width / Math.max(size.height, 1);
        oCam.left = -FLAT_FRUSTUM_SIZE * aspect / 2;
        oCam.right = FLAT_FRUSTUM_SIZE * aspect / 2;
        oCam.top = FLAT_FRUSTUM_SIZE / 2;
        oCam.bottom = -FLAT_FRUSTUM_SIZE / 2;
        oCam.updateProjectionMatrix();
      }
      if (shouldReveal) {
        startFlatRevealAnim(1400);
        return;
      }
      // Never snap or fight an in-progress reveal animation when reproject() updates shape.y
      if (animCancelRef.current !== null) return;
      if (isOrthoCam) {
        const oCam = cam as THREE.OrthographicCamera;
        oCam.zoom = getTargetOrthoZoom();
        oCam.position.set(0, 0, 10);
        oCam.lookAt(0, 0, 0);
        oCam.updateProjectionMatrix();
      } else {
        const pCam = cam as THREE.PerspectiveCamera;
        pCam.position.set(0, 0, getTargetPerspDistance());
        pCam.lookAt(0, 0, 0);
        pCam.updateProjectionMatrix();
      }
    } else if (plotType === 'sphere') {
      if (shouldReveal) {
        startSphereRevealAnim(centralLon);
        return;
      }
      if (animCancelRef.current !== null) return;
      const focus = getSphereFocus();
      const [sx, sy, sz] = lonLatToSphereDir(focus.centerLon, focus.centerLat);
      const dir = new THREE.Vector3(sx, sy, sz);
      if (isOrthoCam) {
        const oCam = cam as THREE.OrthographicCamera;
        oCam.zoom = getTargetOrthoZoom();
        oCam.position.copy(dir.multiplyScalar(10));
        oCam.lookAt(0, 0, 0);
        oCam.updateProjectionMatrix();
      } else {
        const pCam = cam as THREE.PerspectiveCamera;
        pCam.position.copy(dir.multiplyScalar(focus.perspDist));
        pCam.lookAt(0, 0, 0);
        pCam.updateProjectionMatrix();
      }
    } else if (plotType === 'volume' || plotType === 'point-cloud') {
      if (shouldReveal) {
        startVolumeRevealAnim(1900);
        return;
      }
      if (animCancelRef.current !== null) return;
      // Auto-frame Volume & PointCloud at a clear isometric 3D angle (never flat face-on!)
      const dir = new THREE.Vector3(-1, 0.72, 1).normalize();
      cam.up.set(0, 1, 0);
      if (isOrthoCam) {
        const oCam = cam as THREE.OrthographicCamera;
        oCam.zoom = getTargetOrthoZoom();
        oCam.position.copy(dir.multiplyScalar(10));
        oCam.lookAt(0, 0, 0);
        oCam.updateProjectionMatrix();
      } else {
        const pCam = cam as THREE.PerspectiveCamera;
        pCam.position.copy(dir.multiplyScalar(computeVolumeDistance()));
        pCam.lookAt(0, 0, 0);
        pCam.updateProjectionMatrix();
      }
    }
    if (controls) {
      controls.target.set(0, 0, 0);
      controls.update();
    }
    invalidate();
  }, [plotOn, plotType, shape.x, shape.y, shape.z, isFlat, centralLon, effectiveLonExtent[0], effectiveLonExtent[1], effectiveLatExtent[0], effectiveLatExtent[1], borderCompatible, resetCamera]);

  // ---- 3) Reset Camera Position and Target (adaptive seamless glide from ACTUAL current pose) ---- //
  useEffect(()=>{
    prevResetCameraRef.current = resetCamera;
    if (!hasMounted.current){
      hasMounted.current = true;
      return;
    }
    if (overRideCamera && !useGlobalStore.getState().plotOn) return;
    usePlotStore.setState({ overRideCamera: false });
    startAdaptiveResetAnim();
  }, [resetCamera]);

  // ---- 4) Quick-view preset animation (runs AFTER useOrtho & plotType effects so it is never cancelled!) ---- //
  useEffect(() => {
    if (!cameraPreset) return;
    lastHandledPresetNonceRef.current = cameraPreset.nonce;
    startCameraAnim(
      new THREE.Vector3(...cameraPreset.dir),
      new THREE.Vector3(0, 1, 0),
      950
    );
  }, [cameraPreset?.nonce]);

  // ---- 4b) View-aware lon/lat point focus (QC outliers, markers) ---- //
  useEffect(() => {
    if (!focusLonLat) return;
    if (focusLonLat.seq === lastHandledFocusSeqRef.current) return;
    lastHandledFocusSeqRef.current = focusLonLat.seq;

    const { lon, lat, depthIdx } = focusLonLat;
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
      usePlotStore.setState({ focusLonLat: null });
      return;
    }

    const livePlotType = usePlotStore.getState().plotType;

    // Optionally sync active depth slice / animProg when depthIdx is provided
    if (depthIdx !== undefined && Number.isFinite(depthIdx)) {
      const gsNow = useGlobalStore.getState();
      const asNow = useAnalysisStore.getState();
      const activeShape = asNow.analysisMode && asNow.analysisShape.length >= 3 ? asNow.analysisShape : gsNow.dataShape;
      if (activeShape.length >= 3 && activeShape[0] > 1) {
        const frac = Math.max(0, Math.min(1, Math.round(depthIdx) / (activeShape[0] - 1)));
        const psNow = usePlotStore.getState();
        psNow.setAnimProg(frac);
        if ((livePlotType === 'volume' || livePlotType === 'point-cloud') && psNow.showSliceZ) {
          psNow.setSliceZPos(frac);
        }
        invalidate();
      }
    }

    if (livePlotType === 'sphere') {
      const [dx, dy, dz] = lonLatToSphereDir(lon, lat);
      startCameraAnim(new THREE.Vector3(dx, dy, dz), new THREE.Vector3(0, 1, 0), 850);
    } else if (livePlotType === 'flat' || livePlotType === 'flat-displaced' || isFlat) {
      const [tx, ty] = computeFlatFocusSceneXY(lon, lat);
      startFlatFocusAnim(tx, ty, 680);
    } else if (livePlotType === 'volume' || livePlotType === 'point-cloud') {
      const volDir = computeVolumeFocusDir(lon, lat);
      startCameraAnim(volDir, new THREE.Vector3(0, 1, 0), 850);
    }

    usePlotStore.setState({ focusLonLat: null });
  }, [focusLonLat?.seq]);

  // ---- 5) Menu Zoom In / Zoom Out / Actual Size ---- //
  useEffect(() => {
    if (!cameraZoomReq) return;
    startZoomAnim(cameraZoomReq.mode, 260);
  }, [cameraZoomReq?.nonce]);

  // ---- Move camera to position ---- //
  const hasMountedCamPos = useRef(false);
  useEffect(()=>{
    if (!hasMountedCamPos.current) {
      hasMountedCamPos.current = true;
      return;
    }
    const cam = cameraRef.current
    const controls = orbitRef.current
    if (cam && controls){
      // When .bzproj restore has already positioned both cam.position and controls.target,
      // do NOT clobber controls.target back to (0, 0, 0)!
      const alreadyPlaced = cam.position.distanceToSquared(cameraPosition) < 1e-8;
      if (!alreadyPlaced) {
        controls.enableDamping = false;
        controls.update() //Need this extra update to clear the internal inertia buffer.
        cam.position.copy(cameraPosition)
        if (!usePlotStore.getState().overRideCamera) {
          controls.target.set(0, 0, 0)
        }
        if ((cam as THREE.OrthographicCamera).isOrthographicCamera) {
          (cam as THREE.OrthographicCamera).updateProjectionMatrix()
        } else {
          cam.updateMatrix()
        }
        controls.update()
        controls.enableDamping = true
        invalidate()
      }
    }
    usePlotStore.setState({overRideCamera: false}) // Allow camera updating
  },[cameraPosition])

  // Expose OrbitControls non-enumerably so 3D slice gizmo drags & .bzproj save/restore access it cleanly
  // without breaking THREE.Object3D.clone() (which JSON.stringifies enumerable userData).
  useEffect(() => {
    const cam = cameraRef.current;
    if (!cam) return;
    if (usePlotStore.getState().camera !== cam) {
      usePlotStore.setState({ camera: cam });
    }
    if (orbitRef.current) {
      controlsTargetRef.current = orbitRef.current.target;
      setControlsTargetRef?.(controlsTargetRef);
    }
    Object.defineProperty(cam.userData, 'controls', {
      value: orbitRef.current,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    return () => {
      if (cam.userData?.controls === orbitRef.current) {
        delete cam.userData.controls;
      }
    };
  });

  useEffect(() => () => {
    controlsTargetRef.current = null;
  }, []);

  return (
    <OrbitControls 
      ref={orbitRef} 
      enabled={!boxDrawMode}
      onStart={handleOrbitStart}
      onEnd={handleOrbitEnd}
      enableRotate={!boxDrawMode && (plotType !== 'flat' || displaceFaces)} 
      enablePan={!boxDrawMode && !usesCenteredPan} 
      enableDamping={true}
      dampingFactor={0.065}
      rotateSpeed={0.85}
      minDistance={1.3}
      maxDistance={50}
      minZoom={1} 
      maxZoom={3000}
    />
  );
}

const MemoOrbit = React.memo(Orbiter)

// Module-level singleton cache for static Earth textures so remounting <Plot /> never reloads or leaks GPU textures
let staticEarthTexturesPromise: Promise<{
  maskTexture: THREE.Texture;
  borderTexture: THREE.Texture;
  basemapTexture: THREE.Texture;
}> | null = null;

function loadStaticEarthTextures() {
  if (!staticEarthTexturesPromise) {
    const loader = new THREE.TextureLoader();
    staticEarthTexturesPromise = Promise.all([
      loader.loadAsync('./land_mask.webp'),
      loader.loadAsync('./border_distance_sdf.png'),
      loader.loadAsync('./earth_basemap_a.webp'),
    ]).then(([maskTexture, borderTexture, basemapTexture]) => {
      borderTexture.magFilter = THREE.LinearFilter;
      borderTexture.minFilter = THREE.LinearFilter;
      basemapTexture.magFilter = THREE.LinearFilter;
      basemapTexture.minFilter = THREE.LinearFilter;
      basemapTexture.wrapS = THREE.RepeatWrapping;
      basemapTexture.wrapT = THREE.ClampToEdgeWrapping;
      basemapTexture.colorSpace = THREE.NoColorSpace;
      return { maskTexture, borderTexture, basemapTexture };
    }).catch((err) => {
      staticEarthTexturesPromise = null;
      throw err;
    });
  }
  return staticEarthTexturesPromise;
}

const Plot = () => {
  const {isFlat, DPR, dataShape, useF16Textures, borderCompatible, setMainTextures, setIsFlat } = useGlobalStore(useShallow(s =>({
    isFlat: s.isFlat, DPR: s.DPR, dataShape: s.dataShape, useF16Textures: s.useF16Textures, borderCompatible: s.borderCompatible,
    setMainTextures: s.setMainTextures, setIsFlat: s.setIsFlat
    })))
  const keyFrameEditor = useImageExportStore(s => s.keyFrameEditor)
  const {plotType, displaceFaces, setPlotType, boxDrawMode, centralLon} = usePlotStore(useShallow(s => ({
    plotType: s.plotType, displaceFaces: s.displaceFaces, setPlotType: s.setPlotType,
    boxDrawMode: s.boxDrawMode, centralLon: s.centralLon
  })))

  // Landing guard (P1-26): clear stale pre-mount modal flags on initial Plot mount so
  // modals triggered before a dataset was loaded never pop up spuriously on mount.
  useEffect(() => {
    if (!usePlotStore.getState().pendingProjectRestore) {
      usePlotStore.setState({
        showMetaModal: false,
        showDiffModal: false,
        showCommandPalette: false,
        showArrayGrid: false,
        showSplitCompare: false,
        showPythonExportModal: false,
        discoveredStarId: null,
      });
    }
  }, []);

  // Exit boxDrawMode cleanly on Escape without dismissing underlying panels
  useEffect(() => {
    if (!boxDrawMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        usePlotStore.getState().setBoxDrawMode(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [boxDrawMode]);
  const {analysisMode, useEditor} = useAnalysisStore(useShallow(s => ({
    analysisMode: s.analysisMode, useEditor: s.useEditor
  })))
  
  //DATA LOADING
  const {show, stableMetadata} = useDataFetcher()
  useEffect(()=>{
    if (analysisMode || !show) return;
    const isEffectivelyFlat = dataShape.length === 2 || (dataShape.length === 3 && dataShape.includes(1));
    // Always restore isFlat unconditionally when exiting GPU 2D reduction (even while plotType === 'flat')
    setIsFlat(isEffectivelyFlat);
    if (isEffectivelyFlat && plotType != "flat" && plotType != "sphere"){
      setPlotType("flat")
    } else if (!isEffectivelyFlat && plotType != "volume" && plotType != "point-cloud" && plotType != "isosurface" && plotType != "sphere" && plotType != "flat") {
      setPlotType("volume")
    }
  },[analysisMode])
  useEffect(()=>{ // Reset texture after analysis mode
    if(!analysisMode && show && usePlotStore.getState().sparseViewMode !== 'composite'){
      createDataTexture();
    }
  },[analysisMode])

  useEffect(()=>{ // Auto-switch away from Earth globe on non-geographic matrices
    if (!show || borderCompatible || plotType !== 'sphere') return;
    const isEffectivelyFlat = dataShape.length === 2 || (dataShape.length === 3 && dataShape.includes(1));
    setPlotType(isEffectivelyFlat ? 'flat' : 'volume');
    usePlotStore.getState().setUseOrtho(isEffectivelyFlat);
  },[show, borderCompatible, plotType, dataShape, setPlotType])

  const prevF16Ref = useRef<boolean>(useF16Textures);
  useEffect(()=>{ // Switch Texture array bit-depth ONLY when useF16Textures actually changes
    if (prevF16Ref.current === useF16Textures) return;
    prevF16Ref.current = useF16Textures;
    if (!show) {
      const st = useGlobalStore.getState().status;
      if (st && st.toLowerCase().includes("convert")) {
        useGlobalStore.getState().setStatus(null);
      }
      return;
    }
    let cancelled = false;
    (async () =>{
      try {
        const ans = useAnalysisStore.getState();
        // Hydrate live frame first when Gear-1 / Gear-1.5 fast path bypassed CacheStore
        if (!ans.analysisMode && !isCurrentArrayFresh()) {
          await ensureFreshCurrentArray();
          if (cancelled) return;
        }
        const gs = useGlobalStore.getState();
        if (gs.bivariate) {
          await createDataTexture();
          return;
        }
        const arr = ans.analysisMode ? ans.analysisArray : GetCurrentArray();
        if (!arr || !gs.valueScales?.[0]) return;
        const targetShape = ans.analysisMode && ans.analysisShape.length >= 2
          ? ans.analysisShape
          : gs.dataShape;
        const newText = await ArrayToTexture({data: arr, shape: targetShape}, gs.valueScales[0], useF16Textures);
        if (!cancelled && newText){
          setMainTextures(newText)
        }
      } catch (err) {
        console.warn("Failed to rebuild textures for bit-depth change:", err);
      } finally {
        const st = useGlobalStore.getState().status;
        if (!cancelled || (st && st.toLowerCase().includes("convert"))) {
          useGlobalStore.getState().setStatus(null);
        }
      }
    })();
    return () => { cancelled = true; };
  },[useF16Textures, show, setMainTextures])

  // Synchronize destCRS +lon_0 whenever centralLon changes (even from Sphere/Volume/prefs)
  const prevCentralLonRef = useRef<number>(centralLon);
  useEffect(() => {
    if (prevCentralLonRef.current === centralLon) return;
    prevCentralLonRef.current = centralLon;
    const ps = usePlotStore.getState();
    if (!ps.destCRS) return;
    const synced = syncDestCRSCentralLon(ps.destCRS, centralLon);
    if (synced && synced !== ps.destCRS) {
      usePlotStore.setState({ destCRS: synced });
      if (ps.plotType === 'flat' && show && borderCompatible) {
        reproject(540);
        invalidate();
      }
    }
  }, [centralLon, show, borderCompatible]);

  const prevUniqueRep = useRef(false);
  const prevPlotTypeRef = useRef<string | null>(null);
  const prevShowRef = useRef<boolean>(false);
  useEffect(()=>{ // Rotates flat back when changing away; keep original upstream default native unprojected view center
    usePlotStore.setState({rotateFlat: false})
    const prevType = prevPlotTypeRef.current;
    prevPlotTypeRef.current = plotType;
    prevShowRef.current = show;
    const thisUnique = ['sphere','point-cloud','volume'].includes(plotType)
    if (plotType === 'flat' && show && borderCompatible) {
      const ps = usePlotStore.getState();
      const prefId = ps.preferredFlatPreset || 'eqc';
      let appliedProjected = false;
      if (prefId !== 'native' && !ps.destCRS) {
        const gs = useGlobalStore.getState();
        const xArr = gs.dimArrays[getAxisIndices().xIdx];
        const lonSpan = xArr?.length >= 2 ? unwrapLonAxis(xArr).span : 0;
        const isGlobalGeo = lonSpan >= 345;
        if (isGlobalGeo) {
          const preset = PROJECTION_PRESETS.find((p) => p.id === prefId) ?? PROJECTION_PRESETS.find((p) => p.id === 'eqc');
          if (preset) {
            const lon0 = Number.isFinite(ps.centralLon) ? ps.centralLon : DEFAULT_CENTRAL_LON;
            usePlotStore.setState({
              nativeCRS: DEFAULT_NATIVE_CRS,
              destCRS: preset.buildProj(lon0),
            });
            reproject(540);
            invalidate();
            appliedProjected = true;
          }
        }
      } else if (ps.destCRS) {
        const syncedCRS = syncDestCRSCentralLon(ps.destCRS, ps.centralLon);
        const crsChanged = Boolean(syncedCRS && syncedCRS !== ps.destCRS);
        if (crsChanged && syncedCRS) {
          usePlotStore.setState({ destCRS: syncedCRS });
        }
        if (crsChanged || prevUniqueRep.current || !useGlobalStore.getState().remapTexture) {
          // Rebuild FlatMap's destCRS remapTexture & remapBorders when returning from Sphere/Volume/PointCloud
          // or when centralLon changed while outside FlatMap
          reproject(540);
          invalidate();
          appliedProjected = true;
        }
      }
      // Critical guard: when entering Native FlatMap (prefId === 'native' or regional non-uniform grid),
      // NEVER let Sphere's [-90..+90] createInverseUV remapTexture leak onto FlatMap!
      if (!appliedProjected && !usePlotStore.getState().destCRS && (prevUniqueRep.current || Boolean(useGlobalStore.getState().remapTexture))) {
        resetProjection();
        invalidate();
      }
    } else if (thisUnique || prevUniqueRep.current != thisUnique) {
      reproject();
    }
    prevUniqueRep.current = thisUnique;
    if (show) requestAnimationFrame(() => invalidate());
  },[plotType, show])

  useEffect(()=>{
    let alive = true;
    loadStaticEarthTextures().then(({ maskTexture, borderTexture, basemapTexture }) => {
      if (!alive) return;
      u.borderTexture.value = borderTexture;
      u.maskTexture.value = maskTexture;
      u.earthBasemapTexture.value = basemapTexture;
      u.borderTexture.value.needsUpdate = true;
      u.maskTexture.value.needsUpdate = true;
      u.earthBasemapTexture.value.needsUpdate = true;
      invalidate();
    }).catch(() => {});
    prewarmStarfield();
    // Guard against Chromium/Electron window-occlusion skipping react-use-measure's
    // initial ResizeObserver callback (which would otherwise leave Canvas stuck at 300x150).
    const measureNudgeTimer = window.setTimeout(() => {
      if (!alive) return;
      const div = document.getElementById('main-canvas');
      const canvas = div?.querySelector('canvas');
      if (div && canvas && div.clientWidth > 0 && canvas.width === 300 && canvas.height === 150) {
        window.dispatchEvent(new Event('resize'));
      }
    }, 120);
    return () => { alive = false; window.clearTimeout(measureNudgeTimer); markRendererReady(false); };
  },[])
  const Nav = useMemo(()=>Navbar,[])
  return (
    <div id='main-canvas-div' className='main-canvas'
      style={{width:'100vw', cursor: boxDrawMode ? 'crosshair' : undefined}}
    > 
      <overLayTunnel.Out />
      <ExportExtent /> 
      {keyFrameEditor && <KeyFrames />}
      <TransectNotice />
      <DiffBadge />
      <SparseNoticeBadge />
      {show && <Colorbar metadata={stableMetadata}/>}
      <Nav />
      <AxisBars />
      <LayerBar />
      <ShaderEditor visible={useEditor}/>
      <CrossSectionPanel />
      <TimeSeriesDrawer />
      <DepthProfileDrawer />
      <PointProbe />
      <OceanAnalysisPanel />
      <MetadataModal />
      {show && <StarDiscoveryModal />}
      {show && <DiffModal />}
      <AnalysisOptions />
      <CommandPalette />
      {show && <ArrayGridModal />}
      {show && <SplitCompareModal />}
      {show && <PythonExportModal />}
      {show && <VectorPanel />}
      <SliceDragBadge />
      <Canvas id='main-canvas' camera={{ position: isFlat ? [0,0,5] : plotType === 'sphere' ? [0, 0, 2.68] : [-4.5, 3, 4.5], fov: 50 }}
        flat
        linear
        resize={{ scroll: false, debounce: 0 }}
        frameloop={useEditor ? "never" : "demand"}
        onCreated={() => { markRendererReady(true); }}
        gl={async (props) => {
          const adapter = await navigator.gpu?.requestAdapter()
          const maxDim = adapter?.limits.maxTextureDimension2D ?? 8192
          const max3D = adapter?.limits.maxTextureDimension3D ?? 2048
          const eff2D = Math.min(16384, maxDim)
          const eff3D = Math.min(2048, max3D)
          usePlotStore.getState().setMaxTextureSize(eff2D)
          usePlotStore.getState().setMax3DTextureSize(eff3D)
          const renderer = new THREE.WebGPURenderer({...(props as any), 
            requiredLimits:{
            maxTextureDimension2D: eff2D,
            }
          })
          await renderer.init()
          const canvas = props.canvas as HTMLCanvasElement
          renderer.setPixelRatio(DPR)
          renderer.setSize(canvas.clientWidth, canvas.clientHeight, false)
          markRendererReady(true)
          return renderer
        }}
        dpr={[DPR,DPR]}
      >
        <KeyFramePreviewer/>
        {show && <CountryBorders/>}
        {show && <TransectLineOverlay />}
        {show && <SurfaceMarkers />}
        {show && <RegionAndStippleOverlays />}
        {show && <VectorOverlay />}
        <ExportCanvas show={show}/>
        {show && <AxisLines />}
        {plotType == "volume" && show && 
            <DataCube />
        }
        {plotType == "point-cloud" && show &&
          <>
            <PointCloud/>
          </> 
        }
        {plotType == "sphere" && show && 
          <>
            <Starfield />
            {displaceFaces ? <SphereBlocks /> : <Sphere /> }
          </>
        }
        <MemoOrbit isFlat={plotType == "flat"} />
        {plotType == "flat" && show && <>
          {!displaceFaces && <FlatMap /> }
          {displaceFaces && <FlatBlocks />}
          <SparsePointsOverlay />
        </>
        }
      </Canvas>
    </div>
  )
}

export {Plot}
