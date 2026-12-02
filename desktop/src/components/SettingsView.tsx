import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, FolderOpen, HardDrive, LogOut, Puzzle, RefreshCw } from 'lucide-react';
import { BACKEND_BASE } from '../types';
import type {
  AppSettings,
  CookieBrowser,
  CookieSyncStatus,
  EngineInfo,
  ExtensionStatus,
  StorageInfo,
} from '../types';
import { formatBytes } from '../utils/format';

interface Props {
  onToast: (message: string, kind?: 'info' | 'error') => void;
  onDirChange: (dir: string) => void;
  /** Live extension heartbeat from App's 15s poll (null before the first poll). */
  extensionStatus?: ExtensionStatus | null;
  /** Opens the visual ExtensionGuideModal. */
  onOpenExtensionGuide?: () => void;
}

const COOKIE_BROWSERS: { value: CookieBrowser; label: string }[] = [
  { value: 'extension', label: 'Extension Auto-Sync - Brave / Chrome / Edge' },
  { value: 'none', label: 'None' },
  { value: 'firefox', label: 'Firefox' },
  { value: 'edge', label: 'Edge' },
  { value: 'chrome', label: 'Chrome' },
  { value: 'brave', label: 'Brave' },
];

function Section({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="overflow-hidden rounded-lg border border-line bg-surface">
      <div className="border-b border-line bg-canvas px-3 py-1.5">
        <h2 className="text-[11px] font-semibold uppercase tracking-wide text-sub">{title}</h2>
        {note && <p className="mt-0.5 text-[10.5px] text-muted">{note}</p>}
      </div>
      {children}
    </section>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 border-b border-line px-3 py-2.5 last:border-b-0">
      <div className="w-[196px] shrink-0">
        <p className="text-[12px] text-ink">{label}</p>
        {hint && <p className="mt-0.5 text-[10.5px] leading-[14px] text-muted">{hint}</p>}
      </div>
      <div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>
    </div>
  );
}

function diskColor(free: number | null, total: number | null): string {
  if (free === null || total === null || total <= 0) return 'bg-accent';
  const pct = (free / total) * 100;
  if (free < 5 * 1024 * 1024 * 1024) return 'bg-err';
  if (pct < 10) return 'bg-warn';
  return 'bg-accent';
}

