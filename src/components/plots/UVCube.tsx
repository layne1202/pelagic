import * as THREE from 'three';
import { useMemo, useEffect, useRef } from 'react';
import { parseUVCoords, getUnitAxis, GetTimeSeries, GetCurrentArray, getCRSTimeSeries } from '@/lib/helpers';
import { sampleCRS, getCRSStrip } from '@/gpu/textures/ProjectionUtils';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useShallow } from 'zustand/shallow';
import { evaluateColorMap } from '@/gpu/textures';
import { useDimAxis, useGeoDimAxis, useAxisIndices } from '@/hooks';
import { useCoordBounds } from '@/hooks/useCoordBounds';
import {
  detectVolumeAxisLayout,
  detectVolumeVerticalDomain,
  estimateSurfaceLandOceanCoverage,
} from '@/lib/axisOrientation';
import { computeVolumeLonShift } from '@/data/geo/projectionPresets';
import { useFrame } from '@react-three/fiber';
import * as u from '@/gpu/tsl/utils/uniforms';
import { safeInvalidate as invalidate } from '@/lib/safeInvalidate';

function normalizeUV(uv: number, scale: number, pos: number) {
  return (uv * scale) + (pos - 0.5 * scale + 0.5);
}

function updateFace(
  startID: number,
  xData: { pos: number; scale: number },
  yData: { pos: number; scale: number },
  uvs: THREE.BufferAttribute | THREE.InterleavedBufferAttribute
) {
  for (let i = startID; i < startID + 4; i++) {
    const thisX = uvs.getX(i);
    const thisY = uvs.getY(i);
    const newX = normalizeUV(thisX, xData.scale, xData.pos);
    const newY = normalizeUV(thisY, yData.scale, yData.pos);
    uvs.setX(i, newX);
    uvs.setY(i, newY);
  }
}

const UpdateUVs = (
  geometry: THREE.BoxGeometry,
  xData: { xPos: number; xScale: number },
  yData: { yPos: number; yScale: number },
  zData: { zPos: number; zScale: number }
) => {
  const uvs = geometry.attributes.uv;
  const { xPos, xScale } = xData;
  const { yPos, yScale } = yData;
  const { zPos, zScale } = zData;
  // X+ (u runs +z -> -z)
  updateFace(0, { pos: -zPos / 2, scale: zScale }, { pos: yPos / 2, scale: yScale }, uvs);
  // X- (u runs -z -> +z)
  updateFace(4, { pos: zPos / 2, scale: zScale }, { pos: yPos / 2, scale: yScale }, uvs);
  // Y+ (v runs +z -> -z)
  updateFace(8, { pos: xPos / 2, scale: xScale }, { pos: -zPos / 2, scale: zScale }, uvs);
  // Y- (v runs -z -> +z)
  updateFace(12, { pos: xPos / 2, scale: xScale }, { pos: zPos / 2, scale: zScale }, uvs);
  // Z+ (u runs -x -> +x)
  updateFace(16, { pos: xPos / 2, scale: xScale }, { pos: yPos / 2, scale: yScale }, uvs);
  // Z- (u runs +x -> -x)
  updateFace(20, { pos: -xPos / 2, scale: xScale }, { pos: yPos / 2, scale: yScale }, uvs);
};

