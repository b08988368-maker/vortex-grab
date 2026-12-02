// Shared TypeScript types for the Link Grabber (Stage 2)
//
// RECOVERED: erased by the original `tsc` build (types-only module -> `export {}`).
// Shapes reconstructed from linkGrabber.ts, directProber.ts, formatNormalizer.ts
// and routes/grab.ts.

/** One selectable format/quality returned by a probe. */
export interface Quality {
    id: string;
    label: string;
    kind: string;
    height: number | null;
    width: number | null;
    fps: number | null;
    ext: string;
    vcodec: string | null;
    acodec: string | null;
    filesize: number | null;
    tbr: number | null;
    needsMerge: boolean;
    directUrl: string;
    filesizeBytes: number | null;
    formatNote: string;
    hasAudio: boolean;
    hasVideo: boolean;
}

export type GrabKind =
    | 'video_platform'
    | 'hls_stream'
    | 'direct_file'
    | 'torrent_magnet'
    | 'torrent_file';

/** Result of resolving a URL into playable/downloadable qualities. */
export interface GrabResult {
    url: string;
    kind: GrabKind;
    title: string;
    thumbnail: string | null;
    duration: number | null;
    uploader: string | null;
    extractor: string;
    infoHash?: string;
    qualities: Quality[];
}

/** Input accepted by linkGrabber.grab(). */
export interface GrabInput {
    url: string;
    referer?: string;
    userAgent?: string;
    /**
     * Raw `a=1; b=2` cookie header from the browser. Used only for HTTP probing
     * of CDN/auth-protected media; never forwarded to yt-dlp or YouTube.
     */
    cookie?: string;
    bypassCache?: boolean;
}

/** Auth headers forwarded to the direct-URL prober. */
export interface ProbeHeaders {
    referer?: string;
    userAgent?: string;
    cookie?: string;
}
