"use client";
import { useAnalysisStore } from '@/stores/AnalysisStore';
import { useGlobalStore } from '@/stores/GlobalStore';
import { usePlotStore } from '@/stores/PlotStore';
import { useDimAxis, useGeoDimAxis, useAxisIndices } from '@/hooks';
import {
    computeVolumeDepthBorderZ,
    detectVolumeAxisLayout,
    detectVolumeVerticalDomain,
    estimateSurfaceLandOceanCoverage,
    resolveVolumeBorderSurface,
} from '@/lib/axisOrientation';
import { GetCurrentArray } from '@/lib/helpers';
import { useCSSVariable } from '@/components/ui';
import { useFrame } from '@react-three/fiber';
import proj4, { Converter } from 'proj4';
import { useEffect, useMemo, useState } from 'react';
import * as THREE from 'three/webgpu';
import { useShallow } from 'zustand/shallow';
import { sampleCRS } from '@/gpu/textures/ProjectionUtils';
import { createBorderMaterial, createLakeFillMaterial } from '@/gpu/tsl/borders';
import { computeVolumeLonShift, detectPresetId, PROJECTION_PRESETS } from '@/data/geo/projectionPresets';
import { normalizeLonToRange, unwrapLonAxis } from '@/lib/lonWrap';

function appendSegmentPairs(
    out: number[],
    coords: [number, number][],
    toXYZ: (lon: number, lat: number) => THREE.Vector3 | null,
    span = 1.0
) {
    let prev: THREE.Vector3 | null = null;
    for (let i = 0; i < coords.length; i++) {
        const pt = coords[i];
        if (!pt || pt.length < 2) { prev = null; continue; }
        const cur = toXYZ(pt[0], pt[1]);
        if (!cur) { prev = null; continue; }
        if (prev !== null && Math.abs(cur.x - prev.x) <= span && Math.abs(cur.y - prev.y) <= span) {
            out.push(prev.x, prev.y, prev.z, cur.x, cur.y, cur.z);
        }
        prev = cur;
    }
}

// Module-level GeoJSON cache for instant switching & zero redundant network/parse cost
const geoCache = new Map<string, any[]>();
const geoPending = new Map<string, Promise<any[]>>();

function loadGeoJsonLayer(url: string): Promise<any[]> {
    const hit = geoCache.get(url);
    if (hit) return Promise.resolve(hit);
    let p = geoPending.get(url);
    if (!p) {
        p = fetch(url)
            .then((r) => r.json())
            .then((d) => {
                const feats = d.features ?? [];
                geoCache.set(url, feats);
                return feats;
            })
            .catch((err) => {
                geoPending.delete(url);
                throw err;
            });
        geoPending.set(url, p);
    }
    return p;
}

interface ReprojectOpts {
    remapTexture: THREE.DataTexture | undefined;
    remapBorders: THREE.DataTexture | undefined;
    flipY: boolean;
}

function Reproject(
    [x, y]: [number, number],
    xBounds: [number, number],
    yBounds: [number, number],
    proj: Converter | undefined,
    lonShift: number,
    opts: ReprojectOpts
): [number, number, number] | null {
    const { remapTexture, remapBorders, flipY } = opts;
    let [newX, newY] = [x, y];
    if (remapTexture && proj) {
        [newX, newY] = proj.forward([x, y]);
    }
    newX = (newX - xBounds[0]) / (xBounds[1] - xBounds[0]);
    newY = (newY - yBounds[0]) / (yBounds[1] - yBounds[0]);
    // yBounds from useGeoDimAxis/useDimAxis is already ascending (south -> north) and
    // CountryBorders <group> has positive scale.y, so never flip newY for regular flipY grids.
    if (remapBorders && !remapTexture) {
        // Reject points strictly outside the non-uniform data extent before sampling
        // so out-of-range Antarctica/high-lat features never clamp onto the border edge.
        if (newX < -0.005 || newX > 1.005 || newY < -0.005 || newY > 1.005) return null;
        const [newV] = sampleCRS(remapBorders, newX, newY);
        newX = newV.x;
        // ySpace inside createIrregularUV is always ascending [yMin..yMax];
        // DataCube flips vertically via group scale.y=-1 when flipY=true.
        newY = flipY ? 1 - newV.y : newV.y;
    }
    if (lonShift && !remapTexture) {
        newX = ((newX - lonShift) % 1 + 1) % 1;
    }
    newX -= 0.5;
    newX *= 2;
    newY -= 0.5;
    return [newX, newY, 0];
}

