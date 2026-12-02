/**
 * LRU + TTL cache with in-flight request de-duplication.
 */
export class GrabCache {
    maxEntries;
    ttlMs;
    cache = new Map();
    inFlight = new Map();
    constructor(maxEntries = 100, ttlMs = 10 * 60 * 1000) {
        this.maxEntries = maxEntries;
        this.ttlMs = ttlMs;
    }
    /**
     * Cache key for a (url, referer) pair.
     *
     * The extension's background prefetch sends `{ url }` (no referer) while a
     * user click sends `{ url, referer: url }`. Both describe the SAME request,
     * so a self-referer is normalized to '' - otherwise every click missed the
     * prefetched entry and spawned a second yt-dlp.exe run (the "slow quality
     * list" report). Trailing slashes are ignored for the same reason.
     */
    makeKey(url, referer) {
        const cleanUrl = (url ?? '').trim();
        const cleanReferer = (referer ?? '').trim();
        const sameAsSelf = cleanReferer.length === 0 ||
            cleanReferer === cleanUrl ||
            cleanReferer.replace(/\/+$/, '') === cleanUrl.replace(/\/+$/, '');
        return `${cleanUrl}::${sameAsSelf ? '' : cleanReferer}`;
    }
    get(key) {
        const entry = this.cache.get(key);
        if (!entry)
            return null;
        if (entry.expiresAt <= Date.now()) {
            this.cache.delete(key);
            return null;
        }
        // Refresh LRU position: delete + re-insert to move to the end.
        this.cache.delete(key);
        this.cache.set(key, entry);
        return entry.value;
    }
    set(key, value) {
        if (this.cache.has(key)) {
            this.cache.delete(key);
        }
        else if (this.cache.size >= this.maxEntries) {
            // Evict the oldest (first) inserted entry.
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined)
                this.cache.delete(oldestKey);
        }
        this.cache.set(key, { value, expiresAt: Date.now() + this.ttlMs });
    }
    async getOrLoad(key, loader, bypassCache = false) {
        if (!bypassCache) {
            const hit = this.get(key);
            if (hit)
                return { result: hit, cached: true };
        }
        const existing = this.inFlight.get(key);
        if (existing) {
            const result = await existing;
            return { result, cached: false };
        }
        const promise = (async () => {
            try {
                const result = await loader();
                this.set(key, result);
                return result;
            }
            finally {
                this.inFlight.delete(key);
            }
        })();
        this.inFlight.set(key, promise);
        const result = await promise;
        return { result, cached: false };
    }
    clear() {
        this.cache.clear();
    }
    size() {
        return this.cache.size;
    }
}
export const grabCache = new GrabCache();