export default function SettingsView({
  onToast,
  onDirChange,
  extensionStatus,
  onOpenExtensionGuide,
}: Props) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [storage, setStorage] = useState<StorageInfo | null>(null);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [extensionPath, setExtensionPath] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [ytdlpMsg, setYtdlpMsg] = useState<string | null>(null);

  const loadStorage = useCallback(async (dir?: string) => {
    try {
      const query = dir ? '?path=' + encodeURIComponent(dir) : '';
      const res = await fetch(`${BACKEND_BASE}/api/system/storage${query}`);
      const data = (await res.json()) as StorageInfo & { ok?: boolean };
      if (typeof data.totalBytes === 'number') setStorage(data);
    } catch {
      setStorage(null);
    }
  }, []);

  const loadEngines = useCallback(async () => {
    try {
      const res = await fetch(`${BACKEND_BASE}/api/system/engines`);
      const data = (await res.json()) as { ok: boolean; engines?: EngineInfo[] };
      if (data.ok && Array.isArray(data.engines)) setEngines(data.engines);
    } catch {
      setEngines([]);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch(`${BACKEND_BASE}/api/settings`);
        const data = (await res.json()) as { ok: boolean; settings?: AppSettings };
        if (data.ok && data.settings) {
          setSettings(data.settings);
          void loadStorage(data.settings.downloadsDir);
        }
      } catch {
        onToast('Backend offline - settings unavailable', 'error');
      }
    })();
    void loadEngines();
    void window.vortexDesktop?.getExtensionPath?.().then(setExtensionPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const patch = useCallback(
    async (body: Partial<AppSettings>): Promise<void> => {
      try {
        const res = await fetch(`${BACKEND_BASE}/api/settings`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = (await res.json()) as { ok: boolean; settings?: AppSettings; error?: string };
        if (data.ok && data.settings) {
          setSettings(data.settings);
          onToast('Saved');
          // Keep the Electron main process in sync (tray / login item / popups).
          if (window.vortexDesktop?.applyOsSettings || window.vortexDesktop?.applySettings) {
            try {
              window.vortexDesktop.applyOsSettings?.(data.settings as unknown as Record<string, unknown>);
              window.vortexDesktop.applySettings?.(data.settings as unknown as Record<string, unknown>);
            } catch {
              /* non-Electron or older preload */
            }
          }
          if (typeof body.downloadsDir === 'string') {
            onDirChange(data.settings.downloadsDir);
            void loadStorage(data.settings.downloadsDir);
          }
        } else {
          onToast(data.error ?? 'Could not save', 'error');
        }
      } catch {
        onToast('Backend offline', 'error');
      }
    },
    [onToast, onDirChange, loadStorage]
  );

  const browseDir = useCallback(async () => {
    const picked =
      (await window.vortexDesktop?.selectFolder?.(settings?.downloadsDir)) ??
      (await window.vortexDesktop?.pickFolder?.());
    if (picked) void patch({ downloadsDir: picked });
  }, [patch, settings?.downloadsDir]);

  // ---- Live extension cookie-sync status ----
  const [cookieSync, setCookieSync] = useState<CookieSyncStatus | null>(null);

  const loadCookieStatus = useCallback(async () => {
    try {
      const res = await fetch(`${BACKEND_BASE}/api/system/cookies-status`);
      const data = (await res.json()) as { ok?: boolean } & CookieSyncStatus;
      if (data && data.ok !== false) setCookieSync(data);
    } catch {
      /* offline */
    }
  }, []);

  useEffect(() => {
    if (settings?.cookiesFromBrowser !== 'extension') return;
    void loadCookieStatus();
    const timer = window.setInterval(() => void loadCookieStatus(), 5000);
    return () => window.clearInterval(timer);
  }, [settings?.cookiesFromBrowser, loadCookieStatus]);

  const browseCookies = useCallback(async () => {
    const picked = await window.vortexDesktop?.selectFile?.({
      title: 'Select cookies.txt',
      filters: [{ name: 'Cookies', extensions: ['txt'] }],
    });
    if (picked) void patch({ cookiesFilePath: picked });
  }, [patch]);

  const revealDir = useCallback(async () => {
    if (!settings?.downloadsDir) return;
    if (window.vortexDesktop?.revealInExplorer) {
      await window.vortexDesktop.revealInExplorer(settings.downloadsDir);
      return;
    }
    try {
      await fetch(`${BACKEND_BASE}/api/system/open-path`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: settings.downloadsDir, mode: 'open' }),
      });
    } catch {
      onToast('Backend offline', 'error');
    }
  }, [settings?.downloadsDir, onToast]);

  const copyPath = useCallback(async () => {
    if (!extensionPath) return;
    try {
      await navigator.clipboard.writeText(extensionPath);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      onToast('Clipboard blocked', 'error');
    }
  }, [extensionPath, onToast]);

  const openExtensionFolder = useCallback(async () => {
    try {
      await window.vortexDesktop?.openExtensionFolder?.();
      onToast('Extension folder opened (path copied)');
    } catch {
      onToast('Could not open extension folder', 'error');
    }
  }, [onToast]);

  const extLinked = extensionStatus?.linked === true;

  const updateYtdlp = useCallback(async () => {
    setUpdating(true);
    setYtdlpMsg(null);
    try {
      const res = await fetch(`${BACKEND_BASE}/api/system/update-ytdlp`, { method: 'POST' });
      const data = (await res.json()) as { ok: boolean; version?: string; error?: string };
      if (data.ok) {
        setYtdlpMsg(data.version ? 'v' + data.version : 'Updated');
        onToast('yt-dlp ' + (data.version ?? 'updated'));
        void loadEngines();
      } else {
        setYtdlpMsg(data.error ?? 'Update failed');
        onToast(data.error ?? 'Update failed', 'error');
      }
    } catch {
      setYtdlpMsg('Backend offline');
      onToast('Backend offline', 'error');
    } finally {
      setUpdating(false);
    }
  }, [onToast, loadEngines]);

  const free = storage?.freeBytes ?? null;
  const total = storage?.totalBytes ?? null;
  const usedPct = free !== null && total !== null && total > 0 ? ((total - free) / total) * 100 : 0;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-2.5 p-4">
        {/* 1. Storage */}
        <Section title="Storage" note="Where finished downloads are written on disk.">
          <Row label="Download Directory" hint="Organized subfolders appear here when enabled below.">
            <input className="input mono flex-1 !text-[11px]" value={settings?.downloadsDir ?? ''} readOnly spellCheck={false} />
            <button type="button" onClick={() => void revealDir()} className="btn-ghost" title="Open in Explorer">
              <FolderOpen className="h-[13px] w-[13px]" strokeWidth={1.9} />
            </button>
            <button type="button" onClick={() => void browseDir()} className="btn-secondary">
              Browse
            </button>
          </Row>
          <Row label="Disk" hint={storage ? storage.resolvedMountPath : undefined}>
            <span className="flex flex-1 items-center gap-2">
              <HardDrive className="h-[13px] w-[13px] text-muted" strokeWidth={1.9} />
              <span className="mono text-[11.5px] text-ink">
                {free !== null ? formatBytes(free) + ' free' : '-- free'}
                {total !== null && <span className="text-muted"> of {formatBytes(total)}</span>}
              </span>
            </span>
            <span className="mono shrink-0 text-[11px] text-muted">{usedPct.toFixed(0)}% used</span>
            <div className="h-[6px] w-[140px] shrink-0 overflow-hidden rounded-full bg-elevated">
              <div
                className={'h-full rounded-full ' + diskColor(free, total)}
                style={{ width: Math.min(100, Math.max(1, usedPct)) + '%' }}
              />
            </div>
          </Row>
          <Row label="Organize by Type" hint="Files land in smart subfolders under your download directory.">
            <Toggle value={settings?.organizeByType === true} onChange={(v) => void patch({ organizeByType: v })} />
          </Row>
          {settings?.organizeByType === true && (
            <div className="flex flex-wrap gap-1.5 border-t border-line px-3 py-2">
              <span className="mono text-[10px] leading-[18px] text-muted">subfolders:</span>
              {['Videos', 'Music & Audio', 'Torrents', 'Programs & Archives', 'Documents'].map((folder) => (
                <span
                  key={folder}
                  className="mono rounded border border-line bg-elevated px-1.5 py-px text-[10px] leading-[15px] text-sub"
                >
                  {folder}
                </span>
              ))}
            </div>
          )}
        </Section>

        {/* 2. Downloads & Speed */}
        <Section title="Downloads and Speed">
          <Row label="Max Concurrent Downloads" hint="How many items run at the same time (1-8).">
            <Stepper
              value={settings?.maxConcurrentDownloads ?? 3}
              min={1}
              max={8}
              onChange={(n) => void patch({ maxConcurrentDownloads: n })}
            />
          </Row>
          <Row label="Speed Limit" hint="Global cap for all downloads. 0 = unlimited.">
            <Stepper
              value={settings?.speedLimitKbps ?? 0}
              min={0}
              max={1000000}
              step={256}
              suffix=" KB/s"
              onChange={(n) => void patch({ speedLimitKbps: n })}
            />
          </Row>
          <Row label="Monitor Clipboard" hint="Automatically detect copied links and magnets in the background.">
            <Toggle
              value={settings?.autoGrabClipboard === true}
              onChange={(v) => void patch({ autoGrabClipboard: v })}
            />
          </Row>
        </Section>

        {/* 3. Authentication / Cookies */}
        <Section title="Authentication / Cookies" note="Used by yt-dlp for sites that require a signed-in browser session.">
          <Row
            label="Browser Cookies"
            hint={
              settings?.cookiesFromBrowser === 'extension'
                ? 'Live cookie jar synced by the VortexGrab extension - no database locks.'
                : 'Close the chosen browser before grabbing to avoid locked profile errors.'
            }
          >
            <div className="flex flex-wrap gap-1">
              {COOKIE_BROWSERS.map((b) => (
                <button
                  key={b.value}
                  type="button"
                  onClick={() => void patch({ cookiesFromBrowser: b.value })}
                  className={
                    'rounded-md border px-2.5 py-[5px] text-[11.5px] transition ' +
                    ((settings?.cookiesFromBrowser ?? 'none') === b.value
                      ? 'border-accent/50 bg-accent/15 text-ink'
                      : 'border-line bg-elevated text-sub hover:text-ink')
                  }
                >
                  {b.label}
                </button>
              ))}
            </div>
          </Row>
          {settings?.cookiesFromBrowser === 'extension' && (
            <div className="flex items-center gap-2 border-t border-line px-3 py-2">
              {cookieSync?.exists ? (
                <span className="flex items-center gap-1.5 rounded-full border border-ok/30 bg-ok/10 px-2 py-[2px] text-[10.5px] text-ok">
                  <span className="status-dot bg-ok" />
                  Synced {cookieSync.count ?? 0} cookies
                </span>
              ) : (
                <span className="flex items-center gap-1.5 rounded-full border border-warn/30 bg-warn/10 px-2 py-[2px] text-[10.5px] text-warn">
                  <span className="status-dot bg-warn" />
                  Waiting for browser extension
                </span>
              )}
              {cookieSync?.browser && (
                <span className="mono text-[10px] text-muted">source: {cookieSync.browser}</span>
              )}
              {cookieSync?.syncedAt ? (
                <span className="mono ml-auto text-[10px] text-muted">
                  {new Date(cookieSync.syncedAt).toLocaleTimeString()}
                </span>
              ) : null}
              <button
                type="button"
                onClick={() => void loadCookieStatus()}
                className="btn-ghost !px-1.5 !py-0.5"
                title="Refresh sync status"
              >
                <RefreshCw className="h-3 w-3" strokeWidth={1.9} />
              </button>
            </div>
          )}
          <Row label="cookies.txt File" hint="Optional Netscape cookie jar; takes priority over browser cookies.">
            <input
              className="input mono flex-1 !text-[11px]"
              value={settings?.cookiesFilePath ?? ''}
              readOnly
              spellCheck={false}
              placeholder="Not set"
            />
            <button type="button" onClick={() => void browseCookies()} className="btn-secondary">
              Choose...
            </button>
            {settings?.cookiesFilePath && (
              <button type="button" onClick={() => void patch({ cookiesFilePath: null })} className="btn-ghost hover:!text-err">
                Clear
              </button>
            )}
          </Row>
        </Section>

        {/* 1b. General and Windows behavior */}
        <Section title="General and Windows Behavior" note="How VortexGrab starts and behaves with the Windows shell.">
          <Row label="Start with Windows" hint="Launch VortexGrab automatically when you sign in.">
            <Toggle
              value={settings?.startWithWindows === true}
              onChange={(v) => void patch({ startWithWindows: v })}
            />
          </Row>
          <Row label="Start Minimized" hint="Boot straight to the system tray instead of opening the window.">
            <Toggle
              value={settings?.startMinimized === true}
              onChange={(v) => void patch({ startMinimized: v })}
            />
          </Row>
          <Row label="Minimize to System Tray" hint="Minimizing hides the window and keeps it in the tray.">
            <Toggle
              value={settings?.minimizeToTray === true}
              onChange={(v) => void patch({ minimizeToTray: v })}
            />
          </Row>
        </Section>

        {/* 1c. Pop-ups and notifications */}
        <Section title="Pop-ups and Notifications" note="IDM-style dialogs and Windows toast notifications.">
          <Row label="Show Confirmation Popup" hint="Always ask before grabbing an intercepted browser download.">
            <Toggle
              value={settings?.showConfirmPopup === true}
              onChange={(v) => void patch({ showConfirmPopup: v })}
            />
          </Row>
          <Row label="Show Completion Dialog" hint="Show the IDM-style Download Complete window when a file finishes.">
            <Toggle
              value={settings?.showCompletionPopup === true}
              onChange={(v) => void patch({ showCompletionPopup: v })}
            />
          </Row>
          <Row label="Desktop Notifications" hint="Native Windows toast when the completion dialog is off.">
            <Toggle
              value={settings?.desktopNotifications === true}
              onChange={(v) => void patch({ desktopNotifications: v })}
            />
          </Row>
          <Row label="Intercept Browser Downloads" hint="Automatically hand browser downloads to VortexGrab.">
            <Toggle
              value={settings?.interceptAllDownloads !== false}
              onChange={(v) => void patch({ interceptAllDownloads: v })}
            />
          </Row>
        </Section>

        {/* 4. System & Binaries */}
        <Section title="System and Binaries">
          <Row label="Close to Tray" hint="The X button hides VortexGrab instead of quitting.">
            <Toggle value={settings?.closeToTray === true} onChange={(v) => void patch({ closeToTray: v })} />
          </Row>
          <Row label="Engines" hint="Binary versions detected by the backend.">
            <div className="flex flex-1 flex-wrap items-center gap-1.5">
              {engines.map((e) => (
                <span
                  key={e.name}
                  className="flex items-center gap-1.5 rounded border border-line bg-elevated px-2 py-[3px] text-[11px]"
                >
                  <span className={'status-dot ' + (e.ok ? 'bg-ok' : 'bg-err')} />
                  <span className="text-sub">{e.name}</span>
                  {e.version && <span className="mono text-[10px] text-muted">{e.version}</span>}
                </span>
              ))}
              {engines.length === 0 && <span className="text-[11px] text-muted">Unavailable (backend offline)</span>}
            </div>
            <button type="button" onClick={() => void updateYtdlp()} disabled={updating} className="btn-secondary shrink-0">
              <RefreshCw className="h-[12px] w-[12px]" strokeWidth={1.9} />
              {updating ? 'Updating...' : 'Update yt-dlp'}
            </button>
          </Row>
          {ytdlpMsg && (
            <Row label="yt-dlp Result">
              <span className="mono flex-1 text-[11px] text-sub">{ytdlpMsg}</span>
            </Row>
          )}
          <Row
            label="Browser Extension"
            hint={
              extLinked
                ? 'Live link confirmed - the extension is talking to the backend.'
                : 'Load this folder via your browser extensions page - Load unpacked.'
            }
          >
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex items-center gap-2">
                <span className="relative flex h-2 w-2 shrink-0">
                  {!extLinked && (
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-warn opacity-75" />
                  )}
                  <span
                    className={`relative inline-flex h-2 w-2 rounded-full ${
                      extLinked ? 'bg-ok' : 'bg-warn'
                    }`}
                  />
                </span>
                <span
                  className={`text-[11px] font-medium ${extLinked ? 'text-ok' : 'text-warn'}`}
                >
                  {extLinked
                    ? `Linked${
                        extensionStatus?.browser
                          ? ` - ${extensionStatus.browser}${
                              extensionStatus.version ? ` v${extensionStatus.version}` : ''
                            }`
                          : ''
                      }`
                    : extensionStatus?.everLinked
                      ? 'Not linked (extension idle)'
                      : 'Not linked yet'}
                </span>
              </div>
              <input
                className="input mono w-full !text-[11px]"
                value={extensionPath ?? ''}
                readOnly
                spellCheck={false}
              />
            </div>
            <div className="flex shrink-0 flex-col gap-1.5">
              <button
                type="button"
                onClick={onOpenExtensionGuide}
                disabled={!onOpenExtensionGuide}
                className="btn-secondary"
              >
                <Puzzle className="h-[12px] w-[12px]" strokeWidth={1.9} />
                Setup &amp; Link Guide
              </button>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  onClick={() => void openExtensionFolder()}
                  className="btn-ghost flex-1"
                  title="Open the bundled extension folder and copy its path"
                >
                  <FolderOpen className="h-[12px] w-[12px]" strokeWidth={1.9} />
                  Open Folder
                </button>
                <button type="button" onClick={() => void copyPath()} className="btn-secondary flex-1">
                  {copied ? <Check className="h-[12px] w-[12px] text-ok" /> : <Copy className="h-[12px] w-[12px]" />}
                  {copied ? 'Copied' : 'Copy Path'}
                </button>
              </div>
            </div>
          </Row>
          <Row label="Application" hint="Quit stops the app, backend, aria2c and yt-dlp processes.">
            <button
              type="button"
              onClick={() => void window.vortexDesktop?.quitApp()}
              className="btn-secondary ml-auto !text-err hover:!border-err/40"
            >
              <LogOut className="h-[12px] w-[12px]" />
              Quit App
            </button>
          </Row>
        </Section>
      </div>
    </div>
  );
}

function Toggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={value}
      onClick={() => onChange(!value)}
      className={
        'relative h-[20px] w-[36px] shrink-0 rounded-full border transition-colors ' +
        (value ? 'border-accent/60 bg-accent/30' : 'border-line bg-elevated')
      }
    >
      <span
        className={
          'absolute top-[2px] h-[14px] w-[14px] rounded-full transition-all ' +
          (value ? 'left-[19px] bg-ink' : 'left-[2px] bg-muted')
        }
      />
    </button>
  );
}

function Stepper({
  value,
  min,
  max,
  step = 1,
  suffix = '',
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  onChange: (n: number) => void;
}) {
  const clamp = (n: number): number => Math.min(max, Math.max(min, n));
  return (
    <span className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={() => onChange(clamp(value - step))}
        disabled={value <= min}
        className="btn-secondary !h-[26px] !w-[28px] !px-0 !py-0 !text-[13px]"
      >
        &minus;
      </button>
      <span className="mono w-[86px] rounded-md border border-line bg-elevated px-2 py-[4px] text-center text-[11.5px] text-ink">
        {value + suffix}
      </span>
      <button
        type="button"
        onClick={() => onChange(clamp(value + step))}
        disabled={value >= max}
        className="btn-secondary !h-[26px] !w-[28px] !px-0 !py-0 !text-[13px]"
      >
        +
      </button>
    </span>
  );
}
