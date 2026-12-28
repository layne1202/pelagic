import { useZarrStore } from "@/stores/ZarrStore";
import { useCacheStore } from "@/stores/CacheStore";
import { useGlobalStore } from "@/stores/GlobalStore";

export async function getNCDims(variable: string){
    const {ncModule} = useZarrStore.getState()
    const {cache} = useCacheStore.getState();
    const {initStore} = useGlobalStore.getState();
    const cacheName = `${initStore}_${variable}_meta`
    const meta = cache.has(cacheName)
        ? cache.get(cacheName)
        : await ncModule.getVariableInfo(variable);
    if (!cache.has(cacheName) && meta) {
        cache.set(cacheName, meta);
    }
    const dims = Array.isArray(meta?.dims) ? meta.dims : [];
    const zMeta = useGlobalStore.getState().zMeta as any[] | undefined;
    const dimNames: string[] = [];
    const dimUnits: (string | null)[] = [];
    const dimCalendars: (string | null)[] = [];
    const dimMeta: Record<string, { name: string; len?: number; id?: any; units: string | null; calendar: string | null }> = {};
    for (const dim of dims) {
        let cal: string | null =
            typeof dim?.calendar === "string" && dim.calendar.trim()
                ? dim.calendar.trim()
                : typeof dim?.attributes?.calendar === "string" && dim.attributes.calendar.trim()
                  ? dim.attributes.calendar.trim()
                  : null;
        if (!cal && Array.isArray(zMeta)) {
            const coordMeta = zMeta.find(
                (m) => m && (m.name === dim?.id || m.name === dim?.name)
            );
            const rawCal = coordMeta?.calendar ?? coordMeta?.attributes?.calendar;
            if (typeof rawCal === "string" && rawCal.trim()) {
                cal = rawCal.trim();
            }
        }
        dimNames.push(dim.name);
        dimUnits.push(dim?.units ?? null);
        dimCalendars.push(cal);
        if (dim?.name) {
            dimMeta[dim.name] = {
                name: dim.name,
                len: dim?.len,
                id: dim?.id,
                units: dim?.units ?? null,
                calendar: cal,
            };
        }
    }
    const dimArrays = await Promise.all(
        dims.map(async (dim: any) => {
            const dimLen = Number(dim?.len ?? 1);
            const dimCacheKey = `${initStore}_${dim.id ?? dim.name}_${dimLen}`;
            let dimArray = cache.get(dimCacheKey);
            if (!dimArray || dimArray.length !== dimLen) {
                dimArray = (dim.id !== null && dim.id !== undefined)
                    ? await ncModule.getVariableArray(dim.id)
                    : null;
                if (!dimArray || (dimArray.length === 1 && dimLen > 1)) {
                    // Dimension has no coordinate variable (e.g. N_LEVELS/N_PROF in profile files like GTSPP).
                    dimArray = Float32Array.from({ length: Math.max(1, dimLen) }, (_, i) => i);
                }
                cache.set(dimCacheKey, dimArray);
            }
            return dimArray;
        })
    );
    return {
        dimNames: dimNames.length ? dimNames : Array(meta?.shape?.length ?? 0).fill("Default"),
        dimArrays,
        dimUnits,
        dimCalendars,
        dimMeta,
    };
}

export async function getNCMetadata(thisVariable? : string){
    const {ncModule} = useZarrStore.getState();
    const {cache} = useCacheStore.getState();
    const {initStore, variable} = useGlobalStore.getState();
    const cacheName = `${initStore}_${thisVariable?? variable}_meta`
    const meta = await ncModule.getVariableInfo(thisVariable?? variable);
    cache.set(cacheName, meta);
    return meta
}

