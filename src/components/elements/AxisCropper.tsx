import React, { useMemo, useState } from 'react'
import { usePlotStore } from '@/stores/PlotStore'
import { useShallow } from 'zustand/shallow'
import { useGlobalStore } from '@/stores/GlobalStore'
import { useDimAxis, useAxisIndices, useIsMobile } from '@/hooks'
import { ChevronLeft } from 'lucide-react'
import { MinMaxSlider } from '@/components/layout/MainPanel/AdjustPlot'
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import { Button } from '@/components/ui';
import { useT } from '@/lib/i18n';
import { computeVolumeLonShift, shiftedColToRawCol } from '@/data/geo/projectionPresets';

export const AxisCropper = () => {
	const { t } = useT();
  	const {xRange, yRange, zRange, plotType, is360Deg, centralLon, setXRange, setYRange, setZRange} = usePlotStore(useShallow(s => ({
		xRange:s.xRange, yRange:s.yRange, zRange:s.zRange,
		plotType: s.plotType, is360Deg: s.is360Deg, centralLon: s.centralLon,
		setXRange:s.setXRange, setYRange:s.setYRange, setZRange:s.setZRange
	})))
	const defaultScales = {minVal: 0, maxVal: 0} //This is fed into MinMax as it is required but overwritten if an array is present
	const {xArray, yArray, zArray} = useDimAxis()
	const {axisDimNames, axisDimUnits, isFlat} = useGlobalStore(useShallow(s => ({
		axisDimNames: s.axisDimNames, axisDimUnits:s.axisDimUnits, isFlat: s.isFlat
	})))
	const {xIdx, yIdx, zIdx} = useAxisIndices()
    const [showCrop, setShowCrop] = useState(false)
	const isMobile = useIsMobile();
	const popoverSide = isMobile ? "top" : "left";

	// Match GPU volumeLonShift (e.g. 160°W centering) so X crop slider labels align 1:1 with the 3D cube
	const displayXArray = useMemo(() => {
		if (
			isFlat ||
			(plotType !== 'volume' && plotType !== 'point-cloud') ||
			!xArray ||
			xArray.length < 2
		) {
			return xArray;
		}
		const lonShift = computeVolumeLonShift({
			lonMinDeg: Number(xArray[0]),
			lonMaxDeg: Number(xArray[xArray.length - 1]),
			is360Deg,
			centralLon,
		});
		if (!lonShift) return xArray;
		const n = xArray.length;
		const shifted = new Array<number>(n);
		for (let i = 0; i < n; i++) {
			shifted[i] = Number(xArray[shiftedColToRawCol(i, n, lonShift)]);
		}
		return shifted;
	}, [isFlat, plotType, xArray, is360Deg, centralLon]);

  return (
    <Popover open={showCrop} onOpenChange={setShowCrop}>
		<PopoverTrigger asChild>
			<div className='flex items-center justify-between mb-2'>
			<ChevronLeft className={`h-4 w-4 transition-transform duration-200 ${
				showCrop ? '' : 'rotate-180'} z-5`} />
			<Button
				variant='secondary'
				className="flex items-center flex-grow justify-center gap-2 my-[-10px] p-1 h-auto border-solid border-gray border-[1px]"
			>
				{t.axisCropping}
			</Button>
			</div>
		</PopoverTrigger>
		<PopoverContent side={popoverSide}>
			<div className="flex flex-col gap-6 items-center mx-2">
				<div className="flex flex-col w-full">
					<div className="flex flex-col items-center gap-2">
						<div className='grid w-[100%] place-items-center'>
							<h2>{axisDimNames[xIdx]}</h2>
							<MinMaxSlider 
							range={xRange} 
							setRange={setXRange} 
							valueScales={defaultScales} 
							array={displayXArray} 
							units={axisDimUnits[xIdx]}
							/>
						</div>
						<div className='grid w-[100%] place-items-center'>
							<h2>{axisDimNames[yIdx]}</h2>
							<MinMaxSlider 
							range={yRange} 
							setRange={setYRange} 
							valueScales={defaultScales} 
							array={yArray} 
							units={axisDimUnits[yIdx]}
							/>
						</div>
						<div className='grid w-[100%] place-items-center'>
							<h2>{axisDimNames[zIdx]}</h2>
							<MinMaxSlider 
							range={zRange} 
							setRange={setZRange} 
							valueScales={defaultScales} 
							array={zArray} 
							units={axisDimUnits[zIdx]}
							/>
						</div>
					</div>
				</div>
			</div>
		</PopoverContent>
	</Popover>
  )
}
