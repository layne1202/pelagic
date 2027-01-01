import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { ArrayMinMax, linspace } from '@/lib/helpers';
import { useErrorStore } from '@/stores/ErrorStore';
import * as THREE from 'three';
import proj4 from 'proj4';
import { getAxisIndices } from '@/hooks/useAxisIndices';
import { useZarrStore } from '@/stores/ZarrStore';
import { getDimAxis, getAxisDimAxis} from '@/hooks';
import { DEFAULT_NATIVE_CRS, parseCentralLon, detectPresetId, PROJECTION_PRESETS } from '@/data/geo/projectionPresets';
import { normalizeLonToRange, unwrapLonAxis } from '@/lib/lonWrap';

export function checkProjString(projString: string){
    const {setError} = useErrorStore.getState()
    try{
        proj4(projString)
        return true
    } catch{
        setError('badProj')
        return false
    }
}

export function clearProjectionData(){
     const gs = useGlobalStore.getState();
     gs.setRemapTexture(undefined);
     gs.setRemapBorders(undefined);
     usePlotStore.setState({
        nativeCRS: undefined,
        destCRS:undefined,
     })
}

export function resetProjection(){
    const {dimArrays, dimNames, dimUnits, shape, setRemapTexture, setRemapBorders} = useGlobalStore.getState()
    const {xSlice, ySlice} = useZarrStore.getState()
    usePlotStore.setState({ // Need to set this before getDimAxis()
        xSlice, 
        ySlice,
    })
    const {xArray, yArray} = getDimAxis()
    if (!xArray || !yArray || xArray.length < 2 || yArray.length < 2) return;
    const xLength = xArray.length;
    const yLength = yArray.length;
    const aspectRatio = xLength/yLength;
    const newShape = new THREE.Vector3().copy(shape)
    newShape.y = 2/aspectRatio;
    setRemapTexture(undefined);
    setRemapBorders(undefined);
    useGlobalStore.setState({
        axisDimArrays: dimArrays,
        axisDimUnits: dimUnits,
        axisDimNames: dimNames,
        shape: newShape,
    })
    usePlotStore.setState({
        destCRS: undefined,
    })
    handleIrregularGrid()
}

function normalizeArray(array: number[], min?: number, max?: number): number[]{
    const len = array.length;
    if (min === undefined || max === undefined){
        min = Infinity; max = -Infinity;
        for (let i = 0; i < len; i++){
            const v = array[i];
            if (v < min) min = v;
            if (v > max) max = v;
        }
    }
    const range = max - min;
    const scaler = range === 0 ? 0 : 1 / range;
    const out = new Array<number>(len);
    for (let i = 0; i < len; i++){
        out[i] = (array[i] - min) * scaler;
    }
    return out;
}

function signedPeriodicStep(a: number, b: number): number {
    let d = (b - a) % 360;
    if (d > 180) d -= 360;
    else if (d <= -180) d += 360;
    return d;
}

function isMonotonicArray(arr: ArrayLike<number>): boolean {
    const n = arr.length;
    if (n < 2) return true;
    let inc = true;
    let dec = true;
    for (let i = 1; i < n; i++) {
        const a = Number(arr[i - 1]);
        const b = Number(arr[i]);
        if (b < a) inc = false;
        if (b > a) dec = false;
        if (!inc && !dec) return false;
    }
    return true;
}

/**
 * Unwraps antimeridian-wrapping longitude arrays (e.g. JAMSTEC [0.5..179.5, -179.5..-0.5])
 * into a continuous monotonic sequence ([0.5..359.5]) when coordinates are in degree bounds.
 */
export function unwrapMonotonicLon(xArray: ArrayLike<number>): {
    unwrapped: number[];
    wasWrapped: boolean;
    monotonic: boolean;
} {
    const n = xArray.length;
    const raw = Array.from(xArray, Number);
    if (n < 2) return { unwrapped: raw, wasWrapped: false, monotonic: true };
    const [rawMin, rawMax] = ArrayMinMax(raw);
    const inDegRange = Number.isFinite(rawMin) && Number.isFinite(rawMax) && rawMin >= -365 && rawMax <= 365;
    if (!inDegRange) {
        return { unwrapped: raw, wasWrapped: false, monotonic: isMonotonicArray(raw) };
    }
    const out = new Array<number>(n);
    out[0] = raw[0];
    let offset = 0;
    let wasWrapped = false;
    for (let i = 1; i < n; i++) {
        const delta = raw[i] - raw[i - 1];
        if (delta < -180) {
            offset += 360;
            wasWrapped = true;
        } else if (delta > 180) {
            offset -= 360;
            wasWrapped = true;
        }
        out[i] = raw[i] + offset;
    }
    return { unwrapped: out, wasWrapped, monotonic: isMonotonicArray(out) };
}

export function isUniformStep(array: number[] | undefined, isLon = false): boolean {
    if (!array || array.length < 3) return true; // any undefined or 0–2 element array trivially qualifies
    const len = array.length;
    let usePeriodic = false;
    if (isLon) {
        const [mn, mx] = ArrayMinMax(array);
        usePeriodic = Number.isFinite(mn) && Number.isFinite(mx) && mn >= -365 && mx <= 365;
    }
    const step = usePeriodic ? signedPeriodicStep(array[0], array[1]) : (array[1] - array[0]);
    const absStep = Math.abs(step);
    if (absStep < 1e-12) return false; // Reject tiny steps to avoid exploding ratios
    for (let i = 2; i < len; i++) {
        const diff = usePeriodic ? signedPeriodicStep(array[i - 1], array[i]) : (array[i] - array[i - 1]);
        if ((Math.abs(diff - step) / absStep) > 0.01) { // > 1% divergence or sign reversal -> irregular
            return false;
        }
    }
    return true;
}

const CACHED_TEX_DISPOSE = Symbol('pelagicCachedTexDispose');
type CachedDataTexture = THREE.DataTexture & {
    [CACHED_TEX_DISPOSE]?: () => void;
    __pelagicCached?: boolean;
};

