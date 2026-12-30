import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { useZarrStore } from "@/stores/ZarrStore";
import { safeInvalidate } from "@/lib/safeInvalidate";
import { createDataTexture } from "@/gpu/textures";
import { reproject, resetProjection, unwrapMonotonicLon } from "@/gpu/textures/ProjectionTexture";
import { DEFAULT_NATIVE_CRS, PROJECTION_PRESETS } from "@/data/geo/projectionPresets";
import { IDENTITY_CONVERSION } from "@/lib/unitConversion";
import { getAxisIndices } from "@/hooks/useAxisIndices";
import { consumeSavedSparseSlice } from "@/lib/sparseComposite";
import { getSavedDefaultCentralLon, withSuppressedPrefsSave } from "@/lib/persistPrefs";

/**
 * Fully restores the current plot to its clean initial viewing state while keeping
 * the loaded dataset and active variable intact:
 * - Stops all running temporal computations, active video exports, and playback
 * - Clears surface markers, region box, drawers (via resetNonce), cross-sections, slices & transects
 * - Restores crop bounds (x/y/z/value), rendering & volume settings, basemaps, centralLon & camera
 * - Exits analysis / temporal / dual-file diff / sparse composite overlays & restores original scales/colormap
 * - Resets stepped collapsed dimensions (e.g. merged multi-file time slice) back to frame 0 if moved
 */
