// Shared frontend types mirroring the backend contracts.

export type GrabKind =
  | 'video_platform'
  | 'hls_stream'
  | 'direct_file'
  | 'torrent_magnet'
  | 'torrent_file';

export interface QualityOption {
  id: string;
  label: string;
  kind: 'video+audio' | 'audio_only' | 'direct' | 'torrent';
  height: number | null;
  width: number | null;
  fps: number | null;
  ext: string;
  vcodec: string | null;
  acodec: string | null;
  filesize: number | null;
  tbr: number | null;
  needsMerge: boolean;
  directUrl?: string;
  // Stage 6 additive rich metadata (optional for backward compatibility).
  filesizeBytes?: number | null;
  formatNote?: string | null;
  hasAudio?: boolean;
  hasVideo?: boolean;
}

export interface GrabResult {
  url: string;
  kind: GrabKind;
  title: string;
  thumbnail: string | null;
  duration: number | null;
  uploader: string | null;
  extractor: string;
  infoHash?: string;
  qualities: QualityOption[];
  headers?: { referer?: string; userAgent?: string };
}

export type DownloadEngine = 'aria2' | 'ytdlp';

export type DownloadSourceType = 'ytdlp' | 'aria2_http' | 'aria2_torrent' | 'aria2_magnet';

export type DownloadStatus =
  | 'queued'
  | 'fetching_meta'
  | 'downloading'
  | 'merging'
  | 'paused'
  | 'completed'
  | 'error'
  | 'cancelled';

export interface TorrentTelemetry {
  infoHash: string | null;
  seeders: number;
  peers: number;
  uploadSpeedBytesPerSec: number;
  uploadedBytes: number;
  filesCount: number;
}

export interface DownloadItem {
  id: string;
  engine: DownloadEngine;
  aria2Gid?: string;
  kind: GrabKind;
  url: string;
  directUrl?: string;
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
  torrent: TorrentTelemetry | null;
  headers?: { referer?: string; userAgent?: string };
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  // Stage 6 additive telemetry
  sourceType?: DownloadSourceType;
  uploadSpeedBps?: number;
  peers?: number | null;
  seeds?: number | null;
  outputDir?: string;
  fileName?: string | null;
  formatLabel?: string | null;
  totalBytesOrNull?: number | null;
}

export interface DownloadStats {
  totalDownloadBps: number;
  totalUploadBps: number;
  activeCount: number;
  queuedCount: number;
}

export type CookieBrowser = 'extension' | 'none' | 'chrome' | 'edge' | 'brave' | 'firefox';

/** Live cookie-sync state reported by GET /api/system/cookies-status. */
export interface CookieSyncStatus {
  syncedAt: number | null;
  count: number;
  browser: string | null;
  path: string;
  exists: boolean;
}

export interface AppSettings {
  downloadsDir: string;
  downloadDir: string;
  maxConcurrentDownloads: number;
  organizeByType: boolean;
  speedLimitKbps: number;
  cookiesFromBrowser: CookieBrowser;
  cookiesFilePath: string | null;
  autoGrabClipboard: boolean;
  closeToTray: boolean;
  // Stage 7 additive OS / IDM integration flags (optional for back-compat).
  startWithWindows?: boolean;
  startMinimized?: boolean;
  minimizeToTray?: boolean;
  showConfirmPopup?: boolean;
  showCompletionPopup?: boolean;
  desktopNotifications?: boolean;
  interceptAllDownloads?: boolean;
}

export interface StorageInfo {
  path: string;
  resolvedMountPath: string;
  exists: boolean;
  writable: boolean;
  totalBytes: number | null;
  freeBytes: number | null;
  usedBytes: number | null;
}

export interface EngineInfo {
  name: string;
  ok: boolean;
  version: string | null;
  error?: string;
}

export interface HealthResponse {
  status: string;
  stage: number;
  server: string;
  downloadsDir: string;
  binaries: Record<string, string>;
}

/** A browser the desktop app can launch on its extensions page. */
export interface BrowserTarget {
  id: string;
  name: string;
  exePath: string;
  extensionsUrl: string;
}

/** Live extension heartbeat reported by GET /api/system/extension-status. */
export interface ExtensionStatus {
  linked: boolean;
  everLinked: boolean;
  browser: string | null;
  version: string | null;
  lastSeenAt: number | null;
}

export interface LinkExtensionResult {
  ok: boolean;
  copiedPath: string;
  openedBrowser: string | null;
  extensionsUrl: string | null;
}

export interface VortexDesktopApi {
  minimize: () => Promise<boolean>;
  maximize: () => Promise<boolean>;
  closeWindow: () => Promise<boolean>;
  quitApp: () => Promise<boolean>;
  isMaximized: () => Promise<boolean>;
  onMaximizedChange?: (cb: (maximized: boolean) => void) => () => void;
  pickFolder: () => Promise<string | null>;
  pickTorrentFile: () => Promise<{ filename: string; contentBase64: string } | null>;
  getExtensionPath: () => Promise<string>;
  openExternal: (url: string) => Promise<boolean>;
  // One-Click Browser Linker (optional: older preloads / browser-only mode)
  getInstalledBrowsers?: () => Promise<BrowserTarget[]>;
  linkExtensionToBrowser?: (browserId?: string) => Promise<LinkExtensionResult>;
  openExtensionFolder?: () => Promise<boolean>;
  // Stage 6 additive aliases
  selectFolder?: (defaultPath?: string) => Promise<string | null>;
  selectFile?: (options?: {
    title?: string;
    filters?: { name: string; extensions: string[] }[];
  }) => Promise<string | null>;
  revealInExplorer?: (targetPath: string) => Promise<boolean>;
  openFile?: (targetPath: string) => Promise<boolean>;
  minimizeWindow?: () => void;
  toggleMaximizeWindow?: () => void;
  closeWindowToTray?: () => void;
  getPlatform?: () => string;
  // Stage 7 additive API (IDM popups + OS settings sync)
  closeSelfWindow?: () => void;
  applySettings?: (settings: Record<string, unknown>) => void;
  applyOsSettings?: (settings: Record<string, unknown>) => void;
  focusMainWindow?: () => void;
  closeCompleteWindow?: () => void;
}

declare global {
  interface Window {
    vortexDesktop?: VortexDesktopApi;
  }
}

export const BACKEND_BASE = 'http://127.0.0.1:49152';
export const WS_URL = 'ws://127.0.0.1:49152/ws';
