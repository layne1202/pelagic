"use client";
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import '../css/MainPanel.css'
import { useShallow } from 'zustand/shallow';
import { SliderThumbs } from '@/components/widgets/SliderThumbs';
import { RxReset } from "react-icons/rx";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import { Input, Hider, Button, Switcher, QuickTip, QuickSelect, SelectItem } from '@/components/ui';
import { parseLoc, normalize, denormalize } from '@/lib/helpers';
import { RiCloseLargeLine } from "react-icons/ri";
import { Reprojection } from '@/components/elements/Reprojection';
import { CentralMeridianControl } from '@/components/elements/CentralMeridianControl';
import { FaLongArrowAltUp } from "react-icons/fa";
import { HiAdjustmentsHorizontal } from "react-icons/hi2";
import { Check, Maximize2 } from "lucide-react";
import { reproject, resetProjection } from '@/gpu/textures/ProjectionTexture';
import { DEFAULT_CENTRAL_LON, DEFAULT_NATIVE_CRS, PROJECTION_PRESETS } from '@/data/geo/projectionPresets';
import { getAxisIndices } from '@/hooks/useAxisIndices';
import { unwrapLonAxis } from '@/lib/lonWrap';
import { AxisCropper } from '@/components/elements/AxisCropper';
import { Masker } from '@/components/elements/Masker';
import { useColormapStore } from '@/stores/ColormapStore';
import { useValueScales, useAxisIndices } from '@/hooks';
import { PanelButton, usePanelSide } from './PanelButton';
import { useT } from '@/lib/i18n';
import { detectVolumeAxisLayout } from '@/lib/axisOrientation';
import { performFullReset } from '@/lib/resetState';
import {
    FieldLabel,
    Section,
    CollapsibleSection,
    Group,
    Field,
    SliderField,
    SwitchField,
    ColorField,
} from '@/components/widgets/SettingFields';
import {
    applyDisplayUnitConversion,
    formatDisplayUnit,
    inverseDisplayUnitConversion,
    type UnitConversion,
} from '@/lib/unitConversion';
import { resolveIsosurfacePhysicalThreshold } from '@/lib/depthAxisLayout';
import { getDisplayUnitOpts } from '@/components/elements/colorbarUtils';

export interface ValueCropPhysicalBounds {
    physMin: number;
    physMax: number;
    dispMin: number;
    dispMax: number;
}

/**
 * Computes the physical & displayed bounds of the Value Cropper.
 * Because GPU `valueRange` (`u.threshold`) filters strictly against pre-stretch
 * raw normalized [0, 1] (`origMin..origMax`), bounds always correspond to the
 * dataset's true physical `[min, max]` independent of colorbar stretch (`cScale`/`cOffset`).
 * `cScale` & `cOffset` remain optional parameters for call-site backward compatibility.
 */
export function computeValueCropBounds(params: {
    valueScales: { minVal: number; maxVal: number };
    scalingFactorExp?: number;
    cScale?: number;
    cOffset?: number;
    unitConversion?: UnitConversion | null;
    unitOpts?: { isDelta?: boolean; isPercent?: boolean };
}): ValueCropPhysicalBounds {
    const {
        valueScales,
        scalingFactorExp = 0,
        unitConversion,
        unitOpts,
    } = params;
    const sf = Math.pow(10, scalingFactorExp);
    const origMin = Number(valueScales?.minVal ?? 0);
    const origMax = Number(valueScales?.maxVal ?? 1);
    const physMin = origMin * sf;
    const physMax = origMax * sf;
    return {
        physMin,
        physMax,
        dispMin: applyDisplayUnitConversion(physMin, unitConversion, unitOpts),
        dispMax: applyDisplayUnitConversion(physMax, unitConversion, unitOpts),
    };
}

/**
 * Computes `{ cScale, cOffset }` so the colorbar stretches exactly across
 * the cropped raw normalized range `[r0, r1]` (`u_stretched = u_raw * cScale + cOffset`).
 */
export function computeColorbarFitForCrop(range: number[]): { cScale: number; cOffset: number } {
    const r0 = Math.max(0, Math.min(1, Number.isFinite(range[0]) ? range[0] : 0));
    const r1 = Math.max(r0 + 1e-6, Math.min(1, Number.isFinite(range[1]) ? range[1] : 1));
    const span = Math.max(1e-6, r1 - r0);
    return {
        cScale: 1 / span,
        cOffset: -r0 / span,
    };
}

export function isColorbarFittedToCrop(range: number[], cScale: number, cOffset: number): boolean {
    const r0 = Math.max(0, Math.min(1, Number.isFinite(range[0]) ? range[0] : 0));
    const r1 = Math.max(r0 + 1e-6, Math.min(1, Number.isFinite(range[1]) ? range[1] : 1));
    if (r0 <= 1e-5 && r1 >= 1 - 1e-5) return false;
    const target = computeColorbarFitForCrop([r0, r1]);
    return (
        Math.abs(cScale - target.cScale) <= Math.max(1e-3, target.cScale * 1e-3) &&
        Math.abs(cOffset - target.cOffset) <= Math.max(1e-3, Math.abs(target.cOffset) * 1e-3 + 1e-3)
    );
}

export function normalizedCropToDisplayValue(
    norm: number,
    bounds: ValueCropPhysicalBounds,
    unitConversion?: UnitConversion | null,
    unitOpts?: { isDelta?: boolean; isPercent?: boolean }
): number {
    const clampedNorm = Math.max(0, Math.min(1, Number.isFinite(norm) ? norm : 0));
    const phys = bounds.physMin + clampedNorm * (bounds.physMax - bounds.physMin);
    return applyDisplayUnitConversion(phys, unitConversion, unitOpts);
}

export function displayValueToNormalizedCrop(
    dispValue: number,
    bounds: ValueCropPhysicalBounds,
    unitConversion?: UnitConversion | null,
    unitOpts?: { isDelta?: boolean; isPercent?: boolean }
): number {
    if (!Number.isFinite(dispValue)) return 0;
    const phys = inverseDisplayUnitConversion(dispValue, unitConversion, unitOpts);
    const span = bounds.physMax - bounds.physMin;
    if (!Number.isFinite(phys) || !Number.isFinite(span) || Math.abs(span) < 1e-12) {
        return 0;
    }
    return Math.max(0, Math.min(1, (phys - bounds.physMin) / span));
}

export function updateValueCropRangeFromDisplay(
    currentRange: number[],
    bound: 'min' | 'max',
    dispValue: number,
    bounds: ValueCropPhysicalBounds,
    unitConversion?: UnitConversion | null,
    unitOpts?: { isDelta?: boolean; isPercent?: boolean }
): [number, number] {
    const curMin = Math.max(0, Math.min(1, Number.isFinite(currentRange[0]) ? currentRange[0] : 0));
    const curMax = Math.max(curMin, Math.min(1, Number.isFinite(currentRange[1]) ? currentRange[1] : 1));
    const nextNorm = displayValueToNormalizedCrop(dispValue, bounds, unitConversion, unitOpts);
    if (bound === 'min') {
        const nextMin = nextNorm;
        const nextMax = Math.max(nextMin, curMax);
        return [nextMin, nextMax];
    }
    const nextMax = nextNorm;
    const nextMin = Math.min(curMin, nextMax);
    return [nextMin, nextMax];
}

function formatCropInputNumber(val: number, dispSpan: number): string {
    if (!Number.isFinite(val)) return '0.00';
    const absSpan = Math.abs(dispSpan);
    const digits = absSpan >= 1000 ? 1 : absSpan >= 1 ? 2 : absSpan >= 0.01 ? 3 : 4;
    return val.toFixed(digits);
}

