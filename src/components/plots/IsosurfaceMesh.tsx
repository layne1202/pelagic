"use client";

import React, { useEffect, useMemo } from "react";
import * as THREE from "three/webgpu";
import { useShallow } from "zustand/shallow";
import { useGlobalStore } from "@/stores/GlobalStore";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useColormapStore } from "@/stores/ColormapStore";
import { useGeoDimAxis, useValueScales } from "@/hooks";
import { useCoordBounds } from "@/hooks/useCoordBounds";
import { GetCurrentArray } from "@/lib/helpers";
import { createVolumeTextureDecoder } from "@/lib/volumeFastDecode";
import {
  extractIsosurfaceFromSubvolume,
  subsampleVolumeForIsosurface,
} from "@/lib/isosurface";
import { buildGridBasinMask } from "@/lib/oceanBasins";
import { computeVolumeLonShift } from "@/data/geo/projectionPresets";
import { resolveIsosurfacePhysicalThreshold } from "@/lib/depthAxisLayout";
import { sampleColormap } from "@/gpu/textures/colormap";
import { safeInvalidate as invalidate } from "@/lib/safeInvalidate";

/**
 * 3D Isosurface overlay rendered inside DataCube's local coordinate frame.
 * Inherits DataCube's depth/time rotation and flipDepthZ automatically.
 */