function coordArrayFingerprint(arr: ArrayLike<number>): string {
    const n = arr.length;
    if (n === 0) return '0';
    const first = Number(arr[0]);
    const mid = Number(arr[n >> 1]);
    const last = Number(arr[n - 1]);
    const step = Math.max(1, Math.floor(n / 16));
    let sum = 0;
    let weighted = 0;
    for (let i = 0; i < n; i += step) {
        const v = Number(arr[i]);
        if (Number.isFinite(v)) {
            sum += v;
            weighted += v * ((i % 17) + 1);
        }
    }
    return `${n}:${first.toPrecision(8)}:${mid.toPrecision(8)}:${last.toPrecision(8)}:${sum.toPrecision(8)}:${weighted.toPrecision(8)}`;
}

function protectCachedTexture(tex: THREE.DataTexture): CachedDataTexture {
    const cached = tex as CachedDataTexture;
    if (cached[CACHED_TEX_DISPOSE]) return cached;
    const origDispose = tex.dispose.bind(tex);
    let allowDispose = false;
    cached.__pelagicCached = true;
    cached[CACHED_TEX_DISPOSE] = () => {
        allowDispose = true;
        cached.__pelagicCached = false;
        tex.dispose = origDispose;
        origDispose();
    };
    // Prevent callers/stores (e.g. GlobalStore.setRemapTexture/setRemapBorders) from disposing
    // a texture that is still held in our LRU cache; actual GPU disposal happens on LRU eviction.
    tex.dispose = () => {
        if (allowDispose) origDispose();
    };
    return cached;
}

function evictCachedTexture(tex: CachedDataTexture | undefined): void {
    if (!tex) return;
    const realDispose = tex[CACHED_TEX_DISPOSE];
    if (!realDispose) {
        try { tex.dispose(); } catch {}
        return;
    }
    const gs = useGlobalStore.getState();
    if (tex === gs.remapTexture || tex === gs.remapBorders) {
        // Still bound to store: unprotect so GlobalStore disposes it safely once replaced
        tex.__pelagicCached = false;
        delete tex[CACHED_TEX_DISPOSE];
        tex.dispose = THREE.DataTexture.prototype.dispose;
        return;
    }
    const disposeSafely = () => {
        try { realDispose(); } catch {}
    };
    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(disposeSafely));
    } else {
        setTimeout(disposeSafely, 50);
    }
}

const UV_CACHE_MAX = 8;
const irregularUVCache = new Map<string, CachedDataTexture>();
const inverseUVCache = new Map<string, CachedDataTexture>();

function getLRU<T>(cache: Map<string, T>, key: string): T | undefined {
    const hit = cache.get(key);
    if (hit === undefined) return undefined;
    cache.delete(key);
    cache.set(key, hit);
    return hit;
}

function setLRUTexture(cache: Map<string, CachedDataTexture>, key: string, tex: CachedDataTexture, maxEntries = UV_CACHE_MAX): void {
    const prev = cache.get(key);
    if (prev && prev !== tex) {
        cache.delete(key);
        evictCachedTexture(prev);
    } else if (prev === tex) {
        cache.delete(key);
    }
    cache.set(key, tex);
    if (cache.size > maxEntries) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) {
            const evicted = cache.get(oldestKey);
            cache.delete(oldestKey);
            evictCachedTexture(evicted);
        }
    }
}

export function isSeparableCylindricalCRS(nativeCRS: string, destCRS: string): boolean {
    if (!/longlat|latlong|4326/i.test(nativeCRS)) return false;
    const presetId = detectPresetId(destCRS);
    if (presetId !== 'eqc' && presetId !== 'merc' && presetId !== 'mill' && presetId !== 'cea') {
        return false;
    }
    // Reject any rotated, oblique, axis-swapped, or custom 3D datum-shift CRS
    const nonSeparableRe = /\+(o_proj|o_lat_p|o_lon_p|alpha|gamma|rot|axis|towgs84|nadgrids|geoidgrids|wktext)\b/i;
    if (nonSeparableRe.test(destCRS) || nonSeparableRe.test(nativeCRS)) return false;
    return true;
}

function createIrregularUV(
    xArray: Array<number>,
	yArray: Array<number>,
    _flipY: boolean,
) {
    const width = xArray.length;
    const height = yArray.length;
    const cacheKey = `${coordArrayFingerprint(xArray)}|${coordArrayFingerprint(yArray)}|${width}x${height}`;
    const cached = getLRU(irregularUVCache, cacheKey);
    if (cached) {
        useGlobalStore.getState().setRemapBorders(cached);
        return;
    }

    const data = new Uint16Array(width * height * 4);

    const lonUnwrap = unwrapMonotonicLon(xArray);
    const xWork = lonUnwrap.unwrapped;
    const [yMin, yMax] = ArrayMinMax(yArray);
    const ySpace = linspace(yMin, yMax, height);

    // Precompute 1D lookup tables (~50x faster than binary search inside nested loop)
    const uTable = new Uint16Array(width);
    const iuTable = new Uint16Array(width);
    if (lonUnwrap.monotonic) {
        const [xMin, xMax] = ArrayMinMax(xWork);
        const xSpace = linspace(xMin, xMax, width);
        for (let i = 0; i < width; i++) {
            const xi = fractionalIndex(xWork, xSpace[i]);
            const u = ((xi ?? 0) + 0.5) / width;
            const ix = xArray[i];
            const iu = ((((ix + 180) % 360) + 360) % 360) / 360;
            uTable[i] = THREE.DataUtils.toHalfFloat(u);
            iuTable[i] = THREE.DataUtils.toHalfFloat(iu);
        }
    } else {
        const wrapLon180 = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;
        const lonPairs = Array.from(xArray, (v, idx) => ({ lon: wrapLon180(Number(v)), idx }));
        lonPairs.sort((a, b) => a.lon - b.lon);
        const sortedLon = lonPairs.map((p) => p.lon);
        const origLonIdx = lonPairs.map((p) => p.idx);
        const xSpace = linspace(sortedLon[0] ?? -180, sortedLon[sortedLon.length - 1] ?? 180, width);
        for (let i = 0; i < width; i++) {
            const pos = findNearestIndex(sortedLon, xSpace[i]);
            const origIdx = origLonIdx[pos] ?? 0;
            const u = (origIdx + 0.5) / width;
            const ix = xArray[i];
            const iu = ((((ix + 180) % 360) + 360) % 360) / 360;
            uTable[i] = THREE.DataUtils.toHalfFloat(u);
            iuTable[i] = THREE.DataUtils.toHalfFloat(iu);
        }
    }
    const vTable = new Uint16Array(height);
    const ivTable = new Uint16Array(height);
    for (let j = 0; j < height; j++) {
        const yi = fractionalIndex(yArray, ySpace[j]);
        const v = ((yi ?? 0) + 0.5) / height;
        const iy = yArray[j];
        const iv = (iy + 90) / 180;
        vTable[j] = THREE.DataUtils.toHalfFloat(v);
        ivTable[j] = THREE.DataUtils.toHalfFloat(iv);
    }

    let ptr = 0;
    for (let j = 0; j < height; j++) {
        const vHalf = vTable[j];
        const ivHalf = ivTable[j];
        for (let i = 0; i < width; i++) {
            data[ptr++] = uTable[i];
            data[ptr++] = vHalf;
            data[ptr++] = iuTable[i];
            data[ptr++] = ivHalf;
        }
    }
    const texture = protectCachedTexture(new THREE.DataTexture(
		data,
		width,
		height,
		THREE.RGBAFormat,
		THREE.HalfFloatType,
	));
    texture.magFilter = THREE.NearestFilter;
	texture.minFilter = THREE.NearestFilter;
	texture.wrapS = THREE.ClampToEdgeWrapping;
	texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.flipY = false;
    texture.needsUpdate = true;
    setLRUTexture(irregularUVCache, cacheKey, texture);
    useGlobalStore.getState().setRemapBorders(texture);
}

