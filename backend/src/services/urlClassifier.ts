const DIRECT_EXTENSIONS = new Set([
    'mp4', 'mkv', 'webm', 'avi', 'mov', 'mp3', 'm4a', 'flac', 'wav',
    'zip', 'rar', '7z', 'tar', 'gz', 'iso', 'exe', 'msi', 'pdf', 'apk',
]);
/**
 * Deterministic URL / magnet / stream / file classifier.
 */
export function classifyUrl(rawUrl) {
    const trimmed = rawUrl.trim();
    // --- Magnet links ---
    if (/^magnet:/i.test(trimmed)) {
        let infoHash;
        let displayName;
        try {
            const params = new URL(trimmed).searchParams;
            const xt = params.get('xt');
            if (xt && /^urn:btih:/i.test(xt)) {
                infoHash = xt.replace(/^urn:btih:/i, '').trim().toLowerCase();
            }
            const dn = params.get('dn');
            if (dn)
                displayName = decodeURIComponent(dn.replace(/\+/g, ' '));
        }
        catch {
            // Fallback regex parsing if URL() rejects the magnet string
            const xtMatch = trimmed.match(/xt=urn:btih:([a-fA-F0-9]{32,40}|[a-zA-Z2-7]{32})/);
            if (xtMatch)
                infoHash = xtMatch[1].toLowerCase();
            const dnMatch = trimmed.match(/[?&]dn=([^&]+)/);
            if (dnMatch) {
                try {
                    displayName = decodeURIComponent(dnMatch[1].replace(/\+/g, ' '));
                }
                catch {
                    displayName = dnMatch[1];
                }
            }
        }
        return { kind: 'torrent_magnet', infoHash, displayName };
    }
    // --- HTTP(S) only ---
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        throw new Error(`Invalid URL: ${trimmed}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Unsupported URL protocol: ${parsed.protocol} (only http/https are allowed)`);
    }
    const pathname = parsed.pathname.toLowerCase();
    if (pathname.endsWith('.torrent'))
        return { kind: 'torrent_file' };
    if (pathname.endsWith('.m3u8') || pathname.endsWith('.mpd'))
        return { kind: 'hls_stream' };
    const ext = pathname.split('.').pop() ?? '';
    if (DIRECT_EXTENSIONS.has(ext))
        return { kind: 'direct_file' };
    return { kind: 'video_platform' };
}
