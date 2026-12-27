import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { GetArray } from "@/data/zarr/GetArray";
import { ArrayMinMax, GetCurrentArray, calculateStrides } from "@/lib/helpers";
import { DataProcess } from "./webGPU";
import { ArrayToTexture } from "./textures";
import { usePlotStore } from "@/stores/PlotStore";
import { getValueScales } from "@/hooks";
import { useLanguageStore } from "@/lib/i18n";

export async function Analysis(){
	const { strides, dataShape, plotOn, useF16Textures, scalingFactors, setIsFlat, setStatus, setMainTextures, setValueScales, setScalingFactors } = useGlobalStore.getState()
    const { useTwo, variable2, analysisInfo, valueScalesOrig, originalScalingFactor, analysisStore, analysisMode, analysisArray, analysisShape,
        setValueScalesOrig, setAnalysisArray, setAnalysisMode, setAnalysisShape, setOriginalScalingFactor } = useAnalysisStore.getState()
    const {setPlotType} = usePlotStore.getState();
    const valueScales = getValueScales()
    if (!analysisInfo) return;
    const {operation, kernelOp, kernelShape, reverse, axis} = analysisInfo;
	if (!plotOn || !operation) return;
	const zh = useLanguageStore.getState().language === 'zh';
	const computingMsg = zh ? "正在计算..." : "Computing...";
	setStatus(computingMsg);
	try {
		// --- Fetch second variable if needed --- //
		let var2Data: ArrayBufferView | undefined;
		if (useTwo) {
			setStatus(zh ? "正在读取第二个变量..." : "Fetching second variable...");
			await GetArray(variable2);
			var2Data = GetCurrentArray(analysisStore, variable2);
			setStatus(computingMsg);
			if (!var2Data) {
				console.error("Failed to fetch data for the second variable.");
				return;
			}
		}

		// --- Define Shapes --- //
		// --- Dispatch GPU computation based on the operation --- //
		const inputArray = analysisMode ? analysisArray : await GetCurrentArray(analysisStore);
		const effInputShape = analysisMode && analysisShape.length > 0 ? analysisShape : dataShape;
		const dimInfo = analysisMode
			? { shape: effInputShape, strides: calculateStrides(effInputShape) }
			: { shape: dataShape, strides };
		// ---- 3. Process and Check --- //
		const result = await DataProcess(inputArray, var2Data, dimInfo, operation, kernelOp, kernelShape, axis, reverse);
		if (!result) {
			return;
		}
		const newArray = result.array;
		const thisShape = result.shape;
		const newScalingFactor = result.scalingFactor;
		if (originalScalingFactor === null) {
			setOriginalScalingFactor(scalingFactors[0] ?? 0);
		}
		if (!valueScalesOrig) {
			setValueScalesOrig(valueScales);
		}
		setScalingFactors([newScalingFactor]);
		setAnalysisShape(thisShape);
		// --- Value scaling logic --- //
		let minVal: number, maxVal: number;
		const needsRescale = ['Deviation', 'Linear', 'Covariance', 'CUMSUM3D'].some(op => operation.includes(op)) ||
			['Deviation', 'Linear', 'Covariance', 'CUMSUM3D'].some(op => kernelOp?.includes(op));
		const isCorrelation = operation.includes('Correlation') || kernelOp?.includes('Correlation');
		if (needsRescale) {
			[minVal, maxVal] = ArrayMinMax(newArray);
		} else if (isCorrelation) {
			[minVal, maxVal] = [-1, 1];
		} else {
			({ minVal, maxVal } = valueScales);
		}
		setValueScales([{ minVal, maxVal }]);
		const newTexture = ArrayToTexture({ data: newArray, shape: thisShape }, { minVal, maxVal }, useF16Textures);
		// --- Final state updates --- //
		setAnalysisArray(newArray);
		setAnalysisShape(thisShape);
		if (newTexture) {
			setMainTextures(newTexture);
		}
		const newFlat = thisShape.length === 2;
		setIsFlat(newFlat);
		setPlotType(newFlat ? 'flat' : 'volume');
		setAnalysisMode(true);
	} finally {
		setStatus(null);
	}
}