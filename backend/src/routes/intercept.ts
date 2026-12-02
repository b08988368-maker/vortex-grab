import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { downloadManager } from '../services/downloadManager.js';
import { linkGrabber } from '../services/linkGrabber.js';
import { settingsStore } from '../services/settingsStore.js';
import { sanitizeFilename } from '../utils/filename.js';
export const interceptRouter = Router();
const PROMPT_TTL_MS = 10 * 60 * 1000;
const BYPASS_TTL_MS = 30 * 1000;
const prompts = new Map();
const bypassQueue = [];
function prune() {
    const now = Date.now();
    for (const [id, entry] of prompts) {
        if (entry.expiresAt <= now)
            prompts.delete(id);
    }
    for (let i = bypassQueue.length - 1; i >= 0; i -= 1) {
        if (bypassQueue[i].expiresAt <= now)
            bypassQueue.splice(i, 1);
    }
}
/** Public projection: raw cookie strings are NEVER leaked to UI/WS clients. */
function publicPrompt(entry) {
    const clone = { ...entry };
    delete clone.cookies;
    return clone;
}
// ---------------------------------------------------------------------------
// Detection helpers
// ---------------------------------------------------------------------------
const PLATFORM_HOST_RE = new RegExp('(?:^|\\.)(youtube\\.com|youtu\\.be|tiktok\\.com|instagram\\.com|vimeo\\.com|twitch\\.tv|twitter\\.com|x\\.com|facebook\\.com)$', 'i');
function detectKind(url, mime) {
    const lowerUrl = url.toLowerCase();
    if (/^magnet:/i.test(lowerUrl))
        return 'magnet';
    if (lowerUrl.includes('.torrent') || /bittorrent/i.test(mime))
        return 'torrent';
    if (/\.m3u8([?#]|$)/.test(lowerUrl) || /mpegurl/i.test(mime))
        return 'hls';
    // An HTML page must NEVER be downloaded by aria2 as a direct file - that
    // is exactly how the 10 KB .bin trap happens. Route it to the Link Grabber
    // pipeline which scrapes the page for real media (or fails loudly).
    if (/text\/html|application\/xhtml\+xml/i.test(mime))
        return 'video_platform';
    try {
        const parsed = new URL(url);
        if (PLATFORM_HOST_RE.test(parsed.hostname))
            return 'video_platform';
    }
    catch {
        /* not a valid absolute URL - fall through */
    }
    return 'direct';
}
function defaultFilenameFrom(url, fallback) {
    if (fallback && fallback.trim().length > 0) {
        return sanitizeFilename(fallback.trim());
    }
    try {
        const parsed = new URL(url);
        const base = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
        if (base && !base.toLowerCase().endsWith('.html')) {
            return sanitizeFilename(decodeURIComponent(base));
        }
        return sanitizeFilename(parsed.hostname ?? 'download');
    }
    catch {
        return sanitizeFilename(url.slice(0, 60) || 'download');
    }
}
// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------
const URL_OK_RE = /^(https?:\/\/|magnet:)/i;
const interceptSchema = z.object({
    url: z.string().min(1).max(4096).refine((value) => URL_OK_RE.test(value.trim()), {
        message: 'url must be http(s) or magnet:',
    }),
    filename: z.string().max(300).nullable().optional(),
    fileSize: z.number().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    // The MV3 extension always sends these keys - it uses null when a value is
    // unavailable (e.g. no cookies for the URL, no referrer). Accept null.
    mime: z.string().max(255).nullable().optional(),
    referrer: z.string().max(4096).nullable().optional(),
    cookies: z.string().max(32768).nullable().optional(),
    userAgent: z.string().max(512).nullable().optional(),
    source: z.enum(['browser', 'clipboard', 'manual']).optional(),
    // ---- Task 2 additive metadata (all optional, fully backward compatible) --
    kind: z
        .enum(['video_platform', 'hls_stream', 'direct_file', 'torrent_magnet', 'torrent_file'])
        .nullable()
        .optional(),
    qualityId: z.string().max(256).nullable().optional(),
    qualityLabel: z.string().max(256).nullable().optional(),
    ext: z.string().max(16).nullable().optional(),
    directUrl: z.string().max(4096).nullable().optional(),
    thumbnail: z.string().max(4096).nullable().optional(),
    qualities: z
        .array(z.object({
        id: z.string(),
        label: z.string(),
        kind: z.string(),
        ext: z.string(),
        filesize: z.number().nullable().optional(),
        directUrl: z.string().nullable().optional(),
    }))
        .max(40)
        .nullable()
        .optional(),
});
const resolveSchema = z.object({
    action: z.enum(['download', 'queue', 'browser', 'cancel']),
    filename: z.string().max(300).optional(),
    outputDir: z.string().max(1024).optional(),
    qualityId: z.string().max(256).optional(),
});
function zodErrorMessage(err) {
    const first = err.issues[0];
    if (!first)
        return 'Validation error';
    const pathStr = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
    return `${pathStr}${first.message}`;
}
/** Best-effort extension: filename first, then the URL path, else 'bin'. */
function extFromName(name, url) {
    const fromName = /\.([a-z0-9]{1,8})$/i.exec(name);
    if (fromName)
        return fromName[1].toLowerCase();
    try {
        const parsed = new URL(url);
        const fromUrl = /\.([a-z0-9]{1,8})$/i.exec(parsed.pathname);
        if (fromUrl)
            return fromUrl[1].toLowerCase();
    }
    catch {
        /* magnet or malformed URL */
    }
    return 'bin';
}
/** Known binary/archive/media file extensions for the extensionless-URL guard. */
const KNOWN_BINARY_EXT_RE = /\.(?:zip|rar|7z|tar|gz|tgz|bz2|xz|iso|dmg|exe|msi|apk|deb|rpm|pdf|docx?|xlsx?|pptx?|epub|mp4|mkv|webm|mov|avi|mp3|m4a|flac|wav|ogg|m3u8|mpd|ts|torrent|bin)(?:[?#]|$)/i;
async function startFromPrompt(entry: any, filename: string, outputDir: string, paused: boolean, chosenQualityId?: string) {
    const kind = entry.detectedKind;
    const grabKind = kind === 'magnet'
        ? 'torrent_magnet'
        : kind === 'torrent'
            ? 'torrent_file'
            : kind === 'hls'
                ? 'hls_stream'
                : kind === 'video_platform'
                    ? 'video_platform'
                    : 'direct_file';
    const headers: Record<string, string> = {};
    if (entry.cookies)
        headers.cookie = entry.cookies;
    if (entry.referrer)
        headers.referer = entry.referrer;
    if (entry.userAgent)
        headers.userAgent = entry.userAgent;
    // ------------------------------------------------------------------
    // Extensionless "direct" URL rescue.
    // A URL like https://example.com/CURIO_same_direction has no file
    // extension, so aria2 would happily save the raw HTML page as a 10 KB
    // .bin. Run the Link Grabber first: if the page really contains media it
    // is enqueued instead, and if it does not the clear error propagates.
    // ------------------------------------------------------------------
    let resolvedKind = grabKind;
    let resolvedUrl = entry.url;
    let resolvedExt = '';
    let resolvedQualityId = 'best';
    let resolvedQualityLabel = 'Best Available Quality';
    // ------------------------------------------------------------------
    // Explicit Link Grabber metadata wins.
    // When the extension hands over a resolved result (kind + quality list),
    // honour the user's chosen quality EXACTLY: the real directUrl, the real
    // extension and the real quality label. This is what stops a selected
    // ".mp4" quality from being re-saved as ".bin".
    // ------------------------------------------------------------------
    const providedQualities = Array.isArray(entry.qualities) ? entry.qualities : [];
    const chosenQuality = providedQualities.find((q) => q.id === chosenQualityId) ??
        providedQualities.find((q) => q.id === entry.qualityId) ??
        null;
    let explicitlyResolved = false;
    if (entry.kind) {
        resolvedKind = entry.kind;
        explicitlyResolved = true;
    }
    if (chosenQuality) {
        resolvedUrl = chosenQuality.directUrl || entry.directUrl || entry.url;
        resolvedExt = (chosenQuality.ext || entry.ext || '').toLowerCase();
        resolvedQualityId = chosenQuality.id;
        resolvedQualityLabel = chosenQuality.label;
        explicitlyResolved = true;
    }
    else if (entry.directUrl || entry.qualityId || entry.ext || entry.qualityLabel) {
        if (entry.directUrl)
            resolvedUrl = entry.directUrl;
        if (entry.ext)
            resolvedExt = entry.ext.replace(/^\./, '').toLowerCase();
        if (entry.qualityId)
            resolvedQualityId = entry.qualityId;
        if (entry.qualityLabel)
            resolvedQualityLabel = entry.qualityLabel;
        explicitlyResolved = true;
    }
    // Both shapes end up here:
    //  - an extensionless "direct" URL (no .mp4/.zip/... suffix at all)
    //  - an HTML page that detectKind() already promoted to video_platform
    // Neither may ever be handed to aria2/yt-dlp as if it were a real file.
    const isPlatformHost = (() => {
        try {
            return PLATFORM_HOST_RE.test(new URL(entry.url).hostname);
        }
        catch {
            return false;
        }
    })();
    // Only run the HTML scrape when the URL is genuinely untyped: no explicit
    // kind, no resolved directUrl and no quality list already handed over.
    const needsHtmlGrab = !isPlatformHost &&
        !explicitlyResolved &&
        (grabKind === 'direct_file'
            ? !KNOWN_BINARY_EXT_RE.test(entry.url) &&
                (!entry.mime || /text\/html|application\/xhtml\+xml/i.test(entry.mime))
            : grabKind === 'video_platform' &&
                /text\/html|application\/xhtml\+xml/i.test(entry.mime));
    if (needsHtmlGrab) {
        let grabbed = null;
        try {
            grabbed = await linkGrabber.grab({
                url: entry.url,
                ...(entry.referrer ? { referer: entry.referrer } : {}),
                ...(entry.userAgent ? { userAgent: entry.userAgent } : {}),
            });
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(`This URL is an HTML webpage, not a downloadable file: ${message}`);
        }
        const result = grabbed.result;
        const bestVideo = result.qualities.find((q) => q.kind === 'video+audio') ??
            result.qualities.find((q) => q.kind !== 'audio_only') ??
            result.qualities[0] ??
            null;
        if (!bestVideo) {
            throw new Error(`This URL is an HTML webpage with no downloadable media: ${entry.url}`);
        }
        resolvedKind =
            result.kind === 'hls_stream'
                ? 'hls_stream'
                : result.kind === 'torrent_file'
                    ? 'torrent_file'
                    : result.kind === 'torrent_magnet'
                        ? 'torrent_magnet'
                        : result.kind === 'direct_file'
                            ? 'direct_file'
                            : 'video_platform';
        resolvedUrl = bestVideo.directUrl || result.url || entry.url;
        resolvedExt = bestVideo.ext || 'mp4';
        resolvedQualityId = bestVideo.id || 'best';
        resolvedQualityLabel = bestVideo.label || 'Best Available Quality';
    }
    const ext = resolvedExt ||
        (grabKind === 'torrent_magnet' || grabKind === 'torrent_file'
            ? 'torrent'
            : grabKind === 'direct_file'
                ? extFromName(filename, entry.url)
                : 'mp4');
    const item = await downloadManager.enqueue({
        url: resolvedUrl,
        title: filename,
        kind: resolvedKind,
        qualityId: resolvedKind === 'direct_file'
            ? 'direct'
            : resolvedKind === 'torrent_magnet' || resolvedKind === 'torrent_file'
                ? 'torrent'
                : resolvedQualityId,
        qualityLabel: resolvedKind === 'direct_file' ? 'Direct Download' : resolvedQualityLabel,
        ext: resolvedExt || ext,
        outputDir: outputDir ?? entry.outputDir,
        mime: entry.mime,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(paused ? { startPaused: true } : {}),
    });
    return item.id;
}
// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
/** POST /api/intercept - create an IDM-style interception prompt. */
interceptRouter.post('/', (req, res) => {
    void (async () => {
        prune();
        const parsed = interceptSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: `Validation error: ${zodErrorMessage(parsed.error)}` });
            return;
        }
        const body = parsed.data;
        const url = body.url.trim();
        const mime = body.mime ?? '';
        const settings = settingsStore.getSettings();
        // An explicit kind from the extension's Link Grabber wins over the
        // mime/URL heuristic - the extension already resolved the real media.
        const detectedKind = body.kind
            ? body.kind === 'hls_stream'
                ? 'hls'
                : body.kind === 'torrent_magnet'
                    ? 'magnet'
                    : body.kind === 'torrent_file'
                        ? 'torrent'
                        : body.kind === 'direct_file'
                            ? 'direct'
                            : 'video_platform'
            : detectKind(url, mime);
        const filename = defaultFilenameFrom(url, body.filename ?? undefined);
        // Resolve the REAL final directory (including the smart subfolder) so the
        // Confirm Window shows exactly where the file will land.
        let outputDir;
        try {
            outputDir = settingsStore.resolveOutputDir({
                explicit: settings.downloadsDir,
                sourceType: detectedKind === 'magnet'
                    ? 'aria2_magnet'
                    : detectedKind === 'torrent'
                        ? 'aria2_torrent'
                        : detectedKind === 'video_platform' || detectedKind === 'hls'
                            ? 'ytdlp'
                            : 'aria2_http',
                mime,
                filename,
                url,
                formatLabel: detectedKind === 'video_platform' ? 'video' : undefined,
            });
        }
        catch {
            outputDir = settings.downloadsDir;
        }
        const entry = {
            id: crypto.randomUUID(),
            url,
            filename,
            fileSize: typeof body.fileSize === 'number' ? body.fileSize : null,
            mime,
            referrer: body.referrer ?? '',
            cookies: body.cookies ?? '',
            userAgent: body.userAgent ?? '',
            detectedKind,
            outputDir,
            source: body.source ?? 'browser',
            createdAt: Date.now(),
            expiresAt: Date.now() + PROMPT_TTL_MS,
            // Task 2: optional Link Grabber metadata (never includes raw cookies).
            ...(body.kind ? { kind: body.kind } : {}),
            ...(body.qualityId ? { qualityId: body.qualityId } : {}),
            ...(body.qualityLabel ? { qualityLabel: body.qualityLabel } : {}),
            ...(body.ext ? { ext: body.ext } : {}),
            ...(body.directUrl ? { directUrl: body.directUrl } : {}),
            ...(body.thumbnail ? { thumbnail: body.thumbnail } : {}),
            ...(Array.isArray(body.qualities) && body.qualities.length > 0
                ? { qualities: body.qualities }
                : {}),
        };
        if (!settings.showConfirmPopup) {
            // Silent mode: start immediately with the captured auth headers.
            try {
                const downloadId = await startFromPrompt(entry, entry.filename, entry.outputDir, false);
                res.status(200).json({ ok: true, prompted: false, downloadId });
            }
            catch (err) {
                res.status(422).json({
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
            return;
        }
        prompts.set(entry.id, entry);
        // Broadcast a cookie-free projection so confirm windows and UI clients can
        // render the prompt without ever touching raw auth material.
        downloadManager.broadcast('intercept:prompt', { prompt: publicPrompt(entry) });
        res.status(200).json({ ok: true, prompted: true, promptId: entry.id });
    })();
});
/** GET /api/intercept/prompts/:id - fetch a single pending prompt. */
interceptRouter.get('/prompts/:id', (req, res) => {
    prune();
    const entry = prompts.get(req.params.id);
    if (!entry) {
        res.status(404).json({ ok: false, error: 'Prompt not found or expired' });
        return;
    }
    res.status(200).json({ ok: true, prompt: publicPrompt(entry) });
});
/** POST /api/intercept/prompts/:id/resolve - user decision. */
interceptRouter.post('/prompts/:id/resolve', (req, res) => {
    void (async () => {
        prune();
        const entry = prompts.get(req.params.id);
        const parsed = resolveSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: `Validation error: ${zodErrorMessage(parsed.error)}` });
            return;
        }
        const { action, filename, outputDir } = parsed.data;
        if (!entry) {
            res.status(404).json({ ok: false, error: 'Prompt not found or expired' });
            return;
        }
        prompts.delete(req.params.id);
        if (action === 'cancel') {
            res.status(200).json({ ok: true, action: 'cancel' });
            return;
        }
        if (action === 'browser') {
            bypassQueue.push({ url: entry.url, expiresAt: Date.now() + BYPASS_TTL_MS });
            downloadManager.broadcast('intercept:browser_bypass', { url: entry.url });
            res.status(200).json({ ok: true, action: 'browser' });
            return;
        }
        // action === 'download' | 'queue'
        const finalName = filename && filename.trim().length > 0
            ? sanitizeFilename(filename.trim())
            : entry.filename;
        const targetDir = outputDir && outputDir.trim().length > 0 ? outputDir.trim() : entry.outputDir;
        try {
            const downloadId = await startFromPrompt(entry, finalName, targetDir, action === 'queue', parsed.data.qualityId);
            res.status(200).json({ ok: true, action, downloadId });
        }
        catch (err) {
            res.status(422).json({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    })();
});
/** GET /api/intercept/bypass-pop - drain URLs the user sent back to the browser. */
interceptRouter.get('/bypass-pop', (_req, res) => {
    prune();
    const urls = bypassQueue.map((e) => e.url);
    bypassQueue.length = 0;
    res.status(200).json({ ok: true, urls });
});
