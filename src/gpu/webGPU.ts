import {
  makeShaderDataDefinitions,
  makeStructuredView,
} from 'webgpu-utils';

import { createShaders } from './WGSLShaders';
import { ArrayMinMax } from '@/lib/arrayMath';
import { RescaleArray } from '@/data/zarr/utils';

// WebGPU requires all buffer sizes, writeBuffer and copyBufferToBuffer sizes to be multiples of 4 bytes.
const align4 = (bytes: number) => Math.ceil(bytes / 4) * 4;

// Writes data to a GPU buffer, zero-padding to a 4-byte boundary when needed
const writeAligned = (device: GPUDevice, buffer: GPUBuffer, data: ArrayBufferView) => {
    if (data.byteLength % 4 === 0) {
        device.queue.writeBuffer(buffer, 0, data as GPUAllowSharedBufferSource);
    } else {
        const padded = new Uint8Array(align4(data.byteLength));
        padded.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        device.queue.writeBuffer(buffer, 0, padded);
    }
};

const twoDim = {
    Mean: "MeanReduction",
    Min: "MinReduction",
    Max: "MaxReduction",
    StandardDeviation: "StDevReduction",
    LinearSlope: "LinearSlopeReduction",
}
const convolutionShaders = {
    ConvolutionMean:"MeanConvolution",
    ConvolutionMin:"MinConvolution",
    ConvolutionMax:"MaxConvolution",
    ConvolutionStandardDeviation:"StDevConvolution",
    ConvolutionCorrelation:"CorrelationConvolution",
    ConvolutionLinearSlope:"TwoVarLinearSlopeConvolution",
    ConvolutionCovariance:"CovarianceConvolution"
}

const multiVariate = {
    Correlation:"CorrelationReduction",
    LinearSlope:"TwoVarLinearSlopeReduction",
    Covariance:"CovarianceReduction"
}

let devicePromise: Promise<{device: GPUDevice | undefined, hasF16: boolean}> | null = null;

const PIPELINE_CACHE_MAX = 64;
const pipelineCache = new WeakMap<GPUDevice, Map<string, GPUComputePipeline>>();

function getOrCreateComputePipeline(
    device: GPUDevice,
    cacheKey: string,
    shaderCode: string,
    label: string
): GPUComputePipeline {
    let deviceMap = pipelineCache.get(device);
    if (!deviceMap) {
        deviceMap = new Map<string, GPUComputePipeline>();
        pipelineCache.set(device, deviceMap);
    }
    const cached = deviceMap.get(cacheKey);
    if (cached) {
        deviceMap.delete(cacheKey);
        deviceMap.set(cacheKey, cached);
        return cached;
    }
    const computeModule = device.createShaderModule({
        label: `${label} module`,
        code: shaderCode,
    });
    const pipeline = device.createComputePipeline({
        label: `${label} pipeline`,
        layout: 'auto',
        compute: {
            module: computeModule,
        },
    });
    deviceMap.set(cacheKey, pipeline);
    if (deviceMap.size > PIPELINE_CACHE_MAX) {
        const oldest = deviceMap.keys().next().value;
        if (oldest !== undefined) deviceMap.delete(oldest);
    }
    return pipeline;
}

const InitializeDevice = () => {
    if (!devicePromise) devicePromise = CreateDevice();
    return devicePromise;
}

const CreateDevice = async () => {
    const adapter = await navigator.gpu?.requestAdapter();
    const maxSize = adapter?.limits.maxBufferSize;
    const maxStorage = adapter?.limits.maxStorageBufferBindingSize;
    const hasF16 = adapter ? adapter.features.has("shader-f16") : false
    const device = hasF16 ? await adapter?.requestDevice({requiredFeatures: ["shader-f16"], requiredLimits: {
        maxBufferSize: maxSize,
        maxStorageBufferBindingSize: maxStorage}}) : 
        await adapter?.requestDevice({requiredLimits: {
            maxBufferSize: maxSize,
            maxStorageBufferBindingSize: maxStorage 
    }});
    if (!device) {
        devicePromise = null;
        return {device, hasF16};
    }
    device.lost.then(() => { devicePromise = null; }); // Recreate on next call if lost
    return {device, hasF16};
}

