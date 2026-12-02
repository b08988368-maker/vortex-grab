const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const TIMEOUT_MS = 6000;
const MAX_BODY_BYTES = 512 * 1024;
function buildRequestHeaders(headers) {
    const out = {
        'User-Agent': headers?.userAgent ?? DEFAULT_UA,
        'Accept': '*/*',
    };
    if (headers?.referer)
        out['Referer'] = headers.referer;
    if (headers?.cookie)
        out['Cookie'] = headers.cookie;
    return out;
}
function safeFilename(input) {
    return input.replace(/[\r\n]+/g, ' ').trim();
}
function extractFilename(contentDisposition) {
    if (!contentDisposition)
        return null;
    // filename*=UTF-8''name.ext
    const starMatch = contentDisposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (starMatch) {
        try {
            return safeFilename(decodeURIComponent(starMatch[1].trim().replace(/^"|"$/g, '')));
        }
        catch {
            return safeFilename(starMatch[1].trim().replace(/^"|"$/g, ''));
        }
    }
    const plainMatch = contentDisposition.match(/filename\s*=\s*"?([^";]+)"?/i);
    if (plainMatch)
        return safeFilename(plainMatch[1].trim());
    return null;
}
function extFromContentType(contentType) {
    if (!contentType)
        return null;
    const ct = contentType.toLowerCase();
    const map = [
        // Documents / manifests / misc come first so they can never be shadowed
        // by a broader prefix later in the list.
        ['text/html', 'html'],
        ['application/xhtml+xml', 'html'],
        ['application/vnd.apple.mpegurl', 'm3u8'],
        ['application/x-mpegurl', 'm3u8'],
        ['audio/mpegurl', 'm3u8'],
        ['application/dash+xml', 'mpd'],
        ['application/json', 'json'],
        ['text/plain', 'txt'],
        ['video/mp4', 'mp4'],
        ['video/webm', 'webm'],
        ['video/x-matroska', 'mkv'],
        ['video/quicktime', 'mov'],
        ['video/x-msvideo', 'avi'],
        ['audio/mpeg', 'mp3'],
        ['audio/mp4', 'm4a'],
        ['audio/x-m4a', 'm4a'],
        ['audio/flac', 'flac'],
        ['audio/wav', 'wav'],
        ['audio/x-wav', 'wav'],
        ['application/zip', 'zip'],
        ['application/x-rar-compressed', 'rar'],
        ['application/x-7z-compressed', '7z'],
        ['application/gzip', 'gz'],
        ['application/x-tar', 'tar'],
        ['application/x-iso9660-image', 'iso'],
        ['application/pdf', 'pdf'],
        ['application/vnd.android.package-archive', 'apk'],
        ['application/x-msdownload', 'exe'],
        ['application/octet-stream', 'bin'],
    ];
    for (const [prefix, ext] of map) {
        if (ct.includes(prefix))
            return ext;
    }
    return null;
}
function extFromName(name) {
    if (!name)
        return null;
    const dot = name.lastIndexOf('.');
    if (dot < 0 || dot === name.length - 1)
        return null;
    const ext = name.slice(dot + 1).toLowerCase();
    return /^[a-z0-9]{1,5}$/.test(ext) ? ext : null;
}
async function readBodyCapped(res, maxBytes) {
    const reader = res.body?.getReader();
    if (!reader)
        return '';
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
        // ignore read errors; return what we have
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
    }
    return new TextDecoder('utf-8').decode(merged.subarray(0, Math.min(total, maxBytes)));
}
function parseHlsMaster(text, baseUrl) {
    const variants = [];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line.startsWith('#EXT-X-STREAM-INF'))
            continue;
        const attrs = line.slice(line.indexOf(':') + 1);
        const bandwidthMatch = attrs.match(/BANDWIDTH=(\d+)/i);
        const resMatch = attrs.match(/RESOLUTION=(\d+)x(\d+)/i);
        const fpsMatch = attrs.match(/FRAME-RATE=([\d.]+)/i);
        // The next non-comment, non-empty line is the variant URI.
        let uri = null;
        for (let j = i + 1; j < lines.length; j++) {
            const next = lines[j].trim();
            if (next === '' || next.startsWith('#'))
                continue;
            uri = next;
            i = j;
            break;
        }
        variants.push({
            bandwidth: bandwidthMatch ? Number(bandwidthMatch[1]) : null,
            width: resMatch ? Number(resMatch[1]) : null,
            height: resMatch ? Number(resMatch[2]) : null,
            frameRate: fpsMatch ? Number(fpsMatch[1]) : null,
            uri,
        });
    }
    return variants;
}
function titleFromUrl(url) {
    const segments = url.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (last) {
        const decoded = decodeURIComponent(last);
        return decoded.replace(/\.(m3u8|mpd|mp4|mkv|webm)$/i, '') || decoded;
    }
    if (url.hostname)
        return url.hostname;
    return 'HLS Video Stream';
}
// ---------------------------------------------------------------------------
// Main prober
// ---------------------------------------------------------------------------
/** True when a Content-Type header denotes an HLS playlist. */
function isMpegUrlContentType(contentType) {
    if (!contentType)
        return false;
    const ct = contentType.toLowerCase();
    return (ct.includes('mpegurl') ||
        ct.includes('application/vnd.apple.mpegurl') ||
        ct.includes('application/x-mpegurl') ||
        ct.includes('audio/mpegurl'));
}
/** Build the GrabResult for a fetched m3u8 playlist body. */
function hlsResultFromText(text, parsed, headers) {
    if (text.includes('#EXT-X-STREAM-INF')) {
        // Master playlist: one QualityOption per variant
        const variants = parseHlsMaster(text, parsed);
        const qualities = variants.map((v, idx) => {
            const height = v.height;
            const id = `hls-${height ? `${height}p` : idx}`;
            const tbr = v.bandwidth != null ? Math.round(v.bandwidth / 1000) : null;
            const label = height
                ? `${height}p HLS Stream`
                : tbr != null
                    ? `Stream (${(tbr / 1000).toFixed(1)} Mbps)`
                    : `Stream #${idx + 1}`;
            return {
                id,
                label,
                kind: 'video+audio',
                height,
                width: v.width,
                fps: v.frameRate != null ? Math.round(v.frameRate) : null,
                ext: 'mp4',
                vcodec: null,
                acodec: null,
                filesize: null,
                tbr,
                needsMerge: true,
                directUrl: v.uri ? new URL(v.uri, parsed).href : parsed.href,
                filesizeBytes: null,
                formatNote: v.bandwidth != null ? `${Math.round(v.bandwidth / 1000)} kbps` : 'HLS',
                hasAudio: true,
                hasVideo: true,
            };
        });
        // Sort descending by height, then tbr
        qualities.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.tbr ?? 0) - (a.tbr ?? 0));
        // A playlist that parses but lists no variants still needs one usable row.
        const finalQualities = qualities.length > 0 ? qualities : [hlsSingleQuality(parsed)];
        return {
            url: parsed.href,
            kind: 'hls_stream',
            title: titleFromUrl(parsed),
            thumbnail: null,
            duration: null,
            uploader: null,
            extractor: 'hls',
            qualities: finalQualities,
            headers,
        };
    }
    // Single media playlist (non-master)
    return {
        url: parsed.href,
        kind: 'hls_stream',
        title: titleFromUrl(parsed),
        thumbnail: null,
        duration: null,
        uploader: null,
        extractor: 'hls',
        qualities: [hlsSingleQuality(parsed)],
        headers,
    };
}
function hlsSingleQuality(parsed) {
    return {
        id: 'hls-best',
        label: 'Best Quality (HLS -> MP4)',
        kind: 'video+audio',
        height: null,
        width: null,
        fps: null,
        ext: 'mp4',
        vcodec: null,
        acodec: null,
        filesize: null,
        tbr: null,
        needsMerge: true,
        directUrl: parsed.href,
        filesizeBytes: null,
        formatNote: 'HLS',
        hasAudio: true,
        hasVideo: true,
    };
}
/** Fetch a .m3u8 (or mpegurl-typed body) and parse it as HLS.
 *  Exported so linkGrabber's HTML-media extraction can reuse it for
 *  extensionless playlist URLs discovered inside webpages. */
