import { usePlotStore } from "@/stores/PlotStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { createDataTexture } from "@/gpu/textures/TextureMakers";

export interface ExitAnalysisOptions {
  /** Whether to rebuild the GPU main data texture immediately (default: true). */
  rebuildTexture?: boolean;
  /** Optional R3F invalidate callback. */
  invalidate?: () => void;
}

/**
 * Single canonical exit path for ALL derived / analysis overlays:
 * - OceanAnalysisPanel (temporal climatology / anomaly / trend / epoch diff / vertical diagnostics)
 * - DiffModal (two-file A - B / % diff)
 * - AnalysisOptions (WebGPU reductions / convolutions / custom shaders)
 *
 * Atomically restores original valueScales, scalingFactors, colormap, plotType/useOrtho,
 * clears analysisDim/analysisStore/diffMeta/temporalSigMask, and rebuilds the raw texture.
 */
export function exitAnalysisMode(options: ExitAnalysisOptions = {}): void {
  const { rebuildTexture = true, invalidate } = options;

  const p = usePlotStore.getState();
  const a = useAnalysisStore.getState();
  const g = useGlobalStore.getState();
  const cm = useColormapStore.getState();

  const origMeta = p.origFieldMeta;
  const diffMeta = p.diffMeta;

  if (origMeta) {
    useGlobalStore.setState({
      valueScales: [{ minVal: origMeta.minVal, maxVal: origMeta.maxVal }],
      scalingFactors: [origMeta.scaling],
    });
    if (origMeta.flipColormap !== undefined) {
      cm.setFlipColormap(origMeta.flipColormap);
    }
    if (origMeta.colormapName) {
      cm.setColormapName(origMeta.colormapName);
    }
    if (origMeta.plotType) {
      p.setPlotType(origMeta.plotType);
      if (origMeta.useOrtho !== undefined) p.setUseOrtho(origMeta.useOrtho);
    }
  } else if (diffMeta) {
    useGlobalStore.setState({
      valueScales: [{ minVal: diffMeta.origMin, maxVal: diffMeta.origMax }],
      scalingFactors: [diffMeta.origScaling],
    });
    if (diffMeta.origFlipColormap !== undefined) {
      cm.setFlipColormap(diffMeta.origFlipColormap);
    }
    if (diffMeta.origColormapName) {
      cm.setColormapName(diffMeta.origColormapName);
    }
  } else {
    const patch: Partial<ReturnType<typeof useGlobalStore.getState>> = {};
    if (a.valueScalesOrig) {
      const rest = g.valueScales.slice(1);
      patch.valueScales = [a.valueScalesOrig, ...rest];
    }
    if (a.originalScalingFactor !== null) {
      const rest = g.scalingFactors.slice(1);
      patch.scalingFactors = [a.originalScalingFactor, ...rest];
    }
    if (Object.keys(patch).length > 0) {
      useGlobalStore.setState(patch);
    }
  }

  usePlotStore.setState({
    temporalMode: "raw",
    temporalSigMask: null,
    origFieldMeta: null,
    diffMeta: null,
    cScale: 1,
    cOffset: 0,
    zRange: [-1, 1],
    probePinned: false,
    probeInfo: null,
  });

  useAnalysisStore.setState({
    analysisMode: false,
    execute: false,
    executeCustom: false,
    analysisArray: new Uint8Array(1),
    analysisStore: "",
    analysisShape: [],
    analysisDepthRange: null,
    analysisDim: null,
    outputShape: [],
    valueScalesOrig: null,
    originalScalingFactor: null,
    analysisInfo: undefined,
  });

  const curDataShape = useGlobalStore.getState().dataShape;
  useGlobalStore.getState().setIsFlat(curDataShape.filter((v) => v !== 1).length <= 2);

  if (rebuildTexture) {
    createDataTexture();
  }
  invalidate?.();
}
