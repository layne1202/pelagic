import { useRef, useState, useMemo, useEffect, useCallback } from 'react';
import { useGlobalStore } from '@/stores/GlobalStore';
import { useColormapStore } from '@/stores/ColormapStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useZarrStore } from '@/stores/ZarrStore';
import { useShallow } from 'zustand/shallow';
import { useValueScales } from '@/hooks';
import { Num2String, getDisplayUnitOpts } from './colorbarUtils';
import { linspace, GetCurrentArray } from '@/lib/helpers';
import { isCurrentArrayFresh, ensureFreshCurrentArray } from '@/data/zarr/GetArray';
import { computePercentiles } from '@/lib/transect';
import { RxReset } from 'react-icons/rx';
import { compileShaderExpression, transformedRange } from '@/lib/shaderToJs';
import { useLanguageStore } from '@/lib/i18n';
import { applyDisplayUnitConversion, inverseDisplayUnitConversion } from '@/lib/unitConversion';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';

/**
 * Compute GPU shader `cScale` and `cOffset` that map `[targetMin, targetMax]` onto `[0, 1]`
 * given raw dataset bounds `[origMin, origMax]`. Values outside `[targetMin, targetMax]`
 * saturate cleanly to endpoint colors `[0, 0.995]` without being hidden by value cropping.
 */
export function computeColorScaleOffsetForRange(
  origMin: number,
  origMax: number,
  targetMin: number,
  targetMax: number
): { cScale: number; cOffset: number } | null {
  const origSpan = origMax - origMin;
  const targetSpan = targetMax - targetMin;
  if (
    !Number.isFinite(origMin) ||
    !Number.isFinite(origMax) ||
    !Number.isFinite(targetMin) ||
    !Number.isFinite(targetMax) ||
    !Number.isFinite(origSpan) ||
    !Number.isFinite(targetSpan) ||
    origSpan <= 0 ||
    targetSpan <= 0
  ) {
    return null;
  }
  const cScale = origSpan / targetSpan;
  const rawOffset = -(targetMin - origMin) / targetSpan;
  if (!Number.isFinite(cScale) || !Number.isFinite(rawOffset)) return null;
  const cOffset = Object.is(rawOffset, -0) || rawOffset === 0 ? 0 : rawOffset;
  return { cScale, cOffset };
}

/**
 * Inverse of `computeColorScaleOffsetForRange`: recover the active raw colorbar range `[min, max]`
 * from dataset bounds `[origMin, origMax]` and current `(cScale, cOffset)`.
 */
export function colorScaleOffsetToRange(
  origMin: number,
  origMax: number,
  cScale: number,
  cOffset: number
): { min: number; max: number } {
  const origSpan = origMax - origMin;
  if (
    !Number.isFinite(origMin) ||
    !Number.isFinite(origMax) ||
    !Number.isFinite(origSpan) ||
    origSpan <= 0 ||
    !Number.isFinite(cScale) ||
    cScale <= 0 ||
    !Number.isFinite(cOffset)
  ) {
    return { min: origMin, max: origMax };
  }
  const span = origSpan / cScale;
  const min = origMin - cOffset * span;
  const max = min + span;
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    return { min: origMin, max: origMax };
  }
  return { min, max };
}

interface ColorbarRangeEditorProps {
  displayUnit?: string;
  onApplied?: () => void;
}

