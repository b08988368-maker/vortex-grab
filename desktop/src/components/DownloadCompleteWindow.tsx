import { useCallback, useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { Check, FolderOpen, ExternalLink, X } from 'lucide-react';
import { BACKEND_BASE } from '../types';
import type { DownloadItem } from '../types';

interface Props {
  downloadId: string;
}

const DRAG_STYLE = { WebkitAppRegion: 'drag' } as React.CSSProperties;
const NO_DRAG_STYLE = { WebkitAppRegion: 'no-drag' } as React.CSSProperties;

/** IDM-style completion popup entry: snappy matte-AMG spring. */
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

export default function DownloadCompleteWindow({ downloadId }: Props) {
  const [item, setItem] = useState<DownloadItem | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Inline error shown when Open File / Open Folder fails (never a silent no-op). */
  const [actionError, setActionError] = useState<string | null>(null);

  const close = useCallback(() => {
    window.vortexDesktop?.closeSelfWindow?.();
  }, []);

  // ---- Load the download item ----
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(BACKEND_BASE + '/api/downloads');
        const data = (await res.json()) as {
          ok: boolean;
          items?: DownloadItem[];
          error?: string;
        };
        if (cancelled) return;
        const found = data.ok && Array.isArray(data.items)
          ? data.items.find((d) => d.id === downloadId)
          : null;
        if (found) setItem(found);
        else setLoadError(data.error ?? 'Download not found');
      } catch {
        if (!cancelled) setLoadError('Backend offline');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [downloadId]);

  // ---- Keyboard: Escape = Close ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);

  /** Backend fallback: it runs reconcileFilePath() so merged/renamed outputs
   *  are found even when the IPC path is stale. Returns true on success. */
  const backendAction = useCallback(
    async (action: 'open-file' | 'open-folder'): Promise<boolean> => {
      if (!item?.id) return false;
      try {
        const res = await fetch(
          BACKEND_BASE + '/api/downloads/' + encodeURIComponent(item.id) + '/' + action,
          { method: 'POST' }
        );
        if (!res.ok) return false;
        const data = (await res.json()) as { ok?: boolean };
        return data?.ok === true;
      } catch {
        return false;
      }
    },
    [item?.id]
  );

  const openFile = useCallback(async () => {
    const target = item?.filePath;
    setActionError(null);
    if (target) {
      const ok = await window.vortexDesktop?.openFile?.(target);
      if (ok) {
        close();
        return;
      }
    }
    // IPC path failed (stale filePath / no association) -> backend reconcile.
    if (await backendAction('open-file')) {
      close();
      return;
    }
    setActionError(
      target
        ? 'Could not open the file. It may have been moved or renamed.'
        : 'No file path recorded for this download.'
    );
  }, [item?.filePath, backendAction, close]);

  const openFolder = useCallback(async () => {
    const target = item?.filePath ?? item?.saveDir;
    setActionError(null);
    if (target) {
      const ok = await window.vortexDesktop?.revealInExplorer?.(target);
      if (ok) {
        close();
        return;
      }
    }
    if (await backendAction('open-folder')) {
      close();
      return;
    }
    setActionError('Could not locate the download folder on disk.');
  }, [item?.filePath, item?.saveDir, backendAction, close]);

  if (loadError) {
    return (
      <PopupShell>
        <HeaderBar onClose={close} />
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-5">
          <p className="text-[12.5px] text-ink">Download unavailable</p>
          <p className="text-center text-[11px] text-muted">{loadError}</p>
        </div>
      </PopupShell>
    );
  }

  if (!item) {
    return (
      <PopupShell>
        <HeaderBar onClose={close} />
        <div className="flex flex-1 items-center justify-center">
          <p className="text-[11.5px] text-muted">Loading&hellip;</p>
        </div>
      </PopupShell>
    );
  }

  return (
    <PopupShell>
      <HeaderBar onClose={close} />

      <div className="flex min-h-0 flex-1 items-start gap-2.5 px-3.5 py-3">
        <span className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-full border border-[#10B981]/40 bg-[#10B981]/15">
          <Check className="h-[17px] w-[17px] text-[#10B981]" strokeWidth={2.6} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="line-clamp-2 text-[12px] font-medium leading-[16px] text-ink" title={item.title}>
            {item.title}
          </p>
          <div className="flex items-center gap-1.5 text-[10.5px] text-muted">
            <span className="mono shrink-0 text-sub">{formatBytes(item.totalBytes || item.downloadedBytes)}</span>
            <span>&middot;</span>
            <span className="mono min-w-0 truncate" title={item.saveDir}>
              {item.saveDir}
            </span>
          </div>
        </div>
      </div>

      {actionError && (
        <div
          role="alert"
          className="mx-3 mb-1 flex items-start gap-1.5 rounded-md border border-err/50 bg-err/10 px-2 py-1.5 text-[10.5px] text-err"
        >
          <span className="min-w-0 flex-1 leading-snug">{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label="Dismiss"
            style={NO_DRAG_STYLE}
            className="shrink-0 text-err/70 transition hover:text-err"
          >
            <X className="h-[11px] w-[11px]" strokeWidth={2.2} />
          </button>
        </div>
      )}

      <div className="amg-carbon-bar flex items-center gap-1.5 border-t border-line bg-[#121417] px-3 py-2" style={NO_DRAG_STYLE}>
        <button
          type="button"
          onClick={() => void openFile()}
          disabled={!item.filePath}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-[#10B981] bg-[#10B981] px-3 py-[7px] text-[11.5px] font-semibold text-[#0A0B0D] shadow-[0_0_16px_-4px_rgba(16,185,129,0.6)] transition hover:brightness-110 active:scale-[0.98] disabled:opacity-40"
        >
          <ExternalLink className="h-[13px] w-[13px]" strokeWidth={2} />
          Open File
        </button>
        <button
          type="button"
          onClick={() => void openFolder()}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-line bg-elevated px-3 py-[7px] text-[11.5px] text-ink transition hover:border-accent/50"
        >
          <FolderOpen className="h-[13px] w-[13px]" strokeWidth={1.9} />
          Open Folder
        </button>
        <button
          type="button"
          onClick={close}
          className="flex items-center justify-center rounded-md border border-line bg-elevated px-3 py-[7px] text-[11.5px] text-sub transition hover:text-ink"
        >
          Close
        </button>
      </div>
    </PopupShell>
  );
}

function HeaderBar({ onClose }: { onClose: () => void }) {
  return (
    <div
      style={DRAG_STYLE}
      className="amg-carbon-bar flex h-8 shrink-0 items-center justify-between border-b border-line bg-[#121417] px-3"
    >
      <span className="flex items-center gap-1.5 text-[11px] font-medium text-sub">
        <span className="h-[6px] w-[6px] rounded-full bg-[#10B981]" />
        Download Complete
      </span>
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
