import { describe, expect, it, beforeEach } from 'vitest';
import { computeAreaWeightedSeries, computeLocalBoxStats } from '@/lib/oceanAnalytics';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { getAxisDimAxis, getDimAxis } from '@/hooks/useDimAxis';

describe('3D multi-depth temporal analysis stacking', () => {
	beforeEach(() => {
		useAnalysisStore.setState({
			analysisMode: false,
			analysisArray: new Uint8Array(1),
			analysisShape: [],
			analysisDepthRange: null,
		});
		usePlotStore.setState({ zSlice: [0, null], ySlice: [0, null], xSlice: [0, null] });
	});

	it('getDimAxis & getAxisDimAxis slice zArray cleanly to analysisDepthRange while analysisMode is active', () => {
		const depths = [5, 15, 50, 100, 200, 500, 1000];
		const lats = [-30, 0, 30];
		const lons = [120, 150, 180];
		useGlobalStore.setState({
			dimArrays: [depths, lats, lons],
			axisDimArrays: [depths, lats, lons],
			dimNames: ['depth', 'lat', 'lon'],
			axisDimNames: ['depth', 'lat', 'lon'],
			dataShape: [7, 3, 3],
		});

		expect(getDimAxis().zArray).toEqual(depths);

		useAnalysisStore.setState({
			analysisMode: true,
			analysisShape: [4, 3, 3],
			analysisDepthRange: [2, 5],
		});
		expect(getDimAxis().zArray).toEqual([50, 100, 200, 500]);
		expect(getAxisDimAxis().zArray).toEqual([50, 100, 200, 500]);

		// Restoring raw mode immediately restores full depth array
		useAnalysisStore.setState({ analysisMode: false, analysisDepthRange: null });
		expect(getDimAxis().zArray).toEqual(depths);
	});

	it('computeLocalBoxStats computes cos(lat)-weighted stats and vertical depth profile on a 3D depth-range volume (including dateline wrap)', () => {
		// 3 depth layers (50m, 200m, 500m) x 3 lats (-30, 0, 30) x 4 lons (150, 170, -170, -150)
		const depths = [50, 200, 500];
		const lats = [-30, 0, 30];
		const lons = [150, 170, -170, -150];
		const data = new Float32Array(3 * 3 * 4);
		for (let k = 0; k < 3; k++) {
			for (let j = 0; j < 3; j++) {
				for (let i = 0; i < 4; i++) {
					// Layer values: k=0 -> 20, k=1 -> 12, k=2 -> 4 (plus small lat offset)
					data[k * 12 + j * 4 + i] = (20 - 8 * k) + (j === 1 ? 1 : 0);
				}
			}
		}

		// Dateline-crossing box: lon 160E -> -160W selects lons [170, -170]
		const res = computeLocalBoxStats({
			data,
			shape: [3, 3, 4],
			rawYArray: lats,
			xArray: lons,
			zArray: depths,
			latMin: -35,
			latMax: 35,
			lonMin: 160,
			lonMax: -160,
			isDepth: true,
			zUnit: 'metres',
		});

		expect(res.isDepthSeries).toBe(true);
		expect(res.validCount).toBe(3 * 3 * 2);
		expect(res.seriesLabels).toEqual(['50.0 m', '200 m', '500 m']);
		expect(res.seriesValues.length).toBe(3);
		// Weight at lat 0 is 1, at ±30 is cos(30)=0.8660254
		const wEq = 1;
		const w30 = Math.cos((30 * Math.PI) / 180);
		const expectedOffset = wEq / (wEq + 2 * w30);
		expect(res.seriesValues[0]).toBeCloseTo(20 + expectedOffset, 4);
		expect(res.seriesValues[1]).toBeCloseTo(12 + expectedOffset, 4);
		expect(res.seriesValues[2]).toBeCloseTo(4 + expectedOffset, 4);
		expect(res.mean).toBeCloseTo(12 + expectedOffset, 4);
	});

	it('computeAreaWeightedSeries builds exact depth profile on a 3D subsetted temporal mean array', () => {
		const subDepths = [50, 200, 500];
		const lats = [-10, 0, 10];
		const lons = [-160, -140, -120];
		const data = new Float32Array(3 * 3 * 3);
		for (let k = 0; k < 3; k++) {
			for (let idx = 0; idx < 9; idx++) {
				data[k * 9 + idx] = 10 + k * 5;
			}
		}
		const prof = computeAreaWeightedSeries(data, [3, 3, 3], subDepths, lats, lons, 'metres', 0, true);
		expect(prof.mode).toBe('profile');
		expect(prof.xValues).toEqual(subDepths);
		expect(prof.values[0]).toBeCloseTo(10, 4);
		expect(prof.values[1]).toBeCloseTo(15, 4);
		expect(prof.values[2]).toBeCloseTo(20, 4);
	});
});