export interface ValueCropControlProps {
    range: number[];
    setRange: (value: number[]) => void;
    bounds: ValueCropPhysicalBounds;
    unitConversion?: UnitConversion | null;
    unitOpts?: { isDelta?: boolean; isPercent?: boolean };
    dispUnit?: string;
}

export const ValueCropControl = React.memo(function ValueCropControl({
    range,
    setRange,
    bounds,
    unitConversion,
    unitOpts,
    dispUnit,
}: ValueCropControlProps) {
    const { t } = useT();
    const zh = t.plot === '绘图';
    const { cScale, cOffset } = usePlotStore(
        useShallow((s) => ({ cScale: s.cScale, cOffset: s.cOffset }))
    );
    const [minDraft, setMinDraft] = useState<string | null>(null);
    const [maxDraft, setMaxDraft] = useState<string | null>(null);
    const [autoFitColorbar, setAutoFitColorbar] = useState(false);

    const dispSpan = Math.abs(bounds.dispMax - bounds.dispMin);
    const curDispMin = normalizedCropToDisplayValue(range[0] ?? 0, bounds, unitConversion, unitOpts);
    const curDispMax = normalizedCropToDisplayValue(range[1] ?? 1, bounds, unitConversion, unitOpts);
    const fmtMin = formatCropInputNumber(curDispMin, dispSpan);
    const fmtMax = formatCropInputNumber(curDispMax, dispSpan);
    const isCropped = (range[0] ?? 0) > 1e-5 || (range[1] ?? 1) < 1 - 1e-5;
    const isFitted = isColorbarFittedToCrop(range, cScale, cOffset);

    const applyRangeWithOptionalFit = useCallback(
        (nextRange: number[]) => {
            setRange(nextRange);
            if (autoFitColorbar) {
                const r0 = Math.max(0, Math.min(1, nextRange[0] ?? 0));
                const r1 = Math.max(r0 + 1e-6, Math.min(1, nextRange[1] ?? 1));
                if (r0 <= 1e-5 && r1 >= 1 - 1e-5) {
                    usePlotStore.setState({ cScale: 1, cOffset: 0 });
                } else {
                    usePlotStore.setState(computeColorbarFitForCrop([r0, r1]));
                }
            }
        },
        [autoFitColorbar, setRange]
    );

    const handleFitColorbar = () => {
        usePlotStore.setState(computeColorbarFitForCrop(range));
    };

    const handleResetColorbarScale = () => {
        usePlotStore.setState({ cScale: 1, cOffset: 0 });
    };

    const handleResetCrop = () => {
        setMinDraft(null);
        setMaxDraft(null);
        setRange([0, 1]);
        if (isFitted || autoFitColorbar) {
            usePlotStore.setState({ cScale: 1, cOffset: 0 });
        }
    };

    const commitDraft = (bound: 'min' | 'max') => {
        const draft = bound === 'min' ? minDraft : maxDraft;
        if (bound === 'min') setMinDraft(null);
        else setMaxDraft(null);
        if (draft === null) return;
        const trimmed = draft.trim();
        if (trimmed === '') return;
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed)) return;
        const nextRange = updateValueCropRangeFromDisplay(
            range,
            bound,
            parsed,
            bounds,
            unitConversion,
            unitOpts
        );
        applyRangeWithOptionalFit(nextRange);
    };

    return (
        <div className='w-full flex flex-col gap-2'>
            <div className='flex items-center justify-between gap-2'>
                <FieldLabel>{t.valueCropping}</FieldLabel>
                <div className='flex items-center gap-1 min-w-0'>
                    {dispUnit && (
                        <span
                            className='text-[10px] font-mono text-muted-foreground truncate max-w-[96px]'
                            title={dispUnit}
                        >
                            {dispUnit}
                        </span>
                    )}
                    {(isCropped || isFitted) && (
                        <QuickTip message={t.reset}>
                            <Button
                                variant='ghost'
                                size='icon-sm'
                                className='size-5 cursor-pointer text-muted-foreground hover:text-foreground'
                                onClick={handleResetCrop}
                                aria-label={t.reset}
                            >
                                <RxReset className='size-3' />
                            </Button>
                        </QuickTip>
                    )}
                </div>
            </div>
            <BivariateSelector />
            <SliderThumbs
                min={0}
                max={1}
                value={range}
                step={0.001}
                onValueChange={(values: number[]) => {
                    setMinDraft(null);
                    setMaxDraft(null);
                    applyRangeWithOptionalFit(values);
                }}
            />
            <div className='grid grid-cols-2 gap-2 mt-0.5'>
                <label className='flex flex-col gap-1 min-w-0'>
                    <span className='text-[10px] text-muted-foreground leading-none'>
                        {zh ? '最小值' : 'Min'}
                    </span>
                    <input
                        type='text'
                        inputMode='decimal'
                        aria-label={zh ? '数值裁剪最小值' : 'Value crop minimum'}
                        value={minDraft ?? fmtMin}
                        onFocus={(e) => {
                            setMinDraft(fmtMin);
                            e.currentTarget.select();
                        }}
                        onChange={(e) => setMinDraft(e.target.value)}
                        onBlur={() => commitDraft('min')}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                commitDraft('min');
                                e.currentTarget.blur();
                            } else if (e.key === 'Escape') {
                                setMinDraft(null);
                                e.currentTarget.blur();
                            }
                        }}
                        className='h-7 w-full rounded-md border border-border/75 bg-background/80 px-2 font-mono text-[11px] tabular-nums text-foreground hover:border-primary/50 focus:border-primary focus:ring-1 focus:ring-primary/40 outline-none transition-colors'
                    />
                </label>
                <label className='flex flex-col gap-1 min-w-0'>
                    <span className='text-[10px] text-muted-foreground leading-none'>
                        {zh ? '最大值' : 'Max'}
                    </span>
                    <input
                        type='text'
                        inputMode='decimal'
                        aria-label={zh ? '数值裁剪最大值' : 'Value crop maximum'}
                        value={maxDraft ?? fmtMax}
                        onFocus={(e) => {
                            setMaxDraft(fmtMax);
                            e.currentTarget.select();
                        }}
                        onChange={(e) => setMaxDraft(e.target.value)}
                        onBlur={() => commitDraft('max')}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                commitDraft('max');
                                e.currentTarget.blur();
                            } else if (e.key === 'Escape') {
                                setMaxDraft(null);
                                e.currentTarget.blur();
                            }
                        }}
                        className='h-7 w-full rounded-md border border-border/75 bg-background/80 px-2 font-mono text-[11px] tabular-nums text-foreground hover:border-primary/50 focus:border-primary focus:ring-1 focus:ring-primary/40 outline-none transition-colors'
                    />
                </label>
            </div>

            {/* Fit Colorbar to Crop action bar + optional live auto-fit toggle */}
            {isCropped && (
                <div className='flex items-center justify-between gap-1.5 rounded-lg border border-border/70 bg-background/65 px-2 py-1.5'>
                    {isFitted ? (
                        <>
                            <span className='inline-flex items-center gap-1 text-[10.5px] font-medium text-emerald-600 dark:text-emerald-400 truncate'>
                                <Check className='size-3 shrink-0' />
                                {zh ? '色标已自适应' : 'Colorbar Fitted'}
                            </span>
                            <Button
                                type='button'
                                variant='outline'
                                size='sm'
                                className='h-6 px-2 text-[10.5px] cursor-pointer shrink-0'
                                onClick={handleResetColorbarScale}
                            >
                                {zh ? '恢复色标' : 'Reset Scale'}
                            </Button>
                        </>
                    ) : (
                        <Button
                            type='button'
                            variant='secondary'
                            size='sm'
                            className='w-full h-6 px-2 text-[11px] font-medium cursor-pointer gap-1.5 justify-center border border-primary/25 bg-primary/10 text-primary hover:bg-primary/15'
                            onClick={handleFitColorbar}
                        >
                            <Maximize2 className='size-3 shrink-0' />
                            <span className='truncate font-mono tabular-nums'>
                                {zh
                                    ? `色标自适应 (${fmtMin}–${fmtMax})`
                                    : `Fit Colorbar (${fmtMin}–${fmtMax})`}
                            </span>
                        </Button>
                    )}
                </div>
            )}

            <label className='flex items-center justify-between gap-2 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer select-none pt-0.5'>
                <span className='inline-flex items-center gap-1.5'>
                    <input
                        type='checkbox'
                        checked={autoFitColorbar}
                        onChange={(e) => {
                            const next = e.target.checked;
                            setAutoFitColorbar(next);
                            if (next && isCropped) {
                                usePlotStore.setState(computeColorbarFitForCrop(range));
                            }
                        }}
                        className='size-3.5 rounded border-border accent-primary cursor-pointer'
                    />
                    <span>{zh ? '联动色标' : 'Auto-fit colorbar'}</span>
                </span>
                <span className='text-[10px] text-muted-foreground/80'>
                    {zh ? '裁剪时实时拉伸' : 'Sync while cropping'}
                </span>
            </label>
        </div>
    );
});

