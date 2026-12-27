import { useRef, useState, useMemo, useEffect } from 'react';
import { useGlobalStore } from '@/stores/GlobalStore';
import { useColormapStore } from '@/stores/ColormapStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useShallow } from 'zustand/shallow';
import { useValueScales } from '@/hooks';
import { Num2String, getDisplayUnitOpts } from './colorbarUtils';
import { linspace, GetCurrentArray } from '@/lib/helpers';
import { computePercentiles } from '@/lib/transect';
import { RxReset } from 'react-icons/rx';
import { compileShaderExpression, transformedRange } from '@/lib/shaderToJs';
import { useLanguageStore } from '@/lib/i18n';
import { applyDisplayUnitConversion, inverseDisplayUnitConversion } from '@/lib/unitConversion';

interface UCBProps {
  width: number;
  height: number;
  tickCount: number;
}

export const UnivariateColorbar = ({ width, height, tickCount }: UCBProps) => {
  const zh = useLanguageStore((s) => s.language === 'zh');
  const { scalingFactors, transferFunc } = useGlobalStore(
    useShallow((s) => ({
      scalingFactors: s.scalingFactors,
      transferFunc: s.transferFunc,
    }))
  );
  const { analysisMode, analysisArray } = useAnalysisStore(
    useShallow((s) => ({ analysisMode: s.analysisMode, analysisArray: s.analysisArray }))
  );
  const { colormap, extendArrows, discreteLevels } = useColormapStore(
    useShallow((s) => ({ colormap: s.colormap, extendArrows: s.extendArrows, discreteLevels: s.discreteLevels }))
  );
  const { cScale, cOffset, colorScale, unitConversion, temporalMode, diffMeta, setColorScale, setCScale, setCOffset } = usePlotStore(
    useShallow((s) => ({
      cScale: s.cScale,
      cOffset: s.cOffset,
      colorScale: s.colorScale,
      unitConversion: s.unitConversion,
      temporalMode: s.temporalMode,
      diffMeta: s.diffMeta,
      setColorScale: s.setColorScale,
      setCScale: s.setCScale,
      setCOffset: s.setCOffset,
    }))
  );
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // ---- Scaling States --- //
  const scaling = useRef<boolean>(false);
  const prevPos = useRef<{ x: number | null; y: number | null }>({ x: null, y: null });
  const prevVals = useRef<{ min: number | null; max: number | null }>({ min: null, max: null });
  const valueScales = useValueScales();
  const { origMin, origMax } = useMemo(
    () => ({
      origMin: valueScales.minVal,
      origMax: valueScales.maxVal,
    }),
    [valueScales]
  );
  const scaleFactor = Math.pow(10, scalingFactors[0] ?? 0);
  const range = origMax - origMin;
  const [newMin, setNewMin] = useState(origMin);
  const [newMax, setNewMax] = useState(origMax);
  const unitOpts = useMemo(
    () => getDisplayUnitOpts(temporalMode, diffMeta?.op),
    [temporalMode, diffMeta?.op]
  );
  const toDisp = (rawVal: number) =>
    applyDisplayUnitConversion(rawVal * scaleFactor, unitConversion, unitOpts);
  const fromDisp = (dispVal: number) =>
    inverseDisplayUnitConversion(dispVal, unitConversion, unitOpts) / scaleFactor;
  const [displayMax, setDisplayMax] = useState(Num2String(toDisp(origMax)));
  const [displayMin, setDisplayMin] = useState(Num2String(toDisp(origMin)));
  const skipExternalSyncRef = useRef(false);

  const applyRange = (minVal: number, maxVal: number) => {
    if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || maxVal <= minVal) return;
    skipExternalSyncRef.current = true;
    setNewMin(minVal);
    setNewMax(maxVal);
    setDisplayMin(Num2String(toDisp(minVal)));
    setDisplayMax(Num2String(toDisp(maxVal)));
  };

  // Mouse move handler
  const handleMouseMove = (e: MouseEvent) => {
    if (!scaling.current) return;
    if (prevPos.current.x === null || prevPos.current.y === null) {
      prevPos.current.x = e.clientX;
      prevPos.current.y = e.clientY;
    }
    if (prevVals.current.min === null || prevVals.current.max === null) {
      prevVals.current.min = newMin;
      prevVals.current.max = newMax;
    }
    const deltaX = prevPos.current.x - e.clientX;
    const thisOffset = deltaX / 100;
    const lastMin = prevVals.current.min;
    const lastMax = prevVals.current.max;
    applyRange(lastMin + range * thisOffset, lastMax + range * thisOffset);
  };

  const handleMouseUp = () => {
    scaling.current = false;
    prevPos.current = { x: null, y: null };
    prevVals.current = { min: null, max: null };
    document.removeEventListener('pointermove', handleMouseMove);
    document.removeEventListener('pointerup', handleMouseUp);
  };

  const handleMouseDown = () => {
    scaling.current = true;
    document.addEventListener('pointermove', handleMouseMove);
    document.addEventListener('pointerup', handleMouseUp);
  };

  useEffect(() => {
    return () => {
      document.removeEventListener('pointermove', handleMouseMove);
      document.removeEventListener('pointerup', handleMouseUp);
    };
  }, []);

  // Push local range -> store cScale/cOffset safely (never write NaN/Infinity!)
  useEffect(() => {
    const newRange = newMax - newMin;
    if (!Number.isFinite(range) || range === 0 || !Number.isFinite(newRange) || newRange <= 0) return;
    const scale = range / newRange;
    const offset = -(newMin - origMin) / newRange;
    if (!Number.isFinite(scale) || !Number.isFinite(offset)) return;
    skipExternalSyncRef.current = true;
    setCOffset(offset);
    setCScale(scale);
  }, [newMin, newMax, range, origMin]);

  // Reflect external store resets (e.g. resetVolumeDefaults, DiffModal auto-symmetry, or .bzproj restore)
  useEffect(() => {
    if (skipExternalSyncRef.current) {
      skipExternalSyncRef.current = false;
      return;
    }
    if (!Number.isFinite(cScale) || cScale <= 0 || !Number.isFinite(cOffset)) return;
    const curSpan = range / cScale;
    const curMin = origMin - cOffset * curSpan;
    const curMax = curMin + curSpan;
    if (Number.isFinite(curMin) && Number.isFinite(curMax) && curMax > curMin) {
      setNewMin(curMin);
      setNewMax(curMax);
      setDisplayMin(Num2String(toDisp(curMin)));
      setDisplayMax(Num2String(toDisp(curMax)));
    }
  }, [cScale, cOffset]);

  useEffect(() => {
    const trans = transformedRange(transferFunc, origMin, origMax);
    if (!trans) return;
    applyRange(trans.minVal, trans.maxVal);
  }, [transferFunc]);

  useEffect(() => {
    const safeScale = Number.isFinite(cScale) && cScale > 0 ? cScale : 1;
    const safeOffset = Number.isFinite(cOffset) ? cOffset : 0;
    const curSpan = range / safeScale;
    const curMin = origMin - safeOffset * curSpan;
    const curMax = curMin + curSpan;
    const initMin = Number.isFinite(curMin) && curMax > curMin ? curMin : origMin;
    const initMax = Number.isFinite(curMax) && curMax > curMin ? curMax : origMax;
    setNewMin(initMin);
    setNewMax(initMax);
    setDisplayMin(Num2String(toDisp(initMin)));
    setDisplayMax(Num2String(toDisp(initMax)));
  }, [origMax, origMin]);

  useEffect(() => {
    setDisplayMin(Num2String(toDisp(newMin)));
    setDisplayMax(Num2String(toDisp(newMax)));
  }, [scaleFactor, unitConversion, unitOpts.isDelta, unitOpts.isPercent]);

  const colors = useMemo(() => {
    const sourceData = colormap.source.data;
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
    return [linspace(0, 100, tickCount), linspace(newMin, newMax, tickCount)];
  }, [tickCount, newMin, newMax]);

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

  const handleZeroSym = () => {
    const raw = analysisMode ? analysisArray : GetCurrentArray();
    // Symmetrize around physical 0 in DISPLAY units (so K -> °C centers on 0 °C, not 0 K)
    const centerRaw = fromDisp(0);
    const safeCenter = Number.isFinite(centerRaw) ? centerRaw : 0;
    let maxHalf = Math.max(Math.abs(origMin - safeCenter), Math.abs(origMax - safeCenter));
    if (raw && raw.length > 0) {
      const p = computePercentiles(raw, 0.01, 0.99);
      if (p) maxHalf = Math.max(Math.abs(p[0] - safeCenter), Math.abs(p[1] - safeCenter));
    }
    if (!Number.isFinite(maxHalf) || maxHalf <= 0) return;
    applyRange(safeCenter - maxHalf, safeCenter + maxHalf);
  };

  const handlePercentileClip = () => {
    const raw = analysisMode ? analysisArray : GetCurrentArray();
    if (!raw || raw.length === 0) return;
    const p = computePercentiles(raw, 0.02, 0.98);
    if (!p) return;
    applyRange(p[0], p[1]);
  };

  const commitMin = (valStr: string) => {
    const parsed = fromDisp(parseFloat(valStr));
    if (Number.isFinite(parsed) && parsed < newMax) {
      applyRange(parsed, newMax);
    } else {
      setDisplayMin(Num2String(toDisp(newMin)));
    }
  };

  const commitMax = (valStr: string) => {
    const parsed = fromDisp(parseFloat(valStr));
    if (Number.isFinite(parsed) && parsed > newMin) {
      applyRange(newMin, parsed);
    } else {
      setDisplayMax(Num2String(toDisp(newMax)));
    }
  };

  const isModified = Math.abs(cScale - 1) > 1e-4 || Math.abs(cOffset) > 1e-4 || Boolean(colorScale);

  return (
    <>
      <input
        type="text"
        inputMode="decimal"
        className="text-[13px] font-semibold bg-transparent no-spinner border-b border-dashed border-muted-foreground/40 hover:border-foreground/70 focus:outline-none focus:ring-1 focus:ring-sky-400/70 focus:border-transparent rounded-t px-0.5 transition-colors"
        style={{
          left: '0%',
          top: '100%',
          position: 'absolute',
          width: `${Math.max(displayMin.length * 8.5 + 12, 52)}px`,
          transform: 'translateX(-50%)',
          textAlign: 'center',
        }}
        value={displayMin}
        onChange={(e) => setDisplayMin(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            commitMin(displayMin);
            (e.target as HTMLInputElement).blur();
          }
        }}
        onBlur={() => commitMin(displayMin)}
        title={zh ? '输入最小值并按回车应用' : 'Type minimum and press Enter'}
      />
      {Array.from({ length: tickCount }).map((_val, idx) => {
        if (idx === 0 || idx === tickCount - 1) return null;
        return (
          <p
            key={idx}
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
      <input
        type="text"
        inputMode="decimal"
        className="text-[13px] font-semibold bg-transparent no-spinner border-b border-dashed border-muted-foreground/40 hover:border-foreground/70 focus:outline-none focus:ring-1 focus:ring-sky-400/70 focus:border-transparent rounded-t px-0.5 transition-colors"
        style={{
          left: '100%',
          top: '100%',
          position: 'absolute',
          width: `${Math.max(displayMax.length * 8.5 + 12, 52)}px`,
          transform: 'translateX(-50%)',
          textAlign: 'center',
        }}
        value={displayMax}
        onChange={(e) => setDisplayMax(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            commitMax(displayMax);
            (e.target as HTMLInputElement).blur();
          }
        }}
        onBlur={() => commitMax(displayMax)}
        title={zh ? '输入最大值并按回车应用' : 'Type maximum and press Enter'}
      />

      <canvas
        className="cursor-[ew-resize]"
        id="colorbar-canvas"
        ref={canvasRef}
        width={width}
        height={height}
        onPointerDown={handleMouseDown}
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
        {isModified && (
          <button
            type="button"
            className="p-[3px] rounded-md bg-popover/80 hover:bg-accent text-popover-foreground border border-border/80 backdrop-blur-md shadow-xs cursor-pointer transition-all active:scale-95"
            title={zh ? '重置色标范围' : 'Reset colorbar range'}
            aria-label={zh ? '重置色标范围' : 'Reset colorbar range'}
            onClick={() => {
              applyRange(origMin, origMax);
              setColorScale(undefined);
              useGlobalStore.setState({ transferFunc: compileShaderExpression(undefined) });
            }}
          >
            <RxReset size={11} />
          </button>
        )}
      </div>
    </>
  );
};
