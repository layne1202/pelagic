import { create } from 'zustand'
import * as THREE from 'three';
import { GetColorMapTexture } from "@/gpu/textures";

type StoreState = {
    colormapName: string;
    colormap: THREE.DataTexture;
    flipColormap: boolean;
    discreteLevels: number;
    extendArrows: boolean;
    bottomLeft: string;
    topLeft: string;
    bottomRight: string;
    resolution: number;
    mixMode: number;
    bivariateSelection: number; // This is which variable to send to colormap when bivariate and wanna see just one value

    setColormap: (colormap: THREE.DataTexture) => void;
    setColormapName: (colormapName: string) => void;
    setFlipColormap: (flipColormap: boolean) => void;
    setDiscreteLevels: (levels: number) => void;
    setExtendArrows: (extend: boolean) => void;
    setBottomLeft: (color: string) => void;
    setTopLeft: (color: string) => void;
    setBottomRight: (color: string) => void;
    setResolution: (resolution: number) => void;
    setMixMode: (mixMode: number) => void;
    setBivariateSelection: (selection: number) => void;
    initializeColormap: () => void;
}

function deferDisposeColormap(prev: THREE.DataTexture | undefined, next: THREE.DataTexture | undefined) {
    if (!prev || prev === next) return;
    const disposeSafely = () => {
        try {
            prev.dispose();
        } catch {
            // Ignore already-disposed textures
        }
    };
    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
            requestAnimationFrame(disposeSafely);
        });
    } else {
        setTimeout(disposeSafely, 50);
    }
}

export const useColormapStore = create<StoreState>((set, get) => ({
    colormapName: "Spectral",
    colormap: GetColorMapTexture(),
    flipColormap: false,
    discreteLevels: 0,
    extendArrows: false,
    bottomLeft: "#ffffff",
    topLeft: "#2a9d8f",
    bottomRight: "#e63946",
    resolution: 10,
    mixMode: 2,
    bivariateSelection: 0,

    setColormap: (colormap) => {
        const prev = get().colormap;
        set({ colormap });
        deferDisposeColormap(prev, colormap);
    },
    setColormapName: (colormapName) => {
        const prev = get().colormap;
        const tex = GetColorMapTexture(null, colormapName, 1, '#000000', 0, get().flipColormap, get().discreteLevels);
        set({ colormapName, colormap: tex });
        deferDisposeColormap(prev, tex);
    },
    setFlipColormap: (flipColormap) => {
        const palette = get().colormapName;
        const prev = get().colormap;
        const tex = GetColorMapTexture(null, palette, 1, '#000000', 0, flipColormap, get().discreteLevels);
        set({ flipColormap, colormap: tex });
        deferDisposeColormap(prev, tex);
    },
    setDiscreteLevels: (discreteLevels) => {
        const palette = get().colormapName;
        const prev = get().colormap;
        const tex = GetColorMapTexture(null, palette, 1, '#000000', 0, get().flipColormap, discreteLevels);
        set({ discreteLevels, colormap: tex, extendArrows: discreteLevels > 0 ? true : get().extendArrows });
        deferDisposeColormap(prev, tex);
    },
    setExtendArrows: (extendArrows) => set({ extendArrows }),
    setBottomLeft: (bottomLeft) => set({ bottomLeft }),
    setTopLeft: (topLeft) => set({ topLeft }),
    setBottomRight: (bottomRight) => set({ bottomRight }),
    setResolution: (resolution) => set({ resolution }),
    setMixMode: (mixMode) => set({ mixMode }),
    setBivariateSelection: (bivariateSelection) => set({ bivariateSelection }),
    initializeColormap: () => {
        const prev = get().colormap;
        const tex = GetColorMapTexture(
            null,
            get().colormapName,
            1,
            '#000000',
            0,
            get().flipColormap,
            get().discreteLevels,
        );
        set({ colormap: tex });
        deferDisposeColormap(prev, tex);
    }
}))