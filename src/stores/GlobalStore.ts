"use client";
import { create, type StoreApi, type UseBoundStore } from 'zustand'
import * as THREE from 'three';

const DEFAULT_STORE = '';

interface Coord {
    name: string; 
    loc: number;  
    units: string;
  }
  export interface DimCoords {
    first: Coord;
    second: Coord;
    plot: Pick<Coord, "units">; // Only units
  }

  export interface Gear1ActivePlane {
    key: string;
    data: Float32Array;
    ny: number;
    nx: number;
    zIndex: number;
  }

type StoreState = {
  dataShape: number[];
  activeIndices: number[];
  shape: THREE.Vector3;
  valueScales: { maxVal: number; minVal: number }[];
  units: string[];
  remapTexture: THREE.DataTexture | undefined;
  remapBorders: THREE.DataTexture | undefined;
  timeSeries: Record<string, Record<string, any>>;
  strides: number[];
  metadata: Record<string, any> | null;
  zMeta: object[] | undefined;
  dimArrays: number[][];
  dimNames: string[];
  dimUnits: string[];
  dimCoords: Record<string, DimCoords>;
  axisDimArrays: number[][];
  axisDimNames: string[];
  axisDimUnits: string[];
  plotDim: number;
  flipY:boolean;
  initStore:string;
  storeFromURL: boolean;
  variable: string | undefined;
  variable2: string | undefined;
  variables: string[];
  bivariate: boolean;
  shareScale: boolean;
  openVariables: boolean;
  plotOn: boolean;
  isFlat: boolean;
  status: string | null;
  progress: number;
  DPR: number,
  scalingFactors: number[];
  is4D: boolean;
  idx4D: number | null;
  titleDescription: { title: string | null; description: string | null };
  textureArrayDepths: number[];
  textureData: Uint8Array | Uint16Array;
  clampExtremes: boolean;
  useF16Textures: boolean;
  borderCompatible: boolean;
  detectedTime: { label: string; source: string; year: number; month: number; day: number; precision: string } | null;
  mainTextures: THREE.DataTexture[] | THREE.Data3DTexture[] | undefined;
  mapVersion: number;
  dataVersion: number;
  gear1ActivePlane: Gear1ActivePlane | null;
  volumeFastFrameActive: boolean;
  isWebGPU: boolean;

  
  // setters
  setDataShape: (dataShape: number[]) => void;
  setActiveIndices: (indices: number[]) => void;
  setShape: (shape: THREE.Vector3) => void;
  setValueScales: (valueScales: { maxVal: number; minVal: number }[]) => void;
  setUnits: (units: string[]) => void;
  setRemapTexture: (remapTexture: THREE.DataTexture | undefined) => void;
  setRemapBorders: (remapBorders: THREE.DataTexture | undefined) => void;
  setTimeSeries: (timeSeries: Record<string, Record<string, any>>) => void;
  updateTimeSeries: (newEntries: Record<string, Record<string, any>>) => void;
  setStrides: (strides: number[]) => void;
  setMetadata: (metadata: object | null) => void;
  setZMeta: (zMeta: object[]) => void;
  setDimArrays: (dimArrays: number[][]) => void;
  setDimNames: (dimNames: string[]) => void;
  setDimUnits: (dimUnits: string[]) => void;
  setDimCoords: (dimCoords?: Record<string, DimCoords>) => void;
  updateDimCoords: (newDims: Record<string, DimCoords>) => void;
  setAxisDimArrays: (axisDimArrays: number[][]) => void;
  setAxisDimNames: (axisDimNames: string[]) => void;
  setAxisDimUnits: (axisDimUnits: string[]) => void;
  setPlotDim: (plotDim: number) => void;
  setFlipY: (flipY:boolean) => void;
  setInitStore: (initStore:string) => void;
  setStoreFromURL: (storeFromURL: boolean) => void;
  setVariable: (variable: string) => void;
  setVariable2: (variable2: string | undefined) => void;
  setVariables: (variables: string[]) => void;
  setBivariate: (bivariate: boolean) => void,
  setOpenVariables: (openVariables: boolean) => void;
  setPlotOn: (plotOn: boolean) => void;
  setIsFlat: (isFlat: boolean) => void;
  setProgress: (progress: number) => void;
  setStatus: (status: string | null) => void;
  setIs4D: (is4D: boolean) => void;
  setIdx4D: (idx4D: number | null) => void;
  setTitleDescription: (titleDescription: { title: string | null; description: string | null }) => void;
  setTextureArrayDepths: (textureArrayResolution: number[] ) => void;
  setTextureData: (textureData: Uint8Array | Uint16Array ) => void;
  setDPR: (DPR: number) => void;
  setScalingFactors: (scalingFactors: number[]) => void;
  setClampExtremes: (clampExtremes: boolean) => void;
  setUseF16Textures: (useF16Textures: boolean) => void;
  setMainTextures: (mainTextures: THREE.DataTexture[] | THREE.Data3DTexture[] | undefined) => void;
  bumpMapVersion: () => void;
  bumpDataVersion: () => void;
  setGear1ActivePlane: (plane: Gear1ActivePlane | null) => void;
  setVolumeFastFrameActive: (active: boolean) => void;
  setIsWebGPU: (isWebGPU: boolean) => void;
  transferFunc: (x: number) => number;
};

