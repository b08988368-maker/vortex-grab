import { CONFIG } from '../config.js';
import { execBinary } from '../utils/exec.js';
import { grabCache } from '../utils/grabCache.js';
import { classifyUrl } from './urlClassifier.js';
import { probeDirectOrStream, probeHlsPlaylist } from './directProber.js';
import { normalizeYtdlpOutput } from './formatNormalizer.js';
import { settingsStore } from './settingsStore.js';
import { buildCookieArgs, buildFallbackCookieArgs, isCookieExtractionFailure, isYouTubeCookieBlockedUrl, withCookieHint, } from '../utils/cookies.js';
import type { GrabInput, ProbeHeaders } from '../types/grab.js';
// Windows Defender cold-start of yt-dlp.exe plus network extraction needs
// generous headroom; 25s was too tight on first run of a session.
const YTDLP_TIMEOUT_MS = 60000;
const MAX_MAGNET_HASH_PROBE = 40;
const BATCH_CONCURRENCY = 3;
const BATCH_MAX_URLS = 10;
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function magnetResult(url, infoHash, displayName) {
    const hash = infoHash ?? url.match(/urn:btih:([a-zA-Z0-9]+)/i)?.[1] ?? '';
    const title = displayName?.trim() || (hash ? `Magnet (${hash.slice(0, 8)})` : 'Magnet Link');
    const quality = {
        id: 'torrent',
        label: 'Torrent / Magnet Download',
        kind: 'torrent',
        height: null,
        width: null,
        fps: null,
        ext: 'torrent',
        vcodec: null,
        acodec: null,
        filesize: null,
        tbr: null,
        needsMerge: false,
        directUrl: url,
        filesizeBytes: null,
        formatNote: 'magnet',
        hasAudio: false,
        hasVideo: false,
    };
    return {
        url,
        kind: 'torrent_magnet',
        title,
        thumbnail: null,
        duration: null,
        uploader: null,
        extractor: 'magnet',
        ...(infoHash ? { infoHash } : {}),
        qualities: [quality],
    };
}
/**
 * True for youtube.com / youtu.be / any subdomain of either.
 * Delegates to the single shared gate in utils/cookies.ts so the
 * "never send cookies to YouTube" rule can never drift between modules.
 */
export const isYoutubeUrl = isYouTubeCookieBlockedUrl;
/**
 * Hosts where yt-dlp has a purpose-built extractor. A generic HTTP probe
 * against these ALWAYS returns the page's HTML shell, so probing them just
 * burns 2-12 s before the real extraction starts.
 */
const PLATFORM_HOST_RE = /(^|\.)(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|vimeo\.com|twitch\.tv|twitter\.com|x\.com|facebook\.com|reddit\.com|dailymotion\.com|kick\.com|rumble\.com|bilibili\.com)$/i;
/** True when the URL is on a known video-platform host. */
export function isKnownPlatformHost(url) {
    try {
        const host = new URL(url).hostname.toLowerCase();
        return PLATFORM_HOST_RE.test(host);
    }
    catch {
        return false;
    }
}
export function buildYtdlpArgs(input) {
    const args = [
        '--dump-single-json',
        '--no-playlist',
        '--no-warnings',
        '--no-check-certificates',
        '--skip-download',
        '--no-write-subs',
        '--no-write-auto-subs',
        '--extractor-retries',
        '2',
        '--socket-timeout',
        '15',
    ];
    // Cookies are never sent to YouTube: an authenticated session switches the
    // player to SABR-only streaming, yt-dlp then sees no downloadable format and
    // fails with "Requested format is not available". Anonymous requests expose
    // the full progressive/DASH format set. Every other host keeps its jar
    // (age-gated / members-only / CDN-protected media still needs it).
    const youtube = isYoutubeUrl(input.url);
    if (!youtube) {
        args.push(...(input.cookieArgsOverride ?? buildCookieArgs()));
    }
    const limitKbps = settingsStore.getSettings().speedLimitKbps;
    if (limitKbps > 0) {
        args.push('--limit-rate', `${limitKbps}K`);
    }
    // YouTube's InnerTube extractor negotiates its own client UA/headers.
    // Overriding --user-agent or --referer with a browser desktop UA makes the
    // extractor drop formats (or fail outright) and yields the classic
    // "Requested format is not available" error. Cookie handling is also
    // skipped for YouTube above (see the cookie push for the full rationale).
    if (!youtube) {
        if (input.userAgent) {
            args.push('--user-agent', input.userAgent);
        }
        if (input.referer) {
            args.push('--referer', input.referer);
        }
    }
    args.push(input.url);
    return args;
}
function isUnsupportedUrlError(err) {
    const message = err instanceof Error ? err.message : String(err);
    return /unsupported url/i.test(message);
}
/**
 * Public (cookie-free) header hints. These are copied into GrabResult.headers
 * and handed to yt-dlp, so raw cookies must never appear here.
 */