function Spherize([lon, lat]: [number, number], radius = 1.001) {
    const radLat = (lat * Math.PI) / 180;
    const radLon = (lon * Math.PI) / 180;
    const x = Math.cos(radLat) * Math.cos(radLon);
    const y = Math.sin(radLat);
    const z = Math.cos(radLat) * Math.sin(radLon);
    return [x * radius, y * radius, z * radius];
}

function wrapLon(lon: number, bounds: [number, number], bypass?: boolean) {
    if (bypass) return lon;
    const span = 360;
    return (((lon - bounds[0]) % span) + span) % span + bounds[0];
}

function useGeoProjectionHelper() {
    const { plotType, nativeCRS, destCRS, centralLon, is360Deg } = usePlotStore(
        useShallow((s) => ({
            plotType: s.plotType,
            nativeCRS: s.nativeCRS,
            destCRS: s.destCRS,
            centralLon: s.centralLon,
            is360Deg: s.is360Deg,
        }))
    );
    const { remapTexture, remapBorders, flipY } = useGlobalStore(
        useShallow((s) => ({
            remapTexture: s.remapTexture,
            remapBorders: s.remapBorders,
            flipY: s.flipY,
        }))
    );
    const geoAxis = useGeoDimAxis();
    const dimAxis = useDimAxis();
    // When FlatMap is reprojected (remapTexture set), proj.forward() returns projected meters matching dimAxis.
    const xArray = remapTexture ? dimAxis.xArray : geoAxis.xArray;
    const yArray = remapTexture ? dimAxis.yArray : geoAxis.yArray;
    const [xBounds, yBounds, isGlobalUnwrapped] = useMemo(() => {
        if (!xArray?.length || !yArray?.length || xArray.length < 2 || yArray.length < 2) {
            return [
                [-180, 180] as [number, number],
                [-90, 90] as [number, number],
                true,
            ];
        }
        let minX: number;
        let maxX: number;
        let globalLon = false;
        if (!remapTexture) {
            const uLon = unwrapLonAxis(xArray);
            minX = uLon.min;
            maxX = uLon.max;
            globalLon = is360Deg || uLon.wrapped || uLon.span >= 345;
        } else {
            const x0 = Number(xArray[0]);
            const xN = Number(xArray[xArray.length - 1]);
            minX = Math.min(x0, xN);
            maxX = Math.max(x0, xN);
        }
        const y0 = Number(yArray[0]);
        const yN = Number(yArray[yArray.length - 1]);
        const minY = Math.min(y0, yN);
        const maxY = Math.max(y0, yN);
        const dx = (maxX - minX) / (xArray.length - 1) / 2;
        const dy = (maxY - minY) / (yArray.length - 1) / 2;
        return [
            [minX - dx, maxX + dx] as [number, number],
            [minY - dy, maxY + dy] as [number, number],
            globalLon,
        ];
    }, [xArray, yArray, remapTexture, is360Deg]);

    const spherize = plotType === 'sphere';
    const proj = useMemo(() => {
        try {
            return proj4(nativeCRS as string, destCRS as string);
        } catch {
            return undefined;
        }
    }, [nativeCRS, destCRS]);

    const lonShift = useMemo(() => {
        if (remapTexture || (plotType !== 'volume' && plotType !== 'point-cloud')) return 0;
        return computeVolumeLonShift({
            lonMinDeg: xBounds[0],
            lonMaxDeg: xBounds[1],
            is360Deg: is360Deg || isGlobalUnwrapped,
            centralLon,
        });
    }, [remapTexture, plotType, xBounds, is360Deg, isGlobalUnwrapped, centralLon]);

    const polarHemisphere = useMemo(() => {
        if (!remapTexture || !destCRS) return undefined;
        const id = detectPresetId(destCRS);
        return PROJECTION_PRESETS.find((p) => p.id === id)?.polarHemisphere;
    }, [remapTexture, destCRS]);

    return { spherize, xBounds, yBounds, isGlobalUnwrapped, remapTexture, remapBorders, flipY, proj, lonShift, polarHemisphere };
}

