import { create } from "zustand";
import MemoryLRU from "../lib/MemoryLRU";

const MB = 1024 * 1024;

export function pickDefaultCacheBytes(memGBOverride?: number): number {
  if (typeof window === "undefined" && memGBOverride === undefined) return 512 * MB;
  const memGB =
    memGBOverride !== undefined
      ? memGBOverride
      : Number((window as any).browzarrDesktop?.totalMemGB) || Number((navigator as any).deviceMemory) || 0;
  // Adaptive RAM-safe ceiling for decoded Float16 chunks (2 B/elem, half of Python Float32):
  // - >=48 GB workstation: 6 GB (~38 frames of 138 MB GLOBAL_DO)
  // - >=30 GB workstation: 4.75 GB (~31 frames of 138 MB GLOBAL_DO -> 30-month series fits 100% with zero eviction!)
  // - >=23.5 GB desktop:   3.5 GB (~22 frames)
  // - >=15.5 GB desktop:   2.5 GB (~16 frames)
  // - 11.5..15.5 GB:       1.25 GB
  // - <11.5 GB / web:      512 MB (prevents paging/OOM alongside backend slice cache & WebGPU)
  if (memGB >= 48) return 6144 * MB;
  if (memGB >= 30) return 4864 * MB;
  if (memGB >= 23.5) return 3584 * MB;
  if (memGB >= 15.5) return 2560 * MB;
  if (memGB >= 11.5) return 1280 * MB;
  return 512 * MB;
}

type CacheState = {
  cache: MemoryLRU<string, any>;
  maxSize: number;
  clearCache: () => void;
  setMaxSize: (maxSize: number) => void;
};

const initialBytes = pickDefaultCacheBytes();
const memoryModule = new MemoryLRU({ maxSize: initialBytes });

export const useCacheStore = create<CacheState>((set, get) => ({
  cache: memoryModule as MemoryLRU<string, any>,
  maxSize: initialBytes,
  clearCache: () => {
    const { cache } = get();
    cache.clear();
  },
  setMaxSize: (maxSize) => {
    const { cache } = get();
    cache.resize(maxSize);
    set({ maxSize });
  },
}));
