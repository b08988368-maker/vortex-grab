import { useCallback, useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { AlertTriangle, Download, FolderOpen, Globe, HardDrive, Link2, Magnet, X } from 'lucide-react';
import { BACKEND_BASE } from '../types';
import type { StorageInfo } from '../types';

interface InterceptQualityOption {
  id: string;
  label: string;
  kind: string;
  ext: string;
  filesize?: number | null;
  directUrl?: string | null;
}

interface InterceptPrompt {
  id: string;
  url: string;
  filename: string;
  fileSize: number | null;
  mime: string | null;
  referrer: string | null;
  detectedKind: 'direct' | 'hls' | 'torrent' | 'magnet' | 'video_platform';
  outputDir: string;
  source: 'browser' | 'clipboard' | 'manual';
  createdAt: number;
  expiresAt: number;
  /** Optional quality metadata captured from the extension (sniffer/popup). */
  kind?: string | null;
  qualityId?: string | null;
  qualityLabel?: string | null;
  ext?: string | null;
  directUrl?: string | null;
  thumbnail?: string | null;
  qualities?: InterceptQualityOption[] | null;
}

interface Props {
  promptId: string;
}

const KIND_LABEL: Record<InterceptPrompt['detectedKind'], string> = {
  direct: 'File',
  hls: 'Stream',
  torrent: 'Torrent',
  magnet: 'Magnet',
  video_platform: 'Video',
};

const SOURCE_LABEL: Record<InterceptPrompt['source'], string> = {
  browser: 'Browser',
  clipboard: 'Clipboard',
  manual: 'Manual',
};

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return '--';
  const kb = 1024;
  const mb = kb * 1024;
  const gb = mb * 1024;
  if (bytes < kb) return Math.round(bytes) + ' B';
  if (bytes < mb) return (bytes / kb).toFixed(1) + ' KB';
  if (bytes < gb) return (bytes / mb).toFixed(1) + ' MB';
  return (bytes / gb).toFixed(2) + ' GB';
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

const DRAG_STYLE = { WebkitAppRegion: 'drag' } as React.CSSProperties;
const NO_DRAG_STYLE = { WebkitAppRegion: 'no-drag' } as React.CSSProperties;

/** IDM-style popup entry: snappy matte-AMG spring scale + fade. */
function PopupShell({ children }: { children: React.ReactNode }) {
  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.9, y: 12 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={{ type: 'spring', stiffness: 480, damping: 28 }}
      className="flex h-screen w-screen flex-col overflow-hidden border-t border-[#EF233C] bg-[#0A0B0D] shadow-[0_-1px_0_0_#EF233C]"
    >
      {children}
    </motion.div>
  );
}

