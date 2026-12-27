import { isDeltaFieldMode, isPercentFieldMode } from "@/lib/unitConversion";

export function Num2String(value: number){
    if (!Number.isFinite(value)) return String(value);
    // Snap sub-femto float jitter (e.g. -9.47e-21 from float16/linear rescaling of exact 0) cleanly to "0"
    if (value === 0 || Math.abs(value) < 1e-15) return "0";
    if (Math.abs(value) > 1e-3 && Math.abs(value) < 1e6){
        const rounded = parseFloat(value.toFixed(2));
        return Object.is(rounded, -0) ? "0" : rounded.toString();
    } else{
        return value.toExponential(2)
    }
}

export function normalizeDiffOpKey(op?: string | null): string | null {
    if (!op) return null;
    if (op === "sub" || op === "rsub" || op === "pct" || op === "avg") return op;
    if (op.includes("%") || op.toLowerCase().includes("pct")) return "pct";
    if (op.includes("B − A") || op.includes("B - A")) return "rsub";
    if (op.includes("A − B") || op.includes("A - B") || op.includes("−") || op.includes("-")) return "sub";
    return "avg";
}

export function getDisplayUnitOpts(
    temporalMode?: string,
    diffOp?: string | null
): { isDelta: boolean; isPercent: boolean } {
    const opKey = normalizeDiffOpKey(diffOp);
    return {
        isDelta: isDeltaFieldMode(temporalMode, opKey),
        isPercent: isPercentFieldMode(opKey),
    };
}

export const operationMap = {
    // Reductions
    Mean: "Mean",
    Min: "Min",
    Max: "Max",
    StDev: "StDev",
    LinearSlope: "Slope",
    // 3D Convolutions
    Mean3D: "Local Mean",
    Min3D: "Local Min",
    Max3D: "Local Max",
    StDev3D: "Local StDev",
    // 2D Convolutions
    Mean2D: "Local Mean",
    Min2D: "Local Min",
    Max2D: "Local Max",
    StDev2D: "Local StDev",
    // Multivariate
    Correlation2D: "R",
    Correlation3D: "Local R",
    TwoVarLinearSlope2D: "Slope",
    TwoVarLinearSlope3D: "Local Slope",
    Covariance2D: "Covariance",
    Covariance3D: "Covariance",
    // Special
    CUMSUM3D: "Cumulative Sum"
};

export const operationMapZh: Record<string, string> = {
    Mean: "均值",
    Min: "最小值",
    Max: "最大值",
    StDev: "标准差",
    LinearSlope: "线性斜率",
    Mean3D: "局部均值",
    Min3D: "局部最小",
    Max3D: "局部最大",
    StDev3D: "局部标准差",
    Mean2D: "局部均值",
    Min2D: "局部最小",
    Max2D: "局部最大",
    StDev2D: "局部标准差",
    Correlation2D: "相关系数 R",
    Correlation3D: "局部相关 R",
    TwoVarLinearSlope2D: "回归斜率",
    TwoVarLinearSlope3D: "局部斜率",
    Covariance2D: "协方差",
    Covariance3D: "协方差",
    CUMSUM3D: "累积和",
};

export function getOperationLabel(op: string | undefined, zh: boolean): string {
    if (!op) return "";
    if (zh && op in operationMapZh) return operationMapZh[op];
    if (op in operationMap) return operationMap[op as keyof typeof operationMap];
    return op;
}