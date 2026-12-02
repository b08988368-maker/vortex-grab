import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, CircleDot, Copy, ExternalLink, FolderOpen, Puzzle, X } from 'lucide-react';
import {
  BACKEND_BASE,
  type BrowserTarget,
  type ExtensionStatus,
  type LinkExtensionResult,
} from '../types';

/** Set when the user opts out of the automatic startup guide. */
export const EXT_GUIDE_DISMISS_KEY = 'vortex_ext_guide_dismissed';

const STATUS_POLL_MS = 2000;

interface ExtensionGuideModalProps {
  open: boolean;
  onClose: () => void;
}

export default function ExtensionGuideModal({ open, onClose }: ExtensionGuideModalProps) {
  const [status, setStatus] = useState<ExtensionStatus | null>(null);
  const [browsers, setBrowsers] = useState<BrowserTarget[]>([]);
  const [extensionPath, setExtensionPath] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [linkResult, setLinkResult] = useState<LinkExtensionResult | null>(null);
  const [linkingId, setLinkingId] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const data = (await (
        await fetch(`${BACKEND_BASE}/api/system/extension-status`)
      ).json()) as ExtensionStatus & { ok?: boolean };
      if (data?.ok !== false) {
        setStatus(data);
        return data;
      }
    } catch {
      /* backend offline - keep the last known status */
    }
    return null;
  }, []);

  // Poll the live link state only while the dialog is open.
  useEffect(() => {
    if (!open) return;
    void refreshStatus();
    pollRef.current = window.setInterval(() => void refreshStatus(), STATUS_POLL_MS);
    return () => {
      if (pollRef.current) window.clearInterval(pollRef.current);
      pollRef.current = null;
    };
  }, [open, refreshStatus]);

  // Browsers + extension folder path come from the preload bridge.
  useEffect(() => {
    if (!open) return;
    void (async () => {
      try {
        const list = (await window.vortexDesktop?.getInstalledBrowsers?.()) ?? [];
        setBrowsers(list);
      } catch {
        setBrowsers([]);
      }
      try {
        setExtensionPath((await window.vortexDesktop?.getExtensionPath?.()) ?? null);
      } catch {
        setExtensionPath(null);
      }
    })();
  }, [open]);

  const linkToBrowser = useCallback(async (browserId: string) => {
    setLinkingId(browserId);
    try {
      const result = await window.vortexDesktop?.linkExtensionToBrowser?.(browserId);
      if (result) setLinkResult(result);
    } catch {
      /* bridge refused - leave the previous result in place */
    } finally {
      setLinkingId(null);
    }
  }, []);

  const openExtensionFolder = useCallback(async () => {
    try {
      await window.vortexDesktop?.openExtensionFolder?.();
    } catch {
      /* explorer refused */
    }
  }, []);

  const copyExtensionPath = useCallback(async () => {
    if (!extensionPath) return;
    try {
      await navigator.clipboard.writeText(extensionPath);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* clipboard blocked */
    }
  }, [extensionPath]);

  const linked = status?.linked === true;

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 flex items-center justify-center p-6"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
        >
          <div
            className="absolute inset-0 bg-black/70 backdrop-blur-sm"
            onClick={onClose}
            aria-hidden="true"
          />

          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="Connect the Browser Extension"
            className="surface relative z-10 w-full max-w-2xl overflow-hidden rounded-2xl border border-white/10 shadow-2xl"
            initial={{ opacity: 0, scale: 0.96, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          >
            <div className="amg-carbon-bar h-1 w-full" />

            <div className="flex items-start justify-between gap-4 border-b border-white/5 px-6 py-5">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent/12 ring-1 ring-accent/25">
                  <Puzzle className="h-5 w-5 text-accent" />
                </div>
                <div>
                  <h2 className="text-base font-semibold tracking-tight text-ink">
                    Connect the Browser Extension
                  </h2>
                  <p className="mt-1 text-xs leading-relaxed text-sub">
                    VortexGrab captures media from your browser tab. Link it once and the status
                    below turns green.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="btn-ghost -mr-1 -mt-1 rounded-lg p-2"
                aria-label="Close guide"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-[62vh] overflow-y-auto px-6 py-5">
              <div
                className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 ${
                  linked ? 'border-ok/25 bg-ok/8' : 'border-warn/25 bg-warn/8'
                }`}
              >
                <span className="relative flex h-2.5 w-2.5">
                  {!linked && (
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-warn opacity-60" />
                  )}
                  <span
                    className={`relative inline-flex h-2.5 w-2.5 rounded-full ${
                      linked ? 'bg-ok' : 'bg-warn'
                    }`}
                  />
                </span>
                <span className={`text-xs font-medium ${linked ? 'text-ok' : 'text-warn'}`}>
                  {linked
                    ? `Connected${
                        status?.browser
                          ? ` (${status.browser}${status.version ? ` v${status.version}` : ''})`
                          : ''
                      }`
                    : 'Not Linked Yet'}
                </span>
                {!linked && status?.everLinked && (
                  <span className="ml-auto text-[11px] text-muted">
                    Last seen {new Date(status.lastSeenAt ?? 0).toLocaleTimeString()}
                  </span>
                )}
              </div>

              <section className="mt-5">
                <h3 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted">
                  One-Click Browser Linking
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-sub">
                  We copy the extension folder path to your clipboard and open the extensions page
                  of the browser you pick.
                </p>

                <div className="mt-3 flex flex-wrap gap-2">
                  {browsers.length === 0 ? (
                    <span className="text-xs text-muted">
                      No supported browser detected. Use Open Extension Folder below.
                    </span>
                  ) : (
                    browsers.map((browser) => (
                      <button
                        key={browser.id}
                        type="button"
                        onClick={() => void linkToBrowser(browser.id)}
                        disabled={linkingId !== null}
                        className="btn-secondary flex items-center gap-2 rounded-lg px-3 py-2 text-xs disabled:opacity-50"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        {linkingId === browser.id ? 'Opening...' : `Link to ${browser.name}`}
                      </button>
                    ))
                  )}
                </div>

                {linkResult && (
                  <div className="mt-3 rounded-lg border border-ok/25 bg-ok/8 px-3 py-2 text-[11px] leading-relaxed text-ok">
                    <div className="flex items-center gap-1.5 font-medium">
                      <Check className="h-3.5 w-3.5" />
                      Path copied
                      {linkResult.openedBrowser ? ` & ${linkResult.openedBrowser} opened` : ''}{' '}
                      - follow steps 1-3 below
                    </div>
                    {linkResult.extensionsUrl && (
                      <div className="mono mt-1 text-[10px] text-ok/70">
                        {linkResult.extensionsUrl}
                      </div>
                    )}
                  </div>
                )}

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void openExtensionFolder()}
                    className="btn-ghost flex items-center gap-2 rounded-lg px-3 py-1.5 text-[11px]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    Open Extension Folder
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyExtensionPath()}
                    className="btn-ghost flex items-center gap-2 rounded-lg px-3 py-1.5 text-[11px]"
                  >
                    {copied ? (
                      <Check className="h-3.5 w-3.5 text-ok" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    {copied ? 'Copied' : 'Copy Path'}
                  </button>
                </div>

                {extensionPath && (
                  <div className="mono mt-2 truncate rounded-md bg-canvas/60 px-2.5 py-1.5 text-[10px] text-muted">
                    {extensionPath}
                  </div>
                )}
              </section>

              <section className="mt-6">
                <h3 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted">
                  3-Step Guide
                </h3>
                <ol className="mt-3 space-y-3">
                  <li className="flex items-start gap-3">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent/15 text-[11px] font-semibold text-accent ring-1 ring-accent/30">
                      1
                    </span>
                    <div>
                      <p className="text-xs font-medium text-ink">Turn on Developer mode</p>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-sub">
                        Open the browser extensions page (chrome://extensions, edge://extensions,
                        brave://extensions, opera://extensions, or vivaldi://extensions) and flip on
                        the Developer mode toggle.
                      </p>
                    </div>
                  </li>
                  <li className="flex items-start gap-3">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent/15 text-[11px] font-semibold text-accent ring-1 ring-accent/30">
                      2
                    </span>
                    <div>
                      <p className="text-xs font-medium text-ink">Load the extension</p>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-sub">
                        Either drag &amp; drop the extension folder onto the page, or click Load
                        unpacked, press Ctrl+V to paste the copied path, press Enter, then select
                        the folder.
                      </p>
                    </div>
                  </li>
                  <li className="flex items-start gap-3">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-accent/15 text-[11px] font-semibold text-accent ring-1 ring-accent/30">
                      3
                    </span>
                    <div>
                      <p className="text-xs font-medium text-ink">Confirm the link</p>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-sub">
                        The status pill at the top of this dialog turns green once the extension
                        reaches the backend. You can also watch the pill in the sidebar or Settings.
                      </p>
                    </div>
                  </li>
                </ol>
              </section>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/5 px-6 py-4">
              <CircleDot className="h-4 w-4 text-muted" aria-hidden="true" />
              <div className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    try {
                      localStorage.setItem(EXT_GUIDE_DISMISS_KEY, '1');
                    } catch {
                      /* storage blocked */
                    }
                    onClose();
                  }}
                  className="btn-primary rounded-lg px-4 py-2 text-xs"
                >
                  Do not show automatically on startup
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="btn-secondary rounded-lg px-4 py-2 text-xs"
                >
                  Done
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