export const MinMaxSlider = React.memo(function MinMaxSlider({ range, setRange, valueScales, min = -1, array, units }:
    {
        range: number[],
        setRange: (value: number[]) => void,
        valueScales: { minVal: number, maxVal: number },
        min?: number,
        array?: number[],
        units?: string
    }) {
    let { minVal, maxVal } = valueScales;
    minVal = Number(minVal)
    maxVal = Number(maxVal)
    let [trueMin, trueMax] = [min, 1]
    if (array) {
        const size = array.length
        const minIdx = Math.max(0, Math.min(size - 1, Math.round(normalize(range[0], min, 1) as number * (size - 1))))
        const maxIdx = Math.max(0, Math.min(size - 1, Math.round(normalize(range[1], min, 1) as number * (size - 1))))
        trueMin = array[minIdx]
        trueMax = array[maxIdx]
    }
    else {
        trueMin = Math.round(denormalize(range[0], minVal, maxVal) as number * 100) / 100
        trueMax = Math.round(denormalize(range[1], minVal, maxVal) as number * 100) / 100
    }
    const { t } = useT();

    return (
        <div className='w-full flex justify-between flex-col'>
            <SliderThumbs
                min={min}
                max={1}
                value={range}
                step={0.01}
                onValueChange={(values: number[]) => setRange(values)}
            />
            <div className="flex justify-between text-xs mt-2 mb-2">
                <span>{t.minLabel}{parseLoc(trueMin, units)}</span>
                <span>{t.maxLabel}{parseLoc(trueMax, units)}</span>
            </div>
        </div>
    )
})

const BivariateSelector = () => {
    const { t } = useT();
    const { bivariate, variable, variable2 } = useGlobalStore(useShallow(s => ({
        bivariate: s.bivariate, variable: s.variable, variable2: s.variable2
    })))
    const { bivariateSelection, setBivariateSelection } = useColormapStore(useShallow(s => ({
        bivariateSelection: s.bivariateSelection, setBivariateSelection: s.setBivariateSelection
    })))
    const variables = [variable, variable2];
    if (!bivariate) return null
    return (
        <div className='grid grid-cols-[auto_1fr] items-center gap-2'>
            <FieldLabel help={t.mapToHelp}>{t.mapTo}</FieldLabel>
            <QuickSelect
                value={variables[bivariateSelection]}
                onValueChange={(val: string) => setBivariateSelection(variables.indexOf(val))}
                className='w-full min-w-0'
            >
                {variables.map((val, idx) => (
                    <SelectItem key={idx} value={val as string}>
                        {val}
                    </SelectItem>
                ))}
            </QuickSelect>
        </div>
    )
}