export async function probeHlsPlaylist(parsed, reqHeaders, headers) {
    const res = await fetch(parsed.href, {
        method: 'GET',
        headers: reqHeaders,
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
        throw new Error(`HLS playlist fetch failed: HTTP ${res.status} for ${parsed.href}`);
    }
    const text = await readBodyCapped(res, MAX_BODY_BYTES);
    if (!text.includes('#EXTM3U') && !text.includes('#EXT-X-')) {
        throw new Error(`Response for ${parsed.href} is not an HLS playlist`);
    }
    return hlsResultFromText(text, parsed, headers);
}
/** DASH manifest fallback: one merged best-quality option. */
function dashResult(parsed, headers) {
    return {
        url: parsed.href,
        kind: 'hls_stream',
        title: titleFromUrl(parsed),
        thumbnail: null,
        duration: null,
        uploader: null,
        extractor: 'dash',
        qualities: [
            {
                id: 'bestvideo+bestaudio/best',
                label: 'Best Quality (DASH -> MP4)',
                kind: 'video+audio',
                height: null,
                width: null,
                fps: null,
                ext: 'mp4',
                vcodec: null,
                acodec: null,
                filesize: null,
                tbr: null,
                needsMerge: true,
                directUrl: parsed.href,
                filesizeBytes: null,
                formatNote: 'DASH',
                hasAudio: true,
                hasVideo: true,
            },
        ],
        headers,
    };
}
export async function probeDirectOrStream(url, initialKind, headers) {
    const parsed = new URL(url.trim());
    const reqHeaders = buildRequestHeaders(headers);
    const pathLower = parsed.pathname.toLowerCase();
    // ------------------------------------------------------------------
    // HLS .m3u8: fetch playlist text and parse variants
    // ------------------------------------------------------------------
    if (initialKind === 'hls_stream' && pathLower.endsWith('.m3u8')) {
        return probeHlsPlaylist(parsed, reqHeaders, headers);
    }
    // ------------------------------------------------------------------
    // DASH .mpd: yt-dlp handles the manifest and merges bestvideo+bestaudio
    // ------------------------------------------------------------------
    if (pathLower.endsWith('.mpd') ||
        initialKind === 'hls_stream' && pathLower.includes('manifest')) {
        // Only claim DASH for real manifests - plain "manifest" paths are rare.
        if (pathLower.endsWith('.mpd'))
            return dashResult(parsed, headers);
    }
    // ------------------------------------------------------------------
    // direct_file / torrent_file: HEAD probe with GET+Range fallback
    // ------------------------------------------------------------------
    let contentType = null;
    let contentLength = null;
    let contentDisposition = null;
    let probed = false;
    // Try HEAD first
    try {
        const headRes = await fetch(parsed.href, {
            method: 'HEAD',
            headers: reqHeaders,
            redirect: 'follow',
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (headRes.status === 405) {
            throw new Error('HEAD not allowed (405)');
        }
        contentType = headRes.headers.get('content-type');
        const len = headRes.headers.get('content-length');
        if (len && /^\d+$/.test(len))
            contentLength = Number(len);
        contentDisposition = headRes.headers.get('content-disposition');
        probed = headRes.ok;
    }
    catch {
        // fall through to GET + Range
    }
    // Fallback: GET with Range bytes=0-0, abort body immediately
    if (!probed || (contentLength === null && contentDisposition === null)) {
        try {
            const rangeRes = await fetch(parsed.href, {
                method: 'GET',
                headers: { ...reqHeaders, Range: 'bytes=0-0' },
                redirect: 'follow',
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            // Abort body immediately
            try {
                await rangeRes.body?.cancel();
            }
            catch {
                /* ignore */
            }
            contentType = contentType ?? rangeRes.headers.get('content-type');
            contentDisposition = contentDisposition ?? rangeRes.headers.get('content-disposition');
            const rangeHeader = rangeRes.headers.get('content-range');
            if (rangeHeader) {
                const totalMatch = rangeHeader.match(/\/(\d+)\s*$/);
                if (totalMatch)
                    contentLength = Number(totalMatch[1]);
            }
            if (contentLength === null) {
                const len = rangeRes.headers.get('content-length');
                if (len && /^\d+$/.test(len) && Number(len) > 1)
                    contentLength = Number(len);
            }
            probed = true;
        }
        catch {
            // If both probes fail, still return a minimal result.
        }
    }
    // ------------------------------------------------------------------
    // Content-Type detected a stream even though the URL looked direct:
    // mpegurl -> HLS playlist parsing, dash+xml -> DASH manifest. This fires
    // for EXTENSIONLESS playlist URLs too (/stream/master?token=xyz).
    // ------------------------------------------------------------------
    if (isMpegUrlContentType(contentType) || /mpegurl/i.test(contentType ?? '')) {
        return probeHlsPlaylist(parsed, reqHeaders, headers);
    }
    if (/dash\+xml/i.test(contentType ?? '') ||
        pathLower.endsWith('.mpd')) {
        return dashResult(parsed, headers);
    }
    // Force torrent kind when content-type says so
    let kind = initialKind;
    let forcedExt = null;
    if (contentType && contentType.toLowerCase().includes('application/x-bittorrent')) {
        kind = 'torrent_file';
        forcedExt = 'torrent';
    }
    const filename = extractFilename(contentDisposition)
        ?? (() => {
            const segments = parsed.pathname.split('/').filter(Boolean);
            const last = segments[segments.length - 1];
            return last ? decodeURIComponent(last) : null;
        })();
    const title = filename ?? 'download';
    let ext = forcedExt
        ?? extFromName(filename)
        ?? extFromContentType(contentType)
        ?? 'bin';
    if (kind === 'torrent_file')
        ext = 'torrent';
    // An HTML page is NEVER a downloadable media file - forcing ext='html'
    // (even when the URL path has no extension) lets the caller distinguish
    // "webpage" from "binary" and prevents the classic 10 KB .bin trap.
    if (/text\/html|application\/xhtml\+xml/i.test(contentType ?? '')) {
        ext = 'html';
    }
    const quality = {
        id: kind === 'torrent_file' ? 'torrent' : 'direct',
        label: kind === 'torrent_file'
            ? `Torrent File (${title})`
            : `Direct Download (${title})`,
        kind: kind === 'torrent_file' ? 'torrent' : 'direct',
        height: null,
        width: null,
        fps: null,
        ext,
        vcodec: null,
        acodec: null,
        filesize: contentLength,
        tbr: null,
        needsMerge: false,
        directUrl: parsed.href,
        filesizeBytes: contentLength,
        formatNote: contentType,
        hasAudio: (contentType ?? '').startsWith('audio/'),
        hasVideo: !(contentType ?? '').startsWith('audio/'),
    };
    return {
        url: parsed.href,
        kind,
        title,
        thumbnail: null,
        duration: null,
        uploader: null,
        extractor: kind === 'torrent_file' ? 'torrent' : 'direct',
        qualities: [quality],
        headers,
    };
}
