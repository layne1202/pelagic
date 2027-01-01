import { useGlobalStore } from '@/stores/GlobalStore'
import { usePlotStore } from '@/stores/PlotStore'
import { useAnalysisStore } from '@/stores/AnalysisStore'
import { useColormapStore } from '@/stores/ColormapStore'
import { useEffect, useMemo, useRef } from 'react'
import { safeInvalidate as invalidate } from '@/lib/safeInvalidate'
import * as THREE from 'three'

const EMPTY_REMAP_PLACEHOLDER = new THREE.DataTexture();
const EMPTY_BORDER_PLACEHOLDER = new THREE.DataTexture();
const EMPTY_MAP_2D_PLACEHOLDER = (() => {
    const t = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    t.minFilter = t.magFilter = THREE.NearestFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    return t;
})();
const EMPTY_MAP_3D_PLACEHOLDER = (() => {
    const t = new THREE.Data3DTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, 1);
    t.format = THREE.RGBAFormat;
    t.type = THREE.UnsignedByteType;
    t.minFilter = t.magFilter = THREE.NearestFilter;
    t.wrapS = t.wrapT = t.wrapR = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    return t;
})();
import { useShallow } from 'zustand/shallow'
import { useCoordBounds } from '@/hooks/useCoordBounds'
import { useCSSVariable } from '@/components/ui'
import * as u from '@/gpu/tsl/utils/uniforms'
import { geoFocusActive, geoFocusLonBounds, geoFocusLatBounds } from '@/gpu/tsl/sphere'
import { updateTransferLUT } from '@/gpu/tsl/utils/volumeHelpers'
import { sampleColormap } from '@/gpu/textures/colormap'
import { useValueScales, useAxisIndices, useDimAxis, useGeoDimAxis } from '@/hooks'
import {
    detectVolumeAxisLayout,
    detectVolumeVerticalDomain,
    estimateSurfaceLandOceanCoverage,
} from '@/lib/axisOrientation'
import { GetCurrentArray } from '@/lib/helpers'
import { computeVolumeLonShift } from '@/data/geo/projectionPresets'