const VolumeOptions = () => {
    const { t } = useT();
    const zh = t.plot === '绘图';
    const {
        useRayMarch, volumeMode, quality, transparency, vTransferRange, vTransferScale,
        vOpacityMode, vShowVolume, volumeNanVisible, depthInterpMode, interpPixels, revTransparency,
        volumeBorderPlacement,
        showIsoSurface, isoThreshold, isoOpacity, isoColor, isoUseColormap,
        unitConversion, temporalMode, diffMeta,
        setQuality, setUseRayMarch, setVolumeMode, setTransparency, setVTransferRange, setVTransferScale,
        setVOpacityMode, setVShowVolume, setVolumeNanVisible, setDepthInterpMode, setRevTransparency,
        setVolumeBorderPlacement,
        setShowIsoSurface, setIsoThreshold, setIsoOpacity, setIsoColor, setIsoUseColormap,
    } = usePlotStore(useShallow(s => ({
        useRayMarch: s.useRayMarch,
        volumeMode: s.volumeMode,
        quality: s.quality,
        transparency: s.transparency,
        vTransferRange: s.vTransferRange,
        vTransferScale: s.vTransferScale,
        vOpacityMode: s.vOpacityMode,
        vShowVolume: s.vShowVolume,
        volumeNanVisible: s.volumeNanVisible,
        depthInterpMode: s.depthInterpMode,
        interpPixels: s.interpPixels,
        revTransparency: s.revTransparency,
        volumeBorderPlacement: s.volumeBorderPlacement,
        showIsoSurface: s.showIsoSurface,
        isoThreshold: s.isoThreshold,
        isoOpacity: s.isoOpacity,
        isoColor: s.isoColor,
        isoUseColormap: s.isoUseColormap,
        unitConversion: s.unitConversion,
        temporalMode: s.temporalMode,
        diffMeta: s.diffMeta,
        setQuality: s.setQuality,
        setUseRayMarch: s.setUseRayMarch,
        setVolumeMode: s.setVolumeMode,
        setTransparency: s.setTransparency,
        setVTransferRange: s.setVTransferRange,
        setVTransferScale: s.setVTransferScale,
        setVOpacityMode: s.setVOpacityMode,
        setVShowVolume: s.setVShowVolume,
        setVolumeNanVisible: s.setVolumeNanVisible,
        setDepthInterpMode: s.setDepthInterpMode,
        setRevTransparency: s.setRevTransparency,
        setVolumeBorderPlacement: s.setVolumeBorderPlacement,
        setShowIsoSurface: s.setShowIsoSurface,
        setIsoThreshold: s.setIsoThreshold,
        setIsoOpacity: s.setIsoOpacity,
        setIsoColor: s.setIsoColor,
        setIsoUseColormap: s.setIsoUseColormap,
    })));
    const { dimNames, dimUnits, scalingFactors, variable, units, borderCompatible } = useGlobalStore(
        useShallow(s => ({
            dimNames: s.dimNames,
            dimUnits: s.dimUnits,
            scalingFactors: s.scalingFactors,
            variable: s.variable,
            units: s.units,
            borderCompatible: s.borderCompatible,
        }))
    );
    const activeScales = useValueScales();
    const unitOpts = useMemo(() => getDisplayUnitOpts(temporalMode, diffMeta?.op), [temporalMode, diffMeta?.op]);
    const sf = Math.pow(10, scalingFactors[0] ?? 0);
    const isoMin = (activeScales?.minVal ?? 0) * sf;
    const isoMax = (activeScales?.maxVal ?? 1) * sf;
    const isoSpan = Math.max(1e-6, isoMax - isoMin);
    const clampedIsoThreshold = resolveIsosurfacePhysicalThreshold(isoThreshold, isoMin, isoMax, variable);
    const dispIsoThreshold = applyDisplayUnitConversion(clampedIsoThreshold, unitConversion, unitOpts);
    const dispIsoMin = applyDisplayUnitConversion(isoMin, unitConversion, unitOpts);
    const dispIsoMax = applyDisplayUnitConversion(isoMax, unitConversion, unitOpts);
    const dispIsoSpan = Math.abs(dispIsoMax - dispIsoMin);
    const dispIsoUnit = formatDisplayUnit(units?.[0], unitConversion, unitOpts);
    const [isoDraft, setIsoDraft] = useState<string | null>(null);
    const commitIsoDraft = () => {
        if (isoDraft === null) return;
        const parsed = parseFloat(isoDraft);
        setIsoDraft(null);
        if (!Number.isFinite(parsed)) return;
        const phys = inverseDisplayUnitConversion(parsed, unitConversion, unitOpts);
        if (Number.isFinite(phys)) {
            setIsoThreshold(Math.max(isoMin, Math.min(isoMax, phys)));
        }
    };
    const handleToggleIsoSurface = (checked: boolean) => {
        if (checked && (!Number.isFinite(isoThreshold) || isoThreshold < isoMin || isoThreshold > isoMax)) {
            setIsoThreshold(resolveIsosurfacePhysicalThreshold(isoThreshold, isoMin, isoMax, variable));
        }
        setShowIsoSurface(checked);
    };
    const { zIdx } = useAxisIndices();
    const isDepthVol = detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === 'depth';

    useEffect(() => {
        if (!useRayMarch && interpPixels) setUseRayMarch(true);
    }, [interpPixels, useRayMarch, setUseRayMarch]);

    return (
        <>
            {/* Primary frequently used Volume controls */}
            <SwitchField
                id='show-volume-body'
                label={zh ? '显示体渲染' : 'Show volume'}
                checked={vShowVolume}
                onChange={setVShowVolume}
            />
            {isDepthVol && (
                <div className='flex flex-col gap-1.5'>
                    <FieldLabel help={zh ? '仅对深度维进行 GPU 实时保形插值（零过冲、无假负值、不腐蚀海底/海岸 NaN 边界）。时间维保持原始层不插值。' : 'GPU NaN-safe vertical interpolation along depth only (zero overshoot). Time axis is never interpolated.'}>
                        {zh ? '深度维插值' : 'Depth Interpolation'}
                    </FieldLabel>
                    <div className='grid grid-cols-3 gap-1'>
                        {([
                            ['none', zh ? '原始' : 'Raw'],
                            ['linear', zh ? '线性' : 'Linear'],
                            ['pchip', 'PCHIP'],
                        ] as const).map(([m, label]) => (
                            <Button
                                key={m}
                                variant={depthInterpMode === m ? 'default' : 'outline'}
                                size='sm'
                                className='h-6 text-[11px] cursor-pointer px-1'
                                onClick={() => {
                                    setDepthInterpMode(m);
                                    if (m !== 'none' && !useRayMarch) setUseRayMarch(true);
                                }}
                            >
                                {label}
                            </Button>
                        ))}
                    </div>
                </div>
            )}
            {borderCompatible && (
                <div className='flex flex-col gap-1.5'>
                    <FieldLabel
                        help={zh
                            ? '控制三维体渲染中海岸线/国界参考平面的高度：自动（海洋深度放顶部海面，大气/时间放底部地表）、顶部海面或底部地表。'
                            : 'Choose where coastline/country borders sit on the 3D volume: Auto (top ocean surface for depth, bottom land surface for atmosphere/time), Top, or Bottom.'}
                    >
                        {zh ? '边界底面位置' : 'Reference Borders'}
                    </FieldLabel>
                    <div className='grid grid-cols-3 gap-1' role='group' aria-label={zh ? '边界底面位置' : 'Volume border placement'}>
                        {([
                            ['auto', zh ? '自动' : 'Auto', zh ? '自动：海洋深度放顶部海面，大气/时间放底部地表' : 'Auto: ocean top surface / atmosphere bottom surface'],
                            ['top', zh ? '顶部' : 'Top', zh ? '固定在顶部海面（海洋模式）' : 'Pin reference borders to top ocean surface'],
                            ['bottom', zh ? '底部' : 'Bottom', zh ? '固定在底部地表（大气/陆地模式）' : 'Pin reference borders to bottom ground surface'],
                        ] as const).map(([mode, label, tip]) => (
                            <Button
                                key={mode}
                                type='button'
                                variant={volumeBorderPlacement === mode ? 'default' : 'outline'}
                                size='sm'
                                title={tip}
                                aria-pressed={volumeBorderPlacement === mode}
                                className='h-6 text-[11px] cursor-pointer px-1'
                                onClick={() => setVolumeBorderPlacement(mode)}
                            >
                                {label}
                            </Button>
                        ))}
                    </div>
                </div>
            )}
            <Group>
                <SwitchField
                    id='iso-surface'
                    label={zh ? '3D 等值面壳层' : '3D Isosurface'}
                    checked={showIsoSurface}
                    onChange={handleToggleIsoSurface}
                />
                <Hider show={showIsoSurface}>
                    <div className='space-y-2 pt-1'>
                        <SliderField
                            label={zh ? '阈值' : 'Iso value'}
                            action={
                                <div className='flex items-center gap-1 min-w-0'>
                                    <input
                                        type='number'
                                        step='any'
                                        aria-label={zh ? '等值面阈值' : 'Isosurface threshold'}
                                        value={isoDraft ?? dispIsoThreshold.toFixed(dispIsoSpan >= 100 ? 1 : 2)}
                                        onFocus={(e) => {
                                            setIsoDraft(dispIsoThreshold.toFixed(dispIsoSpan >= 100 ? 1 : 2));
                                            e.currentTarget.select();
                                        }}
                                        onChange={(e) => setIsoDraft(e.target.value)}
                                        onBlur={commitIsoDraft}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter') {
                                                e.preventDefault();
                                                commitIsoDraft();
                                                e.currentTarget.blur();
                                            } else if (e.key === 'Escape') {
                                                setIsoDraft(null);
                                                e.currentTarget.blur();
                                            }
                                        }}
                                        className='w-20 h-6 rounded border border-input bg-background/80 px-1.5 text-right font-mono text-[11px] tabular-nums text-foreground outline-none focus:ring-1 focus:ring-primary/50'
                                    />
                                    {dispIsoUnit && (
                                        <span className='text-[10.5px] font-mono text-muted-foreground truncate max-w-[82px]' title={dispIsoUnit}>
                                            {dispIsoUnit}
                                        </span>
                                    )}
                                </div>
                            }
                            min={isoMin}
                            max={isoMax}
                            step={isoSpan / 200}
                            value={clampedIsoThreshold}
                            onChange={(v) => {
                                setIsoDraft(null);
                                setIsoThreshold(v);
                            }}
                        />
                        <div className='flex items-center gap-1'>
                            {[0.1, 0.25, 0.5, 0.75, 0.9].map((q) => (
                                <button
                                    key={q}
                                    type='button'
                                    onClick={() => setIsoThreshold(isoMin + q * isoSpan)}
                                    className='flex-1 h-5 rounded border border-border/70 bg-muted/40 hover:bg-muted text-[9.5px] font-mono cursor-pointer'
                                >
                                    P{Math.round(q * 100)}
                                </button>
                            ))}
                        </div>
                        <SliderField
                            label={zh ? '壳层不透明度' : 'Shell opacity'}
                            min={0.15}
                            max={1}
                            step={0.05}
                            value={isoOpacity}
                            onChange={setIsoOpacity}
                        />
                        <div className='flex items-center justify-between gap-2 text-[11px]'>
                            <SwitchField
                                id='iso-use-cmap'
                                label={zh ? '跟随色标色' : 'Use colormap'}
                                checked={isoUseColormap}
                                onChange={setIsoUseColormap}
                            />
                            {!isoUseColormap && (
                                <input
                                    type='color'
                                    value={isoColor}
                                    onChange={(e) => setIsoColor(e.target.value)}
                                    className='h-5 w-7 rounded border border-border cursor-pointer'
                                />
                            )}
                        </div>
                    </div>
                </Hider>
            </Group>

            {/* Collapsible advanced ray-march / transfer / opacity details */}
            <CollapsibleSection
                title={zh ? '高级渲染参数' : 'Advanced Rendering'}
                defaultOpen={false}
                className='border-t border-border/50 pt-2 mt-0.5'
            >
                <div className='flex flex-col gap-2.5 pt-1.5'>
                    <SwitchField
                        id='show-volume-nan'
                        label={zh ? '显示体渲染 NaN' : 'Show volume NaN'}
                        help={zh ? '关闭时陆地/缺测值保持透明，避免灰柱遮挡内部结构' : 'When off, NaN stays transparent inside the volume so it does not block interior structure'}
                        checked={volumeNanVisible}
                        onChange={setVolumeNanVisible}
                    />
                    <div className='flex flex-col gap-1'>
                        <FieldLabel help={t.rendererHelp}>
                            {t.renderer}
                        </FieldLabel>
                        <Switcher
                            className={`!mb-0 ${interpPixels ? 'opacity-40 !cursor-default' : ''}`}
                            leftText={t.dda}
                            rightText={t.raymarch}
                            state={!useRayMarch}
                            onClick={() => setUseRayMarch(!useRayMarch)}
                        />
                    </div>
                    <Hider show={useRayMarch}>
                        <SliderField
                            label={t.quality}
                            help={t.qualityHelp}
                            min={50} max={1000} step={50}
                            value={quality}
                            onChange={setQuality}
                            ends={[t.worse, t.better]}
                        />
                    </Hider>
                    <div className='grid grid-cols-[auto_1fr] items-center gap-2'>
                        <FieldLabel>{t.mode}</FieldLabel>
                        <QuickSelect
                            value={volumeMode}
                            onValueChange={(val: string) => setVolumeMode(val as typeof volumeMode)}
                            className='w-full min-w-0'
                        >
                            <SelectItem value='additive'>{t.modeAdditive}</SelectItem>
                            <SelectItem value='max'>{t.modeMax}</SelectItem>
                            <SelectItem value='min'>{t.modeMin}</SelectItem>
                        </QuickSelect>
                    </div>
                    <div className='flex flex-col gap-1'>
                        <FieldLabel help={zh ? '双峰模式让中间值透明、同时突出极端正负异常（适合残差/ENSO/异常场）' : 'Diverging mode makes the midpoint transparent while highlighting extreme positive & negative anomalies'}>
                            {zh ? '透明曲线' : 'Opacity curve'}
                        </FieldLabel>
                        <Switcher
                            className='!mb-0'
                            leftText={zh ? '单调' : 'Linear'}
                            rightText={zh ? '双峰' : 'Diverging'}
                            state={vOpacityMode === 'linear'}
                            onClick={() => setVOpacityMode(vOpacityMode === 'linear' ? 'diverging' : 'linear')}
                        />
                    </div>
                    <BivariateSelector />
                    <SliderField
                        label={t.transparency}
                        min={0} max={10} step={0.2}
                        value={transparency}
                        onChange={setTransparency}
                        action={
                            <QuickTip message={t.transparencyClipHelp}>
                                <Button
                                    variant='outline'
                                    size='sm'
                                    className='h-6 w-[50%] px-2 gap-1 text-xs cursor-pointer'
                                    onClick={() => setRevTransparency(!revTransparency)}
                                >
                                    <FaLongArrowAltUp style={{ rotate: revTransparency ? '180deg' : '', transition: '0.2s' }} />
                                    {revTransparency ? t.highClip : t.lowClip}
                                </Button>
                            </QuickTip>
                        }
                    />
                    <Field
                        label={t.transparencyScale}
                        help={t.transparencyScaleHelp}
                    >
                        <Input
                            className='h-7'
                            type='number'
                            value={vTransferScale}
                            step={0.1}
                            min={0}
                            onChange={e => setVTransferScale(parseFloat(e.target.value))}
                        />
                    </Field>
                    <SwitchField
                        id='scale-by-clip'
                        label={t.scaleByClip}
                        help={t.scaleByClipHelp}
                        checked={vTransferRange}
                        onChange={setVTransferRange}
                    />
                </div>
            </CollapsibleSection>
        </>
    );
};