export default function ConfirmPromptWindow({ promptId }: Props) {
  const [prompt, setPrompt] = useState<InterceptPrompt | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filename, setFilename] = useState('');
  const [outputDir, setOutputDir] = useState('');
  const [storage, setStorage] = useState<StorageInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);
  /** Which quality row the user picked ('' when the prompt has no qualities). */
  const [selectedQualityId, setSelectedQualityId] = useState('');
  /** Size of the selected quality (updates with the dropdown). */
  const [selectedSize, setSelectedSize] = useState<number | null>(null);

  const close = useCallback(() => {
    window.vortexDesktop?.closeSelfWindow?.();
  }, []);

  // ---- Load the prompt ----
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const url = BACKEND_BASE + '/api/intercept/prompts/' + encodeURIComponent(promptId);
        const res = await fetch(url);
        const data = (await res.json()) as {
          ok: boolean;
          prompt?: InterceptPrompt;
          error?: string;
        };
        if (cancelled) return;
        if (data.ok && data.prompt) {
          setPrompt(data.prompt);
          setFilename(data.prompt.filename);
          setOutputDir(data.prompt.outputDir);
          const initialQualityId =
            data.prompt.qualityId ?? data.prompt.qualities?.[0]?.id ?? '';
          setSelectedQualityId(initialQualityId);
          const initialQuality = (data.prompt.qualities ?? []).find(
            (q) => q.id === initialQualityId
          );
          setSelectedSize(
            typeof initialQuality?.filesize === 'number'
              ? initialQuality.filesize
              : data.prompt.fileSize
          );
        } else {
          setLoadError(data.error ?? 'Prompt not found or expired');
        }
      } catch {
        if (!cancelled) setLoadError('Backend offline');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [promptId]);

  // ---- Free space refresh whenever save dir changes ----
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const query = outputDir ? '?path=' + encodeURIComponent(outputDir) : '';
        const res = await fetch(BACKEND_BASE + '/api/system/storage' + query);
        const data = (await res.json()) as StorageInfo & { ok?: boolean };
        if (!cancelled && typeof data.totalBytes === 'number') setStorage(data);
      } catch {
        /* offline */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [outputDir]);

  const browse = useCallback(async () => {
    const picked = await window.vortexDesktop?.selectFolder?.(outputDir);
    if (picked) setOutputDir(picked);
  }, [outputDir]);

  const resolve = useCallback(
    async (action: 'download' | 'queue' | 'browser' | 'cancel') => {
      setBusy(true);
      setResolveError(null);
      const url =
        BACKEND_BASE +
        '/api/intercept/prompts/' +
        encodeURIComponent(promptId) +
        '/resolve';
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action,
            filename,
            outputDir,
            qualityId: selectedQualityId || undefined,
          }),
        });
        let data: { ok?: boolean; error?: string } | null = null;
        try {
          data = (await res.json()) as { ok?: boolean; error?: string };
        } catch {
          data = null; /* non-JSON body (e.g. proxy/HTML error page) */
        }
        // 422 = the URL turned out to be an HTML/auth wall; surface it instead
        // of closing silently so the user can fall back to "Use Browser".
        if (!res.ok || data?.ok === false) {
          const detail =
            data?.error ??
            (res.status === 422
              ? 'This link is not a direct media file (HTML page or login wall).'
              : 'Request failed (' + res.status + ').');
          setResolveError(detail);
          setBusy(false);
          return;
        }
      } catch {
        setResolveError('Backend offline - could not send your choice.');
        setBusy(false);
        return;
      }
      close();
    },
    [promptId, filename, outputDir, selectedQualityId, close]
  );

  // ---- Keyboard: Enter = Download Now, Escape = Cancel ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!busy && prompt) void resolve('cancel');
        else close();
      } else if (e.key === 'Enter' && prompt && !busy) {
        e.preventDefault();
        void resolve('download');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [resolve, busy, prompt, close]);


  if (loadError) {
    return <ErrorBody loadError={loadError} close={close} />;
  }
  if (!prompt) {
    return <LoadingBody close={close} />;
  }
  return (
    <LoadedBody
      prompt={prompt}
      filename={filename}
      setFilename={setFilename}
      outputDir={outputDir}
      setOutputDir={setOutputDir}
      storage={storage}
      busy={busy}
      resolveError={resolveError}
      dismissError={() => setResolveError(null)}
      selectedQualityId={selectedQualityId}
      setSelectedQualityId={setSelectedQualityId}
      selectedSize={selectedSize}
      setSelectedSize={setSelectedSize}
      close={close}
      browse={browse}
      resolve={resolve}
    />
  );
}

function HeaderBar({ onClose }: { onClose: () => void }) {
  return (
    <div
      style={DRAG_STYLE}
      className="amg-carbon-bar flex h-8 shrink-0 items-center justify-between border-b border-line bg-[#121417] px-3"
    >
      <span className="text-[11px] font-medium text-sub">VortexGrab &mdash; Confirm Download</span>
      <button
        type="button"
        onClick={onClose}
        style={NO_DRAG_STYLE}
        className="flex h-7 w-7 items-center justify-center rounded text-muted transition hover:bg-elevated hover:text-ink"
        aria-label="Close"
      >
        <X className="h-3.5 w-3.5" strokeWidth={2} />
      </button>
    </div>
  );
}

function ErrorBody({ loadError, close }: { loadError: string; close: () => void }) {
  return (
    <PopupShell>
      <HeaderBar onClose={close} />
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6">
        <p className="text-[12.5px] text-ink">Prompt unavailable</p>
        <p className="text-center text-[11px] text-muted">{loadError}</p>
      </div>
    </PopupShell>
  );
}

function LoadingBody({ close }: { close: () => void }) {
  return (
    <PopupShell>
      <HeaderBar onClose={close} />
      <div className="flex flex-1 items-center justify-center">
        <p className="text-[11.5px] text-muted">Loading&hellip;</p>
      </div>
    </PopupShell>
  );
}