function Borders({
    features,
    radius = 1.0012,
    zOffset = 0,
    colorHex,
}: {
    features: any[];
    radius?: number;
    zOffset?: number;
    colorHex?: string;
}) {
    const { spherize, xBounds, yBounds, isGlobalUnwrapped, remapTexture, remapBorders, flipY, proj, lonShift, polarHemisphere } =
        useGeoProjectionHelper();
    const lineShaderMat = useMemo(() => createBorderMaterial(colorHex, !spherize), [colorHex, spherize]);

    // Merge all border line segments into ONE single THREE.LineSegments draw call (60 FPS!)
    const mergedGeometry = useMemo(() => {
        const isGlobalLon = !remapTexture && (isGlobalUnwrapped || (xBounds[1] - xBounds[0]) >= 345);
        const reprojectOpts: ReprojectOpts = { remapTexture, remapBorders, flipY };
        const toXYZ = (lon: number, lat: number): THREE.Vector3 | null => {
            if (spherize) {
                const [x, y, z] = Spherize([-lon, lat], radius);
                return new THREE.Vector3(x, y, z);
            }
            if (polarHemisphere === 'north' && lat < -0.5) return null;
            if (polarHemisphere === 'south' && lat > 0.5) return null;
            // On regional unprojected datasets, wrap longitude only into the nearest 360-cycle of xBounds
            // without wrapping unrelated distant continents inside the regional box
            const lonIn = isGlobalLon
                ? wrapLon(lon, xBounds, false)
                : (!remapTexture ? normalizeLonToRange(lon, xBounds[0], xBounds[1]) : lon);
            const pt = Reproject([lonIn, lat], xBounds, yBounds, proj, lonShift, reprojectOpts);
            if (!pt) return null;
            const [x, y, z] = pt;
            if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
            if (remapTexture && (Math.abs(x) > 1.03 || Math.abs(y) > 0.53)) return null;
            return new THREE.Vector3(x, y, z + zOffset);
        };
        const positions: number[] = [];
        for (let fi = 0; fi < features.length; fi++) {
            const geom = features[fi]?.geometry;
            if (!geom) continue;
            if (geom.type === 'LineString') {
                appendSegmentPairs(positions, geom.coordinates, toXYZ);
            } else if (geom.type === 'MultiLineString') {
                for (let li = 0; li < geom.coordinates.length; li++) {
                    appendSegmentPairs(positions, geom.coordinates[li], toXYZ);
                }
            } else if (geom.type === 'Polygon') {
                for (let ri = 0; ri < geom.coordinates.length; ri++) {
                    appendSegmentPairs(positions, geom.coordinates[ri], toXYZ);
                }
            } else if (geom.type === 'MultiPolygon') {
                for (let pi = 0; pi < geom.coordinates.length; pi++) {
                    const poly = geom.coordinates[pi];
                    for (let ri = 0; ri < poly.length; ri++) {
                        appendSegmentPairs(positions, poly[ri], toXYZ);
                    }
                }
            }
        }
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        return geometry;
    }, [features, spherize, radius, zOffset, xBounds, isGlobalUnwrapped, remapTexture, remapBorders, flipY, yBounds, proj, lonShift, polarHemisphere]);

    const lineSegments = useMemo(
        () => new THREE.LineSegments(mergedGeometry, lineShaderMat),
        [mergedGeometry, lineShaderMat]
    );

    useEffect(() => () => { lineShaderMat.dispose(); }, [lineShaderMat]);
    useEffect(() => () => { mergedGeometry.dispose(); }, [mergedGeometry]);
    return <primitive object={lineSegments} />;
}

