"use client";
import { useEffect, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useZarrStore } from '@/stores/ZarrStore';
import { usePlotStore, isActiveField3D } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { loadNetCDF, NETCDF_EXT_REGEX } from "@/data/loaders/loadNetCDF";
import { loadNativeNetCDF, loadMultiNativeNetCDF, isNativeBackendAvailable } from "@/data/loaders/loadNativeNetCDF";
import { downloadWorkspaceProject, parseWorkspaceProject, serializeWorkspaceProject } from "@/lib/workspaceProject";
import { workspaceSnapshotRegistry, type WorkspaceDerivedFieldSnapshot, type WorkspaceUISnapshot } from "@/lib/workspaceSnapshotRegistry";
import { encodeFloat32Base64, encodeUint8Base64 } from "@/lib/verticalDiagnostics";
import { initPersistedPrefs, withSuppressedPrefsSave } from "@/lib/persistPrefs";
import { markUserStarred, notifyStarPromptMilestone, recordActiveDay } from "@/lib/starPrompt";
import { prepareCleanToolMode } from "@/lib/resetState";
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
			const cam = ps.camera;
			const controls = (cam?.userData as any)?.controls;
			const round5 = (n: number) => Math.round(n * 100000) / 100000;
			const cameraPos: [number, number, number] | undefined =
				cam &&
				Number.isFinite(cam.position.x) &&
				Number.isFinite(cam.position.y) &&
				Number.isFinite(cam.position.z)
					? [round5(cam.position.x), round5(cam.position.y), round5(cam.position.z)]
					: undefined;
			const cameraTarget: [number, number, number] | undefined =
				controls?.target &&
				Number.isFinite(controls.target.x) &&
				Number.isFinite(controls.target.y) &&
				Number.isFinite(controls.target.z)
					? [round5(controls.target.x), round5(controls.target.y), round5(controls.target.z)]
					: undefined;
			const cameraZoom: number | undefined =
				cam && typeof (cam as any).zoom === "number" && Number.isFinite((cam as any).zoom) && (cam as any).zoom > 0
					? round5((cam as any).zoom)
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
			if (
				as.analysisMode &&
				as.analysisArray &&
				as.analysisArray.length > 1 &&
				as.analysisArray.length <= 1_500_000 &&
				as.analysisShape.length >= 2
			) {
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

			const curValScale = gs.valueScales?.[0];
			const customValueScale =
				curValScale && Number.isFinite(curValScale.minVal) && Number.isFinite(curValScale.maxVal) && curValScale.maxVal > curValScale.minVal
					? { minVal: curValScale.minVal, maxVal: curValScale.maxVal }
					: null;

			const payload = {
				filePaths: ps.activeFilePaths,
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
				...(Object.keys(uiState).length > 0 ? { uiState } : {}),
				...(cameraPos ? { cameraPos } : {}),
				...(cameraTarget ? { cameraTarget } : {}),
				...(cameraZoom !== undefined ? { cameraZoom } : {}),
				...(cameraViewPan ? { cameraViewPan } : {}),
			};
			try {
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
						notifyStarPromptMilestone("project_save");
					}
				} else {
					const fname = `${gs.variable || "workspace"}.bzproj`;
					downloadWorkspaceProject(payload, fname);
					showToast(zh ? `已导出工程：${fname}` : `Downloaded project: ${fname}`, "success");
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

				if (proj.filePaths.length > 1) {
					const ok = await loadMultiNativeNetCDF(proj.filePaths);
					if (!ok) {
						const reason = useGlobalStore.getState().status || "";
						const firstFile = proj.filePaths[0].split(/[\\/]/).pop() || proj.filePaths[0];
						showToast(
							zh
								? `打开工程关联的多文件数据集失败（首文件：${firstFile}${reason ? `，${reason}` : ""}）`
								: `Failed to open project multi-file dataset (${firstFile}${reason ? `: ${reason}` : ""})`,
							"warn"
						);
						return;
					}
				} else if (proj.filePaths.length === 1) {
					const ok = await loadNativeNetCDF(proj.filePaths[0]);
					if (!ok) {
						const reason = useGlobalStore.getState().status || "";
						const missingName = proj.filePaths[0].split(/[\\/]/).pop() || proj.filePaths[0];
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

				// Apply ndSlices + Zarr slices + theme/language + pendingProjectRestore inside withSuppressedPrefsSave
				// so opening a .bzproj never pollutes global preferences.json and restores cleanly AFTER useDataFetcher loads.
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
						useLanguageStore.getState().setLanguage(proj.language);
					}
					if (proj.theme === "dark" || proj.theme === "light") {
						window.dispatchEvent(new CustomEvent("pelagic:set-theme", { detail: proj.theme }));
					}
					usePlotStore.getState().setPendingProjectRestore(proj as Record<string, any>);
					useGlobalStore.setState({
						variable: targetVar,
						openVariables: false,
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
				usePlotStore.getState().setPendingProjectRestore(null);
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
			const offP = bridge.onOpenProject((content: string) => { applyProject(content); });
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
						if (!useGlobalStore.getState().plotOn) break;
						prepareCleanToolMode("modal");
						useAnalysisStore.getState().setShowAnalysisPanel(true);
						break;
					}
					case "tool-grid": prepareCleanToolMode("modal"); ps.setShowArrayGrid(true); break;
					case "tool-split": prepareCleanToolMode("modal"); ps.setShowSplitCompare(true); break;
					case "tool-diff": prepareCleanToolMode("modal"); ps.setShowDiffModal(true); break;
					case "tool-vector": { const next = !ps.showVectorOverlay; if (next) prepareCleanToolMode("vector"); ps.setShowVectorOverlay(next); break; }
					case "tool-python": prepareCleanToolMode("modal"); ps.setShowPythonExportModal(true); break;
					case "tool-meta": prepareCleanToolMode("modal"); ps.setShowMetaModal(true); break;
					case "tool-feedback": ps.setShowFeedbackModal(true); break;
					case "tool-shortcuts": ps.setShowShortcutsModal(true); break;
					case "tool-updates": ps.setShowUpdateModal(true); break;
					case "tool-star-clicked": markUserStarred(); break;
					case "tool-about": ps.setShowAboutModal(true); break;
					case "tool-disk-cache": ps.setShowDiskCacheModal(true); break;
					case "export-png": {
						if (!gs.plotOn) break;
						const ex = useImageExportStore.getState();
						ex.EnableExport();
						ex.ExportImg();
						break;
					}
					case "tool-cmd": ps.setShowCommandPalette(!ps.showCommandPalette); break;
					case "tool-ts": prepareCleanToolMode("ocean"); ps.setShowOceanPanel(true); ps.setOceanPanelTab("basins"); break;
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
				loadNativeNetCDF(nativeFile).then(ok => {
					if (!cancelled && ok) {
						useGlobalStore.setState({ openVariables: true });
						useZarrStore.getState().ReFetch();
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