export function uniformUpdater(){
    const {cScale, cOffset, animProg, nanTransparency, volumeNanVisible, depthInterpMode, selectedBasinId, nanColor, fillValue, maskValue, valueRange, 
        useBorderTexture, borderColor, borderWidth, is360Deg, showBorders, showOceanBasemap, showLandBasemap, interpPixels, smoothSeam180, smoothSeamWidthDeg, colorScale,
        xRange, yRange, zRange, quality, displacement, offsetNegatives, scalePoints,
        pointSize, scaleIntensity, timeScale, plotType, centralLon,
        transparency, revTransparency, vTransferScale, vTransferRange, vOpacityMode} = usePlotStore(useShallow(s => ({
            cScale: s.cScale, cOffset: s.cOffset, animProg: s.animProg, nanTransparency: s.nanTransparency, volumeNanVisible: s.volumeNanVisible, depthInterpMode: s.depthInterpMode, selectedBasinId: s.selectedBasinId, nanColor: s.nanColor, fillValue: s.fillValue, maskValue: s.maskValue, valueRange: s.valueRange,
            useBorderTexture: s.useBorderTexture, borderColor: s.borderColor, borderWidth: s.borderWidth, is360Deg: s.is360Deg, showBorders: s.showBorders, showOceanBasemap: s.showOceanBasemap, showLandBasemap: s.showLandBasemap, interpPixels: s.interpPixels, smoothSeam180: s.smoothSeam180, smoothSeamWidthDeg: s.smoothSeamWidthDeg, colorScale: s.colorScale,
            xRange: s.xRange, yRange: s.yRange, zRange: s.zRange, quality: s.quality, displacement: s.displacement, offsetNegatives: s.offsetNegatives, scalePoints: s.scalePoints,
            pointSize: s.pointSize, scaleIntensity: s.scaleIntensity, timeScale: s.timeScale, plotType: s.plotType, centralLon: s.centralLon,
            transparency: s.transparency, revTransparency: s.revTransparency, vTransferScale: s.vTransferScale, vTransferRange: s.vTransferRange, vOpacityMode: s.vOpacityMode,
        })))
    const { useF16Textures, bivariate, textureArrayDepths, remapTexture, isWebGPU, 
        flipY, remapBorders, isFlat, shape, dataShape, mainTextures, dimNames, dimUnits,
        borderCompatible, initStore, variable} = useGlobalStore(useShallow(s => ({
        useF16Textures: s.useF16Textures, bivariate: s.bivariate, textureArrayDepths: s.textureArrayDepths, remapTexture: s.remapTexture, isWebGPU: s.isWebGPU,
        flipY: s.flipY, remapBorders: s.remapBorders, isFlat: s.isFlat, shape: s.shape, dataShape: s.dataShape, mainTextures: s.mainTextures,
        dimNames: s.dimNames, dimUnits: s.dimUnits,
        borderCompatible: s.borderCompatible, initStore: s.initStore, variable: s.variable
        })))
    const { analysisMode, analysisShape } = useAnalysisStore(useShallow(s => ({
        analysisMode: s.analysisMode,
        analysisShape: s.analysisShape,
    })))
    const { zIdx } = useAxisIndices();
    const { zArray } = useDimAxis();
    const { rawYArray: geoRawYArray, xArray: geoXArray } = useGeoDimAxis();
    const {lonBounds, latBounds, focusActive, focusLonBounds, focusLatBounds} = useCoordBounds()

    const volLayout = useMemo(
        () => detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]),
        [dimNames, dimUnits, zIdx]
    );
    const isDepthVol = plotType === 'volume' && volLayout === 'depth';
    const surfaceCoverage = useMemo(() => {
        if (!isDepthVol || !borderCompatible) return null;
        try {
            const raw = GetCurrentArray();
            return estimateSurfaceLandOceanCoverage(raw, dataShape, geoRawYArray, geoXArray, { fillValue });
        } catch {
            return null;
        }
        // Omit dataVersion: land/ocean coverage is static across timesteps for the same dataset & variable
    }, [initStore, variable, dataShape, borderCompatible, isDepthVol, geoRawYArray, geoXArray, fillValue, mainTextures]);
    const verticalDomain = useMemo(
        () =>
            detectVolumeVerticalDomain({
                dimName: dimNames[zIdx],
                dimUnit: dimUnits[zIdx],
                zArray,
                landValidRatio: surfaceCoverage?.landValidRatio ?? null,
                oceanValidRatio: surfaceCoverage?.oceanValidRatio ?? null,
                varName: variable,
            }),
        [dimNames, dimUnits, zIdx, zArray, surfaceCoverage, variable]
    );
    const flipDepthZ = useMemo(
        () => isDepthVol && verticalDomain.flipVerticalZ,
        [isDepthVol, verticalDomain.flipVerticalZ]
    );
    const bgVar = useCSSVariable('--background')
    const isLightTheme = (bgVar ?? '').trim().toLowerCase() === 'white' || (bgVar ?? '').includes('255, 255, 255')
    const {colormap, colormapName, flipColormap, bottomLeft, bottomRight, topLeft, resolution, mixMode, bivariateSelection} = useColormapStore(useShallow(s => ({
        colormap: s.colormap, colormapName: s.colormapName, flipColormap: s.flipColormap, bottomLeft: s.bottomLeft, bottomRight: s.bottomRight, topLeft: s.topLeft, resolution: s.resolution, mixMode: s.mixMode, bivariateSelection: s.bivariateSelection
    })))
    const valueScales = useValueScales();
    // --- RENDERER ---//
    useEffect(()=>{
        u.isWebGPU.value = isWebGPU
    },[isWebGPU])
    // --- COLORS --- //
    useEffect(() => {
        u.nanColor.value.set(nanColor).convertLinearToSRGB();
        u.borderColor.value.set(borderColor).convertLinearToSRGB();
        u.otherOceanColor.value.set(isLightTheme ? '#d5e4f2' : '#2b3d54').convertLinearToSRGB();
    }, [nanColor, borderColor, isLightTheme])
    // --- COLORMAP --- //
    useEffect(()=>{
        u.cmap.value = colormap;
        u.cmap.value.colorSpace = THREE.NoColorSpace;
        u.cmap.value.needsUpdate = true;
        u.bottomLeft.value.set(bottomLeft).convertLinearToSRGB();
        u.bottomRight.value.set(bottomRight).convertLinearToSRGB();
        u.topLeft.value.set(topLeft).convertLinearToSRGB();
        u.resolution.value = resolution;
        u.mixMode.value = mixMode;
    }, [colormap, bottomLeft, bottomRight, topLeft, resolution, mixMode])
    // ---ANIMATION --- //
    useEffect(()=>{
        // Volume renders the full Z-axis simultaneously; never wrap-shift depth/time Z
        // by the 2D LayerBar's animProg (which wrapped 1 m surface data to 5500 m).
        u.animateProg.value = plotType === 'volume' ? 0 : animProg;
    }, [animProg, plotType])
    // --- REPROJECTION --- //
    useEffect(()=>{
        u.remapTexture.value = remapTexture ?? EMPTY_REMAP_PLACEHOLDER;
        u.reproject.value = Boolean(remapTexture);		
    },[remapTexture])
    useEffect(()=>{
        u.remapBorderTexture.value = remapBorders ?? EMPTY_BORDER_PLACEHOLDER;
        u.remapBorders.value = Boolean(remapBorders)
    },[remapBorders])
    // --- BORDERS --- //
    useEffect(()=>{
        u.trim.value = plotType != 'sphere'
        // Point cloud vertBounds are raw yRange [-1,1]; volume/flat vertBounds are scaled by aspect (shape.y = 2*aspect)
        u.borderYScale.value = plotType == 'point-cloud' ? 2 : shape.y
    },[plotType, shape])
    // --- GENERAL --- //
    useEffect(()=>{
        u.cOffset.value = cOffset;
        u.nanAlpha.value = 1 - nanTransparency;
        u.volumeNanAlpha.value = volumeNanVisible ? (1 - nanTransparency) : 0.0;
        u.basinIsolate.value = selectedBasinId !== 0;
        u.selectedBasinId.value = selectedBasinId;
        u.cScale.value = cScale;
        u.threshold.value.set(valueRange[0], valueRange[1]);
        u.latBounds.value.set(latBounds[0], latBounds[1]);
        u.lonBounds.value.set(lonBounds[0], lonBounds[1]);
        geoFocusActive.value = plotType === 'sphere' && focusActive;
        geoFocusLonBounds.value.set(focusLonBounds[0], focusLonBounds[1]);
        geoFocusLatBounds.value.set(focusLatBounds[0], focusLatBounds[1]);
        u.maskValue.value = maskValue;
        u.fillValue.value = fillValue?? NaN;
        u.useBorderTexture.value = useBorderTexture && showBorders;
        u.showOceanBasemap.value = plotType === 'sphere' && showOceanBasemap;
        u.showLandBasemap.value = plotType === 'sphere' && showLandBasemap;
        u.borderWidth.value = borderWidth;
        u.is360.value = is360Deg;
        const lonSpanRad = Math.abs((lonBounds[1] ?? Math.PI) - (lonBounds[0] ?? -Math.PI));
        const isGlobalLon = lonSpanRad >= (345 * Math.PI) / 180;
        const allowSeamSmooth = (plotType === 'sphere' || plotType === 'flat' || plotType === 'volume') && isGlobalLon && textureArrayDepths[2] === 1;
        u.smoothSeam180.value = allowSeamSmooth && smoothSeam180;
        u.smoothSeamHalfWidth.value = Math.max(0.5, Math.min(6.0, smoothSeamWidthDeg)) / 360.0;
        u.flipDepthZ.value = flipDepthZ;
        const isVolLike = plotType === 'volume' || plotType === 'point-cloud';
        u.volumeLonShift.value =
            isVolLike && isGlobalLon
                ? computeVolumeLonShift({
                    lonMinDeg: (lonBounds[0] * 180) / Math.PI,
                    lonMaxDeg: (lonBounds[1] * 180) / Math.PI,
                    is360Deg,
                    centralLon,
                })
                : 0.0;
        u.depthInterpMode.value = isDepthVol
            ? (depthInterpMode === 'pchip' ? 2 : depthInterpMode === 'linear' ? 1 : 0)
            : 0;
        u.textureDepths.value.set(textureArrayDepths[2], textureArrayDepths[1], textureArrayDepths[0]);
        u.valueRange.value.set(valueScales.minVal, valueScales.maxVal);
        u.useF16.value = useF16Textures;
        u.bivariateSelection.value = bivariateSelection;
        u.bivariate.value = bivariate;
        u.shape.value.set(shape.x, shape.y,shape.z)
        invalidate()
    },[
        cScale, cOffset, nanTransparency, volumeNanVisible, fillValue, maskValue, valueRange,
        lonBounds, latBounds, focusActive, focusLonBounds, focusLatBounds, useBorderTexture, borderWidth, is360Deg, showBorders, showOceanBasemap, showLandBasemap,
        valueScales, useF16Textures, bivariateSelection, 
        bivariate, textureArrayDepths, shape, plotType, depthInterpMode, selectedBasinId, isDepthVol, flipDepthZ, smoothSeam180, smoothSeamWidthDeg, centralLon, remapTexture
    ])
    // --- LIVE VOLUME TRANSFER LUT SYNC ON COLORBAR STRETCH (prevents double-clipping with Fit Colorbar) --- //
    useEffect(()=>{
        if (plotType !== 'volume') return;
        const lutTex = u.tfLUT.value as THREE.DataTexture | undefined;
        if (!lutTex || !lutTex.image || (lutTex.image.width ?? 0) < 16 || !(lutTex.image.data instanceof Uint16Array)) return;
        const cmapFunc = (val: number) => sampleColormap(val, colormap as THREE.DataTexture);
        updateTransferLUT(lutTex, {
            cmap: cmapFunc,
            threshold: valueRange as [number, number],
            revTransparency,
            transparency,
            opacityMag: vTransferScale,
            useClipScale: vTransferRange,
            opacityMode: vOpacityMode,
            cScale,
            cOffset,
        });
        invalidate();
    }, [plotType, cScale, cOffset, valueRange, revTransparency, transparency, vTransferScale, vTransferRange, vOpacityMode, colormap, colormapName, flipColormap])
    // --- FLAT 2D/3D GRAPH BRANCH SYNC (compile-time `if (u.isFlat.value)` in getLocalCoord) --- //
    useEffect(()=>{
        const changed = u.isFlat.value !== isFlat;
        u.isFlat.value = isFlat;
        if (changed) {
            useGlobalStore.getState().bumpMapVersion();
            invalidate();
        }
    }, [isFlat])
    // --- BLOCKS --- //
    useEffect(()=>{
        u.flipY.value = flipY;
    }, [flipY])
    // --- TEXTURES (must run BEFORE filter/wrapS effect so RepeatWrapping hits the real data texture!) --- //
    const prev = useRef<THREE.Data3DTexture[] | THREE.DataTexture[] | undefined>(undefined)
    useEffect(()=>{
        if (mainTextures === prev.current) return;
        prev.current = mainTextures;
        if (mainTextures && mainTextures.length > 0) {
            u.setMapTextures(mainTextures);
            invalidate();
        } else {
            // Rebind u.map to safe module-singleton 1x1 placeholders matching 2D/3D kind so
            // WebGPU never references a soon-to-be-disposed GPUTexture when mainTextures clears.
            for (let i = 0; i < u.map.length; i++) {
                const node = u.map[i];
                if (!node) continue;
                const is3D = Boolean((node.value as any)?.isData3DTexture);
                const placeholder = is3D ? EMPTY_MAP_3D_PLACEHOLDER : EMPTY_MAP_2D_PLACEHOLDER;
                if (node.value !== placeholder) {
                    node.value = placeholder;
                }
            }
            invalidate();
        }
    }, [mainTextures])
    // --- INTERP PIXELS & PERIODIC ANTIMERIDIAN WRAP (strictly disabled on time-axis 3D volume so discrete time steps stay raw) --- //
    useEffect(()=>{
        const nodes = u.map
        const isTimeVol = plotType === 'volume' && detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]) === 'time';
        const filter = (interpPixels && !isTimeVol) ? THREE.LinearFilter : THREE.NearestFilter
        const lonSpanRad = Math.abs((lonBounds[1] ?? Math.PI) - (lonBounds[0] ?? -Math.PI));
        const isGlobalLon = lonSpanRad >= (345 * Math.PI) / 180;
        const shouldWrapS = (plotType === 'sphere' || plotType === 'flat' || plotType === 'volume' || plotType === 'point-cloud') && isGlobalLon && textureArrayDepths[2] === 1;
        const wrapS = shouldWrapS ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
        let changed = false;
        for (let i = 0; i < nodes.length; i++){
            const cur = nodes[i]?.value;
            if (!cur || !cur.image || (cur.image.width === 1 && cur.image.height === 1)) continue;
            if (cur.minFilter === filter && cur.magFilter === filter && cur.wrapS === wrapS) continue;
            // Update filter/wrap in place instead of cloning & disposing GlobalStore.mainTextures[i]
            cur.minFilter = filter;
            cur.magFilter = filter;
            cur.wrapS = wrapS;
            cur.needsUpdate = true;
            changed = true;
        }
        if (changed) invalidate();
    },[interpPixels, plotType, dimNames, dimUnits, zIdx, is360Deg, lonBounds, textureArrayDepths, mainTextures])
    // --- COLORSCALE --- //
    useEffect(()=>{
        u.rescaleValues.value = Boolean(colorScale)
    },[colorScale])

    // --- VOLUME UNIFORMS ---//
    useEffect(()=>{
        const effShape = analysisMode && analysisShape.length >= 2 ? analysisShape : dataShape;
        const effZ = effShape.length >= 3 ? (effShape[0] ?? 1) : 1;
        const effY = effShape[effShape.length - 2] ?? 1;
        const effX = effShape[effShape.length - 1] ?? 1;
        if (plotType == 'point-cloud') {
            // Point cloud compares against unscaled [-1,1] coords
            u.volumeScale.value.copy(shape);
            u.flatBounds.value.set(-xRange[1], -xRange[0], zRange[0], zRange[1]);
            u.vertBounds.value.set(
                flipY ? -yRange[1] : yRange[0],
                flipY ? -yRange[0] : yRange[1],
            );
            u.borderVertBounds.value.set(yRange[0], yRange[1]);
            if (remapTexture) {
                u.dataShape.value.set(remapTexture.image.width, remapTexture.image.height, effZ);
            } else {
                u.dataShape.value.set(effX, effY, effZ);
            }
            return;
        }
        const aspectRatio = shape.y/shape.x
	    const timeRatio = shape.z/shape.x;
        const flipZ = flipDepthZ;
        u.volumeScale.value.copy(shape);
        // When depth is inverted (shallow top, deep bottom), slider Min zRange[0] clips the TOP & Max zRange[1] clips the BOTTOM
        u.flatBounds.value.set(
            -xRange[1],
            -xRange[0],
            (flipZ ? -zRange[1] : zRange[0]) * timeRatio,
            (flipZ ? -zRange[0] : zRange[1]) * timeRatio,
        );
        u.vertBounds.value.set(
            (flipY ? -yRange[1] : yRange[0]) * aspectRatio,
            (flipY ? -yRange[0] : yRange[1]) * aspectRatio,
        );
        // Upright CountryBorders always uses unflipped ascending Y bounds
        u.borderVertBounds.value.set(
            yRange[0] * aspectRatio,
            yRange[1] * aspectRatio,
        );
        if (remapTexture) {
            u.dataShape.value.set(remapTexture.image.width, remapTexture.image.height, effZ);
        } else {
            u.dataShape.value.set(effX, effY, effZ);
        }
        u.steps.value = quality;
    },[shape, xRange, yRange, zRange, dataShape, analysisMode, analysisShape, quality, flipY, remapTexture, plotType, flipDepthZ])

    // --- DISPLACEMENT UNIFORMS ---//
     useEffect(()=>{
            u.displacement.value = displacement
            u.displaceZero.value = offsetNegatives ? 0 : (-valueScales.minVal/(valueScales.maxVal-valueScales.minVal))
            u.widthFactor.value = Math.abs(lonBounds[1]-lonBounds[0])/(2.0*Math.PI)
            u.vertFactor.value =  Math.abs(latBounds[1]-latBounds[0])/(Math.PI)
    },[valueScales, displacement, offsetNegatives, lonBounds, latBounds])
    // --- POINT UNIFORMS ---//
    useEffect(()=>{
        u.pointSize.value = pointSize;
        u.scaleIntensity.value = scaleIntensity;
        u.timeScale.value = timeScale;
        u.scaleByVal.value = scalePoints
    },[pointSize, scaleIntensity, timeScale, scalePoints])
}