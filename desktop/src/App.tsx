import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { FileUp } from 'lucide-react';
import TitleBar from './components/TitleBar';
import Sidebar, { type ViewKey } from './components/Sidebar';
import StatusBar from './components/StatusBar';
import LinkGrabberView from './components/LinkGrabberView';
import DownloadsListView, { type DownloadsFilter } from './components/DownloadsListView';
import SettingsView from './components/SettingsView';
import ExtensionGuideModal, { EXT_GUIDE_DISMISS_KEY } from './components/ExtensionGuideModal';
import { useVortexSocket } from './hooks/useVortexSocket';
import { BACKEND_BASE, type ExtensionStatus } from './types';

const APP_VERSION = '1.0.0';
const BACKEND_PORT = 49152;
const EXT_STATUS_POLL_MS = 15_000;

interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error';
}

export default function App() {
  const { status, downloads, stats } = useVortexSocket();
  const [view, setView] = useState<ViewKey>('downloads');
  const [filter, setFilter] = useState<DownloadsFilter>('all');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dragging, setDragging] = useState(false);
  const [downloadsDir, setDownloadsDir] = useState<string | null>(null);
  const [extStatus, setExtStatus] = useState<ExtensionStatus | null>(null);
  const [extGuideOpen, setExtGuideOpen] = useState(false);
  // URL typed into the Downloads empty state, waiting to be auto-grabbed by
  // the LinkGrabber view on arrival.
  const [pendingGrabUrl, setPendingGrabUrl] = useState<string | null>(null);
  const dragDepth = useRef(0);
  const toastSeq = useRef(0);

  const pushToast = useCallback((message: string, kind: Toast['kind'] = 'info') => {
    const id = ++toastSeq.current;
    setToasts((prev) => [...prev, { id, message, kind }]);
    window.setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 3800);
  }, []);

  const loadSettings = useCallback(async () => {
    try {
      const res = await fetch(`${BACKEND_BASE}/api/settings`);
      const data = (await res.json()) as { ok: boolean; settings?: { downloadsDir: string } };
      if (data.ok && data.settings?.downloadsDir) setDownloadsDir(data.settings.downloadsDir);
    } catch {
      /* offline */
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  // ---------------------------------------------------------------
  // Live browser-extension heartbeat.
  // The extension pings POST /api/system/extension-ping from its MV3
  // service worker; we just poll the derived status so the sidebar pill
  // and Settings row stay truthful without a websocket subscription.
  // ---------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    let pollTimer: number | null = null;
    let autoOpenChecked = false;

    const fetchStatus = async (): Promise<ExtensionStatus | null> => {
      try {
        const res = await fetch(`${BACKEND_BASE}/api/system/extension-status`);
        const data = (await res.json()) as { ok?: boolean } & ExtensionStatus;
        if (cancelled || data?.ok === false) return null;
        setExtStatus(data);
        return data;
      } catch {
        return null;
      }
    };

    const isSmokeRun = (): boolean => {
      try {
        return new URLSearchParams(window.location.search).get('smoke') === '1';
      } catch {
        return false;
      }
    };

    const tick = async (): Promise<void> => {
      const status = await fetchStatus();
      if (cancelled || !status) return;
      // Auto-open the visual guide exactly once, on first launch, and only
      // after the backend confirmed it has never seen the extension.
      if (autoOpenChecked) return;
      autoOpenChecked = true;
      if (isSmokeRun()) return;
      if (status.everLinked) return;
      let dismissed = false;
      try {
        dismissed = localStorage.getItem(EXT_GUIDE_DISMISS_KEY) === '1';
      } catch {
        dismissed = false;
      }
      if (!dismissed) setExtGuideOpen(true);
    };

    void tick();
    pollTimer = window.setInterval(() => void tick(), EXT_STATUS_POLL_MS);

    return () => {
      cancelled = true;
      if (pollTimer) window.clearInterval(pollTimer);
    };
  }, []);

  const api = useCallback(
    async (path: string, init?: RequestInit): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch(`${BACKEND_BASE}${path}`, init);
        let data: { ok?: boolean; error?: string } = {};
        try {
          data = (await res.json()) as { ok?: boolean; error?: string };
        } catch {
          /* non-JSON body */
        }
        if (!res.ok || data.ok === false) return { ok: false, error: data.error ?? `HTTP ${res.status}` };
        return { ok: true };
      } catch {
        return { ok: false, error: 'Backend offline' };
      }
    },
    []
  );

  const pause = useCallback(
    async (id: string) => {
      const out = await api(`/api/downloads/${id}/pause`, { method: 'POST' });
      if (!out.ok) pushToast(out.error ?? 'Pause failed', 'error');
    },
    [api, pushToast]
  );

  const resume = useCallback(
    async (id: string) => {
      const out = await api(`/api/downloads/${id}/resume`, { method: 'POST' });
      if (!out.ok) pushToast(out.error ?? 'Resume failed', 'error');
    },
    [api, pushToast]
  );

  const retry = useCallback(
    async (id: string) => {
      const out = await api(`/api/downloads/${id}/retry`, { method: 'POST' });
      if (!out.ok) pushToast(out.error ?? 'Retry failed', 'error');
    },
    [api, pushToast]
  );

  const remove = useCallback(
    async (id: string, deleteFiles: boolean) => {
      const out = await api(`/api/downloads/${id}?deleteFile=${deleteFiles ? 'true' : 'false'}`, {
        method: 'DELETE',
      });
      if (!out.ok) pushToast(out.error ?? 'Remove failed', 'error');
      else pushToast(deleteFiles ? 'Removed + deleted file' : 'Removed');
    },
    [api, pushToast]
  );

  const pauseAll = useCallback(async () => {
    const out = await api('/api/downloads/pause-all', { method: 'POST' });
    if (!out.ok) pushToast(out.error ?? 'Pause-all failed', 'error');
    else pushToast('Paused active downloads');
  }, [api, pushToast]);

  const resumeAll = useCallback(async () => {
    const out = await api('/api/downloads/resume-all', { method: 'POST' });
    if (!out.ok) pushToast(out.error ?? 'Resume-all failed', 'error');
    else pushToast('Resumed paused downloads');
  }, [api, pushToast]);

  const clearCompleted = useCallback(async () => {
    const targets = downloads.filter((d) => d.status === 'completed' || d.status === 'cancelled');
    if (targets.length === 0) {
      pushToast('Nothing to clear');
      return;
    }
    // Delete every completed/cancelled row in ONE parallel sweep. Calling
    // remove() in a loop fired N separate DELETE requests, and each response
    // pushed its own "Removed" toast - a wall of toasts for one click.
    const results = await Promise.all(
      targets.map((t) =>
        api('/api/downloads/' + t.id + '?deleteFile=false', { method: 'DELETE' })
      )
    );
    const cleared = results.filter((r) => r.ok).length;
    if (cleared === 0) {
      pushToast('Could not clear completed items', 'error');
      return;
    }
    // The list updates itself via the live WebSocket snapshot.
    pushToast(`Cleared ${cleared} completed item(s)`);
  }, [downloads, api, pushToast]);

  /** Ask the backend to heal a stale filePath. Returns the resolved path or null. */
  const reconcile = useCallback(
    async (id: string): Promise<{ filePath: string | null; saveDir: string | null }> => {
      try {
        const res = await fetch(`${BACKEND_BASE}/api/downloads/${id}/reconcile`, {
          method: 'POST',
        });
        const data = (await res.json()) as {
          ok?: boolean;
          filePath?: string | null;
          saveDir?: string | null;
        };
        if (!res.ok || data.ok === false) return { filePath: null, saveDir: null };
        return { filePath: data.filePath ?? null, saveDir: data.saveDir ?? null };
      } catch {
        return { filePath: null, saveDir: null };
      }
    },
    []
  );

  const openFile = useCallback(
    async (id: string) => {
      const item = downloads.find((d) => d.id === id);
      const desktop = window.vortexDesktop;

      if (desktop?.openFile) {
        // 1) Try the path we already know about.
        if (item?.filePath) {
          const opened = await desktop.openFile(item.filePath);
          if (opened) return;
        }
        // 2) The recorded path was stale - reconcile, then retry.
        const { filePath } = await reconcile(id);
        if (filePath) {
          const opened = await desktop.openFile(filePath);
          if (opened) return;
        }
      }

      // 3) Last resort: let the backend do it (it also reconciles).
      const out = await api(`/api/downloads/${id}/open-file`, { method: 'POST' });
      if (!out.ok) pushToast(out.error ?? 'Could not open file', 'error');
    },
    [downloads, reconcile, api, pushToast]
  );

  const openFolder = useCallback(
    async (id: string) => {
      const item = downloads.find((d) => d.id === id);
      const desktop = window.vortexDesktop;

      if (desktop?.revealInExplorer) {
        // 1) Try the known file path (Explorer highlights it in place).
        if (item?.filePath) {
          const revealed = await desktop.revealInExplorer(item.filePath);
          if (revealed) return;
        }
        // 2) Stale path - reconcile and retry with the real file or its folder.
        const { filePath, saveDir } = await reconcile(id);
        const target = filePath ?? saveDir;
        if (target) {
          const revealed = await desktop.revealInExplorer(target);
          if (revealed) return;
        }
      }

      // 3) Last resort: backend opens Explorer itself.
      const out = await api(`/api/downloads/${id}/open-folder`, { method: 'POST' });
      if (!out.ok) pushToast(out.error ?? 'Could not open folder', 'error');
    },
    [downloads, reconcile, api, pushToast]
  );

  const addTorrentFile = useCallback(
    async (file: File): Promise<void> => {
      const contentBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Could not read file'));
        reader.onload = () => {
          const dataUrl = String(reader.result ?? '');
          resolve(dataUrl.slice(dataUrl.indexOf(',') + 1));
        };
        reader.readAsDataURL(file);
      });
      const out = await api('/api/downloads/torrent-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: file.name, contentBase64 }),
      });
      if (!out.ok) pushToast(out.error ?? 'Could not add torrent', 'error');
      else pushToast(`Torrent added: ${file.name}`);
    },
    [api, pushToast]
  );

  const pickTorrent = useCallback(async () => {
    const picked = await window.vortexDesktop?.pickTorrentFile();
    if (!picked) return;
    const out = await api('/api/downloads/torrent-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(picked),
    });
    if (!out.ok) pushToast(out.error ?? 'Could not add torrent', 'error');
    else pushToast(`Torrent added: ${picked.filename}`);
  }, [api, pushToast]);

  const saveDirChanged = useCallback(
    (nextDir: string) => {
      setDownloadsDir(nextDir);
    },
    []
  );

  const openGrabber = useCallback(() => setView('grabber'), []);

  const grabUrl = useCallback((url: string) => {
    setPendingGrabUrl(url);
    setView('grabber');
  }, []);

  // Ctrl+V anywhere jumps to Link Grabber with the clipboard pre-filled.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        const target = e.target as HTMLElement | null;
        const isInput = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA';
        if (isInput) return;
        setView('grabber');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Global .torrent drag & drop
  useEffect(() => {
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      if (!file.name.toLowerCase().endsWith('.torrent')) {
        pushToast('Only .torrent files are supported', 'error');
        return;
      }
      void addTorrentFile(file);
    };
    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [addTorrentFile, pushToast]);

  return (
    <div className="relative flex h-screen w-screen select-none flex-col overflow-hidden bg-[#0A0B0D] text-ink">
      {/* Matte AMG underglow: crimson ambient wash + titanium top hairline.
          While downloads run the wash breathes (amg-breathe, 4s). */}
      <div
        className={
          'pointer-events-none absolute inset-x-0 top-0 z-0 h-56 bg-[radial-gradient(ellipse_65%_100%_at_50%_0%,rgba(239,35,60,0.11),transparent)] origin-top ' +
          (stats.activeCount > 0 ? 'animate-[amg-breathe_4s_ease-in-out_infinite]' : '')
        }
      />
      <div className="pointer-events-none absolute inset-x-0 top-0 z-0 h-px bg-[linear-gradient(90deg,transparent,rgba(239,35,60,0.65),transparent)]" />

      <TitleBar version={APP_VERSION} port={BACKEND_PORT} />

      {/* AMG Ignition Sweep: razor crimson laser that fires on every tab switch. */}
      <motion.div
        key={'sweep-' + view}
        aria-hidden
        initial={{ scaleX: 0, opacity: 1 }}
        animate={{ scaleX: 1, opacity: [1, 1, 0] }}
        transition={{ duration: 0.55, ease: [0.22, 1, 0.36, 1] }}
        style={{ transformOrigin: 'left center' }}
        className="pointer-events-none absolute inset-x-0 top-[35px] z-30 h-[2px] bg-gradient-to-r from-[#EF233C] via-[#FF6B7A] to-transparent shadow-[0_0_12px_#EF233C]"
      />

      <div className="relative z-10 flex min-h-0 flex-1 overflow-hidden">
        <Sidebar
          active={view}
          onChange={setView}
          stats={stats}
          downloadsDir={downloadsDir}
          onOpenStorageSettings={() => setView('settings')}
          extensionStatus={extStatus}
          onOpenExtensionGuide={() => setExtGuideOpen(true)}
        />

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={view}
              className="flex h-full min-h-0 min-w-0 flex-col"
              initial={{ opacity: 0, y: 12, scale: 0.99 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -8, scale: 0.99 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            >
              {view === 'grabber' && (
                <LinkGrabberView
                  defaultSaveDir={downloadsDir}
                  onToast={pushToast}
                  onQueued={() => setView('downloads')}
                  onOpenSettings={() => setView('settings')}
                  onSaveDirChange={saveDirChanged}
                  pendingUrl={pendingGrabUrl}
                  onConsumedPendingUrl={() => setPendingGrabUrl(null)}
                />
              )}

              {view === 'downloads' && (
                <DownloadsListView
                  downloads={downloads}
                  filter={filter}
                  onFilterChange={setFilter}
                  onPause={pause}
                  onResume={resume}
                  onRetry={retry}
                  onRemove={remove}
                  onOpenFolder={openFolder}
                  onOpenFile={openFile}
                  onPauseAll={pauseAll}
                  onResumeAll={resumeAll}
                  onClearCompleted={clearCompleted}
                  onAddTorrent={pickTorrent}
                  onPasteGrab={openGrabber}
                  onGrabUrl={grabUrl}
                />
              )}

              {view === 'settings' && (
                <SettingsView
                  onToast={pushToast}
                  onDirChange={saveDirChanged}
                  extensionStatus={extStatus}
                  onOpenExtensionGuide={() => setExtGuideOpen(true)}
                />
              )}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>

      <StatusBar status={status} stats={stats} />

      <ExtensionGuideModal open={extGuideOpen} onClose={() => setExtGuideOpen(false)} />

      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-canvas/85">
          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-accent/60 bg-surface px-10 py-7">
            <FileUp className="h-6 w-6 text-accent" strokeWidth={1.7} />
            <p className="text-[12.5px] font-medium text-ink">Drop .torrent to start downloading</p>
          </div>
        </div>
      )}

      <div className="pointer-events-none fixed bottom-9 right-3 z-50 flex flex-col gap-1.5">
        <AnimatePresence initial={false}>
          {toasts.map((toast) => (
            <motion.div
              key={toast.id}
              layout
              initial={{ opacity: 0, x: 24, scale: 0.97 }}
              animate={{ opacity: 1, x: 0, scale: 1 }}
              exit={{ opacity: 0, x: 24, scale: 0.97 }}
              transition={{ duration: 0.18, ease: 'easeOut' }}
              onClick={() => setToasts((prev) => prev.filter((t) => t.id !== toast.id))}
              className={
                'pointer-events-auto max-w-[320px] cursor-pointer rounded-md border px-3 py-2 text-[11.5px] shadow-lg backdrop-blur ' +
                (toast.kind === 'error'
                  ? 'border-err/30 bg-[#1a0f10]/95 text-[#FCA5A5]'
                  : 'border-line bg-elevated/95 text-ink')
              }
            >
              {toast.message}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </div>
  );
}
