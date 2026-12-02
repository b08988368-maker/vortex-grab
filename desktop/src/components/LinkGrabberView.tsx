import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Clipboard,
  Copy,
  FileVideo,
  FolderOpen,
  Magnet,
  Music,
  RotateCcw,
  Settings,
  TriangleAlert,
} from 'lucide-react';
import { BACKEND_BASE } from '../types';
import type { GrabResult, QualityOption } from '../types';
import { formatBytes, formatDuration } from '../utils/format';
import { useStorage } from '../hooks/useStorage';

interface Props {
  defaultSaveDir: string | null;
  onQueued: () => void;
  onToast: (message: string, kind?: 'info' | 'error') => void;
  onOpenSettings: () => void;
  onSaveDirChange: (dir: string) => void;
  /** URL handed over from the Downloads empty state - auto-grabbed once. */
  pendingUrl?: string | null;
  /** Fired after pendingUrl has been loaded into the input + grabbed. */
  onConsumedPendingUrl?: () => void;
}

interface GrabApiResponse {
  ok: boolean;
  result?: GrabResult;
  error?: string;
}

interface StartDownloadResponse {
  ok: boolean;
  item?: unknown;
  error?: string;
}

const COOKIE_HINT = /cookie|DPAPI|decrypt|locked|profile/i;

function gb(n: number | null): string {
  if (n === null) return '--';
  const v = n / (1024 * 1024 * 1024);
  return v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2);
}

function qualityTitle(q: QualityOption): string {
  if (q.kind === 'audio_only') return q.tbr ? 'Audio ' + Math.round(q.tbr) + 'k' : 'Audio';
  if (q.kind === 'torrent') return 'Torrent';
  if (q.height) return q.height + 'p' + (q.fps && q.fps >= 50 ? String(Math.round(q.fps)) : '');
  return q.label;
}

function codecLabel(q: QualityOption): string {
  const ext = (q.ext || 'mp4').toUpperCase();
  const parts = [ext];
  if (q.vcodec) parts.push(q.vcodec.toUpperCase());
  if (q.needsMerge) parts.push('merge');
  return parts.join(' / ');
}

function audioLabel(q: QualityOption): string {
  if (q.kind === 'audio_only') return q.acodec ? q.acodec.toUpperCase() : 'audio';
  if (q.hasAudio === false) return 'no audio';
  if (q.acodec) return q.acodec.toUpperCase();
  return q.hasAudio ? 'audio' : '-';
}

function sizeLabel(q: QualityOption): string {
  const bytes = q.filesizeBytes ?? q.filesize;
  return bytes && bytes > 0 ? formatBytes(bytes) : '--';
}

function qualityIcon(q: QualityOption) {
  if (q.kind === 'audio_only') return <Music className="h-[12px] w-[12px] text-muted" strokeWidth={1.9} />;
  if (q.kind === 'torrent') return <Magnet className="h-[12px] w-[12px] text-muted" strokeWidth={1.9} />;
  return <FileVideo className="h-[12px] w-[12px] text-muted" strokeWidth={1.9} />;
}

export default function LinkGrabberView(props: Props) {
  return <Grabber {...props} />;
}

