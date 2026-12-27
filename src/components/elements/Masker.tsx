import React, { useEffect, useMemo, useState } from 'react'
import {Select, SelectTrigger, SelectContent, SelectItem, SelectValue, Input, Button} from '@/components/ui'
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import {normalize, denormalize} from '@/lib/helpers'
import { usePlotStore } from '@/stores/PlotStore'
import { useShallow } from 'zustand/shallow'
import { useGlobalStore } from '@/stores/GlobalStore'
import { useIsMobile, useValueScales } from '@/hooks'
import { ChevronLeft } from 'lucide-react'
import { useT } from '@/lib/i18n'
import { applyDisplayUnitConversion, inverseDisplayUnitConversion } from '@/lib/unitConversion'
import { getDisplayUnitOpts } from './colorbarUtils'

export const Masker = () => {
    const { t } = useT();
    const {fillValue, maskValue, unitConversion, temporalMode, diffMeta, setFillValue} = usePlotStore(useShallow(s => ({
        fillValue: s.fillValue,
        maskValue: s.maskValue,
        unitConversion: s.unitConversion,
        temporalMode: s.temporalMode,
        diffMeta: s.diffMeta,
        setFillValue: s.setFillValue,
    })))
    const { bivariate, scalingFactors } = useGlobalStore(useShallow(s => ({
        bivariate: s.bivariate,
        scalingFactors: s.scalingFactors,
    })))
    const valueScales = useValueScales();
    const sf = Math.pow(10, scalingFactors[0] ?? 0);
    const unitOpts = useMemo(
        () => getDisplayUnitOpts(temporalMode, diffMeta?.op),
        [temporalMode, diffMeta?.op]
    );
    const dispFromNorm = (normVal: number | undefined): string => {
        if (normVal === undefined || !Number.isFinite(normVal)) return '';
        const rawStorage = denormalize(normVal, valueScales.minVal, valueScales.maxVal) as number;
        if (!Number.isFinite(rawStorage)) return '';
        const disp = applyDisplayUnitConversion(rawStorage * sf, unitConversion, unitOpts);
        return Number.isFinite(disp) ? String(parseFloat(disp.toPrecision(6))) : '';
    };
    const [inputStr, setInputStr] = useState<string>(() => dispFromNorm(fillValue));
    useEffect(() => {
        setInputStr(dispFromNorm(fillValue));
    }, [fillValue, valueScales.minVal, valueScales.maxVal, sf, unitConversion, unitOpts.isDelta, unitOpts.isPercent]);

    const parsedNorm = useMemo(() => {
        if (inputStr.trim() === '') return undefined;
        const n = parseFloat(inputStr);
        if (!Number.isFinite(n)) return undefined;
        const rawStorage = inverseDisplayUnitConversion(n, unitConversion, unitOpts) / sf;
        return normalize(rawStorage, valueScales.minVal, valueScales.maxVal) as number;
    }, [inputStr, unitConversion, unitOpts, sf, valueScales.minVal, valueScales.maxVal]);

    const [showMasks, setShowMasks] = useState(false)
    const masks = ["None", "Land", "Water"]
    const maskLabels: Record<string, string> = {
        None: t.maskNone,
        Land: t.maskLand,
        Water: t.maskWater,
    }
    const isMobile = useIsMobile();
    const popoverSide = isMobile ? "top" : "left";

    return (
        <Popover open={showMasks} onOpenChange={setShowMasks}>
            <PopoverTrigger asChild>
                <div className='flex items-center justify-between my-2'>
			<ChevronLeft className={`h-4 w-4 transition-transform duration-200 ${
				showMasks ? '' : 'rotate-180'} z-5`} />
			<Button
				variant='secondary'
				className="flex items-center flex-grow justify-center gap-2 my-[-10px] p-1 h-auto border-solid border-gray border-[1px]"
			>
				{t.masking}
			</Button>
			</div>
            </PopoverTrigger>
            <PopoverContent side={popoverSide}>
                <div className='grid grid-cols-[auto_40%] items-center gap-2 mt-2 text-left'>
                    {!bivariate &&  <><div className='flex'>
                        <label htmlFor="maskValue"><h1>{t.maskValue}</h1></label>
                        <Input
                            id='maskValue'
                            type='number'
                            step='any'
                            value={inputStr}
                            onChange={e => setInputStr(e.target.value)}
                        />
                    </div>
                    <Button
                        disabled={parsedNorm === fillValue}
                        className='cursor-pointer'
                        onClick={() => setFillValue(parsedNorm)}
                    >{t.setValue}
                    </Button></>
                    }
                    <h1>{t.maskFeature}</h1>
                    <Select 
                        onValueChange={e=>{
                            const idx = masks.indexOf(e)
                            usePlotStore.setState({maskValue:idx})
                        }}
                        value={masks[maskValue] ?? "None"}
                    >
                    <SelectTrigger className='w-[100%]'>
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {masks.map((val,idx)=>(
                        <SelectItem value={val} key={idx}>
                            {maskLabels[val]}
                        </SelectItem>
                        ))}
                    </SelectContent>
                    </Select>
                </div>
            </PopoverContent>
        </Popover>
        
    )
}


