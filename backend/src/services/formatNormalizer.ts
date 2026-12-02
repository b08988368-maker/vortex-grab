// ---------------------------------------------------------------------------
// Codec label normalization
// ---------------------------------------------------------------------------
function codecLabel(raw) {
    if (!raw || raw === 'none')
        return null;
    const lower = raw.toLowerCase();
    if (lower.startsWith('avc1') || lower.startsWith('avc3'))
        return 'H.264';
    if (lower.startsWith('vp9') || lower.startsWith('vp09'))
        return 'VP9';
    if (lower.startsWith('av01'))
        return 'AV1';
    if (lower.startsWith('hev1') || lower.startsWith('hvc1'))
        return 'H.265';
    const dot = raw.indexOf('.');
    return dot > 0 ? raw.slice(0, dot) : raw;
}
function num(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function formatSize(f) {
    return num(f.filesize) ?? num(f.filesize_approx);
}
function bitrate(f) {
    return num(f.abr) ?? num(f.tbr) ?? 0;
}
function isAudioOnly(f) {
    const v = f.vcodec;
    return (!v || v === 'none') && !!f.acodec && f.acodec !== 'none';
}
function isVideo(f) {
    return !!f.vcodec && f.vcodec !== 'none';
}
function isProgressive(f) {
    return isVideo(f) && !!f.acodec && f.acodec !== 'none';
}
function isUsable(f) {
    if (!f.format_id)
        return false;
    if (!f.url)
        return false;
    if (f.ext === 'mhtml' || f.protocol === 'mhtml')
        return false;
    if (f.vcodec === 'none' && f.acodec === 'none')
        return false;
    // DRM-protected formats can never be downloaded by yt-dlp - offering them
    // guarantees a later "Requested format is not available" failure.
    if (f.has_drm)
        return false;
    return true;
}
// ---------------------------------------------------------------------------
// Normalizer
// ---------------------------------------------------------------------------
export function normalizeYtdlpOutput(rawJson, fallbackUrl, headers) {
    const info = (rawJson ?? {});
    const title = (typeof info.title === 'string' && info.title.trim()) || fallbackUrl;
    const thumbnail = typeof info.thumbnail === 'string' ? info.thumbnail : null;
    const duration = num(info.duration);
    const uploader = typeof info.uploader === 'string' ? info.uploader : null;
    const extractor = (typeof info.extractor_key === 'string' && info.extractor_key.toLowerCase()) ||
        (typeof info.extractor === 'string' ? info.extractor.toLowerCase() : 'generic') ||
        'generic';
    const allFormats = Array.isArray(info.formats) ? info.formats : [];
    // --- Filter unusable formats ---
    const usable = allFormats.filter(isUsable);
    // --- Audio-only bests ---
    const audioFormats = usable.filter(isAudioOnly);
    const bestM4aAudio = audioFormats
        .filter((a) => a.ext === 'm4a' || (a.acodec ?? '').toLowerCase().startsWith('mp4a'))
        .sort((a, b) => bitrate(b) - bitrate(a))[0] ?? null;
    const bestAnyAudio = audioFormats.sort((a, b) => bitrate(b) - bitrate(a))[0] ?? null;
    // --- Group video formats by height ---
    const byHeight = new Map();
    for (const f of usable) {
        if (!isVideo(f))
            continue;
        const h = num(f.height);
        if (h === null || h < 144)
            continue;
        const list = byHeight.get(h) ?? [];
        list.push(f);
        byHeight.set(h, list);
    }
    const videoCandidates = [];
    for (const [height, formats] of byHeight) {
        const progressive = formats.filter(isProgressive);
        const videoOnly = formats.filter((f) => !isProgressive(f));
        const candidates = [];
        // Progressive formats are standalone (no merge needed)
        for (const p of progressive) {
            candidates.push({
                f: p,
                needsMerge: false,
                pairedAudio: null,
                ext: p.ext ?? 'mp4',
                acodec: codecLabel(p.acodec),
            });
        }
        // Video-only formats get paired with the best compatible audio
        for (const v of videoOnly) {
            const vExt = v.ext ?? 'mp4';
            if (vExt === 'mp4' && bestM4aAudio) {
                candidates.push({
                    f: v,
                    needsMerge: true,
                    pairedAudio: bestM4aAudio,
                    ext: 'mp4',
                    acodec: codecLabel(bestM4aAudio.acodec),
                });
            }
            else if (bestAnyAudio) {
                candidates.push({
                    f: v,
                    needsMerge: true,
                    pairedAudio: bestAnyAudio,
                    ext: vExt === 'mp4' ? 'mp4' : 'mkv',
                    acodec: codecLabel(bestAnyAudio.acodec),
                });
            }
        }
        if (candidates.length === 0)
            continue;
        // Prefer MP4/H.264 (maximum Windows/device compatibility), then bitrate/fps
        const score = (c) => {
            let s = 0;
            const vc = codecLabel(c.f.vcodec) ?? '';
            if (c.ext === 'mp4' && vc === 'H.264')
                s += 1000;
            else if (c.ext === 'mp4')
                s += 600;
            else if (vc === 'H.264')
                s += 300;
            s += (num(c.f.tbr) ?? 0) * 0.1;
            s += (num(c.f.fps) ?? 0) * 0.05;
            if (!c.needsMerge)
                s += 40;
            return s;
        };
        const best = [...candidates].sort((a, b) => score(b) - score(a))[0];
        const fps = num(best.f.fps);
        const vc = codecLabel(best.f.vcodec);
        const fpsSuffix = fps != null && fps >= 50 ? String(Math.round(fps)) : '';
        const label = `${height}p${fpsSuffix} ${best.ext.toUpperCase()} (${vc ?? 'video'})`;
        const baseSize = formatSize(best.f);
        const audioSize = best.pairedAudio ? formatSize(best.pairedAudio) : null;
        // Size resolution for merged video+audio options.
        // BUG (fixed): falling back to `audioSize` alone made a 90 MB 1080p video
        // claim to be the 8 MB audio track. When the video track has no filesize
        // we ESTIMATE from bitrates x duration, and only if that is impossible do
        // we report null (never the audio size by itself).
        let filesize;
        if (baseSize != null) {
            filesize = baseSize + (audioSize ?? 0);
        }
        else if (duration != null && duration > 0) {
            const videoTbr = num(best.f.tbr) ?? 0;
            const audioTbr = best.pairedAudio ? bitrate(best.pairedAudio) : 0;
            filesize =
                videoTbr > 0
                    ? Math.round((((videoTbr + audioTbr) * 1000) / 8) * duration)
                    : null;
        }
        else {
            filesize = null;
        }
        videoCandidates.push({
            option: {
                id: best.pairedAudio
                    ? `${String(best.f.format_id)}+${String(best.pairedAudio.format_id)}`
                    : String(best.f.format_id),
                label,
                kind: 'video+audio',
                height,
                width: num(best.f.width),
                fps: fps != null ? Math.round(fps) : null,
                ext: best.ext,
                vcodec: vc,
                acodec: best.acodec,
                filesize,
                tbr: num(best.f.tbr),
                needsMerge: best.needsMerge,
                directUrl: best.needsMerge ? undefined : best.f.url,
                // Stage 6 additive rich metadata
                filesizeBytes: filesize,
                formatNote: (best.f.format_note ?? null) || (best.needsMerge ? 'auto-merge' : 'muxed'),
                hasAudio: true,
                hasVideo: true,
            },
        });
    }
    // Sort descending by height, then fps, then tbr (1 crisp option per height)
    videoCandidates.sort((a, b) => {
        const hDiff = (b.option.height ?? 0) - (a.option.height ?? 0);
        if (hDiff !== 0)
            return hDiff;
        const fDiff = (b.option.fps ?? 0) - (a.option.fps ?? 0);
        if (fDiff !== 0)
            return fDiff;
        return (b.option.tbr ?? 0) - (a.option.tbr ?? 0);
    });
    const qualities = videoCandidates.map((c) => c.option);
    // --- Fallback when no grouped heights (single mp4 without height metadata) ---
    if (qualities.length === 0) {
        qualities.push({
            id: 'bv*+ba/b',
            label: 'Best Available Quality',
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
            filesizeBytes: null,
            formatNote: 'auto-merge',
            hasAudio: true,
            hasVideo: true,
        });
    }
    // --- Audio-only presets at the bottom ---
    if (bestAnyAudio) {
        const audioExt = (bestAnyAudio.ext ?? 'm4a').toUpperCase();
        qualities.push({
            id: String(bestAnyAudio.format_id),
            label: `Original Audio (${audioExt})`,
            kind: 'audio_only',
            height: null,
            width: null,
            fps: null,
            ext: bestAnyAudio.ext ?? 'm4a',
            vcodec: null,
            acodec: codecLabel(bestAnyAudio.acodec),
            filesize: formatSize(bestAnyAudio),
            tbr: num(bestAnyAudio.abr) ?? num(bestAnyAudio.tbr),
            needsMerge: false,
            directUrl: bestAnyAudio.url,
            filesizeBytes: formatSize(bestAnyAudio),
            formatNote: bestAnyAudio.format_note ?? null,
            hasAudio: true,
            hasVideo: false,
        });
    }
    qualities.push({
        id: 'extract-mp3-320',
        label: 'Audio MP3 (320kbps)',
        kind: 'audio_only',
        height: null,
        width: null,
        fps: null,
        ext: 'mp3',
        vcodec: null,
        acodec: 'mp3',
        filesize: null,
        tbr: 320,
        needsMerge: true,
        filesizeBytes: null,
        formatNote: 'extract audio',
        hasAudio: true,
        hasVideo: false,
    });
    const kind = 'video_platform';
    return {
        url: (typeof info.webpage_url === 'string' && info.webpage_url) || fallbackUrl,
        kind,
        title: title || fallbackUrl,
        thumbnail,
        duration,
        uploader,
        extractor,
        qualities,
        headers,
    };
}
