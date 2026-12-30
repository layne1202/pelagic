import { create } from "zustand";
import MemoryLRU from "../lib/MemoryLRU";

const MB = 1024 * 1024;

export function pickDefaultCacheBytes(memGBOverride?: number): number {
  if (typeof window === "undefined" && memGBOverride === undefined) return 512 * MB;
  const memGB =
    memGBOverride !== undefined
      ? memGBOverride
      : Number((window as any).browzarrDesktop?.totalMemGB) || Number((navigator as any).deviceMemory) || 0;
  // Lean hot-frame L1 RAM ceiling for decoded Float16 chunks (2 B/elem):
  // Local NVMe/SSD Disk L2 Cache persists 20-50 GB of zero-decompression float32 slabs across
  // sessions (20-40 ms NVMe reads), so Electron L1 only needs a crisp hot ring around the playhead
  // instead of holding 5-6 GB in RAM.
  if (memGB >= 30) return 1536 * MB;
  if (memGB >= 15.5) return 1280 * MB;
  if (memGB >= 11.5) return 768 * MB;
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
