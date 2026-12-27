'use client';

import React, { useEffect, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useGlobalStore } from '@/stores/GlobalStore';
import { useZarrStore } from '@/stores/ZarrStore';
import { useShallow } from 'zustand/shallow';
import '../css/MainPanel.css';
import { PiMathOperationsBold } from "react-icons/pi";
import { X } from "lucide-react";
import {Hider, KernelVisualizer, QuickTip, Button, Input} from "@/components/ui";
import { BsFillQuestionCircleFill, BsBoxArrowLeft } from "react-icons/bs";
import { Switch } from '@/components/ui/switch';
import { HandleKernelNums } from '@/lib/helpers';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { RxReset } from "react-icons/rx";
import { Analysis } from '@/gpu/Analysis';
import { createDataTexture } from '@/gpu/textures';
import { usePlotStore } from '@/stores/PlotStore';
import { useColormapStore } from '@/stores/ColormapStore';
import { translateOp, useT } from '@/lib/i18n';

const singleVarReductionOps = ['Mean', 'Min', 'Max', 'Standard Deviation', 'Linear Slope']

const singleVarOps = ['Mean', 'Min', 'Max', 'Standard Deviation']

const multiVarOps = ['Correlation', 'Linear Slope', 'Covariance']

const webGPUError = <div className="m-0 p-5 font-sans flex-column justify-center items-center">
    <span className="text-5xl mb-4 block self-center">⚠️</span>
    <h1 className="text-2xl font-bold mb-4">WebGPU Not Available</h1>
    <p className="text-base leading-relaxed mb-1 opacity-95">
      WebGPU is not supported or enabled in your current browser. This feature is required for GPU-accelerated computing.
    </p>

    <div className="bg-[--card] bg-opacity-15 rounded-xl border border-[--secondary] p-3 border-opacity-20">
      <h3 className="m-0 mb-4 text-lg font-semibold">Try These Solutions:</h3>
      <ul className="suggestion-list">
        <li>Switch to a Chrome-based browser (Chrome, Edge, Brave)</li>
        <li>Use Safari on macOS (version 14.1 or later)</li>
        <li>Enable WebGPU in your browser&apos;s experimental features</li>
        <li>Update your browser to the latest version</li>
      </ul>
    </div>
  </div>

// Used for 2D CUMSUM to align the axis to the reduced plots axis
const newToOrig = (origIdx:number, reducedIdx: number | null) => reducedIdx ? 
	origIdx < reducedIdx ? origIdx : origIdx - 1
	: origIdx

