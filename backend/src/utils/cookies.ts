import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { settingsStore } from '../services/settingsStore.js';
/** Absolute path of the jar written by the extension. */
export function syncedCookiePath() {
    return path.join(CONFIG.paths.dataDir, 'browser-cookies.txt');
}
let syncStatus = { syncedAt: null, count: 0, browser: 'none' };
export function getCookieSyncStatus() {
    return { ...syncStatus };
}
/** True when the extension has written a non-empty jar that still exists. */
export function hasSyncedCookies() {
    try {
        const p = syncedCookiePath();
        return fs.existsSync(p) && fs.statSync(p).size > 0;
    }
    catch {
        return false;
    }
}
/**
 * Persist the extension-supplied Netscape jar atomically (`.tmp` + rename) and
 * record the in-memory sync status.
 */
export function writeSyncedCookies(netscapeCookies, meta) {
    const target = syncedCookiePath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    const body = netscapeCookies.startsWith('# Netscape HTTP Cookie File')
        ? netscapeCookies
        : `# Netscape HTTP Cookie File\n${netscapeCookies}`;
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, target);
    const cookieLines = body
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0 && !line.startsWith('#')).length;
    syncStatus = {
        syncedAt: Date.now(),
        count: typeof meta.count === 'number' && meta.count >= 0 ? meta.count : cookieLines,
        browser: meta.browser && meta.browser.trim().length > 0 ? meta.browser.trim() : 'extension',
    };
    return { ...syncStatus };
}
/** Remove the synced jar (used by cleanup / tests). */
export function clearSyncedCookies() {
    try {
        const p = syncedCookiePath();
        if (fs.existsSync(p))
            fs.unlinkSync(p);
    }
    catch {
        /* ignore */
    }
    syncStatus = { syncedAt: null, count: 0, browser: 'none' };
}
// ---------------------------------------------------------------------------
// yt-dlp cookie arguments
// ---------------------------------------------------------------------------
/**
 * Cookie arguments shared by the Link Grabber and the download engine.
 *
 * Priority:
 *  1. explicit cookies.txt from settings (always wins)
 *  2. extension-synced jar when `cookiesFromBrowser === 'extension'`
 *  3. `--cookies-from-browser <name>` for real browser names
 *  4. no flags
 */
export function buildCookieArgs(settings = settingsStore.getSettings()) {
    if (settings.cookiesFilePath && fs.existsSync(settings.cookiesFilePath)) {
        return ['--cookies', settings.cookiesFilePath];
    }
    if (settings.cookiesFromBrowser === 'extension') {
        if (hasSyncedCookies())
            return ['--cookies', syncedCookiePath()];
        return [];
    }
    if (settings.cookiesFromBrowser && settings.cookiesFromBrowser !== 'none') {
        return ['--cookies-from-browser', settings.cookiesFromBrowser];
    }
    return [];
}
/**
 * Fallback cookie arguments used after a browser-database failure: prefer the
 * extension-synced jar, otherwise run with no cookie flags at all.
 */
export function buildFallbackCookieArgs() {
    if (hasSyncedCookies())
        return ['--cookies', syncedCookiePath()];
    return [];
}
/**
 * True for youtube.com / youtu.be and every subdomain of either.
 *
 * IMPORTANT: authenticated YouTube sessions (SAPISID / SID / __Secure-*PSID
 * cookies in the synced jar) make YouTube serve SABR-only streaming, which
 * leaves yt-dlp with nothing but storyboard images and produces the classic
 * "Requested format is not available" error. Anonymous playback still exposes
 * full progressive + DASH formats. So YouTube URLs must NEVER receive the
 * cookie jar - this helper is the single gate for that rule.
 */
export function isYouTubeCookieBlockedUrl(url) {
    return /^https?:\/\/([\w-]+\.)?(youtube\.com|youtu\.be)\//i.test(url);
}
const COOKIE_FAILURE_RE = /Could not copy .* cookie database|DPAPI|App-Bound|could not find .* cookies/i;
/** True when yt-dlp stderr indicates a browser cookie DB extraction failure. */
export function isCookieExtractionFailure(message) {
    return COOKIE_FAILURE_RE.test(message);
}
export const COOKIE_FALLBACK_HINT = ' (Tip: Enable Extension Cookie Sync in Brave/Chrome/Edge, or use Firefox / cookies.txt in Settings)';
/** Appends an actionable hint to cookie-database errors. */
export function withCookieHint(message) {
    if (isCookieExtractionFailure(message) ||
        /cookie[s]? (database|store|lock)/i.test(message)) {
        return `${message}${COOKIE_FALLBACK_HINT}`;
    }
    return message;
}