function headersOf(input) {
    if (!input.referer && !input.userAgent)
        return undefined;
    return {
        ...(input.referer ? { referer: input.referer } : {}),
        ...(input.userAgent ? { userAgent: input.userAgent } : {}),
    };
}
/**
 * Full probe headers for directProber (referer + userAgent + cookie).
 * The cookie is ONLY for HTTP probing of CDN-protected media; it never
 * reaches GrabResult.headers, yt-dlp, or YouTube URLs.
 */
function probeHeadersOf(input: GrabInput): ProbeHeaders | undefined {
    const out: ProbeHeaders = {};
    if (input.referer)
        out.referer = input.referer;
    if (input.userAgent)
        out.userAgent = input.userAgent;
    // YouTube must never receive cookies: an authenticated jar switches the
    // player to SABR-only streaming and formats silently disappear.
    if (input.cookie && !isYoutubeUrl(input.url))
        out.cookie = input.cookie;
    if (Object.keys(out).length === 0)
        return undefined;
    return out;
}
const HTML_FETCH_TIMEOUT_MS = 8000;
const HTML_MAX_BYTES = 512 * 1024;
const HTML_IFRAME_YTDLP_TIMEOUT_MS = 20000;
const HTML_MAX_CANDIDATES = 4;
const HTML_MAX_IFRAMES = 3;
const HTML_MIN_MEDIA_BYTES = 100_000; // 100 KB
const HTML_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/** True when a probe result is really an HTML page, not media. */
function looksLikeHtml(probed) {
    const quality = probed.qualities[0];
    return ((quality?.ext ?? '').toLowerCase() === 'html' ||
        (probed.title ?? '').toLowerCase().endsWith('.html') ||
        ((quality?.formatNote ?? '').toLowerCase().includes('text/html')));
}
/** Read at most `maxBytes` from a Response body as UTF-8 text. */
async function readHtmlCapped(res, maxBytes) {
    if (!res.body)
        return '';
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            chunks.push(value);
            total += value.length;
            if (total >= maxBytes) {
                await reader.cancel().catch(() => { });
                break;
            }
        }
    }
    catch {
        /* keep whatever was already read */
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
    }
    return new TextDecoder('utf-8').decode(merged.subarray(0, Math.min(total, maxBytes)));
}
/** Undo the HTML/JSON escaping that hides real media URLs in page source. */
function decodeHtmlEntities(value) {
    return value
        .replace(/\\\//g, '/')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#0*39;/g, "'")
        .replace(/&#x27;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>');
}
const HTML_NOISE_FRAGMENTS = [
    '/preview',
    '/thumb',
    '/avatar',
    '/banner',
    '/hero',
    '/bg-video',
    '/background',
    '/pixel',
    '/favicon',
    '/sprite',
    '/logo',
    '/icon',
];
const HTML_BAD_EXTENSIONS_RE = /\.(?:js|css|png|jpe?g|gif|svg|webp|woff2?|ttf|eot|ico|map)(?:[?#]|$)/i;
const HTML_KNOWN_EMBED_HOSTS_RE = new RegExp('(?:^|\\.)(' +
    [
        'youtube\\.com',
        'youtube-nocookie\\.com',
        'youtu\\.be',
        'player\\.vimeo\\.com',
        'vimeo\\.com',
        'dailymotion\\.com',
        'dai\\.ly',
        'twitch\\.tv',
        'player\\.twitch\\.tv',
        'facebook\\.com',
        'fb\\.watch',
        'streamable\\.com',
        'rumble\\.com',
        'bitchute\\.com',
        'odysee\\.com',
        'brightcove\\.net',
        'jwplayer\\.com',
        'wistia\\.com',
        'wistia\\.net',
        'vidyard\\.com',
        'loom\\.com',
        'sendvid\\.com',
        'ok\\.ru',
        'vk\\.com',
        'tiktok\\.com',
        'instagram\\.com',
        'twitter\\.com',
        'x\\.com',
    ].join('|') +
    ')$', 'i');
/** Resolve a raw candidate against the page URL; reject useless schemes. */
function resolveHtmlCandidate(raw, pageUrl) {
    const trimmed = decodeHtmlEntities(raw).trim();
    if (!trimmed)
        return null;
    if (/^(?:blob|data|javascript|mailto|tel|about):/i.test(trimmed))
        return null;
    if (trimmed.startsWith('#') || trimmed.startsWith('//')) {
        if (trimmed.startsWith('//')) {
            try {
                const page = new URL(pageUrl);
                return `${page.protocol}${trimmed}`;
            }
            catch {
                return null;
            }
        }
        return null;
    }
    let absolute;
    try {
        absolute = new URL(trimmed, pageUrl);
    }
    catch {
        return null;
    }
    if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:')
        return null;
    const lower = absolute.href.toLowerCase();
    if (HTML_BAD_EXTENSIONS_RE.test(lower))
        return null;
    if (HTML_NOISE_FRAGMENTS.some((frag) => lower.includes(frag)))
        return null;
    return absolute.href;
}
/** Decode the page's <title> so extracted results carry a human name. */
function htmlPageTitle(html) {
    const m = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(html);
    if (!m)
        return null;
    const decoded = decodeHtmlEntities(m[1]).replace(/\s+/g, ' ').trim();
    return decoded.length > 0 ? decoded : null;
}
const GENERIC_MEDIA_TITLES = new Set(['master', 'playlist', 'index', 'video', 'download', 'media', 'stream', 'manifest']);
function isGenericMediaTitle(title) {
    if (!title)
        return true;
    const normalized = title.toLowerCase().replace(/\.(?:m3u8|mpd|mp4|webm|mkv|mov|bin)$/i, '').trim();
    return (normalized.length === 0 ||
        GENERIC_MEDIA_TITLES.has(normalized) ||
        /^(?:hls|dash|direct|video|media)\s+stream$/i.test(normalized));
}
/**
 * Collect every media URL candidate from a page's HTML, in priority order:
 *   1. explicit .m3u8/.mpd stream URLs (absolute or relative, escaped or not)
 *   2. og:video / og:video:url / og:video:secure_url and JSON-LD contentUrl
 *   3. <video src> / <source src> / src|file|url keys pointing at .mp4/.webm
 *   4. <iframe src> of known video/embed hosts (max 3)
 */
function collectHtmlMediaCandidates(html, pageUrl) {
    const streams = [];
    const videos = [];
    const iframes = [];
    const push = (list, raw) => {
        const resolved = resolveHtmlCandidate(raw, pageUrl);
        if (resolved && !list.includes(resolved))
            list.push(resolved);
    };
    // --- 1) explicit stream URLs (absolute first, then relative in attributes)
    const absoluteStreamRe = /https?:\/\/[^\s"'<>()\\]+?\.(?:m3u8|mpd)(?:\?[^\s"'<>()\\]*)?/gi;
    for (const raw of html.match(absoluteStreamRe) ?? [])
        push(streams, raw);
    const relativeStreamRe = /(?:src|file|url|hls|stream|manifest)\s*[:=]\s*["']([^"']*?\.(?:m3u8|mpd)(?:\?[^"']*)?)["']/gi;
    let relMatch;
    while ((relMatch = relativeStreamRe.exec(html)) !== null)
        push(streams, relMatch[1]);
    // JSON config keys (JS-escaped source like {"hls":"http:\/\/...\/master"})
    // that point at a playlist under ANY path shape - the Content-Type branch
    // of the prober still resolves them as HLS.
    const jsonStreamRe = /["'](?:hls|stream|manifest|playlist|sourceUrl|playbackUrl)["']\s*:\s*["']([^"']{4,600}?)["']/gi;
    let jsonMatch;
    while ((jsonMatch = jsonStreamRe.exec(html)) !== null) {
        const raw = jsonMatch[1];
        // Only URL-ish values: absolute http(s) after unescaping, or a path.
        const decoded = decodeHtmlEntities(raw).trim();
        if (!/^(?:https?:\/\/|\/|\.\/)/i.test(decoded))
            continue;
        push(streams, raw);
    }
    // --- 2) OpenGraph video tags + JSON-LD contentUrl
    const ogRe = /<meta[^>]+property=["']og:video(?::(?:url|secure_url))?["'][^>]+content=["']([^"']+)["']/gi;
    let ogMatch;
    while ((ogMatch = ogRe.exec(html)) !== null)
        push(videos, ogMatch[1]);
    // Same tag with attributes reversed (content before property).
    const ogReRev = /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:video(?::(?:url|secure_url))?["']/gi;
    let ogRevMatch;
    while ((ogRevMatch = ogReRev.exec(html)) !== null)
        push(videos, ogRevMatch[1]);
    const jsonLdRe = /["']contentUrl["']\s*:\s*["']([^"']+)["']/gi;
    let jsonLdMatch;
    while ((jsonLdMatch = jsonLdRe.exec(html)) !== null)
        push(videos, jsonLdMatch[1]);
    // --- 3) <video src> / <source src> / src|file|url keys -> mp4/webm/mkv/mov
    const videoTagRe = /<(?:video|source)\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi;
    let videoMatch;
    while ((videoMatch = videoTagRe.exec(html)) !== null)
        push(videos, videoMatch[1]);
    const videoKeyRe = /(?:src|file|url|contentUrl)\s*[:=]\s*["']([^"']*?\.(?:mp4|webm|mkv|mov)(?:\?[^"']*)?)["']/gi;
    let videoKeyMatch;
    while ((videoKeyMatch = videoKeyRe.exec(html)) !== null)
        push(videos, videoKeyMatch[1]);
    // Absolute mp4/webm URLs anywhere (last resort for this tier).
    const absoluteVideoRe = /https?:\/\/[^\s"'<>()\\]+?\.(?:mp4|webm|mkv|mov)(?:\?[^\s"'<>()\\]*)?/gi;
    for (const raw of html.match(absoluteVideoRe) ?? [])
        push(videos, raw);
    // --- 4) <iframe src> embeds (known hosts or embed-y paths, max 3)
    const iframeRe = /<iframe\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi;
    let iframeMatch;
    while ((iframeMatch = iframeRe.exec(html)) !== null) {
        const resolved = resolveHtmlCandidate(iframeMatch[1], pageUrl);
        if (!resolved)
            continue;
        let host = '';
        let pathname = '';
        try {
            const parsed = new URL(resolved);
            host = parsed.hostname;
            pathname = parsed.pathname;
        }
        catch {
            continue;
        }
        const embedLike = HTML_KNOWN_EMBED_HOSTS_RE.test(host) ||
            /(?:^|\/)(?:embed|player|video|watch|v|e)(?:\/|$)/i.test(pathname);
        if (!embedLike)
            continue;
        if (iframes.includes(resolved))
            continue;
        iframes.push(resolved);
        if (iframes.length >= HTML_MAX_IFRAMES)
            break;
    }
    return { streams, videos, iframes };
}
/** True when a probed candidate is a usable media result (not an HTML page). */
function isUsableHtmlProbe(probed, candidateUrl) {
    const quality = probed.qualities[0];
    const ext = (quality?.ext ?? '').toLowerCase();
    if (ext === 'html' || looksLikeHtml(probed))
        return false;
    if (probed.kind === 'hls_stream' || probed.kind === 'torrent_file')
        return true;
    const size = quality?.filesize ?? null;
    if (size === null)
        return true;
    if (size >= HTML_MIN_MEDIA_BYTES)
        return true;
    return /\.(?:mp4|webm|mkv|mov|m3u8|mpd)(?:[?#]|$)/i.test(candidateUrl);
}
/**
 * Universal HTML media extraction.
 *
 * Fetches the page, then probes every embedded media candidate it can find
 * (HLS/DASH URLs, og:video, JSON-LD, <video>/<source>, video iframes) and
 * returns the first result that is genuinely downloadable. Returns null when
 * the page really has no media - the caller then reports a clear error
 * instead of ever handing the raw HTML to a downloader (10 KB .bin trap).
 */
async function extractMediaFromHtml(pageUrl, headers) {
    let html = '';
    // YouTube never receives cookies (see probeHeadersOf) - same guard here.
    const pageCookie = headers?.cookie && !isYoutubeUrl(pageUrl) ? headers.cookie : undefined;
    try {
        const res = await fetch(pageUrl, {
            method: 'GET',
            headers: {
                'User-Agent': headers?.userAgent ?? HTML_UA,
                Accept: 'text/html,application/xhtml+xml,*/*',
                ...(headers?.referer ? { Referer: headers.referer } : {}),
                ...(pageCookie ? { Cookie: pageCookie } : {}),
            },
            redirect: 'follow',
            signal: AbortSignal.timeout(HTML_FETCH_TIMEOUT_MS),
        });
        if (!res.ok)
            return null;
        const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
        // Non-HTML body: the caller mis-detected a media/archive URL as a page.
        if (contentType && !contentType.includes('html') && !contentType.includes('xml') && !contentType.includes('text/plain')) {
            try {
                await res.body?.cancel();
            }
            catch {
                /* already gone */
            }
            return null;
        }
        html = await readHtmlCapped(res, HTML_MAX_BYTES);
    }
    catch {
        return null;
    }
    if (!html)
        return null;
    const pageTitle = htmlPageTitle(html);
    const { streams, videos, iframes } = collectHtmlMediaCandidates(html, pageUrl);
    const candidateHeaders = {
        referer: pageUrl,
        ...(headers?.userAgent ? { userAgent: headers.userAgent } : {}),
        ...(pageCookie ? { cookie: pageCookie } : {}),
    };
    // Streams first (HLS/DASH are the highest-value finds), then video files.
    const ordered = [...streams, ...videos].slice(0, HTML_MAX_CANDIDATES);
    for (const candidate of ordered) {
        const initialKind = /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(candidate)
            ? 'hls_stream'
            : 'direct_file';
        try {
            let probed;
            if (initialKind === 'hls_stream' && /\.m3u8(?:[?#]|$)/i.test(candidate)) {
                // Extensionless playlists are handled inside probeDirectOrStream via
                // its Content-Type mpegurl branch.
                probed = await probeHlsPlaylist(new URL(candidate), {
                    'User-Agent': headers?.userAgent ?? HTML_UA,
                    Accept: '*/*',
                    ...(pageUrl ? { Referer: pageUrl } : {}),
                    ...(pageCookie ? { Cookie: pageCookie } : {}),
                }, candidateHeaders);
            }
            else {
                probed = await probeDirectOrStream(candidate, initialKind, candidateHeaders);
            }
            if (!isUsableHtmlProbe(probed, candidate))
                continue;
            const title = pageTitle && isGenericMediaTitle(probed.title) ? pageTitle : probed.title;
            return { ...probed, url: candidate, title: title ?? probed.title };
        }
        catch {
            /* try the next candidate */
        }
    }
    // No direct stream worked: let yt-dlp try the video iframes (max 2).
    for (const iframeUrl of iframes.slice(0, 2)) {
        try {
            const { stdout } = await execBinary(CONFIG.paths.ytdlp, buildYtdlpArgs({
                url: iframeUrl,
                ...(pageUrl ? { referer: pageUrl } : {}),
                ...(headers?.userAgent ? { userAgent: headers.userAgent } : {}),
            }), HTML_IFRAME_YTDLP_TIMEOUT_MS);
            const parsed = JSON.parse(stdout.trim());
            const normalized = normalizeYtdlpOutput(parsed, iframeUrl, {
                ...(pageUrl ? { referer: pageUrl } : {}),
                ...(headers?.userAgent ? { userAgent: headers.userAgent } : {}),
            });
            if ((normalized.qualities?.length ?? 0) > 0) {
                return {
                    ...normalized,
                    title: pageTitle && isGenericMediaTitle(normalized.title) ? pageTitle : normalized.title,
                };
            }
        }
        catch {
            /* next iframe */
        }
    }
    return null;
}
// ---------------------------------------------------------------------------
// LinkGrabber
// ---------------------------------------------------------------------------
class LinkGrabber {
    /**
     * In-flight extraction registry. A background prefetch (triggered by the
     * extension) and a user click for the same URL share ONE yt-dlp spawn.
     */
    inFlight = new Map();
    async grab(input) {
        const startedAt = performance.now();
        const key = grabCache.makeKey(input.url, input.referer);
        // A bypassCache request must still honour an already running extraction.
        const existing = this.inFlight.get(key);
        if (existing) {
            const shared = await existing;
            return {
                result: shared.result,
                cached: shared.cached,
                durationMs: Math.round(performance.now() - startedAt),
            };
        }
        const task = (async () => {
            const { result, cached } = await grabCache.getOrLoad(key, () => this.extract(input), input.bypassCache === true);
            return { result, cached, durationMs: Math.round(performance.now() - startedAt) };
        })();
        this.inFlight.set(key, task);
        try {
            return await task;
        }
        catch (err) {
            throw err instanceof Error ? err : new Error(String(err));
        }
        finally {
            this.inFlight.delete(key);
        }
    }
    async extract(input) {
        const classified = classifyUrl(input.url);
        // --- Magnet: no network call at all ---
        if (classified.kind === 'torrent_magnet') {
            return magnetResult(input.url, classified.infoHash, classified.displayName);
        }
        // --- HLS / direct file / torrent file: probe over HTTP ---
        if (classified.kind === 'hls_stream' ||
            classified.kind === 'direct_file' ||
            classified.kind === 'torrent_file') {
            return probeDirectOrStream(input.url, classified.kind, probeHeadersOf(input));
        }
        // --- Extensionless HLS/DASH rescue ----------------------------------
        // A URL like /stream/master?token=xyz has no playlist extension, so the
        // classifier calls it video_platform. But yt-dlp's generic extractor
        // would hand back the playlist itself as a "video" with zero height
        // information. One cheap probe: when the server says mpegurl or dash+xml
        // we parse the real playlist instead (extensionless HLS).
        //
        // KNOWN VIDEO PLATFORMS skip this probe entirely: YouTube/TikTok/Twitch
        // etc. always 200 an HTML shell here, and the HEAD+GET-Range round trip
        // cost up to 12 s of dead time before yt-dlp ever started.
        if (/^https?:/i.test(input.url) && !isKnownPlatformHost(input.url)) {
            try {
                const probed = await probeDirectOrStream(input.url, 'direct_file', probeHeadersOf(input));
                if (probed.kind === 'hls_stream' || probed.kind === 'torrent_file')
                    return probed;
            }
            catch {
                /* not a playlist/file - fall through to yt-dlp */
            }
        }
        // --- video_platform: yt-dlp --dump-single-json ---
        try {
            const { stdout } = await execBinary(CONFIG.paths.ytdlp, buildYtdlpArgs(input), YTDLP_TIMEOUT_MS);
            let parsed;
            try {
                parsed = JSON.parse(stdout.trim());
            }
            catch {
                throw new Error(`yt-dlp returned invalid JSON for ${input.url}`);
            }
            return normalizeYtdlpOutput(parsed, input.url, headersOf(input));
        }
        catch (err) {
            // Stage 8: automatic cookie-DB fallback (Brave/Chrome/Edge App-Bound or
            // DPAPI locked databases). Retry once with the extension-synced jar, or
            // with no cookie flags at all, instead of failing outright.
            const message = err instanceof Error ? err.message : String(err);
            if (isCookieExtractionFailure(message)) {
                try {
                    const { stdout } = await execBinary(CONFIG.paths.ytdlp, buildYtdlpArgs({ ...input, cookieArgsOverride: buildFallbackCookieArgs() }), YTDLP_TIMEOUT_MS);
                    let retryParsed;
                    try {
                        retryParsed = JSON.parse(stdout.trim());
                    }
                    catch {
                        throw new Error(`yt-dlp returned invalid JSON for ${input.url}`);
                    }
                    return normalizeYtdlpOutput(retryParsed, input.url, headersOf(input));
                }
                catch (retryErr) {
                    const retryMessage = retryErr instanceof Error ? retryErr.message : String(retryErr);
                    if (isUnsupportedUrlError(retryMessage)) {
                        const probed = await probeDirectOrStream(input.url, 'direct_file', probeHeadersOf(input));
                        if (!looksLikeHtml(probed))
                            return probed;
                    }
                    throw new Error(withCookieHint(retryMessage));
                }
            }
            // Smart fallback: unsupported platform URL may still be a direct file,
            // an HLS playlist served without a .m3u8 name, or an HTML page that
            // embeds one. Walk all three in order before giving up.
            if (isUnsupportedUrlError(err)) {
                const probed = await probeDirectOrStream(input.url, 'direct_file', probeHeadersOf(input));
                const quality0 = probed.qualities[0];
                // Two HTML signals: the forced ext, or the raw Content-Type preserved
                // in formatNote. Either means "this is a webpage, not a file".
                const looksHtml = (quality0?.ext ?? '').toLowerCase() === 'html' ||
                    (quality0?.formatNote ?? '').toLowerCase().includes('text/html');
                // HLS detection also fires when Content-Type says mpegurl - so an
                // m3u8 under any extension / no extension is caught here too.
                if (probed.kind === 'hls_stream' || probed.kind === 'torrent_file') {
                    return probed;
                }
                // Only reject if it is genuinely an HTML page
                if (!looksHtml) {
                    return probed;
                }
                // The page itself is HTML: scrape it for embedded media
                // (video/source tags, og:video, JSON-LD, JS configs, iframes).
                const extracted = await extractMediaFromHtml(input.url, headersOf(input));
                if (extracted) {
                    return extracted;
                }
                throw new Error(`Unsupported URL and not a downloadable file (server returned HTML): ${input.url}`);
            }
            throw err;
        }
    }
    async grabBatch(urls, options) {
        // Deduplicate (preserve order) and cap at 10
        const unique = Array.from(new Set(urls.map((u) => u.trim()).filter(Boolean)))
            .slice(0, BATCH_MAX_URLS);
        const results = new Array(unique.length);
        let cursor = 0;
        const worker = async () => {
            for (;;) {
                const idx = cursor++;
                if (idx >= unique.length)
                    return;
                const url = unique[idx];
                const startedAt = performance.now();
                try {
                    const response = await this.grab({
                        url,
                        ...(options?.referer ? { referer: options.referer } : {}),
                        ...(options?.userAgent ? { userAgent: options.userAgent } : {}),
                    });
                    results[idx] = {
                        url,
                        ok: true,
                        cached: response.cached,
                        durationMs: response.durationMs,
                        result: response.result,
                    };
                }
                catch (err) {
                    results[idx] = {
                        url,
                        ok: false,
                        durationMs: Math.round(performance.now() - startedAt),
                        error: err instanceof Error ? err.message : String(err),
                    };
                }
            }
        };
        const workers = Array.from({ length: Math.min(BATCH_CONCURRENCY, unique.length) }, () => worker());
        await Promise.all(workers);
        return results;
    }
    clearCache() {
        grabCache.clear();
    }
    cacheSize() {
        return grabCache.size();
    }
}
export const linkGrabber = new LinkGrabber();