export const IsosurfaceMesh = ({
  flipDepthZ,
  flipY,
}: {
  flipDepthZ: boolean;
  flipY: boolean;
}) => {
  const { dataShape, shape, scalingFactors, isFlat, mainTextures, borderCompatible, variable, dataVersion, volumeFastFrameActive, useF16Textures } = useGlobalStore(
    useShallow((s) => ({
      dataShape: s.dataShape,
      shape: s.shape,
      scalingFactors: s.scalingFactors,
      isFlat: s.isFlat,
      mainTextures: s.mainTextures,
      borderCompatible: s.borderCompatible,
      variable: s.variable,
      dataVersion: s.dataVersion,
      volumeFastFrameActive: s.volumeFastFrameActive,
      useF16Textures: s.useF16Textures,
    }))
  );
  const {
    showIsoSurface,
    isoThreshold,
    isoOpacity,
    isoColor,
    isoUseColormap,
    plotType,
    centralLon,
    is360Deg,
    selectedBasinId,
    xRange,
    yRange,
    zRange,
    cScale,
    cOffset,
  } = usePlotStore(
    useShallow((s) => ({
      showIsoSurface: s.showIsoSurface,
      isoThreshold: s.isoThreshold,
      isoOpacity: s.isoOpacity,
      isoColor: s.isoColor,
      isoUseColormap: s.isoUseColormap,
      plotType: s.plotType,
      centralLon: s.centralLon,
      is360Deg: s.is360Deg,
      selectedBasinId: s.selectedBasinId,
      xRange: s.xRange,
      yRange: s.yRange,
      zRange: s.zRange,
      cScale: s.cScale,
      cOffset: s.cOffset,
    }))
  );
  const { analysisMode, analysisArray } = useAnalysisStore(
    useShallow((s) => ({
      analysisMode: s.analysisMode,
      analysisArray: s.analysisArray,
    }))
  );
  const { colormap, colormapName, flipColormap } = useColormapStore(
    useShallow((s) => ({
      colormap: s.colormap,
      colormapName: s.colormapName,
      flipColormap: s.flipColormap,
    }))
  );
  const valueScales = useValueScales();
  const { xArray, rawYArray } = useGeoDimAxis();
  const { lonBounds } = useCoordBounds();

  const isValid = showIsoSurface && !isFlat && plotType === "volume" && dataShape.length >= 3;
  const sf = Math.pow(10, scalingFactors[0] ?? 0);

  const lonShift = useMemo(() => {
    if (!borderCompatible) return 0;
    return computeVolumeLonShift({
      lonMinDeg: (lonBounds[0] * 180) / Math.PI,
      lonMaxDeg: (lonBounds[1] * 180) / Math.PI,
      is360Deg,
      centralLon,
    });
  }, [borderCompatible, lonBounds, is360Deg, centralLon]);

  const basinMask = useMemo(() => {
    if (selectedBasinId === 0 || !borderCompatible || !rawYArray?.length || !xArray?.length) {
      return null;
    }
    return buildGridBasinMask(selectedBasinId, rawYArray, xArray);
  }, [selectedBasinId, borderCompatible, rawYArray, xArray]);

  // PlotStore.isoThreshold is ALWAYS stored in native physical units (rawStorage * sf),
  // matching AdjustPlot's slider range [minV, maxV]. Never inverse-convert it a second time!
  const physThreshold = useMemo(() => {
    const minV = valueScales.minVal * sf;
    const maxV = valueScales.maxVal * sf;
    return resolveIsosurfacePhysicalThreshold(isoThreshold, minV, maxV, variable);
  }, [isoThreshold, valueScales, sf, variable]);

  const subvolume = useMemo(() => {
    if (!isValid) return null;
    const texBacking =
      !analysisMode && volumeFastFrameActive
        ? ((mainTextures?.[0] as any)?.image?.data as Uint8Array | Uint16Array | undefined)
        : undefined;
    if (texBacking && texBacking.length >= 8) {
      const sliceStride = (dataShape[1] ?? 0) * (dataShape[2] ?? 0);
      const effNz = sliceStride > 0 ? Math.max(1, Math.min(dataShape[0], Math.floor(texBacking.length / sliceStride))) : dataShape[0];
      if (effNz < 2) return null;
      const decoder = createVolumeTextureDecoder(texBacking, useF16Textures, valueScales.minVal, valueScales.maxVal);
      return subsampleVolumeForIsosurface(
        texBacking,
        [effNz, dataShape[1], dataShape[2]],
        56,
        {
          lonShift,
          basinMask,
          clipBounds: { xRange, yRange, zRange, flipY },
          voxelAt: decoder.at,
        }
      );
    }
    const raw = analysisMode && analysisArray.length > 1 ? analysisArray : GetCurrentArray();
    if (!raw || raw.length < 8) return null;
    const sliceStride = (dataShape[1] ?? 0) * (dataShape[2] ?? 0);
    const effNz = sliceStride > 0 ? Math.max(1, Math.min(dataShape[0], Math.floor(raw.length / sliceStride))) : dataShape[0];
    if (effNz < 2) return null;
    return subsampleVolumeForIsosurface(
      raw,
      [effNz, dataShape[1], dataShape[2]],
      56,
      {
        lonShift,
        basinMask,
        clipBounds: { xRange, yRange, zRange, flipY },
      }
    );
  }, [
    isValid,
    dataShape,
    flipY,
    analysisMode,
    analysisArray,
    lonShift,
    basinMask,
    xRange,
    yRange,
    zRange,
    mainTextures,
    dataVersion,
    volumeFastFrameActive,
    useF16Textures,
    valueScales.minVal,
    valueScales.maxVal,
  ]);

  const geometry = useMemo(() => {
    if (!isValid || !subvolume) return null;
    const rawThreshold = physThreshold / sf;
    // Pass flipY=false because DataCube wraps IsosurfaceMesh inside <group scale={[1, flipY ? -1 : 1, 1]}>.
    return extractIsosurfaceFromSubvolume(subvolume, shape, rawThreshold, flipDepthZ, false);
  }, [isValid, subvolume, shape.x, shape.y, shape.z, physThreshold, sf, flipDepthZ]);

  const resolvedColor = useMemo(() => {
    if (!isoUseColormap) return new THREE.Color(isoColor);
    const minV = valueScales.minVal * sf;
    const maxV = valueScales.maxVal * sf;
    const span = maxV - minV;
    const normT = span > 0 ? (physThreshold - minV) / span : 0.5;
    const t = Math.max(0, Math.min(1, normT * (cScale || 1) + (cOffset || 0)));
    const [r, g, b] = sampleColormap(t, colormap as THREE.DataTexture);
    // sampleColormap() already returns linear RGB; do NOT call convertSRGBToLinear() again!
    return new THREE.Color().setRGB(r, g, b);
  }, [isoUseColormap, isoColor, physThreshold, valueScales, sf, cScale, cOffset, colormap, colormapName, flipColormap]);

  const material = useMemo(() => {
    return new THREE.MeshStandardMaterial({
      color: resolvedColor,
      transparent: isoOpacity < 0.99,
      opacity: isoOpacity,
      roughness: 0.35,
      metalness: 0.08,
      side: THREE.DoubleSide,
      depthWrite: isoOpacity >= 0.75,
    });
  }, [resolvedColor, isoOpacity]);

  useEffect(() => {
    invalidate();
    return () => {
      if (geometry) geometry.dispose();
    };
  }, [geometry]);

  useEffect(() => {
    invalidate();
    return () => {
      material.dispose();
    };
  }, [material]);

  if (!isValid || !geometry) return null;

  return (
    <group>
      <ambientLight intensity={0.75} />
      <directionalLight position={[4, 6, 5]} intensity={1.05} />
      <directionalLight position={[-4, -3, -5]} intensity={0.45} />
      <mesh geometry={geometry} material={material} renderOrder={4} />
    </group>
  );
};
