import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG } from '../config.js';
/** Keys that are actually persisted to disk. */
const PERSISTED_KEYS = [
    'downloadsDir',
    'maxConcurrentDownloads',
    'organizeByType',
    'speedLimitKbps',
    'cookiesFromBrowser',
    'cookiesFilePath',
    'autoGrabClipboard',
    'closeToTray',
    'startWithWindows',
    'startMinimized',
    'minimizeToTray',
    'showConfirmPopup',
    'showCompletionPopup',
    'desktopNotifications',
    'interceptAllDownloads',
];
export const COOKIE_BROWSERS = ['extension', 'none', 'firefox', 'edge', 'chrome', 'brave'];
export const DEFAULT_MAX_CONCURRENT = 3;
export const MIN_MAX_CONCURRENT = 1;
export const MAX_MAX_CONCURRENT = 8;
export function defaultDownloadDir() {
    try {
        return path.resolve(path.join(os.homedir(), 'Downloads', 'VortexGrab'));
    }
    catch {
        return CONFIG.paths.downloads;
    }
}
function defaultSettings() {
    return {
        downloadsDir: defaultDownloadDir(),
        downloadDir: defaultDownloadDir(),
        maxConcurrentDownloads: DEFAULT_MAX_CONCURRENT,
        organizeByType: true,
        speedLimitKbps: 0,
        cookiesFromBrowser: 'extension',
        cookiesFilePath: null,
        autoGrabClipboard: false,
        closeToTray: true,
        startWithWindows: false,
        startMinimized: false,
        minimizeToTray: false,
        showConfirmPopup: true,
        showCompletionPopup: true,
        desktopNotifications: true,
        interceptAllDownloads: true,
    };
}
export function clampConcurrency(value) {
    if (!Number.isFinite(value))
        return DEFAULT_MAX_CONCURRENT;
    const rounded = Math.round(value);
    if (rounded < MIN_MAX_CONCURRENT)
        return MIN_MAX_CONCURRENT;
    if (rounded > MAX_MAX_CONCURRENT)
        return MAX_MAX_CONCURRENT;
    return rounded;
}
function clampSpeedLimit(value) {
    if (!Number.isFinite(value) || value < 0)
        return 0;
    return Math.min(Math.round(value), 10 * 1024 * 1024);
}
export function normalizeBrowser(value) {
    // Stage 8: the default is the extension auto-sync channel so Brave/Chrome/
    // Edge users get working cookies without touching a browser profile.
    if (typeof value !== 'string')
        return 'extension';
    const lower = value.trim().toLowerCase();
    if (lower === '')
        return 'extension';
    if (lower === 'null' || lower === 'false')
        return 'extension';
    if (lower === 'none')
        return 'none';
    return COOKIE_BROWSERS.includes(lower) ? lower : 'extension';
}
function normalizeBool(value, fallback) {
    if (typeof value === 'boolean')
        return value;
    if (value === 'true')
        return true;
    if (value === 'false')
        return false;
    return fallback;
}
function ensureDirectory(dir) {
    const resolved = path.resolve(dir);
    fs.mkdirSync(resolved, { recursive: true });
    return resolved;
}
export const DOWNLOAD_CATEGORIES = [
    'Videos',
    'Music & Audio',
    'Torrents',
    'Programs & Archives',
    'Documents',
    'Other',
];
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'flac', 'wav', 'aac', 'ogg', 'opus', 'wma']);
const VIDEO_EXTS = new Set(['mp4', 'mkv', 'webm', 'avi', 'mov', 'flv', 'wmv', 'ts', 'm4v']);
const PROGRAM_EXTS = new Set([
    'exe', 'msi', 'zip', 'rar', '7z', 'tar', 'gz', 'xz', 'iso', 'dmg', 'apk',
    'deb', 'appimage', 'bin',
]);
const DOCUMENT_EXTS = new Set([
    'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'epub',
    'md', 'rtf',
]);
function extOf(filename, url) {
    const pick = (value) => {
        if (!value)
            return '';
        const match = /\.([a-z0-9]{1,8})$/i.exec(value.split(/[?#]/)[0]?.trim() ?? '');
        return match ? match[1].toLowerCase() : '';
    };
    return pick(filename) || pick(url);
}
/**
 * Classify a download into its smart subfolder from every available hint.
 * Order of precedence: torrent > audio > video > programs > documents > other.
 */
export function classifyDownloadFolder(input) {
    const source = (input.sourceType ?? '').toLowerCase();
    const url = input.url ?? '';
    const mime = (input.mime ?? '').toLowerCase();
    const ext = extOf(input.filename, url);
    const label = (input.formatLabel ?? '').toLowerCase();
    // 1. Torrents
    if (source === 'aria2_torrent' ||
        source === 'aria2_magnet' ||
        ext === 'torrent' ||
        /^magnet:/i.test(url)) {
        return 'Torrents';
    }
    // 2. Music & Audio
    if (mime.startsWith('audio/') ||
        AUDIO_EXTS.has(ext) ||
        /(?:\b|_)(audio|mp3|m4a)(?:\b|_)/.test(label)) {
        return 'Music & Audio';
    }
    // 3. Videos: yt-dlp output that is NOT audio-only, video/* mime, m3u8 or
    //    a known video extension.
    const audioOnly = /audio only|audio_only|mp3|m4a/.test(label);
    if ((source === 'ytdlp' && !audioOnly) ||
        mime.startsWith('video/') ||
        /\.m3u8([?#]|$)/i.test(url) ||
        VIDEO_EXTS.has(ext)) {
        return 'Videos';
    }
    // 4. Programs & Archives
    if (PROGRAM_EXTS.has(ext))
        return 'Programs & Archives';
    // 5. Documents
    if (DOCUMENT_EXTS.has(ext))
        return 'Documents';
    return 'Other';
}
class SettingsStore {
    filePath;
    settings;
    constructor() {
        this.filePath = path.join(CONFIG.paths.dataDir, 'settings.json');
        this.settings = this.load();
    }
    getFilePath() {
        return this.filePath;
    }
    load() {
        const fallback = defaultSettings();
        try {
            if (!fs.existsSync(this.filePath))
                return fallback;
            const raw = fs.readFileSync(this.filePath, 'utf8');
            const parsed = JSON.parse(raw);
            const dirCandidate = typeof parsed.downloadsDir === 'string' && parsed.downloadsDir.trim().length > 0
                ? parsed.downloadsDir
                : typeof parsed.downloadDir === 'string' && parsed.downloadDir.trim().length > 0
                    ? parsed.downloadDir
                    : null;
            const downloadsDir = dirCandidate ? path.resolve(dirCandidate.trim()) : fallback.downloadsDir;
            const cookiesFilePath = typeof parsed.cookiesFilePath === 'string' && parsed.cookiesFilePath.trim().length > 0
                ? path.resolve(parsed.cookiesFilePath.trim())
                : null;
            return {
                downloadsDir,
                downloadDir: downloadsDir,
                maxConcurrentDownloads: typeof parsed.maxConcurrentDownloads === 'number'
                    ? clampConcurrency(parsed.maxConcurrentDownloads)
                    : fallback.maxConcurrentDownloads,
                organizeByType: normalizeBool(parsed.organizeByType, fallback.organizeByType),
                speedLimitKbps: typeof parsed.speedLimitKbps === 'number'
                    ? clampSpeedLimit(parsed.speedLimitKbps)
                    : fallback.speedLimitKbps,
                cookiesFromBrowser: normalizeBrowser(parsed.cookiesFromBrowser),
                cookiesFilePath,
                autoGrabClipboard: normalizeBool(parsed.autoGrabClipboard, fallback.autoGrabClipboard),
                closeToTray: normalizeBool(parsed.closeToTray, fallback.closeToTray),
                startWithWindows: normalizeBool(parsed.startWithWindows, fallback.startWithWindows),
                startMinimized: normalizeBool(parsed.startMinimized, fallback.startMinimized),
                minimizeToTray: normalizeBool(parsed.minimizeToTray, fallback.minimizeToTray),
                showConfirmPopup: normalizeBool(parsed.showConfirmPopup, fallback.showConfirmPopup),
                showCompletionPopup: normalizeBool(parsed.showCompletionPopup, fallback.showCompletionPopup),
                desktopNotifications: normalizeBool(parsed.desktopNotifications, fallback.desktopNotifications),
                interceptAllDownloads: normalizeBool(parsed.interceptAllDownloads, fallback.interceptAllDownloads),
            };
        }
        catch (err) {
            console.warn(`[settings] could not read settings.json, using defaults: ${err instanceof Error ? err.message : String(err)}`);
            return fallback;
        }
    }
    /** Atomic write: full payload to `.tmp`, then renameSync over the target. */
    persist(next) {
        const dir = path.dirname(this.filePath);
        fs.mkdirSync(dir, { recursive: true });
        const payload = {};
        for (const key of PERSISTED_KEYS)
            payload[key] = next[key];
        const tmpPath = `${this.filePath}.tmp`;
        fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}
`, 'utf8');
        fs.renameSync(tmpPath, this.filePath);
    }
    getSettings() {
        return { ...this.settings };
    }
    /**
     * Merge a partial patch into the persisted settings. Directory values are
     * validated by actually creating them (recursive mkdir).
     */
    updateSettings(patch) {
        const next = { ...this.settings };
        const dirPatch = patch.downloadsDir ?? patch.downloadDir;
        if (dirPatch !== undefined && dirPatch !== null) {
            const candidate = String(dirPatch).trim();
            if (candidate.length === 0) {
                throw new Error('downloadsDir must not be empty');
            }
            let resolved;
            try {
                resolved = ensureDirectory(candidate);
            }
            catch (err) {
                throw new Error(`Cannot create downloadsDir "${candidate}": ${err instanceof Error ? err.message : String(err)}`);
            }
            const stat = fs.statSync(resolved);
            if (!stat.isDirectory()) {
                throw new Error(`downloadsDir is not a directory: ${resolved}`);
            }
            next.downloadsDir = resolved;
            next.downloadDir = resolved;
        }
        if (patch.maxConcurrentDownloads !== undefined) {
            next.maxConcurrentDownloads = clampConcurrency(patch.maxConcurrentDownloads);
        }
        if (patch.organizeByType !== undefined) {
            next.organizeByType = normalizeBool(patch.organizeByType, next.organizeByType);
        }
        if (patch.speedLimitKbps !== undefined) {
            next.speedLimitKbps = clampSpeedLimit(patch.speedLimitKbps);
        }
        if (patch.cookiesFromBrowser !== undefined) {
            next.cookiesFromBrowser = normalizeBrowser(patch.cookiesFromBrowser);
        }
        if (patch.cookiesFilePath !== undefined) {
            if (patch.cookiesFilePath === null || String(patch.cookiesFilePath).trim() === '') {
                next.cookiesFilePath = null;
            }
            else {
                next.cookiesFilePath = path.resolve(String(patch.cookiesFilePath).trim());
            }
        }
        if (patch.autoGrabClipboard !== undefined) {
            next.autoGrabClipboard = normalizeBool(patch.autoGrabClipboard, next.autoGrabClipboard);
        }
        if (patch.closeToTray !== undefined) {
            next.closeToTray = normalizeBool(patch.closeToTray, next.closeToTray);
        }
        // Stage 7 boolean flags: every one is a simple normalized boolean.
        const boolFlags = [
            'startWithWindows',
            'startMinimized',
            'minimizeToTray',
            'showConfirmPopup',
            'showCompletionPopup',
            'desktopNotifications',
            'interceptAllDownloads',
        ];
        for (const flag of boolFlags) {
            if (patch[flag] !== undefined) {
                next[flag] = normalizeBool(patch[flag], next[flag]);
            }
        }
        next.downloadDir = next.downloadsDir;
        this.persist(next);
        this.settings = next;
        return { ...this.settings };
    }
    /**
     * Resolve the effective output directory for a download. Stage 8: when
     * `organizeByType` is enabled the download ALWAYS routes into
     * `<baseDir>/<Smart Subfolder>` (unless baseDir already ends with that
     * subfolder, preventing double nesting). The directory is created
     * recursively on every call.
     */
    resolveOutputDir(opts) {
        const base = opts.explicit && opts.explicit.trim().length > 0
            ? path.resolve(opts.explicit.trim())
            : this.settings.downloadsDir;
        let target = base;
        if (this.settings.organizeByType) {
            const subfolder = classifyDownloadFolder({
                sourceType: opts.sourceType,
                mime: opts.mime,
                filename: opts.filename,
                url: opts.url,
                formatLabel: opts.formatLabel,
            });
            // Legacy fallbacks when richer hints are unavailable.
            const resolvedCategory = subfolder === 'Other' && (opts.kind || opts.ext)
                ? this.legacyCategoryFallback(opts.kind, opts.ext)
                : subfolder;
            const folderName = resolvedCategory;
            // Avoid category double-nesting: if the chosen base already IS a known
            // category folder (e.g. the user edited the path to .../Other in the
            // Confirm Window), never append another category (`.../Other/Videos`).
            const baseTail = path.basename(base).toLowerCase();
            const alreadyNested = DOWNLOAD_CATEGORIES.some((category) => category.toLowerCase() === baseTail);
            target = alreadyNested ? base : path.join(base, folderName);
        }
        fs.mkdirSync(target, { recursive: true });
        return target;
    }
    legacyCategoryFallback(kind, ext) {
        const e = (ext ?? '').toLowerCase();
        if (kind === 'torrent_magnet' || kind === 'torrent_file' || e === 'torrent') {
            return 'Torrents';
        }
        if (kind === 'video_platform' || kind === 'hls_stream')
            return 'Videos';
        return 'Other';
    }
}
export const settingsStore = new SettingsStore();
