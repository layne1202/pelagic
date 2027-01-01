"use client";
import { useEffect, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import * as THREE from "three";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useZarrStore } from '@/stores/ZarrStore';
import { usePlotStore, isActiveField3D } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { loadNetCDF, NETCDF_EXT_REGEX } from "@/data/loaders/loadNetCDF";
import { loadNativeNetCDF, loadMultiNativeNetCDF, isNativeBackendAvailable } from "@/data/loaders/loadNativeNetCDF";
import {
	buildProjectPathCandidates,
	computeRelativeSiblingPaths,
	downloadWorkspaceProject,
	getPathBasename,
	parseWorkspaceProject,
	serializeWorkspaceProject,
	type WorkspaceCameraViewOffset,
} from "@/lib/workspaceProject";
import { workspaceSnapshotRegistry, type WorkspaceDerivedFieldSnapshot, type WorkspaceUISnapshot } from "@/lib/workspaceSnapshotRegistry";
import { encodeFloat32Base64, encodeUint8Base64 } from "@/lib/verticalDiagnostics";
import { initPersistedPrefs, withSuppressedPrefsSave } from "@/lib/persistPrefs";
import { markUserStarred, notifyStarPromptMilestone, recordActiveDay } from "@/lib/starPrompt";
import { prepareCleanToolMode } from "@/lib/resetState";
import { compileShaderExpression } from "@/lib/shaderToJs";
import { safeInvalidate as invalidate } from "@/lib/safeInvalidate";
import { useLanguageStore } from "@/lib/i18n";
import { showToast } from "@/lib/toast";
import { isRemoteStore, toHttps } from "@/data/geo/isRemoteStore";
import { GetStore } from "@/data/zarr/ZarrLoaderLRU";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useGraphStore } from "@/stores/GraphStore";
import { GetZarrMetadata, GetTitleDescription } from '@/data/zarr/ZarrLoaderLRU';
import { GetVariableNames } from '@/data/zarr/utils';
import { loadGeoTiff, GEOTIFF_EXT_REGEX } from "@/data/loaders/loadGeoTiff";
import { DEFAULT_CENTRAL_LON, DEFAULT_NATIVE_CRS, PROJECTION_PRESETS, computeSphereFocus, lonLatToSphereDir } from "@/data/geo/projectionPresets";
import { reproject, resetProjection } from "@/gpu/textures/ProjectionTexture";

// Bumped on every setupZarr call so a slower, older store can't overwrite a newer one
let loadToken = 0;

export async function setupZarr(activeStore: Promise<any> ): Promise<boolean> {
	const token = ++loadToken;
	const isCurrent = () => token === loadToken;
	const {setTitleDescription, setVariables, setZMeta, setStoreFromURL, setOpenVariables} = useGlobalStore.getState()
	GetTitleDescription(activeStore).then((result) => { if (isCurrent()) setTitleDescription(result) }).catch(() => {});
	const fullmetadata = GetZarrMetadata(activeStore);
	const variables = GetVariableNames(fullmetadata);
	fullmetadata.then((e) => { if (isCurrent()) setZMeta(e) }).catch(() => {});
	try {
		const vars = await variables;
		if (!isCurrent()) return false;
		setVariables(vars);
		const { storeFromURL } = useGlobalStore.getState();
		if (storeFromURL) {
			setOpenVariables(true);
			setStoreFromURL(false);
		}
		return true;
	} catch {
		return false;
	}
}

function urlPath(url: string): string {
	try { return new URL(url).pathname; } catch { return url; }
}

// Resolves true once the store's variables are available, false if loading failed
export async function initializeStore(): Promise<boolean> {
	const {initStore} = useGlobalStore.getState()
	const {useNC, ReFetch, setCurrentStore} = useZarrStore.getState()
	// ---- Handle Code Inputs ---- //
	if (initStore.startsWith("local:")) {
		const path = initStore.replace('local:', '');  
		if (useNC){
			// ---- Local NC ----//
			const filename = path.split('/').pop() || 'file.nc';
			return fetch(`file?path=${encodeURIComponent(path)}`)
			.then(res => {
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				return res.blob();
			})
			.then(blob => loadNetCDF(new File([blob], filename)))
			.then(ok => { if (ok) ReFetch(); return ok; })
			.catch(e => {
				const zh = useLanguageStore.getState().language === "zh";
				const detail = e instanceof Error ? e.message : String(e);
				useGlobalStore.getState().setStatus(zh ? `加载失败：${detail}` : `Failed to load: ${detail}`);
				return false;
			});
		} else {
			// ---- Local Zarr ---- //
			const encodedPath = encodeURIComponent(path);
			const zarrPath = `${window.location.origin}/zarr/${encodedPath}`;
			const newStore = GetStore(zarrPath);
			setCurrentStore(newStore);
			return setupZarr(newStore).then(ok => { if (ok) ReFetch(); return ok; });
		}
	} else {
		if (!isRemoteStore(initStore)) return false; // Localzarr and LocalNetCDF create & set custom stores that bypasses this step
		const url = toHttps(initStore);
		if (url !== initStore) useGlobalStore.getState().setInitStore(url);
		// ---- Take credentials out of shared state before anything else ---- //
		const { icechunkOptions, fetchOptions } = useZarrStore.getState();
		useZarrStore.setState({icechunkOptions: null, fetchOptions: null});
		const path = urlPath(url);

		if (NETCDF_EXT_REGEX.test(path)){
			return loadNetCDF(url, fetchOptions);
		} else if (GEOTIFF_EXT_REGEX.test(path)){
			return loadGeoTiff(url, fetchOptions);
		} else {
			// ---- Remote Zarr ---- //
			const newStore = GetStore(
				url,
				fetchOptions   ?? undefined,
				icechunkOptions ?? undefined
			);
			setCurrentStore(newStore);
			const {remapTexture} = useGlobalStore.getState();
			if (remapTexture) remapTexture.dispose();
			return setupZarr(newStore);
		}
	}
}

const safeJsonParse = (val: string | null): unknown => {
  if (val === null) return undefined;
  try {
    return JSON.parse(val);
  } catch {
    return val; // Fallback to raw string if JSON.parse fails
  }
};