interface LoadedProps {
  prompt: InterceptPrompt;
  filename: string;
  setFilename: (v: string) => void;
  outputDir: string;
  setOutputDir: (v: string) => void;
  storage: StorageInfo | null;
  busy: boolean;
  resolveError: string | null;
  dismissError: () => void;
  selectedQualityId: string;
  setSelectedQualityId: (v: string) => void;
  selectedSize: number | null;
  setSelectedSize: (v: number | null) => void;
  close: () => void;
  browse: () => void;
  resolve: (action: 'download' | 'queue' | 'browser' | 'cancel') => void;
}

function LoadedBody(props: LoadedProps) {
  const {
    prompt,
    filename,
    setFilename,
    outputDir,
    setOutputDir,
    storage,
    busy,
    resolveError,
    dismissError,
    selectedQualityId,
    setSelectedQualityId,
    selectedSize,
    setSelectedSize,
    close,
    browse,
    resolve,
  } = props;
  const qualities = Array.isArray(prompt.qualities) ? prompt.qualities : [];
  const host = hostnameOf(prompt.url);
  const freeBytes = storage?.freeBytes ?? null;
  const isBrowser = prompt.source === 'browser';

  // The backend resolves outputDir to the real classified subfolder, so the
  // last path segment IS the auto subfolder (Videos, Music & Audio, ...).
  const KNOWN_SUBFOLDERS = [
    'Videos',
    'Music & Audio',
    'Torrents',
    'Programs & Archives',
    'Documents',
    'Other',
  ];
  const segments = outputDir.split(/[\\/]/).filter(Boolean);
  const lastSegment = segments[segments.length - 1] ?? '';
  const autoSubfolder = KNOWN_SUBFOLDERS.includes(lastSegment) ? lastSegment : null;

  /** Swap the filename extension + size readout to the newly chosen quality. */
  const onQualityChange = (nextId: string): void => {
    setSelectedQualityId(nextId);
    const picked = qualities.find((q) => q.id === nextId);
    setSelectedSize(typeof picked?.filesize === 'number' ? picked.filesize : null);
    const nextExt = (picked?.ext ?? '').replace(/^\./, '').toLowerCase();
    if (!nextExt) return;
    const dot = filename.lastIndexOf('.');
    // Only rewrite when the name already carries an extension.
    if (dot <= 0 || dot === filename.length - 1) return;
    setFilename(filename.slice(0, dot) + '.' + nextExt);
  };

  return (
    <PopupShell>
      <HeaderBar onClose={close} />

      <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="flex items-center gap-1 rounded border border-line bg-elevated px-1.5 py-[2px] text-[10.5px] text-sub">
            {prompt.detectedKind === 'magnet' ? (
              <Magnet className="h-[11px] w-[11px] text-accent" strokeWidth={1.9} />
            ) : prompt.detectedKind === 'direct' ? (
              <Link2 className="h-[11px] w-[11px] text-accent" strokeWidth={1.9} />
            ) : (
              <Globe className="h-[11px] w-[11px] text-accent" strokeWidth={1.9} />
            )}
            {KIND_LABEL[prompt.detectedKind]}
          </span>
          <span className="rounded border border-accent/40 bg-accent/10 px-1.5 py-[2px] text-[10.5px] text-accent">
            {SOURCE_LABEL[prompt.source]}
          </span>
          {qualities.length === 0 && prompt.qualityLabel && (
            <span className="rounded border border-line bg-elevated px-1.5 py-[2px] text-[10.5px] text-sub">
              {prompt.qualityLabel}
            </span>
          )}
          <span className="mono min-w-0 truncate text-[10.5px] text-muted">{host}</span>
          <span className="mono ml-auto shrink-0 text-[11px] text-sub">
            {formatBytes(selectedSize ?? prompt.fileSize)}
          </span>
        </div>

        {qualities.length > 0 && (
          <div>
            <label className="mb-1 block text-[10px] uppercase tracking-wide text-muted">
              Quality
            </label>
            <select
              className="input w-full !text-[11.5px] bg-elevated border-line text-ink"
              style={NO_DRAG_STYLE}
              value={selectedQualityId}
              onChange={(e) => onQualityChange(e.target.value)}
            >
              {qualities.map((q) => (
                <option key={q.id} value={q.id} className="bg-elevated text-ink">
                  {q.label}
                  {typeof q.filesize === 'number' && q.filesize > 0
                    ? '  ·  ' + formatBytes(q.filesize)
                    : ''}
                </option>
              ))}
            </select>
          </div>
        )}

        <div>
          <label className="mb-1 block text-[10px] uppercase tracking-wide text-muted">
            File Name
          </label>
          <input
            className="input mono w-full !text-[11.5px]"
            value={filename}
            spellCheck={false}
            style={NO_DRAG_STYLE}
            onChange={(e) => setFilename(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
          />
        </div>

        <div>
          <label className="mb-1 flex items-center gap-1 text-[10px] uppercase tracking-wide text-muted">
            Save To
            {autoSubfolder && (
              <span className="flex items-center gap-1 rounded bg-accent/10 px-1 py-px text-[9.5px] normal-case tracking-normal text-accent">
                <FolderOpen className="h-[9px] w-[9px]" strokeWidth={2} />
                auto: {autoSubfolder}
              </span>
            )}
          </label>
          <div className="flex items-center gap-1.5">
            <input
              className="input mono min-w-0 flex-1 !text-[11px]"
              value={outputDir}
              spellCheck={false}
              style={NO_DRAG_STYLE}
              onChange={(e) => setOutputDir(e.target.value)}
            />
            <button
              type="button"
              onClick={browse}
              style={NO_DRAG_STYLE}
              className="btn-secondary shrink-0 !h-[26px] !text-[11px]"
            >
              <FolderOpen className="h-[12px] w-[12px]" strokeWidth={1.9} />
              Browse
            </button>
          </div>
        </div>

        <div className="mt-auto flex items-center gap-1 text-[10.5px] text-muted">
          <HardDrive className="h-[11px] w-[11px] shrink-0" strokeWidth={1.9} />
          {freeBytes !== null ? 'Free: ' + formatBytes(freeBytes) : 'Free: --'}
          {prompt.mime && (
            <span className="mono ml-auto min-w-0 truncate text-[10px]">{prompt.mime}</span>
          )}
        </div>

        {resolveError && (
          <div
            role="alert"
            style={NO_DRAG_STYLE}
            className="flex items-start gap-1.5 rounded-md border border-err/50 bg-err/10 px-2 py-1.5 text-[10.5px] text-err"
          >
            <AlertTriangle className="mt-px h-[12px] w-[12px] shrink-0" strokeWidth={2} />
            <span className="min-w-0 flex-1 leading-snug">{resolveError}</span>
            <button
              type="button"
              onClick={dismissError}
              aria-label="Dismiss"
              className="shrink-0 text-err/70 transition hover:text-err"
            >
              <X className="h-[11px] w-[11px]" strokeWidth={2.2} />
            </button>
          </div>
        )}
      </div>

      <FooterBar busy={busy} isBrowser={isBrowser} resolve={resolve} />
    </PopupShell>
  );
}

function FooterBar({
  busy,
  isBrowser,
  resolve,
}: {
  busy: boolean;
  isBrowser: boolean;
  resolve: (action: 'download' | 'queue' | 'browser' | 'cancel') => void;
}) {
  return (
    <div
      className="amg-carbon-bar flex items-center gap-1.5 border-t border-line bg-[#121417] px-3 py-2"
      style={NO_DRAG_STYLE}
    >
      <button
        type="button"
        disabled={busy}
        onClick={() => resolve('download')}
        className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-[#EF233C] bg-[#EF233C] px-3 py-[7px] text-[11.5px] font-semibold text-white shadow-[0_0_16px_-4px_rgba(239,35,60,0.6)] transition hover:brightness-110 active:scale-[0.98] disabled:opacity-50"
      >
        <Download className="h-[13px] w-[13px]" strokeWidth={2} />
        Download Now
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => resolve('queue')}
        className="flex flex-1 items-center justify-center rounded-md border border-line bg-[#1A1D22] px-3 py-[7px] text-[11.5px] text-ink transition hover:border-accent/50 active:scale-[0.98] disabled:opacity-50"
      >
        Download Later
      </button>
      {isBrowser && (
        <button
          type="button"
          disabled={busy}
          onClick={() => resolve('browser')}
          className="flex items-center justify-center rounded-md border border-line bg-elevated px-3 py-[7px] text-[11.5px] text-sub transition hover:text-ink disabled:opacity-50"
        >
          Use Browser
        </button>
      )}
      <button
        type="button"
        disabled={busy}
        onClick={() => resolve('cancel')}
        className="flex items-center justify-center rounded-md border border-line bg-elevated px-3 py-[7px] text-[11.5px] text-sub transition hover:!text-err disabled:opacity-50"
      >
        Cancel
      </button>
    </div>
  );
}