const AnalysisOptions = () => {
	const { t } = useT();
	const zh = t.plot === "绘图";
	const {plotOn, variable, variables, dimNames, activeIndices, initStore, isFlat, zMeta, dataShape, setTimeSeries, setValueScales, setScalingFactors} = useGlobalStore(useShallow(s => ({
		plotOn: s.plotOn, variable: s.variable, variables: s.variables, dimNames: s.dimNames, 
		activeIndices: s.activeIndices, initStore: s.initStore, isFlat: s.isFlat, zMeta: s.zMeta, dataShape: s.dataShape,
		setTimeSeries: s.setTimeSeries, setValueScales: s.setValueScales, setScalingFactors: s.setScalingFactors})));
	const previousStore = useRef<string>(initStore)
	const [incompatible, setIncompatible] = useState(false); 
	const [operation, setOperation] = useState<string | undefined>(undefined)
	const [showError, setShowError] = useState<boolean>(false);
	const [kernelOp, setKernelOp] = useState<string | undefined>(undefined)
	const [kernelSize, setKernelSize] = useState(3);
	const [kernelDepth, setKernelDepth] = useState(3);
	const [newDim, setNewDim] = useState(0)
	const [reverse, setReverse] = useState(false);
	const [var2Query, setVar2Query] = useState("");
	const {useTwo, 
		variable2, analysisMode, valueScalesOrig, analysisDim, originalScalingFactor, showAnalysisPanel,
		setAxis, setUseTwo,	setVariable2, setAnalysisMode, setShowAnalysisPanel,
		setAnalysisStore, setAnalysisDim, setAnalysisInfo
	} = useAnalysisStore(useShallow(s => s));
	const reFetch = useZarrStore(s => s.reFetch)
	
	useEffect(() => {
		const checkWebGPU = async () => {
			if (!navigator.gpu){
				setShowError(true);
				return;
			}
			try {
				await navigator.gpu.requestAdapter();
				setShowError(false);
			} catch {setShowError(true);}
		};
		checkWebGPU();
	}, [plotOn]);

	useEffect(()=>{ // Changing stores makes it so you can't use two variable operations.
		setIncompatible(initStore != previousStore.current)
	},[initStore])

	useEffect(()=>{ // When data is downloaded (indicated by changes in refetch) The newly plotted and any future variables are compatible until initStore changes. 
		setIncompatible(false);
		previousStore.current = initStore
		setAnalysisStore(initStore)
	},[reFetch])

	useEffect(()=>{
		setKernelDepth(isFlat ? 1 : 3)
	},[isFlat])

	useEffect(()=>{
		setKernelOp(undefined)
		setOperation(undefined)
		setAnalysisMode(false)
	},[variable])

	if (!showAnalysisPanel || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/35 backdrop-blur-[2px] p-4"
      onClick={(e) => { if (e.target === e.currentTarget) setShowAnalysisPanel(false); }}
    >
      <div className="analysis-info relative select-none w-[min(360px,92vw)] max-h-[86vh] overflow-y-auto rounded-2xl border border-border/70 bg-popover/95 backdrop-blur-xl shadow-2xl p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between border-b border-border/50 pb-2.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <PiMathOperationsBold className="size-4 text-sky-600 dark:text-sky-400" />
            <span>{t.applyOperations}</span>
          </div>
          <button
            type="button"
            onClick={() => setShowAnalysisPanel(false)}
            className="h-7 w-7 rounded-lg flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted/60 cursor-pointer transition-colors"
            aria-label="Close"
          >
            <X className="size-4" />
          </button>
        </div>
          {showError ? (
            <div className="m-0 p-5 font-sans flex-column justify-center items-center">
              <span className="text-5xl mb-4 block self-center">⚠️</span>
              <h1 className="text-2xl font-bold mb-4">{t.webgpuNotAvailable}</h1>
              <p className="text-base leading-relaxed mb-1 opacity-95">{t.webgpuReqDesc}</p>
            </div>
          ) : (
            <>
              {!isFlat &&
                <Button
				variant='secondary'
                disabled={incompatible}
                onClick={() => {
                  setUseTwo(!useTwo);
                }}
              >
                {useTwo ? t.useOneVar : t.useTwoVars}
              </Button>}

			  {/* MAIN GRID */}
              <div className='grid grid-cols-[70px_auto] place-items-center gap-2'>
				{/* CURRENT VARIABLE */}
                <h1>{t.currentVariable}</h1>
				<div className='flex w-full'>
					{analysisMode ?
					<>
					<div className='rounded-[6px] self-center relative border border-gray-150 py-[5px] px-1'>
						<div className='flex px-4 items-center'>
							<span className='pr-2'>{t.current}</span> 
							<QuickTip message={t.currentTip}>
								<BsFillQuestionCircleFill/>
							</QuickTip>
						</div>
					</div>
					<Button
						variant='ghost'
						className='pl-4 ml-4 cursor-pointer'
						onClick={()=>{
							const p = usePlotStore.getState();
							const om = p.origFieldMeta;
							useAnalysisStore.setState({
								analysisMode: false,
								analysisArray: new Uint8Array(1),
								analysisShape: [],
								analysisDepthRange: null,
								analysisDim: null,
								valueScalesOrig: null,
								originalScalingFactor: null,
								analysisInfo: undefined,
							});
							if (om) {
								setScalingFactors([om.scaling]);
								setValueScales([{ minVal: om.minVal, maxVal: om.maxVal }]);
								const cm = useColormapStore.getState();
								cm.setFlipColormap(om.flipColormap);
								cm.setColormapName(om.colormapName);
								if (om.plotType) {
									p.setPlotType(om.plotType);
									if (om.useOrtho !== undefined) p.setUseOrtho(om.useOrtho);
								}
								p.setOrigFieldMeta(null);
							} else {
								setScalingFactors([originalScalingFactor ?? 0]);
								if (valueScalesOrig) setValueScales([valueScalesOrig]);
							}
							usePlotStore.setState({ temporalMode: 'raw', temporalSigMask: null, cScale: 1, cOffset: 0, zRange: [-1, 1] });
							const isEffectivelyFlat = dataShape.length === 2 || (dataShape.length === 3 && dataShape.includes(1));
							useGlobalStore.getState().setIsFlat(isEffectivelyFlat);
							createDataTexture();
						}}
					>
						<RxReset />
					</Button>
					</>
					:
					<div className='rounded-[6px] w-full border border-grey-150 py-[5px] justify-center px-2'>
						{variable}
					</div>					
					}
				</div>
				<Hider className='col-span-2 w-full' show={useTwo}>
					<div className='grid grid-cols-[70px_auto] place-items-center gap-2'>
						<h1>{t.secondVariable}</h1>
						<div className='w-full space-y-1'>
							{variables.length > 10 && (
								<Input
									type='text'
									value={var2Query}
									onChange={(e) => setVar2Query(e.target.value)}
									placeholder={zh ? "搜索变量名…" : "Search variable…"}
									className='h-7 text-xs px-2'
								/>
							)}
							<Select 
								value={variable2 ?? ""}
								onValueChange={setVariable2}
							>
							<SelectTrigger className='w-full'>
								<SelectValue placeholder={t.selectPlaceholder} />
							</SelectTrigger>
							<SelectContent position="popper" className="max-h-60">
								{(() => {
									const curMeta = (zMeta as any[])?.find((m) => m?.name === variable);
									const curSpatial = Array.isArray(curMeta?.shape) ? curMeta.shape.slice(-2).join("×") : "";
									const q = var2Query.trim().toLowerCase();
									const filtered = variables.filter((iVar) => {
										if (iVar === variable) return false;
										if (!q) return true;
										const m = (zMeta as any[])?.find((x) => x?.name === iVar);
										const ln = String(m?.attributes?.long_name ?? "").toLowerCase();
										return iVar.toLowerCase().includes(q) || ln.includes(q);
									});
									// Sort same-spatial-shape variables to top so compatible choices appear first
									const sorted = [...filtered].sort((a, b) => {
										if (!curSpatial) return 0;
										const sa = ((zMeta as any[])?.find((x) => x?.name === a)?.shape ?? []).slice(-2).join("×") === curSpatial ? 0 : 1;
										const sb = ((zMeta as any[])?.find((x) => x?.name === b)?.shape ?? []).slice(-2).join("×") === curSpatial ? 0 : 1;
										return sa - sb;
									});
									if (sorted.length === 0) {
										return (
											<div className="px-2 py-1.5 text-xs text-muted-foreground">
												{zh ? "无匹配变量" : "No matching variables"}
											</div>
										);
									}
									return sorted.map((iVar) => {
										const m = (zMeta as any[])?.find((x) => x?.name === iVar);
										const sh = Array.isArray(m?.shape) ? ` [${m.shape.join("×")}]` : "";
										return (
											<SelectItem key={iVar} value={iVar}>
												{iVar}{sh}
											</SelectItem>
										);
									});
								})()}
							</SelectContent>
							</Select>
						</div>
					</div>
				</Hider>
				{/* OPERATION TYPE */}
				<h1>{t.operation}</h1>
				{useTwo ? 
				<Select value={operation} onValueChange={setOperation}>
					<SelectTrigger className='w-full'>
						<SelectValue placeholder={t.selectPlaceholder}/>
					</SelectTrigger>
					<SelectContent>
						{/* DIM Reduction */}
						<SelectGroup>
						<SelectLabel>{t.dimReduction}</SelectLabel>
						{multiVarOps.map((op, idx) => (
							<SelectItem key={idx} value={op.trim()}>
							{translateOp(op, t)}
							</SelectItem>
						))}
						</SelectGroup>
						{/* THREE DIM */}
						<SelectGroup>
						<SelectLabel>{t.threeDimensional}</SelectLabel>
						<SelectItem value="Convolution">{translateOp("Convolution", t)}</SelectItem>
						</SelectGroup>
					</SelectContent>
				</Select>
				:
				<Select value={operation} onValueChange={setOperation}>
					<SelectTrigger className='w-full'>
						<SelectValue placeholder={t.selectPlaceholder}/>
					</SelectTrigger>
					<SelectContent>
						{!isFlat &&
						<SelectGroup>
							<SelectLabel>{t.dimReduction}</SelectLabel>
							{singleVarReductionOps.map((op, idx) => (
								<SelectItem key={idx} value={op.trim()}>
									{translateOp(op, t)}
								</SelectItem>
							))}
						</SelectGroup>}
						<SelectGroup>
							<SelectLabel>{t.keepDims}</SelectLabel>
							<SelectItem value={`Convolution`}>{translateOp("Convolution", t)}</SelectItem>
							<SelectItem value="CUMSUM3D">{translateOp("CUMSUM3D", t)}</SelectItem>
						</SelectGroup>
					</SelectContent>
				</Select>
				}
				{/* CONVOLUTION */}
				{(operation != 'Convolution') && <>
					<h1>{t.axisLabel}</h1>
					<div className='flex justify-between w-full'>
						<Select value={String(newDim)} onValueChange={e => setNewDim(parseInt(e))}>
							<SelectTrigger className='w-full' style={{ width: ['CUMSUM3D', 'Linear Slope'].includes(operation as string) ? '50%' : '100%'}}>
								<SelectValue placeholder={t.selectAxis}/>
							</SelectTrigger>
							<SelectContent position="popper">
								{activeIndices.map((origIdx, dataShapeIdx) => ( dataShapeIdx != analysisDim &&
								<SelectItem key={dataShapeIdx} value={String(dataShapeIdx)}>
									{dimNames[origIdx]}
								</SelectItem>
								))}
							</SelectContent>
						</Select>
						{['CUMSUM3D', 'Linear Slope'].includes(operation as string) && 
						<QuickTip message={t.swapDir}>
							<div className='flex justify-around w-[50%] items-center '>
								<label htmlFor="reverse-axis" style={{textAlign:'left'}}>{t.rev}</label>
								<Switch id='reverse-axis' checked={reverse} onCheckedChange={()=> {setReverse(x => !x)}}/>
							</div>
						</QuickTip>
						}
					</div>
				</>}
				{/* KERNEL OPERATIONS */}
				{operation == 'Convolution' &&
				<>
				<h1>{t.kernelOp}</h1>
				<Select 
					value={kernelOp}
					onValueChange={setKernelOp}
				>
					<SelectTrigger className='w-full'>
						<SelectValue placeholder={t.selectPlaceholder} />
					</SelectTrigger>
					<SelectContent>
						{useTwo && multiVarOps.map((op, idx) =>  (
							<SelectItem key={idx} value={op.trim()}>
								{translateOp(op, t)}
							</SelectItem>
							)
						)}
						{!useTwo && singleVarOps.map((op, idx) =>  (
								<SelectItem key={idx} value={op.trim()}>
									{translateOp(op, t)}
								</SelectItem>
						))}
					</SelectContent>
				</Select>
				<h1>{t.kernelSize}</h1>
				<div className={`grid grid-cols-${isFlat ? 1 : 2} w-full`}>
					<div>
						<h2>{t.size}</h2>
						<Input type='number' min='1' step='2' value={String(kernelSize)} 
							onChange={e=>setKernelSize(parseInt(e.target.value))}
							onBlur={e=>setKernelSize(HandleKernelNums(e.target.value))}
						/>
					</div>
					{!isFlat && <div>
						<h2>{t.depth}</h2>
						<Input type='number' min='1' step='2' value={String(kernelDepth)} 
							onChange={e=>setKernelDepth(parseInt(e.target.value))}
							onBlur={e=>setKernelDepth(HandleKernelNums(e.target.value))}
						/>
					</div>}
				</div>
				<div className='col-span-2 w-full place-items-center'>
					<KernelVisualizer size={Math.min(kernelSize,15)} depth={Math.min(kernelDepth, 15)} />
				</div>
				</> }
			</div>
              <Button
                onClick={()=>{
                  setShowAnalysisPanel(false);
                  useAnalysisStore.setState({useEditor:true})
                }}
                className='cursor-pointer'
              >
                <BsBoxArrowLeft /> {t.openShaderEditor}
              </Button>
              <Button
                className="cursor-pointer active:scale-[0.95]"
                disabled={
                  !operation ||
                  (operation === 'Convolution' && !Boolean(kernelOp)) ||
                  (useTwo && (!variable2 || variable2 === 'Default' || variable2 === variable))
                }
                variant='default'
                onClick={() => {
                  const isKeepDims = ['CUMSUM3D', 'Convolution'].includes(operation as string);
                  setAxis((operation == 'CUMSUM3D') ? newToOrig(newDim, analysisDim) : newDim);
                  setAnalysisDim(isKeepDims ? analysisDim : (analysisDim ?? newDim));
                  setTimeSeries({});
                  setAnalysisInfo({
                    operation,
                    kernelOp,
                    axis: newDim,
                    reverse,
                    kernelShape:{
                      size: kernelSize,
                      depth: kernelDepth
                    }
                  });
                  Analysis();
                  setShowAnalysisPanel(false);
                }}
              >
                {t.execute}
              </Button>
            </>
          )}
      </div>
    </div>,
    document.body
  );
};

export default AnalysisOptions;