const PointOptions = () => {
    const { t } = useT();
    const {
        scalePoints, scaleIntensity, pointSize, timeScale,
        setPointSize, setScaleIntensity, setScalePoints, setTimeScale,
    } = usePlotStore(useShallow(s => ({
        scalePoints: s.scalePoints,
        scaleIntensity: s.scaleIntensity,
        pointSize: s.pointSize,
        timeScale: s.timeScale,
        setPointSize: s.setPointSize,
        setScaleIntensity: s.setScaleIntensity,
        setScalePoints: s.setScalePoints,
        setTimeScale: s.setTimeScale,
    })));

    return (
        <>
            <SliderField
                label={t.pointSize}
                min={0.01} max={2} step={0.02}
                value={pointSize}
                onChange={setPointSize}
            />
            <BivariateSelector />
            <SwitchField
                id='scale-by-value'
                label={t.scaleByValue}
                checked={scalePoints}
                onChange={setScalePoints}
            />
            <Hider show={scalePoints}>
                <SliderField
                    label={t.scaleIntensity}
                    min={1} max={100} step={1}
                    value={scaleIntensity}
                    onChange={setScaleIntensity}
                />
            </Hider>
            <SliderField
                label={t.timeDimScale}
                min={0.05} max={5} step={0.05}
                value={timeScale}
                onChange={setTimeScale}
                action={timeScale !== 1 &&
                    <QuickTip message={t.reset}>
                        <Button variant='ghost' size='icon-sm' className='size-6 cursor-pointer' onClick={() => setTimeScale(1)}>
                            <RxReset />
                        </Button>
                    </QuickTip>
                }
            />
        </>
    );
};

const FlatOptions = () => {
    const { t } = useT();
    const {
        displacement, displaceFaces, offsetNegatives, rotateFlat,
        setDisplacement, setDisplaceFaces, setOffsetNegatives, setResetCamera,
    } = usePlotStore(useShallow(s => ({
        displacement: s.displacement,
        displaceFaces: s.displaceFaces,
        offsetNegatives: s.offsetNegatives,
        rotateFlat: s.rotateFlat,
        setDisplacement: s.setDisplacement,
        setDisplaceFaces: s.setDisplaceFaces,
        setOffsetNegatives: s.setOffsetNegatives,
        setResetCamera: s.setResetCamera,
    })));
    return (
        <>
            <Switcher
                className='!mb-0'
                leftText={t.flatMode}
                rightText={t.displaceMode}
                state={!displaceFaces}
                onClick={() => {
                    if (displaceFaces) setResetCamera(!usePlotStore.getState().resetCamera);
                    setDisplaceFaces(!displaceFaces);
                    usePlotStore.setState({ rotateFlat: false });
                }}
            />
            <Hider show={displaceFaces}>
                <Group>
                    <BivariateSelector />
                    <SliderField
                        label={t.displacement}
                        min={0} max={100} step={2}
                        value={displacement}
                        onChange={setDisplacement}
                    />
                    <SwitchField id='offset-switch' label={t.offsetNegatives} checked={offsetNegatives} onChange={setOffsetNegatives} />
                    <SwitchField id='rotate-switch' label={t.rotate} checked={rotateFlat} onChange={e => usePlotStore.setState({ rotateFlat: e })} />
                </Group>
            </Hider>
        </>
    );
};

