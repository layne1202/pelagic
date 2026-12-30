import { useMemo } from "react";
import { usePlotStore } from "@/stores/PlotStore";
import { useShallow } from "zustand/shallow";
import { useGlobalStore } from "@/stores/GlobalStore";
import { deg2rad } from "@/lib/helpers";

export const useCoordBounds = () => {
    const { flipY, borderCompatible } = useGlobalStore(useShallow(s => ({
        flipY: s.flipY, borderCompatible: s.borderCompatible
    })));
    const { lon0, lon1, lat0, lat1, lonResolution, latResolution } = usePlotStore(useShallow(s => ({
        lon0: s.lonExtent[0],
        lon1: s.lonExtent[1],
        lat0: s.latExtent[0],
        lat1: s.latExtent[1],
        lonResolution: s.lonResolution,
        latResolution: s.latResolution,
    })));
    return useMemo(() => { // The bounds for the shader. It takes the middle point of the furthest coordinate and adds the distance to edge of pixel
        if (!borderCompatible) {
            return {
                lonBounds: [deg2rad(-180), deg2rad(180)],
                latBounds: [deg2rad(-90), deg2rad(90)],
            };
        }
        const newLatStep = latResolution / 2;
        const newLonStep = lonResolution / 2;
        const lonBounds = [deg2rad(lon0 - newLonStep), deg2rad(lon1 + newLonStep)];
        const latLo = deg2rad(lat0 - newLatStep);
        const latHi = deg2rad(lat1 + newLatStep);
        const latBounds = flipY ? [latHi, latLo] : [latLo, latHi];
        return { lonBounds, latBounds };
    }, [borderCompatible, lon0, lon1, lat0, lat1, lonResolution, latResolution, flipY]);
};