export async function DataProcess(
    inputArray : ArrayBufferView, 
    secondArray: ArrayBufferView | undefined,
    dimInfo : {
        shape: number[], 
        strides: number[]
    }, 
    operation: string,
    kernelOp: string | undefined,
    kernel: {
        size: number, 
        depth: number
    },
    reduceDim: number | undefined,
    reverse: boolean | undefined
  ){
    // ---- FUNCTION START ----//
    const {device, hasF16} = await InitializeDevice();
    if (!device) { // Redundant check but needed to satisfy typescript that device is not undefined
        Error('need a browser that supports WebGPU');
        return;
    }
    // ---- Unload Parameters ---- //
    const {strides, shape} = dimInfo;
    const {size:kernelSize, depth:kernelDepth} = kernel;
    const xStride = strides.at(-1);
    const yStride = strides.at(-2) ?? 0;
    const zStride = strides.at(-3) ?? 0;
    const isMultiVar = Boolean(secondArray)
    const isCUMSUM = operation === 'CUMSUM3D';
    const noReduction = operation === 'Convolution' || isCUMSUM;
    const is3D = noReduction ? shape.length == 3 : false;
    const workerSize = is3D ? 4 : 16; // 16 for 2D outputs and 4 for 3D outputs
    const thisShape = shape.filter((e, idx) => idx != reduceDim || noReduction)
    const dimLength = reduceDim !== undefined ? shape[reduceDim] : undefined;
    const outputSize = thisShape.reduce((val, acc) => val * acc, 1)
    const workGroups = thisShape.map(e => Math.ceil(e/workerSize));
    const precision = hasF16 ? 'f16' : 'f32';
    const shaders = createShaders(precision, {wgx:workerSize, wgy:workerSize, wgz: is3D ? workerSize : 1});
    let shaderCatalog: Record<string, any>;
    if (operation == "Convolution"){
        operation =  operation + kernelOp?.replace(/\s+/g, "");
        shaderCatalog = convolutionShaders;
    } else if (isMultiVar) shaderCatalog = multiVariate;
    else if (operation == "CUMSUM3D") shaderCatalog = {CUMSUM3D: "CUMSUM3D"}
    else shaderCatalog = twoDim;
    operation = operation.replace(/\s+/g, "")
    const shaderKey = shaderCatalog[operation as keyof typeof shaderCatalog] as keyof typeof shaders;
    const shader = shaders[shaderKey];
    // ---- START PIPELINE ---- //
    const pipelineKey = `dp:${precision}:${String(shaderKey)}:${workerSize}:${is3D ? workerSize : 1}:${shader.length}`;
    const pipeline = getOrCreateComputePipeline(device, pipelineKey, shader, 'analysis compute');

    const defs = makeShaderDataDefinitions(shader);
    const myUniformValues = makeStructuredView(defs.uniforms.params);
    // When 2D [ny, nx] input is padded to [1, ny, nx] for CUMSUM3D, remap reduceDim by +1
    // so reduceDim=0 sums along Y (lat) and reduceDim=1 sums along X (lon), never dummy Z=1.
    const effectiveReduceDim =
        isCUMSUM && shape.length === 2 && reduceDim !== undefined
            ? reduceDim + 1
            : reduceDim;
    const revFlag = Number(Boolean(reverse));
    myUniformValues.set({
        xStride,
        yStride,
        zStride,
        xSize: thisShape.at(-1), 
        ySize: thisShape.at(-2),
        zSize: is3D ? thisShape.at(0) : 1,
        workGroups: [workGroups.at(-1), workGroups.at(-2), is3D ? workGroups[0] : 1],
        kernelDepth: is3D ? kernelDepth : 1,
        kernelSize,
        reduceDim: effectiveReduceDim,
        dimLength,
        reverse: revFlag,
        reverseAxis: revFlag,
    });

    // Normalize input typed arrays to match GPU shader precision (prevents reading float32 bytes as f16!)
    const toShaderView = (arr: ArrayBufferView): ArrayBufferView => {
        if (hasF16) {
            if (arr instanceof Float16Array) return arr;
            if (arr instanceof Float32Array || arr instanceof Float64Array || arr instanceof Int32Array || arr instanceof Uint32Array || arr instanceof Int16Array || arr instanceof Uint16Array || arr instanceof Int8Array || arr instanceof Uint8Array) {
                return new Float16Array(arr as any);
            }
            return arr;
        }
        if (arr instanceof Float32Array) return arr;
        return new Float32Array(arr as any);
    };
    const inputUpload = toShaderView(inputArray);
    const secondUpload = secondArray ? toShaderView(secondArray) : undefined;

    // ---- Create buffers ---- //
    const outputElemBytes = isCUMSUM ? 4 : (hasF16 ? 2 : 4); // if cumsum we use f32 cause it can easily surpass safe f16 limits
    const outputBytes = align4(outputSize * outputElemBytes); // buffer sizes must be a multiple of 4 bytes
    let inputBuffer: GPUBuffer | undefined;
    let secondInputBuffer: GPUBuffer | undefined;
    let outputBuffer: GPUBuffer | undefined;
    let uniformBuffer: GPUBuffer | undefined;
    let readBuffer: GPUBuffer | undefined;
    let isReadMapped = false;

    try {
        inputBuffer = device.createBuffer({
            label: 'Input Buffer',
            size: align4(inputUpload.byteLength),
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        
        secondInputBuffer = secondUpload ? device.createBuffer({
            label: 'Second Input Buffer',
            size: align4(secondUpload.byteLength),
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        }) : undefined;

        outputBuffer = device.createBuffer({
            label: 'Output Buffer',
            size: outputBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
        });

        uniformBuffer = device.createBuffer({
            label: 'Uniform Buffer',
            size: myUniformValues.arrayBuffer.byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        readBuffer = device.createBuffer({
            label:'Read Buffer',
            size: outputBytes,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });

        // Write Buffers to GPU
        writeAligned(device, inputBuffer, inputUpload);
        if (secondUpload && secondInputBuffer) {
            writeAligned(device, secondInputBuffer, secondUpload);
        }
        device.queue.writeBuffer(uniformBuffer, 0, myUniformValues.arrayBuffer as GPUAllowSharedBufferSource);
        const offset = secondInputBuffer ? 1 : 0;

        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries:[ { binding: 0, resource: { buffer: inputBuffer } },
            ...(secondInputBuffer ? [{ binding: 1, resource: { buffer: secondInputBuffer } }] : []),
            { binding: 1 + offset, resource: { buffer: outputBuffer } },
            { binding: 2 + offset, resource: { buffer: uniformBuffer } }]
        });


        const encoder = device.createCommandEncoder({
            label: 'convolution encoder',
        });
        const pass = encoder.beginComputePass({
            label: 'convolution compute pass',
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(workGroups.at(-1) as number, workGroups.at(-2), is3D ? workGroups[0] : 1)
        pass.end();

        encoder.copyBufferToBuffer(
            outputBuffer, 0,
            readBuffer, 0,
            outputBytes
        );

        // Submit work to GPU
        device.queue.submit([encoder.finish()]);

        // Map staging buffer to read results
        await readBuffer.mapAsync(GPUMapMode.READ);
        isReadMapped = true;
        const resultArrayBuffer = readBuffer.getMappedRange();
        let results;
        let scalingFactor = 0;
        if (isCUMSUM) {
            const float32Arr = new Float32Array(resultArrayBuffer.slice(0, outputSize * outputElemBytes));
            const [minVal, maxVal] = ArrayMinMax(float32Arr);
            const hasFinite = Number.isFinite(minVal) && Number.isFinite(maxVal);
            const thisMax = hasFinite ? Math.max(Math.abs(minVal), Math.abs(maxVal)) : 0;
            if (!hasFinite || thisMax <= 65504) {
                results = hasF16 ? new Float16Array(float32Arr) : float32Arr;
            } else {
                const thisScaling = Math.ceil(Math.log10(thisMax / 65504));
                if (thisScaling > 0 && Number.isFinite(thisScaling)) {
                    RescaleArray(float32Arr, thisScaling);
                    scalingFactor = thisScaling;
                }
                results = hasF16 ? new Float16Array(float32Arr) : float32Arr;
            }
        } else {
            results = hasF16
                ? new Float16Array(resultArrayBuffer.slice(0, outputSize * outputElemBytes))
                : new Float32Array(resultArrayBuffer.slice(0, outputSize * outputElemBytes));
        }

        readBuffer.unmap();
        isReadMapped = false;
        return {array:results, shape:thisShape, scalingFactor};
    } finally {
        if (isReadMapped && readBuffer) {
            try { readBuffer.unmap(); } catch {}
        }
        inputBuffer?.destroy();
        secondInputBuffer?.destroy();
        outputBuffer?.destroy();
        uniformBuffer?.destroy();
        readBuffer?.destroy();
    }
}

export async function Convolve(inputArray :  ArrayBufferView, dimInfo : {shape: number[], strides: number[]}, kernel: {kernelSize: number, kernelDepth: number}){
    const {kernelSize:size, kernelDepth:depth} = kernel;
    const output = await DataProcess(inputArray, undefined, dimInfo, "Convolution", "Mean", {size, depth}, undefined, undefined)
    return output?.array;
}


export async function CustomShader(inputArray :  ArrayBufferView, dimInfo : {dataShape: number[], outputShape: number[], strides: number[]}, kernel: {kernelSize: number, kernelDepth: number}, reduceDim: number, shaderCode: string){
    const {device, hasF16} = await InitializeDevice();
    if (!device) { // Redundant check but needed to satisfy typescript that device is not undefined
        Error('need a browser that supports WebGPU');
        return;
    }
    const {strides, dataShape, outputShape} = dimInfo;
    const {kernelDepth, kernelSize} = kernel;
    const dimLength = dataShape[reduceDim];

    const rank = outputShape.length;
    const is2D = rank === 2
    const shape = is2D ? [1, ...outputShape] : outputShape;
    const outputSize = shape.map(e => e).reduce((a,b) => a*b, 1);
    const [zStride, yStride, xStride] = dataShape.length === 3 
        ?   [strides[0], strides[1], strides[2]]
        :   [1, strides[strides.length-2], strides[strides.length-1]]

    const scaler = is2D ? 16 : 4; // We assume the workgroups are 4 threads per dimension for 3D and 16 threads per dimension for 2D
    const workGroups = shape.map(e => Math.ceil(e/scaler))
    const pipelineKey = `custom:${hasF16 ? 'f16' : 'f32'}:${scaler}:${shaderCode}`;
    const pipeline = getOrCreateComputePipeline(device, pipelineKey, shaderCode, 'Custom Shader');

    const defs = makeShaderDataDefinitions(shaderCode);
    const myUniformValues = makeStructuredView(defs.uniforms.params);
    myUniformValues.set({
        xStride,
        yStride,
        zStride,
        xSize: shape[2], 
        ySize: shape[1],
        zSize: shape[0],
        workGroups:[workGroups[2], workGroups[1], workGroups[0]],
        kernelDepth,
        kernelSize,
        reduceDim,
        dimLength
    });
    
    // Create buffers
    const outputBytes = align4(outputSize * (hasF16 ? 2 : 4)); // buffer sizes must be a multiple of 4 bytes
    let inputBuffer: GPUBuffer | undefined;
    let outputBuffer: GPUBuffer | undefined;
    let uniformBuffer: GPUBuffer | undefined;
    let readBuffer: GPUBuffer | undefined;
    let isReadMapped = false;

    try {
        inputBuffer = device.createBuffer({
            label: 'Input Buffer',
            size: align4(inputArray.byteLength * (hasF16 ? 1 : 2)), 
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });

        outputBuffer = device.createBuffer({
            label: 'Output Buffer',
            size: outputBytes,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
        });

        uniformBuffer = device.createBuffer({
            label: 'Uniform Buffer',
            size: myUniformValues.arrayBuffer.byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });

        readBuffer = device.createBuffer({
            label:'Read Buffer',
            size: outputBytes,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });

        // Write Buffers to GPU
        writeAligned(device, inputBuffer, hasF16 ? inputArray : new Float32Array(inputArray as Float16Array));
        device.queue.writeBuffer(uniformBuffer, 0, myUniformValues.arrayBuffer as GPUAllowSharedBufferSource);

        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: inputBuffer } },
                { binding: 1, resource: { buffer: outputBuffer } },
                { binding: 2, resource: { buffer: uniformBuffer } },
            ],
        });
        const encoder = device.createCommandEncoder({
            label: 'convolution encoder',
        });
        const pass = encoder.beginComputePass({
            label: 'convolution compute pass',
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindGroup);
        if (is2D){
            pass.dispatchWorkgroups(workGroups[1], workGroups[2]); //Honestly don't know why it's Y/X on 2D but X/Y/Z on 3D but it is what it is
        } else {
            pass.dispatchWorkgroups(workGroups[2], workGroups[1], workGroups[0]);
        }
        pass.end();

        encoder.copyBufferToBuffer(
            outputBuffer, 0,
            readBuffer, 0,
            outputBytes
        );

        // Submit work to GPU
        device.queue.submit([encoder.finish()]);

        // Map staging buffer to read results
        await readBuffer.mapAsync(GPUMapMode.READ);
        isReadMapped = true;
        const resultArrayBuffer = readBuffer.getMappedRange();
        const results = hasF16 ? new Float16Array(resultArrayBuffer.slice(0, outputSize * 2)) : new Float16Array(new Float32Array(resultArrayBuffer.slice(0, outputSize * 4)));

        readBuffer.unmap();
        isReadMapped = false;
        return results;
    } finally {
        if (isReadMapped && readBuffer) {
            try { readBuffer.unmap(); } catch {}
        }
        inputBuffer?.destroy();
        outputBuffer?.destroy();
        uniformBuffer?.destroy();
        readBuffer?.destroy();
    }
}