/** True filled vector Polygon layer for global lakes (Natural Earth 1:50m lakes). */
function LakePolygons({ features }: { features: any[] }) {
    const { spherize, xBounds, yBounds, isGlobalUnwrapped, remapTexture, remapBorders, flipY, proj, lonShift, polarHemisphere } =
        useGeoProjectionHelper();

    const { fillGeo, fillMat } = useMemo(() => {
        const isGlobalLon = !remapTexture && (isGlobalUnwrapped || (xBounds[1] - xBounds[0]) >= 345);
        const reprojectOpts: ReprojectOpts = { remapTexture, remapBorders, flipY };
        const toXYZ = (lon: number, lat: number): [number, number, number] | null => {
            if (spherize) {
                const [x, y, z] = Spherize([-lon, lat], 1.0009);
                return [x, y, z];
            }
            if (polarHemisphere === 'north' && lat < -0.5) return null;
            if (polarHemisphere === 'south' && lat > 0.5) return null;
            const lonIn = isGlobalLon
                ? wrapLon(lon, xBounds, false)
                : (!remapTexture ? normalizeLonToRange(lon, xBounds[0], xBounds[1]) : lon);
            const pt = Reproject([lonIn, lat], xBounds, yBounds, proj, lonShift, reprojectOpts);
            if (!pt) return null;
            const [x, y, z] = pt;
            if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
            if (remapTexture && (Math.abs(x) > 1.03 || Math.abs(y) > 0.53)) return null;
            return [x, y, z + 0.0007];
        };

        const positions: number[] = [];
        const addPolygon = (rings: [number, number][][]) => {
            if (!rings?.length || !rings[0] || rings[0].length < 4) return;
            const outerRaw = rings[0];
            // Skip polygons completely outside the active data domain or wrapping across the active map seam
            if (!spherize) {
                let prevX: number | null = null;
                let crossesSeam = false;
                let minPx = Infinity, maxPx = -Infinity, minPy = Infinity, maxPy = -Infinity;
                for (let i = 0; i < outerRaw.length; i++) {
                    const pt = toXYZ(outerRaw[i][0], outerRaw[i][1]);
                    if (!pt) { crossesSeam = true; break; }
                    if (prevX !== null && Math.abs(pt[0] - prevX) > 1.0) {
                        crossesSeam = true;
                        break;
                    }
                    prevX = pt[0];
                    if (pt[0] < minPx) minPx = pt[0];
                    if (pt[0] > maxPx) maxPx = pt[0];
                    if (pt[1] < minPy) minPy = pt[1];
                    if (pt[1] > maxPy) maxPy = pt[1];
                }
                if (crossesSeam) return;
                // Bounding-box rejection: skip any lake completely outside [-1, 1] x [-0.5, 0.5]
                // (partial edge lakes stay and are razor-clipped at pixel level by createLakeFillMaterial!)
                if (maxPx < -1.002 || minPx > 1.002 || maxPy < -0.502 || minPy > 0.502) return;
            }

            const outer2D = outerRaw.slice(0, -1).map((p) => new THREE.Vector2(p[0], p[1]));
            const holes2D: THREE.Vector2[][] = [];
            for (let h = 1; h < rings.length; h++) {
                const hr = rings[h];
                if (hr && hr.length >= 4) {
                    holes2D.push(hr.slice(0, -1).map((p) => new THREE.Vector2(p[0], p[1])));
                }
            }
            if (outer2D.length < 3) return;
            const tris = THREE.ShapeUtils.triangulateShape(outer2D, holes2D);
            const allPts = [...outer2D, ...holes2D.flat()];
            // Precompute projected coordinates once per vertex instead of 3-6x across shared triangles
            const projectedPts = allPts.map((p) => toXYZ(p.x, p.y));
            for (let t = 0; t < tris.length; t++) {
                const [i0, i1, i2] = tris[t];
                const p0 = projectedPts[i0];
                const p1 = projectedPts[i1];
                const p2 = projectedPts[i2];
                if (!p0 || !p1 || !p2) continue;
                if (!spherize) {
                    if (
                        Math.abs(p0[0] - p1[0]) > 1.0 ||
                        Math.abs(p1[0] - p2[0]) > 1.0 ||
                        Math.abs(p0[0] - p2[0]) > 1.0
                    ) {
                        continue;
                    }
                }
                positions.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]);
            }
        };

        for (let fi = 0; fi < features.length; fi++) {
            const geom = features[fi]?.geometry;
            if (!geom) continue;
            if (geom.type === 'Polygon') addPolygon(geom.coordinates);
            else if (geom.type === 'MultiPolygon') {
                for (let pi = 0; pi < geom.coordinates.length; pi++) addPolygon(geom.coordinates[pi]);
            }
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        const mat = createLakeFillMaterial(!spherize, '#6bb0d6', 0.88);
        return { fillGeo: geo, fillMat: mat };
    }, [features, spherize, xBounds, isGlobalUnwrapped, remapTexture, remapBorders, flipY, yBounds, proj, lonShift, polarHemisphere]);

    useEffect(() => () => { fillGeo.dispose(); fillMat.dispose(); }, [fillGeo, fillMat]);
    return (
        <group>
            <mesh geometry={fillGeo} material={fillMat} renderOrder={2} />
            <Borders features={features} radius={1.0011} zOffset={0.0008} colorHex="#3b78a0" />
        </group>
    );
}

