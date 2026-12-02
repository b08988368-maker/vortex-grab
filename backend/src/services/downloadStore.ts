import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../config.js';
/**
 * Persisted items must NEVER contain raw cookie headers. `downloads.json` is
 * a plain file on disk (and gets shared in bug reports / backups), so the
 * cookie header is stripped on the way out while the live in-memory item
 * keeps it for the next request.
 */
function stripCookiesForDisk(items) {
    return items.map((item) => {
        if (!item || typeof item !== 'object')
            return item;
        const headers = item.headers;
        if (!headers || typeof headers.cookie !== 'string')
            return item;
        const { cookie: _cookie, ...safeHeaders } = headers;
        void _cookie;
        return { ...item, headers: safeHeaders };
    });
}
export class DownloadStore {
    filePath;
    saveTimer = null;
    pendingItems = null;
    constructor(filePath = CONFIG.paths.downloadsStateFile) {
        this.filePath = filePath;
    }
    /**
     * Load persisted items; normalize interrupted downloads to 'paused'
     * so they never appear falsely active after a restart.
     */
    load() {
        try {
            if (!fs.existsSync(this.filePath))
                return [];
            const raw = fs.readFileSync(this.filePath, 'utf8');
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed))
                return [];
            const items = [];
            for (const rawItem of parsed) {
                const item = rawItem;
                if (!item || typeof item.id !== 'string')
                    continue;
                if (item.status === 'downloading' ||
                    item.status === 'merging' ||
                    item.status === 'queued' ||
                    item.status === 'fetching_meta') {
                    item.status = 'paused';
                    item.speedBytesPerSec = 0;
                    item.uploadSpeedBps = 0;
                    item.etaSeconds = null;
                }
                items.push(item);
            }
            return items;
        }
        catch {
            return [];
        }
    }
    /**
     * Atomic write: write to .tmp then rename over the real file.
     */
    saveImmediate(items) {
        const dir = path.dirname(this.filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        const tmp = `${this.filePath}.tmp`;
        // Cookies never hit disk (referer/userAgent are preserved).
        const serialized = JSON.stringify(stripCookiesForDisk(items), null, 2);
        try {
            fs.writeFileSync(tmp, serialized, 'utf8');
            fs.renameSync(tmp, this.filePath);
        }
        catch (err) {
            // Best effort: try direct write if rename failed (file lock etc.)
            try {
                if (fs.existsSync(tmp))
                    fs.unlinkSync(tmp);
                fs.writeFileSync(this.filePath, serialized, 'utf8');
            }
            catch {
                console.error('[downloadStore] failed to persist state:', err);
            }
        }
    }
    /**
     * Debounced (2500ms) save for frequent progress ticks. Progress is
     * recovered from aria2 on restart anyway, so writing the full list every
     * 800ms was pure I/O churn.
     */
    scheduleSave(items) {
        this.pendingItems = items;
        if (this.saveTimer)
            return;
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            const pending = this.pendingItems;
            this.pendingItems = null;
            if (pending)
                this.saveImmediate(pending);
        }, 2500);
        // Do not keep the Node event loop alive just for a pending save.
        this.saveTimer.unref?.();
    }
    /**
     * Flush any pending debounced save (used on shutdown).
     */
    flush() {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        const pending = this.pendingItems;
        this.pendingItems = null;
        if (pending)
            this.saveImmediate(pending);
    }
}
export const downloadStore = new DownloadStore();