const SphereOptions = () => {
    const { t } = useT();
    const {
        sphereResolution, displacement, displaceFaces, offsetNegatives,
        setSphereResolution, setDisplacement, setDisplaceFaces, setOffsetNegatives,
    } = usePlotStore(useShallow(s => ({
        sphereResolution: s.sphereResolution,
        displacement: s.displacement,
        displaceFaces: s.displaceFaces,
        offsetNegatives: s.offsetNegatives,
        setSphereResolution: s.setSphereResolution,
        setDisplacement: s.setDisplacement,
        setDisplaceFaces: s.setDisplaceFaces,
        setOffsetNegatives: s.setOffsetNegatives,
    })));
    const maxSurfaceDisp = 2;
    const maxFaceDisplacement = 15 * maxSurfaceDisp;

    return (
        <>
            <div className='flex flex-col gap-2'>
                <FieldLabel>{t.displacementMode}</FieldLabel>
                <Switcher
                    className='!mb-0'
                    leftText={t.surfaceMode}
                    rightText={t.facesMode}
                    state={!displaceFaces}
                    onClick={() => {
                        setDisplaceFaces(!displaceFaces);
                        setDisplacement(displacement * (!displaceFaces ? maxFaceDisplacement / maxSurfaceDisp : maxSurfaceDisp / maxFaceDisplacement));
                    }}
                />
            </div>
            <BivariateSelector />
            <SliderField
                label={t.displacement}
                min={0} max={!displaceFaces ? maxSurfaceDisp : maxFaceDisplacement} step={0.2}
                value={displacement}
                onChange={setDisplacement}
            />
            <Hider show={displaceFaces}>
                <SwitchField id='offset-switch' label={t.offsetNegatives} checked={offsetNegatives} onChange={setOffsetNegatives} />
            </Hider>
            <Hider show={!displaceFaces}>
                <SliderField
                    label={t.dispResolution}
                    min={4} max={100} step={4}
                    value={sphereResolution}
                    onChange={setSphereResolution}
                />
            </Hider>
        </>
    );
};

const NumberField = ({ label, value, onChange }: { label: string, value: number, onChange: (val: number) => void }) => (
    <div className='flex flex-col gap-1'>
        <span className='text-xs text-muted-foreground'>{label}</span>
        <Input className='h-8' type='number' value={value} onChange={e => onChange(parseFloat(e.target.value))} />
    </div>
);

const SpatialExtent = () => {
    const { t } = useT();
    const zh = t.plot === '绘图';
    const {
        lonExtent, latExtent, geoFocusExtent, plotType,
        setGeoFocusExtent, setPlotType, setUseOrtho, setResetCamera,
    } = usePlotStore(useShallow(s => ({
        lonExtent: s.lonExtent, latExtent: s.latExtent, geoFocusExtent: s.geoFocusExtent, plotType: s.plotType,
        setGeoFocusExtent: s.setGeoFocusExtent, setPlotType: s.setPlotType,
        setUseOrtho: s.setUseOrtho, setResetCamera: s.setResetCamera,
    })));
    const activeLon: [number, number] = geoFocusExtent?.lon ?? lonExtent;
    const activeLat: [number, number] = geoFocusExtent?.lat ?? latExtent;
    const hasFocusOverride = Boolean(geoFocusExtent?.lon || geoFocusExtent?.lat);
    return (
        <Section title={zh ? '地理范围（球面聚焦）' : 'Geographic Extent (Sphere Focus)'} className='p-1 space-y-2'>
            <p className='text-[10.5px] leading-relaxed text-muted-foreground'>
                {zh
                    ? '设置区域经纬度边界，用于球面视图自动计算最佳聚焦中心与缩放距离（不会扭曲原始数据网格）；如需裁剪体渲染数据，请使用上方「坐标轴裁剪」。'
                    : 'Defines geographic bounds for smart Sphere camera framing & zoom without distorting data coordinates. To clip 3D Volume voxels, use Axis Cropping above.'}
            </p>
            <div className='grid grid-cols-2 gap-2'>
                <NumberField
                    label={t.minLon}
                    value={activeLon[0]}
                    onChange={v => {
                        if (Number.isFinite(v)) {
                            setGeoFocusExtent({ lon: [v, activeLon[1]], lat: activeLat });
                        }
                    }}
                />
                <NumberField
                    label={t.maxLon}
                    value={activeLon[1]}
                    onChange={v => {
                        if (Number.isFinite(v)) {
                            setGeoFocusExtent({ lon: [activeLon[0], v], lat: activeLat });
                        }
                    }}
                />
                <NumberField
                    label={t.minLat}
                    value={activeLat[0]}
                    onChange={v => {
                        if (Number.isFinite(v)) {
                            setGeoFocusExtent({ lon: activeLon, lat: [v, activeLat[1]] });
                        }
                    }}
                />
                <NumberField
                    label={t.maxLat}
                    value={activeLat[1]}
                    onChange={v => {
                        if (Number.isFinite(v)) {
                            setGeoFocusExtent({ lon: activeLon, lat: [activeLat[0], v] });
                        }
                    }}
                />
            </div>
            <div className='flex gap-1.5'>
                <Button
                    variant='default'
                    size='sm'
                    className='flex-1 cursor-pointer text-xs'
                    onClick={() => {
                        if (plotType !== 'sphere') {
                            setPlotType('sphere');
                            setUseOrtho(true);
                        }
                        setResetCamera(!usePlotStore.getState().resetCamera);
                    }}
                >
                    {zh ? '聚焦此区域' : 'Focus Region'}
                </Button>
                <Button
                    variant='outline'
                    size='sm'
                    className='cursor-pointer text-xs'
                    disabled={!hasFocusOverride}
                    onClick={() => {
                        setGeoFocusExtent({ lon: null, lat: null });
                        setResetCamera(!usePlotStore.getState().resetCamera);
                    }}
                >
                    {zh ? '恢复全球' : (t.resetExtent || 'Full Globe')}
                </Button>
            </div>
        </Section>
    );
};

/**
 * Organized sections 2, 3, and 4 of AdjustPlot:
 * - Value & Axis Clipping (ValueCropControl + AxisCropper + Masker)
 * - Geography & Projection (CentralMeridian / Reprojection / 180° Seam / Coastlines / Borders / Basemaps / Lakes / Rivers / SpatialExtent)
 * - Display & NaN (NaN transparency & color + pixel interpolation)
 */
