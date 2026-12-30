// Made by Gemini

type SizeCalculator<T> = (value: T) => number;

function defaultSizeCalculator<T>(value: T): number {
    if (value instanceof ArrayBuffer) {
        return value.byteLength;
    }
    if (ArrayBuffer.isView(value)) {
        return value.byteLength;
    }
    if (typeof value === 'object' && value !== null && 'data' in value) {
        const data = (value as any).data;
        if (ArrayBuffer.isView(data)) {
            return data.byteLength;
        }
    }
    // Fallback: use JSON.stringify
    try {
        return JSON.stringify(value).length;
    } catch {
        return 0;
    }
}

interface MemoryLRUOptions<T> {
    maxSize: number;
    sizeCalculator?: SizeCalculator<T>;
}

export class MemoryLRU<K, V> {
    private cache = new Map<K, V>();
    public totalSize = 0;
    private maxSize: number;
    private readonly sizeCalculator: SizeCalculator<V>;
    private sizes = new Map<K, number>();
    private pinned = new Set<K>();

    constructor(options: MemoryLRUOptions<V>) {
        this.maxSize = options.maxSize;
        this.sizeCalculator = options.sizeCalculator ?? defaultSizeCalculator;
    }

    private evictIfNeeded(protectedKey?: K): void {
        if (this.totalSize <= this.maxSize || this.cache.size === 0) return;
        for (const candidate of this.cache.keys()) {
            if (this.totalSize <= this.maxSize) break;
            if (protectedKey !== undefined && candidate === protectedKey) continue;
            if (this.pinned.has(candidate)) continue;
            const candidateSize = this.sizes.get(candidate) ?? 0;
            this.cache.delete(candidate);
            this.sizes.delete(candidate);
            this.totalSize -= candidateSize;
        }
    }

    pin(key: K): void {
        this.pinned.add(key);
    }

    unpin(key: K): void {
        if (this.pinned.delete(key)) {
            this.evictIfNeeded();
        }
    }

    isPinned(key: K): boolean {
        return this.pinned.has(key);
    }

    setPinnedKeys(keys: Iterable<K>): void {
        this.pinned = new Set(keys);
        this.evictIfNeeded();
    }

    get(key: K): V | undefined {
        const val = this.cache.get(key);
        if (val === undefined && !this.cache.has(key)) return undefined;
        // O(1) LRU bump using Map insertion order
        this.cache.delete(key);
        this.cache.set(key, val as V);
        return val;
    }

    /** Non-mutating lookup that inspects a cached value without changing LRU recency order. */
    peek(key: K): V | undefined {
        return this.cache.get(key);
    }

    set(key: K, value: V): void {
        const valueSize = this.sizeCalculator(value);

        if (this.cache.has(key)) {
            this.totalSize -= this.sizes.get(key) ?? 0;
            this.cache.delete(key);
        }

        this.cache.set(key, value);
        this.sizes.set(key, valueSize);
        this.totalSize += valueSize;

        // Evict least recently used unpinned entries until under maxSize,
        // NEVER evicting pinned keys or the just-inserted key itself.
        this.evictIfNeeded(key);
    }

    resize(newSize: number): void {
        if (newSize < 0) {
            throw new Error("Cache size cannot be negative.");
        }
        this.maxSize = newSize;
        this.evictIfNeeded();
    }

    has(key: K): boolean {
        return this.cache.has(key);
    }

    delete(key: K): boolean {
        if (!this.cache.has(key)) return false;
        this.totalSize -= this.sizes.get(key) ?? 0;
        this.cache.delete(key);
        this.sizes.delete(key);
        return true;
    }

    clear(): void {
        this.cache.clear();
        this.sizes.clear();
        this.pinned.clear();
        this.totalSize = 0;
    }

    get size(): number {
        return this.cache.size;
    }

    get volume(): number {
        return this.totalSize;
    }

    keys(): IterableIterator<K> {
        return this.cache.keys();
    }

    values(): IterableIterator<V> {
        return this.cache.values();
    }

    entries(): IterableIterator<[K, V]> {
        return this.cache.entries();
    }
}

export default MemoryLRU;