function createInverseUV(
	xArray: Array<number>,
	yArray: Array<number>,
    _is360: boolean,
	resolution : number,
) {
	// Creates an inverse UV map in canonical [-180, 180] x [-90, 90] geographic mask space
	// (matching giveMaskUV directly with zero is360 shift ambiguity inside shaders).
	const safeRes = Math.max(64, Math.min(1024, Math.round(resolution)));
	const width = safeRes*2; 
	const height = safeRes;
	const cacheKey = `${coordArrayFingerprint(xArray)}|${coordArrayFingerprint(yArray)}|${width}x${height}`;
	const cached = getLRU(inverseUVCache, cacheKey);
	if (cached) {
		return cached;
	}

	const unwrappedInfo = unwrapLonAxis(xArray);
	const lonMonotonic = isMonotonicArray(unwrappedInfo.values);
	const wrapLon180 = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;
	const lonPairs = Array.from(xArray, (v, idx) => ({ lon: wrapLon180(Number(v)), idx }));
	lonPairs.sort((a, b) => a.lon - b.lon);
	const sortedLon = lonPairs.map(p => p.lon);
	const origLonIdx = lonPairs.map(p => p.idx);
	const lonMin180 = sortedLon[0] ?? -180;
	const lonMax180 = sortedLon[sortedLon.length - 1] ?? 180;
	const uMin = unwrappedInfo.min;
	const uMax = unwrappedInfo.max;
	const avgLonStep = xArray.length > 1
		? (lonMonotonic ? unwrappedInfo.span : (lonMax180 - lonMin180)) / (xArray.length - 1)
		: 0;
	const isGlobalLon = (lonMonotonic ? unwrappedInfo.span : (lonMax180 - lonMin180)) + avgLonStep >= 355;

	const normY = normalizeArray(yArray, -90, 90);
	const [yMin, yMax] = ArrayMinMax(normY);

    // Precompute 1D column lookup tables (~40x faster: avoids 2M redundant binary searches)
    const iNormTable = new Uint16Array(width);
    const uValidTable = new Uint8Array(width);
    const xDenom = xArray.length > 1 ? xArray.length : 1;
    const lastPos = sortedLon.length - 1;
    for (let i = 0; i < width; i++) {
        const u = width > 1 ? (i + 0.5) / width : 0;
        const targetLon = -180 + u * 360;
        if (lonMonotonic && unwrappedInfo.values.length > 0) {
            const normTarget = normalizeLonToRange(targetLon, uMin, uMax);
            const inSpan = isGlobalLon || (normTarget >= uMin - avgLonStep * 0.5 && normTarget <= uMax + avgLonStep * 0.5);
            let iIdx = findNearestIndex(unwrappedInfo.values, normTarget);
            if (isGlobalLon && unwrappedInfo.values.length > 1) {
                const firstVal = unwrappedInfo.values[0];
                const lastVal = unwrappedInfo.values[unwrappedInfo.values.length - 1];
                const dMid = Math.abs(unwrappedInfo.values[iIdx] - normTarget);
                const dFirstWrap = Math.abs((firstVal + (unwrappedInfo.descending ? -360 : 360)) - normTarget);
                const dLastWrap = Math.abs((lastVal + (unwrappedInfo.descending ? 360 : -360)) - normTarget);
                if (dFirstWrap < dMid && dFirstWrap <= dLastWrap) iIdx = 0;
                else if (dLastWrap < dMid && dLastWrap < dFirstWrap) iIdx = unwrappedInfo.values.length - 1;
            }
            iNormTable[i] = THREE.DataUtils.toHalfFloat(xArray.length > 1 ? (iIdx + 0.5) / xDenom : 0);
            uValidTable[i] = inSpan ? 1 : 0;
        } else {
            let pos = findNearestIndex(sortedLon, targetLon);
            if (isGlobalLon && sortedLon.length > 1) {
                if (targetLon > lonMax180) {
                    const distLast = Math.abs(targetLon - sortedLon[lastPos]);
                    const distFirst = Math.abs((sortedLon[0] + 360) - targetLon);
                    pos = distFirst < distLast ? 0 : lastPos;
                } else if (targetLon < lonMin180) {
                    const distFirst = Math.abs(sortedLon[0] - targetLon);
                    const distLast = Math.abs(targetLon - (sortedLon[lastPos] - 360));
                    pos = distLast < distFirst ? lastPos : 0;
                }
            }
            const iIdx = origLonIdx[pos] ?? 0;
            iNormTable[i] = THREE.DataUtils.toHalfFloat(xArray.length > 1 ? (iIdx + 0.5) / xDenom : 0);
            uValidTable[i] = (isGlobalLon || (targetLon >= lonMin180 && targetLon <= lonMax180)) ? 1 : 0;
        }
    }
    const oneHalf = THREE.DataUtils.toHalfFloat(1);
    const zeroHalf = THREE.DataUtils.toHalfFloat(0);
    const yDenom = yArray.length > 1 ? yArray.length : 1;

	const data = new Uint16Array(width * height * 4); // 4 for RGBA
	let ptr = 0;
	for (let j = 0; j < height; j++) {
		const v = height > 1 ? (j + 0.5) / height : 0;
		const jIdx = findNearestIndex(normY, v);
		const jNormHalf = THREE.DataUtils.toHalfFloat(yArray.length > 1 ? (jIdx + 0.5) / yDenom : 0);
        const vValid = v >= yMin && v <= yMax;
        if (vValid) {
            for (let i = 0; i < width; i++) {
                data[ptr++] = iNormTable[i];
                data[ptr++] = jNormHalf;
                data[ptr++] = uValidTable[i] ? oneHalf : zeroHalf;
                ptr++;
            }
        } else {
            for (let i = 0; i < width; i++) {
                data[ptr++] = iNormTable[i];
                data[ptr++] = jNormHalf;
                data[ptr++] = zeroHalf;
                ptr++;
            }
        }
	}
	const texture = protectCachedTexture(new THREE.DataTexture(
		data,
		width,
		height,
		THREE.RGBAFormat,
		THREE.HalfFloatType,
	));
    texture.magFilter = THREE.NearestFilter;
	texture.minFilter = THREE.NearestFilter;
	texture.wrapS = THREE.ClampToEdgeWrapping;
	texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.needsUpdate = true;
    setLRUTexture(inverseUVCache, cacheKey, texture);
	return texture;
}

