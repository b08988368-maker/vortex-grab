import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { CONFIG } from '../config.js';
import { classifyUrl } from './urlClassifier.js';
import { aria2Manager } from './aria2Manager.js';
import { downloadStore } from './downloadStore.js';
import { settingsStore } from './settingsStore.js';
import { sanitizeFilename, killProcessTreeWindows } from '../utils/filename.js';
import { buildCookieArgs, buildFallbackCookieArgs, isCookieExtractionFailure, isYouTubeCookieBlockedUrl, withCookieHint, } from '../utils/cookies.js';
import type { DownloadItem } from '../types/download.js';
/** Split on CRLF/LF, built from char codes so escaping can never mangle it. */
const SPLIT_LINES_RE = new RegExp(String.fromCharCode(13) + '?' + String.fromCharCode(10));
/** Matches yt-dlp's "Requested format is not available" family of errors. */
function isFormatUnavailableError(line) {
    return /Requested format is not available|format.*not available/i.test(line);
}
/** Map a Content-Type to the most useful file extension. */
function extFromMime(mime) {
    if (!mime || mime.trim().length === 0)
        return null;
    const ct = mime.toLowerCase().split(';')[0].trim();
    const map = [
        ['video/mp4', 'mp4'],
        ['video/webm', 'webm'],
        ['video/x-matroska', 'mkv'],
        ['video/quicktime', 'mov'],
        ['video/x-msvideo', 'avi'],
        ['application/vnd.apple.mpegurl', 'm3u8'],
        ['application/x-mpegurl', 'm3u8'],
        ['audio/mpegurl', 'm3u8'],
        ['application/dash+xml', 'mpd'],
        ['audio/mpeg', 'mp3'],
        ['audio/mp4', 'm4a'],
        ['audio/x-m4a', 'm4a'],
        ['audio/flac', 'flac'],
        ['audio/wav', 'wav'],
        ['audio/ogg', 'ogg'],
        ['application/zip', 'zip'],
        ['application/x-zip-compressed', 'zip'],
        ['application/pdf', 'pdf'],
        ['application/x-bittorrent', 'torrent'],
        ['application/vnd.rar', 'rar'],
        ['application/x-rar-compressed', 'rar'],
        ['application/x-7z-compressed', '7z'],
    ];
    for (const [prefix, ext] of map) {
        if (ct === prefix || ct.startsWith(prefix))
            return ext;
    }
    return null;
}
const POLL_INTERVAL_MS = 500;
const YTDLP_PROGRESS_BROADCAST_MS = 400;
const AGGREGATE_BROADCAST_MS = 350;
function toNum(v) {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : 0;
}
const SIZE_UNITS = {
    B: 1,
    KIB: 1024,
    MIB: 1024 ** 2,
    GIB: 1024 ** 3,
    TIB: 1024 ** 4,
    KB: 1000,
    MB: 1000 ** 2,
    GB: 1000 ** 3,
    TB: 1000 ** 4,
};
/** Convert yt-dlp human sizes ("120.50MiB", "3.45MiB") into bytes. */
function parseHumanSize(value, unit) {
    const n = Number(value);
    if (!Number.isFinite(n))
        return null;
    const factor = SIZE_UNITS[unit.replace(/iB$/i, 'B').toUpperCase()] ?? SIZE_UNITS[unit.toUpperCase()];
    if (factor === undefined)
        return null;
    return n * factor;
}
function sourceTypeFor(engine, kind) {
    if (engine === 'ytdlp')
        return 'ytdlp';
    if (kind === 'torrent_magnet')
        return 'aria2_magnet';
    if (kind === 'torrent_file')
        return 'aria2_torrent';
    return 'aria2_http';
}
class DownloadManager {
    items = new Map<string, DownloadItem>();
    wss = null;
    pollTimer = null;
    activeProcesses = new Map();
    pausedIds = new Set();
    cancelledIds = new Set();
    lastYtdlpBroadcast = new Map();
    /** Live abort handles for HTTP fetch-fallback streams. */
    fetchAbortControllers = new Map();
    /** Item IDs already rescued by the HTTP fallback (one attempt per item). */
    httpFallbackAttempted = new Set();
    lastAggregateBroadcast = 0;
    aggregateTimer = null;
    /** Last stats-only frame, throttled independently of full snapshots. */
    lastStatsBroadcast = 0;
    statsTimer = null;
    // ------------------------------------------------------------------
    // WS integration
    // ------------------------------------------------------------------
    attachWebSocketServer(wss) {
        this.wss = wss;
    }
    broadcast(event, payload) {
        if (!this.wss)
            return;
        const message = JSON.stringify({ type: event, ...payload });
        for (const client of this.wss.clients) {
            if (client.readyState === WebSocket.OPEN) {
                try {
                    client.send(message);
                }
                catch {
                    /* ignore per-client send failures */
                }
            }
        }
    }
    /** Aggregate stats for the status bar / extension badge. */
    getStats() {
        let totalDownloadBps = 0;
        let totalUploadBps = 0;
        let activeCount = 0;
        let queuedCount = 0;
        for (const item of this.items.values()) {
            if (item.status === 'queued')
                queuedCount += 1;
            const isActive = item.status === 'downloading' || item.status === 'merging' || item.status === 'fetching_meta';
            if (isActive) {
                activeCount += 1;
                totalDownloadBps += item.speedBytesPerSec || 0;
                totalUploadBps += item.uploadSpeedBps ?? item.torrent?.uploadSpeedBytesPerSec ?? 0;
            }
        }
        return { totalDownloadBps, totalUploadBps, activeCount, queuedCount };
    }
    snapshotItems() {
        return this.getSnapshot().map((i) => this.serialize(i));
    }
    /**
     * Throttled aggregate broadcast (`downloads:state`), max once per 350ms.
     * `immediate` is used on state transitions so the UI never lags.
     */
    broadcastState(immediate = false) {
        const emit = () => {
            this.aggregateTimer = null;
            this.lastAggregateBroadcast = Date.now();
            this.broadcast('downloads:state', {
                items: this.snapshotItems(),
                stats: this.getStats(),
            });
        };
        if (immediate) {
            if (this.aggregateTimer) {
                clearTimeout(this.aggregateTimer);
                this.aggregateTimer = null;
            }
            emit();
            return;
        }
        const elapsed = Date.now() - this.lastAggregateBroadcast;
        if (elapsed >= AGGREGATE_BROADCAST_MS) {
            emit();
            return;
        }
        if (this.aggregateTimer)
            return;
        this.aggregateTimer = setTimeout(emit, AGGREGATE_BROADCAST_MS - elapsed);
        this.aggregateTimer.unref?.();
    }
    /**
     * Stats-only frame for progress ticks. Progress itself already travels in
     * `downloads:progress` as a delta, so resending the full item list here
     * would force every card in the UI to re-render 3x/second.
     */
    broadcastStats() {
        const emit = () => {
            this.statsTimer = null;
            this.lastStatsBroadcast = Date.now();
            this.broadcast('downloads:stats', { stats: this.getStats() });
        };
        const elapsed = Date.now() - this.lastStatsBroadcast;
        if (elapsed >= AGGREGATE_BROADCAST_MS) {
            emit();
            return;
        }
        if (this.statsTimer)
            return;
        this.statsTimer = setTimeout(emit, AGGREGATE_BROADCAST_MS - elapsed);
        this.statsTimer.unref?.();
    }
    /** Normalize an item into the flat Stage-6 wire shape. */
    serialize(item) {
        const totalBytesOrNull = item.totalBytes > 0 ? item.totalBytes : (item.totalBytesOrNull ?? null);
        const out = {
            ...item,
            sourceType: item.sourceType ?? sourceTypeFor(item.engine, item.kind),
            uploadSpeedBps: item.uploadSpeedBps ?? item.torrent?.uploadSpeedBytesPerSec ?? 0,
            peers: item.peers ?? item.torrent?.peers ?? null,
            seeds: item.seeds ?? item.torrent?.seeders ?? null,
            outputDir: item.outputDir ?? item.saveDir,
            fileName: item.fileName ?? (item.filePath ? path.basename(item.filePath) : null),
            formatLabel: item.formatLabel ?? (item.qualityLabel || null),
            totalBytesOrNull,
            speedBps: item.speedBytesPerSec,
        };
        return out;
    }
    getSnapshot() {
        return Array.from(this.items.values()).sort((a, b) => b.createdAt - a.createdAt);
    }
    /** Wire shape for REST responses. */
    getSnapshotForApi() {
        return this.getSnapshot().map((i) => this.serialize(i));
    }
    initializeFromDisk() {
        for (const item of downloadStore.load()) {
            this.items.set(item.id, item);
        }
    }
    persistImmediate() {
        downloadStore.saveImmediate(this.getSnapshot());
    }
    touch(item) {
        item.updatedAt = Date.now();
    }
    // ------------------------------------------------------------------
    // Concurrency queue
    // ------------------------------------------------------------------
    isActiveStatus(status) {
        return status === 'downloading' || status === 'merging' || status === 'fetching_meta';
    }
    activeCount() {
        let n = 0;
        for (const item of this.items.values()) {
            if (this.isActiveStatus(item.status))
                n += 1;
        }
        return n;
    }
    /** Kick the oldest queued items whenever slots free up. */
    scheduleQueue() {
        const limit = settingsStore.getSettings().maxConcurrentDownloads;
        if (this.activeCount() >= limit)
            return;
        const queued = Array.from(this.items.values())
            .filter((i) => i.status === 'queued')
            .sort((a, b) => a.createdAt - b.createdAt);
        for (const item of queued) {
            if (this.activeCount() >= limit)
                break;
            if (item.engine === 'aria2') {
                void this.startAria2Download(item).catch((err) => this.markError(item, err));
            }
            else {
                void this.startYtdlpDownload(item).catch((err) => this.markError(item, err));
            }
        }
    }
    /** Called after any item reaches a terminal / paused state. */
    onItemSettled() {
        this.broadcastState(true);
        this.scheduleQueue();
    }
    // ------------------------------------------------------------------
    // Engine selection
    // ------------------------------------------------------------------
    resolveEngine(kind, qualityId) {
        if (kind === 'direct_file' || kind === 'torrent_magnet' || kind === 'torrent_file')
            return 'aria2';
        if (qualityId === 'direct' || qualityId === 'torrent')
            return 'aria2';
        return 'ytdlp'; // video_platform, hls_stream
    }
    makeTorrentTelemetry(url) {
        const hashMatch = url.match(/urn:btih:([a-zA-Z0-9]+)/i);
        return {
            infoHash: hashMatch ? hashMatch[1] : null,
            seeders: 0,
            peers: 0,
            uploadSpeedBytesPerSec: 0,
            uploadedBytes: 0,
            filesCount: 0,
        };
    }
    resolveSaveDir(input) {
        if (input && input.trim().length > 0) {
            const dir = path.resolve(input.trim());
            fs.mkdirSync(dir, { recursive: true });
            return dir;
        }
        return settingsStore.getSettings().downloadsDir;
    }
    /**
     * Infer the real file extension for a download. Never blindly default to
     * 'bin' when a real extension is already visible on the title, direct URL,
     * page URL or MIME type - a .mp4 stream must never be saved as .bin just
     * because the caller omitted `ext`.
     */
    inferDownloadExt(input, engine, isTorrent) {
        const IGNORE_FROM_TITLE = new Set(['html', 'htm']);
        const IGNORE_FROM_URL = new Set(['html', 'htm', 'php', 'asp', 'aspx']);
        // 1) explicit, meaningful ext wins (but a blind 'bin' never overrides real evidence)
        if (input.ext && input.ext.trim().length > 0 && input.ext.toLowerCase() !== 'bin') {
            return input.ext.replace(/^\./, '').toLowerCase();
        }
        // 2) extension on the title
        const titleExt = /\.([a-z0-9]{1,8})$/i.exec(input.title ?? '');
        if (titleExt && !IGNORE_FROM_TITLE.has(titleExt[1].toLowerCase())) {
            return titleExt[1].toLowerCase();
        }
        // 3) pathname extension of the direct URL (preferred) or page URL
        const candidateUrl = input.directUrl || input.url;
        try {
            const parsed = new URL(candidateUrl);
            const last = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
            const urlExt = /\.([a-z0-9]{1,8})$/i.exec(last);
            if (urlExt && !IGNORE_FROM_URL.has(urlExt[1].toLowerCase())) {
                return urlExt[1].toLowerCase();
            }
        }
        catch {
            /* not a valid absolute URL (e.g. magnet) - fall through */
        }
        // 4) MIME mapping
        const mimeExt = extFromMime(input.mime);
        if (mimeExt)
            return mimeExt;
        // 5) nothing else worked - honour an explicitly requested 'bin'
        if (input.ext && input.ext.trim().length > 0) {
            return input.ext.replace(/^\./, '').toLowerCase();
        }
        return engine === 'aria2' ? (isTorrent ? 'torrent' : 'bin') : 'mp4';
    }
    buildItem(input, kind, engine) {
        const sourceType = sourceTypeFor(engine, kind);
        const outputDir = settingsStore.resolveOutputDir({
            explicit: input.outputDir ?? input.saveDir,
            kind,
            ext: input.ext,
            sourceType,
            mime: input.mime,
            filename: input.ext ? `${input.title || 'download'}.${input.ext}` : input.title,
            url: input.url,
            formatLabel: input.qualityLabel,
        });
        const now = Date.now();
        const isTorrent = kind === 'torrent_magnet' || kind === 'torrent_file';
        const item: DownloadItem = {
            id: crypto.randomUUID(),
            engine,
            kind,
            url: input.url,
            ...(input.directUrl ? { directUrl: input.directUrl } : {}),
            title: sanitizeFilename(input.title || input.url.slice(0, 120) || 'download'),
            thumbnail: input.thumbnail ?? null,
            qualityId: input.qualityId ?? 'best',
            qualityLabel: input.qualityLabel ?? 'Best Available Quality',
            ext: this.inferDownloadExt(input, engine, isTorrent),
            status: 'queued',
            progress: 0,
            totalBytes: 0,
            downloadedBytes: 0,
            speedBytesPerSec: 0,
            etaSeconds: null,
            saveDir: outputDir,
            filePath: null,
            torrent: isTorrent ? this.makeTorrentTelemetry(input.url) : null,
            ...(input.headers ? { headers: input.headers } : {}),
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
            completedAt: null,
            // Stage 6 additive fields
            sourceType: sourceTypeFor(engine, kind),
            uploadSpeedBps: 0,
            peers: isTorrent ? 0 : null,
            seeds: isTorrent ? 0 : null,
            outputDir,
            fileName: null,
            formatLabel: input.qualityLabel ?? null,
            totalBytesOrNull: null,
        };
        return item;
    }
    // ------------------------------------------------------------------
    // Public API
    // ------------------------------------------------------------------
    async enqueue(input) {
        // torrentBase64 supplied inline -> delegate to the torrent-file path.
        if (input.torrentBase64 && input.torrentBase64.trim().length > 0) {
            return this.enqueueTorrentBase64({
                filename: input.title ? `${input.title}.torrent` : 'download.torrent',
                contentBase64: input.torrentBase64,
                saveDir: input.outputDir ?? input.saveDir,
            });
        }
        const kind = input.kind ?? classifyUrl(input.url).kind;
        const engine = this.resolveEngine(kind, input.qualityId);
        const item = this.buildItem(input, kind, engine);
        if (input.startPaused) {
            // "Download Later": persist as paused without touching any engine.
            item.status = 'paused';
            this.items.set(item.id, item);
            this.broadcast('downloads:added', { item: this.serialize(item) });
            this.broadcastState(true);
            this.persistImmediate();
            return this.serialize(item);
        }
        this.items.set(item.id, item);
        this.broadcast('downloads:added', { item: this.serialize(item) });
        this.broadcastState(true);
        this.persistImmediate();
        const limit = settingsStore.getSettings().maxConcurrentDownloads;
        if (this.activeCount() >= limit) {
            // No slot: stay queued, the scheduler will pick it up.
            this.scheduleQueue();
            return this.serialize(item);
        }
        if (engine === 'aria2') {
            try {
                await this.startAria2Download(item);
            }
            catch (err) {
                this.markError(item, err);
            }
        }
        else {
            void this.startYtdlpDownload(item).catch((err) => this.markError(item, err));
        }
        return this.serialize(item);
    }
    async enqueueTorrentBase64(input) {
        const outputDir = settingsStore.resolveOutputDir({
            explicit: input.saveDir,
            kind: 'torrent_file',
            ext: 'torrent',
            sourceType: 'aria2_torrent',
            filename: input.filename,
            url: '',
            formatLabel: 'Torrent File',
        });
        const now = Date.now();
        const item: DownloadItem = {
            id: crypto.randomUUID(),
            engine: 'aria2',
            kind: 'torrent_file',
            url: '',
            title: sanitizeFilename(input.filename.replace(/\.torrent$/i, '')),
            thumbnail: null,
            qualityId: 'torrent',
            qualityLabel: 'Torrent File',
            ext: 'torrent',
            status: 'queued',
            progress: 0,
            totalBytes: 0,
            downloadedBytes: 0,
            speedBytesPerSec: 0,
            etaSeconds: null,
            saveDir: outputDir,
            filePath: null,
            torrent: this.makeTorrentTelemetry(''),
            errorMessage: null,
            createdAt: now,
            updatedAt: now,
            completedAt: null,
            sourceType: 'aria2_torrent',
            uploadSpeedBps: 0,
            peers: 0,
            seeds: 0,
            outputDir,
            fileName: null,
            formatLabel: 'Torrent File',
            totalBytesOrNull: null,
        };
        this.items.set(item.id, item);
        this.broadcast('downloads:added', { item: this.serialize(item) });
        const limit = settingsStore.getSettings().maxConcurrentDownloads;
        if (this.activeCount() >= limit) {
            this.broadcastState(true);
            this.persistImmediate();
            this.scheduleQueue();
            return this.serialize(item);
        }
        try {
            const gid = await aria2Manager.call('aria2.addTorrent', [
                input.contentBase64,
                [],
                { dir: outputDir },
            ]);
            item.aria2Gid = gid;
            item.status = 'fetching_meta';
            item.sourceType = 'aria2_torrent';
        }
        catch (err) {
            this.markError(item, err);
            return this.serialize(item);
        }
        this.touch(item);
        this.broadcastState(true);
        this.persistImmediate();
        this.ensurePollLoop();
        return this.serialize(item);
    }
    markError(item, err) {
        item.status = 'error';
        item.errorMessage = withCookieHint(err instanceof Error ? err.message : String(err));
        item.speedBytesPerSec = 0;
        item.uploadSpeedBps = 0;
        item.etaSeconds = null;
        this.touch(item);
        this.broadcast('downloads:updated', { item: this.serialize(item) });
        this.persistImmediate();
        this.onItemSettled();
    }
    // ------------------------------------------------------------------
    // aria2 execution
    // ------------------------------------------------------------------
    /**
     * Emit the dedicated completion event. Called once per item at the exact
     * moment it transitions into 'completed' so Electron can pop its IDM-style
     * window even when the main renderer is hidden in the tray.
     */
    emitCompleted(item) {
        const payload = this.serialize(item);
        this.broadcast('downloads:updated', { item: payload });
        this.broadcast('download:completed', { item: payload });
    }
    // ------------------------------------------------------------------
    // HTTP fetch fallback (403/401/429 rescue for direct_file downloads)
    // Some CDNs reject aria2's multi-connection range requests outright.
    // A plain single-stream fetch with browser headers (and a cookie-free
    // retry when the redirect target rejects foreign cookies) succeeds.
    // ------------------------------------------------------------------
    isHttpFallbackCandidate(item, st) {
        if (item.kind !== 'direct_file')
            return false;
        if (this.httpFallbackAttempted.has(item.id))
            return false;
        const message = st.errorMessage || '';
        return /status=403|status=401|status=429|403|forbidden|SSL/i.test(message);
    }
    async clearFailedAria2Item(item) {
        const gid = item.aria2Gid;
        if (!gid)
            return;
        try {
            await aria2Manager.call('aria2.forceRemove', [gid]);
        }
        catch {
            /* already stopped */
        }
        try {
            await aria2Manager.call('aria2.removeDownloadResult', [gid]);
        }
        catch {
            /* result already gone */
        }
        item.aria2Gid = undefined;
    }
    httpFallbackHeaders(item, includeCookie) {
        const ua = item.headers?.userAgent ||
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
        const headers: Record<string, string> = {
            'User-Agent': ua,
            Accept: '*/*',
            'Accept-Language': 'en-US,en;q=0.9',
        };
        const referer = item.headers?.referer;
        if (referer)
            headers.Referer = referer;
        if (includeCookie && item.headers?.cookie)
            headers.Cookie = item.headers.cookie;
        return headers;
    }
    async startHttpFetchFallback(item) {
        if (this.cancelledIds.has(item.id))
            return;
        const controller = new AbortController();
        this.fetchAbortControllers.set(item.id, controller);
        try {
            await this.runHttpFetchFallback(item, controller);
        }
        finally {
            // GUARANTEED cleanup: completed / errored / paused / cancelled downloads
            // must never leak an AbortController entry (the old code only removed it
            // inside abortFetchFallback, so every finished fallback leaked one).
            this.fetchAbortControllers.delete(item.id);
        }
    }
    async runHttpFetchFallback(item, controller) {
        const safeTitle = sanitizeFilename(item.title || 'download');
        // BUG (fixed): the `[id6]` marker used to be appended AFTER the extension
        // ("clip.mp4 [abc123]"), which Windows cannot associate with a player.
        // Put it BEFORE the extension: "clip [abc123].mp4".
        const extSuffix = item.ext ? `.${item.ext.replace(/^\./, '')}` : '';
        const stem = extSuffix && safeTitle.toLowerCase().endsWith(extSuffix.toLowerCase())
            ? safeTitle.slice(0, -extSuffix.length)
            : safeTitle;
        const finalPath = path.join(item.saveDir, `${stem} [${item.id.slice(0, 6)}]${extSuffix}`);
        const partPath = `${finalPath}.part`;
        try {
            fs.mkdirSync(item.saveDir, { recursive: true });
        }
        catch {
            /* exists */
        }
        item.status = 'downloading';
        item.sourceType = 'aria2_http';
        item.errorMessage = null;
        this.touch(item);
        this.broadcast('downloads:updated', { item: this.serialize(item) });
        this.broadcastState(true);
        const targetUrl = item.directUrl || item.url;
        let response = null;
        try {
            response = await fetch(targetUrl, {
                redirect: 'follow',
                signal: controller.signal,
                headers: this.httpFallbackHeaders(item, true),
            });
            // Signed CDN redirects reject the origin cookie jar - retry cookieless.
            if ((response.status === 401 || response.status === 403) && item.headers?.cookie) {
                try {
                    await response.body?.cancel();
                }
                catch {
                    /* already consumed */
                }
                response = await fetch(targetUrl, {
                    redirect: 'follow',
                    signal: controller.signal,
                    headers: this.httpFallbackHeaders(item, false),
                });
            }
        }
        catch (err) {
            if (this.cancelledIds.has(item.id))
                return;
            this.markError(item, err);
            return;
        }
        if (!response.ok || !response.body) {
            if (this.cancelledIds.has(item.id))
                return;
            this.markError(item, new Error(`HTTP fallback failed: HTTP ${response.status}`));
            return;
        }
        const contentLength = Number(response.headers.get('content-length'));
        if (Number.isFinite(contentLength) && contentLength > 0) {
            item.totalBytes = contentLength;
            item.totalBytesOrNull = contentLength;
        }
        const stream = fs.createWriteStream(partPath);
        const reader = response.body.getReader();
        const startedAt = Date.now();
        let downloaded = 0;
        let lastBroadcast = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                if (this.cancelledIds.has(item.id) || this.pausedIds.has(item.id)) {
                    throw new Error('aborted');
                }
                if (!value)
                    continue;
                downloaded += value.byteLength;
                if (!stream.write(Buffer.from(value))) {
                    await new Promise<void>((resolve) => stream.once('drain', () => resolve()));
                }
                const now = Date.now();
                if (now - lastBroadcast >= 400) {
                    lastBroadcast = now;
                    const elapsed = Math.max(1, (now - startedAt) / 1000);
                    const speed = Math.round(downloaded / elapsed);
                    item.downloadedBytes = downloaded;
                    item.speedBytesPerSec = speed;
                    item.uploadSpeedBps = 0;
                    if (item.totalBytes > 0) {
                        item.progress = Math.round((downloaded / item.totalBytes) * 1000) / 10;
                        item.etaSeconds = speed > 0 ? Math.ceil((item.totalBytes - downloaded) / speed) : null;
                    }
                    this.touch(item);
                    this.broadcast('downloads:progress', { items: [this.serialize(item)] });
                    this.broadcastStats();
                }
            }
        }
        catch (err) {
            stream.destroy();
            try {
                fs.unlinkSync(partPath);
            }
            catch {
                /* nothing to clean */
            }
            if (this.cancelledIds.has(item.id))
                return;
            if (this.pausedIds.has(item.id)) {
                item.status = 'paused';
                item.speedBytesPerSec = 0;
                item.etaSeconds = null;
                this.touch(item);
                this.broadcast('downloads:updated', { item: this.serialize(item) });
                this.persistImmediate();
                return;
            }
            this.markError(item, err);
            return;
        }
        // Wait for the write stream to actually flush to disk. A rejected wait
        // MUST abort the completion path (the old `.catch(() => {})` fell through
        // into renameSync on a destroyed stream).
        try {
            await new Promise<void>((resolve, reject) => {
                stream.once('finish', () => resolve());
                stream.once('error', (err) => reject(err));
                stream.end();
            });
        }
        catch (err) {
            this.markError(item, err);
            return;
        }
        if (this.cancelledIds.has(item.id)) {
            try {
                fs.unlinkSync(partPath);
            }
            catch {
                /* already gone */
            }
            return;
        }
        // Paused right at the boundary (last chunk completed but rename pending):
        // keep the .part file for resume and NEVER surface an error.
        if (this.pausedIds.has(item.id)) {
            item.status = 'paused';
            item.speedBytesPerSec = 0;
            item.etaSeconds = null;
            this.touch(item);
            this.broadcast('downloads:updated', { item: this.serialize(item) });
            this.persistImmediate();
            this.onItemSettled();
            return;
        }
        try {
            fs.renameSync(partPath, finalPath);
        }
        catch (err) {
            this.markError(item, err);
            return;
        }
        item.filePath = finalPath;
        item.fileName = path.basename(finalPath);
        // 10 KB HTML guard: a .bin that is really a webpage is not a download.
        if (this.guardAgainstHtmlGarbage(item))
            return;
        item.status = 'completed';
        item.progress = 100;
        item.downloadedBytes = downloaded;
        if (item.totalBytes === 0) {
            item.totalBytes = downloaded;
            item.totalBytesOrNull = downloaded;
        }
        item.speedBytesPerSec = 0;
        item.uploadSpeedBps = 0;
        item.etaSeconds = 0;
        item.completedAt = Date.now();
        item.filePath = finalPath;
        item.fileName = path.basename(finalPath);
        this.touch(item);
        this.emitCompleted(item);
        this.persistImmediate();
        this.onItemSettled();
    }
    abortFetchFallback(id) {
        const controller = this.fetchAbortControllers.get(id);
        if (!controller)
            return;
        this.fetchAbortControllers.delete(id);
        try {
            controller.abort();
        }
        catch {
            /* already aborted */
        }
    }
    buildAria2Options(item) {
        const options: Record<string, unknown> = { dir: item.saveDir };
        // CDNs commonly 403 unknown agents - always present a realistic browser UA.
        const ua = item.headers?.userAgent ||
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
        const headerParts = [
            `User-Agent: ${ua}`,
            'Accept: */*',
            'Accept-Language: en-US,en;q=0.9',
        ];
        if (item.headers?.referer)
            headerParts.push(`Referer: ${item.headers.referer}`);
        if (item.headers?.cookie)
            headerParts.push(`Cookie: ${item.headers.cookie}`);
        if (headerParts.length > 0)
            options.header = headerParts;
        // Duplicate files rename cleanly instead of overwriting each other.
        options['auto-file-renaming'] = 'true';
        options['allow-overwrite'] = 'false';
        const limitKbps = settingsStore.getSettings().speedLimitKbps;
        if (limitKbps > 0)
            options['max-download-limit'] = `${limitKbps}K`;
        if (item.kind === 'direct_file' && item.title && item.ext) {
            // A 'bin' extension that the URL contradicts is an inference failure:
            // prefer the real extension visible on the download URL so aria2 never
            // renames a .mp4 / .zip / .pdf to .bin.
            let effectiveExt = item.ext;
            if (item.ext.toLowerCase() === 'bin') {
                try {
                    const parsed = new URL(item.directUrl || item.url);
                    const last = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
                    const urlExt = /\.([a-z0-9]{1,8})$/i.exec(last);
                    const ignore = new Set(['html', 'htm', 'php', 'asp', 'aspx']);
                    if (urlExt && !ignore.has(urlExt[1].toLowerCase())) {
                        effectiveExt = urlExt[1].toLowerCase();
                    }
                }
                catch {
                    /* not a valid absolute URL - keep 'bin' */
                }
            }
            let outName = sanitizeFilename(item.title);
            if (!outName.toLowerCase().endsWith(`.${effectiveExt.toLowerCase()}`)) {
                outName = `${outName}.${effectiveExt}`;
            }
            options.out = outName;
        }
        return options;
    }
    async startAria2Download(item) {
        if (item.kind === 'torrent_magnet') {
            // Magnet: aria2 first fetches metadata, then hands off via followedBy.
            item.status = 'fetching_meta';
            item.sourceType = 'aria2_magnet';
            const gid = await aria2Manager.call('aria2.addUri', [
                [item.url],
                this.buildAria2Options(item),
            ]);
            item.aria2Gid = gid;
        }
        else {
            item.status = 'downloading';
            item.sourceType = sourceTypeFor(item.engine, item.kind);
            const gid = await aria2Manager.call('aria2.addUri', [
                [item.directUrl || item.url],
                this.buildAria2Options(item),
            ]);
            item.aria2Gid = gid;
        }
        this.touch(item);
        this.broadcast('downloads:updated', { item: this.serialize(item) });
        this.broadcastState(true);
        this.persistImmediate();
        this.ensurePollLoop();
    }
    hasActiveAria2Items() {
        for (const item of this.items.values()) {
            if (item.engine === 'aria2' &&
                (item.status === 'downloading' || item.status === 'fetching_meta')) {
                return true;
            }
        }
        return false;
    }
    ensurePollLoop() {
        if (this.pollTimer)
            return;
        this.pollTimer = setInterval(() => this.pollAria2Tick(), POLL_INTERVAL_MS);
        this.pollTimer.unref?.();
    }
    stopPollLoopIfIdle() {
        if (this.pollTimer && !this.hasActiveAria2Items()) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }
    async pollAria2Tick() {
        const active = [];
        for (const item of this.items.values()) {
            if (item.engine === 'aria2' &&
                item.aria2Gid &&
                (item.status === 'downloading' || item.status === 'fetching_meta')) {
                active.push(item);
            }
        }
        if (active.length === 0) {
            this.stopPollLoopIfIdle();
            return;
        }
        for (const item of active) {
            try {
                const st = await aria2Manager.call('aria2.tellStatus', [
                    item.aria2Gid,
                    [
                        'gid',
                        'status',
                        'followedBy',
                        'errorMessage',
                        'totalLength',
                        'completedLength',
                        'downloadSpeed',
                        'uploadSpeed',
                        'uploadLength',
                        'connections',
                        'numSeeders',
                        'infoHash',
                        'files',
                        'bittorrent',
                    ],
                ]);
                this.applyAria2Status(item, st);
            }
            catch (err) {
                if (this.cancelledIds.has(item.id))
                    continue;
                const message = err instanceof Error ? err.message : String(err);
                if (/not found/i.test(message)) {
                    item.status = 'error';
                    item.errorMessage = `aria2 download vanished: ${message}`;
                    this.touch(item);
                    this.broadcast('downloads:updated', { item: this.serialize(item) });
                    this.persistImmediate();
                    this.onItemSettled();
                }
            }
        }
        if (active.length > 0) {
            this.broadcast('downloads:progress', {
                items: active.map((i) => this.serialize(i)),
            });
            this.broadcastStats();
            downloadStore.scheduleSave(this.getSnapshot());
        }
        this.stopPollLoopIfIdle();
    }
    /**
     * Detect the classic "server gave us a webpage instead of the file" case:
     * a small file that begins with HTML markup. When aria2 or the fetch
     * fallback completes on such a response (no content-type enforcement at
     * either layer), the result is the infamous 10 KB .bin HTML trap. Reading
     * only the first 512 bytes keeps this cheap even for large files.
     */
    fileLooksLikeHtml(filePath) {
        try {
            const stat = fs.statSync(filePath);
            if (stat.size >= 256 * 1024)
                return false;
            const fd = fs.openSync(filePath, 'r');
            try {
                const buf = Buffer.alloc(Math.min(512, stat.size));
                const read = fs.readSync(fd, buf, 0, buf.length, 0);
                const head = buf.subarray(0, read).toString('utf8').trimStart();
                return /^(?:<!doctype\s+html|<html[\s>]|<head[\s>])/i.test(head);
            }
            finally {
                fs.closeSync(fd);
            }
        }
        catch {
            return false;
        }
    }
    /**
     * Guard invoked on completion. If the finished file is actually an HTML
     * page masquerading as a binary (10 KB .bin trap), delete the garbage and
     * surface a clear, actionable error instead of a fake 'completed'.
     */
    guardAgainstHtmlGarbage(item) {
        if (item.kind !== 'direct_file')
            return false;
        if (item.ext === 'html' || item.ext === 'htm')
            return false;
        if (!item.filePath || !fs.existsSync(item.filePath))
            return false;
        if (!this.fileLooksLikeHtml(item.filePath))
            return false;
        try {
            fs.unlinkSync(item.filePath);
        }
        catch {
            /* best effort cleanup */
        }
        this.markError(item, 'Server returned an HTML webpage instead of a downloadable media/archive file (10KB HTML guard). Use Link Grabber on the page URL or select a real stream.');
        return true;
    }
    applyAria2Status(item, st) {
        // --- CRITICAL: magnet metadata phase hands off to a new GID ---
        if (Array.isArray(st.followedBy) && st.followedBy.length > 0) {
            item.aria2Gid = st.followedBy[0];
            item.status = 'downloading';
            item.sourceType = 'aria2_torrent';
            this.touch(item);
            return;
        }
        const totalLength = toNum(st.totalLength);
        const completedLength = toNum(st.completedLength);
        const speed = toNum(st.downloadSpeed);
        if (totalLength > 0) {
            item.totalBytes = totalLength;
            item.totalBytesOrNull = totalLength;
            item.downloadedBytes = completedLength;
            item.progress = Math.round((completedLength / totalLength) * 1000) / 10;
            item.speedBytesPerSec = Math.round(speed);
            item.uploadSpeedBps = Math.round(toNum(st.uploadSpeed));
            item.etaSeconds = speed > 0 ? Math.ceil((totalLength - completedLength) / speed) : null;
        }
        else {
            item.downloadedBytes = completedLength;
            item.speedBytesPerSec = Math.round(speed);
            item.uploadSpeedBps = Math.round(toNum(st.uploadSpeed));
        }
        // --- torrent telemetry ---
        if (st.bittorrent) {
            if (st.bittorrent.info?.name) {
                item.title = sanitizeFilename(st.bittorrent.info.name);
            }
            item.torrent = {
                infoHash: st.infoHash ?? item.torrent?.infoHash ?? null,
                seeders: toNum(st.numSeeders),
                peers: toNum(st.connections),
                uploadSpeedBytesPerSec: toNum(st.uploadSpeed),
                uploadedBytes: toNum(st.uploadLength),
                filesCount: Array.isArray(st.files) ? st.files.length : 0,
            };
            item.peers = item.torrent.peers;
            item.seeds = item.torrent.seeders;
            item.uploadSpeedBps = Math.round(toNum(st.uploadSpeed));
        }
        else {
            item.peers = st.connections != null ? Number(st.connections) : null;
            item.seeds = st.numSeeders != null ? Number(st.numSeeders) : null;
        }
        // --- file path ---
        const files = Array.isArray(st.files) ? st.files : [];
        const firstPath = files[0]?.path;
        if (st.bittorrent && files.length > 1) {
            const rootName = st.bittorrent.info?.name;
            item.filePath = rootName ? path.join(item.saveDir, rootName) : item.saveDir;
        }
        else if (firstPath && path.isAbsolute(firstPath)) {
            item.filePath = firstPath;
        }
        else if (firstPath) {
            item.filePath = path.join(item.saveDir, firstPath);
        }
        if (item.filePath) {
            item.fileName = path.basename(item.filePath);
        }
        // --- status transitions ---
        if (st.status === 'complete') {
            // 10 KB HTML guard: a .bin that is really a webpage is not a download.
            if (this.guardAgainstHtmlGarbage(item))
                return;
            item.status = 'completed';
            item.progress = 100;
            item.speedBytesPerSec = 0;
            item.uploadSpeedBps = 0;
            item.etaSeconds = 0;
            item.completedAt = Date.now();
            // Heal a stale filePath (aria2 may report a different root name).
            if (!item.filePath || !fs.existsSync(item.filePath)) {
                this.reconcileFilePath(item);
            }
            if (item.filePath && fs.existsSync(item.filePath)) {
                try {
                    const realSize = fs.statSync(item.filePath).size;
                    item.totalBytes = realSize;
                    item.downloadedBytes = realSize;
                    item.totalBytesOrNull = realSize;
                }
                catch {
                    /* ignore stat failures */
                }
            }
            if (item.totalBytes === 0 && item.downloadedBytes > 0) {
                item.totalBytes = item.downloadedBytes;
                item.totalBytesOrNull = item.downloadedBytes;
            }
            this.touch(item);
            this.emitCompleted(item);
            this.persistImmediate();
            this.onItemSettled();
        }
        else if (st.status === 'error') {
            // CDNs (Cloudflare/S3) often 403 multi-connection aria2 requests. One
            // single-stream fetch rescue per item before we surface an error.
            if (this.isHttpFallbackCandidate(item, st)) {
                this.httpFallbackAttempted.add(item.id);
                item.status = 'downloading';
                item.errorMessage = null;
                item.speedBytesPerSec = 0;
                item.uploadSpeedBps = 0;
                item.etaSeconds = null;
                this.touch(item);
                void this.clearFailedAria2Item(item)
                    .catch(() => { })
                    .then(() => {
                    void this.startHttpFetchFallback(item);
                });
                return;
            }
            item.status = 'error';
            item.errorMessage = st.errorMessage || 'aria2 download failed';
            item.speedBytesPerSec = 0;
            item.uploadSpeedBps = 0;
            item.etaSeconds = null;
            this.touch(item);
            this.broadcast('downloads:updated', { item: this.serialize(item) });
            this.persistImmediate();
            this.onItemSettled();
        }
        else if (st.status === 'paused') {
            item.status = 'paused';
            item.speedBytesPerSec = 0;
            item.etaSeconds = null;
            this.touch(item);
        }
        else if (st.status === 'active') {
            if (item.status === 'fetching_meta' && totalLength > 0)
                item.status = 'downloading';
            else if (item.status !== 'paused')
                item.status = 'downloading';
            this.touch(item);
        }
        else if (st.status === 'waiting') {
            if (item.status === 'fetching_meta') {
                this.touch(item);
            }
            else if (item.status !== 'paused') {
                item.status = 'downloading';
                this.touch(item);
            }
        }
    }
    // ------------------------------------------------------------------
    // yt-dlp execution
    // ------------------------------------------------------------------
    buildOutputTemplate(item) {
        const safeTitle = sanitizeFilename(item.title || 'video');
        // yt-dlp's own truncation (`%(title).150B`) keeps the final name sane.
        return path.join(item.saveDir, `${safeTitle.slice(0, 140)} [${item.id.slice(0, 6)}].%(ext)s`);
    }
    /**
     * Builds the yt-dlp argument vector for one download item.
     *
     * `formatOverride` is used by the format-unavailable retry: instead of the
     * brittle per-format `-f <id>`, it falls back to the always-valid
     * `bv*+ba/b` selector so a download NEVER dies on
     * "Requested format is not available".
     */
    buildYtdlpArgs(item: DownloadItem, cookieArgsOverride?: string[], formatOverride?: string) {
        const args = [
            '--ffmpeg-location', CONFIG.paths.binDir,
            '--continue',
            '--no-playlist',
            '--no-warnings',
            '--no-check-certificates',
            '--newline',
            '--progress',
            '--progress-template', 'download:VORTEX_DL|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s',
            '--progress-template', 'postprocess:VORTEX_POST|%(progress.status)s',
            // Real media title BEFORE the transfer starts, so a generic "watch"
            // filename captured from an SPA route is replaced by the actual title.
            '--print', 'before_dl:VORTEX_TITLE|%(title)s',
            '--print', 'after_move:VORTEX_FILE|%(filepath)s',
        ];
        // Speed limit
        const limitKbps = settingsStore.getSettings().speedLimitKbps;
        if (limitKbps > 0) {
            args.push('--limit-rate', `${limitKbps}K`);
        }
        const targetUrlForCookies = item.directUrl || item.url;
        const youtubeTarget = isYouTubeCookieBlockedUrl(targetUrlForCookies);
        // Cookies: never to YouTube (an authenticated session forces SABR-only
        // streaming, which leaves yt-dlp with no downloadable format and raises
        // "Requested format is not available"). Other hosts keep the jar.
        if (!youtubeTarget) {
            args.push(...(cookieArgsOverride ?? buildCookieArgs()));
        }
        // Quality selection
        if (formatOverride) {
            // Retry path: resilient best-available selector, guaranteed valid.
            args.push('-f', formatOverride, '--merge-output-format', 'mp4');
        }
        else if (item.qualityId === 'extract-mp3-320') {
            args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
        }
        else if (item.kind === 'hls_stream') {
            args.push('-f', 'bv*+ba/b', '--merge-output-format', 'mp4');
        }
        else if (item.qualityId && item.qualityId !== 'best') {
            // Resilient fallback chain instead of a brittle single format id:
            //   1. the exact requested format id,
            //   2. best video <= the requested height + best audio (merged),
            //   3. best video + best audio at any height,
            //   4. yt-dlp's own best.
            const heightMatch = /(\d{3,4})p/i.exec(item.qualityLabel ?? '');
            const height = heightMatch ? Number(heightMatch[1]) : null;
            const selector = height
                ? `${item.qualityId}/bv*[height<=${height}]+ba/bv*+ba/b`
                : `${item.qualityId}/bv*+ba/b`;
            args.push('-f', selector, '--merge-output-format', item.ext === 'webm' ? 'mkv' : 'mp4');
        }
        else {
            args.push('-f', 'bv*+ba/b', '--merge-output-format', 'mp4');
        }
        // Headers: YouTube's InnerTube extractor must keep ITS client identity -
        // a browser UA / raw Cookie header breaks format negotiation and yields
        // "Requested format is not available". On YouTube we rely exclusively on
        // the Netscape --cookies jar above; every other host still gets the
        // sniffed referer / UA / Cookie so protected CDNs never 403.
        if (!youtubeTarget) {
            if (item.headers?.userAgent)
                args.push('--user-agent', item.headers.userAgent);
            if (item.headers?.referer)
                args.push('--referer', item.headers.referer);
            if (item.headers?.cookie)
                args.push('--add-header', `Cookie:${item.headers.cookie}`);
        }
        args.push('-o', this.buildOutputTemplate(item));
        args.push(targetUrlForCookies);
        return args;
    }
    async startYtdlpDownload(item) {
        this.pausedIds.delete(item.id);
        this.cancelledIds.delete(item.id);
        fs.mkdirSync(item.saveDir, { recursive: true });
        item.status = 'downloading';
        this.touch(item);
        this.broadcast('downloads:updated', { item: this.serialize(item) });
        this.broadcastState(true);
        this.persistImmediate();
        await this.spawnYtdlp(item, this.buildYtdlpArgs(item), false);
    }
    /**
     * Spawn yt-dlp for `item`. When `isCookieRetry` is false and the process
     * fails with a browser cookie-database error, the download is retried ONCE
     * with the extension-synced jar (or with no cookie flags at all).
     */
    async spawnYtdlp(item, args, isCookieRetry, isFormatRetry = false) {
        let stdoutBuffer = '';
        let lastStderrLine = '';
        const proc = spawn(CONFIG.paths.ytdlp, args, {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            // Windows: force UTF-8 so yt-dlp's [Merger] destination paths keep
            // non-ASCII characters intact (otherwise the reported filename is
            // mojibake and "Open File" can never find it).
            env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        });
        this.activeProcesses.set(item.id, proc);
        proc.stdout?.on('data', (chunk) => {
            stdoutBuffer += chunk.toString();
            const lines = stdoutBuffer.split(SPLIT_LINES_RE);
            stdoutBuffer = lines.pop() ?? '';
            for (const line of lines) {
                this.handleYtdlpLine(item, line);
            }
        });
        proc.stderr?.on('data', (chunk) => {
            const lines = chunk.toString().split(SPLIT_LINES_RE);
            for (const line of lines) {
                const trimmed = line.trim();
                if (trimmed.length > 0)
                    lastStderrLine = trimmed;
                // yt-dlp prints [Merger]/[ExtractAudio]/[Fixup]/ffmpeg/... on stderr
                // in some builds. Feed those to the same parser so the final
                // destination path is never missed.
                if (/^\[(Merger|ExtractAudio|Fixup|ffmpeg|download)\]/i.test(trimmed)) {
                    this.handleYtdlpLine(item, trimmed);
                }
            }
        });
        proc.on('error', (err) => {
            lastStderrLine = lastStderrLine || err.message;
        });
        proc.on('close', (code) => {
            if (stdoutBuffer.trim().length > 0) {
                this.handleYtdlpLine(item, stdoutBuffer);
                stdoutBuffer = '';
            }
            this.activeProcesses.delete(item.id);
            if (this.cancelledIds.has(item.id)) {
                item.status = 'cancelled';
                this.touch(item);
                this.broadcast('downloads:updated', { item: this.serialize(item) });
                this.persistImmediate();
                this.onItemSettled();
                return;
            }
            if (this.pausedIds.has(item.id)) {
                this.persistImmediate();
                this.onItemSettled();
                return;
            }
            if (code === 0) {
                item.status = 'completed';
                item.progress = 100;
                item.speedBytesPerSec = 0;
                item.uploadSpeedBps = 0;
                item.etaSeconds = 0;
                item.completedAt = Date.now();
                // After an audio-track merge `downloadedBytes` often holds ONLY the
                // 8 MB audio stream. The file on disk is the truth - always stat it
                // FIRST and never trust the progress counter for the final size.
                if (!item.filePath || !fs.existsSync(item.filePath)) {
                    this.reconcileFilePath(item);
                }
                if (item.filePath && fs.existsSync(item.filePath)) {
                    item.fileName = path.basename(item.filePath);
                    try {
                        const realSize = fs.statSync(item.filePath).size;
                        item.totalBytes = realSize;
                        item.downloadedBytes = realSize;
                        item.totalBytesOrNull = realSize;
                    }
                    catch {
                        /* ignore stat failures */
                    }
                }
                this.touch(item);
                this.emitCompleted(item);
                this.persistImmediate();
                this.onItemSettled();
            }
            else {
                // Stage 8: cookie-database failures retry once with the synced jar
                // (or no cookie flags), so Brave/Chrome/Edge App-Bound locks never
                // surface as a hard error.
                if (!isCookieRetry && isCookieExtractionFailure(lastStderrLine)) {
                    item.errorMessage = null;
                    this.touch(item);
                    this.broadcast('downloads:updated', { item: this.serialize(item) });
                    void this.spawnYtdlp(item, this.buildYtdlpArgs(item, buildFallbackCookieArgs()), true).catch((err) => this.markError(item, err));
                    return;
                }
                // SABR-only cookie retry (YouTube): the synced jar's YouTube auth
                // cookies switch the player to SABR streaming with no downloadable
                // formats. Retrying WITHOUT the jar restores the anonymous format
                // list (verified against yt-dlp 2026.10.26).
                if (!isCookieRetry && isYouTubeCookieBlockedUrl(item.directUrl || item.url) && isFormatUnavailableError(lastStderrLine)) {
                    item.errorMessage = null;
                    this.touch(item);
                    this.broadcast('downloads:updated', { item: this.serialize(item) });
                    // Empty override -> buildYtdlpArgs pushes NO --cookies for YouTube
                    // anyway; pass [] so any leftover override cannot reintroduce it.
                    void this.spawnYtdlp(item, this.buildYtdlpArgs(item, [], 'bv*+ba/b'), true, true).catch((err) => this.markError(item, err));
                    return;
                }
                // Format-unavailable failures retry ONCE with the always-valid
                // bv*+ba/b selector, so a stale/DRM-stripped/merged format id never
                // kills a download with "Requested format is not available".
                if (!isFormatRetry && isFormatUnavailableError(lastStderrLine)) {
                    item.errorMessage = null;
                    this.touch(item);
                    this.broadcast('downloads:updated', { item: this.serialize(item) });
                    void this.spawnYtdlp(item, this.buildYtdlpArgs(item, undefined, 'bv*+ba/b'), isCookieRetry, true).catch((err) => this.markError(item, err));
                    return;
                }
                this.markError(item, lastStderrLine || `yt-dlp exited with code ${code}`);
            }
        });
    }
    // Parses yt-dlp human progress lines like:
    //   [download]  42.3% of ~ 120.50MiB at  3.45MiB/s ETA 00:20
    //   [download] 100% of 10.00MiB in 00:03
    parseHumanProgressLine(item, line) {
        if (!line.startsWith('[download]'))
            return;
        const body = line.slice('[download]'.length).trim();
        if (!body)
            return;
        const percentMatch = body.match(/(\d+(?:\.\d+)?)%/);
        const totalMatch = body.match(/of\s+~?\s*([\d.]+)\s*([KMGT]?i?B)/i);
        const speedMatch = body.match(/at\s+([\d.]+)\s*([KMGT]?i?B)\/s/i);
        if (percentMatch) {
            const pct = Number(percentMatch[1]);
            if (Number.isFinite(pct))
                item.progress = Math.round(pct * 10) / 10;
        }
        if (totalMatch) {
            const total = parseHumanSize(totalMatch[1], totalMatch[2]);
            if (total !== null && total > 0) {
                item.totalBytes = total;
                item.totalBytesOrNull = total;
            }
        }
        if (speedMatch) {
            const speed = parseHumanSize(speedMatch[1], speedMatch[2]);
            if (speed !== null)
                item.speedBytesPerSec = Math.round(speed);
        }
        const etaMatch = body.match(/ETA\s+(\d+):(\d+)(?::(\d+))?/i);
        if (etaMatch) {
            const a = Number(etaMatch[1]);
            const b = Number(etaMatch[2]);
            const c = etaMatch[3] ? Number(etaMatch[3]) : null;
            item.etaSeconds = c === null ? a * 60 + b : a * 3600 + b * 60 + c;
        }
        if (item.totalBytes > 0 && item.downloadedBytes === 0 && item.progress > 0) {
            item.downloadedBytes = Math.round((item.progress / 100) * item.totalBytes);
        }
        if (item.status !== 'merging')
            item.status = 'downloading';
        item.sourceType = 'ytdlp';
        this.touch(item);
        const now = Date.now();
        const last = this.lastYtdlpBroadcast.get(item.id) ?? 0;
        if (now - last >= YTDLP_PROGRESS_BROADCAST_MS) {
            this.lastYtdlpBroadcast.set(item.id, now);
            this.broadcast('downloads:progress', { items: [this.serialize(item)] });
            this.broadcastStats();
            downloadStore.scheduleSave(this.getSnapshot());
        }
    }
    /**
     * True when `title` is a useless placeholder: a bare SPA route segment
     * ("watch", "video", "download", "media"), the bare hostname, or a raw URL.
     */
    isGenericTitle(title, sourceUrl) {
        const raw = (title ?? '').trim();
        if (raw.length === 0)
            return true;
        const t = raw.toLowerCase();
        const GENERIC = new Set([
            'watch',
            'video',
            'videos',
            'download',
            'media',
            'reel',
            'reels',
            'shorts',
            'embed',
            'live',
            'status',
            'untitled',
            'file',
            'stream',
            'clip',
            'index',
            'home',
            'page',
        ]);
        if (GENERIC.has(t))
            return true;
        // Raw URL used as a title.
        if (/^https?:\/\//.test(t))
            return true;
        // Equals the source hostname (with or without "www.").
        if (sourceUrl) {
            try {
                const host = new URL(sourceUrl).hostname.toLowerCase().replace(/^www\./, '');
                if (host.length > 0 && (t === host || t === `www.${host}`))
                    return true;
            }
            catch {
                /* relative/invalid URL - nothing to compare against */
            }
        }
        return false;
    }
    handleYtdlpLine(item, rawLine) {
        const line = rawLine.trim();
        if (line.length === 0)
            return;
        if (line.startsWith('VORTEX_DL|')) {
            const parts = line.slice('VORTEX_DL|'.length).split('|');
            const parseField = (s) => {
                if (!s || s === 'NA' || s.trim() === '')
                    return null;
                const n = Number(s);
                return Number.isFinite(n) ? n : null;
            };
            const downloaded = parseField(parts[0]);
            const total = parseField(parts[1]);
            const estimate = parseField(parts[2]);
            const speed = parseField(parts[3]);
            const eta = parseField(parts[4]);
            const effectiveTotal = total ?? estimate ?? 0;
            if (downloaded !== null)
                item.downloadedBytes = downloaded;
            if (effectiveTotal > 0) {
                item.totalBytes = effectiveTotal;
                item.totalBytesOrNull = effectiveTotal;
            }
            if (speed !== null)
                item.speedBytesPerSec = Math.round(speed);
            item.etaSeconds = eta !== null ? Math.ceil(eta) : null;
            if (item.totalBytes > 0) {
                item.progress = Math.round((item.downloadedBytes / item.totalBytes) * 1000) / 10;
            }
            item.status = 'downloading';
            item.sourceType = 'ytdlp';
            const now = Date.now();
            const last = this.lastYtdlpBroadcast.get(item.id) ?? 0;
            if (now - last >= YTDLP_PROGRESS_BROADCAST_MS) {
                this.lastYtdlpBroadcast.set(item.id, now);
                this.broadcast('downloads:progress', { items: [this.serialize(item)] });
                this.broadcastStats();
                downloadStore.scheduleSave(this.getSnapshot());
            }
            return;
        }
        if (line.startsWith('VORTEX_TITLE|')) {
            const rawTitle = line.slice('VORTEX_TITLE|'.length).trim();
            if (!rawTitle)
                return;
            // Only replace a GENERIC placeholder title (an SPA route like "watch",
            // or the bare hostname). A title the user can read is never clobbered.
            const sourceUrl = item.directUrl || item.url;
            if (this.isGenericTitle(item.title, sourceUrl)) {
                const cleanTitle = sanitizeFilename(rawTitle);
                if (cleanTitle.length > 0 && !this.isGenericTitle(cleanTitle, sourceUrl)) {
                    item.title = cleanTitle;
                    if (!item.fileName)
                        item.fileName = cleanTitle;
                    this.touch(item);
                    this.broadcast('downloads:updated', { item: this.serialize(item) });
                    downloadStore.scheduleSave(this.getSnapshot());
                }
            }
            return;
        }
        if (line.startsWith('VORTEX_POST|')) {
            item.status = 'merging';
            item.speedBytesPerSec = 0;
            item.uploadSpeedBps = 0;
            item.etaSeconds = null;
            this.touch(item);
            this.broadcast('downloads:updated', { item: this.serialize(item) });
            this.broadcastState(true);
            return;
        }
        if (line.startsWith('VORTEX_FILE|')) {
            const filePath = line.slice('VORTEX_FILE|'.length).trim();
            if (filePath) {
                item.filePath = filePath;
                item.fileName = path.basename(filePath);
            }
            return;
        }
        // Post-processing markers emitted by yt-dlp itself
        if (/^\[(Merger|ExtractAudio|FixupM3u8|Fixup|ffmpeg|VideoConvertor|Metadata)\]/i.test(line)) {
            item.status = 'merging';
            item.speedBytesPerSec = 0;
            item.etaSeconds = null;
            this.touch(item);
            this.broadcast('downloads:updated', { item: this.serialize(item) });
            this.broadcastState(true);
            // `[Merger] Merging formats into "C:\pathile.mkv"`
            const merged = line.match(/Merging formats into "(.+)"$/i);
            if (merged?.[1]) {
                item.filePath = merged[1];
                item.fileName = path.basename(merged[1]);
            }
            return;
        }
        // `[download] Destination: C:\pathile.webm`
        const dest = line.match(/^\[download\] Destination: (.+)$/i);
        if (dest?.[1]) {
            item.filePath = dest[1].trim();
            item.fileName = path.basename(item.filePath);
            return;
        }
        // `[download] C:\pathile.mp4 has already been downloaded`
        const already = line.match(/^\[download\] (.+) has already been downloaded/i);
        if (already?.[1]) {
            item.filePath = already[1].trim();
            item.fileName = path.basename(item.filePath);
            item.progress = 100;
            return;
        }
        // Standard human-readable progress line (works without --newline templates)
        this.parseHumanProgressLine(item, line);
    }
    // ------------------------------------------------------------------
    // Pause / resume / cancel / remove / shutdown
    // ------------------------------------------------------------------
    getItem(id) {
        return this.items.get(id);
    }
    /**
     * Resolve the REAL file on disk for an item. yt-dlp renames the output when
     * it merges/remuxes tracks ([Merger] Merging formats into "...") and aria2
     * may report a slightly different root name, so `item.filePath` can go
     * stale. This heals it:
     *   1. if the recorded path still exists -> use it (resolved absolute);
     *   2. otherwise scan saveDir for the `[<id6>]` marker, or a filename whose
     *      stem matches the sanitized title with a media/archive extension.
     * On success the item is updated (filePath + fileName) and persisted.
     * Returns the absolute path, or null when nothing could be found.
     */
    reconcileFilePath(item) {
        if (item.filePath && fs.existsSync(item.filePath)) {
            const resolved = path.resolve(item.filePath);
            if (resolved !== item.filePath)
                item.filePath = resolved;
            return resolved;
        }
        const dir = item.saveDir;
        if (!dir || !fs.existsSync(dir))
            return null;
        const TEMP_SUFFIXES = [
            '.aria2',
            '.part',
            '.ytdl',
            '.temp',
            '.tmp',
            '.jpg',
            '.jpeg',
            '.png',
            '.webp',
        ];
        const IMAGE_OR_TEMP = new Set(['.jpg', '.jpeg', '.png', '.webp', '.aria2', '.part', '.ytdl', '.temp', '.tmp']);
        const MEDIA_EXTS = new Set([
            '.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.m4v', '.ts', '.m3u8',
            '.mp3', '.m4a', '.aac', '.flac', '.opus', '.ogg', '.wav', '.wma',
            '.zip', '.rar', '.7z', '.tar', '.gz', '.xz', '.iso',
            '.pdf', '.epub', '.exe', '.msi', '.dmg', '.apk', '.torrent',
        ]);
        void TEMP_SUFFIXES; // documented list; matching uses IMAGE_OR_TEMP below
        const marker = `[${item.id.slice(0, 6)}]`;
        const titleStem = sanitizeFilename(item.title || '').toLowerCase();
        const titleTrimmed = titleStem.slice(0, 80);
        let entries;
        try {
            entries = fs.readdirSync(dir);
        }
        catch {
            return null;
        }
        const usable = (name) => {
            const full = path.join(dir, name);
            try {
                if (!fs.statSync(full).isFile())
                    return null;
            }
            catch {
                return null;
            }
            const ext = path.extname(name).toLowerCase();
            if (!ext || IMAGE_OR_TEMP.has(ext))
                return null;
            // Fragment leftovers like movie.mp4.part-Frag12
            if (/\.part-Frag\d+$/i.test(name))
                return null;
            return full;
        };
        // 1) Exact `[id6]` marker, preferred extension order.
        const marked = [];
        for (const name of entries) {
            if (name.includes(marker)) {
                const full = usable(name);
                if (full)
                    marked.push(full);
            }
        }
        if (marked.length > 0) {
            marked.sort((a, b) => {
                const aExt = path.extname(a).toLowerCase();
                const bExt = path.extname(b).toLowerCase();
                const aMedia = MEDIA_EXTS.has(aExt) ? 0 : 1;
                const bMedia = MEDIA_EXTS.has(bExt) ? 0 : 1;
                if (aMedia !== bMedia)
                    return aMedia - bMedia;
                try {
                    return fs.statSync(b).size - fs.statSync(a).size;
                }
                catch {
                    return 0;
                }
            });
            const resolved = path.resolve(marked[0]);
            item.filePath = resolved;
            item.fileName = path.basename(resolved);
            this.touch(item);
            this.persistImmediate();
            return resolved;
        }
        // 2) Sanitized title stem + media extension (yt-dlp may drop the marker
        //    after a merge, e.g. "Title [abc123].mp4" -> "Title.mp4").
        if (titleTrimmed.length >= 3) {
            const matches = [];
            for (const name of entries) {
                const full = usable(name);
                if (!full)
                    continue;
                const stem = path.basename(name, path.extname(name)).toLowerCase();
                if (stem.includes(titleTrimmed.slice(0, 40)) || titleTrimmed.includes(stem.slice(0, 40))) {
                    const ext = path.extname(name).toLowerCase();
                    if (MEDIA_EXTS.has(ext))
                        matches.push(full);
                }
            }
            if (matches.length > 0) {
                matches.sort((a, b) => {
                    try {
                        return fs.statSync(b).size - fs.statSync(a).size;
                    }
                    catch {
                        return 0;
                    }
                });
                const resolved = path.resolve(matches[0]);
                item.filePath = resolved;
                item.fileName = path.basename(resolved);
                this.touch(item);
                this.persistImmediate();
                return resolved;
            }
        }
        return null;
    }
    async pause(id) {
        const item = this.items.get(id);
        if (!item)
            return null;
        // An in-flight HTTP fallback aborts by throwing AbortError into its catch
        // block. Mark it paused FIRST so the catch transitions to 'paused' instead
        // of surfacing a bogus "download aborted" error to the user.
        if (this.fetchAbortControllers.has(id)) {
            this.pausedIds.add(id);
        }
        this.abortFetchFallback(id);
        if (item.engine === 'aria2' && item.aria2Gid) {
            try {
                await aria2Manager.call('aria2.forcePause', [item.aria2Gid]);
            }
            catch {
                /* GID may be gone; still mark paused */
            }
        }
        else if (item.engine === 'ytdlp') {
            this.pausedIds.add(id);
            const proc = this.activeProcesses.get(id);
            if (proc?.pid !== undefined) {
                await killProcessTreeWindows(proc.pid);
            }
        }
        item.status = 'paused';
        item.speedBytesPerSec = 0;
        item.uploadSpeedBps = 0;
        item.etaSeconds = null;
        this.touch(item);
        this.broadcast('downloads:updated', { item: this.serialize(item) });
        this.persistImmediate();
        this.onItemSettled();
        return this.serialize(item);
    }
    /** Pause every active/queued item (tray menu + desktop toolbar). */
    async pauseAll() {
        const targets = Array.from(this.items.values()).filter((i) => i.status === 'downloading' ||
            i.status === 'queued' ||
            i.status === 'fetching_meta' ||
            i.status === 'merging');
        for (const item of targets) {
            await this.pause(item.id);
        }
        return targets.length;
    }
    /** Resume every paused item (respects the concurrency limit). */
    async resumeAll() {
        const targets = Array.from(this.items.values()).filter((i) => i.status === 'paused');
        for (const item of targets) {
            await this.resume(item.id);
        }
        return targets.length;
    }
    async resume(id) {
        const item = this.items.get(id);
        if (!item)
            return null;
        if (item.status !== 'paused' && item.status !== 'error') {
            return this.serialize(item);
        }
        item.errorMessage = null;
        // Always clear both control flags first: a stale paused/cancelled marker
        // made a resumed item abort itself the moment it restarted.
        this.pausedIds.delete(id);
        this.cancelledIds.delete(id);
        // Respect the concurrency limit: requeue instead of oversubscribing.
        const limit = settingsStore.getSettings().maxConcurrentDownloads;
        if (this.activeCount() >= limit) {
            item.status = 'queued';
            this.touch(item);
            this.broadcast('downloads:updated', { item: this.serialize(item) });
            this.persistImmediate();
            this.onItemSettled();
            return this.serialize(item);
        }
        if (item.engine === 'aria2') {
            // A direct file that already fell back to the single-stream HTTP path
            // was 403'd by aria2's multi-connection request. Sending it back to
            // aria2 would just fail again - resume the fetch fallback instead.
            if (!item.aria2Gid &&
                item.kind === 'direct_file' &&
                this.httpFallbackAttempted.has(item.id)) {
                item.status = 'downloading';
                item.speedBytesPerSec = 0;
                item.etaSeconds = null;
                this.touch(item);
                this.broadcast('downloads:updated', { item: this.serialize(item) });
                void this.startHttpFetchFallback(item).catch((err) => this.markError(item, err));
                this.persistImmediate();
                this.onItemSettled();
                return this.serialize(item);
            }
            let resumed = false;
            if (item.aria2Gid) {
                try {
                    await aria2Manager.call('aria2.unpause', [item.aria2Gid]);
                    resumed = true;
                }
                catch {
                    resumed = false;
                }
            }
            if (!resumed) {
                item.status = 'queued';
                item.progress = 0;
                item.downloadedBytes = 0;
                item.speedBytesPerSec = 0;
                await this.startAria2Download(item);
            }
            else {
                item.status = 'downloading';
                this.ensurePollLoop();
            }
            this.touch(item);
            this.broadcast('downloads:updated', { item: this.serialize(item) });
            this.persistImmediate();
            this.onItemSettled();
            return this.serialize(item);
        }
        // ytdlp engine: restart the process directly. Status must be 'downloading'
        // BEFORE the spawn so the aria2 poll loop never reclaims the item, and we
        // must NOT touch/broadcast/settle twice here.
        this.pausedIds.delete(id);
        this.cancelledIds.delete(id);
        item.status = 'downloading';
        this.touch(item);
        this.persistImmediate();
        void this.startYtdlpDownload(item).catch((err) => this.markError(item, err));
        return this.serialize(item);
    }
    /** Retry = clear the error and start over from scratch. */
    async retry(id) {
        const item = this.items.get(id);
        if (!item)
            return null;
        item.status = 'paused';
        item.errorMessage = null;
        item.progress = 0;
        item.downloadedBytes = 0;
        return this.resume(id);
    }
    async remove(id, deleteFiles = false) {
        const item = this.items.get(id);
        if (!item)
            return false;
        this.cancelledIds.add(id);
        this.abortFetchFallback(id);
        if (item.engine === 'aria2' && item.aria2Gid) {
            try {
                await aria2Manager.call('aria2.forceRemove', [item.aria2Gid]);
            }
            catch {
                /* ignore */
            }
            try {
                await aria2Manager.call('aria2.removeDownloadResult', [item.aria2Gid]);
            }
            catch {
                /* ignore */
            }
        }
        else if (item.engine === 'ytdlp') {
            const proc = this.activeProcesses.get(id);
            if (proc?.pid !== undefined) {
                await killProcessTreeWindows(proc.pid);
            }
            this.activeProcesses.delete(id);
        }
        if (deleteFiles) {
            this.deleteItemFiles(item);
        }
        this.items.delete(id);
        this.broadcast('downloads:removed', { id });
        this.persistImmediate();
        this.onItemSettled();
        return true;
    }
    deleteItemFiles(item) {
        const safeTitle = sanitizeFilename(item.title || 'download');
        const candidates = [];
        if (item.filePath)
            candidates.push(item.filePath);
        if (fs.existsSync(item.saveDir)) {
            try {
                const prefix = `${safeTitle.slice(0, 140)} [${item.id.slice(0, 6)}]`;
                for (const entry of fs.readdirSync(item.saveDir)) {
                    if (entry.startsWith(prefix)) {
                        candidates.push(path.join(item.saveDir, entry));
                    }
                }
            }
            catch {
                /* ignore readdir failures */
            }
        }
        // Leftover temp artefacts produced by the engines.
        const TEMP_SUFFIXES = ['.aria2', '.part', '.ytdl', '.temp', '.tmp', '.aria2.part'];
        const withTemps = (target) => [
            target,
            ...TEMP_SUFFIXES.map((suffix) => `${target}${suffix}`),
            // yt-dlp fragment parts: <name>.part-Frag12
            ...TEMP_SUFFIXES.map((suffix) => `${target}.part${suffix}`),
        ];
        for (const target of new Set(candidates)) {
            for (const candidate of withTemps(target)) {
                try {
                    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                        fs.unlinkSync(candidate);
                    }
                }
                catch {
                    /* ignore delete failures */
                }
            }
        }
        // Sweep the directory for any remaining fragment files of this item.
        if (fs.existsSync(item.saveDir)) {
            try {
                const marker = item.id.slice(0, 6);
                for (const entry of fs.readdirSync(item.saveDir)) {
                    if (entry.includes(marker) &&
                        (entry.endsWith('.aria2') ||
                            entry.endsWith('.part') ||
                            entry.endsWith('.ytdl') ||
                            /\.part-Frag\d+$/i.test(entry))) {
                        try {
                            fs.unlinkSync(path.join(item.saveDir, entry));
                        }
                        catch {
                            /* ignore */
                        }
                    }
                }
            }
            catch {
                /* ignore readdir failures */
            }
        }
    }
    async shutdown() {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
        if (this.aggregateTimer) {
            clearTimeout(this.aggregateTimer);
            this.aggregateTimer = null;
        }
        const kills = [];
        for (const [id, proc] of this.activeProcesses) {
            if (proc.pid !== undefined)
                kills.push(killProcessTreeWindows(proc.pid));
            this.activeProcesses.delete(id);
        }
        await Promise.all(kills);
        for (const id of Array.from(this.fetchAbortControllers.keys())) {
            this.abortFetchFallback(id);
        }
        downloadStore.flush();
        this.persistImmediate();
    }
}
export const downloadManager = new DownloadManager();