/**
 * Subtle translucent architectural ground reference plate + perimeter hairline
 * beneath bottom-plane coastlines/borders for atmospheric & land 3D volumes.
 */
function BottomGroundPlate({
    xRange,
    yRange,
    isLightTheme,
}: {
    xRange: number[];
    yRange: number[];
    isLightTheme: boolean;
}) {
    const x0 = Math.max(-1, Math.min(1, xRange[0] ?? -1));
    const x1 = Math.max(-1, Math.min(1, xRange[1] ?? 1));
    const y0 = Math.max(-1, Math.min(1, yRange[0] ?? -1)) * 0.5;
    const y1 = Math.max(-1, Math.min(1, yRange[1] ?? 1)) * 0.5;
    const width = Math.max(0.001, x1 - x0);
    const height = Math.max(0.001, y1 - y0);
    const cx = (x0 + x1) * 0.5;
    const cy = (y0 + y1) * 0.5;

    const plateGeo = useMemo(() => new THREE.PlaneGeometry(width, height), [width, height]);
    const plateMat = useMemo(
        () =>
            new THREE.MeshBasicMaterial({
                color: isLightTheme ? '#f1f5f9' : '#0b1220',
                transparent: true,
                opacity: isLightTheme ? 0.35 : 0.22,
                depthWrite: false,
                side: THREE.DoubleSide,
            }),
        [isLightTheme]
    );

    const frameGeo = useMemo(() => {
        const z = -0.001;
        const pts = new Float32Array([
            x0, y0, z, x1, y0, z,
            x1, y0, z, x1, y1, z,
            x1, y1, z, x0, y1, z,
            x0, y1, z, x0, y0, z,
        ]);
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(pts, 3));
        return geo;
    }, [x0, x1, y0, y1]);

    const frameMat = useMemo(
        () =>
            new THREE.LineBasicMaterial({
                color: isLightTheme ? '#64748b' : '#94a3b8',
                transparent: true,
                opacity: isLightTheme ? 0.42 : 0.36,
                depthWrite: false,
            }),
        [isLightTheme]
    );

    const frameLines = useMemo(() => {
        const obj = new THREE.LineSegments(frameGeo, frameMat);
        obj.renderOrder = 0;
        return obj;
    }, [frameGeo, frameMat]);

    useEffect(() => () => { plateGeo.dispose(); }, [plateGeo]);
    useEffect(() => () => { plateMat.dispose(); }, [plateMat]);
    useEffect(() => () => { frameGeo.dispose(); }, [frameGeo]);
    useEffect(() => () => { frameMat.dispose(); }, [frameMat]);

    return (
        <group>
            <mesh
                geometry={plateGeo}
                material={plateMat}
                position={[cx, cy, -0.002]}
                renderOrder={-1}
            />
            <primitive object={frameLines} />
        </group>
    );
}