export function performFullReset(): void {
  const plot = usePlotStore.getState();
  const analysis = useAnalysisStore.getState();
  const hadDestCRS = Boolean(plot.destCRS);
  const defaultCentralLon = getSavedDefaultCentralLon();
  const diffMeta = plot.diffMeta;
  const origFieldMeta = plot.origFieldMeta;
  const savedAnalysisScales = analysis.valueScalesOrig;
  const savedAnalysisScaling = analysis.originalScalingFactor;
  const wasSparseComposite = plot.sparseViewMode === "composite";
  const savedSparseSlice = wasSparseComposite ? consumeSavedSparseSlice() : null;
  const hadAnalysisOverlay = Boolean(diffMeta) || Boolean(origFieldMeta) || analysis.analysisMode || wasSparseComposite;

  // 1. Immediately halt all running background tasks (temporal compute & video export)
  plot.triggerAbortTemporal();
  const exportStore = useImageExportStore.getState();
  exportStore.requestCancelExport();
  if (exportStore.animate) {
    exportStore.setAnimate(false);
  }

  withSuppressedPrefsSave(() => {
    const restoredPlotType = origFieldMeta?.plotType ?? plot.plotType;
    const restoredUseOrtho = origFieldMeta?.useOrtho ?? plot.useOrtho;

    usePlotStore.setState({
      // Restored view mode (if temporal 2D summary temporarily switched plotType)
      ...(origFieldMeta?.plotType ? { plotType: restoredPlotType } : {}),
      ...(origFieldMeta?.useOrtho !== undefined ? { useOrtho: restoredUseOrtho } : {}),
      // Cross-sections & slices
      showCrossSection: false,
      crossSectionAxis: "y",
      showSliceX: false,
      showSliceY: false,
      showSliceZ: false,
      sliceXPos: 0.5,
      sliceYPos: 0.5,
      sliceZPos: 0.5,
      ...(wasSparseComposite ? { sparseViewMode: "slice" as const } : {}),
      sparseBoost: false,
      // Transect, picking, markers, region box & playback
      transectMode: false,
      transectPoints: [],
      transectReturnView: null,
      selectTS: false,
      selectProfile: false,
      activePickTarget: null,
      boxDrawMode: false,
      surfaceMarkers: [],
      qcOutlierMarkers: [],
      focusLonLat: null,
      customRegionBox: null,
      playbackStatus: null,
      colorIdx: 0,
      animProg: 0,
      playingCollapsedDim: null,
      animate: false,
      rotateFlat: false,
      // Volume, point-cloud, sphere & value clip defaults
      xRange: [-1, 1],
      yRange: [-1, 1],
      zRange: [-1, 1],
      valueRange: [0, 1],
      vShowVolume: true,
      volumeNanVisible: false,
      vOpacityMode: "linear",
      vTransferRange: false,
      vTransferScale: 1,
      quality: 200,
      useRayMarch: false,
      volumeMode: "additive",
      depthInterpMode: "pchip",
      transparency: 0,
      revTransparency: false,
      nanTransparency: 0,
      nanColor: "#EBEAEA",
      pointSize: 0.1,
      scalePoints: false,
      scaleIntensity: 1,
      timeScale: 1,
      sphereResolution: 10,
      interpPixels: false,
      smoothSeam180: true,
      smoothSeamWidthDeg: 2.0,
      // Colorbar stretch, masking, nonlinear scale & deformation
      cScale: 1,
      cOffset: 0,
      maskValue: 0,
      fillValue: undefined,
      colorScale: undefined,
      displacement: 0,
      displaceFaces: false,
      offsetNegatives: true,
      // Modals, probe, ocean panel, isosurface & diff state
      showMetaModal: false,
      showDiffModal: false,
      showOceanPanel: false,
      oceanPanelTab: "basins",
      showArrayGrid: false,
      showSplitCompare: false,
      showPythonExportModal: false,
      showCommandPalette: false,
      profileViewer: { varName: null, active: false },
      probePinned: false,
      probeInfo: null,
      selectedBasinId: 0,
      temporalMode: "raw",
      temporalSigMask: null,
      showSignificanceStippling: true,
      origFieldMeta: null,
      showIsoSurface: false,
      diffMeta: null,
      // Clear unit conversion, crosshair, gizmo drag badge, vectors & export crop
      unitConversion: IDENTITY_CONVERSION,
      hoverCoord: null,
      sliceDragLabel: null,
      showVectorOverlay: false,
      exportBbox: null,
      // Restore spatial focus extent, saved default central meridian, default flat preset & basemaps & trigger camera reset
      lonExtent: [plot.originalExtent[0], plot.originalExtent[1]],
      latExtent: [plot.originalExtent[2], plot.originalExtent[3]],
      centralLon: defaultCentralLon,
      preferredFlatPreset: "eqc",
      showBorders: false,
      showCoastlines: true,
      showLakes: false,
      showRivers: false,
      showOceanBasemap: false,
      showLandBasemap: true,
      volumeBorderPlacement: 'auto',
      discoveredStarId: null,
      borderColor: "#333333",
      restoredWorkspaceUI: null,
      overRideCamera: false,
      resetCamera: !plot.resetCamera,
    });

    // Notify drawers (TimeSeriesDrawer, DepthProfileDrawer, etc.) to wipe local stations/state
    usePlotStore.getState().bumpResetNonce();

    // Always clean up AnalysisStore UI / editor / residual fields (prevents useEditor=true from freezing Canvas)
    // Preserve originalScalingFactor while the dataset remains loaded so future analysis exits restore accurately.
    useAnalysisStore.setState({
      analysisMode: false,
      analysisArray: new Uint8Array(1),
      analysisShape: [],
      analysisDepthRange: null,
      analysisDim: null,
      valueScalesOrig: null,
      showAnalysisPanel: false,
      useEditor: false,
      analysisInfo: { operation: undefined, kernelOp: undefined } as any,
    });

    // Reset discrete contourf bands cleanly without overwriting persisted user preferences
    const cmState = useColormapStore.getState();
    if (cmState.discreteLevels !== 0) {
      cmState.setDiscreteLevels(0);
    }

    // Clear all picked 3D time-series/profile columns, surface dots, and bottom 1D curves
    useGlobalStore.setState({
      timeSeries: {},
      dimCoords: {},
    });

    // Restore original scales/colormap when exiting an analysis, temporal, diff, or sparse composite overlay
    if (hadAnalysisOverlay) {
      const curShape = useGlobalStore.getState().dataShape;
      const restoredShape =
        wasSparseComposite && savedSparseSlice?.shape ? savedSparseSlice.shape : curShape;
      const isEffectivelyFlat =
        restoredShape.length === 2 || (restoredShape.length === 3 && restoredShape.includes(1));

      if (origFieldMeta) {
        useGlobalStore.setState({
          isFlat: isEffectivelyFlat,
          ...(wasSparseComposite && savedSparseSlice?.shape ? { dataShape: restoredShape } : {}),
          valueScales: [{ minVal: origFieldMeta.minVal, maxVal: origFieldMeta.maxVal }],
          scalingFactors: [origFieldMeta.scaling],
        });
        const cm = useColormapStore.getState();
        cm.setFlipColormap(origFieldMeta.flipColormap);
        cm.setColormapName(origFieldMeta.colormapName);
      } else if (diffMeta) {
        useGlobalStore.setState({
          isFlat: isEffectivelyFlat,
          ...(wasSparseComposite && savedSparseSlice?.shape ? { dataShape: restoredShape } : {}),
          valueScales: [{ minVal: diffMeta.origMin, maxVal: diffMeta.origMax }],
          scalingFactors: [diffMeta.origScaling],
        });
        if (diffMeta.origColormapName) {
          const cm = useColormapStore.getState();
          cm.setFlipColormap(Boolean(diffMeta.origFlipColormap));
          cm.setColormapName(diffMeta.origColormapName);
        }
      } else if (wasSparseComposite && savedSparseSlice) {
        useGlobalStore.setState({
          isFlat: isEffectivelyFlat,
          dataShape: restoredShape,
          ...(savedSparseSlice.scales ? { valueScales: savedSparseSlice.scales } : {}),
        });
      } else {
        // Exiting GPU Analysis.ts: restore original value scales, scaling factor, and true isFlat
        useGlobalStore.setState({
          isFlat: isEffectivelyFlat,
          ...(savedAnalysisScales ? { valueScales: [savedAnalysisScales] } : {}),
          ...(savedAnalysisScaling !== null ? { scalingFactors: [savedAnalysisScaling ?? 0] } : {}),
        });
      }
    }

    // Reset stepped collapsed slices (e.g. 4D / multi-file time step > 0) back to frame 0
    const zarr = useZarrStore.getState();
    const gNow = useGlobalStore.getState();
    let collapsedSliceReset = false;
    if (Array.isArray(zarr.ndSlices) && zarr.ndSlices.length > 0) {
      const meta = (gNow.zMeta as any[] | undefined)?.find((m) => m?.name === gNow.variable);
      const fullShape: number[] = Array.isArray(meta?.shape) ? meta.shape : [];
      const rank = Math.max(fullShape.length, gNow.dimNames.length, zarr.ndSlices.length);
      const mapped = [zarr.axisMapping.x, zarr.axisMapping.y, zarr.axisMapping.z].map((v) =>
        Number.isInteger(v) && v >= 0 && v < rank ? v : -1
      );
      const free = Array.from({ length: rank }, (_, i) => rank - 1 - i).filter(
        (i) => !mapped.includes(i)
      );
      const active = mapped.map((m) => (m >= 0 ? m : free.shift() ?? -1));
      const nextSlices: [number, number][] = zarr.ndSlices.map((sl, d) => {
        const isCollapsed = !active.includes(d);
        if (isCollapsed) {
          if (Array.isArray(sl)) {
            const start = sl[0] ?? 0;
            const end = sl[1] ?? start + 1;
            if (end - start === 1 && start !== 0) {
              collapsedSliceReset = true;
              return [0, 1];
            }
            return [start, end];
          }
          if (typeof sl === "number") {
            if (sl !== 0) collapsedSliceReset = true;
            return [0, 1];
          }
        }
        return Array.isArray(sl) ? [sl[0], sl[1]] : [0, fullShape[d] ?? 1];
      });
      if (collapsedSliceReset) {
        zarr.setNdSlices(nextSlices);
        zarr.triggerSilentReFetch();
      }
    }

    if (hadAnalysisOverlay && !collapsedSliceReset) {
      try {
        createDataTexture();
      } catch {
        // Ignore if dataset is not currently loaded
      }
    }

    if (restoredPlotType === "flat" || hadDestCRS) {
      try {
        const g = useGlobalStore.getState();
        const { xIdx } = getAxisIndices();
        const xArr = g.dimArrays[xIdx];
        let lonSpan = 0;
        if (xArr && xArr.length >= 2) {
          const { unwrapped } = unwrapMonotonicLon(xArr);
          lonSpan = Math.abs(unwrapped[unwrapped.length - 1] - unwrapped[0]);
        }
        const isGlobalGeo =
          g.borderCompatible && Boolean(xArr && xArr.length >= 2) && (plot.is360Deg || lonSpan >= 345);
        if (restoredPlotType === "flat" && isGlobalGeo) {
          const eqcPreset = PROJECTION_PRESETS.find((pr) => pr.id === "eqc");
          const projStr = eqcPreset
            ? eqcPreset.buildProj(defaultCentralLon)
            : `+proj=eqc +lon_0=${defaultCentralLon} +datum=WGS84 +units=m +no_defs`;
          usePlotStore.setState({
            nativeCRS: DEFAULT_NATIVE_CRS,
            destCRS: projStr,
          });
          reproject(540);
        } else if (hadDestCRS) {
          resetProjection();
        }
      } catch {
        // Ignore if projection reset isn't applicable
      }
    }
  });

  safeInvalidate();
}

