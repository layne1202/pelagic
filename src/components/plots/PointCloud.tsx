import * as u from '@/gpu/tsl/utils/uniforms';
import { uniformUpdater } from '@/gpu/tsl/utils/uniformUpdater';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useEffect, useMemo } from 'react';
import * as THREE from 'three/webgpu';
import { useShallow } from 'zustand/shallow';
import { createPointMaterial } from '@/gpu/tsl/points';
import { ColumnMeshes } from './TransectMeshes';
import { UVCube } from './UVCube';

const MappingCube = () => {
  const { dataShape, shape } = useGlobalStore(useShallow(s => ({ dataShape: s.dataShape, shape: s.shape })));
  const timeScale = usePlotStore(s => s.timeScale);
  const ny = dataShape.length >= 3 ? (dataShape[1] ?? 1) : (dataShape[0] ?? 1);
  const nx = dataShape.length >= 3 ? (dataShape[2] ?? 1) : (dataShape[1] ?? 1);
  const globalScale = nx / 500;
  const offset = 1 / 500; // Cube offset by one pixel in each dimension
  const depthRatio = useMemo(() => (shape && shape.x > 0 ? (shape.z / shape.x) * timeScale * 2 : 1), [shape, timeScale]);
  const shapeRatio = useMemo(() => ny / Math.max(1, nx), [ny, nx]);
  const cubeScale = useMemo(
    () => new THREE.Vector3(2 * globalScale, 2 * shapeRatio * globalScale, 2 * depthRatio * globalScale),
    [globalScale, shapeRatio, depthRatio]
  );
  return (
    <group position={[-offset, -offset, -offset]}>
      <UVCube scale={cubeScale} />
    </group>
  );
};

export const PointCloud = () => {
  const { flipY, dataShape, remapTexture, bivariate, useF16Textures, mapVersion } = useGlobalStore(
    useShallow(s => ({
      flipY: s.flipY,
      dataShape: s.dataShape,
      remapTexture: s.remapTexture,
      bivariate: s.bivariate,
      useF16Textures: s.useF16Textures,
      mapVersion: s.mapVersion,
    }))
  );
  const colorScale = usePlotStore(s => s.colorScale);

  // --- INITIALIZE --- //
  const nz = dataShape.length >= 3 ? (dataShape[0] ?? 1) : 1;
  const ny = dataShape.length >= 3 ? (dataShape[1] ?? 1) : (dataShape[0] ?? 1);
  const nx = dataShape.length >= 3 ? (dataShape[2] ?? 1) : (dataShape[1] ?? 1);
  const globalscale = nx / 500;
  const count = nz * ny * nx;

  // Build ONE single shared SpriteNodeMaterial across all 100k-point batches (instead of N duplicate pipelines!)
  const sharedMaterial = useMemo(
    () => createPointMaterial(bivariate),
    [colorScale, bivariate, useF16Textures, mapVersion]
  );

  const batches = useMemo(() => {
    const maxPoints = 1e5;
    const iterations = Math.ceil(count / maxPoints);
    const list: { offset: number; count: number }[] = [];
    for (let i = 0; i < iterations; i++) {
      const offset = i * maxPoints;
      list.push({
        offset,
        count: Math.min(count - offset, maxPoints),
      });
    }
    return list;
  }, [count]);

  useEffect(() => {
    u.pointShape.value.set(nz, ny, nx);
  }, [nz, ny, nx]);

  // --- UNIFORMS (uniformUpdater owns volumeScale, flatBounds, vertBounds, borderVertBounds, dataShape cleanly) --- //
  uniformUpdater();

  // --- CLEANUP --- //
  useEffect(() => () => { sharedMaterial.dispose(); }, [sharedMaterial]);

  return (
    <group>
      <group scale={[globalscale, globalscale, 2 * globalscale]}>
        <ColumnMeshes />
      </group>
      <group scale={[1, (flipY && !remapTexture) ? -1 : 1, 1]}>
        {batches.map((e, idx) => (
          <sprite
            key={idx}
            count={e.count}
            material={sharedMaterial}
            frustumCulled={false}
            userData={{ offset: e.offset }}
          />
        ))}
      </group>
      <MappingCube />
    </group>
  );
};