const ClippingAndGeographySections = () => {
    const { t } = useT();
    const zh = t.plot === '绘图';
    const {
        valueRange, showBorders, showCoastlines, showLakes, showRivers, showOceanBasemap, showLandBasemap,
        borderColor, nanColor, nanTransparency, plotType, interpPixels, smoothSeam180, smoothSeamWidthDeg,
        unitConversion, temporalMode, diffMeta,
        setValueRange, setShowBorders, setShowCoastlines, setShowLakes, setShowRivers,
        setShowOceanBasemap, setShowLandBasemap, setBorderColor, setNanColor, setNanTransparency,
        setInterpPixels, setSmoothSeam180, setSmoothSeamWidthDeg,
    } = usePlotStore(useShallow(s => ({
        valueRange: s.valueRange,
        showBorders: s.showBorders,
        showCoastlines: s.showCoastlines,
        showLakes: s.showLakes,
        showRivers: s.showRivers,
        showOceanBasemap: s.showOceanBasemap,
        showLandBasemap: s.showLandBasemap,
        borderColor: s.borderColor,
        nanColor: s.nanColor,
        nanTransparency: s.nanTransparency,
        plotType: s.plotType,
        interpPixels: s.interpPixels,
        smoothSeam180: s.smoothSeam180,
        smoothSeamWidthDeg: s.smoothSeamWidthDeg,
        unitConversion: s.unitConversion,
        temporalMode: s.temporalMode,
        diffMeta: s.diffMeta,
        setValueRange: s.setValueRange,
        setShowBorders: s.setShowBorders,
        setShowCoastlines: s.setShowCoastlines,
        setShowLakes: s.setShowLakes,
        setShowRivers: s.setShowRivers,
        setShowOceanBasemap: s.setShowOceanBasemap,
        setShowLandBasemap: s.setShowLandBasemap,
        setBorderColor: s.setBorderColor,
        setNanColor: s.setNanColor,
        setNanTransparency: s.setNanTransparency,
        setInterpPixels: s.setInterpPixels,
        setSmoothSeam180: s.setSmoothSeam180,
        setSmoothSeamWidthDeg: s.setSmoothSeamWidthDeg,
    })));
    const { dimNames, dimUnits, scalingFactors, units, borderCompatible } = useGlobalStore(
        useShallow(s => ({
            dimNames: s.dimNames,
            dimUnits: s.dimUnits,
            scalingFactors: s.scalingFactors,
            units: s.units,
            borderCompatible: s.borderCompatible,
        }))
    );
    const bivariateSelection = useColormapStore(s => s.bivariateSelection);
    const { zIdx } = useAxisIndices();
    const isTimeVolume = plotType === 'volume' && detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === 'time';
    const { analysisMode, analysisDim: axis } = useAnalysisStore(
        useShallow(s => ({ analysisMode: s.analysisMode, analysisDim: s.analysisDim }))
    );
    const isPC = plotType === 'point-cloud';
    const valueScales = useValueScales();
    const unitOpts = useMemo(() => getDisplayUnitOpts(temporalMode, diffMeta?.op), [temporalMode, diffMeta?.op]);
    const activeScalingExp = scalingFactors[bivariateSelection] ?? scalingFactors[0] ?? 0;
    const activeRawUnit = units?.[bivariateSelection] ?? units?.[0];
    const dispCropUnit = useMemo(
        () => formatDisplayUnit(activeRawUnit, unitConversion, unitOpts),
        [activeRawUnit, unitConversion, unitOpts]
    );

    // Raw physical [min, max] — stays rock-steady even when colorbar stretches via cScale/cOffset
    const cropBounds = useMemo(
        () =>
            computeValueCropBounds({
                valueScales,
                scalingFactorExp: activeScalingExp,
                unitConversion,
                unitOpts,
            }),
        [valueScales, activeScalingExp, unitConversion, unitOpts]
    );

    const throttleTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
    const latestValue = useRef(borderColor);
    const handleColorChange = useCallback(
        (setter: (color: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) => {
            latestValue.current = e.target.value;
            if (throttleTimeout.current) return;
            throttleTimeout.current = setTimeout(() => {
                setter(latestValue.current);
                throttleTimeout.current = null;
            }, 100);
        },
        []
    );

    return (
        <>
            {/* Section 2: Value & Axis Clipping */}
            <Section
                title={zh ? '数值与坐标裁剪' : 'Value & Axis Clipping'}
                className='rounded-xl border border-border/50 bg-muted/30'
            >
                <ValueCropControl
                    range={valueRange}
                    setRange={setValueRange}
                    bounds={cropBounds}
                    unitConversion={unitConversion}
                    unitOpts={unitOpts}
                    dispUnit={dispCropUnit}
                />
                {(plotType === 'volume' || plotType === 'point-cloud') && (
                    <div className='pt-1 border-t border-border/40'>
                        <AxisCropper />
                    </div>
                )}
                <div className={plotType === 'volume' || plotType === 'point-cloud' ? '' : 'pt-1 border-t border-border/40'}>
                    <Masker />
                </div>
            </Section>

            {/* Section 3: Geography & Projection */}
            {borderCompatible && (
                <Section
                    title={zh ? '底图与经纬参考' : 'Geography & Projection'}
                    className='rounded-xl border border-border/50 bg-muted/30'
                >
                    {plotType === 'flat' ? <Reprojection /> : <CentralMeridianControl compact />}
                    {!isPC && (plotType === 'sphere' || plotType === 'flat' || plotType === 'volume') && (
                        <>
                            <SwitchField
                                id='smooth-seam-180'
                                label={zh ? '180° 接缝平滑' : '180° Seam Smooth'}
                                help={zh
                                    ? '仅做 GPU 实时视觉平滑，不修改原始文件，不影响点探针/剖面/统计数值；陆地与岛屿 NaN 保持原样。'
                                    : 'GPU-only temporary visual smoothing. Raw file & probe/section/analytics values remain untouched; land NaNs stay intact.'}
                                checked={smoothSeam180}
                                onChange={setSmoothSeam180}
                            />
                            <Hider show={smoothSeam180}>
                                <SliderField
                                    label={zh ? `平滑半宽 (±${smoothSeamWidthDeg.toFixed(1)}°)` : `Half-width (±${smoothSeamWidthDeg.toFixed(1)}°)`}
                                    min={0.5} max={5.0} step={0.5}
                                    value={smoothSeamWidthDeg}
                                    onChange={setSmoothSeamWidthDeg}
                                />
                            </Hider>
                        </>
                    )}
                    <div className='flex flex-col gap-2 pt-1.5 border-t border-border/40'>
                        <SwitchField
                            id='show-coastlines'
                            label={zh ? '显示海岸线' : 'Coastlines'}
                            checked={showCoastlines}
                            onChange={setShowCoastlines}
                            disabled={analysisMode && Boolean(axis)}
                        />
                        <SwitchField
                            id='show-borders'
                            label={zh ? '显示国界' : 'Country borders'}
                            checked={showBorders}
                            onChange={setShowBorders}
                            disabled={analysisMode && Boolean(axis)}
                        />
                        {plotType === 'sphere' && (
                            <>
                                <SwitchField
                                    id='show-land-basemap'
                                    label={zh ? '陆地底图' : 'Land basemap'}
                                    checked={showLandBasemap}
                                    onChange={setShowLandBasemap}
                                />
                                <SwitchField
                                    id='show-ocean-basemap'
                                    label={zh ? '海洋底图' : 'Ocean basemap'}
                                    checked={showOceanBasemap}
                                    onChange={setShowOceanBasemap}
                                />
                            </>
                        )}
                        <SwitchField
                            id='show-lakes'
                            label={zh ? '显示湖泊' : 'Lakes (polygons)'}
                            checked={showLakes}
                            onChange={setShowLakes}
                            disabled={analysisMode && Boolean(axis)}
                        />
                        <SwitchField
                            id='show-rivers'
                            label={zh ? '显示河流' : 'Rivers'}
                            checked={showRivers}
                            onChange={setShowRivers}
                            disabled={analysisMode && Boolean(axis)}
                        />
                        <Hider show={(showBorders || showCoastlines) && !(analysisMode && !axis)}>
                            <Group>
                                <ColorField label={t.borderColor} defaultValue={borderColor} onChange={handleColorChange(setBorderColor)} />
                            </Group>
                        </Hider>
                        <Popover>
                            <PopoverTrigger asChild>
                                <Button variant="secondary" size="sm" className='w-full h-7 text-xs cursor-pointer mt-0.5'>
                                    {t.adjustExtent}
                                </Button>
                            </PopoverTrigger>
                            <PopoverContent className="overflow-y-auto p-2 w-[280px] max-h-[70vh]">
                                <SpatialExtent />
                            </PopoverContent>
                        </Popover>
                    </div>
                </Section>
            )}

            {/* Section 4: Display & NaN */}
            {!isPC && (
                <Section
                    title={zh ? 'NaN 与像素显示' : 'Display & NaN'}
                    className='rounded-xl border border-border/50 bg-muted/30'
                >
                    <SliderField
                        label={t.nanTransparency}
                        min={0} max={1} step={0.05}
                        value={nanTransparency}
                        onChange={setNanTransparency}
                    />
                    <ColorField label={t.nanColor} defaultValue={nanColor} onChange={handleColorChange(setNanColor)} />
                    {!isTimeVolume && (
                        <SwitchField
                            id='interpolate-pixels'
                            label={t.interpolatePixels}
                            checked={interpPixels}
                            onChange={setInterpPixels}
                        />
                    )}
                </Section>
            )}
        </>
    );
};

function resetViz() {
    const ps = usePlotStore.getState();
    const gs = useGlobalStore.getState();
    usePlotStore.setState({
        timeScale: 1,
        valueRange: [0, 1],
        xRange: [-1, 1],
        yRange: [-1, 1],
        zRange: [-1, 1],
        transparency: 0,
        vTransferRange: false,
        vTransferScale: 1,
        sphereResolution: 10,
        displacement: 0,
        displaceFaces: false,
        fillValue: undefined,
        maskValue: 0,
        volumeBorderPlacement: 'auto',
        geoFocusExtent: { lon: null, lat: null },
    });
    if (gs.borderCompatible) {
        const { xIdx } = getAxisIndices();
        const xArr = gs.dimArrays[xIdx];
        const lonSpan = xArr && xArr.length >= 2 ? unwrapLonAxis(xArr).span : 0;
        const isGlobalGeo = Boolean(xArr && xArr.length >= 2) && (ps.is360Deg || lonSpan >= 345);
        if (isGlobalGeo) {
            const lon0 = Number.isFinite(ps.centralLon) ? ps.centralLon : DEFAULT_CENTRAL_LON;
            const eqcPreset = PROJECTION_PRESETS.find((p) => p.id === 'eqc');
            const projStr = eqcPreset
                ? eqcPreset.buildProj(lon0)
                : `+proj=eqc +lon_0=${lon0} +datum=WGS84 +units=m +no_defs`;
            usePlotStore.setState({
                preferredFlatPreset: 'eqc',
                nativeCRS: DEFAULT_NATIVE_CRS,
                destCRS: projStr,
            });
            reproject(ps.plotType === 'flat' ? 540 : undefined);
            return;
        }
    }
    resetProjection();
}

const AdjustPlot = () => {
    const { t } = useT();
    const zh = t.plot === '绘图';
    const popoverSide = usePanelSide();
    const [open, setOpen] = useState(false);
    const plotOn = useGlobalStore(s => s.plotOn);
    const plotType = usePlotStore(s => s.plotType);

    const viewSectionTitle = useMemo(() => {
        switch (plotType) {
            case 'volume':
                return zh ? '体渲染参数' : 'Volume View';
            case 'point-cloud':
                return zh ? '点云参数' : 'Point Cloud View';
            case 'sphere':
                return zh ? '球面参数' : 'Sphere View';
            case 'flat':
                return zh ? '平面参数' : 'Flat Map View';
            default:
                return t.plotSettings;
        }
    }, [plotType, zh, t.plotSettings]);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <PanelButton
                    icon={<HiAdjustmentsHorizontal className="size-7" />}
                    tooltip={t.plotSettings}
                    disabled={!plotOn}
                />
            </PopoverTrigger>
            <PopoverContent
                side={popoverSide}
                onOpenAutoFocus={(e) => e.preventDefault()} // Prevents tooltip from opening automatically
                className={`relative flex flex-col w-[288px] max-w-[calc(100vw-1.5rem)] p-0 rounded-xl border border-border/80 shadow-xl overflow-hidden mt-2 mr-1 ${popoverSide === 'top' ? 'mb-1' : ''}`}
            >
                {/* Clean sticky header */}
                <div className='flex items-center justify-between gap-2 px-3 py-2 border-b border-border/60 bg-muted/35'>
                    <div className='flex items-center gap-1.5 min-w-0'>
                        <span className='text-xs font-semibold tracking-tight text-foreground truncate'>
                            {t.plotSettings}
                        </span>
                        <span className='text-[10px] font-medium px-1.5 py-0.5 rounded bg-background/80 border border-border/60 text-muted-foreground shrink-0'>
                            {plotType === 'volume'
                                ? t.plotType_volume
                                : plotType === 'point-cloud'
                                    ? t.plotType_pointCloud
                                    : plotType === 'sphere'
                                        ? t.plotType_sphere
                                        : t.plotType_flat}
                        </span>
                    </div>
                    <div className='flex items-center gap-0.5 shrink-0'>
                        <QuickTip message={t.resetViz}>
                            <Button
                                variant='ghost'
                                size='icon'
                                className='size-7 rounded-lg cursor-pointer text-muted-foreground hover:text-foreground'
                                onClick={resetViz}
                                aria-label={t.resetViz}
                            >
                                <RxReset className='size-4' />
                            </Button>
                        </QuickTip>
                        <QuickTip message={t.closeSettings}>
                            <Button
                                variant="ghost"
                                size="icon"
                                className='size-7 rounded-lg cursor-pointer text-muted-foreground hover:text-foreground'
                                onClick={() => setOpen(false)}
                                aria-label={t.closeSettings}
                            >
                                <RiCloseLargeLine className="size-3.5" />
                            </Button>
                        </QuickTip>
                    </div>
                </div>

                {/* Scannable 4-category body */}
                <div className={`overflow-y-auto no-scrollbar p-2.5 space-y-2.5 ${popoverSide === 'top' ? 'max-h-[75vh]' : 'max-h-[68vh]'}`}>
                    {/* Section 1: View-specific Settings */}
                    <Section title={viewSectionTitle} className='rounded-xl border border-border/50 bg-muted/30'>
                        {plotType === 'volume' && <VolumeOptions />}
                        {plotType === 'point-cloud' && <PointOptions />}
                        {plotType === 'sphere' && <SphereOptions />}
                        {plotType === 'flat' && <FlatOptions />}
                    </Section>

                    {/* Sections 2, 3 & 4: Clipping, Geography & Display/NaN */}
                    <ClippingAndGeographySections />

                    {/* Single bottom full-reset action */}
                    <Button
                        variant='ghost'
                        size='sm'
                        className='w-full h-8 text-xs cursor-pointer gap-1.5 rounded-xl border border-border/60 text-muted-foreground hover:text-foreground hover:bg-muted/60'
                        onClick={performFullReset}
                    >
                        <RxReset className='size-3.5' />
                        {zh ? '一键恢复默认参数' : 'Reset All Defaults'}
                    </Button>
                </div>
            </PopoverContent>
        </Popover>
    );
};

export default AdjustPlot