export type ToolModeTarget = "series" | "profile" | "section" | "ocean" | "vector" | "modal";

/**
 * Cleanly dismisses competing panels, slice planes, picking modes, and modals
 * before activating a tool so the canvas stays uncluttered and single-focus.
 */
export function prepareCleanToolMode(target: ToolModeTarget): void {
  const plot = usePlotStore.getState();

  const baseCleanup: Record<string, any> = {
    showCommandPalette: false,
    showArrayGrid: false,
    showSplitCompare: false,
    showPythonExportModal: false,
    showMetaModal: false,
    showDiffModal: false,
    hoverCoord: null,
    sliceDragLabel: null,
    probePinned: false,
    animate: false,
    rotateFlat: false,
  };

  if (target !== "ocean") {
    baseCleanup.showOceanPanel = false;
    baseCleanup.boxDrawMode = false;
  }
  if (target !== "section") {
    baseCleanup.showCrossSection = false;
    baseCleanup.showSliceX = false;
    baseCleanup.showSliceY = false;
    baseCleanup.showSliceZ = false;
    baseCleanup.transectMode = false;
    baseCleanup.transectReturnView = null;
  }
  // Allow Time Series & Depth Profile drawers to remain open simultaneously on 4D / multi-file datasets;
  // only dismiss them when switching to a competing full-focus tool (section / ocean / vector / modal).
  if (target !== "series" && target !== "profile") {
    baseCleanup.selectTS = false;
    baseCleanup.selectProfile = false;
    baseCleanup.activePickTarget = null;
  }
  if (target !== "vector") {
    baseCleanup.showVectorOverlay = false;
  }

  if (target === "series" || target === "profile") {
    baseCleanup.transectPoints = [];
    baseCleanup.transectMode = false;
  } else if (target === "section") {
    // Clear old picked vertical tubes so the 3D volume cross-section stays crisp
    useGlobalStore.setState({ timeSeries: {}, dimCoords: {} });
  }

  if (target !== "modal") {
    useAnalysisStore.getState().setShowAnalysisPanel(false);
  }
  usePlotStore.setState(baseCleanup);
  safeInvalidate();
}
