import { useMemo } from "react";
import { usePlotStore } from "@/stores/PlotStore";
import { useShallow } from "zustand/shallow";
import { useGlobalStore } from "@/stores/GlobalStore";
import { deg2rad } from "@/lib/helpers";

export const useCoordBounds = () => {
    const { flipY, borderCompatible } = useGlobalStore(useShallow(s => ({
        flipY: s.flipY, borderCompatible: s.borderCompatible
    })));
    const {
        lon0, lon1, lat0, lat1, lonResolution, latResolution,
        focusLon0, focusLon1, focusLat0, focusLat1,
    } = usePlotStore(useShallow(s => ({
        lon0: s.lonExtent[0],
        lon1: s.lonExtent[1],
        lat0: s.latExtent[0],
        lat1: s.latExtent[1],
        lonResolution: s.lonResolution,
        latResolution: s.latResolution,
        focusLon0: s.geoFocusExtent.lon ? s.geoFocusExtent.lon[0] : null,
        focusLon1: s.geoFocusExtent.lon ? s.geoFocusExtent.lon[1] : null,
        focusLat0: s.geoFocusExtent.lat ? s.geoFocusExtent.lat[0] : null,
        focusLat1: s.geoFocusExtent.lat ? s.geoFocusExtent.lat[1] : null,
    })));
    return useMemo(() => {
        // Physical data UV bounds (kept strictly independent of visual geoFocusExtent so focusing
        // a geographic region on the Sphere never squashes global data into the focus box).
        if (!borderCompatible) {
            return {
                lonBounds: [deg2rad(-180), deg2rad(180)],
                latBounds: [deg2rad(-90), deg2rad(90)],
                focusActive: false,
                focusLonBounds: [deg2rad(-180), 2 * Math.PI],
                focusLatBounds: [deg2rad(-90), deg2rad(90)],
            };
        }
        const newLatStep = latResolution / 2;
        const newLonStep = lonResolution / 2;
        const lonBounds = [deg2rad(lon0 - newLonStep), deg2rad(lon1 + newLonStep)];
        const latLo = deg2rad(lat0 - newLatStep);
        const latHi = deg2rad(lat1 + newLatStep);
        const latBounds = flipY ? [latHi, latLo] : [latLo, latHi];

        const hasFocusLon =
            focusLon0 !== null && focusLon1 !== null &&
            Number.isFinite(focusLon0) && Number.isFinite(focusLon1);
        const hasFocusLat =
            focusLat0 !== null && focusLat1 !== null &&
            Number.isFinite(focusLat0) && Number.isFinite(focusLat1);
        const focusActive = hasFocusLon || hasFocusLat;

        // Encode longitude focus as [startRad, positiveSpanRad] so normal, 0..360, and antimeridian-crossing
        // focus boxes clip accurately via modular arc comparison in sphere.ts.
        let focusLonStart = deg2rad(-180);
        let focusLonSpan = 2 * Math.PI;
        if (hasFocusLon) {
            const rawDiff = (focusLon1 as number) - (focusLon0 as number);
            if (rawDiff >= 359.5) {
                focusLonStart = deg2rad(-180);
                focusLonSpan = 2 * Math.PI;
            } else {
                focusLonStart = deg2rad(focusLon0 as number);
                const spanDeg = rawDiff > 0 && rawDiff < 360 ? rawDiff : (((rawDiff % 360) + 360) % 360);
                focusLonSpan = deg2rad(spanDeg);
            }
        }
        const focusLatMin = hasFocusLat ? deg2rad(Math.min(focusLat0 as number, focusLat1 as number)) : deg2rad(-90);
        const focusLatMax = hasFocusLat ? deg2rad(Math.max(focusLat0 as number, focusLat1 as number)) : deg2rad(90);

        return {
            lonBounds,
            latBounds,
            focusActive,
            focusLonBounds: [focusLonStart, focusLonSpan],
            focusLatBounds: [focusLatMin, focusLatMax],
        };
    }, [
        borderCompatible, lon0, lon1, lat0, lat1, lonResolution, latResolution, flipY,
        focusLon0, focusLon1, focusLat0, focusLat1,
    ]);
};