interface CachedReproj {
    texture: CachedDataTexture;
    targetWidth: number;
    targetHeight: number;
    xTicks: number[];
    yTicks: number[];
    targetUnits: any;
    aspectRatio: number;
}

const REPROJ_CACHE_MAX = 8;
const reprojCache = new Map<string, CachedReproj>();

export function clearReprojCache(): void {
    for (const entry of reprojCache.values()) {
        evictCachedTexture(entry.texture);
    }
    reprojCache.clear();
    for (const tex of inverseUVCache.values()) {
        evictCachedTexture(tex);
    }
    inverseUVCache.clear();
    for (const tex of irregularUVCache.values()) {
        evictCachedTexture(tex);
    }
    irregularUVCache.clear();
}

function getCachedReproj(key: string): CachedReproj | undefined {
    const hit = reprojCache.get(key);
    if (!hit) return undefined;
    // Refresh LRU order
    reprojCache.delete(key);
    reprojCache.set(key, hit);
    return hit;
}

function setCachedReproj(key: string, entry: CachedReproj): void {
    const prev = reprojCache.get(key);
    if (prev && prev.texture !== entry.texture) {
        reprojCache.delete(key);
        evictCachedTexture(prev.texture);
    } else if (prev) {
        reprojCache.delete(key);
    }
    reprojCache.set(key, entry);
    if (reprojCache.size > REPROJ_CACHE_MAX) {
        const oldest = reprojCache.keys().next().value;
        if (oldest !== undefined) {
            const evicted = reprojCache.get(oldest);
            reprojCache.delete(oldest);
            evictCachedTexture(evicted?.texture);
        }
    }
}

export function handleIrregularGrid(){
    // This is needed for Sphere and other projections where the grid is not uniform. It creates an array for the ticks and update for sphere
    const {xArray, yArray} = getAxisDimAxis();
    const {flipY, borderCompatible, setRemapTexture} = useGlobalStore.getState()
    if (!borderCompatible || !xArray || !yArray || xArray.length < 2 || yArray.length < 2) return;
    const isRegular = isUniformStep(xArray, true) && isUniformStep(yArray, false)
    if (isRegular)  return;
    const {is360Deg, plotType} = usePlotStore.getState();
	if(plotType == 'sphere') {
        const texture = createInverseUV(xArray, yArray, is360Deg, 1024);
        setRemapTexture(texture);
    } else createIrregularUV(xArray, yArray, flipY)
    return
}