function Grabber({
  defaultSaveDir,
  onQueued,
  onToast,
  onOpenSettings,
  onSaveDirChange,
  pendingUrl,
  onConsumedPendingUrl,
}: Props) {
  const [url, setUrl] = useState('');
  const [result, setResult] = useState<GrabResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [queued, setQueued] = useState<Record<string, boolean>>({});
  const [copiedError, setCopiedError] = useState(false);
  const [saveDir, setSaveDir] = useState<string>(defaultSaveDir ?? '');
  const inputRef = useRef<HTMLInputElement | null>(null);

  const { storage } = useStorage(saveDir || null);

  useEffect(() => {
    if (defaultSaveDir && !saveDir) setSaveDir(defaultSaveDir);
  }, [defaultSaveDir, saveDir]);

  // Elapsed-seconds ticker while grabbing.
  useEffect(() => {
    if (!loading) {
      setElapsed(0);
      return;
    }
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [loading]);

  const isMagnet = /^magnet:\?/i.test(url.trim());

  const paste = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setUrl(text.trim());
        setError(null);
        setResult(null);
      }
    } catch {
      onToast('Clipboard blocked - paste with Ctrl+V', 'error');
    }
  }, [onToast]);

  // Ctrl+V anywhere in this view pulls the clipboard straight into the box.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        const target = e.target as HTMLElement | null;
        if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA') return;
        e.preventDefault();
        void paste();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paste]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // A URL passed from the Downloads empty state: load it into the box and
  // trigger the grab exactly once, then notify the parent it was consumed.
  useEffect(() => {
    const target = (pendingUrl ?? '').trim();
    if (!target || loading) return;
    setUrl(target);
    onConsumedPendingUrl?.();
    void grabRef.current?.(target);
  }, [pendingUrl, loading, onConsumedPendingUrl]);

  const grab = useCallback(async (explicitTarget?: string) => {
    const target = (explicitTarget ?? url).trim();
    if (!target || loading) return;
    setLoading(true);
    setError(null);
    setResult(null);
    setQueued({});
    try {
      const res = await fetch(`${BACKEND_BASE}/api/grab`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: target }),
      });
      let data: GrabApiResponse | null = null;
      try {
        data = (await res.json()) as GrabApiResponse;
      } catch {
        throw new Error('Backend returned HTTP ' + res.status + ' with a non-JSON body');
      }
      if (!res.ok || !data?.ok || !data.result) {
        setError(data?.error ?? 'Grab failed (HTTP ' + res.status + ')');
        return;
      }
      setResult(data.result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reach the backend - is the app running?');
    } finally {
      setLoading(false);
    }
  }, [url, loading]);

  // Latest grab() reference so the pendingUrl effect can call it without
  // ordering issues between the two hooks.
  const grabRef = useRef(grab);
  grabRef.current = grab;

  const copyError = useCallback(async () => {
    if (!error) return;
    try {
      await navigator.clipboard.writeText(error);
      setCopiedError(true);
      window.setTimeout(() => setCopiedError(false), 1800);
    } catch {
      onToast('Clipboard blocked', 'error');
    }
  }, [error, onToast]);

  const changeFolder = useCallback(async () => {
    const picked = await window.vortexDesktop?.selectFolder?.(saveDir || undefined);
    if (!picked) return;
    setSaveDir(picked);
    onSaveDirChange(picked);
    try {
      await fetch(`${BACKEND_BASE}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ downloadsDir: picked }),
      });
      onToast('Save folder updated');
    } catch {
      onToast('Backend offline', 'error');
    }
  }, [saveDir, onSaveDirChange, onToast]);

  const startDownload = useCallback(
    async (q: QualityOption | null) => {
      if (!result) return;
      const key = q?.id ?? 'torrent';
      try {
        const res = await fetch(`${BACKEND_BASE}/api/downloads`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: result.url,
            title: result.title,
            thumbnail: result.thumbnail,
            kind: result.kind,
            qualityId: q?.id ?? 'torrent',
            qualityLabel: q?.label ?? result.title,
            ext: q?.ext ?? 'torrent',
            directUrl: q?.directUrl,
            headers: result.headers,
            outputDir: saveDir || undefined,
          }),
        });
        let data: StartDownloadResponse | null = null;
        try {
          data = (await res.json()) as StartDownloadResponse;
        } catch {
          data = null;
        }
        if (!res.ok || !data?.ok) {
          onToast(data?.error ?? 'Could not queue download (HTTP ' + res.status + ')', 'error');
          return;
        }
        setQueued((prev) => ({ ...prev, [key]: true }));
        onToast('Added to queue');
        onQueued();
      } catch {
        onToast('Backend offline - could not queue download', 'error');
      }
    },
    [result, saveDir, onQueued, onToast]
  );

  const startMagnet = useCallback(async () => {
    const target = url.trim();
    if (!target) return;
    try {
      const res = await fetch(`${BACKEND_BASE}/api/downloads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: target, kind: 'torrent_magnet', outputDir: saveDir || undefined }),
      });
      let data: StartDownloadResponse | null = null;
      try {
        data = (await res.json()) as StartDownloadResponse;
      } catch {
        data = null;
      }
      if (!res.ok || !data?.ok) {
        onToast(data?.error ?? 'Could not start torrent', 'error');
        return;
      }
      setQueued((prev) => ({ ...prev, magnet: true }));
      onToast('Torrent added to queue');
      onQueued();
    } catch {
      onToast('Backend offline - could not start torrent', 'error');
    }
  }, [url, saveDir, onQueued, onToast]);

  const openTorrentFile = useCallback(async () => {
    const picked = await window.vortexDesktop?.pickTorrentFile();
    if (!picked) return;
    try {
      const res = await fetch(`${BACKEND_BASE}/api/downloads/torrent-file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...picked, outputDir: saveDir || undefined }),
      });
      let data: StartDownloadResponse | null = null;
      try {
        data = (await res.json()) as StartDownloadResponse;
      } catch {
        data = null;
      }
      if (!res.ok || !data?.ok) {
        onToast(data?.error ?? 'Could not open torrent file', 'error');
        return;
      }
      onToast('Torrent added: ' + picked.filename);
      onQueued();
    } catch {
      onToast('Backend offline - could not open torrent file', 'error');
    }
  }, [saveDir, onQueued, onToast]);

  const showCookieButton = useMemo(() => Boolean(error && COOKIE_HINT.test(error)), [error]);
  const free = storage?.freeBytes ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-3 p-5">
        {/* URL command bar */}
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <input
              ref={inputRef}
              type="text"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void grab();
              }}
              placeholder="Paste video URL, .m3u8, or magnet:..."
              className="input pr-[70px]"
              spellCheck={false}
            />
            <button
              type="button"
              onClick={() => void paste()}
              className="absolute right-1 top-1/2 -translate-y-1/2 rounded px-2 py-1 text-[11px] font-medium text-sub transition hover:bg-elevatedHover hover:text-ink"
            >
              <Clipboard className="mr-0.5 inline h-[10px] w-[10px]" strokeWidth={1.9} />
              Paste
            </button>
          </div>
          <button
            type="button"
            onClick={() => void grab()}
            disabled={loading || url.trim().length === 0}
            className="btn-primary w-[64px]"
          >
            {loading ? 'Grabbing' : 'Grab'}
          </button>
          <button type="button" onClick={() => void openTorrentFile()} className="btn-secondary" title="Open .torrent file">
            .torrent
          </button>
        </div>

        {/* Dual counter-rotating turbine spinner + live elapsed timer */}
        {loading && (
          <div className="flex items-center gap-3 rounded-md border border-line bg-surface px-3 py-2.5">
            <span className="relative flex h-6 w-6 items-center justify-center">
              <span
                aria-hidden
                className="absolute inset-0 rounded-full border-2 border-t-transparent"
                style={{
                  borderColor: 'rgba(239,35,60,0.85) transparent rgba(239,35,60,0.2) transparent',
                  animation: 'amg-spin-slow 1s linear infinite',
                }}
              />
              <span
                aria-hidden
                className="absolute inset-[5px] rounded-full border-2 border-transparent"
                style={{
                  borderTopColor: 'rgba(244,245,247,0.75)',
                  borderRightColor: 'rgba(244,245,247,0.2)',
                  animation: 'amg-spin-rev 0.7s linear infinite',
                }}
              />
            </span>
            <span className="text-[12px] font-medium text-ink">Extracting streams &amp; formats...</span>
            <span className="mono ml-auto text-[12px] text-sub">{elapsed}s</span>
          </div>
        )}

        {/* Error banner with cookie shortcut */}
        {error && (
          <div className="rounded-md border border-err/30 bg-err/[0.06] p-2.5">
            <div className="flex items-start gap-2">
              <TriangleAlert className="mt-[2px] h-[13px] w-[13px] shrink-0 text-err" strokeWidth={1.9} />
              <p className="mono min-w-0 flex-1 whitespace-pre-wrap break-words text-[11px] leading-[16px] text-[#FCA5A5]">
                {error}
              </p>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-[21px]">
              <button type="button" onClick={() => void copyError()} className="btn-secondary !py-1 !text-[11px]">
                <Copy className="h-[11px] w-[11px]" />
                {copiedError ? 'Copied' : 'Copy Error'}
              </button>
              <button type="button" onClick={() => void grab()} className="btn-secondary !py-1 !text-[11px]">
                <RotateCcw className="h-[11px] w-[11px]" />
                Retry
              </button>
              {showCookieButton && (
                <button type="button" onClick={onOpenSettings} className="btn-secondary !border-warn/40 !py-1 !text-[11px] !text-warn">
                  <Settings className="h-[11px] w-[11px]" />
                  Configure Cookies in Settings
                </button>
              )}
            </div>
          </div>
        )}

        {/* Media header: 168x94 thumbnail */}
        {result && (
          <div className="flex items-start gap-3 rounded-md border border-line bg-surface p-3">
            {result.thumbnail ? (
              <img
                src={result.thumbnail}
                alt=""
                className="h-[94px] w-[168px] shrink-0 rounded bg-elevated object-cover"
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).style.visibility = 'hidden';
                }}
              />
            ) : (
              <div className="flex h-[94px] w-[168px] shrink-0 items-center justify-center rounded bg-elevated">
                <FileVideo className="h-5 w-5 text-muted" strokeWidth={1.6} />
              </div>
            )}
            <div className="min-w-0 flex-1">
              <p className="clamp-1 text-[12.5px] font-medium text-ink" title={result.title}>
                {result.title}
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted">
                {result.duration !== null && <span className="mono">{formatDuration(result.duration)}</span>}
                {result.uploader && <span className="clamp-1 max-w-[220px]">{result.uploader}</span>}
                <span className="rounded border border-line px-1 py-px text-[10px]">{result.extractor}</span>
                <span className="mono text-[10.5px]">{result.qualities.length} formats</span>
              </div>
              <p className="mono clamp-1 mt-1 text-[10px] text-muted" title={result.url}>
                {result.url}
              </p>
            </div>
          </div>
        )}

        {/* Save To bar with live free space */}
        <div className="flex items-center gap-2 rounded-md border border-line bg-surface px-2.5 py-1.5">
          <span className="shrink-0 text-[11px] text-muted">Save to</span>
          <span className="mono clamp-1 min-w-0 flex-1 text-[11px] text-sub" title={saveDir}>
            {saveDir || 'Default downloads folder'}
          </span>
          <span className="mono shrink-0 text-[11px] text-muted">
            {free !== null ? gb(free) + ' GB free' : '-- GB free'}
          </span>
          <button type="button" onClick={() => void changeFolder()} className="btn-secondary shrink-0 !py-1 !text-[11px]">
            <FolderOpen className="h-[11px] w-[11px]" strokeWidth={1.9} />
            Change Folder
          </button>
        </div>

        {/* Magnet quick action */}
        {isMagnet && (
          <div className="flex items-center justify-between rounded-md border border-line bg-surface px-3 py-2">
            <span className="flex items-center gap-2 text-[12px] text-sub">
              <Magnet className="h-[13px] w-[13px]" strokeWidth={1.8} />
              Magnet link
            </span>
            <button
              type="button"
              onClick={() => void startMagnet()}
              disabled={queued.magnet === true}
              className="btn-primary !py-1 !text-[11px]"
            >
              {queued.magnet ? 'Queued' : 'Start Torrent'}
            </button>
          </div>
        )}

        {/* Quality table: 42px rows, staggered AMG entrance */}
        {result && result.qualities.length > 0 && (
          <div className="overflow-hidden rounded-md border border-line">
            <div className="flex items-center gap-3 border-b border-line bg-surface px-3 text-[10px] font-medium uppercase tracking-wide text-muted">
              <span className="w-[92px] shrink-0 py-1.5">Quality</span>
              <span className="flex-1 py-1.5">Codec / Container</span>
              <span className="w-[84px] shrink-0 py-1.5">Audio</span>
              <span className="w-[84px] shrink-0 py-1.5 text-right">Est. Size</span>
              <span className="w-[86px] shrink-0 py-1.5 text-right">Action</span>
            </div>
            {result.qualities.map((q, i) => {
              const isQueued = queued[q.id] === true;
              return (
                <motion.div
                  key={q.id}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: i * 0.03, duration: 0.16, ease: 'easeOut' }}
                  className={
                    'group flex h-[42px] items-center gap-3 border-l-2 border-transparent px-3 hover:border-[#EF233C] ' +
                    (i % 2 === 1 ? 'bg-surface/40' : 'bg-canvas')
                  }
                >
                  <span className="flex w-[92px] shrink-0 items-center gap-1.5">
                    {qualityIcon(q)}
                    <span className="mono truncate text-[12.5px] font-medium text-ink">{qualityTitle(q)}</span>
                  </span>
                  <span className="mono clamp-1 flex-1 text-[12.5px] text-sub" title={q.formatNote ?? undefined}>
                    {codecLabel(q)}
                  </span>
                  <span
                    className={
                      'mono w-[84px] shrink-0 truncate text-[12.5px] ' +
                      (q.hasAudio === false ? 'text-warn' : 'text-sub')
                    }
                  >
                    {audioLabel(q)}
                  </span>
                  <span className="mono w-[84px] shrink-0 text-right text-[12.5px] text-sub">{sizeLabel(q)}</span>
                  <span className="flex w-[86px] shrink-0 justify-end">
                    <button
                      type="button"
                      onClick={() => void startDownload(q)}
                      disabled={isQueued}
                      className={(isQueued ? 'btn-secondary !text-ok ' : 'btn-primary ') + '!px-2 !py-[3px] !text-[11px]'}
                    >
                      {isQueued ? 'Queued' : 'Download'}
                    </button>
                  </span>
                </motion.div>
              );
            })}
          </div>
        )}

        {/* Idle hint */}
        {!result && !error && !loading && (
          <p className="flex items-center gap-1.5 px-1 text-[11px] text-muted">
            <Clipboard className="h-[11px] w-[11px]" strokeWidth={1.8} />
            Press Ctrl+V anywhere to paste a link. YouTube, TikTok, Instagram, X, Vimeo, HLS streams and magnets are supported.
          </p>
        )}
      </div>
    </div>
  );
}
