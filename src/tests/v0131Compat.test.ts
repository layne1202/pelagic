import { describe, expect, it } from 'vitest';
import { computeVolumeLonShift } from '@/data/geo/projectionPresets';
import { detectGeographicAxisMapping, detectVolumeAxisLayout } from '@/lib/axisOrientation';
import { clearDatasetScopedState } from '@/data/loaders/loadNativeNetCDF';
import { useCacheStore } from '@/stores/CacheStore';
import { useZarrStore } from '@/stores/ZarrStore';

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
});