// Strict allowlists of scalar/string visualization keys accepted from URL query params.
// Prevents URL params from overwriting store setter functions or sensitive internal fields.
const URL_ALLOW_GLOBAL = new Set([
	"variable", "variable2", "bivariate", "clampExtremes", "useF16Textures", "DPR", "plotDim", "openVariables",
]);
const URL_ALLOW_PLOT = new Set([
	"plotType", "pointSize", "scalePoints", "scaleIntensity", "timeScale",
	"valueRange", "xRange", "yRange", "zRange", "quality", "animate", "animProg",
	"cOffset", "cScale", "useRayMarch", "volumeMode", "transparency", "revTransparency",
	"nanTransparency", "nanColor", "showBorders", "showCoastlines", "showLakes", "showRivers",
	"showOceanBasemap", "showLandBasemap", "borderColor", "borderWidth", "interpPixels",
	"smoothSeam180", "smoothSeamWidthDeg", "useOrtho", "rotateFlat", "fillValue", "coarsen",
	"maskValue", "nativeCRS", "destCRS", "preferredFlatPreset", "centralLon", "colorScale",
	"selectedBasinId", "depthInterpMode", "volumeNanVisible",
	"sliceXPos", "sliceYPos", "sliceZPos", "showSliceX", "showSliceY", "showSliceZ",
	"showCrossSection", "crossSectionAxis", "showIsoSurface", "isoThreshold", "isoOpacity",
	"isoColor", "isoUseColormap",
]);
const URL_ALLOW_ZARR = new Set([
	"zSlice", "ySlice", "xSlice", "compress", "useNC", "coarsen", "kernelSize", "kernelDepth", "useGT",
]);
const URL_ALLOW_COLORMAP = new Set([
	"colormapName", "flipColormap", "discreteLevels", "extendArrows",
	"bottomLeft", "topLeft", "bottomRight", "resolution", "mixMode",
]);
const URL_ALLOW_EXPORT = new Set([
	"backdrop", "includeColorbar", "includeTitle", "includeSubtitle", "includeAxis",
	"includeGraticule", "includeWatermark", "exportScale", "cbarLoc", "cbarNum",
	"mainTitle", "subtitle", "useCustomRes", "customRes", "animate", "frames",
	"frameRate", "orbit", "orbitDeg", "useTime", "timeRate", "loopTime",
]);
const URL_ALLOW_GRAPH = new Set(["showLinePlot"]);

function pickAllowedUrlStates(
	searchParams: URLSearchParams,
	store: { getState: () => Record<string, any> },
	allowlist: Set<string>
): Record<string, unknown> {
	const state = store.getState();
	const out: Record<string, unknown> = {};
	for (const key of searchParams.keys()) {
		if (!allowlist.has(key)) continue;
		if (!(key in state) || typeof state[key] === "function") continue;
		const parsed = safeJsonParse(searchParams.get(key));
		if (parsed === undefined || typeof parsed === "function") continue;
		out[key] = parsed;
	}
	return out;
}

