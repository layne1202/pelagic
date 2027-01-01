import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useGlobalStore } from "@/stores/GlobalStore";
import { GetArrayReadOnly } from "@/data/zarr/GetArray";
import { ArrayMinMax, GetCurrentArray, calculateStrides } from "@/lib/helpers";
import { DataProcess } from "./webGPU";
import { ArrayToTexture } from "./textures";
import { usePlotStore } from "@/stores/PlotStore";
import { getValueScales } from "@/hooks";
import { useLanguageStore } from "@/lib/i18n";
import { showToast } from "@/lib/toast";

export async function Analysis(){
	const { strides, dataShape, plotOn, useF16Textures, scalingFactors, setIsFlat, setStatus, setMainTextures, setValueScales, setScalingFactors } = useGlobalStore.getState()
	const { useTwo, variable2, analysisInfo, valueScalesOrig, originalScalingFactor, analysisStore, analysisMode, analysisArray, analysisShape,
		setValueScalesOrig, setAnalysisArray, setAnalysisMode, setAnalysisShape, setAnalysisDepthRange, setOriginalScalingFactor } = useAnalysisStore.getState()
	const { setPlotType, setUseOrtho } = usePlotStore.getState();
	const valueScales = getValueScales()
	if (!analysisInfo) return;
	const {operation, kernelOp, kernelShape, reverse, axis} = analysisInfo;
	if (!plotOn || !operation) return;
	const zh = useLanguageStore.getState().language === 'zh';
	const computingMsg = zh ? "正在计算..." : "Computing...";
	setStatus(computingMsg);
	try {
		const inputArray = analysisMode && analysisArray.length > 1 ? analysisArray : await GetCurrentArray(analysisStore);
		const effInputShape = analysisMode && analysisShape.length > 0 ? analysisShape : dataShape;
		const dimInfo = analysisMode && analysisShape.length > 0
			? { shape: effInputShape, strides: calculateStrides(effInputShape) }
			: { shape: dataShape, strides };

		// --- Fetch second variable if needed --- //
		let var2Data: ArrayBufferView | undefined;
		let var2Scaling = 0;
		if (useTwo) {
			if (!variable2 || variable2 === 'Default') {
				showToast(zh ? "请先选择第二个变量" : "Please select a second variable", "warn");
				return;
			}
			setStatus(zh ? "正在读取第二个变量..." : "Fetching second variable...");
			const fetched2 = await GetArrayReadOnly(variable2);
			var2Scaling = fetched2?.scalingFactor ?? 0;
			var2Data = fetched2?.data;
			setStatus(computingMsg);
			if (!var2Data || !fetched2) {
				showToast(zh ? "读取第二个变量失败" : "Failed to fetch second variable", "warn");
				return;
			}
			const inLen = (inputArray as Float32Array).length ?? 0;
			const v2Len = (var2Data as Float32Array).length ?? 0;
			const squeeze1 = (s: number[]) => s.filter((d) => d !== 1);
			const s1 = squeeze1(effInputShape);
			const s2 = squeeze1(fetched2.shape);
			const shapeMatches =
				inLen === v2Len &&
				s1.length === s2.length &&
				s1.every((d, i) => d === s2[i]);
			if (!shapeMatches) {
				showToast(
					zh
						? `变量维度不一致（主变量 ${effInputShape.join("×")}，第二变量 ${fetched2.shape.join("×")}）`
						: `Shape mismatch: primary (${effInputShape.join("x")}) vs secondary (${fetched2.shape.join("x")})`,
					"warn"
				);
				return;
			}
		}

		// --- Dispatch GPU computation based on the operation --- //
		const result = await DataProcess(inputArray, var2Data, dimInfo, operation, kernelOp, kernelShape, axis, reverse);
		if (!result) {
			return;
		}
		const newArray = result.array;
		const thisShape = result.shape;
		const inputSf = scalingFactors[0] ?? 0;
		if (originalScalingFactor === null) {
			setOriginalScalingFactor(inputSf);
		}
		if (!valueScalesOrig) {
			setValueScalesOrig(valueScales);
		}

		// Preserve physical scaling exponent accurately across all statistical ops
		const isCorrelation = operation.includes('Correlation') || Boolean(kernelOp?.includes('Correlation'));
		const isCovariance = operation.includes('Covariance') || Boolean(kernelOp?.includes('Covariance'));
		const isTwoVarSlope = useTwo && (operation.includes('Linear') || Boolean(kernelOp?.includes('Linear')));
		let outScaling = inputSf;
		if (isCorrelation) {
			outScaling = 0;
		} else if (isCovariance) {
			outScaling = inputSf + var2Scaling;
		} else if (isTwoVarSlope) {
			outScaling = inputSf - var2Scaling;
		} else if (operation === 'CUMSUM3D') {
			outScaling = inputSf + result.scalingFactor;
		}
		setScalingFactors([outScaling]);
		setAnalysisShape(thisShape);
		setAnalysisDepthRange(null);

		// --- Value scaling logic --- //
		let minVal: number, maxVal: number;
		const needsRescale = ['Deviation', 'Linear', 'Covariance', 'CUMSUM3D', 'Mean', 'Min', 'Max'].some(op => operation.includes(op)) ||
			['Deviation', 'Linear', 'Covariance', 'CUMSUM3D', 'Mean', 'Min', 'Max'].some(op => kernelOp?.includes(op));
		if (isCorrelation) {
			[minVal, maxVal] = [-1, 1];
		} else if (needsRescale) {
			[minVal, maxVal] = ArrayMinMax(newArray);
		} else {
			({ minVal, maxVal } = valueScales);
		}
		if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
			minVal = 0;
			maxVal = 1;
		} else if (minVal === maxVal) {
			minVal -= 1;
			maxVal += 1;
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
		setUseOrtho(newFlat);
		usePlotStore.setState({
			temporalMode: 'raw',
			temporalSigMask: null,
			cScale: 1,
			cOffset: 0,
		});
		setAnalysisMode(true);
	} finally {
		setStatus(null);
	}
}
