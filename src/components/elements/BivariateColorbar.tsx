import { useColormapStore } from '@/stores/ColormapStore'
import React, {useCallback, useEffect, useState, useMemo} from 'react'
import { useShallow } from 'zustand/shallow'
import { rgbToCss, hexToRgb, mixColors, lerpColor, lerp } from "@/lib/colorUtils";
import { BivariateCanvas } from './BivariateCanvas';
import {Button} from '@/components/ui'
import { TbLayoutNavbarCollapse } from "react-icons/tb";
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { linspace, clamp } from '@/lib/helpers';
import { Num2String, getDisplayUnitOpts } from './colorbarUtils';
import { applyDisplayUnitConversion } from '@/lib/unitConversion';
import { useIsMobile } from '@/hooks';
import { InfoViewer } from './InfoViewer'
import { useLanguageStore } from '@/lib/i18n';

interface BCbarProps{
    width: number,
    height: number;
    bivariateSelection: number;
    tickCount: number;
}

export const BivariateColorbar = ({width, height, bivariateSelection, tickCount} : BCbarProps) => {
    const zh = useLanguageStore((s) => s.language === 'zh');
    const {bottomLeft, topLeft, bottomRight, resolution, mixMode} = useColormapStore(useShallow(s => ({
        bottomLeft: s.bottomLeft, topLeft: s.topLeft, bottomRight: s.bottomRight, 
        resolution: s.resolution, mixMode: s.mixMode
    })))
    const {valueScales, scalingFactors, variable, variable2, shareScale, units} = useGlobalStore(useShallow(s => ({
        valueScales: s.valueScales, scalingFactors: s.scalingFactors, variable: s.variable, 
        variable2: s.variable2, shareScale: s.shareScale, units: s.units
    })));
    const {unitConversion, temporalMode, diffMeta} = usePlotStore(useShallow(s => ({
        unitConversion: s.unitConversion, temporalMode: s.temporalMode, diffMeta: s.diffMeta
    })));
    const {analysisMode, analysisInfo} = useAnalysisStore(useShallow(s => ({
        analysisMode: s.analysisMode, analysisInfo: s.analysisInfo
    })));
    const isMobile = useIsMobile();
    const [expandBivariate, setExpandBivariate] = useState(false);
    const [showInfo, setShowInfo] = useState(false)
    const canvasRef = React.useRef<HTMLCanvasElement>(null);

    const activeAnalysisOp = analysisMode
        ? (analysisInfo?.operation === 'Convolution' ? analysisInfo?.kernelOp : analysisInfo?.operation)
        : undefined;
    const unitOpts = useMemo(
        () => getDisplayUnitOpts(temporalMode, diffMeta?.op, activeAnalysisOp),
        [temporalMode, diffMeta?.op, activeAnalysisOp]
    );
    const convertVar2 = Boolean(shareScale || !units[0] || !units[1] || units[0] === units[1]);
    const toDispX = useCallback(
        (v: number) => applyDisplayUnitConversion(v, unitConversion, unitOpts),
        [unitConversion, unitOpts]
    );
    const toDispY = useCallback(
        (v: number) => (convertVar2 ? applyDisplayUnitConversion(v, unitConversion, unitOpts) : v),
        [convertVar2, unitConversion, unitOpts]
    );

    const { effX, effY } = useMemo(() => {
        const sf0 = Math.pow(10, scalingFactors[0] ?? 0);
        const sf1 = Math.pow(10, scalingFactors[1] ?? 0);
        const s0 = valueScales[0];
        const s1 = valueScales[1];
        const has0 = Boolean(s0 && Number.isFinite(s0.minVal) && Number.isFinite(s0.maxVal));
        const has1 = Boolean(s1 && Number.isFinite(s1.minVal) && Number.isFinite(s1.maxVal));
        const phys0 = has0 ? { min: s0.minVal * sf0, max: s0.maxVal * sf0 } : null;
        const phys1 = has1 ? { min: s1.minVal * sf1, max: s1.maxVal * sf1 } : null;
        if (shareScale && phys0 && phys1) {
            const shared = {
                min: Math.min(phys0.min, phys1.min),
                max: Math.max(phys0.max, phys1.max),
            };
            return { effX: shared, effY: shared };
        }
        return { effX: phys0, effY: phys1 };
    }, [valueScales, scalingFactors, shareScale]);

    const draw = useCallback(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const {width, height} = canvas
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        const c1 = hexToRgb(bottomLeft);
        const c2 = hexToRgb([bottomRight, topLeft][bivariateSelection] ?? bottomRight)

        const cell = width / resolution;

        ctx.clearRect(0, 0, width, height);

        for (let col = 0; col < resolution; col++) {
            const color = mixColors(c1, lerpColor(c1, c2, col/(resolution-1)), mixMode);
            ctx.fillStyle = rgbToCss(color);
            const px = col * cell;
            ctx.fillRect(px, 0, Math.ceil(cell), height);
        }
    }, [resolution, bottomLeft, bottomRight, topLeft, mixMode, width, height, bivariateSelection, expandBivariate]);
    useEffect(() => {
        draw();
    }, [draw]);

    const [locs, xVals, yVals] = useMemo(() => {
        const locs = linspace(0, 100, tickCount);
        const xvals = effX ? linspace(effX.min, effX.max, tickCount).map(toDispX) : null;
        const yvals = effY ? linspace(effY.min, effY.max, tickCount).map(toDispY) : null;
        return [locs, xvals, yvals] as const;
    }, [tickCount, effX, effY, toDispX, toDispY]);

    // When collapsed to 1D bar, horizontal ticks must follow the swapped bivariateSelection axis;
    // when expanded to the 2D bivariate matrix, X = var1 (horizontal) and Y = var2 (vertical).
    const bottomVals = expandBivariate ? xVals : (bivariateSelection === 1 ? yVals : xVals);

    const [divPos, setDivPos] = useState<[number, number]>([0,0])
    const [varVals, setVarVals] = useState<[number, number]>([0,0])
    
    const handleMouseMove = useCallback((e: React.PointerEvent<HTMLDivElement>): void =>{
        const rect = e.currentTarget.getBoundingClientRect();
        const thisWidth = Math.max(1, rect.width);
        const thisHeight = Math.max(1, rect.height || rect.width);
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        setDivPos([e.clientX, e.clientY]);
        const xFac = clamp(x / thisWidth, 0, 1);
        const yFac = 1 - clamp(y / thisHeight, 0, 1);
        const xVal = effX ? toDispX(lerp(effX.min, effX.max, xFac)) : NaN;
        const yVal = effY ? toDispY(lerp(effY.min, effY.max, yFac)) : NaN;
        setVarVals([xVal, yVal]);
    }, [effX, effY, toDispX, toDispY]);

    return (
        <div className='flex justify-center relative'
        >
            <InfoViewer show={showInfo} loc={divPos} vals={varVals}/>
        {expandBivariate 
            ? <>
                <div className='grid' >
                    <Button 
                        variant="ghost"
                        onClick={()=>setExpandBivariate(false)}
                    >
                        <TbLayoutNavbarCollapse />{zh ? '收起' : 'Shrink'}<TbLayoutNavbarCollapse />
                    </Button>
                    <div className='relative' 
                        onPointerEnter={()=>setShowInfo(true)}
                        onPointerLeave={()=> setShowInfo(false)}
                        onPointerMove={handleMouseMove}
                    >
                        <BivariateCanvas size={width} />
                        {/* Y Ticks */}
                        <div 
                          style={{
                          height:'100%',
                          top:'0%',
                          left:'0%',
                          position:'absolute',
                          textAlign:'right',
                        }}>
                          <h1 style={{
                            position:'absolute',
                            writingMode:'vertical-lr',
                            top:'50%',
                            left:'-4rem',
                            transform:'translateY(-50%)',
                            fontSize:isMobile ? '14px' : '20px'
                          }}>
                            {variable2}
                          </h1>
                          <div className='relative h-full w-12'>
                            {Array.from({length: tickCount}).map((_val,idx)=>(
                                <p
                                    key={idx}
                                    style={{
                                        bottom: `${locs[idx]}%`,
                                        position:'absolute',
                                        right:'100%',
                                        margin:0,
                                        whiteSpace: 'nowrap',
                                        transform:idx !== 0 ?'translateY(50%)' : ''
                                    }}
                                >{yVals && Number.isFinite(yVals[idx]) ? Num2String(yVals[idx]) : '—'}</p>
                            ))}
                          </div>
                        </div>
                    </div>
                </div>
            </>
            : <>
                <canvas
                    className='cursor-pointer'
                    ref={canvasRef}
                    width={width}
                    height={height}
                    onClick={()=> setExpandBivariate(true)}
                />
                
            </>
        }
        {/* X Ticks (follows swapped variable when collapsed, var1 when expanded) */}
        <div className='grid place-items-center'
          style={{
              top:'100%',
              position:'absolute',
              width:'100%'
          }}
        >
          <div className='relative w-full h-6'>
            {Array.from({length: tickCount}).map((_val,idx)=>(
                <p
                    key={idx}
                    style={{
                        left: `${locs[idx]}%`,
                        position:'absolute',
                        transform:'translateX(-50%)',
                    }}
                >{bottomVals && Number.isFinite(bottomVals[idx]) ? Num2String(bottomVals[idx]) : '—'}</p>
            ))}
          </div>
          {expandBivariate && <h1
            style={{
              fontSize:isMobile ? '14px' : '20px'
            }}
          >
            {variable}
          </h1>}
        </div>
      </div>
    )
}