export const ColorbarRangeEditor = ({ displayUnit, onApplied }: ColorbarRangeEditorProps) => {
  const zh = useLanguageStore((s) => s.language === 'zh');
  const scalingFactors = useGlobalStore((s) => s.scalingFactors);
  const { cScale, cOffset, colorScale, unitConversion, temporalMode, diffMeta } = usePlotStore(
    useShallow((s) => ({
      cScale: s.cScale,
      cOffset: s.cOffset,
      colorScale: s.colorScale,
      unitConversion: s.unitConversion,
      temporalMode: s.temporalMode,
      diffMeta: s.diffMeta,
    }))
  );
  const { analysisMode, operation, kernelOp } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      operation: s.analysisInfo?.operation,
      kernelOp: s.analysisInfo?.kernelOp,
    }))
  );
  const activeAnalysisOp = analysisMode
    ? operation === 'Convolution'
      ? kernelOp
      : operation
    : undefined;
  const valueScales = useValueScales();
  const origMin = valueScales.minVal;
  const origMax = valueScales.maxVal;
  const scaleFactor = Math.pow(10, scalingFactors[0] ?? 0);
  const unitOpts = useMemo(
    () => getDisplayUnitOpts(temporalMode, diffMeta?.op, activeAnalysisOp),
    [temporalMode, diffMeta?.op, activeAnalysisOp]
  );

  const toDisp = useCallback(
    (rawVal: number) => applyDisplayUnitConversion(rawVal * scaleFactor, unitConversion, unitOpts),
    [scaleFactor, unitConversion, unitOpts]
  );
  const fromDisp = useCallback(
    (dispVal: number) => inverseDisplayUnitConversion(dispVal, unitConversion, unitOpts) / scaleFactor,
    [scaleFactor, unitConversion, unitOpts]
  );

  const { min: activeMin, max: activeMax } = useMemo(
    () => colorScaleOffsetToRange(origMin, origMax, cScale, cOffset),
    [origMin, origMax, cScale, cOffset]
  );
  const formattedMin = Num2String(toDisp(activeMin));
  const formattedMax = Num2String(toDisp(activeMax));
  const dataMinLabel = Num2String(toDisp(origMin));
  const dataMaxLabel = Num2String(toDisp(origMax));
  const isModified = Math.abs(cScale - 1) > 1e-4 || Math.abs(cOffset) > 1e-4 || Boolean(colorScale);

  const [minDraft, setMinDraft] = useState(formattedMin);
  const [maxDraft, setMaxDraft] = useState(formattedMax);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setMinDraft(formattedMin);
    setMaxDraft(formattedMax);
    setErrorMsg(null);
  }, [formattedMin, formattedMax]);

  const handleApply = () => {
    const tMin = minDraft.trim();
    const tMax = maxDraft.trim();
    if (tMin === '' || tMax === '') {
      setErrorMsg(zh ? '请输入有效的最小值与最大值' : 'Enter valid Min and Max values');
      return;
    }
    const dispMin = Number(tMin);
    const dispMax = Number(tMax);
    if (!Number.isFinite(dispMin) || !Number.isFinite(dispMax)) {
      setErrorMsg(zh ? '请输入有效数字' : 'Enter valid numeric values');
      return;
    }
    const rawMin = fromDisp(dispMin);
    const rawMax = fromDisp(dispMax);
    if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax) || rawMax <= rawMin) {
      setErrorMsg(zh ? '最小值必须严格小于最大值' : 'Min must be strictly less than Max');
      return;
    }
    const next = computeColorScaleOffsetForRange(origMin, origMax, rawMin, rawMax);
    if (!next) {
      setErrorMsg(zh ? '当前数据范围无效，无法拉伸色标' : 'Cannot rescale degenerate data range');
      return;
    }
    setErrorMsg(null);
    usePlotStore.setState({ cScale: next.cScale, cOffset: next.cOffset });
    onApplied?.();
  };

  const handleReset = () => {
    setErrorMsg(null);
    usePlotStore.setState({ cScale: 1, cOffset: 0, colorScale: undefined });
    useGlobalStore.setState({ transferFunc: compileShaderExpression(undefined) });
    onApplied?.();
  };

  return (
    <div className="space-y-2 text-[11px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-xs flex items-center gap-1.5">
          <span>{zh ? '色标范围' : 'Colorbar Range'}</span>
          {displayUnit && (
            <span className="text-[10.5px] font-normal text-muted-foreground">[{displayUnit}]</span>
          )}
        </span>
        {isModified && (
          <span className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30">
            {zh ? '已自定义' : 'Custom'}
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-1 min-w-0">
          <span className="text-[10.5px] text-muted-foreground leading-none">
            {zh ? '最小值 (Min)' : 'Min'}
          </span>
          <input
            type="text"
            inputMode="decimal"
            data-testid="colorbar-range-min-input"
            aria-label={zh ? '色标最小值' : 'Colorbar minimum'}
            value={minDraft}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => {
              setMinDraft(e.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                handleApply();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setMinDraft(formattedMin);
                setMaxDraft(formattedMax);
                setErrorMsg(null);
                onApplied?.();
              }
            }}
            className="h-7 w-full rounded-md border border-input bg-background px-2 font-mono text-[11.5px] tabular-nums text-foreground outline-none focus:border-sky-400 focus:ring-1 focus:ring-sky-400/50 transition-colors"
          />
        </label>
        <label className="flex flex-col gap-1 min-w-0">
          <span className="text-[10.5px] text-muted-foreground leading-none">
            {zh ? '最大值 (Max)' : 'Max'}
          </span>
          <input
            type="text"
            inputMode="decimal"
            data-testid="colorbar-range-max-input"
            aria-label={zh ? '色标最大值' : 'Colorbar maximum'}
            value={maxDraft}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => {
              setMaxDraft(e.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                handleApply();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setMinDraft(formattedMin);
                setMaxDraft(formattedMax);
                setErrorMsg(null);
                onApplied?.();
              }
            }}
            className="h-7 w-full rounded-md border border-input bg-background px-2 font-mono text-[11.5px] tabular-nums text-foreground outline-none focus:border-sky-400 focus:ring-1 focus:ring-sky-400/50 transition-colors"
          />
        </label>
      </div>

      <div className="text-[10px] text-muted-foreground font-mono tabular-nums">
        {zh
          ? `数据全范围：${dataMinLabel} ~ ${dataMaxLabel}`
          : `Data range: ${dataMinLabel} – ${dataMaxLabel}`}
      </div>

      <div className="rounded-md bg-muted/50 border border-border/60 px-2 py-1 text-[10px] leading-snug text-muted-foreground">
        {zh
          ? '超出范围的值将以色标两端颜色饱和显示'
          : 'Values outside [Min, Max] clamp to endpoint colors'}
      </div>

      {errorMsg && (
        <p className="text-[10.5px] text-rose-600 dark:text-rose-400 leading-snug" role="alert">
          {errorMsg}
        </p>
      )}

      <div className="flex items-center gap-1.5 pt-0.5">
        <button
          type="button"
          data-testid="colorbar-range-apply"
          onClick={handleApply}
          className="flex-1 h-7 rounded-md bg-primary text-primary-foreground hover:bg-primary/90 text-[11px] font-medium cursor-pointer transition-colors"
        >
          {zh ? '应用' : 'Apply'}
        </button>
        <button
          type="button"
          data-testid="colorbar-range-reset"
          onClick={handleReset}
          className="inline-flex items-center justify-center gap-1 h-7 px-2.5 rounded-md border border-border bg-secondary/70 hover:bg-accent text-secondary-foreground text-[11px] font-medium cursor-pointer transition-colors"
        >
          <RxReset size={11} />
          <span>{zh ? '重置范围' : 'Reset'}</span>
        </button>
      </div>
    </div>
  );
};

