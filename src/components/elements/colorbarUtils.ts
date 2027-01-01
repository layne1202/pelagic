import { isDeltaFieldMode, isPercentFieldMode, type DisplayUnitOptions } from "@/lib/unitConversion";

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

function isCorrelationOp(op?: string | null): boolean {
    if (!op) return false;
    const s = op.trim();
    if (!s) return false;
    return /^(?:correlation\w*|local\s*r|r)$/i.test(s) || /correlation/i.test(s) || s.includes("相关");
}

function isOffsetSuppressedOp(op?: string | null): boolean {
    if (!op) return false;
    const s = op.trim();
    if (!s) return false;
    return (
        /(?:stdev|standard\s*deviation|linear\s*slope|slope|covariance)/i.test(s) ||
        s.includes("标准差") ||
        s.includes("斜率") ||
        s.includes("协方差")
    );
}

export function getDisplayUnitOpts(
    temporalMode?: string,
    diffOp?: string | null,
    analysisOp?: string | null
): DisplayUnitOptions & { isDelta: boolean; isPercent: boolean } {
    if (temporalMode === "iso_depth" || temporalMode === "iso_thickness") {
        return {
            isDelta: false,
            isPercent: false,
            bypassConversion: true,
            overrideUnit: "m",
        };
    }
    if (temporalMode === "column_inventory") {
        return {
            isDelta: false,
            isPercent: false,
            disableOffset: true,
            unitSuffix: "·m",
        };
    }
    if (isCorrelationOp(analysisOp) || isCorrelationOp(temporalMode)) {
        return {
            isDelta: false,
            isPercent: false,
            bypassConversion: true,
            overrideUnit: "1",
        };
    }
    const opKey = normalizeDiffOpKey(diffOp);
    if (isPercentFieldMode(opKey)) {
        return {
            isDelta: false,
            isPercent: true,
            bypassConversion: true,
        };
    }
    return {
        isDelta:
            isDeltaFieldMode(temporalMode, opKey) ||
            temporalMode === "epoch_diff" ||
            isOffsetSuppressedOp(analysisOp) ||
            isOffsetSuppressedOp(temporalMode),
        isPercent: false,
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
    CUMSUM3D: "Cumulative Sum",
    // Temporal & Vertical Diagnostics
    climatology: "Climatology",
    anomaly: "Anomaly",
    detrended: "Detrended",
    annual: "Long-term Mean",
    djf: "DJF Mean",
    mam: "MAM Mean",
    jja: "JJA Mean",
    son: "SON Mean",
    trend: "Trend (/10yr)",
    epoch_diff: "Epoch Diff",
    vertical_mean: "Vertical Mean",
    column_inventory: "Column Inventory",
    iso_depth: "Isosurface Depth",
    iso_thickness: "Isosurface Thickness",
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
    climatology: "月气候态",
    anomaly: "去季节距平",
    detrended: "去趋势残差",
    annual: "多年平均",
    djf: "DJF 冬季平均",
    mam: "MAM 春季平均",
    jja: "JJA 夏季平均",
    son: "SON 秋季平均",
    trend: "线性趋势 (/10yr)",
    epoch_diff: "时期差值",
    vertical_mean: "垂向平均",
    column_inventory: "柱积分",
    iso_depth: "等值面深度",
    iso_thickness: "等值层厚度",
};

export function getOperationLabel(op: string | undefined, zh: boolean): string {
    if (!op) return "";
    if (zh && op in operationMapZh) return operationMapZh[op];
    if (op in operationMap) return operationMap[op as keyof typeof operationMap];
    return op;
}

/**
 * Only suppress geographic Y-flip on FlatMap when a non-geographic axis reduction (axis=1 or 2)
 * replaces yArray with the Z axis; derived 2D/3D lat-lon maps (axis=null/0) keep flipY.
 */
export function shouldFlipFlatY(
    analysisMode: boolean,
    analysisAxis: number | null | undefined,
    flipY: boolean
): boolean {
    return !(analysisMode && Boolean(analysisAxis)) && flipY;
}