export const UVCube = ({ scale }: { scale?: THREE.Vector3 }) => {
  const {
    setTimeSeries, setPlotDim, setDimCoords, updateTimeSeries, updateDimCoords,
    shape, dataShape, strides, axisDimNames, axisDimUnits, dimNames, dimUnits,
    remapTexture, flipY, borderCompatible, initStore, variable, mainTextures
  } = useGlobalStore(useShallow(s => ({
    setTimeSeries: s.setTimeSeries,
    setPlotDim: s.setPlotDim,
    setDimCoords: s.setDimCoords,
    updateTimeSeries: s.updateTimeSeries,
    updateDimCoords: s.updateDimCoords,
    shape: s.shape,
    dataShape: s.dataShape,
    strides: s.strides,
    axisDimNames: s.axisDimNames,
    axisDimUnits: s.axisDimUnits,
    dimNames: s.dimNames,
    dimUnits: s.dimUnits,
    remapTexture: s.remapTexture,
    flipY: s.flipY,
    borderCompatible: s.borderCompatible,
    initStore: s.initStore,
    variable: s.variable,
    mainTextures: s.mainTextures,
  })));

  const { analysisMode, analysisArray, analysisShape } = useAnalysisStore(useShallow(s => ({
    analysisMode: s.analysisMode,
    analysisArray: s.analysisArray,
    analysisShape: s.analysisShape,
  })));

  const { xArray, yArray, zArray } = useDimAxis();
  const { rawYArray: geoRawYArray, xArray: geoXArray } = useGeoDimAxis();
  const { xIdx, yIdx, zIdx } = useAxisIndices();
  const { lonBounds } = useCoordBounds();
  const allAxis = [zArray, yArray, xArray];
  const activeDimNames = [axisDimNames[zIdx], axisDimNames[yIdx], axisDimNames[xIdx]];
  const activeDimUnits = [axisDimUnits[zIdx], axisDimUnits[yIdx], axisDimUnits[xIdx]];
  const {
    selectTS, selectProfile, activePickTarget, xRange, yRange, zRange, getColorIdx, incrementColorIdx,
    plotType, centralLon, is360Deg, fillValue
  } = usePlotStore(useShallow(s => ({
    selectTS: s.selectTS,
    selectProfile: s.selectProfile,
    activePickTarget: s.activePickTarget,
    xRange: s.xRange,
    yRange: s.yRange,
    zRange: s.zRange,
    getColorIdx: s.getColorIdx,
    incrementColorIdx: s.incrementColorIdx,
    plotType: s.plotType,
    centralLon: s.centralLon,
    is360Deg: s.is360Deg,
    fillValue: s.fillValue,
  })));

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

  // Synchronize domain-aware vertical orientation into GPU uniforms so atmospheric height
  // volumes keep ground (0 m) at the bottom and ocean depth volumes keep surface (0 m) at the top.
  useEffect(() => {
    if (plotType !== 'volume') return;
    let alive = true;
    const apply = () => {
      if (!alive) return;
      let dirty = false;
      if (u.flipDepthZ.value !== flipDepthZ) {
        u.flipDepthZ.value = flipDepthZ;
        dirty = true;
      }
      const timeRatio = shape.x > 0 ? shape.z / shape.x : 1;
      const targetZLo = (flipDepthZ ? -zRange[1] : zRange[0]) * timeRatio;
      const targetZHi = (flipDepthZ ? -zRange[0] : zRange[1]) * timeRatio;
      if (
        Math.abs(u.flatBounds.value.z - targetZLo) > 1e-6 ||
        Math.abs(u.flatBounds.value.w - targetZHi) > 1e-6
      ) {
        u.flatBounds.value.z = targetZLo;
        u.flatBounds.value.w = targetZHi;
        dirty = true;
      }
      if (dirty) invalidate();
    };
    apply();
    // Also reconcile right after parent DataCube's uniformUpdater effect finishes in the same commit
    queueMicrotask(apply);
    return () => {
      alive = false;
    };
  }, [plotType, flipDepthZ, shape, zRange, xRange, yRange, dimNames, dimUnits, zIdx, zArray]);

  useFrame(() => {
    if (plotType !== 'volume') return;
    if (u.flipDepthZ.value !== flipDepthZ) {
      u.flipDepthZ.value = flipDepthZ;
    }
    const timeRatio = shape.x > 0 ? shape.z / shape.x : 1;
    const targetZLo = (flipDepthZ ? -zRange[1] : zRange[0]) * timeRatio;
    const targetZHi = (flipDepthZ ? -zRange[0] : zRange[1]) * timeRatio;
    if (
      Math.abs(u.flatBounds.value.z - targetZLo) > 1e-6 ||
      Math.abs(u.flatBounds.value.w - targetZHi) > 1e-6
    ) {
      u.flatBounds.value.z = targetZLo;
      u.flatBounds.value.w = targetZHi;
    }
  });
  const lonShift = useMemo(() => {
    if (remapTexture || !borderCompatible || (plotType !== 'volume' && plotType !== 'point-cloud')) {
      return 0;
    }
    return computeVolumeLonShift({
      lonMinDeg: (lonBounds[0] * 180) / Math.PI,
      lonMaxDeg: (lonBounds[1] * 180) / Math.PI,
      is360Deg,
      centralLon,
    });
  }, [remapTexture, borderCompatible, plotType, lonBounds, is360Deg, centralLon]);

  const lastNormal = useRef<number | null>(0);

  function HandleTimeSeries(event: THREE.Intersection) {
    const activeShape = analysisMode && analysisShape.length === 3 ? analysisShape : dataShape;
    const activeStrides = analysisMode && analysisShape.length === 3
      ? [analysisShape[1] * analysisShape[2], analysisShape[2], 1]
      : strides;
    if (activeShape.length < 3 || activeShape[0] < 2) return;
    const uv = event.uv!;
    const normal = event.normal!;
    // Transform screen face UV into raw data axis orientation (accounting for volumeLonShift & flipDepthZ)
    const adjUV = new THREE.Vector2().copy(uv);
    if (!remapTexture && lonShift) {
      if (normal.z > 0.5 || Math.abs(normal.y) > 0.5) {
        adjUV.x = ((adjUV.x + lonShift) % 1 + 1) % 1;
      } else if (normal.z < -0.5) {
        const rawX = (((1 - adjUV.x) + lonShift) % 1 + 1) % 1;
        adjUV.x = 1 - rawX;
      }
    }
    if (flipDepthZ) {
      if (Math.abs(normal.x) > 0.5) {
        adjUV.x = 1 - adjUV.x;
      } else if (Math.abs(normal.y) > 0.5) {
        adjUV.y = 1 - adjUV.y;
      }
    }

    let newUV: THREE.Vector2 | undefined;
    let crsStrip;
    if (remapTexture) {
      if (Math.abs(normal.z) > 0.5) {
        const [thisUV, isValid] = sampleCRS(remapTexture, uv.x, flipY ? 1 - uv.y : uv.y);
        if (flipY) thisUV.y = 1 - thisUV.y;
        if (isValid) newUV = thisUV;
        else return;
      } else if (Math.abs(normal.x) > 0.5) {
        crsStrip = getCRSStrip(remapTexture, uv.y, true);
      } else {
        crsStrip = getCRSStrip(remapTexture, uv.x, false);
      }
    }
    const dimAxis = getUnitAxis(normal);
    if (dimAxis != lastNormal.current) {
      setTimeSeries({});
      setDimCoords({});
    }
    lastNormal.current = dimAxis;

    const coordUV = parseUVCoords({ normal, uv: adjUV });
    // Only flip timeUV.y for flipY on faces where uv.y represents latitude (NOT top/bottom Y± faces where uv.y is Z!)
    const timeUV = new THREE.Vector2().copy(adjUV);
    if (Math.abs(normal.y) < 0.5 && flipY) {
      timeUV.y = 1 - timeUV.y;
    }

    let tempTS;
    if (crsStrip) {
      tempTS = getCRSTimeSeries(analysisMode ? analysisArray : GetCurrentArray(), { uv: adjUV, normal }, activeShape, crsStrip);
    } else {
      tempTS = GetTimeSeries(
        { data: analysisMode ? analysisArray : GetCurrentArray(), shape: activeShape, stride: activeStrides },
        { uv: newUV ?? timeUV, normal }
      );
    }
    const plotDim = normal.toArray().map((val, idx) => (Math.abs(val) > 0 ? idx : null)).filter(idx => idx !== null);
    const slot = 2 - plotDim[0]!;
    setPlotDim(slot);
    const dimCoordsRaw = coordUV.map((val, idx) => {
      if (val === null || val === undefined || !allAxis[idx]?.length) return null;
      const clamped = Math.max(0, Math.min(allAxis[idx].length - 1, Math.round(val * (allAxis[idx].length - 1))));
      return allAxis[idx][clamped];
    });
    const thisDimNames = activeDimNames.filter((_, idx) => dimCoordsRaw[idx] !== null);
    const thisDimUnits = activeDimUnits.filter((_, idx) => dimCoordsRaw[idx] !== null);
    const dimCoords = dimCoordsRaw.filter((val): val is number => val !== null);
    const tsID = `${dimCoords[0]}_${dimCoords[1]}`;
    const tsObj = {
      color: evaluateColorMap(getColorIdx() / 10, 'Paired'),
      normal,
      uv,
      newUV,
      data: tempTS
    };
    updateTimeSeries({ [tsID]: tsObj });
    incrementColorIdx();
    const dimObj = {
      first: {
        name: thisDimNames[0],
        loc: dimCoords[0] ?? 0,
        units: thisDimUnits[0] ?? ''
      },
      second: {
        name: thisDimNames[1],
        loc: dimCoords[1] ?? 0,
        units: thisDimUnits[1] ?? ''
      },
      plot: {
        units: activeDimUnits[slot] ?? ''
      }
    };
    updateDimCoords({ [tsID]: dimObj });
  }

  useEffect(() => {
    useGlobalStore.setState({ timeSeries: {}, dimCoords: {} });
  }, [remapTexture]);

  const { geometry, position } = useMemo(() => {
    const xScale = (xRange[1] - xRange[0]) / 2;
    const yScale = (yRange[1] - yRange[0]) / 2;
    const zScale = (zRange[1] - zRange[0]) / 2;

    const aspect = shape.y / shape.x;
    const depth = shape.z / shape.x;

    const xPos = (xRange[1] + xRange[0]) / 2;
    const yPos = (yRange[1] + yRange[0]) / 2;
    // When depth is inverted (shallow top = +z, deep bottom = -z), negate zPos so the box tracks zRange clipping
    const zPos = flipDepthZ ? -(zRange[1] + zRange[0]) / 2 : (zRange[1] + zRange[0]) / 2;

    const geometry = new THREE.BoxGeometry(xScale, yScale, zScale);
    UpdateUVs(
      geometry,
      { xPos, xScale },
      { yPos, yScale },
      { zPos, zScale }
    );
    const position = new THREE.Vector3(xPos, yPos * aspect, zPos * depth);
    return { geometry, position };
  }, [xRange, yRange, zRange, shape, flipDepthZ]);

  useEffect(() => {
    return () => {
      geometry.dispose();
    };
  }, [geometry]);

  return (
    <mesh
      geometry={geometry}
      position={position}
      scale={scale ?? shape}
      onClick={(e) => {
        e.stopPropagation();
        const pickTarget =
          activePickTarget === 'timeseries' && selectTS
            ? 'timeseries'
            : activePickTarget === 'profile' && selectProfile
              ? 'profile'
              : null;
        if (e.intersections.length > 0 && pickTarget) {
          const hit = e.intersections[0];
          const uv = hit.uv;
          const normal = hit.normal;
          if (uv && normal && xArray?.length && yArray?.length) {
            const adjUV = new THREE.Vector2().copy(uv);
            if (!remapTexture && lonShift) {
              if (normal.z > 0.5 || Math.abs(normal.y) > 0.5) {
                adjUV.x = ((adjUV.x + lonShift) % 1 + 1) % 1;
              } else if (normal.z < -0.5) {
                const rawX = (((1 - adjUV.x) + lonShift) % 1 + 1) % 1;
                adjUV.x = 1 - rawX;
              }
            }
            const coordUV = parseUVCoords({ normal, uv: adjUV });
            // coordUV slots: [zFrac, yFrac, xFrac]
            let yFrac = coordUV[1];
            let xFrac = coordUV[2];
            if ((yFrac === null || yFrac === undefined) && Math.abs(normal.y) > 0.5) {
              yFrac = normal.y > 0 ? (yRange[1] + 1) / 2 : (yRange[0] + 1) / 2;
            }
            if ((xFrac === null || xFrac === undefined) && Math.abs(normal.x) > 0.5) {
              const rawX = normal.x > 0 ? (xRange[1] + 1) / 2 : (xRange[0] + 1) / 2;
              xFrac = (!remapTexture && lonShift) ? ((rawX + lonShift) % 1 + 1) % 1 : rawX;
            }
            if (yFrac !== null && yFrac !== undefined && xFrac !== null && xFrac !== undefined) {
              const yi = Math.max(0, Math.min(yArray.length - 1, Math.round(yFrac * (yArray.length - 1))));
              const xi = Math.max(0, Math.min(xArray.length - 1, Math.round(xFrac * (xArray.length - 1))));
              window.dispatchEvent(
                new CustomEvent(pickTarget === 'timeseries' ? 'pelagic:pick-timeseries' : 'pelagic:pick-depth-profile', {
                  detail: { lat: Number(yArray[yi]), lon: Number(xArray[xi]) },
                })
              );
              return;
            }
          }
        }
      }}
    >
      <meshBasicMaterial
        colorWrite={false}
        depthWrite={false}
        transparent
      />
    </mesh>
  );
};