function StoreInitializerInner() {
	const searchParams = useSearchParams();
	const setInitStore = useGlobalStore(s => s.setInitStore);
	useEffect(() => {
		const bridge = typeof window !== "undefined" ? (window as any).browzarrDesktop : undefined;
		const cleanups: (() => void)[] = [];
		let applySeq = 0;
		const pendingProjectPaths: (string | undefined)[] = [];
		let activeRestoreCleanup: (() => void) | null = null;
		cleanups.push(() => {
			applySeq++;
			activeRestoreCleanup?.();
			activeRestoreCleanup = null;
		});

		const handleSaveProject = async () => {
			const ps = usePlotStore.getState();
			const gs = useGlobalStore.getState();
			const cm = useColormapStore.getState();
			const zs = useZarrStore.getState();
			const as = useAnalysisStore.getState();
			const lang = useLanguageStore.getState().language;
			const zh = lang === "zh";
			if (ps.activeFilePaths.length === 0 && !gs.variable) {
				showToast(zh ? "请先打开数据集后再保存工程" : "Open a dataset before saving a project", "warn");
				return;
			}
			const conv = ps.unitConversion;
			const exs = useImageExportStore.getState() as ReturnType<typeof useImageExportStore.getState> & {
				controlsTargetRef?: React.RefObject<THREE.Vector3 | null> | null;
			};
			const cam = (exs.cameraRef?.current as THREE.Camera | null | undefined) ?? ps.camera;
			const controls = (cam?.userData as any)?.controls;
			const liveTarget = (exs.controlsTargetRef?.current as THREE.Vector3 | null | undefined) ?? controls?.target;
			const round5 = (n: number) => Math.round(n * 100000) / 100000;
			const cameraPos: [number, number, number] | undefined =
				cam &&
				Number.isFinite(cam.position.x) &&
				Number.isFinite(cam.position.y) &&
				Number.isFinite(cam.position.z)
					? [round5(cam.position.x), round5(cam.position.y), round5(cam.position.z)]
					: undefined;
			const cameraTarget: [number, number, number] | undefined =
				liveTarget &&
				Number.isFinite(liveTarget.x) &&
				Number.isFinite(liveTarget.y) &&
				Number.isFinite(liveTarget.z)
					? [round5(liveTarget.x), round5(liveTarget.y), round5(liveTarget.z)]
					: undefined;
			const cameraZoom: number | undefined =
				cam && typeof (cam as any).zoom === "number" && Number.isFinite((cam as any).zoom) && (cam as any).zoom > 0
					? round5((cam as any).zoom)
					: undefined;
			const cameraUp: [number, number, number] | undefined =
				cam &&
				Number.isFinite(cam.up.x) &&
				Number.isFinite(cam.up.y) &&
				Number.isFinite(cam.up.z) &&
				cam.up.lengthSq() > 1e-8
					? [round5(cam.up.x), round5(cam.up.y), round5(cam.up.z)]
					: undefined;
			const cameraQuaternion: [number, number, number, number] | undefined =
				cam &&
				Number.isFinite(cam.quaternion.x) &&
				Number.isFinite(cam.quaternion.y) &&
				Number.isFinite(cam.quaternion.z) &&
				Number.isFinite(cam.quaternion.w)
					? [round5(cam.quaternion.x), round5(cam.quaternion.y), round5(cam.quaternion.z), round5(cam.quaternion.w)]
					: undefined;
			const rawView = (cam as any)?.view;
			const cameraViewOffset: WorkspaceCameraViewOffset | undefined =
				rawView &&
				rawView.enabled &&
				Number.isFinite(rawView.fullWidth) && rawView.fullWidth > 0 &&
				Number.isFinite(rawView.fullHeight) && rawView.fullHeight > 0 &&
				Number.isFinite(rawView.offsetX) &&
				Number.isFinite(rawView.offsetY) &&
				Number.isFinite(rawView.width) && rawView.width > 0 &&
				Number.isFinite(rawView.height) && rawView.height > 0
					? {
						fullWidth: round5(rawView.fullWidth),
						fullHeight: round5(rawView.fullHeight),
						offsetX: round5(rawView.offsetX),
						offsetY: round5(rawView.offsetY),
						width: round5(rawView.width),
						height: round5(rawView.height),
					}
					: undefined;
			const cameraViewPan = workspaceSnapshotRegistry.captureCameraViewPan?.() ?? undefined;

			// Capture current theme cleanly
			let activeTheme: "dark" | "light" | undefined;
			if (typeof document !== "undefined") {
				const dt = document.documentElement.getAttribute("data-theme");
				if (dt === "light" || dt === "dark") activeTheme = dt;
			}

			// Capture rich local UI state from drawers & panels (stations, rects, options)
			const timeSeriesSnap = workspaceSnapshotRegistry.captureTimeSeries?.() ?? null;
			const depthProfileSnap = workspaceSnapshotRegistry.captureDepthProfile?.() ?? null;
			const crossSectionSnap = workspaceSnapshotRegistry.captureCrossSection?.() ?? null;
			const oceanPanelSnap = workspaceSnapshotRegistry.captureOceanPanel?.() ?? null;
			const uiState: WorkspaceUISnapshot = {
				...(timeSeriesSnap ? { timeSeries: timeSeriesSnap } : {}),
				...(depthProfileSnap ? { depthProfile: depthProfileSnap } : {}),
				...(crossSectionSnap ? { crossSection: crossSectionSnap } : {}),
				...(oceanPanelSnap ? { oceanPanel: oceanPanelSnap } : {}),
			};

			// Embed derived 2D / compact-3D analysis field for instant zero-recompute restore
			let derivedField: WorkspaceDerivedFieldSnapshot | null = null;
			let derivedFieldTooLargeCount = 0;
			if (
				as.analysisMode &&
				as.analysisArray &&
				as.analysisArray.length > 1 &&
				as.analysisShape.length >= 2
			) {
				if (as.analysisArray.length > 1_500_000) {
					derivedFieldTooLargeCount = as.analysisArray.length;
				} else {
					try {
						const curScale = gs.valueScales?.[0];
						const minVal = curScale && Number.isFinite(curScale.minVal) ? curScale.minVal : 0;
						const maxVal = curScale && Number.isFinite(curScale.maxVal) ? curScale.maxVal : 1;
						derivedField = {
							dataBase64: encodeFloat32Base64(as.analysisArray),
							shape: [...as.analysisShape],
							minVal,
							maxVal,
							scaling: gs.scalingFactors?.[0] ?? 0,
							...(as.analysisInfo?.operation ? { operation: String(as.analysisInfo.operation) } : {}),
							...(as.analysisInfo?.kernelOp ? { kernelOp: String(as.analysisInfo.kernelOp) } : {}),
							analysisDim: as.analysisDim,
							...(as.analysisDepthRange ? { analysisDepthRange: [as.analysisDepthRange[0], as.analysisDepthRange[1]] } : {}),
							...(ps.temporalSigMask && ps.temporalSigMask.length > 0
								? { sigMaskBase64: encodeUint8Base64(ps.temporalSigMask) }
								: {}),
						};
					} catch (encErr) {
						console.warn("Skipping derivedField snapshot:", encErr);
					}
				}
			}

			const curValScale = gs.valueScales?.[0];
			const customValueScale =
				curValScale && Number.isFinite(curValScale.minVal) && Number.isFinite(curValScale.maxVal) && curValScale.maxVal > curValScale.minVal
					? { minVal: curValScale.minVal, maxVal: curValScale.maxVal }
					: null;

			const payload = {
				filePaths: ps.activeFilePaths,
				relativeFilePaths: computeRelativeSiblingPaths(ps.activeFilePaths),
				variable: gs.variable ?? null,
				variable2: gs.variable2 ?? null,
				bivariate: gs.bivariate,
				clampExtremes: gs.clampExtremes,
				useF16Textures: gs.useF16Textures,
				...(activeTheme ? { theme: activeTheme } : {}),
				language: lang,
				plotType: ps.plotType,
				useOrtho: ps.useOrtho,
				preferredFlatPreset: ps.preferredFlatPreset,
				destCRS: ps.destCRS,
				centralLon: ps.centralLon,
				colormapName: cm.colormapName,
				flipColormap: cm.flipColormap,
				discreteLevels: cm.discreteLevels,
				extendArrows: cm.extendArrows,
				bottomLeft: cm.bottomLeft,
				topLeft: cm.topLeft,
				bottomRight: cm.bottomRight,
				resolution: cm.resolution,
				mixMode: cm.mixMode,
				bivariateSelection: cm.bivariateSelection,
				customValueScale,
				valueRange: ps.valueRange,
				xRange: ps.xRange,
				yRange: ps.yRange,
				zRange: ps.zRange,
				cScale: ps.cScale,
				cOffset: ps.cOffset,
				colorScale: ps.colorScale ?? null,
				quality: ps.quality,
				useRayMarch: ps.useRayMarch,
				volumeMode: ps.volumeMode,
				timeScale: ps.timeScale,
				rotateFlat: ps.rotateFlat,
				sphereResolution: ps.sphereResolution,
				displacement: ps.displacement,
				displaceFaces: ps.displaceFaces,
				offsetNegatives: ps.offsetNegatives,
				pointSize: ps.pointSize,
				scalePoints: ps.scalePoints,
				scaleIntensity: ps.scaleIntensity,
				maskValue: ps.maskValue,
				fillValue: ps.fillValue ?? null,
				sparseViewMode: ps.sparseViewMode,
				sparseBoost: ps.sparseBoost,
				lonExtent: [ps.lonExtent[0], ps.lonExtent[1]] as [number, number],
				latExtent: [ps.latExtent[0], ps.latExtent[1]] as [number, number],
				nanColor: ps.nanColor,
				nanTransparency: ps.nanTransparency,
				volumeNanVisible: ps.volumeNanVisible,
				volumeBorderPlacement: ps.volumeBorderPlacement,
				transparency: ps.transparency,
				revTransparency: ps.revTransparency,
				vOpacityMode: ps.vOpacityMode,
				vShowVolume: ps.vShowVolume,
				vTransferRange: ps.vTransferRange,
				vTransferScale: ps.vTransferScale,
				interpPixels: ps.interpPixels,
				selectedBasinId: ps.selectedBasinId,
				customRegionBox: ps.customRegionBox,
				temporalMode: ps.temporalMode,
				...(oceanPanelSnap?.useCustomBaseline
					? {
						baselineYearStart: oceanPanelSnap.baselineStart,
						baselineYearEnd: oceanPanelSnap.baselineEnd,
					}
					: {}),
				...(oceanPanelSnap?.mfYearStart !== undefined ? { targetYearStart: oceanPanelSnap.mfYearStart } : {}),
				...(oceanPanelSnap?.mfYearEnd !== undefined ? { targetYearEnd: oceanPanelSnap.mfYearEnd } : {}),
				...(oceanPanelSnap?.epochAStart !== undefined ? { epochAStart: oceanPanelSnap.epochAStart } : {}),
				...(oceanPanelSnap?.epochAEnd !== undefined ? { epochAEnd: oceanPanelSnap.epochAEnd } : {}),
				...(oceanPanelSnap?.epochBStart !== undefined ? { epochBStart: oceanPanelSnap.epochBStart } : {}),
				...(oceanPanelSnap?.epochBEnd !== undefined ? { epochBEnd: oceanPanelSnap.epochBEnd } : {}),
				...(oceanPanelSnap?.trendMethod ? { trendMethod: oceanPanelSnap.trendMethod } : {}),
				...(oceanPanelSnap?.deseasonalizeTrend !== undefined ? { deseasonalize: oceanPanelSnap.deseasonalizeTrend } : {}),
				showSignificanceStippling: ps.showSignificanceStippling,
				...(ps.origFieldMeta?.colormapName ? { origColormapName: ps.origFieldMeta.colormapName } : {}),
				...(ps.origFieldMeta?.flipColormap !== undefined ? { origFlipColormap: ps.origFieldMeta.flipColormap } : {}),
				wasAnalysisMode: as.analysisMode,
				...(derivedField ? { derivedField } : {}),
				depthInterpMode: ps.depthInterpMode,
				showCrossSection: ps.showCrossSection,
				crossSectionAxis: ps.crossSectionAxis,
				showSliceX: ps.showSliceX,
				showSliceY: ps.showSliceY,
				showSliceZ: ps.showSliceZ,
				sliceXPos: ps.sliceXPos,
				sliceYPos: ps.sliceYPos,
				sliceZPos: ps.sliceZPos,
				animProg: ps.animProg,
				ndSlices: zs.ndSlices,
				zSlice: zs.zSlice,
				ySlice: zs.ySlice,
				xSlice: zs.xSlice,
				coarsen: zs.coarsen,
				kernelSize: zs.kernelSize,
				kernelDepth: zs.kernelDepth,
				axisMapping: zs.axisMapping,
				transectPoints: ps.transectPoints,
				showIsoSurface: ps.showIsoSurface,
				isoThreshold: ps.isoThreshold,
				isoOpacity: ps.isoOpacity,
				isoColor: ps.isoColor,
				isoUseColormap: ps.isoUseColormap,
				unitConversionId: conv.id,
				...(typeof conv.densityRef === "number" && Number.isFinite(conv.densityRef)
					? { unitDensityRef: conv.densityRef }
					: {}),
				...(conv.id === "custom" ? {
					customUnitScale: conv.scale,
					customUnitOffset: conv.offset,
					customUnitTarget: conv.targetUnit,
				} : {}),
				showBorders: ps.showBorders,
				showCoastlines: ps.showCoastlines,
				showLakes: ps.showLakes,
				showRivers: ps.showRivers,
				showOceanBasemap: ps.showOceanBasemap,
				showLandBasemap: ps.showLandBasemap,
				borderColor: ps.borderColor,
				borderWidth: ps.borderWidth,
				bbox: ps.exportBbox,
				gridStepDeg: ps.exportGridStep,
				smoothSeam180: ps.smoothSeam180,
				smoothSeamWidthDeg: ps.smoothSeamWidthDeg,
				surfaceMarkers: ps.surfaceMarkers,
				selectTS: ps.selectTS,
				selectProfile: ps.selectProfile,
				activePickTarget: ps.activePickTarget,
				showOceanPanel: ps.showOceanPanel,
				oceanPanelTab: ps.oceanPanelTab,
				showAnalysisPanel: as.showAnalysisPanel,
				showVectorOverlay: ps.showVectorOverlay,
				vectorMode: ps.vectorMode,
				vectorUName: ps.vectorUName,
				vectorVName: ps.vectorVName,
				vectorStride: ps.vectorStride,
				vectorScale: ps.vectorScale,
				vectorColor: ps.vectorColor,
				probePinned: ps.probePinned,
				probeInfo: ps.probePinned && ps.probeInfo
					? {
						lon: ps.probeInfo.lon,
						lat: ps.probeInfo.lat,
						value: ps.probeInfo.value,
						unit: ps.probeInfo.unit,
						dimLabel: ps.probeInfo.dimLabel,
						basinId: ps.probeInfo.basinId,
					}
					: null,
				...(ps.diffMeta ? { diffMeta: { ...ps.diffMeta } } : {}),
				...(Object.keys(uiState).length > 0 ? { uiState } : {}),
				...(cameraPos ? { cameraPos } : {}),
				...(cameraTarget ? { cameraTarget } : {}),
				...(cameraZoom !== undefined ? { cameraZoom } : {}),
				...(cameraUp ? { cameraUp } : {}),
				...(cameraQuaternion ? { cameraQuaternion } : {}),
				...(cameraViewOffset ? { cameraViewOffset } : {}),
				...(cameraViewPan ? { cameraViewPan } : {}),
			};
			try {
				const warnDerivedTooLarge = () => {
					if (derivedFieldTooLargeCount > 0) {
						const mCells = (derivedFieldTooLargeCount / 1_000_000).toFixed(2);
						showToast(
							zh
								? `衍生分析场过大（${mCells}M 像元，超过 1.5M 嵌入上限），工程已保存参数但未嵌入衍生场，重开后需重新计算。`
								: `Derived analysis field (${mCells}M cells) exceeds the 1.5M embed limit; saved parameters only (recompute on reopen).`,
							"warn"
						);
					}
				};
				if (bridge?.saveFileDialog) {
					const savedPath = await bridge.saveFileDialog({
						title: zh ? "保存 Pelagic 工程 (.bzproj)" : "Save Pelagic Project (.bzproj)",
						defaultPath: `${gs.variable || "workspace"}.bzproj`,
						filters: [{ name: "Pelagic Project", extensions: ["bzproj"] }],
						content: serializeWorkspaceProject(payload),
					});
					if (savedPath) {
						const baseName = String(savedPath).split(/[\\/]/).pop() || "workspace.bzproj";
						showToast(zh ? `已保存工程：${baseName}` : `Saved project: ${baseName}`, "success");
						warnDerivedTooLarge();
						notifyStarPromptMilestone("project_save");
					}
				} else {
					const fname = `${gs.variable || "workspace"}.bzproj`;
					downloadWorkspaceProject(payload, fname);
					showToast(zh ? `已导出工程：${fname}` : `Downloaded project: ${fname}`, "success");
					warnDerivedTooLarge();
					notifyStarPromptMilestone("project_save");
				}
			} catch (err) {
				console.error("Failed to save .bzproj:", err);
				const detail = err instanceof Error ? err.message : String(err);
				showToast(zh ? `保存工程失败：${detail}` : `Failed to save project: ${detail}`, "warn");
			}
		};

		const applyProject = async (raw: string) => {
			await initPersistedPrefs();
			const seq = ++applySeq;
			const projectFilePath = pendingProjectPaths.shift();
			activeRestoreCleanup?.();
			activeRestoreCleanup = null;
			const zh = useLanguageStore.getState().language === "zh";
			try {
				const proj = parseWorkspaceProject(raw);
				usePlotStore.getState().setPendingProjectRestore(null);

				if (proj.filePaths.length > 0 && !isNativeBackendAvailable()) {
					showToast(
						zh
							? "该工程引用了本地文件路径，请在 Pelagic 桌面端打开，或先手动加载数据文件"
							: "This project references local file paths; open it in Pelagic Desktop or load the dataset manually first",
						"warn"
					);
					return;
				}

				// Resolve relative sibling fallback paths & validate ALL referenced dataset files
				let resolvedPaths = [...proj.filePaths];
				if (resolvedPaths.length > 0 && bridge?.checkPathsExist) {
					const candidateSets = buildProjectPathCandidates(proj, projectFilePath);
					const uniqueCandidates = Array.from(new Set(candidateSets.flat()));
					try {
						const existsArr: boolean[] = await bridge.checkPathsExist(uniqueCandidates);
						if (seq !== applySeq) return;
						if (Array.isArray(existsArr) && existsArr.length === uniqueCandidates.length) {
							const existsMap = new Map<string, boolean>();
							uniqueCandidates.forEach((p, idx) => existsMap.set(p, Boolean(existsArr[idx])));
							const nextPaths: string[] = [];
							const missingNames: string[] = [];
							for (let i = 0; i < candidateSets.length; i++) {
								const hit = candidateSets[i].find((cand) => existsMap.get(cand) === true);
								if (hit) {
									nextPaths.push(hit);
								} else {
									nextPaths.push(candidateSets[i][0]);
									missingNames.push(getPathBasename(candidateSets[i][0]) || candidateSets[i][0]);
								}
							}
							if (missingNames.length > 0) {
								const preview = missingNames.slice(0, 3).join(", ");
								const extra = missingNames.length > 3 ? (zh ? ` 等 ${missingNames.length} 个文件` : ` (+${missingNames.length - 3} more)`) : "";
								showToast(
									zh
										? `无法打开工程：找不到关联数据文件（${preview}${extra}）`
										: `Cannot open project: missing ${missingNames.length} referenced file(s) (${preview}${extra})`,
									"warn"
								);
								return;
							}
							resolvedPaths = nextPaths;
						}
					} catch {
						// Proceed to native loader if existence check IPC is unavailable
					}
				}
				if (seq !== applySeq) return;

				if (resolvedPaths.length > 1) {
					const ok = await loadMultiNativeNetCDF(resolvedPaths);
					if (seq !== applySeq) return;
					if (!ok) {
						const reason = useGlobalStore.getState().status || "";
						const firstFile = resolvedPaths[0].split(/[\\/]/).pop() || resolvedPaths[0];
						showToast(
							zh
								? `打开工程关联的多文件数据集失败（首文件：${firstFile}${reason ? `，${reason}` : ""}）`
								: `Failed to open project multi-file dataset (${firstFile}${reason ? `: ${reason}` : ""})`,
							"warn"
						);
						return;
					}
				} else if (resolvedPaths.length === 1) {
					const ok = await loadNativeNetCDF(resolvedPaths[0]);
					if (seq !== applySeq) return;
					if (!ok) {
						const reason = useGlobalStore.getState().status || "";
						const missingName = resolvedPaths[0].split(/[\\/]/).pop() || resolvedPaths[0];
						showToast(
							zh
								? `无法打开工程关联文件 "${missingName}"（文件可能已移动或删除${reason ? `：${reason}` : ""}）`
								: `Cannot open project file "${missingName}" (file may have moved or been deleted${reason ? `: ${reason}` : ""})`,
							"warn"
						);
						return;
					}
				} else if (!useGlobalStore.getState().variable && useGlobalStore.getState().variables.length === 0) {
					showToast(
						zh ? "工程文件未包含关联的数据文件路径" : "Project file does not reference any dataset file paths",
						"warn"
					);
					return;
				}
				if (seq !== applySeq) return;

				const gsAfterOpen = useGlobalStore.getState();
				const availVars = gsAfterOpen.variables;
				let targetVar: string | undefined;
				let varMissing = false;
				if (proj.variable) {
					if (availVars.length === 0 || availVars.includes(proj.variable)) {
						targetVar = proj.variable;
					} else {
						varMissing = true;
						targetVar = availVars[0];
					}
				} else {
					targetVar = gsAfterOpen.variable || availVars[0];
				}
				if (!targetVar) {
					showToast(
						zh ? "数据集中未找到可绘图的变量" : "No plottable variables found in dataset",
						"warn"
					);
					return;
				}

				const varMeta = (gsAfterOpen.zMeta as any[])?.find((m) => m?.name === targetVar);
				const varRank = Array.isArray(varMeta?.shape) ? varMeta.shape.length : 0;
				const explicitAxisMapping =
					proj.axisMapping &&
					(proj.axisMapping.x >= 0 || proj.axisMapping.y >= 0 || proj.axisMapping.z >= 0) &&
					(varRank === 0 ||
						(proj.axisMapping.x < varRank &&
							proj.axisMapping.y < varRank &&
							proj.axisMapping.z < varRank))
						? { ...proj.axisMapping }
						: null;

				// Preserve explicit proj.axisMapping synchronously if useDataFetcher's detectGeographicAxisMapping overrides it
				let unsubAxisGuard: (() => void) | null = null;
				if (explicitAxisMapping) {
					let restoringAxis = false;
					unsubAxisGuard = useZarrStore.subscribe((state) => {
						if (seq !== applySeq || restoringAxis) return;
						if (!usePlotStore.getState().pendingProjectRestore) return;
						const m = state.axisMapping;
						if (
							m.x !== explicitAxisMapping.x ||
							m.y !== explicitAxisMapping.y ||
							m.z !== explicitAxisMapping.z
						) {
							restoringAxis = true;
							try {
								useZarrStore.getState().setAxisMapping({ ...explicitAxisMapping });
							} finally {
								restoringAxis = false;
							}
						}
					});
				}

				// Post-load restore observer: applies live cameraRef/controlsTargetRef/viewOffset,
				// diffMeta, and GLSL colorScale -> transferFunc cleanly AFTER useDataFetcher finishes loading.
				let postLoadDone = false;
				let unsubPlotPost: (() => void) | null = null;
				let unsubGlobalPost: (() => void) | null = null;
				let postTimeout: ReturnType<typeof setTimeout> | null = null;
				const cleanupPostRestore = () => {
					postLoadDone = true;
					unsubAxisGuard?.();
					unsubAxisGuard = null;
					unsubPlotPost?.();
					unsubPlotPost = null;
					unsubGlobalPost?.();
					unsubGlobalPost = null;
					if (postTimeout) {
						clearTimeout(postTimeout);
						postTimeout = null;
					}
				};
				activeRestoreCleanup = cleanupPostRestore;

				const finalizePostLoad = () => {
					if (postLoadDone || seq !== applySeq) return;
					if (usePlotStore.getState().pendingProjectRestore !== null) return;
					if (!useGlobalStore.getState().plotOn) return;
					cleanupPostRestore();

					withSuppressedPrefsSave(() => {
						if (proj.diffMeta) {
							usePlotStore.setState({ diffMeta: { ...proj.diffMeta } });
						}
						useGlobalStore.setState({
							transferFunc: compileShaderExpression(proj.colorScale ?? undefined),
						});
					});

					const hasCameraRestore = Boolean(
						proj.cameraPos ||
							proj.cameraTarget ||
							proj.cameraZoom !== undefined ||
							proj.cameraUp ||
							proj.cameraQuaternion ||
							proj.cameraViewOffset ||
							proj.cameraViewPan
					);
					if (hasCameraRestore && typeof requestAnimationFrame === "function") {
						requestAnimationFrame(() => {
							requestAnimationFrame(() => {
								requestAnimationFrame(() => {
									if (seq !== applySeq) return;
									const exNow = useImageExportStore.getState() as ReturnType<typeof useImageExportStore.getState> & {
										controlsTargetRef?: React.RefObject<THREE.Vector3 | null> | null;
									};
									const pNow = usePlotStore.getState();
									const cam = (exNow.cameraRef?.current as THREE.Camera | null | undefined) ?? pNow.camera;
									const controls = (cam?.userData as any)?.controls;
									const targetRef = exNow.controlsTargetRef;
									const targetVec = new THREE.Vector3(
										proj.cameraTarget ? proj.cameraTarget[0] : 0,
										proj.cameraTarget ? proj.cameraTarget[1] : 0,
										proj.cameraTarget ? proj.cameraTarget[2] : 0
									);
									if (cam) {
										try { controls?.dispatchEvent?.({ type: "start" }); } catch {}
										if (controls) controls.enableDamping = false;
										if (proj.cameraPos) {
											cam.position.set(proj.cameraPos[0], proj.cameraPos[1], proj.cameraPos[2]);
										}
										if (proj.cameraUp) {
											cam.up.set(proj.cameraUp[0], proj.cameraUp[1], proj.cameraUp[2]);
											if (cam.up.lengthSq() > 1e-8) cam.up.normalize();
											else cam.up.set(0, 1, 0);
										}
										if (controls?.target) {
											controls.target.copy(targetVec);
										}
										if (targetRef?.current) {
											targetRef.current.copy(targetVec);
										}
										if (
											proj.cameraZoom !== undefined &&
											typeof (cam as any).zoom === "number" &&
											Number.isFinite(proj.cameraZoom) &&
											proj.cameraZoom > 0
										) {
											(cam as any).zoom = proj.cameraZoom;
										}
										if (proj.cameraViewOffset && typeof (cam as any).setViewOffset === "function") {
											const vo = proj.cameraViewOffset;
											(cam as any).setViewOffset(
												vo.fullWidth,
												vo.fullHeight,
												vo.offsetX,
												vo.offsetY,
												vo.width,
												vo.height
											);
										} else if (proj.cameraViewPan) {
											workspaceSnapshotRegistry.applyCameraViewPan?.(proj.cameraViewPan);
										}
										if (proj.cameraQuaternion && !controls) {
											cam.quaternion.set(
												proj.cameraQuaternion[0],
												proj.cameraQuaternion[1],
												proj.cameraQuaternion[2],
												proj.cameraQuaternion[3]
											).normalize();
										} else {
											cam.lookAt(targetVec);
										}
										(cam as any).updateProjectionMatrix?.();
										cam.updateMatrixWorld(true);
										if (controls) {
											controls.update();
											controls.enableDamping = true;
										}
										invalidate();
									}
									usePlotStore.setState({
										...(proj.cameraPos
											? { cameraPosition: new THREE.Vector3(proj.cameraPos[0], proj.cameraPos[1], proj.cameraPos[2]) }
											: {}),
										overRideCamera: false,
									});
								});
							});
						});
					}
				};

				unsubPlotPost = usePlotStore.subscribe(finalizePostLoad);
				unsubGlobalPost = useGlobalStore.subscribe(finalizePostLoad);
				postTimeout = setTimeout(() => {
					if (!postLoadDone) cleanupPostRestore();
				}, 30000);

				// Apply ndSlices + Zarr slices + session-only theme/language + pendingProjectRestore inside withSuppressedPrefsSave
				// so opening a .bzproj NEVER pollutes persistent preferences.json / localStorage on disk.
				withSuppressedPrefsSave(() => {
					const zsNow = useZarrStore.getState();
					if (Array.isArray(proj.ndSlices) && proj.ndSlices.length > 0) {
						zsNow.setNdSlices(proj.ndSlices);
					}
					if (proj.zSlice) zsNow.setZSlice(proj.zSlice);
					if (proj.ySlice) zsNow.setYSlice(proj.ySlice);
					if (proj.xSlice) zsNow.setXSlice(proj.xSlice);
					if (typeof proj.coarsen === "boolean") zsNow.setCoarsen(proj.coarsen);
					if (typeof proj.kernelSize === "number") zsNow.setKernelSize(proj.kernelSize);
					if (typeof proj.kernelDepth === "number") zsNow.setKernelDepth(proj.kernelDepth);
					if (proj.axisMapping) zsNow.setAxisMapping(proj.axisMapping);
					if (proj.language === "zh" || proj.language === "en") {
						useLanguageStore.setState({ language: proj.language });
						if (typeof document !== "undefined") {
							document.documentElement.lang = proj.language === "zh" ? "zh-CN" : "en";
						}
					}
					if (proj.theme === "dark" || proj.theme === "light") {
						let prevThemeLS: string | null = null;
						try { prevThemeLS = window.localStorage.getItem("theme"); } catch {}
						window.dispatchEvent(new CustomEvent("pelagic:set-theme", { detail: proj.theme }));
						try {
							if (prevThemeLS === null) window.localStorage.removeItem("theme");
							else window.localStorage.setItem("theme", prevThemeLS);
						} catch {}
					}
					usePlotStore.getState().setPendingProjectRestore({
						...proj,
						filePaths: resolvedPaths,
					} as Record<string, any>);
					useGlobalStore.setState({
						variable: targetVar,
						openVariables: false,
						transferFunc: compileShaderExpression(proj.colorScale ?? undefined),
						...(typeof proj.bivariate === "boolean" ? { bivariate: proj.bivariate } : {}),
						...(proj.variable2 && (availVars.length === 0 || availVars.includes(proj.variable2))
							? { variable2: proj.variable2 }
							: {}),
						...(typeof proj.clampExtremes === "boolean" ? { clampExtremes: proj.clampExtremes } : {}),
					});
				});
				useZarrStore.getState().ReFetch();
				if (varMissing) {
					showToast(
						zh
							? `原变量 "${proj.variable}" 未找到，已改用 "${targetVar}" 恢复工程`
							: `Saved variable "${proj.variable}" not found; restored project with "${targetVar}"`,
						"warn"
					);
				} else {
					showToast(zh ? "已加载工程状态" : "Loaded workspace project", "success");
				}
			} catch (err) {
				if (seq === applySeq) {
					activeRestoreCleanup?.();
					activeRestoreCleanup = null;
					usePlotStore.getState().setPendingProjectRestore(null);
				}
				console.error("Failed to open .bzproj:", err);
				const detail = err instanceof Error ? err.message : String(err);
				showToast(zh ? `打开工程文件失败：${detail}` : `Failed to open .bzproj: ${detail}`, "warn");
			}
		};

		window.addEventListener("browzarr:save-project", handleSaveProject);
		cleanups.push(() => window.removeEventListener("browzarr:save-project", handleSaveProject));

		if (bridge?.onOpenFile) {
			const off = bridge.onOpenFile((filePath: string) => {
				if (filePath && NETCDF_EXT_REGEX.test(filePath)) {
					loadNativeNetCDF(filePath).then(ok => {
						if (ok) {
							useGlobalStore.setState({ variable: undefined, openVariables: true });
							useZarrStore.getState().ReFetch();
						}
					});
				}
			});
			if (typeof off === "function") cleanups.push(off);
		}
		if (bridge?.onOpenMultiFiles) {
			const offM = bridge.onOpenMultiFiles((paths: string[]) => {
				if (Array.isArray(paths) && paths.length > 1) {
					usePlotStore.getState().setPendingMultiFiles(paths);
				} else if (Array.isArray(paths) && paths.length === 1) {
					loadNativeNetCDF(paths[0]).then(ok => {
						if (ok) {
							useGlobalStore.setState({ variable: undefined, openVariables: true });
							useZarrStore.getState().ReFetch();
						}
					});
				}
			});
			if (typeof offM === "function") cleanups.push(offM);
		}
		if (bridge?.onOpenProject) {
			const offP = bridge.onOpenProject((content: string, filePath?: string) => {
				pendingProjectPaths.push(typeof filePath === "string" && filePath ? filePath : undefined);
				void applyProject(content);
			});
			if (typeof offP === "function") cleanups.push(offP);
		}
		if (bridge?.onTriggerSaveProject) {
			const offS = bridge.onTriggerSaveProject(() => { handleSaveProject(); });
			if (typeof offS === "function") cleanups.push(offS);
		}
		if (bridge?.onMenuAction) {
			const offA = bridge.onMenuAction((action: string) => {
				const ps = usePlotStore.getState();
				const gs = useGlobalStore.getState();
				switch (action) {
					case "view-sphere": {
						if (!gs.plotOn || !gs.borderCompatible) break;
						ps.setPlotType("sphere");
						ps.setUseOrtho(true);
						break;
					}
					case "view-flat": {
						if (!gs.plotOn) break;
						ps.setPlotType("flat");
						ps.setUseOrtho(true);
						break;
					}
					case "view-volume": {
						if (!gs.plotOn) break;
						const asNow = useAnalysisStore.getState();
						if (!isActiveField3D(gs.isFlat, asNow.analysisMode, asNow.analysisShape)) {
							const zh = useLanguageStore.getState().language === "zh";
							showToast(zh ? "当前为 2D 场，无法切换到 3D 体渲染视图" : "3D Volume is unavailable for 2D fields", "warn");
							break;
						}
						ps.setPlotType("volume");
						ps.setUseOrtho(false);
						break;
					}
					case "view-zoom-in": if (gs.plotOn) ps.triggerCameraZoom("in"); break;
					case "view-zoom-out": if (gs.plotOn) ps.triggerCameraZoom("out"); break;
					case "view-zoom-reset": if (gs.plotOn) ps.triggerCameraZoom("reset"); break;
					// Flat camera angles (always switch to flat orthographic & preserve user's centralLon)
					case "cam-flat-default":
					case "cam-flat-npole":
					case "cam-flat-spole": {
						if (!gs.plotOn) break;
						const lon0 = Number.isFinite(ps.centralLon) ? ps.centralLon : DEFAULT_CENTRAL_LON;
						if (!gs.borderCompatible) {
							usePlotStore.setState({ plotType: "flat", useOrtho: true });
							usePlotStore.getState().setCameraPreset([0, 0, 1], [0, 1, 0]);
							break;
						}
						if (action === "cam-flat-default") {
							const prefId = ps.preferredFlatPreset || "eqc";
							const preset = prefId !== "native"
								? (PROJECTION_PRESETS.find((p) => p.id === prefId) ?? PROJECTION_PRESETS.find((p) => p.id === "eqc"))
								: undefined;
							usePlotStore.setState({
								plotType: "flat",
								useOrtho: true,
								nativeCRS: ps.nativeCRS || DEFAULT_NATIVE_CRS,
								destCRS: preset ? preset.buildProj(lon0) : undefined,
							});
							if (preset) reproject(540);
							else resetProjection();
							usePlotStore.getState().setCameraPreset([0, 0, 1], [0, 1, 0]);
						} else {
							const proj =
								action === "cam-flat-npole"
									? `+proj=stere +lat_0=90 +lat_ts=70 +lon_0=${lon0} +datum=WGS84 +units=m +no_defs`
									: `+proj=stere +lat_0=-90 +lat_ts=-70 +lon_0=${lon0} +datum=WGS84 +units=m +no_defs`;
							usePlotStore.setState({
								plotType: "flat",
								useOrtho: true,
								nativeCRS: ps.nativeCRS || DEFAULT_NATIVE_CRS,
								destCRS: proj,
							});
							reproject(540);
							usePlotStore.getState().setCameraPreset([0, 0, 1], [0, 1, 0]);
						}
						break;
					}
					// Sphere camera angles (always keep camera up=[0,1,0] so OrbitControls never gimbal-locks)
					case "cam-sphere-default":
					case "cam-sphere-china":
					case "cam-sphere-north":
					case "cam-sphere-south": {
						if (!gs.plotOn || !gs.borderCompatible) break;
						const lon0 = Number.isFinite(ps.centralLon) ? ps.centralLon : DEFAULT_CENTRAL_LON;
						const focus = computeSphereFocus({
							borderCompatible: gs.borderCompatible,
							lonExtent: ps.lonExtent,
							latExtent: ps.latExtent,
							defaultCentralLon: lon0,
							fullGlobeDist: 2.8,
						});
						usePlotStore.setState({ plotType: "sphere", useOrtho: true });
						const viewMap: Record<string, [number, number]> = {
							"cam-sphere-default": [focus.centerLon, focus.centerLat],
							"cam-sphere-china": [110, 30],
							"cam-sphere-north": [lon0, 88.5],
							"cam-sphere-south": [lon0, -88.5],
						};
						const [lon, lat] = viewMap[action];
						const [dx, dy, dz] = lonLatToSphereDir(lon, lat);
						usePlotStore.getState().setCameraPreset([dx, dy, dz], [0, 1, 0]);
						break;
					}
					// Volume camera angles (keep camera up=[0,1,0] for OrbitControls stability)
					case "cam-vol-iso":
					case "cam-vol-top":
					case "cam-vol-front":
					case "cam-vol-side":
					case "cam-vol-bottom":
					case "cam-vol-back": {
						if (!gs.plotOn) break;
						const asNow = useAnalysisStore.getState();
						if (!isActiveField3D(gs.isFlat, asNow.analysisMode, asNow.analysisShape)) {
							const zh = useLanguageStore.getState().language === "zh";
							showToast(zh ? "当前为 2D 场，不支持 3D 体渲染视角" : "3D Volume camera views require a 3D field", "warn");
							break;
						}
						usePlotStore.setState({ plotType: "volume", useOrtho: false });
						const volMap: Record<string, [number, number, number]> = {
							"cam-vol-iso": [-1, 0.72, 1],
							"cam-vol-top": [0, 0.9998, 0.02],
							"cam-vol-front": [0, 0, 1],
							"cam-vol-side": [1, 0, 0],
							"cam-vol-bottom": [0, -0.9998, 0.02],
							"cam-vol-back": [0, 0, -1],
						};
						usePlotStore.getState().setCameraPreset(volMap[action], [0, 1, 0]);
						break;
					}
					case "tool-stats": {
						if (!gs.plotOn) break;
						prepareCleanToolMode("modal");
						useAnalysisStore.getState().setShowAnalysisPanel(true);
						break;
					}
					case "tool-grid": if (!gs.plotOn) break; prepareCleanToolMode("modal"); ps.setShowArrayGrid(true); break;
					case "tool-split": if (!gs.plotOn) break; prepareCleanToolMode("modal"); ps.setShowSplitCompare(true); break;
					case "tool-diff": if (!gs.plotOn) break; prepareCleanToolMode("modal"); ps.setShowDiffModal(true); break;
					case "tool-vector": { if (!gs.plotOn) break; const next = !ps.showVectorOverlay; if (next) prepareCleanToolMode("vector"); ps.setShowVectorOverlay(next); break; }
					case "tool-python": if (!gs.plotOn) break; prepareCleanToolMode("modal"); ps.setShowPythonExportModal(true); break;
					case "tool-meta": if (!gs.plotOn) break; prepareCleanToolMode("modal"); ps.setShowMetaModal(true); break;
					case "tool-feedback": ps.setShowFeedbackModal(true); break;
					case "tool-shortcuts": ps.setShowShortcutsModal(true); break;
					case "tool-updates": ps.setShowUpdateModal(true); break;
					case "tool-star-clicked": markUserStarred(); break;
					case "tool-about": ps.setShowAboutModal(true); break;
					case "tool-disk-cache": ps.setShowDiskCacheModal(true); break;
					case "export-png": {
						if (!gs.plotOn) break;
						const ex = useImageExportStore.getState() as ReturnType<typeof useImageExportStore.getState> & {
							isExportingStatic?: boolean;
							triggerStaticPngExport?: () => void;
						};
						if (ex.isExportingVideo || ex.isExportingStatic) break;
						if (typeof ex.triggerStaticPngExport === "function") {
							ex.triggerStaticPngExport();
						} else {
							useImageExportStore.setState({ animate: false });
							ex.EnableExport();
							ex.ExportImg();
						}
						break;
					}
					case "tool-cmd": if (!gs.plotOn) break; ps.setShowCommandPalette(!ps.showCommandPalette); break;
					case "tool-ts": if (!gs.plotOn) break; prepareCleanToolMode("ocean"); ps.setShowOceanPanel(true); ps.setOceanPanelTab("basins"); break;
					case "tool-section": {
						const next = !ps.showCrossSection;
						if (next) {
							const gsNow = useGlobalStore.getState();
							const asNow = useAnalysisStore.getState();
							if (!gsNow.plotOn || !isActiveField3D(gsNow.isFlat, asNow.analysisMode, asNow.analysisShape)) {
								const zh = useLanguageStore.getState().language === "zh";
								showToast(zh ? "当前为 2D 场，不支持 3D 截面图" : "Cross-Section requires a 3D field", "warn");
								break;
							}
							prepareCleanToolMode("section");
							if (ps.plotType !== "volume") {
								ps.setPlotType("volume");
								ps.setUseOrtho(false);
							}
							ps.selectCrossSectionAxis(ps.crossSectionAxis === "transect" ? "y" : ps.crossSectionAxis);
							ps.setShowCrossSection(true);
						} else {
							ps.closeCrossSection();
						}
						break;
					}
				}
			});
			if (typeof offA === "function") cleanups.push(offA);
		}
		return () => { cleanups.forEach(fn => fn()); };
	}, []);

	useEffect(() => {
		let cancelled = false;
		(async () => {
			// Wait for persisted userData preferences BEFORE applying URL query overrides or opening nativeFile
			await initPersistedPrefs();
			if (cancelled) return;
			recordActiveDay();
			if (searchParams.size === 0) {
				initializeStore();
				return;
			}

			const globalStates = pickAllowedUrlStates(searchParams, useGlobalStore, URL_ALLOW_GLOBAL);
			const plotStates = pickAllowedUrlStates(searchParams, usePlotStore, URL_ALLOW_PLOT);
			const zarrStates = pickAllowedUrlStates(searchParams, useZarrStore, URL_ALLOW_ZARR);
			const colormapStates = pickAllowedUrlStates(searchParams, useColormapStore, URL_ALLOW_COLORMAP);
			const exportStates = pickAllowedUrlStates(searchParams, useImageExportStore, URL_ALLOW_EXPORT);
			const graphStates = pickAllowedUrlStates(searchParams, useGraphStore, URL_ALLOW_GRAPH);

			const setAllStates = () => {
				if (Object.keys(zarrStates).length) useZarrStore.setState(zarrStates as any);
				if (Object.keys(globalStates).length) useGlobalStore.setState(globalStates as any);
				if (Object.keys(plotStates).length) usePlotStore.setState(plotStates as any);
				if (Object.keys(colormapStates).length) useColormapStore.setState(colormapStates as any);
				if (Object.keys(exportStates).length) useImageExportStore.setState(exportStates as any);
				if (Object.keys(graphStates).length) useGraphStore.setState(graphStates as any);
			};
			const keyFramesPath = searchParams.get("keyFramesPath");
			const exportPlot = searchParams.get("export");
			const reprojectFlag = searchParams.get("reproject");
			// ---- Handle States ---- //
			setAllStates();
			// ---- Handle KeyFrames ---- //
			if (keyFramesPath) {
				const encodedPath = encodeURIComponent(keyFramesPath);
				const jsonPath = `file?path=${encodedPath}`;
				fetch(jsonPath)
					.then(response => {
						if (!response.ok) {
							throw new Error(`HTTP error! status: ${response.status}`);
						}
						return response.json();
					})
					.then(data => {
						if (cancelled) return;
						const keyFrames = new Map<number, any>(
							Object.entries(data).map(([key, value]) => [Number(key), value])
						);
						useImageExportStore.setState({ keyFrames });
					})
					.catch(error => {
						console.error('Error fetching keyFrames JSON:', error);
					});
			}
			// ---- Native Desktop NetCDF fast path ---- //
			const nativeFile = searchParams.get("nativeFile");
			if (nativeFile && isNativeBackendAvailable()) {
				useColormapStore.getState().initializeColormap();
				usePlotStore.setState({ overRideCamera: true });
				loadNativeNetCDF(nativeFile)
					.then((ok) => {
						if (!cancelled && ok) {
							useGlobalStore.setState({ openVariables: true });
							useZarrStore.getState().ReFetch();
						}
					})
					.finally(() => {
						if (!cancelled) {
							usePlotStore.setState({ overRideCamera: false });
						}
					});
				return;
			}
			// ---- Establish local marker ---- //
			const store = searchParams.get("initStore") || searchParams.get("dataset"); // dataset is julia convention.
			if (store) {
				const isRemoteZarr = isRemoteStore(store);
				setInitStore(isRemoteZarr ? toHttps(store) : "local:" + store);
			}
			// --- CONDITIONALS ---- //
			if (exportPlot === 'true') useImageExportStore.setState({ exportOnLoad: true });
			if (reprojectFlag === 'true') usePlotStore.setState({ preProject: true });
			if (searchParams.get("format") === "nc") useZarrStore.setState({ useNC: true });
			useColormapStore.getState().initializeColormap();
			initializeStore();
		})();
		return () => { cancelled = true; };
	}, [searchParams]);

  	return null;
}

export function StoreInitializer() {
  return (
    <Suspense fallback={null}>
      <StoreInitializerInner />
    </Suspense>
  );
}