export function reproject(resolution: number = 360){
    const {nativeCRS: rawNativeCRS, destCRS, plotType, is360Deg} = usePlotStore.getState()
	const {remapBorders, flipY, borderCompatible, dimArrays, dimUnits, dimNames, setRemapTexture, setRemapBorders } = useGlobalStore.getState()
    const {xArray, yArray} = getDimAxis();
    const nativeCRS = rawNativeCRS || (destCRS ? DEFAULT_NATIVE_CRS : undefined);
    if (!rawNativeCRS && nativeCRS) {
        usePlotStore.setState({ nativeCRS });
    }
	const insufficientCRS = !nativeCRS || !destCRS
    if (plotType == 'sphere' || plotType == 'volume' || plotType == 'point-cloud') {
        // Switching from a reprojected FlatMap leaves axisDimArrays in meters and shape.y at projection aspect;
        // restore geographic degrees & true data aspect before building irregular remapBorders for Volume/PointCloud.
        const curShape = useGlobalStore.getState().shape;
        const { dataShape } = useGlobalStore.getState();
        const nyRaw = dataShape.length >= 2 ? dataShape[dataShape.length - 2] : 0;
        const nxRaw = dataShape.length >= 2 ? dataShape[dataShape.length - 1] : 0;
        const restoredShape = (nyRaw > 0 && nxRaw > 0)
            ? new THREE.Vector3(2, (nyRaw / nxRaw) * 2, curShape.z)
            : curShape;
        setRemapTexture(undefined);
        setRemapBorders(undefined);
        useGlobalStore.setState({
            axisDimArrays: dimArrays,
            axisDimUnits: dimUnits,
            axisDimNames: dimNames,
            shape: restoredShape,
        });
    } else {
        setRemapTexture(undefined);
    }
    if (!borderCompatible) return;
    if (!xArray || !yArray || xArray.length < 2 || yArray.length < 2) return;
	if (insufficientCRS || plotType == 'sphere' || plotType == 'volume' || plotType == 'point-cloud'){
		// Build inverse UV for Sphere and forward/inverse remapBorders for non-uniform grids in Volume & PointCloud
		// (fixes ~12° coastline vs NaN landmass drift on Mercator-stretched grids like GLOBAL_DO).
		handleIrregularGrid();
		return;
	}
    if (!checkProjString(destCRS) || !checkProjString(nativeCRS)) return;
    const {xIdx, yIdx} = getAxisIndices()
    const width = xArray.length;
    const height = yArray.length;
    if (width < 2 || height < 2) return;

    // Ensure non-uniform latitude/longitude grids (e.g. GLOBAL_DO Mercator-stretched 545-row grid)
    // keep exact geographic remapBorders so land_mask.webp, coastlines, and GPU basin masks align pixel-perfectly.
    if (!isUniformStep(xArray, true) || !isUniformStep(yArray, false)) {
        createIrregularUV(xArray, yArray, flipY);
    } else if (remapBorders) {
        setRemapBorders(undefined);
    }

    // Unwrap antimeridian-wrapping longitude arrays (e.g. JAMSTEC [0.5..179.5, -179.5..-0.5] -> [0.5..359.5])
    const isGeoNative = /longlat|latlong|4326/i.test(nativeCRS);
    const lonUnwrap = isGeoNative
        ? unwrapMonotonicLon(xArray)
        : { unwrapped: Array.from(xArray, Number), wasWrapped: false, monotonic: isMonotonicArray(xArray) };
    const xWork = lonUnwrap.unwrapped;

    const [xMinRaw, xMaxRaw] = ArrayMinMax(xWork);
    const [yMinRaw, yMaxRaw] = ArrayMinMax(yArray);
    const adjustedResolution = Math.max(64, Math.min(1024, resolution));
    const cacheKey = `${destCRS}|${nativeCRS}|${coordArrayFingerprint(xWork)}|${coordArrayFingerprint(yArray)}|${lonUnwrap.wasWrapped ? 1 : 0}|${adjustedResolution}|${flipY ? 1 : 0}|${plotType}|${is360Deg ? 1 : 0}`;
    const cached = getCachedReproj(cacheKey);
    if (cached) {
        const {axisDimArrays, axisDimUnits, axisDimNames, shape} = useGlobalStore.getState();
        const newAxisDimArrays = [...axisDimArrays];
        newAxisDimArrays[xIdx] = cached.xTicks;
        newAxisDimArrays[yIdx] = cached.yTicks;
        const newAxisDimUnits = [...axisDimUnits];
        //@ts-ignore At this point these are all valid
        newAxisDimUnits[xIdx] = cached.targetUnits;
        //@ts-ignore At this point these are all valid
        newAxisDimUnits[yIdx] = cached.targetUnits;
        const newAxisDimNames = [...axisDimNames];
        newAxisDimNames[xIdx] = 'X';
        newAxisDimNames[yIdx] = 'Y';
        const newShape = new THREE.Vector3().copy(shape);
        newShape.y = 2 / cached.aspectRatio;
        setRemapTexture(cached.texture);
        useGlobalStore.setState({
            axisDimArrays: newAxisDimArrays,
            axisDimUnits: newAxisDimUnits,
            axisDimNames: newAxisDimNames,
            shape: newShape,
        });
        return;
    }

    const dxStep = Math.abs(xMaxRaw - xMinRaw) / Math.max(width - 1, 1);
    const wrapsLon = lonUnwrap.wasWrapped || (xMaxRaw - xMinRaw) >= 345;

    // Detect preset rules (lat clamp for Mercator/Van der Grinten, hemisphere cap for polar)
    const presetId = detectPresetId(destCRS);
    const preset = PROJECTION_PRESETS.find((p) => p.id === presetId);
    const lon0 = parseCentralLon(destCRS) ?? 0;

    let sampleMinLat = yMinRaw;
    let sampleMaxLat = yMaxRaw;
    if (preset?.latClamp) {
        sampleMinLat = Math.max(sampleMinLat, preset.latClamp[0]);
        sampleMaxLat = Math.min(sampleMaxLat, preset.latClamp[1]);
    }
    if (preset?.polarHemisphere === 'north') {
        sampleMinLat = Math.max(sampleMinLat, 0);
    } else if (preset?.polarHemisphere === 'south') {
        sampleMaxLat = Math.min(sampleMaxLat, 0);
    }

    const proj = proj4(nativeCRS, destCRS);
    // Check whether destination CRS is strictly 1D axis-separable cylindrical (eqc/merc/mill/cea)
    // using both CRS string validation AND a 4-point numerical separability invariance probe.
    let isCylindrical1D = false;
    if (isSeparableCylindricalCRS(nativeCRS, destCRS)) {
        try {
            const pLonA = xMinRaw + (xMaxRaw - xMinRaw) * 0.25;
            const pLonB = xMinRaw + (xMaxRaw - xMinRaw) * 0.75;
            const pLatA = sampleMinLat + (sampleMaxLat - sampleMinLat) * 0.25;
            const pLatB = sampleMinLat + (sampleMaxLat - sampleMinLat) * 0.75;
            const fAA = proj.forward([pLonA, pLatA]);
            const fAB = proj.forward([pLonA, pLatB]);
            const fBA = proj.forward([pLonB, pLatA]);
            const fBB = proj.forward([pLonB, pLatB]);
            if (
                Number.isFinite(fAA[0]) && Number.isFinite(fAA[1]) &&
                Number.isFinite(fAB[0]) && Number.isFinite(fAB[1]) &&
                Number.isFinite(fBA[0]) && Number.isFinite(fBA[1]) &&
                Number.isFinite(fBB[0]) && Number.isFinite(fBB[1]) &&
                Math.abs(fAA[0] - fAB[0]) <= 1e-4 &&
                Math.abs(fBA[0] - fBB[0]) <= 1e-4 &&
                Math.abs(fAA[1] - fBA[1]) <= 1e-4 &&
                Math.abs(fAB[1] - fBB[1]) <= 1e-4
            ) {
                isCylindrical1D = true;
            }
        } catch {
            isCylindrical1D = false;
        }
    }

    // Sample a dense interior grid + seam meridians (lon_0 ± 179.95°) so rotated
    // global projections like Robinson/Mollweide/Equal Earth at 150°E AND regional 0..360 grids
    // crossing lon_0 + 180 never clip edges.
    const sampleLons = linspace(xMinRaw, xMaxRaw, 72);
    if (wrapsLon) {
        sampleLons.push(lon0, lon0 + 179.95, lon0 - 179.95, lon0 + 90, lon0 - 90);
    } else if (isGeoNative) {
        const seamLon = normalizeLonToRange(lon0 + 180, xMinRaw, xMaxRaw);
        if (seamLon > xMinRaw + 0.1 && seamLon < xMaxRaw - 0.1) {
            sampleLons.push(seamLon - 0.05, seamLon + 0.05);
        }
        const centerInSpan = normalizeLonToRange(lon0, xMinRaw, xMaxRaw);
        if (centerInSpan >= xMinRaw && centerInSpan <= xMaxRaw) {
            sampleLons.push(centerInSpan);
        }
    }
    const sampleLats = linspace(sampleMinLat, sampleMaxLat, 48);
    if (sampleMinLat < 0 && sampleMaxLat > 0) sampleLats.push(0);

    let [minX, minY] = [Infinity, Infinity];
    let [maxX, maxY] = [-Infinity, -Infinity];
    if (isCylindrical1D) {
        const refLat = (sampleMinLat <= 0 && sampleMaxLat >= 0) ? 0 : 0.5 * (sampleMinLat + sampleMaxLat);
        const refLon = wrapsLon ? lon0 : 0.5 * (xMinRaw + xMaxRaw);
        for (let k = 0; k < sampleLons.length; k++) {
            try {
                const [px] = proj.forward([sampleLons[k], refLat]);
                if (!Number.isFinite(px)) continue;
                if (px < minX) minX = px;
                if (px > maxX) maxX = px;
            } catch {
                // ignore out-of-domain sample
            }
        }
        for (let k = 0; k < sampleLats.length; k++) {
            try {
                const [, py] = proj.forward([refLon, sampleLats[k]]);
                if (!Number.isFinite(py)) continue;
                if (py < minY) minY = py;
                if (py > maxY) maxY = py;
            } catch {
                // ignore out-of-domain sample
            }
        }
    } else {
        for (const lat of sampleLats) {
            for (const lon of sampleLons) {
                try {
                    const [px, py] = proj.forward([lon, lat]);
                    if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
                    if (px < minX) minX = px;
                    if (px > maxX) maxX = px;
                    if (py < minY) minY = py;
                    if (py > maxY) maxY = py;
                } catch {
                    // ignore out-of-domain sample
                }
            }
        }
    }
    if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
        return;
    }
    // Keep polar projections nicely square around the pole
    if (preset?.polarHemisphere) {
        const half = Math.max(Math.abs(minX), Math.abs(maxX), Math.abs(minY), Math.abs(maxY));
        minX = -half; maxX = half; minY = -half; maxY = half;
    }
    const xDiff = Math.abs(maxX - minX);
    const yDiff = Math.abs(maxY - minY);
    const aspectRatio = yDiff > 0 ? xDiff / yDiff : 1;

    const domainScale = Math.max(1, xDiff, yDiff);
    function safeInverse(p: any, xy: [number, number], tol = 1e-4) {
        // Proj4 clamps out-of-domain coords rather than returning NaN and divides by zero at (0,0) in vandg;
        // verify forward round-trip with domain-scaled near-zero tolerance and hemisphere checks.
        try {
            let lon = NaN;
            let lat = NaN;
            try {
                [lon, lat] = p.inverse(xy);
            } catch {
                lon = NaN;
                lat = NaN;
            }
            // Handle projections like Van der Grinten where exact origin (0, 0) produces NaN or throws
            if (
                (!Number.isFinite(lon) || !Number.isFinite(lat)) &&
                Math.abs(xy[0]) <= 1e-6 * domainScale &&
                Math.abs(xy[1]) <= 1e-6 * domainScale
            ) {
                const nudge = Math.max(1e-4, 1e-9 * domainScale);
                [lon, lat] = p.inverse([xy[0] + nudge, xy[1] + nudge]);
            }
            if (!Number.isFinite(lon) || !Number.isFinite(lat)) return [lon, lat, 0];
            if (Math.abs(lat) > 90.001) return [lon, lat, 0];
            if (preset?.polarHemisphere === 'north' && lat < -1e-4) return [lon, lat, 0];
            if (preset?.polarHemisphere === 'south' && lat > 1e-4) return [lon, lat, 0];
            const [xCheck, yCheck] = p.forward([lon, lat]);
            if (!Number.isFinite(xCheck) || !Number.isFinite(yCheck)) return [lon, lat, 0];
            const epsX = Math.max(tol * Math.abs(xy[0]), 1e-6 * domainScale);
            const epsY = Math.max(tol * Math.abs(xy[1]), 1e-6 * domainScale);
            if (Math.abs(xCheck - xy[0]) > epsX || Math.abs(yCheck - xy[1]) > epsY) {
                return [lon, lat, 0];
            }
            return [lon, lat, 1];
        } catch {
            return [NaN, NaN, 0];
        }
    }

    function wrapLonToData(lon: number): number {
        if (wrapsLon) {
            const base = xMinRaw - dxStep * 0.5;
            let w = (((lon - base) % 360) + 360) % 360 + base;
            if (w < xMinRaw) w = xMinRaw;
            if (w > xMaxRaw) w = xMaxRaw;
            return w;
        }
        // Normalize inverse [-180, 180] longitude into regional [xMinRaw, xMaxRaw] (e.g. 120..260)
        // so western hemisphere cells (lon > 180°) are never clipped under any projection.
        return isGeoNative ? normalizeLonToRange(lon, xMinRaw, xMaxRaw) : lon;
    }

    // ---- Construct new CRS axis' ----//

    let targetWidth: number;
    let targetHeight: number;
    let data: Uint16Array;
    let xTicks: Array<number>;
    let yTicks: Array<number>;
    if (plotType === 'point-cloud') {
        targetWidth = width;
        targetHeight = height;
        xTicks = linspace(minX, maxX, targetWidth);
        yTicks = flipY ? linspace(maxY, minY, targetHeight) : linspace(minY, maxY, targetHeight);
        data = new Uint16Array(targetWidth * targetHeight * 4);
        const xScaler = 1 / (maxX - minX);
        const yScaler = 1/ (maxY - minY);
        for (let j = 0; j < targetHeight; j++) {
            const y = yArray[j];
            for (let i = 0; i < targetWidth; i++) {
                const x = xArray[i];
                const [px, py] = proj.forward([x, y]);
                const valid = Number(isFinite(px) && isFinite(py))

                const u = (px - minX) * xScaler;
                const v = (py - minY) * yScaler;

                const idx = (j * targetWidth + i) * 4;
                data[idx]     = THREE.DataUtils.toHalfFloat(u);  
                data[idx + 1] = THREE.DataUtils.toHalfFloat(v);
                data[idx + 2] = THREE.DataUtils.toHalfFloat(valid);
            }
        }
    } else {
        targetWidth = Math.ceil(adjustedResolution * aspectRatio);
        targetHeight = adjustedResolution;
        xTicks = linspace(minX, maxX, targetWidth) 
        yTicks = flipY 
            ? linspace(maxY, minY, targetHeight)
            : linspace(minY, maxY, targetHeight)
        data = new Uint16Array(targetWidth * targetHeight * 4);
        const fallBackU = (xArray.length - 0.5) / xArray.length
        const fallBackV = (yArray.length - 0.5) / yArray.length
        const halfWidth = targetWidth / 2;
        const halfHeight = targetHeight / 2;
        const xAscending = xWork[0] <= xWork[xWork.length - 1];
        const xLoVal = xAscending ? xWork[0] : xWork[xWork.length - 1];
        const xHiVal = xAscending ? xWork[xWork.length - 1] : xWork[0];
        const wrapGap = (xLoVal + 360) - xHiVal;
        // Fallback sorted index map for rare non-monotonic longitude arrays
        let sortedLonMap: { sortedLon: number[]; origLonIdx: number[]; lonMin: number; lonMax: number } | null = null;
        if (!lonUnwrap.monotonic) {
            const wrap180 = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;
            const pairs = Array.from(xArray, (v, idx) => ({ lon: wrap180(Number(v)), idx }));
            pairs.sort((a, b) => a.lon - b.lon);
            const sortedLon = pairs.map((p) => p.lon);
            sortedLonMap = {
                sortedLon,
                origLonIdx: pairs.map((p) => p.idx),
                lonMin: sortedLon[0] ?? -180,
                lonMax: sortedLon[sortedLon.length - 1] ?? 180,
            };
        }
        const resolveU = (x: number): number | null => {
            if (sortedLonMap) {
                const targetLon = ((((x + 180) % 360) + 360) % 360) - 180;
                if (wrapsLon || (targetLon >= sortedLonMap.lonMin && targetLon <= sortedLonMap.lonMax)) {
                    const pos = findNearestIndex(sortedLonMap.sortedLon, targetLon);
                    const origIdx = sortedLonMap.origLonIdx[pos] ?? 0;
                    return (origIdx + 0.5) / xWork.length;
                }
                return null;
            }
            if (wrapsLon && xWork.length >= 2) {
                // Wrap cleanly into [xLoVal, xLoVal + 360) and interpolate across the
                // antimeridian gap [xHiVal, xLoVal + 360) using RepeatWrapping (no 0° stripe, no crack).
                const w360 = (((x - xLoVal) % 360) + 360) % 360 + xLoVal;
                if (w360 > xHiVal) {
                    const frac = wrapGap > 1e-9 ? (w360 - xHiVal) / wrapGap : 0;
                    const idxWrap = xAscending ? (xWork.length - 1 + frac) : (-frac);
                    return (((idxWrap + 0.5) / xWork.length) % 1 + 1) % 1;
                }
                const xi = fractionalIndex(xWork, w360);
                if (xi !== null && Number.isFinite(xi)) {
                    return (xi + 0.5) / xWork.length;
                }
                return null;
            }
            const xi = fractionalIndex(xWork, wrapLonToData(x));
            if (xi !== null && Number.isFinite(xi)) {
                return (xi + 0.5) / xWork.length;
            }
            return null;
        };

        // 1D separable fast path for normal-aspect cylindrical projections (eqc/merc/mill/cea):
        // evaluates proj4 inverse in O(W + H) (~1,600 calls) instead of O(W * H) (~1.17M calls).
        let canUse1DInverse = false;
        const refX = 0.5 * (minX + maxX);
        const refY = 0.5 * (minY + maxY);
        if (isCylindrical1D) {
            const probeX = 0.25 * minX + 0.75 * maxX;
            const probeYA = 0.25 * minY + 0.75 * maxY;
            const probeYB = 0.75 * minY + 0.25 * maxY;
            const [lon1, , ok1] = safeInverse(proj, [probeX, probeYA]);
            const [lon2, , ok2] = safeInverse(proj, [probeX, probeYB]);
            const [, lat3, ok3] = safeInverse(proj, [probeX, probeYA]);
            const [, lat4, ok4] = safeInverse(proj, [refX, probeYA]);
            if (
                ok1 === 1 && ok2 === 1 && ok3 === 1 && ok4 === 1 &&
                Math.abs(lon1 - lon2) <= 1e-6 &&
                Math.abs(lat3 - lat4) <= 1e-6
            ) {
                canUse1DInverse = true;
            }
        }

        if (canUse1DInverse) {
            const toHalf = THREE.DataUtils.toHalfFloat;
            const oneHalf = toHalf(1);
            const zeroHalf = toHalf(0);
            const fallBackUHalf = toHalf(fallBackU);
            const fallBackVHalf = toHalf(fallBackV);

            const uHalf = new Uint16Array(targetWidth);
            const uFbHalf = new Uint16Array(targetWidth);
            const xOk = new Uint8Array(targetWidth);
            for (let i = 0; i < targetWidth; i++) {
                uFbHalf[i] = i > halfWidth ? fallBackUHalf : zeroHalf;
                const [lon, , valid] = safeInverse(proj, [xTicks[i], refY]);
                if (valid === 1) {
                    const uVal = resolveU(lon);
                    if (uVal !== null && Number.isFinite(uVal)) {
                        uHalf[i] = toHalf(uVal);
                        xOk[i] = 1;
                    }
                }
            }

            const vHalf = new Uint16Array(targetHeight);
            const vFbHalf = new Uint16Array(targetHeight);
            const yOk = new Uint8Array(targetHeight);
            const yLen = yArray.length;
            for (let j = 0; j < targetHeight; j++) {
                vFbHalf[j] = j > halfHeight ? fallBackVHalf : zeroHalf;
                const [, lat, valid] = safeInverse(proj, [refX, yTicks[j]]);
                if (valid === 1) {
                    const latClipped = preset?.latClamp
                        ? lat < preset.latClamp[0] || lat > preset.latClamp[1]
                        : false;
                    if (!latClipped) {
                        const yi = fractionalIndex(yArray, lat);
                        if (yi !== null && Number.isFinite(yi)) {
                            vHalf[j] = toHalf((yi + 0.5) / yLen);
                            yOk[j] = 1;
                        }
                    }
                }
            }

            let ptr = 0;
            for (let j = 0; j < targetHeight; j++) {
                const vFb = vFbHalf[j];
                if (yOk[j]) {
                    const vH = vHalf[j];
                    for (let i = 0; i < targetWidth; i++) {
                        if (xOk[i]) {
                            data[ptr]     = uHalf[i];
                            data[ptr + 1] = vH;
                            data[ptr + 2] = oneHalf;
                        } else {
                            data[ptr]     = uFbHalf[i];
                            data[ptr + 1] = vFb;
                            data[ptr + 2] = zeroHalf;
                        }
                        ptr += 4;
                    }
                } else {
                    for (let i = 0; i < targetWidth; i++) {
                        data[ptr]     = uFbHalf[i];
                        data[ptr + 1] = vFb;
                        data[ptr + 2] = zeroHalf;
                        ptr += 4;
                    }
                }
            }
        } else {
            for (let j = 0; j < targetHeight; j++) {
                for (let i = 0; i < targetWidth; i++) {
                    const [x, y, valid] = safeInverse(proj, [xTicks[i], yTicks[j]]);
                    const latClipped =
                        preset?.polarHemisphere === 'north'
                            ? y < 0
                            : preset?.polarHemisphere === 'south'
                                ? y > 0
                                : preset?.latClamp
                                    ? y < preset.latClamp[0] || y > preset.latClamp[1]
                                    : false;
                    const yi = fractionalIndex(yArray, y);
                    const uVal = resolveU(x);

                    const inBounds = valid === 1 && !latClipped &&
                        uVal !== null && yi !== null &&
                        Number.isFinite(uVal) && Number.isFinite(yi);
                    let u, v;
                    if (inBounds){
                        u = uVal as number;
                        v = (yi + 0.5) / yArray.length;
                    } else {
                        u = i > halfWidth ? fallBackU : 0;
                        v = j > halfHeight ? fallBackV : 0;
                    }
                    const idx = (j * targetWidth + i) * 4;
                    data[idx]     = THREE.DataUtils.toHalfFloat(u); 
                    data[idx + 1] = THREE.DataUtils.toHalfFloat(v);
                    data[idx + 2] = THREE.DataUtils.toHalfFloat(Number(inBounds));
                }  
            }
        }
    }       
    
    const texture = protectCachedTexture(new THREE.DataTexture(
        data,
        targetWidth,
        targetHeight,
        THREE.RGBAFormat, // Must be RGBA as HalfFloat RGB is not supported
        THREE.HalfFloatType
    ));
    // NearestFilter is mandatory on remap UV textures: LinearFilter interpolates across the
    // u=0.999 -> u=0.001 antimeridian wrap and samples u=0.5 (0° prime meridian / Africa land!).
    texture.magFilter = THREE.NearestFilter;
    texture.minFilter = THREE.NearestFilter;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.needsUpdate = true;
    setRemapTexture(texture);
    // ---- Update Axis and Shape information ----//
    const crsCheck = proj4(destCRS);
    const {axisDimArrays, axisDimUnits, axisDimNames, shape} = useGlobalStore.getState()
    const newAxisDimArrays = [...axisDimArrays];
    newAxisDimArrays[xIdx] = xTicks;
    newAxisDimArrays[yIdx] = yTicks;
    const newAxisDimUnits = [...axisDimUnits];
    const targetUnits = (crsCheck.oProj as any)?.units;
    setCachedReproj(cacheKey, {
        texture,
        targetWidth,
        targetHeight,
        xTicks,
        yTicks,
        targetUnits,
        aspectRatio,
    });
    //@ts-ignore At this point these are all valid
    newAxisDimUnits[xIdx] = targetUnits;
    //@ts-ignore At this point these are all valid
    newAxisDimUnits[yIdx] = targetUnits;

    const newAxisDimNames = [...axisDimNames];
    newAxisDimNames[xIdx] = 'X';
    newAxisDimNames[yIdx] = 'Y';
    const newShape = new THREE.Vector3().copy(shape)
    newShape.y = 2/aspectRatio;
    useGlobalStore.setState({
        axisDimArrays: newAxisDimArrays, 
        axisDimUnits: newAxisDimUnits, 
        axisDimNames: newAxisDimNames,
        shape: newShape
    })
}