const CountryBorders = () => {
    const [worldFeatures, setWorldFeatures] = useState<any[] | null>(
        () => geoCache.get('./world_land_borders_chn.json') ?? null
    );
    const [tenDashFeatures, setTenDashFeatures] = useState<any[] | null>(
        () => geoCache.get('./china_ten_dash_line.json') ?? null
    );
    const [coastFeatures, setCoastFeatures] = useState<any[] | null>(
        () => geoCache.get('./ne_50m_coastline.json') ?? null
    );
    const [lakeFeatures, setLakeFeatures] = useState<any[] | null>(
        () => geoCache.get('./ne_50m_lakes.json') ?? null
    );
    const [riverFeatures, setRiverFeatures] = useState<any[] | null>(
        () => geoCache.get('./ne_50m_rivers.json') ?? null
    );
    const [swapSides, setSwapSides] = useState<boolean>(false);

    const {
        dataShape,
        shape,
        borderCompatible,
        dimNames,
        dimUnits,
        initStore,
        variable,
        mainTextures,
    } = useGlobalStore(
        useShallow((s) => ({
            dataShape: s.dataShape,
            shape: s.shape,
            borderCompatible: s.borderCompatible,
            dimNames: s.dimNames,
            dimUnits: s.dimUnits,
            initStore: s.initStore,
            variable: s.variable,
            mainTextures: s.mainTextures,
        }))
    );
    const { zIdx } = useAxisIndices();
    const { zArray, rawYArray, xArray } = useGeoDimAxis();
    const volLayout = useMemo(
        () => detectVolumeAxisLayout(dimNames[zIdx], dimUnits[zIdx]),
        [dimNames, dimUnits, zIdx]
    );
    const {
        xRange,
        yRange,
        zRange,
        plotType,
        showBorders,
        showCoastlines,
        showLakes,
        showRivers,
        timeScale,
        rotateFlat,
        volumeBorderPlacement,
        borderColor,
        fillValue,
    } = usePlotStore(
        useShallow((s) => ({
            xRange: s.xRange,
            yRange: s.yRange,
            zRange: s.zRange,
            plotType: s.plotType,
            showBorders: s.showBorders,
            showCoastlines: s.showCoastlines,
            showLakes: s.showLakes,
            showRivers: s.showRivers,
            timeScale: s.timeScale,
            rotateFlat: s.rotateFlat,
            volumeBorderPlacement: s.volumeBorderPlacement,
            borderColor: s.borderColor,
            fillValue: s.fillValue,
        }))
    );
    const isDepthVol = plotType === 'volume' && volLayout === 'depth';
    const { analysisMode, analysisDim: axis } = useAnalysisStore(
        useShallow((s) => ({ analysisMode: s.analysisMode, analysisDim: s.analysisDim }))
    );
    const spherize = plotType === 'sphere';
    const bgVar = useCSSVariable('--background');
    const isLightTheme =
        (bgVar ?? '').trim().toLowerCase() === 'white' || (bgVar ?? '').includes('255, 255, 255');

    const surfaceCoverage = useMemo(() => {
        if (!isDepthVol || !borderCompatible) return null;
        try {
            const raw = GetCurrentArray();
            return estimateSurfaceLandOceanCoverage(raw, dataShape, rawYArray, xArray, { fillValue });
        } catch {
            return null;
        }
    }, [initStore, variable, dataShape, borderCompatible, isDepthVol, rawYArray, xArray, fillValue, mainTextures]);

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

    const borderSurface = useMemo(
        () => resolveVolumeBorderSurface(volumeBorderPlacement, verticalDomain.defaultBorderSurface),
        [volumeBorderPlacement, verticalDomain.defaultBorderSurface]
    );
    const isTimeVol = plotType === 'volume' && !isDepthVol;
    const isBottomPlane =
        (isDepthVol && borderSurface === 'bottom') ||
        (isTimeVol && volumeBorderPlacement === 'bottom');
    const isDefaultBorderColor = (borderColor ?? '').trim().toLowerCase() === '#333333';
    const bottomCoastColor =
        isBottomPlane && isDefaultBorderColor ? (isLightTheme ? '#1e293b' : '#cbd5e1') : undefined;
    const bottomCountryColor =
        isBottomPlane && isDefaultBorderColor ? (isLightTheme ? '#475569' : '#94a3b8') : undefined;
    const riverColor = isBottomPlane && !isLightTheme ? '#60a5fa' : '#4a8db8';

    useFrame(({ camera }) => {
        if (spherize) return;
        if (Math.abs(camera.rotation.z) > Math.PI / 2) {
            setSwapSides(true);
        } else if (swapSides) {
            setSwapSides(false);
        }
    });

    useEffect(() => {
        let alive = true;
        if (showBorders) {
            if (!worldFeatures) {
                loadGeoJsonLayer('./world_land_borders_chn.json').then((f) => { if (alive) setWorldFeatures(f); }).catch(() => {});
            }
            if (!tenDashFeatures) {
                loadGeoJsonLayer('./china_ten_dash_line.json').then((f) => { if (alive) setTenDashFeatures(f); }).catch(() => {});
            }
        }
        return () => { alive = false; };
    }, [showBorders, worldFeatures, tenDashFeatures]);

    useEffect(() => {
        let alive = true;
        if (showCoastlines && !coastFeatures) {
            loadGeoJsonLayer('./ne_50m_coastline.json').then((f) => { if (alive) setCoastFeatures(f); }).catch(() => {});
        }
        return () => { alive = false; };
    }, [showCoastlines, coastFeatures]);

    useEffect(() => {
        let alive = true;
        if (showLakes && !lakeFeatures) {
            loadGeoJsonLayer('./ne_50m_lakes.json').then((f) => { if (alive) setLakeFeatures(f); }).catch(() => {});
        }
        return () => { alive = false; };
    }, [showLakes, lakeFeatures]);

    useEffect(() => {
        let alive = true;
        if (showRivers && !riverFeatures) {
            loadGeoJsonLayer('./ne_50m_rivers.json').then((f) => { if (alive) setRiverFeatures(f); }).catch(() => {});
        }
        return () => { alive = false; };
    }, [showRivers, riverFeatures]);

    const isPC = plotType == 'point-cloud';
    const isFlatMap = plotType == 'flat';
    const timeRatio = isPC ? dataShape[0] / dataShape[2] : Math.max(dataShape[0] / dataShape[2], 2);
    const depthRatio = shape && shape.x > 0 ? (dataShape[0] / dataShape[2]) * timeScale : 1;
    const globalScale = isPC ? dataShape[2] / 500 : 1;
    const depthScale = isPC ? depthRatio : (shape && shape.z > 0 ? shape.z / 2 : timeRatio / 2);
    const aspectRatio = shape && shape.y > 0 ? shape.x / shape.y : 1;
    if (!borderCompatible) return null;

    const layerVisible = !analysisMode || !axis;
    const hasAnyGeoLayer = Boolean(
        (showCoastlines && coastFeatures) ||
        (showBorders && worldFeatures) ||
        (showLakes && lakeFeatures) ||
        (showRivers && riverFeatures)
    );
    const depthVolZ = computeVolumeDepthBorderZ({
        borderSurface,
        flipVerticalZ: verticalDomain.flipVerticalZ,
        zRange,
        depthScale,
    });
    const timeVolZ =
        volumeBorderPlacement === 'top'
            ? zRange[1] * depthScale + 0.004
            : volumeBorderPlacement === 'bottom'
              ? zRange[0] * depthScale - 0.004
              : swapSides
                ? zRange[0] * depthScale - 0.004
                : zRange[1] * depthScale + 0.004;

    return (
        <group
            rotation={[isDepthVol ? -Math.PI / 2 : rotateFlat ? -Math.PI / 2 : 0, 0, 0]}
            scale={[globalScale, globalScale * (spherize ? 1 : 2 / aspectRatio), globalScale]}
        >
            <group
                visible={layerVisible}
                position={
                    spherize || isFlatMap
                        ? [0, 0, isFlatMap ? 0.001 : 0]
                        : [
                              0,
                              0,
                              isDepthVol ? depthVolZ : timeVolZ,
                          ]
                }
            >
                {isBottomPlane && hasAnyGeoLayer && (
                    <BottomGroundPlate
                        xRange={xRange}
                        yRange={yRange}
                        isLightTheme={isLightTheme}
                    />
                )}
                {showLakes && lakeFeatures && <LakePolygons features={lakeFeatures} />}
                {showRivers && riverFeatures && (
                    <Borders features={riverFeatures} radius={1.001} zOffset={0.0005} colorHex={riverColor} />
                )}
                {showCoastlines && coastFeatures && (
                    <Borders features={coastFeatures} radius={1.0012} colorHex={bottomCoastColor} />
                )}
                {showBorders && worldFeatures && (
                    <Borders features={worldFeatures} radius={1.0015} zOffset={0.0004} colorHex={bottomCountryColor} />
                )}
                {showBorders && tenDashFeatures && (
                    <Borders features={tenDashFeatures} radius={1.0015} zOffset={0.0004} colorHex={bottomCountryColor} />
                )}
            </group>
        </group>
    );
};

export { CountryBorders };