interface UCBProps {
  width: number;
  height: number;
  tickCount: number;
  displayUnit?: string;
}

export const UnivariateColorbar = ({ width, height, tickCount, displayUnit }: UCBProps) => {
  const zh = useLanguageStore((s) => s.language === 'zh');
  const { scalingFactors, transferFunc } = useGlobalStore(
    useShallow((s) => ({
      scalingFactors: s.scalingFactors,
      transferFunc: s.transferFunc,
    }))
  );
  const { analysisMode, analysisArray, operation, kernelOp } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      analysisArray: s.analysisArray,
      operation: s.analysisInfo?.operation,
      kernelOp: s.analysisInfo?.kernelOp,
    }))
  );
  const activeAnalysisOp = analysisMode
    ? operation === 'Convolution'
      ? kernelOp
      : operation
    : undefined;
  const { colormap, extendArrows, discreteLevels } = useColormapStore(
    useShallow((s) => ({ colormap: s.colormap, extendArrows: s.extendArrows, discreteLevels: s.discreteLevels }))
  );
  const { cScale, cOffset, colorScale, unitConversion, temporalMode, diffMeta } = usePlotStore(
    useShallow((s) => ({
      cScale: s.cScale,
      cOffset: s.cOffset,
      colorScale: s.colorScale,
      unitConversion: s.unitConversion,
      temporalMode: s.temporalMode,
      diffMeta: s.diffMeta,
    }))
  );
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const valueScales = useValueScales();
  const origMin = valueScales.minVal;
  const origMax = valueScales.maxVal;
  const scaleFactor = Math.pow(10, scalingFactors[0] ?? 0);
  const unitOpts = useMemo(
    () => getDisplayUnitOpts(temporalMode, diffMeta?.op, activeAnalysisOp),
    [temporalMode, diffMeta?.op, activeAnalysisOp]
  );

  const toDisp = useCallback(
    (rawVal: number) => applyDisplayUnitConversion(rawVal * scaleFactor, unitConversion, unitOpts),
    [scaleFactor, unitConversion, unitOpts]
  );
  const fromDisp = useCallback(
    (dispVal: number) => inverseDisplayUnitConversion(dispVal, unitConversion, unitOpts) / scaleFactor,
    [scaleFactor, unitConversion, unitOpts]
  );

  // Derive active raw colorbar bounds directly from PlotStore (cScale, cOffset) so external
  // updates (Value Crop Fit Colorbar, performFullReset, DiffModal, .bzproj restore) reflect
  // immediately with zero lag, zero stale refs, and zero ping-pong oscillation.
  const { min: activeMin, max: activeMax } = useMemo(
    () => colorScaleOffsetToRange(origMin, origMax, cScale, cOffset),
    [origMin, origMax, cScale, cOffset]
  );
  const formattedMin = Num2String(toDisp(activeMin));
  const formattedMax = Num2String(toDisp(activeMax));

  const applyRange = useCallback(
    (minVal: number, maxVal: number) => {
      const next = computeColorScaleOffsetForRange(origMin, origMax, minVal, maxVal);
      if (!next) return;
      const cur = usePlotStore.getState();
      if (
        Math.abs(cur.cScale - next.cScale) > 1e-10 ||
        Math.abs(cur.cOffset - next.cOffset) > 1e-10
      ) {
        usePlotStore.setState({ cScale: next.cScale, cOffset: next.cOffset });
      }
    },
    [origMin, origMax]
  );

  // ---- Inline Click-to-Edit Endpoint State ---- //
  const inlineInputRef = useRef<HTMLInputElement | null>(null);
  const [editingBound, setEditingBound] = useState<'min' | 'max' | null>(null);
  const [inlineDraft, setInlineDraft] = useState<string>('');
  const inlineHandledRef = useRef(false);
  const [rangePopoverOpen, setRangePopoverOpen] = useState(false);

  const startInlineEdit = (bound: 'min' | 'max') => {
    inlineHandledRef.current = false;
    setEditingBound(bound);
    setInlineDraft(bound === 'min' ? formattedMin : formattedMax);
  };

  useEffect(() => {
    if (editingBound && inlineInputRef.current) {
      inlineInputRef.current.focus();
      inlineInputRef.current.select();
    }
  }, [editingBound]);

  const commitInlineEdit = (bound: 'min' | 'max', rawText: string) => {
    if (inlineHandledRef.current) return;
    inlineHandledRef.current = true;
    setEditingBound(null);
    const trimmed = rawText.trim();
    if (trimmed === '') return;
    const parsedDisp = Number(trimmed);
    if (!Number.isFinite(parsedDisp)) return;
    const parsedRaw = fromDisp(parsedDisp);
    if (!Number.isFinite(parsedRaw)) return;
    if (bound === 'min') {
      if (parsedRaw < activeMax) applyRange(parsedRaw, activeMax);
    } else {
      if (parsedRaw > activeMin) applyRange(activeMin, parsedRaw);
    }
  };

  const cancelInlineEdit = () => {
    inlineHandledRef.current = true;
    setEditingBound(null);
  };

  // ---- Horizontal Canvas Drag Shifting ---- //
  const dragStateRef = useRef<{
    active: boolean;
    startX: number;
    startMin: number;
    startMax: number;
    origMin: number;
    origMax: number;
  }>({ active: false, startX: 0, startMin: origMin, startMax: origMax, origMin, origMax });

  const handlePointerMove = useCallback((e: PointerEvent) => {
    const st = dragStateRef.current;
    if (!st.active) return;
    if (e.buttons === 0) {
      st.active = false;
      document.removeEventListener('pointermove', handlePointerMove);
      return;
    }
    const origSpan = st.origMax - st.origMin;
    if (!Number.isFinite(origSpan) || origSpan <= 0) return;
    const deltaX = st.startX - e.clientX;
    const shift = origSpan * (deltaX / 100);
    const next = computeColorScaleOffsetForRange(
      st.origMin,
      st.origMax,
      st.startMin + shift,
      st.startMax + shift
    );
    if (next) {
      usePlotStore.setState({ cScale: next.cScale, cOffset: next.cOffset });
    }
  }, []);

  const handlePointerUp = useCallback(() => {
    dragStateRef.current.active = false;
    document.removeEventListener('pointermove', handlePointerMove);
    document.removeEventListener('pointerup', handlePointerUp);
    document.removeEventListener('pointercancel', handlePointerUp);
  }, [handlePointerMove]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    dragStateRef.current = {
      active: true,
      startX: e.clientX,
      startMin: activeMin,
      startMax: activeMax,
      origMin,
      origMax,
    };
    document.addEventListener('pointermove', handlePointerMove);
    document.addEventListener('pointerup', handlePointerUp);
    document.addEventListener('pointercancel', handlePointerUp);
  };

  useEffect(() => {
    return () => {
      document.removeEventListener('pointermove', handlePointerMove);
      document.removeEventListener('pointerup', handlePointerUp);
      document.removeEventListener('pointercancel', handlePointerUp);
    };
  }, [handlePointerMove, handlePointerUp]);

  // Only rescale when user actively changes transferFunc (never clobber restored cScale/cOffset on mount)
  const prevTransferFuncRef = useRef(transferFunc);
  useEffect(() => {
    if (transferFunc === prevTransferFuncRef.current) return;
    prevTransferFuncRef.current = transferFunc;
    if (!transferFunc) return;
    const trans = transformedRange(transferFunc, origMin, origMax);
    if (!trans) return;
    applyRange(trans.minVal, trans.maxVal);
  }, [transferFunc, origMin, origMax, applyRange]);

  const colors = useMemo(() => {
    const sourceData = colormap?.source?.data;
    if (!sourceData || !sourceData.data) return [];
    const out: string[] = [];
    const data = sourceData.data;
    for (let i = 0; i < data.length / 4; i++) {
      const idx = i * 4;
      out.push(`rgba(${data[idx]}, ${data[idx + 1]}, ${data[idx + 2]}, ${data[idx + 3]})`);
    }
    return out;
  }, [colormap]);

  const [locs, vals] = useMemo(() => {
    return [linspace(0, 100, tickCount), linspace(activeMin, activeMax, tickCount)];
  }, [tickCount, activeMin, activeMax]);

  useEffect(() => {
    if (!canvasRef.current || colors.length === 0) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    const levels = Math.floor(discreteLevels || 0);
    if (levels >= 2) {
      // Render pixel-sharp discrete Contourf bands with subtle divider lines
      const bandW = width / levels;
      const validLen = Math.max(1, colors.length - 1);
      for (let b = 0; b < levels; b++) {
        const ci = Math.min(validLen - 1, Math.round((b / Math.max(1, levels - 1)) * (validLen - 1)));
        ctx.fillStyle = colors[ci];
        ctx.fillRect(Math.floor(b * bandW), 0, Math.ceil(bandW) + 1, height);
        if (b > 0) {
          ctx.fillStyle = 'rgba(0,0,0,0.22)';
          ctx.fillRect(Math.floor(b * bandW), 0, 1, height);
        }
      }
      return;
    }
    const sliceWidth = width / 256;
    colors.forEach((color, index) => {
      ctx.fillStyle = color;
      ctx.fillRect(index * sliceWidth, 0, Math.ceil(sliceWidth) + 1, height);
    });
  }, [colors, height, width, discreteLevels]);

  const autoScaleSeqRef = useRef(0);

  const getActiveRawSync = (): ArrayLike<number> | null => {
    if (analysisMode) return analysisArray ?? null;
    const g1 = useGlobalStore.getState().gear1ActivePlane;
    if (g1?.data && g1.data.length > 0) {
      const sfPow = Math.pow(10, scalingFactors[0] ?? 0);
      if (sfPow === 1 || !Number.isFinite(sfPow) || sfPow === 0) return g1.data;
      const invSf = 1 / sfPow;
      const scaled = new Float32Array(g1.data.length);
      for (let i = 0; i < g1.data.length; i++) scaled[i] = g1.data[i] * invSf;
      return scaled;
    }
    const gs = useGlobalStore.getState();
    const zs = useZarrStore.getState();
    const isStaticMemoryCache =
      !gs.volumeFastFrameActive &&
      !gs.gear1ActivePlane &&
      !zs.cachedSliceSignature &&
      !zs.ncModule &&
      !zs.useNC &&
      Boolean(GetCurrentArray()?.length);
    if (isCurrentArrayFresh() || isStaticMemoryCache) {
      return GetCurrentArray() ?? null;
    }
    return null;
  };

  const withFreshActiveRaw = (fn: (raw: ArrayLike<number> | null) => void) => {
    const seq = ++autoScaleSeqRef.current;
    const syncRaw = getActiveRawSync();
    if (syncRaw && syncRaw.length > 0) {
      fn(syncRaw);
      return;
    }
    if (analysisMode) {
      fn(null);
      return;
    }
    const varAtStart = useGlobalStore.getState().variable;
    void (async () => {
      try {
        const hydrated = (await ensureFreshCurrentArray()) as unknown;
        if (seq !== autoScaleSeqRef.current) return;
        if (useGlobalStore.getState().variable !== varAtStart) return;
        const raw =
          hydrated &&
          typeof (hydrated as ArrayLike<number>).length === 'number' &&
          (hydrated as ArrayLike<number>).length > 0
            ? (hydrated as ArrayLike<number>)
            : isCurrentArrayFresh()
              ? GetCurrentArray()
              : null;
        fn(raw ?? null);
      } catch {
        if (seq !== autoScaleSeqRef.current) return;
        fn(isCurrentArrayFresh() ? (GetCurrentArray() ?? null) : null);
      }
    })();
  };

  const handleZeroSym = () => {
    // Symmetrize around physical 0 in DISPLAY units (so K -> °C centers on 0 °C, not 0 K)
    const centerRaw = fromDisp(0);
    const safeCenter = Number.isFinite(centerRaw) ? centerRaw : 0;
    withFreshActiveRaw((raw) => {
      let maxHalf = Math.max(Math.abs(origMin - safeCenter), Math.abs(origMax - safeCenter));
      if (raw && raw.length > 0) {
        const p = computePercentiles(raw, 0.01, 0.99);
        if (p) maxHalf = Math.max(Math.abs(p[0] - safeCenter), Math.abs(p[1] - safeCenter));
      }
      if (!Number.isFinite(maxHalf) || maxHalf <= 0) return;
      applyRange(safeCenter - maxHalf, safeCenter + maxHalf);
    });
  };

  const handlePercentileClip = () => {
    withFreshActiveRaw((raw) => {
      if (!raw || raw.length === 0) return;
      const p = computePercentiles(raw, 0.02, 0.98);
      if (!p) return;
      applyRange(p[0], p[1]);
    });
  };

  const handleReset = () => {
    const identityFn = compileShaderExpression(undefined);
    prevTransferFuncRef.current = identityFn;
    usePlotStore.setState({ cScale: 1, cOffset: 0, colorScale: undefined });
    useGlobalStore.setState({ transferFunc: identityFn });
  };

  const isModified = Math.abs(cScale - 1) > 1e-4 || Math.abs(cOffset) > 1e-4 || Boolean(colorScale);

  return (
    <>
      {editingBound === 'min' ? (
        <input
          ref={inlineInputRef}
          type="text"
          inputMode="decimal"
          data-testid="colorbar-min-input"
          aria-label={zh ? '输入色标下限' : 'Enter colorbar minimum'}
          className="text-[13px] font-semibold font-mono tabular-nums bg-popover/95 text-popover-foreground no-spinner border border-sky-400/80 ring-2 ring-sky-400/25 focus:outline-none rounded-md px-1.5 py-0 shadow-sm transition-colors"
          style={{
            left: '0%',
            top: '100%',
            position: 'absolute',
            width: `${Math.max(inlineDraft.length * 8.5 + 22, 60)}px`,
            transform: 'translateX(-50%)',
            textAlign: 'center',
            zIndex: 10,
          }}
          value={inlineDraft}
          onChange={(e) => setInlineDraft(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              commitInlineEdit('min', inlineDraft);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              cancelInlineEdit();
            }
          }}
          onBlur={() => commitInlineEdit('min', inlineDraft)}
        />
      ) : (
        <button
          type="button"
          data-testid="colorbar-min-tick"
          aria-label={zh ? '自定义色标下限' : 'Set custom colorbar minimum'}
          className="text-[13px] font-semibold font-mono tabular-nums bg-transparent border border-transparent border-b-dashed border-b-muted-foreground/45 hover:border-border/70 hover:bg-accent/70 focus:outline-none focus:ring-1 focus:ring-sky-400/70 rounded-md px-1.5 py-0 transition-colors cursor-text whitespace-nowrap"
          style={{
            left: '0%',
            top: '100%',
            position: 'absolute',
            transform: 'translateX(-50%)',
          }}
          onClick={() => startInlineEdit('min')}
          title={
            zh
              ? '点击自定义色标下限（超出范围以端色饱和显示）'
              : 'Click to set custom min (out-of-range values saturate to end color)'
          }
        >
          {formattedMin}
        </button>
      )}

      {Array.from({ length: tickCount }).map((_val, idx) => {
        if (idx === 0 || idx === tickCount - 1) return null;
        return (
          <p
            key={idx}
            data-testid={`colorbar-mid-tick-${idx}`}
            style={{
              left: `${locs[idx]}%`,
              top: '100%',
              position: 'absolute',
              transform: 'translateX(-50%)',
            }}
          >
            {Num2String(toDisp(vals[idx]))}
          </p>
        );
      })}

      {editingBound === 'max' ? (
        <input
          ref={inlineInputRef}
          type="text"
          inputMode="decimal"
          data-testid="colorbar-max-input"
          aria-label={zh ? '输入色标上限' : 'Enter colorbar maximum'}
          className="text-[13px] font-semibold font-mono tabular-nums bg-popover/95 text-popover-foreground no-spinner border border-sky-400/80 ring-2 ring-sky-400/25 focus:outline-none rounded-md px-1.5 py-0 shadow-sm transition-colors"
          style={{
            left: '100%',
            top: '100%',
            position: 'absolute',
            width: `${Math.max(inlineDraft.length * 8.5 + 22, 60)}px`,
            transform: 'translateX(-50%)',
            textAlign: 'center',
            zIndex: 10,
          }}
          value={inlineDraft}
          onChange={(e) => setInlineDraft(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              commitInlineEdit('max', inlineDraft);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              cancelInlineEdit();
            }
          }}
          onBlur={() => commitInlineEdit('max', inlineDraft)}
        />
      ) : (
        <button
          type="button"
          data-testid="colorbar-max-tick"
          aria-label={zh ? '自定义色标上限' : 'Set custom colorbar maximum'}
          className="text-[13px] font-semibold font-mono tabular-nums bg-transparent border border-transparent border-b-dashed border-b-muted-foreground/45 hover:border-border/70 hover:bg-accent/70 focus:outline-none focus:ring-1 focus:ring-sky-400/70 rounded-md px-1.5 py-0 transition-colors cursor-text whitespace-nowrap"
          style={{
            left: '100%',
            top: '100%',
            position: 'absolute',
            transform: 'translateX(-50%)',
          }}
          onClick={() => startInlineEdit('max')}
          title={
            zh
              ? '点击自定义色标上限（超出范围以端色饱和显示）'
              : 'Click to set custom max (out-of-range values saturate to end color)'
          }
        >
          {formattedMax}
        </button>
      )}

      <canvas
        className="cursor-[ew-resize]"
        id="colorbar-canvas"
        ref={canvasRef}
        width={width}
        height={height}
        onPointerDown={handlePointerDown}
        title={zh ? '左右拖拽平移色标范围' : 'Drag horizontally to shift colorbar range'}
      />
      {extendArrows && colors.length > 1 && (
        <>
          <svg
            width={10}
            height={height}
            viewBox={`0 0 10 ${height}`}
            style={{ position: 'absolute', left: -10, top: 0, pointerEvents: 'none' }}
          >
            <polygon points={`10,0 0,${height / 2} 10,${height}`} fill={colors[0]} />
          </svg>
          <svg
            width={10}
            height={height}
            viewBox={`0 0 10 ${height}`}
            style={{ position: 'absolute', right: -10, top: 0, pointerEvents: 'none' }}
          >
            <polygon points={`0,0 10,${height / 2} 0,${height}`} fill={colors[colors.length - 2] ?? colors[colors.length - 1]} />
          </svg>
        </>
      )}

      {/* Quick scientific scaling pills (native glass, light/dark adaptive) */}
      <div
        className="flex items-center gap-1"
        style={{
          position: 'absolute',
          left: 0,
          bottom: '112%',
        }}
      >
        <button
          type="button"
          className="px-1.5 py-[3px] text-[10px] font-medium leading-none rounded-md bg-popover/75 hover:bg-accent text-popover-foreground/85 hover:text-popover-foreground border border-border/70 backdrop-blur-md cursor-pointer transition-all active:scale-95 tabular-nums"
          onClick={handleZeroSym}
          title={zh ? '以 0 为中心对称色标范围 [-max, +max]' : 'Zero-symmetric colorbar [-max, +max]'}
        >
          ±0
        </button>
        <button
          type="button"
          className="px-1.5 py-[3px] text-[10px] font-medium leading-none rounded-md bg-popover/80 hover:bg-accent text-popover-foreground border border-border/80 backdrop-blur-md shadow-xs cursor-pointer transition-all active:scale-95 tabular-nums"
          onClick={handlePercentileClip}
          title={zh ? '按 P2–P98 分位数自动裁剪异常极值' : 'Auto-clip outliers to P2–P98'}
        >
          P2–98
        </button>
        <Popover open={rangePopoverOpen} onOpenChange={setRangePopoverOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="colorbar-range-popover-trigger"
              className={`px-1.5 py-[3px] text-[10px] font-medium leading-none rounded-md backdrop-blur-md cursor-pointer transition-all active:scale-95 ${
                isModified
                  ? 'bg-sky-500/15 hover:bg-sky-500/25 text-sky-700 dark:text-sky-300 border border-sky-500/45 shadow-xs'
                  : 'bg-popover/80 hover:bg-accent text-popover-foreground border border-border/80 shadow-xs'
              }`}
              title={
                zh
                  ? '自定义色标上下限 [Min, Max]（超出范围以端色饱和显示）'
                  : 'Custom colorbar [Min, Max] range (out-of-range values clamp to end colors)'
              }
            >
              {zh ? '范围' : 'Range'}
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            sideOffset={10}
            className="w-[268px] p-3 rounded-xl border border-border bg-popover text-popover-foreground shadow-2xl z-[80]"
          >
            <ColorbarRangeEditor
              displayUnit={displayUnit}
              onApplied={() => setRangePopoverOpen(false)}
            />
          </PopoverContent>
        </Popover>
        {isModified && (
          <button
            type="button"
            data-testid="colorbar-reset-button"
            className="p-[3px] rounded-md bg-popover/80 hover:bg-accent text-popover-foreground border border-border/80 backdrop-blur-md shadow-xs cursor-pointer transition-all active:scale-95"
            title={zh ? '重置色标范围' : 'Reset colorbar range'}
            aria-label={zh ? '重置色标范围' : 'Reset colorbar range'}
            onClick={handleReset}
          >
            <RxReset size={11} />
          </button>
        )}
      </div>
    </>
  );
};
