import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { computeVolumeLonShift } from '@/data/geo/projectionPresets';
import { detectGeographicAxisMapping, detectVolumeAxisLayout } from '@/lib/axisOrientation';
import { clearDatasetScopedState } from '@/data/loaders/loadNativeNetCDF';
import { useCacheStore } from '@/stores/CacheStore';
import { useZarrStore } from '@/stores/ZarrStore';
import { useGlobalStore } from '@/stores/GlobalStore';
import { updateMainTexturesInPlace } from '@/gpu/textures/TextureMakers';

describe('Pelagic v0.13.1 compatibility & performance suite', () => {
  it('never applies global longitude wrapping to regional 0..360 grids', () => {
    // Regional Pacific ROMS grid: lon 89..290 (span 201 deg, is360Deg=true)
    expect(
      computeVolumeLonShift({
        lonMinDeg: 89,
        lonMaxDeg: 290,
        is360Deg: true,
        centralLon: -160,
      })
    ).toBe(0);

    // True global 0..360 grid (NCEP wspd.10m.mon.mean.nc: 0..358.125)
    const shiftGlobal = computeVolumeLonShift({
      lonMinDeg: 0,
      lonMaxDeg: 358.125,
      is360Deg: true,
      centralLon: -160,
    });
    expect(shiftGlobal).toBeGreaterThan(0);
    expect(shiftGlobal).toBeLessThan(1);
  });

  it('recognizes geographic & temporal/depth axes on IOAPI, ROMS, and transposed grids', () => {
    // Already standard [..., lat, lon] -> no transpose override needed (-1)
    expect(
      detectGeographicAxisMapping(
        ['TSTEP', 'LAY', 'lat', 'lon'],
        ['hours since 2023-01-03 00:00:00', 'sigma', 'degrees_north', 'degrees_east']
      )
    ).toEqual({ x: -1, y: -1, z: -1 });
    // Transposed [lon, lat] -> auto-maps x=0, y=1
    expect(
      detectGeographicAxisMapping(['lon', 'lat'], ['degrees_east', 'degrees_north'])
    ).toEqual({ x: 0, y: 1, z: -1 });
    // IOAPI TSTEP & ROMS bry_time -> time; LAY & s_rho -> depth
    expect(detectVolumeAxisLayout('TSTEP', 'hours since 2023-01-03 00:00:00')).toBe('time');
    expect(detectVolumeAxisLayout('bry_time', 'days')).toBe('time');
    expect(detectVolumeAxisLayout('LAY', 'sigma')).toBe('depth');
    expect(detectVolumeAxisLayout('s_rho', '')).toBe('depth');
  });

  it('reclaims CacheStore and activeCacheKeys on clearDatasetScopedState()', () => {
    const cache = useCacheStore.getState().cache;
    cache.set('stale_chunk_key', { complete: true, data: new Float32Array(16) } as any);
    useZarrStore.setState({ activeCacheKeys: { z0: 'stale_chunk_key' } as any });
    expect(cache.has('stale_chunk_key')).toBe(true);

    clearDatasetScopedState();

    expect(useCacheStore.getState().cache.has('stale_chunk_key')).toBe(false);
    expect(Object.keys(useZarrStore.getState().activeCacheKeys)).toHaveLength(0);
  });

  it('reuses existing single-chunk Data3DTexture in-place without reallocating GPU texture', () => {
    const cache = useCacheStore.getState().cache;
    cache.clear();
    const backing = new Uint8Array(2 * 2 * 2);
    const tex = new THREE.Data3DTexture(backing, 2, 2, 2);
    tex.format = THREE.RedFormat;
    tex.type = THREE.UnsignedByteType;
    const rawArr = new Float32Array([0, 25, 50, 75, 100, 50, 25, 0]);
    cache.set('test_store_var_chunk_z0_y0_x0', {
      complete: true,
      data: rawArr,
      shape: [2, 2, 2],
      stride: [4, 2, 1],
      scaling: 0,
      compressed: false,
      coarsened: false,
      kernel: {},
      origin: [0, 0, 0],
      sliceStart: [0, 0, 0],
      range: { min: 0, max: 100 },
    });
    useGlobalStore.setState({
      initStore: 'test_store',
      variable: 'var',
      bivariate: false,
      useF16Textures: false,
      dataShape: [2, 2, 2],
      strides: [4, 2, 1],
      textureArrayDepths: [1, 1, 1],
      valueScales: [{ minVal: 0, maxVal: 100 }],
      mainTextures: [tex],
    });
    useZarrStore.setState({
      arraySize: 8,
      activeCacheKeys: { 'test_store::var': 'test_store_var' },
      currentChunks: { z: [0, 1], y: [0, 1], x: [0, 1] },
    });

    const reused = updateMainTexturesInPlace();
    expect(reused).toBe(true);
    expect(useGlobalStore.getState().mainTextures?.[0]).toBe(tex);
    expect(backing[0]).toBe(0);
    expect(backing[4]).toBe(254);
    tex.dispose();
    clearDatasetScopedState();
  });
});
