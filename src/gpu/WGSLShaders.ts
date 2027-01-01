export type Precision = 'f16' | 'f32';


export const createShaders = (precision: Precision, wgs: {wgx: number, wgy:number, wgz:number}) => {
    /// Install WGSL Literal extension in VS code for syntax highlighting

    const enableF16 = precision === 'f16' ? 'enable f16;' : '';
    const {wgx, wgy, wgz} = wgs;
    const isNaNFunc = /* WGSL */`
            fn isNaN(val: f32) -> bool {
                let bits = bitcast<u32>(val);
                // If the exponent is all 1s (0x7f800000), it's either NaN or Infinity
                return (bits & 0x7f800000u) == 0x7f800000u;
            }
        `

    // #region BOILERPLATES
    //They are untabbed for formatting reasons in the editor
    const ReductionBoilerPlate = /* WGSL */`
    ${enableF16}
    struct Params {
        zStride: u32,
        yStride: u32,
        xStride: u32,
        xSize: u32,
        ySize: u32,
        reduceDim: u32,
        dimLength: u32,
    };
    @group(0) @binding(0) var<storage, read> inputData: array<${precision}>;
    @group(0) @binding(1) var<storage, read_write> outputData: array<${precision}>;
    @group(0) @binding(2) var<uniform> params: Params;

    ${isNaNFunc}

    @compute @workgroup_size(16, 16, 1)
    fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
        let zStride = params.zStride;
        let yStride = params.yStride;
        let xStride = params.xStride;
        let xSize = params.xSize;
        let ySize = params.ySize;
        let reduceDim = params.reduceDim;
        let dimLength = params.dimLength;
                        
        let outX = global_id.x;
        let outY = global_id.y;
        
        if (outX >= xSize || outY >= ySize) {
            return;
        }
        `
    const ConvolutionBoilerPlate = /* WGSL */`
    ${enableF16}
    struct Params {
        xStride: u32,
        yStride: u32,
        zStride: u32,
        xSize: u32,
        ySize: u32,
        zSize: u32,
        workGroups: vec3<u32>,
        kernelSize: u32,
        kernelDepth: u32
    };
    @group(0) @binding(0) var<storage, read> inputData: array<${precision}>;
    @group(0) @binding(1) var<storage, read_write> outputData: array<${precision}>;
    @group(0) @binding(2) var<uniform> params: Params;

    ${isNaNFunc}

    @compute @workgroup_size(${wgx}, ${wgy}, ${wgz})
    fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
        let zStride = params.zStride;
        let yStride = params.yStride;
        let xStride = params.xStride; 
        let xSize = params.xSize;
        let ySize = params.ySize;
        let zSize = params.zSize; 
        let workGroups = params.workGroups;
        let kernelSize = params.kernelSize;
        let kernelDepth = params.kernelDepth;

        let outX = global_id.x; 
        let outY = global_id.y;
        let outZ = global_id.z; 

        if (outX >= xSize || outY >= ySize || outZ >= zSize) {
            return;
        }

        let globalIdx = outX * xStride + outY * yStride + outZ * zStride;
        let xy_radius: i32 = i32(kernelSize/2u);
        let z_radius: i32 = i32(kernelDepth/2u);

        let xy_start: i32 = select(-xy_radius, 0, kernelSize == 1u);
        let xy_end: i32 = select(xy_radius + 1, 1, kernelSize == 1u);
        let z_start: i32 = select(-z_radius, 0, kernelDepth == 1u);
        let z_end: i32 = select(z_radius + 1, 1, kernelDepth == 1u);
    `
    // #endregion

    const allShaders = {
    // #region REDUCTION SHADERS
    MeanReduction: /* wgsl */`
        ${ReductionBoilerPlate}
            var sum: f32 = 0.0;
            var nanCount: u32 = 0u;
            
            // Iterate along the dimension we're averaging
            if (reduceDim == 0u) { // Average along Z
                let cCoord = outX * xStride + outY * yStride;
                for (var z: u32 = 0u; z < dimLength; z++) {
                    let inputIndex = cCoord + (z * zStride);
                    let newVal = f32(inputData[u32(inputIndex)]);
                    if (isNaN(newVal)){ 
                        nanCount++;
                        continue;
                    }
                    sum += newVal;
                }
            } else if (reduceDim == 1u) { // Average along Y
                let cCoord = outX * xStride + outY * zStride;
                for (var y: u32 = 0u; y < dimLength; y++) {
                    let inputIndex = cCoord + (y * yStride);
                    let newVal = f32(inputData[u32(inputIndex)]);
                    if (isNaN(newVal)){ 
                        nanCount++;
                        continue;
                    }
                    sum += newVal;
                }
            } else { // Average along X
                let cCoord = outX * yStride + outY * zStride;
                for (var x: u32 = 0u; x < dimLength; x++) {
                    let inputIndex = cCoord + (x * xStride);
                    let newVal = f32(inputData[u32(inputIndex)]);
                    if (isNaN(newVal)){ 
                        nanCount++;
                        continue;
                    }
                    sum += newVal;
                }
            }
            
            let outputIndex = outY * xSize + outX;
            let N = f32(dimLength - nanCount);
            outputData[outputIndex] = ${precision}(sum / N);
        }
    `,

    MinReduction: /* wgsl */`
        ${ReductionBoilerPlate}
            var min: f32 = 1e12;
            var nanCount: u32 = 0u;
            
            // Iterate along the dimension we're averaging
            if (reduceDim == 0u) { // Average along Z
                let cCoord = outX * xStride + outY * yStride;
                for (var z: u32 = 0u; z < dimLength; z++) {
                    let inputIndex = cCoord + (z * zStride);
                    let newMin = f32(inputData[inputIndex]);
                    if (isNaN(newMin)) { nanCount++; continue; }
                    if (newMin < min) {
                        min = newMin;
                    }
                }
            } else if (reduceDim == 1u) { // Average along Y
                let cCoord = outX * xStride + outY * zStride;
                for (var y: u32 = 0u; y < dimLength; y++) {
                    let inputIndex = cCoord + (y * yStride);
                    let newMin = f32(inputData[inputIndex]);
                    if (isNaN(newMin)) { nanCount++; continue; }
                    if (newMin < min) {
                        min = newMin;
                    }
                }
            } else { // Average along X
                let cCoord = outX * yStride + outY * zStride;
                for (var x: u32 = 0u; x < dimLength; x++) {
                    let inputIndex = cCoord + (x * xStride);
                    let newMin = f32(inputData[inputIndex]);
                    if (isNaN(newMin)) { nanCount++; continue; }
                    if (newMin < min) {
                        min = newMin;
                    }
                }
            }
            
            let outputIndex = outY * xSize + outX;
            if (nanCount == dimLength) {
                let zero = 0.0;
                outputData[outputIndex] = ${precision}(zero / zero);
            } else {
                outputData[outputIndex] = ${precision}(min);
            }
        }
    `,

    MaxReduction: /* wgsl */`
        ${ReductionBoilerPlate}
            
            var max: f32 = -1e12;
            var nanCount: u32 = 0u;
            
            // Iterate along the dimension we're averaging
            if (reduceDim == 0u) { // Average along Z
                let cCoord = outX * xStride + outY * yStride;
                for (var z: u32 = 0u; z < dimLength; z++) {
                    let inputIndex = cCoord + (z * zStride);
                    let newMax = f32(inputData[inputIndex]);
                    if (isNaN(newMax)) { nanCount++; continue; }
                    if (newMax > max) {
                        max = newMax;
                    }
                }
            } else if (reduceDim == 1u) { // Average along Y
                let cCoord = outX * xStride + outY * zStride;
                for (var y: u32 = 0u; y < dimLength; y++) {
                    let inputIndex = cCoord + (y * yStride);
                    let newMax = f32(inputData[inputIndex]);
                    if (isNaN(newMax)) { nanCount++; continue; }
                    if (newMax > max) {
                        max = newMax;
                    }
                }
            } else { // Average along X
                let cCoord = outX * yStride + outY * zStride;
                for (var x: u32 = 0u; x < dimLength; x++) {
                    let inputIndex = cCoord + (x * xStride);
                    let newMax = f32(inputData[inputIndex]);
                    if (isNaN(newMax)) { nanCount++; continue; }
                    if (newMax > max) {
                        max = newMax;
                    }
                }
            }
            
            let outputIndex = outY * xSize + outX;
            if (nanCount == dimLength) {
                let zero = 0.0;
                outputData[outputIndex] = ${precision}(zero / zero);
            } else {
                outputData[outputIndex] = ${precision}(max);
            }
        }
    `,

    StDevReduction: /* wgsl */`
        ${ReductionBoilerPlate}
            var sum: f32 = 0.0;
            var nanCount: u32 = 0u;
            // Iterate along the dimension we're averaging
            if (reduceDim == 0u) { // Average along Z
                let cCoord = outX * xStride + outY * yStride;
                for (var z: u32 = 0u; z < dimLength; z++) {
                    let inputIndex = cCoord + (z * zStride);
                    let newVal = f32(inputData[u32(inputIndex)]);
                    if (isNaN(newVal)){ 
                        nanCount++;
                        continue;
                    }
                    sum += newVal;
                }
            } else if (reduceDim == 1u) { // Average along Y
                let cCoord = outX * xStride + outY * zStride;
                for (var y: u32 = 0u; y < dimLength; y++) {
                    let inputIndex = cCoord + (y * yStride);
                    let newVal = f32(inputData[u32(inputIndex)]);
                    if (isNaN(newVal)){ 
                        nanCount++;
                        continue;
                    }
                    sum += newVal;
                }
            } else { // Average along X
                let cCoord = outX * yStride + outY * zStride;
                for (var x: u32 = 0u; x < dimLength; x++) {
                    let inputIndex = cCoord + (x * xStride);
                    let newVal = f32(inputData[u32(inputIndex)]);
                    if (isNaN(newVal)){
                        nanCount++;
                        continue;
                    }
                    sum += newVal;
                }
            }
            
            let N: f32 = f32(dimLength - nanCount);
            let mean: f32 = sum / N;

            var squaredDiffSum: f32 = 0.0;

            // Iterate along the dimension again
            if (reduceDim == 0u) { // Average along Z
                let cCoord = outX * xStride + outY * yStride;
                for (var z: u32 = 0u; z < dimLength; z++) {
                    let inputIndex = cCoord + (z * zStride);
                    let newVal = f32(inputData[u32(inputIndex)]);
                    if (isNaN(newVal)){ 
                        continue;
                    }
                    let diff: f32 = mean - newVal;
                    squaredDiffSum += diff*diff;
                }
            } else if (reduceDim == 1u) { // Average along Y
                let cCoord = outX * xStride + outY * zStride;
                for (var y: u32 = 0u; y < dimLength; y++) {
                    let inputIndex = cCoord + (y * yStride);
                    let newVal = f32(inputData[u32(inputIndex)]);
                    if (isNaN(newVal)){ 
                        continue;
                    }
                    let diff: f32 = mean - newVal;
                    squaredDiffSum += diff*diff;
                }
            } else { // Average along X
                let cCoord = outX * yStride + outY * zStride;
                for (var x: u32 = 0u; x < dimLength; x++) {
                    let inputIndex = cCoord + (x * xStride);
                    let newVal = f32(inputData[u32(inputIndex)]);
                    if (isNaN(newVal)){ 
                        continue;
                    }
                    let diff: f32 = mean - newVal;
                    squaredDiffSum += diff*diff;
                }
            }

            let stDev: f32 = sqrt(squaredDiffSum / N);
            let outputIndex = outY * xSize + outX;
            outputData[outputIndex] = ${precision}(stDev);
        }
    `,

    CUMSUMReduction: /* wgsl */`
        ${enableF16}
        struct Params {
            zStride: u32,
            yStride: u32,
            xStride: u32,
            xSize: u32,
            ySize: u32,
            reduceDim: u32,
            dimLength: u32,
        };
        @group(0) @binding(0) var<storage, read> inputData: array<${precision}>;
        @group(0) @binding(1) var<storage, read_write> outputData: array<f32>;
        @group(0) @binding(2) var<uniform> params: Params;

        @compute @workgroup_size(16, 16, 1)
        fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
            let zStride = params.zStride;
            let yStride = params.yStride;
            let xStride = params.xStride;
            let xSize = params.xSize;
            let ySize = params.ySize;
            let reduceDim = params.reduceDim;
            let dimLength = params.dimLength;
                            
            let outX = global_id.y;
            let outY = global_id.x;
            
            if (outX >= xSize || outY >= ySize) {
                return;
            }
            
            var accum: f32 = 0;
            
            // Iterate along the dimension we're averaging
            if (reduceDim == 0u) { // Average along Z
                let cCoord = outX * xStride + outY * yStride;
                for (var z: u32 = 0u; z < dimLength; z++) {
                    let inputIndex = cCoord + (z * zStride);
                    accum += f32(inputData[inputIndex]);
                    
                }
            } else if (reduceDim == 1u) { // Average along Y
                let cCoord = outX * xStride + outY * zStride;
                for (var y: u32 = 0u; y < dimLength; y++) {
                    let inputIndex = cCoord + (y * yStride);
                    accum += f32(inputData[inputIndex]);
                }
            } else { // Average along X
                let cCoord = outX * yStride + outY * zStride;
                for (var x: u32 = 0u; x < dimLength; x++) {
                    let inputIndex = cCoord + (x * xStride);
                    accum += f32(inputData[inputIndex]);
                }
            }
            
            let outputIndex = outY * xSize + outX;
            outputData[outputIndex] = accum;
        }
    `,
    LinearSlopeReduction: /* wgsl */`
        ${enableF16}
        struct Params {
            zStride: u32,
            yStride: u32,
            xStride: u32,
            xSize: u32,
            ySize: u32,
            reduceDim: u32,
            dimLength: u32,
            reverseAxis: u32,
        };
        @group(0) @binding(0) var<storage, read> inputData: array<${precision}>;
        @group(0) @binding(1) var<storage, read_write> outputData: array<${precision}>;
        @group(0) @binding(2) var<uniform> params: Params;

        ${isNaNFunc}

        @compute @workgroup_size(16, 16, 1)
        fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
            let zStride = params.zStride;
            let yStride = params.yStride;
            let xStride = params.xStride;
            let xSize = params.xSize;
            let ySize = params.ySize;
            let reduceDim = params.reduceDim;
            let dimLength = params.dimLength;
            let reverseAxis = params.reverseAxis;

            let outX = global_id.x;
            let outY = global_id.y;

            if (outX >= xSize || outY >= ySize) {
                return;
            }

            var baseCoord: u32;
            var iterStride: u32;
            if (reduceDim == 0u) {
                baseCoord = outX * xStride + outY * yStride;
                iterStride = zStride;
            } else if (reduceDim == 1u) {
                baseCoord = outX * xStride + outY * zStride;
                iterStride = yStride;
            } else {
                baseCoord = outX * yStride + outY * zStride;
                iterStride = xStride;
            }

            var sumX: f32 = 0.0;
            var sumY: f32 = 0.0;
            var validCount: u32 = 0u;

            for (var i: u32 = 0u; i < dimLength; i++) {
                let inputIndex = baseCoord + (i * iterStride);
                let yi: f32 = f32(inputData[inputIndex]);
                if (isNaN(yi)) { continue; }
                let xi: f32 = select(f32(i), f32(dimLength - 1u - i), reverseAxis != 0u);
                sumX += xi;
                sumY += yi;
                validCount++;
            }

            let outputIndex = outY * xSize + outX;
            let n: f32 = f32(validCount);
            if (n <= 1.0) {
                let zero = 0.0;
                outputData[outputIndex] = ${precision}(zero / zero);
                return;
            }

            let meanX: f32 = sumX / n;
            let meanY: f32 = sumY / n;
            var sumXX: f32 = 0.0;
            var sumXY: f32 = 0.0;

            for (var i: u32 = 0u; i < dimLength; i++) {
                let inputIndex = baseCoord + (i * iterStride);
                let yi: f32 = f32(inputData[inputIndex]);
                if (isNaN(yi)) { continue; }
                let xi: f32 = select(f32(i), f32(dimLength - 1u - i), reverseAxis != 0u);
                let dx: f32 = xi - meanX;
                let dy: f32 = yi - meanY;
                sumXY += dx * dy;
                sumXX += dx * dx;
            }

            let scale: f32 = max(meanX * meanX * n, sumXX);
            let tol: f32 = max(1e-12, 1e-9 * scale);
            if (sumXX <= tol) {
                let zero = 0.0;
                outputData[outputIndex] = ${precision}(zero / zero);
            } else {
                outputData[outputIndex] = ${precision}(sumXY / sumXX);
            }
        }
    `,

    // #endregion

    // #region TWO VARIABLE REDUCTION SHADERS
    TwoVarLinearSlopeReduction: /* wgsl */`
        ${enableF16}
        struct Params {
        zStride: u32,
        yStride: u32,
        xStride: u32,
        xSize: u32,
        ySize: u32,
        reduceDim: u32,
        dimLength: u32,
        };
        @group(0) @binding(0) var<storage, read> firstData: array<${precision}>;
        @group(0) @binding(1) var<storage, read> secondData: array<${precision}>;
        @group(0) @binding(2) var<storage, read_write> outputData: array<${precision}>;
        @group(0) @binding(3) var<uniform> params: Params;

        ${isNaNFunc}
        @compute @workgroup_size(16, 16, 1)
        fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
            let zStride = params.zStride;
            let yStride = params.yStride;
            let xStride = params.xStride;
            let xSize = params.xSize;
            let ySize = params.ySize;
            let reduceDim = params.reduceDim;
            let dimLength = params.dimLength;
                            
            let outX = global_id.x;
            let outY = global_id.y;
            
            if (outX >= xSize || outY >= ySize) {
                return;
            }

            var ySum: f32 = 0;
            var xSum: f32 = 0.0;

            var nanCount: u32 = 0;

            // Iterate along the dimension we're averaging
            if (reduceDim == 0u) { 
                let cCoord = outX * xStride + outY * yStride;
                for (var z: u32 = 0u; z < dimLength; z++) {
                    let inputIndex = cCoord + (z * zStride);
                    let xi: f32 = f32(firstData[inputIndex]);
                    let yi: f32 = f32(secondData[inputIndex]);
                    if (isNaN(xi) || isNaN(yi)){ 
                        nanCount++;
                        continue;
                    }
                    xSum += f32(firstData[inputIndex]);
                    ySum += f32(secondData[inputIndex]);
                }
            } else if (reduceDim == 1u) { 
                let cCoord = outX * xStride + outY * zStride;
                for (var y: u32 = 0u; y < dimLength; y++) {
                    let inputIndex = cCoord + (y * yStride);
                    let xi: f32 = f32(firstData[inputIndex]);
                    let yi: f32 = f32(secondData[inputIndex]);
                    if (isNaN(xi) || isNaN(yi)){ 
                        nanCount++;
                        continue;
                    }
                    xSum += f32(firstData[inputIndex]);
                    ySum += f32(secondData[inputIndex]);
                }
            } else { 
                let cCoord = outX * yStride + outY * zStride;
                for (var x: u32 = 0u; x < dimLength; x++) {
                    let inputIndex = cCoord + (x * xStride);
                    let xi: f32 = f32(firstData[inputIndex]);
                    let yi: f32 = f32(secondData[inputIndex]);
                    if (isNaN(xi) || isNaN(yi)){ 
                        nanCount++;
                        continue;
                    }
                    xSum += f32(firstData[inputIndex]);
                    ySum += f32(secondData[inputIndex]);
                }
            }
            
            let N: f32 = f32(dimLength - nanCount);
            if (N <= 1.0) {
                let zero = 0.0;
                let outputIndex = outY * xSize + outX;
                outputData[outputIndex] = ${precision}(zero / zero);
                return;
            }

            let xMean: f32 = xSum / N;
            let yMean: f32 = ySum / N;
            var numSum: f32 = 0;
            var denomSum: f32 = 0;


            if (reduceDim == 0u) { // Average along Z
                let cCoord = outX * xStride + outY * yStride;
                for (var z: u32 = 0u; z < dimLength; z++) {
                    let inputIndex = cCoord + (z * zStride);
                    let xi: f32 = f32(firstData[inputIndex]);
                    let yi: f32 = f32(secondData[inputIndex]);
                    if (isNaN(xi) || isNaN(yi)){ 
                        continue;
                    }
                    numSum += (xi - xMean)*(f32(yi) - yMean);
                    denomSum += (f32(yi) - yMean)*(f32(yi) - yMean);
                }
            } else if (reduceDim == 1u) { // Average along Y
                let cCoord = outX * xStride + outY * zStride;
                for (var y: u32 = 0u; y < dimLength; y++) {
                    let inputIndex = cCoord + (y * yStride);
                    let xi: f32 = f32(firstData[inputIndex]);
                    let yi: f32 = f32(secondData[inputIndex]);
                    if (isNaN(xi) || isNaN(yi)){ 
                        continue;
                    }
                    numSum += (xi - xMean)*(f32(yi) - yMean);
                    denomSum += (f32(yi) - yMean)*(f32(yi) - yMean);
                }
            } else { // Average along X
                let cCoord = outX * yStride + outY * zStride;
                for (var x: u32 = 0u; x < dimLength; x++) {
                    let inputIndex = cCoord + (x * xStride);
                    let xi: f32 = f32(firstData[inputIndex]);
                    let yi: f32 = f32(secondData[inputIndex]);
                    if (isNaN(xi) || isNaN(yi)){ 
                        continue;
                    }
                    numSum += (xi - xMean)*(f32(yi) - yMean);
                    denomSum += (f32(yi) - yMean)*(f32(yi) - yMean);
                }
            }
            
            let outputIndex = outY * xSize + outX;
            let scale: f32 = max(yMean * yMean, denomSum);
            let tol: f32 = max(1e-12, 1e-9 * scale);
            if (denomSum <= tol) {
                let zero = 0.0;
                outputData[outputIndex] = ${precision}(zero / zero);
            } else {
                outputData[outputIndex] = ${precision}(numSum / denomSum);
            }
        }
    `,

    CovarianceReduction: /* wgsl */`
        ${enableF16}
        struct Params {
        zStride: u32,
        yStride: u32,
        xStride: u32,
        xSize: u32,
        ySize: u32,
        reduceDim: u32,
        dimLength: u32,
        };
        @group(0) @binding(0) var<storage, read> firstData: array<${precision}>;
        @group(0) @binding(1) var<storage, read> secondData: array<${precision}>;
        @group(0) @binding(2) var<storage, read_write> outputData: array<${precision}>;
        @group(0) @binding(3) var<uniform> params: Params;

        ${isNaNFunc}
        @compute @workgroup_size(16, 16, 1)
        fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
            let zStride = params.zStride;
            let yStride = params.yStride;
            let xStride = params.xStride;
            let xSize = params.xSize;
            let ySize = params.ySize;
            let reduceDim = params.reduceDim;
            let dimLength = params.dimLength;
                            
            let outX = global_id.x;
            let outY = global_id.y;
            
            if (outX >= xSize || outY >= ySize) {
                return;
            }
            var ySum: f32 = 0;
            var xSum: f32 = 0.0;
            var numSum: f32 = 0;

        // Calculate base coordinate and stride for the dimension we're iterating over
            var baseCoord: u32;
            var iterStride: u32;

            if (reduceDim == 0u) {
                baseCoord = outX * xStride + outY * yStride;
                iterStride = zStride;
            } else if (reduceDim == 1u) {
                baseCoord = outX * xStride + outY * zStride;
                iterStride = yStride;
            } else {
                baseCoord = outX * yStride + outY * zStride;
                iterStride = xStride;
            }

            var nanCount: u32 = 0;

            // Single pass: calculate sums, means, and covariance
            for (var i: u32 = 0u; i < dimLength; i++) {
                let inputIndex = baseCoord + (i * iterStride);
                let xi: f32 = f32(firstData[inputIndex]);
                let yi: f32 = f32(secondData[inputIndex]);
                if (isNaN(xi) || isNaN(yi)){ 
                    nanCount++;
                    continue;
                }
                xSum += xi;
                ySum += yi;
            }

            var N: f32 = f32(dimLength - nanCount);
            if (N <= 1.0) {
                let zero = 0.0;
                let outputIndex = outY * xSize + outX;
                outputData[outputIndex] = ${precision}(zero / zero);
                return;
            }

            let xMean: f32 = xSum / N;
            let yMean: f32 = ySum / N;

            // Second pass for covariance calculation
            for (var i: u32 = 0u; i < dimLength; i++) {
                let inputIndex = baseCoord + (i * iterStride);
                let xi: f32 = f32(firstData[inputIndex]);
                let yi: f32 = f32(secondData[inputIndex]);
                if (isNaN(xi) || isNaN(yi)){ 
                    continue;
                }
                numSum += (xi - xMean) * (yi - yMean);
            }

            let outputIndex = outY * xSize + outX;
            outputData[outputIndex] = ${precision}(numSum / (N - 1));
        }
    `,

    CorrelationReduction: /* wgsl */`
        ${enableF16}
        struct Params {
            zStride: u32,
            yStride: u32,
            xStride: u32,
            xSize: u32,
            ySize: u32,
            reduceDim: u32,
            dimLength: u32,
        };
        @group(0) @binding(0) var<storage, read> firstData: array<${precision}>;
        @group(0) @binding(1) var<storage, read> secondData: array<${precision}>;
        @group(0) @binding(2) var<storage, read_write> outputData: array<${precision}>;
        @group(0) @binding(3) var<uniform> params: Params;

        ${isNaNFunc}

        @compute @workgroup_size(16, 16, 1)
        fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
            let zStride = params.zStride;
            let yStride = params.yStride;
            let xStride = params.xStride;
            let xSize = params.xSize;
            let ySize = params.ySize;
            let reduceDim = params.reduceDim;
            let dimLength = params.dimLength;

            let outX = global_id.x;
            let outY = global_id.y;

            if (outX >= xSize || outY >= ySize) {
                return;
            }

            var baseCoord: u32;
            var iterStride: u32;
            if (reduceDim == 0u) {
                baseCoord = outX * xStride + outY * yStride;
                iterStride = zStride;
            } else if (reduceDim == 1u) {
                baseCoord = outX * xStride + outY * zStride;
                iterStride = yStride;
            } else {
                baseCoord = outX * yStride + outY * zStride;
                iterStride = xStride;
            }

            var xSum: f32 = 0.0;
            var ySum: f32 = 0.0;
            var validCount: u32 = 0u;
            for (var i: u32 = 0u; i < dimLength; i++) {
                let inputIndex = baseCoord + (i * iterStride);
                let xI = f32(firstData[inputIndex]);
                let yI = f32(secondData[inputIndex]);
                if (isNaN(xI) || isNaN(yI)) { continue; }
                xSum += xI;
                ySum += yI;
                validCount++;
            }

            let outputIndex = outY * xSize + outX;
            let N: f32 = f32(validCount);
            if (N <= 1.0) {
                let zero = 0.0;
                outputData[outputIndex] = ${precision}(zero / zero);
                return;
            }

            let meanX: f32 = xSum / N;
            let meanY: f32 = ySum / N;
            var sxx: f32 = 0.0;
            var syy: f32 = 0.0;
            var sxy: f32 = 0.0;
            for (var i: u32 = 0u; i < dimLength; i++) {
                let inputIndex = baseCoord + (i * iterStride);
                let xI = f32(firstData[inputIndex]);
                let yI = f32(secondData[inputIndex]);
                if (isNaN(xI) || isNaN(yI)) { continue; }
                let dx: f32 = xI - meanX;
                let dy: f32 = yI - meanY;
                sxx += dx * dx;
                syy += dy * dy;
                sxy += dx * dy;
            }

            let denom: f32 = sqrt(max(0.0, sxx)) * sqrt(max(0.0, syy));
            let scale: f32 = max(abs(meanX) * abs(meanY), max(sxx, syy));
            let tol: f32 = max(1e-12, 1e-9 * scale);
            if (denom <= tol) {
                let zero = 0.0;
                outputData[outputIndex] = ${precision}(zero / zero);
            } else {
                outputData[outputIndex] = ${precision}(clamp(sxy / denom, -1.0, 1.0));
            }
        }
    `,
    // #endregion

    // #region CONVOLUTION SHADERS
    MeanConvolution: /* wgsl */`
            ${ConvolutionBoilerPlate}    
            var sum: f32 = 0.0;
            var count: u32 = 0u;
            for (var kx: i32 = xy_start; kx < xy_end; kx++) {
                for (var ky: i32 = xy_start; ky < xy_end; ky++) {
                    for (var kz: i32 = z_start; kz < z_end; kz++){
                        let in_coord = vec3<i32>(global_id) + vec3<i32>(kx, ky, kz);
                        if (in_coord.x >= 0 && in_coord.x < i32(xSize) &&
                            in_coord.y >= 0 && in_coord.y < i32(ySize) &&
                            in_coord.z >= 0 && in_coord.z < i32(zSize)) { //Ensure the sampled point is within 3D dataspace
                            let xOffset = kx * i32(xStride);
                            let yOffset = ky * i32(yStride);
                            let zOffset = kz * i32(zStride);
                            let newIdx = i32(globalIdx) + xOffset + yOffset + zOffset;

                            let val = f32(inputData[u32(newIdx)]);
                            if (isNaN(val)) { continue; }
                            sum += val;
                            count ++;
                        }
                    }
                }
            }
            outputData[globalIdx] = ${precision}(sum / f32(count));
        }
    `,

    MinConvolution: /* wgsl */`
        ${ConvolutionBoilerPlate}  
            var minVal: f32 = 1e12;
            var count: u32 = 0u;
            for (var kx: i32 = xy_start; kx < xy_end; kx++) {
                for (var ky: i32 = xy_start; ky < xy_end; ky++) {
                    for (var kz: i32 = z_start; kz < z_end; kz++){
                        let in_coord = vec3<i32>(global_id) + vec3<i32>(kx, ky, kz);

                        if (in_coord.x >= 0 && in_coord.x < i32(xSize) &&
                            in_coord.y >= 0 && in_coord.y < i32(ySize) &&
                            in_coord.z >= 0 && in_coord.z < i32(zSize)) { //Ensure the sampled point is within 3D dataspace
                            let xOffset = kx * i32(xStride);
                            let yOffset = ky * i32(yStride);
                            let zOffset = kz * i32(zStride);
                            let newIdx = i32(globalIdx) + xOffset + yOffset + zOffset;
                            let sampledVal = f32(inputData[u32(newIdx)]);
                            if (isNaN(sampledVal)) { continue; }
                            if (sampledVal < minVal){
                                minVal = sampledVal;
                            }
                            count++;
                        }
                    }
                }
            }
            
            if (count > 0u) {
                outputData[globalIdx] = ${precision}(minVal);
            } else {
                let zero = 0.0;
                outputData[globalIdx] = ${precision}(zero / zero);
            }
        }
    `,

    MaxConvolution: /* wgsl */`
        ${ConvolutionBoilerPlate}  

            var maxVal: f32 = -1e12;
            var count: u32 = 0u;
            for (var kx: i32 = xy_start; kx < xy_end; kx++) {
                for (var ky: i32 = xy_start; ky < xy_end; ky++) {
                    for (var kz: i32 = z_start; kz < z_end; kz++){
                        let in_coord = vec3<i32>(global_id) + vec3<i32>(kx, ky, kz);

                        if (in_coord.x >= 0 && in_coord.x < i32(xSize) &&
                            in_coord.y >= 0 && in_coord.y < i32(ySize) &&
                            in_coord.z >= 0 && in_coord.z < i32(zSize)) { //Ensure the sampled point is within 3D dataspace
                            let xOffset = kx * i32(xStride);
                            let yOffset = ky * i32(yStride);
                            let zOffset = kz * i32(zStride);
                            let newIdx = i32(globalIdx) + xOffset + yOffset + zOffset;
                            let sampledVal = f32(inputData[u32(newIdx)]);
                            if (isNaN(sampledVal)) { continue; }
                            if (sampledVal > maxVal){
                                maxVal = sampledVal;
                            }
                            count++;
                        }
                    }
                }
            }
            if (count > 0u) {
                outputData[globalIdx] = ${precision}(maxVal);
            } else {
                let zero = 0.0;
                outputData[globalIdx] = ${precision}(zero / zero);
            }
        }
    `,

    StDevConvolution: /* wgsl */`
        ${ConvolutionBoilerPlate}  
            var sum: f32 = 0.0;
            var count: u32 = 0u;
            for (var kx: i32 = xy_start; kx < xy_end; kx++) {
                for (var ky: i32 = xy_start; ky < xy_end; ky++) {
                    for (var kz: i32 = z_start; kz < z_end; kz++){
                        let in_coord = vec3<i32>(global_id) + vec3<i32>(kx, ky, kz);

                        if (in_coord.x >= 0 && in_coord.x < i32(xSize) &&
                            in_coord.y >= 0 && in_coord.y < i32(ySize) &&
                            in_coord.z >= 0 && in_coord.z < i32(zSize)) { //Ensure the sampled point is within 3D dataspace
                            let xOffset = kx * i32(xStride);
                            let yOffset = ky * i32(yStride);
                            let zOffset = kz * i32(zStride);
                            let newIdx = i32(globalIdx) + xOffset + yOffset + zOffset;
                            let newVal = f32(inputData[u32(newIdx)]);
                            if (isNaN(newVal)){ 
                                continue;
                            }
                            sum += newVal;
                            count ++;
                        }
                    }
                }
            }
            
            let mean: f32 = sum / f32(count);

            var squaredDiffSum: f32 = 0.0;

            for (var kx: i32 = xy_start; kx < xy_end; kx++) {
                for (var ky: i32 = xy_start; ky < xy_end; ky++) {
                    for (var kz: i32 = z_start; kz < z_end; kz++){
                        let in_coord = vec3<i32>(global_id) + vec3<i32>(kx, ky, kz);

                        if (in_coord.x >= 0 && in_coord.x < i32(xSize) &&
                            in_coord.y >= 0 && in_coord.y < i32(ySize) &&
                            in_coord.z >= 0 && in_coord.z < i32(zSize)) { //Ensure the sampled point is within 3D dataspace
                            let xOffset = kx * i32(xStride);
                            let yOffset = ky * i32(yStride);
                            let zOffset = kz * i32(zStride);
                            let newIdx = i32(globalIdx) + xOffset + yOffset + zOffset;
                            let newVal = f32(inputData[u32(newIdx)]);
                            if (isNaN(newVal)){ 
                                continue;
                            }
                            let diff: f32 = mean - newVal;
                            squaredDiffSum += diff*diff;
                        }
                    }
                }
            }

            let stDev: f32 = sqrt(squaredDiffSum / f32(count));

            outputData[globalIdx] = ${precision}(stDev);
        }
    `,
    // #endregion

    // #region TWO VARIABLE CONVOLUTION SHADERS
    CorrelationConvolution: /* WGSL */`
        ${enableF16}
        struct Params {
            xStride: u32,
            yStride: u32,
            zStride: u32,
            xSize: u32,
            ySize: u32,
            zSize: u32,
            workGroups: vec3<u32>,
            kernelSize: u32,
            kernelDepth: u32
        };
        @group(0) @binding(0) var<storage, read> firstData: array<${precision}>;
        @group(0) @binding(1) var<storage, read> secondData: array<${precision}>;
        @group(0) @binding(2) var<storage, read_write> outputData: array<${precision}>;
        @group(0) @binding(3) var<uniform> params: Params;

        ${isNaNFunc}
        @compute @workgroup_size(${wgx}, ${wgy}, ${wgz})
        fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
            let zStride = params.zStride;
            let yStride = params.yStride;
            let xStride = params.xStride;
            let xSize = params.xSize;
            let ySize = params.ySize;
            let zSize = params.zSize;
            let kernelSize = params.kernelSize;
            let kernelDepth = params.kernelDepth;

            let outX = global_id.x;
            let outY = global_id.y;
            let outZ = global_id.z;

            if (outX >= xSize || outY >= ySize || outZ >= zSize) {
                return;
            }

            let globalIdx: u32 = outX * xStride + outY * yStride + outZ * zStride;
            let xy_radius: i32 = i32((max(kernelSize, 1u) - 1u) / 2u);
            let z_radius: i32 = i32((max(kernelDepth, 1u) - 1u) / 2u);

            var xSum: f32 = 0.0;
            var ySum: f32 = 0.0;
            var count: u32 = 0u;
            for (var kx: i32 = -xy_radius; kx <= xy_radius; kx++) {
                for (var ky: i32 = -xy_radius; ky <= xy_radius; ky++) {
                    for (var kz: i32 = -z_radius; kz <= z_radius; kz++) {
                        let in_coord = vec3<i32>(global_id) + vec3<i32>(kx, ky, kz);
                        if (in_coord.x >= 0 && in_coord.x < i32(xSize) &&
                            in_coord.y >= 0 && in_coord.y < i32(ySize) &&
                            in_coord.z >= 0 && in_coord.z < i32(zSize)) {
                            let newIdx: u32 = u32(in_coord.x) * xStride + u32(in_coord.y) * yStride + u32(in_coord.z) * zStride;
                            let xI = f32(firstData[newIdx]);
                            let yI = f32(secondData[newIdx]);
                            if (isNaN(xI) || isNaN(yI)) { continue; }
                            xSum += xI;
                            ySum += yI;
                            count++;
                        }
                    }
                }
            }

            let N: f32 = f32(count);
            if (N <= 1.0) {
                let zero = 0.0;
                outputData[globalIdx] = ${precision}(zero / zero);
                return;
            }
            let meanX: f32 = xSum / N;
            let meanY: f32 = ySum / N;
            var sxx: f32 = 0.0;
            var syy: f32 = 0.0;
            var sxy: f32 = 0.0;
            for (var kx: i32 = -xy_radius; kx <= xy_radius; kx++) {
                for (var ky: i32 = -xy_radius; ky <= xy_radius; ky++) {
                    for (var kz: i32 = -z_radius; kz <= z_radius; kz++) {
                        let in_coord = vec3<i32>(global_id) + vec3<i32>(kx, ky, kz);
                        if (in_coord.x >= 0 && in_coord.x < i32(xSize) &&
                            in_coord.y >= 0 && in_coord.y < i32(ySize) &&
                            in_coord.z >= 0 && in_coord.z < i32(zSize)) {
                            let newIdx: u32 = u32(in_coord.x) * xStride + u32(in_coord.y) * yStride + u32(in_coord.z) * zStride;
                            let xI = f32(firstData[newIdx]);
                            let yI = f32(secondData[newIdx]);
                            if (isNaN(xI) || isNaN(yI)) { continue; }
                            let dx: f32 = xI - meanX;
                            let dy: f32 = yI - meanY;
                            sxx += dx * dx;
                            syy += dy * dy;
                            sxy += dx * dy;
                        }
                    }
                }
            }

            let denom: f32 = sqrt(max(0.0, sxx)) * sqrt(max(0.0, syy));
            let scale: f32 = max(abs(meanX) * abs(meanY), max(sxx, syy));
            let tol: f32 = max(1e-12, 1e-9 * scale);
            if (denom <= tol) {
                let zero = 0.0;
                outputData[globalIdx] = ${precision}(zero / zero);
            } else {
                outputData[globalIdx] = ${precision}(clamp(sxy / denom, -1.0, 1.0));
            }
        }
    `,

    CovarianceConvolution: /* WGSL */`
        ${enableF16}
        struct Params {
            xStride: u32,
            yStride: u32,
            zStride: u32,
            xSize: u32,
            ySize: u32,
            zSize: u32,
            workGroups: vec3<u32>,
            kernelSize: u32,
            kernelDepth: u32
        };
        @group(0) @binding(0) var<storage, read> firstData: array<${precision}>;
        @group(0) @binding(1) var<storage, read> secondData: array<${precision}>;
        @group(0) @binding(2) var<storage, read_write> outputData: array<${precision}>;
        @group(0) @binding(3) var<uniform> params: Params;
        ${isNaNFunc}
        @compute @workgroup_size(${wgx}, ${wgy}, ${wgz})
        fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
            let zStride = params.zStride;
            let yStride = params.yStride;
            let xStride = params.xStride;
            let xSize = params.xSize;
            let ySize = params.ySize;
            let zSize = params.zSize;
            let kernelSize = params.kernelSize;
            let kernelDepth = params.kernelDepth;

            let outX = global_id.x;
            let outY = global_id.y;
            let outZ = global_id.z;

            if (outX >= xSize || outY >= ySize || outZ >= zSize) {
                return;
            }

            let globalIdx: u32 = outX * xStride + outY * yStride + outZ * zStride;
            let xy_radius: i32 = i32((max(kernelSize, 1u) - 1u) / 2u);
            let z_radius: i32 = i32((max(kernelDepth, 1u) - 1u) / 2u);

            var xSum: f32 = 0.0;
            var ySum: f32 = 0.0;
            var numSum: f32 = 0.0;
            var count: u32 = 0u;
            for (var kx: i32 = -xy_radius; kx <= xy_radius; kx++) {
                for (var ky: i32 = -xy_radius; ky <= xy_radius; ky++) {
                    for (var kz: i32 = -z_radius; kz <= z_radius; kz++) {
                        let in_coord = vec3<i32>(global_id) + vec3<i32>(kx, ky, kz);
                        if (in_coord.x >= 0 && in_coord.x < i32(xSize) &&
                            in_coord.y >= 0 && in_coord.y < i32(ySize) &&
                            in_coord.z >= 0 && in_coord.z < i32(zSize)) {
                            let newIdx: u32 = u32(in_coord.x) * xStride + u32(in_coord.y) * yStride + u32(in_coord.z) * zStride;
                            let xI = f32(firstData[newIdx]);
                            let yI = f32(secondData[newIdx]);
                            if (isNaN(xI) || isNaN(yI)) { continue; }
                            xSum += xI;
                            ySum += yI;
                            count++;
                        }
                    }
                }
            }

            let N: f32 = f32(count);
            if (N <= 1.0) {
                let zero = 0.0;
                outputData[globalIdx] = ${precision}(zero / zero);
                return;
            }
            let meanX: f32 = xSum / N;
            let meanY: f32 = ySum / N;

            for (var kx: i32 = -xy_radius; kx <= xy_radius; kx++) {
                for (var ky: i32 = -xy_radius; ky <= xy_radius; ky++) {
                    for (var kz: i32 = -z_radius; kz <= z_radius; kz++) {
                        let in_coord = vec3<i32>(global_id) + vec3<i32>(kx, ky, kz);
                        if (in_coord.x >= 0 && in_coord.x < i32(xSize) &&
                            in_coord.y >= 0 && in_coord.y < i32(ySize) &&
                            in_coord.z >= 0 && in_coord.z < i32(zSize)) {
                            let newIdx: u32 = u32(in_coord.x) * xStride + u32(in_coord.y) * yStride + u32(in_coord.z) * zStride;
                            let xI = f32(firstData[newIdx]);
                            let yI = f32(secondData[newIdx]);
                            if (isNaN(xI) || isNaN(yI)) { continue; }
                            numSum += (xI - meanX) * (yI - meanY);
                        }
                    }
                }
            }
            outputData[globalIdx] = ${precision}(numSum / (N - 1.0));
        }
    `,

    TwoVarLinearSlopeConvolution: /* WGSL */`
        ${enableF16}
        struct Params {
            xStride: u32,
            yStride: u32,
            zStride: u32,
            xSize: u32,
            ySize: u32,
            zSize: u32,
            workGroups: vec3<u32>,
            kernelSize: u32,
            kernelDepth: u32
        };
        @group(0) @binding(0) var<storage, read> firstData: array<${precision}>;
        @group(0) @binding(1) var<storage, read> secondData: array<${precision}>;
        @group(0) @binding(2) var<storage, read_write> outputData: array<${precision}>;
        @group(0) @binding(3) var<uniform> params: Params;
        ${isNaNFunc}
        @compute @workgroup_size(${wgx}, ${wgy}, ${wgz})
        fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
            let zStride = params.zStride;
            let yStride = params.yStride;
            let xStride = params.xStride;
            let xSize = params.xSize;
            let ySize = params.ySize;
            let zSize = params.zSize;
            let kernelSize = params.kernelSize;
            let kernelDepth = params.kernelDepth;

            let outX = global_id.x;
            let outY = global_id.y;
            let outZ = global_id.z;

            if (outX >= xSize || outY >= ySize || outZ >= zSize) {
                return;
            }

            let globalIdx: u32 = outX * xStride + outY * yStride + outZ * zStride;
            let xy_radius: i32 = i32((max(kernelSize, 1u) - 1u) / 2u);
            let z_radius: i32 = i32((max(kernelDepth, 1u) - 1u) / 2u);

            var xSum: f32 = 0.0;
            var ySum: f32 = 0.0;
            var count: u32 = 0u;
            for (var kx: i32 = -xy_radius; kx <= xy_radius; kx++) {
                for (var ky: i32 = -xy_radius; ky <= xy_radius; ky++) {
                    for (var kz: i32 = -z_radius; kz <= z_radius; kz++) {
                        let in_coord = vec3<i32>(global_id) + vec3<i32>(kx, ky, kz);
                        if (in_coord.x >= 0 && in_coord.x < i32(xSize) &&
                            in_coord.y >= 0 && in_coord.y < i32(ySize) &&
                            in_coord.z >= 0 && in_coord.z < i32(zSize)) {
                            let newIdx: u32 = u32(in_coord.x) * xStride + u32(in_coord.y) * yStride + u32(in_coord.z) * zStride;
                            let xI = f32(firstData[newIdx]);
                            let yI = f32(secondData[newIdx]);
                            if (isNaN(xI) || isNaN(yI)) { continue; }
                            xSum += xI;
                            ySum += yI;
                            count++;
                        }
                    }
                }
            }

            let N: f32 = f32(count);
            if (N <= 1.0) {
                let zero = 0.0;
                outputData[globalIdx] = ${precision}(zero / zero);
                return;
            }
            let meanX: f32 = xSum / N;
            let meanY: f32 = ySum / N;
            var numSum: f32 = 0.0;
            var denomSum: f32 = 0.0;

            for (var kx: i32 = -xy_radius; kx <= xy_radius; kx++) {
                for (var ky: i32 = -xy_radius; ky <= xy_radius; ky++) {
                    for (var kz: i32 = -z_radius; kz <= z_radius; kz++) {
                        let in_coord = vec3<i32>(global_id) + vec3<i32>(kx, ky, kz);
                        if (in_coord.x >= 0 && in_coord.x < i32(xSize) &&
                            in_coord.y >= 0 && in_coord.y < i32(ySize) &&
                            in_coord.z >= 0 && in_coord.z < i32(zSize)) {
                            let newIdx: u32 = u32(in_coord.x) * xStride + u32(in_coord.y) * yStride + u32(in_coord.z) * zStride;
                            let xI = f32(firstData[newIdx]);
                            let yI = f32(secondData[newIdx]);
                            if (isNaN(xI) || isNaN(yI)) { continue; }
                            let dy: f32 = yI - meanY;
                            numSum += (xI - meanX) * dy;
                            denomSum += dy * dy;
                        }
                    }
                }
            }
            let scale: f32 = max(meanY * meanY, denomSum);
            let tol: f32 = max(1e-12, 1e-9 * scale);
            if (denomSum <= tol) {
                let zero = 0.0;
                outputData[globalIdx] = ${precision}(zero / zero);
            } else {
                outputData[globalIdx] = ${precision}(numSum / denomSum);
            }
        }
    `,
    // #endregion

    CUMSUM3D: /* wgsl */`
        ${enableF16}
        struct Params {
            xStride: u32,
            yStride: u32,
            zStride: u32,
            xSize: u32,
            ySize: u32,
            zSize: u32,
            reduceDim: u32,
            reverse: u32,
            workGroups: vec3<u32>,
        };
        @group(0) @binding(0) var<storage, read> inputData: array<${precision}>;
        @group(0) @binding(1) var<storage, read_write> outputData: array<f32>;
        @group(0) @binding(2) var<uniform> params: Params;
        ${isNaNFunc}
        @compute @workgroup_size(${wgx}, ${wgy}, ${wgz})
        fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
            let zStride = params.zStride;
            let yStride = params.yStride;
            let xStride = params.xStride; 
            let xSize = params.xSize;
            let ySize = params.ySize;
            let zSize = params.zSize; 
            let reverse = params.reverse;
            let workGroups = params.workGroups;
            let reduceDim = params.reduceDim;

            let outX = global_id.x; 
            let outY = global_id.y;
            let outZ = global_id.z; 

            if (outX >= xSize || outY >= ySize || outZ >= zSize) {
                return;
            }
            var baseIdx = outZ * zStride + outY * yStride + outX * xStride;
            var accum: f32 = 0.0;
            var validCount: u32 = 0u;

            // Inclusive prefix sum along the selected dimension (including index 0 and outIdx)
            if (reduceDim == 0u) { // CUMSUM along Z
                if (reverse == 1u) {
                    baseIdx = (zSize - 1u - outZ) * zStride + outY * yStride + outX * xStride;
                }
                for (var z: u32 = 0u; z <= outZ; z++) {
                    let newZ: u32 = select(z, zSize - 1u - z, reverse == 1u);
                    let idx = newZ * zStride + outY * yStride + outX * xStride;
                    let val = f32(inputData[idx]);
                    if (isNaN(val)) { continue; }
                    accum += val;
                    validCount++;
                }
            } else if (reduceDim == 1u) { // CUMSUM along Y
                if (reverse == 1u) {
                    baseIdx = outZ * zStride + (ySize - 1u - outY) * yStride + outX * xStride;
                }
                for (var y: u32 = 0u; y <= outY; y++) {
                    let newY: u32 = select(y, ySize - 1u - y, reverse == 1u);
                    let idx = outZ * zStride + newY * yStride + outX * xStride;
                    let val = f32(inputData[idx]);
                    if (isNaN(val)) { continue; }
                    accum += val;
                    validCount++;
                }
            } else { // CUMSUM along X
                if (reverse == 1u) {
                    baseIdx = outZ * zStride + outY * yStride + (xSize - 1u - outX) * xStride;
                }
                for (var x: u32 = 0u; x <= outX; x++) {
                    let newX: u32 = select(x, xSize - 1u - x, reverse == 1u);
                    let idx = outZ * zStride + outY * yStride + newX * xStride;
                    let val = f32(inputData[idx]);
                    if (isNaN(val)) { continue; }
                    accum += val;
                    validCount++;
                }
            }
            let current_val = f32(inputData[baseIdx]);
            if (validCount == 0u && isNaN(current_val)) {
                let zero = 0.0;
                outputData[baseIdx] = f32(zero / zero);
            } else {
                outputData[baseIdx] = f32(accum);
            }
        }
    `
    }
    return allShaders;
}