function remap360to180Monotonic(arr: number[]) {
    const wrapped = arr.map(v => ((v + 180) % 360 + 360) % 360 - 180);
    const sorted = wrapped.sort((a, b) => a - b);

    return sorted;
}

function bracketInterval(arr: number[], value: number) {
    // Gets indices in an array that border a value within that arrays bounds
    const n = arr.length;
    if (n <= 1) return { lo: 0, hi: 0 };

    const ascending = arr[0] <= arr[n - 1];
    let lo = 0;
    let hi = n - 1;

    while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        const midVal = arr[mid];

        if (ascending ? midVal < value : midVal > value) {
            lo = mid;
        } else {
            hi = mid;
        }
    }

    return { lo, hi };
}

function findNearestIndex(arr: number[], target: number): number {
	const { lo, hi } = bracketInterval(arr, target);

    return Math.abs(arr[lo] - target) <= Math.abs(arr[hi] - target)
        ? lo
        : hi;
}

export function fractionalIndex(coords: number[], value: number) {
    const n = coords.length;
    if (n === 1) return 0;

    const ascending = coords[0] <= coords[n - 1];
    // Bounds check
    if (ascending) {
        if (value < coords[0] || value > coords[n - 1]) return null;
    } else {
        if (value > coords[0] || value < coords[n - 1]) return null;
    }

    const { lo, hi } = bracketInterval(coords, value);

    const a = coords[lo];
    const b = coords[hi];
    if (Math.abs(b - a) <= 1e-12) return lo;

    return lo + (value - a) / (b - a);
}