function deferDisposeTexture(tex: THREE.Texture | undefined) {
  if (!tex) return;
  const disposeSafely = () => {
    try {
      tex.dispose();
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

const createStore = () => create<StoreState>((set, get) => ({
  dataShape: [1, 1, 1],
  activeIndices: [],
  shape: new THREE.Vector3(2, 2, 2),
  valueScales: [{ maxVal: 1, minVal: -1 }],
  units: [],
  remapTexture: undefined,
  remapBorders: undefined,
  timeSeries: {},
  strides: [10368,144,1],
  metadata: null,
  zMeta: undefined,
  dimArrays: [[0], [0], [0]],
  dimNames: ["Default"],
  dimUnits: ["Default"],
  axisDimArrays: [[0], [0], [0]],
  axisDimNames: ["Default"],
  axisDimUnits: ["Default"],
  dimCoords: {},
  plotDim: 0,
  flipY: false,
  initStore: DEFAULT_STORE,
  storeFromURL: false,
  variable: undefined,
  variable2: undefined,
  variables: [],
  bivariate: false,
  shareScale: false,
  openVariables: false,
  plotOn: false,
  isFlat: false,
  progress: 0,
  status: null,
  is4D: false,
  idx4D: null,
  titleDescription: { title: null, description: null },
  textureArrayDepths: [1,1,1], 
  textureData: new Uint8Array(1),
  DPR: 1,
  scalingFactors: [],
  clampExtremes: false,
  useF16Textures: false,
  borderCompatible: true,
  detectedTime: null,
  mainTextures: undefined,
  mapVersion: 0,
  dataVersion: 0,
  gear1ActivePlane: null,
  volumeFastFrameActive: false,
  isWebGPU: true,

  // setters
  setDataShape: (dataShape) => set({ dataShape }),
  setActiveIndices: (indices) => set({ activeIndices: indices }),
  setShape: (shape) => set({ shape }),
  setValueScales: (valueScales) => set({ valueScales }),
  setUnits: (units) => set({ units }),
  setRemapTexture: (remapTexture) => {
    const prev = get().remapTexture;
    set({ remapTexture });
    if (prev && prev !== remapTexture) {
      deferDisposeTexture(prev);
    }
  },
  setRemapBorders: (remapBorders) => {
    const prev = get().remapBorders;
    set({ remapBorders });
    if (prev && prev !== remapBorders) {
      deferDisposeTexture(prev);
    }
  },
  setTimeSeries: (timeSeries) => set({ timeSeries }),
  updateTimeSeries: (newEntries) => {
    const prev = get().timeSeries;
    const ordered: [string, Record<string, any>][] = [...Object.entries(newEntries)];
    for (const [k, v] of Object.entries(prev)) {
      if (!Object.prototype.hasOwnProperty.call(newEntries, k)) {
        ordered.push([k, v]);
      }
    }
    set({ timeSeries: Object.fromEntries(ordered.slice(0, 10)) });
  },
  setStrides: (strides) => set({ strides }),
  setStatus: (status) => set({ status }),
  setMetadata: (metadata) => set({ metadata }),
  setZMeta: (zMeta) => set({ zMeta }),
  setDimArrays: (dimArrays) => set({ dimArrays }),
  setDimNames: (dimNames) => set({ dimNames }),
  setDimUnits: (dimUnits) => set({ dimUnits }),
  setDimCoords: (dimCoords) => set({ dimCoords }),
  updateDimCoords: (newDims) => {
    const prev = get().dimCoords;
    const ordered: [string, DimCoords][] = [...Object.entries(newDims)];
    for (const [k, v] of Object.entries(prev)) {
      if (!Object.prototype.hasOwnProperty.call(newDims, k)) {
        ordered.push([k, v]);
      }
    }
    set({ dimCoords: Object.fromEntries(ordered.slice(0, 10)) });
  },
  setAxisDimArrays: (axisDimArrays) => set({ axisDimArrays }),
  setAxisDimNames: (axisDimNames) => set({ axisDimNames }),
  setAxisDimUnits: (axisDimUnits) => set({ axisDimUnits }),
  setPlotDim: (plotDim) => set({ plotDim }),
  setFlipY: (flipY) => set({ flipY }),
  setInitStore: (initStore) => set({ initStore }),
  setStoreFromURL: (storeFromURL) => set({ storeFromURL }),
  setVariable: (variable) => set({ variable }),
  setVariable2: (variable2) => set({ variable2 }),
  setVariables: (variables) => set({ variables }),
  setOpenVariables: (openVariables) => set({ openVariables }),
  setBivariate: (bivariate) => set({ bivariate }),
  setPlotOn: (plotOn) => set({ plotOn }),
  setIsFlat: (isFlat) => set({ isFlat }),
  setProgress: (progress) => set({ progress }),
  setIs4D: (is4D) => set({ is4D }),
  setIdx4D: (idx4D) => set({ idx4D }),
  setTitleDescription: (titleDescription) => set({ titleDescription }),
  setTextureArrayDepths: (textureArrayDepths) => set({ textureArrayDepths }),
  setTextureData: (textureData) => set({ textureData }),
  setDPR: (DPR) => set({ DPR }),
  setScalingFactors: (scalingFactors) => set({ scalingFactors }),
  setClampExtremes: (clampExtremes) => set({ clampExtremes }),
  setUseF16Textures: (useF16Textures) => set({ useF16Textures }),
  setMainTextures: (mainTextures) => {
    const prev = get().mainTextures;
    set({ mainTextures });
    if (prev && prev !== mainTextures) {
      const nextSet = new Set<THREE.Texture>(mainTextures ?? []);
      for (const tex of prev) {
        if (tex && !nextSet.has(tex)) {
          deferDisposeTexture(tex);
        }
      }
    }
  },
  bumpMapVersion: () => set((s) => ({ mapVersion: s.mapVersion + 1 })),
  bumpDataVersion: () => set((s) => ({ dataVersion: s.dataVersion + 1 })),
  setGear1ActivePlane: (gear1ActivePlane) => set({ gear1ActivePlane }),
  setVolumeFastFrameActive: (volumeFastFrameActive) => set({ volumeFastFrameActive }),
  setIsWebGPU: (isWebGPU) => set({ isWebGPU }),
  transferFunc: (x: number) => x
}));

declare global {
  var __appStore: UseBoundStore<StoreApi<StoreState>> | undefined
}

// Supposedly this makes it a global that cannot be duplicated by Next into different code chunks
export const useGlobalStore =
  globalThis.__appStore ?? (globalThis.__appStore = createStore())