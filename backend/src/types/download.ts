// Shared TypeScript types for the download engine.
//
// RECOVERED: this module was erased entirely by the original `tsc` build
// (`import type` statements are stripped, and a types-only module compiles to
// `export {}`). The shapes below are reconstructed from every construction and
// consumption site in downloadManager.ts, downloadStore.ts and routes/downloads.ts.

export type DownloadKind =
    | 'video_platform'
    | 'hls_stream'
    | 'direct_file'
    | 'torrent_magnet'
    | 'torrent_file';

export type DownloadEngine = 'aria2' | 'ytdlp';

export type DownloadStatus =
    | 'queued'
    | 'fetching_meta'
    | 'downloading'
    | 'merging'
    | 'processing'
    | 'paused'
    | 'completed'
    | 'error'
    | 'cancelled';

/** Auth headers captured from the browser extension for a single request. */
export interface DownloadHeaders {
    referer?: string;
    cookie?: string;
    userAgent?: string;
}

/** Live swarm telemetry for torrent downloads. */
export interface TorrentTelemetry {
    infoHash?: string | null;
    seeders: number;
    peers: number;
    uploadSpeedBytesPerSec?: number;
    uploadedBytes?: number;
    filesCount?: number;
    uploadSpeedBps?: number;
    totalBytesOrNull?: number | null;
}

/** One row in the download queue. Persisted to data/downloads.json. */
export interface DownloadItem {
    id: string;
    engine: DownloadEngine;
    kind: DownloadKind;
    url: string;
    title: string;
    thumbnail: string | null;
    qualityId: string;
    qualityLabel: string;
    ext: string;
    status: DownloadStatus;
    progress: number;
    totalBytes: number;
    downloadedBytes: number;
    speedBytesPerSec: number;
    etaSeconds: number | null;
    saveDir: string;
    filePath: string | null;
    torrent: TorrentTelemetry;
    errorMessage: string | null;
    createdAt: number;
    updatedAt: number;
    completedAt: number | null;
    sourceType: string;
    uploadSpeedBps: number;
    peers: number;
    seeds: number;
    outputDir: string;
    fileName: string | null;
    formatLabel: string;
    totalBytesOrNull: number | null;

    // Assigned after the aria2 RPC call returns a GID.
    aria2Gid?: string;
    // Captured browser auth headers; omitted when the request had none.
    headers?: DownloadHeaders;
    // Original media URL when `url` points at a playlist/manifest.
    directUrl?: string;
    // Magnet URI for torrent_magnet rows.
    magnetUri?: string;
}

/** Body accepted by POST /api/downloads. */
export interface CreateDownloadInput {
    url: string;
    title?: string;
    thumbnail?: string | null;
    kind?: DownloadKind;
    qualityId?: string;
    qualityLabel?: string;
    ext?: string;
    mime?: string;
    directUrl?: string;
    outputDir?: string;
    saveDir?: string;
    referer?: string;
    userAgent?: string;
    cookie?: string;
    filename?: string;
    contentBase64?: string;
}
