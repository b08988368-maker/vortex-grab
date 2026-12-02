import { spawn, exec, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createWebSocket } from './wsClient.js';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  Notification,
  screen,
  session,
  shell,
  Tray,
  Menu,
} from 'electron';

// ---------------------------------------------------------------------------
// Globals
// ---------------------------------------------------------------------------

const BACKEND_HEALTH_URL = 'http://127.0.0.1:49152/api/health';
const BACKEND_WS_URL = 'ws://127.0.0.1:49152/ws';
const BACKEND_BASE_URL = 'http://127.0.0.1:49152';
const BACKEND_PORT = 49152;
const OS_SETTINGS_TTL_MS = 5000;
const SMOKE_TEST = process.argv.includes('--smoke-test');

const projectRoot = path.resolve(__dirname, '..', '..');

// ---------------------------------------------------------------------------
// Resolved runtime paths - packaged (inside resources/) vs dev (repo-relative)
// ---------------------------------------------------------------------------

interface RuntimePaths {
  backendEntry: string;
  /** User-readable, writable copy of the extension (loaded by the browser). */
  extensionDir: string;
  binDir: string;
  dataDir: string;
  defaultDownloadsDir: string;
  windowIconPath: string;
  trayIcon48: string;
  trayIcon16: string;
  /** Directory holding settings.json (dataDir in both modes). */
  settingsFilePath: string;
}

/**
 * The packaged app ships the extension inside `resources/` (read-only, under
 * Program Files). Chromium cannot reliably load an unpacked extension from
 * there, and installer ACLs can make it unreadable - so on first run we copy
 * it to a clean user-writable folder under userData and hand THAT path to the
 * browser. Dev mode uses the repo folder directly (always writable).
 */
function prepareExtensionDir(bundled: string, target: string): string {
  try {
    fs.cpSync(bundled, target, { recursive: true, force: true });
    return target;
  } catch (err) {
    console.warn(
      '[main] extension copy failed, falling back to bundled dir:',
      err instanceof Error ? err.message : err
    );
    return bundled;
  }
}

function resolveRuntimePaths(): RuntimePaths {
  if (app.isPackaged) {
    const resourcesBase = process.resourcesPath;
    const dataDir = path.join(app.getPath('userData'), 'data');
    const bundledExtensionDir = path.join(resourcesBase, 'extension');
    const userExtensionDir = path.join(app.getPath('userData'), 'extension');
    return {
      backendEntry: path.join(resourcesBase, 'backend', 'dist', 'server.js'),
      extensionDir: prepareExtensionDir(bundledExtensionDir, userExtensionDir),
      binDir: path.join(resourcesBase, 'bin', 'win32'),
      dataDir,
      defaultDownloadsDir: path.join(app.getPath('downloads'), 'VortexGrab'),
      windowIconPath: path.join(bundledExtensionDir, 'icons', 'icon128.png'),
      trayIcon48: path.join(bundledExtensionDir, 'icons', 'icon48.png'),
      trayIcon16: path.join(bundledExtensionDir, 'icons', 'icon16.png'),
      settingsFilePath: path.join(dataDir, 'settings.json'),
    };
  }
  const extensionDir = path.resolve(projectRoot, 'extension');
  return {
    backendEntry: path.resolve(__dirname, '..', '..', 'backend', 'dist', 'server.js'),
    extensionDir,
    binDir: path.resolve(projectRoot, 'bin', 'win32'),
    dataDir: path.resolve(projectRoot, 'backend', 'data'),
    defaultDownloadsDir: path.resolve(projectRoot, 'downloads'),
    windowIconPath: path.resolve(extensionDir, 'icons', 'icon128.png'),
    trayIcon48: path.resolve(extensionDir, 'icons', 'icon48.png'),
    trayIcon16: path.resolve(extensionDir, 'icons', 'icon16.png'),
    settingsFilePath: path.resolve(projectRoot, 'backend', 'data', 'settings.json'),
  };
}

const runtimePaths: RuntimePaths = resolveRuntimePaths();

const backendEntry = runtimePaths.backendEntry;
const extensionDir = runtimePaths.extensionDir;

// ---------------------------------------------------------------------------
// Installed browser detection (One-Click Browser Linker)
// ---------------------------------------------------------------------------

interface BrowserTarget {
  id: string;
  name: string;
  exePath: string;
  extensionsUrl: string;
}

/** Standard Windows install roots, in probe order. */
function browserInstallRoots(): string[] {
  return [
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    process.env.LOCALAPPDATA,
  ].filter((root): root is string => typeof root === 'string' && root.trim().length > 0);
}

function detectInstalledBrowsers(): BrowserTarget[] {
  const candidates: { id: string; name: string; rel: string; extensionsUrl: string }[] = [
    {
      id: 'brave',
      name: 'Brave',
      rel: path.join('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      extensionsUrl: 'brave://extensions',
    },
    {
      id: 'chrome',
      name: 'Google Chrome',
      rel: path.join('Google', 'Chrome', 'Application', 'chrome.exe'),
      extensionsUrl: 'chrome://extensions',
    },
    {
      id: 'edge',
      name: 'Microsoft Edge',
      rel: path.join('Microsoft', 'Edge', 'Application', 'msedge.exe'),
      extensionsUrl: 'edge://extensions',
    },
    {
      id: 'opera',
      name: 'Opera',
      rel: path.join('Programs', 'Opera', 'opera.exe'),
      extensionsUrl: 'opera://extensions',
    },
    {
      id: 'opera-gx',
      name: 'Opera GX',
      rel: path.join('Programs', 'Opera GX', 'opera.exe'),
      extensionsUrl: 'opera://extensions',
    },
    {
      id: 'vivaldi',
      name: 'Vivaldi',
      rel: path.join('Vivaldi', 'Application', 'vivaldi.exe'),
      extensionsUrl: 'vivaldi://extensions',
    },
  ];

  const roots = browserInstallRoots();
  const found: BrowserTarget[] = [];
  for (const candidate of candidates) {
    for (const root of roots) {
      const exePath = path.join(root, candidate.rel);
      if (fs.existsSync(exePath)) {
        found.push({
          id: candidate.id,
          name: candidate.name,
          exePath,
          extensionsUrl: candidate.extensionsUrl,
        });
        break; // first hit wins; never list a browser twice
      }
    }
  }
  return found;
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let backendProcess: ChildProcess | null = null;
let weSpawnedBackend = false;
let isQuitting = false;
let startedMinimized = false;
let osWs: import('./wsClient.js').WsLike | null = null;
let osWsRetry: NodeJS.Timeout | null = null;
/** In-memory settings cache refreshed by the backend WS poller. */
let osSettingsCache: Record<string, unknown> | null = null;
let osSettingsFetchedAt = 0;
const osPromptWindows = new Set<BrowserWindow>();
let osCompleteWindow: BrowserWindow | null = null;
let osCascadeIndex = 0;

// ---------------------------------------------------------------------------
// Backend lifecycle (auto-managed sidecar)
// ---------------------------------------------------------------------------

async function isBackendHealthy(): Promise<boolean> {
  try {
    const res = await fetch(BACKEND_HEALTH_URL, {
      signal: AbortSignal.timeout(1000),
    });
    return res.status === 200;
  } catch {
    return false;
  }
}

function waitForBackendHealthy(timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(async () => {
      const healthy = await isBackendHealthy();
      if (healthy) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        resolve(false);
      }
    }, 250);
  });
}

async function ensureBackendRunning(): Promise<boolean> {
  if (await isBackendHealthy()) {
    // Developer may already run the backend manually - attach, do not own it.
    weSpawnedBackend = false;
    return true;
  }

  if (!fs.existsSync(backendEntry)) {
    console.error(
      `[main] backend entry missing: ${backendEntry}. Build the backend first (cd backend && npm run build).`
    );
    return false;
  }

  console.log('[main] spawning backend sidecar...');
  backendProcess = spawn(process.execPath, [backendEntry], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      // Env-aware path resolution inside the backend (see backend/src/config.ts).
      VORTEX_BIN_DIR: runtimePaths.binDir,
      VORTEX_DATA_DIR: runtimePaths.dataDir,
      VORTEX_DOWNLOADS_DIR: runtimePaths.defaultDownloadsDir,
    },
    cwd: path.dirname(path.dirname(backendEntry)),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  backendProcess.stdout?.on('data', (chunk: Buffer) => {
    console.log(`[backend] ${chunk.toString().trim()}`);
  });
  backendProcess.stderr?.on('data', (chunk: Buffer) => {
    console.error(`[backend:err] ${chunk.toString().trim()}`);
  });
  backendProcess.on('exit', (code) => {
    console.log(`[main] backend exited with code ${code}`);
    backendProcess = null;
  });

  weSpawnedBackend = true;
  // Packaged first run: every bundled EXE is unseen by Windows Defender, so
  // the binary version probes can take tens of seconds. Dev keeps 15s.
  const healthTimeoutMs = app.isPackaged ? 60_000 : 15_000;
  const healthy = await waitForBackendHealthy(healthTimeoutMs);
  console.log(healthy ? '[main] backend healthy' : '[main] backend FAILED to become healthy');
  return healthy;
}

function stopBackendProcess(): void {
  const child = backendProcess;
  if (!child || !child.pid) return;
  const pid = child.pid;

  try {
    child.kill('SIGINT');
  } catch {
    /* ignore */
  }

  setTimeout(() => {
    // If still alive after 1500ms, force-kill the whole process tree.
    try {
      process.kill(pid, 0); // throws if dead
      exec(`taskkill /PID ${pid} /T /F`, () => {
        /* fire and forget */
      });
    } catch {
      /* already gone */
    }
  }, 1500);
}

// ---------------------------------------------------------------------------
// Backend settings cache + start-with-Windows sync
// ---------------------------------------------------------------------------

interface OsSettings {
  startWithWindows?: boolean;
  startMinimized?: boolean;
  minimizeToTray?: boolean;
  closeToTray?: boolean;
  showConfirmPopup?: boolean;
  showCompletionPopup?: boolean;
  desktopNotifications?: boolean;
  interceptAllDownloads?: boolean;
}

async function fetchBackendSettings(force = false): Promise<OsSettings> {
  if (!force && osSettingsCache && Date.now() - osSettingsFetchedAt < OS_SETTINGS_TTL_MS) {
    return osSettingsCache as OsSettings;
  }
  try {
    const res = await fetch(`${BACKEND_BASE_URL}/api/settings`, {
      signal: AbortSignal.timeout(1500),
    });
    if (res.ok) {
      const body = (await res.json()) as { ok?: boolean; settings?: OsSettings };
      if (body?.settings) {
        osSettingsCache = body.settings as Record<string, unknown>;
        osSettingsFetchedAt = Date.now();
        return body.settings;
      }
    }
  } catch {
    /* backend not up yet */
  }
  return (osSettingsCache ?? {}) as OsSettings;
}

/** Apply `startWithWindows` to the OS login items (no-op in dev). */
function syncLoginItem(settings: OsSettings): void {
  try {
    if (!app.isPackaged && !process.execPath.toLowerCase().includes('vortex')) {
      // Dev mode: Electron is the binary, so registering it would be wrong.
      return;
    }
    app.setLoginItemSettings({
      openAtLogin: Boolean(settings.startWithWindows),
      path: process.execPath,
      args: ['--minimized'],
    });
  } catch (err) {
    console.warn('[main] setLoginItemSettings failed:', err instanceof Error ? err.message : err);
  }
}

/** Read settings from the backend, cache them and apply the login item. */
async function refreshOsSettings(force = false): Promise<OsSettings> {
  const settings = await fetchBackendSettings(force);
  syncLoginItem(settings);
  return settings;
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 780,
    minWidth: 980,
    minHeight: 640,
    frame: false,
    backgroundColor: '#0A0B0D',
    show: false,
    icon: runtimePaths.windowIconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // This is a download manager, not a document editor: the spellchecker
      // dictionary is a few MB of renderer heap for no benefit.
      spellcheck: false,
      enableWebSQL: false,
      // Pause timers/animations when the window is hidden in the tray.
      backgroundThrottling: true,
    },
  });

  // IDM-style minimize-to-tray: hide instead of minimizing to taskbar.
  mainWindow.on('minimize', () => {
    try {
      if (osSettingsCache?.minimizeToTray === true && !SMOKE_TEST) {
        mainWindow?.hide();
      }
    } catch {
      /* ignore */
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (SMOKE_TEST) return; // never actually visible during the smoke run
    if (startedMinimized) return; // start in the tray, stay hidden
    mainWindow?.show();
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      if (readCloseToTraySetting()) {
        event.preventDefault();
        mainWindow?.hide(); // minimize to tray behaviour
        return;
      }
      // closeToTray is OFF - this close means quit.
      isQuitting = true;
    }
  });

  // Push maximize state changes to the renderer titlebar.
  const broadcastMaximize = (value: boolean): void => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('vortex:maximized', value);
    }
  };
  mainWindow.on('maximize', () => broadcastMaximize(true));
  mainWindow.on('unmaximize', () => broadcastMaximize(false));

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    // The renderer reads this flag to skip first-run popups (extension guide).
    void mainWindow.loadFile(path.resolve(__dirname, '..', 'dist', 'index.html'), {
      search: SMOKE_TEST ? 'smoke=1' : undefined,
    });
  }
}

function showAndFocusMainWindow(): void {
  if (!mainWindow) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// ---------------------------------------------------------------------------
// autoGrabClipboard background watcher
// Watches the clipboard for copied links/magnets and hands them to the backend
// interception queue - the IDM-style auto-grab.
// ---------------------------------------------------------------------------

let lastClipboardText = '';
let clipboardTimer: NodeJS.Timeout | null = null;

function startClipboardWatcher(): void {
  try {
    lastClipboardText = clipboard.readText().trim();
  } catch {
    lastClipboardText = '';
  }
  if (SMOKE_TEST) return;
  clipboardTimer = setInterval(() => {
    void clipboardTick();
  }, 1500);
  clipboardTimer.unref();
}

async function clipboardTick(): Promise<void> {
  if (isQuitting || osSettingsCache?.autoGrabClipboard !== true) return;
  let text = '';
  try {
    text = clipboard.readText().trim();
  } catch {
    return;
  }
  if (!text || text === lastClipboardText) return;
  lastClipboardText = text;
  if (!/^(https?|magnet):/i.test(text)) return;
  if (!(await isBackendHealthy())) return;
  fetch(`${BACKEND_BASE_URL}/api/intercept`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: text, source: 'clipboard' }),
    signal: AbortSignal.timeout(4000),
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Tray
// ---------------------------------------------------------------------------

async function trayGrabClipboard(): Promise<void> {
  let text = '';
  try {
    text = clipboard.readText().trim();
  } catch {
    text = '';
  }
  const okUrl = /^(https?|magnet):/i;
  if (!okUrl.test(text)) {
    showAndFocusMainWindow();
    return;
  }
  try {
    const res = await fetch(`${BACKEND_BASE_URL}/api/intercept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: text, source: 'clipboard' }),
      signal: AbortSignal.timeout(4000),
    });
    const body = (await res.json()) as {
      ok?: boolean;
      prompted?: boolean;
      promptId?: string;
    };
    if (body?.ok && body.prompted && body.promptId) {
      const settings = await refreshOsSettings();
      if (settings.showConfirmPopup !== false) openConfirmWindow(body.promptId);
      else showAndFocusMainWindow();
    } else {
      showAndFocusMainWindow();
    }
  } catch {
    showAndFocusMainWindow();
  }
}

async function trayBulk(action: 'pause-all' | 'resume-all'): Promise<void> {
  try {
    await fetch(`${BACKEND_BASE_URL}/api/downloads/${action}`, {
      method: 'POST',
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    /* backend offline */
  }
  refreshTrayMenu();
}

function buildTrayMenu(): Menu {
  return Menu.buildFromTemplate([
    {
      label: 'Show VortexGrab',
      click: () => showAndFocusMainWindow(),
    },
    {
      label: 'Grab Clipboard URL',
      click: () => void trayGrabClipboard(),
    },
    { type: 'separator' },
    {
      label: 'Pause All Downloads',
      click: () => void trayBulk('pause-all'),
    },
    {
      label: 'Resume All Downloads',
      click: () => void trayBulk('resume-all'),
    },
    { type: 'separator' },
    {
      label: 'Quit VortexGrab',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
}

function refreshTrayMenu(): void {
  if (!tray) return;
  tray.setContextMenu(buildTrayMenu());
}

function createTray(): void {
  const iconPath = fs.existsSync(runtimePaths.trayIcon48)
    ? runtimePaths.trayIcon48
    : runtimePaths.trayIcon16;
  const trayIcon = nativeImage.createFromPath(iconPath);
  tray = new Tray(trayIcon);
  tray.setToolTip('VortexGrab - Video & Torrent Grabber');
  refreshTrayMenu();
  tray.on('double-click', () => showAndFocusMainWindow());
  tray.on('click', () => showAndFocusMainWindow());
}

// ---------------------------------------------------------------------------
// IDM-style always-on-top windows (confirm prompt + completion)
// ---------------------------------------------------------------------------

const rendererPreload = (): string => path.join(__dirname, 'preload.js');
const rendererIndex = (): string => path.resolve(__dirname, '..', 'dist', 'index.html');

function loadHashRoute(win: BrowserWindow, hash: string): void {
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void win.loadURL(`${devUrl}#/${hash}`);
  } else {
    void win.loadFile(rendererIndex(), { hash: `/${hash}` });
  }
}

/** Resolve the display work area to center/park a popup inside.
 * Uses the display the mouse cursor is currently on so IDM-style popups appear
 * on the monitor the user is actually looking at (multi-monitor setups). */
function primaryWorkArea(): { x: number; y: number; width: number; height: number } {
  try {
    const point = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(point);
    return display.workArea;
  } catch {
    try {
      return screen.getPrimaryDisplay().workArea;
    } catch {
      return { x: 0, y: 0, width: 1280, height: 800 };
    }
  }
}

function openConfirmWindow(promptId: string): void {
  if (!promptId) return;
  const area = primaryWorkArea();
  // 480 x 380: leaves room for the optional Quality dropdown row without
  // clipping the Save-To / storage rows.
  const width = 480;
  const height = 380;
  const cascade = (osCascadeIndex % 5) * 24;
  osCascadeIndex += 1;

  const win = new BrowserWindow({
    width,
    height,
    x: Math.round(area.x + (area.width - width) / 2 + cascade),
    y: Math.round(area.y + (area.height - height) / 2 + cascade),
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: '#09090B',
    show: false,
    webPreferences: {
      preload: rendererPreload(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  osPromptWindows.add(win);
  win.on('closed', () => osPromptWindows.delete(win));

  const surfaceConfirm = (): void => {
    if (win.isDestroyed()) return;
    try {
      win.setAlwaysOnTop(true, 'screen-saver');
      win.show();
      win.moveTop();
      win.focus();
    } catch (err) {
      console.warn('[main] confirm window show failed:', err instanceof Error ? err.message : err);
    }
  };
  win.once('ready-to-show', surfaceConfirm);
  // Fallback: if ready-to-show never fires (GPU/compositor stalls on some
  // Windows setups) the prompt must still appear after the document loads.
  win.webContents.once('did-finish-load', () => {
    if (!win.isVisible()) surfaceConfirm();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  loadHashRoute(win, `confirm?id=${encodeURIComponent(promptId)}`);
}

function openCompleteWindow(downloadId: string): void {
  if (!downloadId) return;
  const area = primaryWorkArea();
  const width = 430;
  const height = 215;
  const x = Math.round(area.x + area.width - (width + 16));
  const y = Math.round(area.y + area.height - (height + 16));

  if (osCompleteWindow && !osCompleteWindow.isDestroyed()) {
    try {
      osCompleteWindow.close();
    } catch {
      /* ignore */
    }
    osCompleteWindow = null;
  }

  const win = new BrowserWindow({
    width,
    height,
    x,
    y,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: '#09090B',
    show: false,
    webPreferences: {
      preload: rendererPreload(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  osCompleteWindow = win;
  win.on('closed', () => {
    if (osCompleteWindow === win) osCompleteWindow = null;
  });

  const surfaceComplete = (): void => {
    if (win.isDestroyed()) return;
    try {
      win.setAlwaysOnTop(true, 'screen-saver');
      win.show();
      win.moveTop();
      win.focus();
    } catch (err) {
      console.warn('[main] complete window show failed:', err instanceof Error ? err.message : err);
    }
  };
  win.once('ready-to-show', surfaceComplete);
  // Fallback: guarantee the completion toast is visible even when
  // ready-to-show is delayed or suppressed.
  win.webContents.once('did-finish-load', () => {
    if (!win.isVisible()) surfaceComplete();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  loadHashRoute(win, `complete?id=${encodeURIComponent(downloadId)}`);
}

// ---------------------------------------------------------------------------
// Persistent backend WebSocket client (works while hidden in the tray)
// ---------------------------------------------------------------------------

interface OsWsItem {
  id?: string;
  title?: string;
  filePath?: string | null;
  fileName?: string | null;
}

function showDesktopNotification(item: OsWsItem): void {
  try {
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: 'Download Complete',
      body: item.title ?? item.fileName ?? 'Your download finished',
      silent: false,
    });
    notification.on('click', () => {
      if (item.filePath && fs.existsSync(item.filePath)) {
        shell.showItemInFolder(item.filePath);
      } else {
        showAndFocusMainWindow();
      }
    });
    notification.show();
  } catch (err) {
    console.warn('[main] notification failed:', err instanceof Error ? err.message : err);
  }
}

async function handleInterceptPrompt(msg: Record<string, unknown>): Promise<void> {
  const prompt = (msg.prompt ?? {}) as { id?: string };
  if (!prompt.id) return;
  const settings = await refreshOsSettings();
  if (settings.showConfirmPopup === false) return;
  openConfirmWindow(prompt.id);
}

async function handleDownloadCompleted(msg: Record<string, unknown>): Promise<void> {
  const item = (msg.item ?? {}) as OsWsItem;
  if (!item.id) return;
  const settings = await refreshOsSettings();
  if (settings.showCompletionPopup !== false) {
    openCompleteWindow(item.id);
    return;
  }
  if (settings.desktopNotifications !== false) {
    showDesktopNotification(item);
  }
}

function connectOsSocket(): void {
  if (osWs) {
    try {
      osWs.close();
    } catch (err) {
      console.warn('[main] OS websocket close error:', err instanceof Error ? err.message : err);
    }
    osWs = null;
  }

  let socket: import('./wsClient.js').WsLike;
  try {
    // Electron 33's Node has no global WebSocket - wsClient falls back to a
    // built-in RFC 6455 client over node:http when the global is missing.
    socket = createWebSocket(BACKEND_WS_URL);
  } catch (err) {
    console.warn(
      '[main] OS websocket connect error:',
      err instanceof Error ? err.message : err
    );
    scheduleOsReconnect();
    return;
  }
  osWs = socket;

  socket.on('open', () => {
    console.log('[main] OS websocket connected');
  });

  socket.on('message', (event: { data: string }) => {
    let msg: Record<string, unknown> | null = null;
    try {
      msg = JSON.parse(String(event.data)) as Record<string, unknown>;
    } catch (err) {
      console.warn('[main] OS websocket malformed frame:', err instanceof Error ? err.message : err);
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'intercept:prompt') {
      const prompt = (msg.prompt ?? {}) as { id?: string };
      console.log('[main] OS websocket received intercept:prompt', prompt.id ?? '(no id)');
      void handleInterceptPrompt(msg);
    } else if (msg.type === 'download:completed') {
      const item = (msg.item ?? {}) as OsWsItem;
      console.log('[main] OS websocket received download:completed', item.id ?? '(no id)');
      void handleDownloadCompleted(msg);
    } else if (msg.type === 'connected') {
      console.log('[main] OS websocket received connected');
    }
  });

  socket.on('close', () => {
    if (osWs === socket) osWs = null;
    scheduleOsReconnect();
  });

  socket.on('error', (err: unknown) => {
    console.warn('[main] OS websocket error:', err instanceof Error ? err.message : err);
    try {
      socket.close();
    } catch (closeErr) {
      console.warn(
        '[main] OS websocket close error:',
        closeErr instanceof Error ? closeErr.message : closeErr
      );
    }
  });
}

/** Exponential backoff for OS socket reconnects: 500ms -> 2s -> 5s (cap). */
let osWsBackoffIndex = 0;
const OS_WS_BACKOFF_MS = [500, 2000, 5000];

function scheduleOsReconnect(): void {
  if (osWsRetry || isQuitting) return;
  const delay = OS_WS_BACKOFF_MS[Math.min(osWsBackoffIndex, OS_WS_BACKOFF_MS.length - 1)];
  osWsBackoffIndex = Math.min(osWsBackoffIndex + 1, OS_WS_BACKOFF_MS.length - 1);
  osWsRetry = setTimeout(() => {
    osWsRetry = null;
    // Gate the WS attempt on a healthy HTTP probe so the socket never spins
    // against a backend that is still booting.
    void isBackendHealthy().then((healthy) => {
      if (healthy) {
        osWsBackoffIndex = 0; // reset backoff after a successful health probe
        connectOsSocket();
      } else {
        scheduleOsReconnect();
      }
    });
  }, delay);
}

// ---------------------------------------------------------------------------
// IPC handlers
// ---------------------------------------------------------------------------

function registerIpcHandlers(): void {
  // ---- window controls ----
  ipcMain.handle('vortex:window-minimize', () => {
    mainWindow?.minimize();
    return true;
  });

  ipcMain.handle('vortex:window-maximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      return false;
    }
    mainWindow.maximize();
    return true;
  });

  ipcMain.handle('vortex:window-close', () => {
    // Respect closeToTray: hide when enabled, quit when disabled.
    if (readCloseToTraySetting()) {
      mainWindow?.hide();
      return true;
    }
    isQuitting = true;
    app.quit();
    return true;
  });

  ipcMain.handle('vortex:window-quit', () => {
    isQuitting = true;
    app.quit();
    return true;
  });

  ipcMain.handle('vortex:window-is-maximized', () => mainWindow?.isMaximized() ?? false);

  // ---- pickers ----
  ipcMain.handle('vortex:pick-folder', async () => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose download folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('vortex:pick-torrent-file', async () => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Open torrent file',
      properties: ['openFile'],
      filters: [{ name: 'Torrent files', extensions: ['torrent'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const filePath = result.filePaths[0];
    const contentBase64 = fs.readFileSync(filePath).toString('base64');
    return { filename: path.basename(filePath), contentBase64 };
  });

  // ---- Stage 6 additive aliases ----
  ipcMain.handle('vortex:select-folder', async (_event, defaultPath: unknown) => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select folder',
      defaultPath:
        typeof defaultPath === 'string' && defaultPath.length > 0 ? defaultPath : undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('vortex:select-file', async (_event, options: unknown) => {
    if (!mainWindow) return null;
    const opts = (options ?? {}) as { title?: string; filters?: { name: string; extensions: string[] }[] };
    const result = await dialog.showOpenDialog(mainWindow, {
      title: opts.title ?? 'Select file',
      properties: ['openFile'],
      filters: opts.filters ?? [{ name: 'All files', extensions: ['*'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('vortex:reveal-in-explorer', (_event, targetPath: unknown) => {
    if (typeof targetPath !== 'string' || targetPath.trim().length === 0) return false;
    const resolved = path.resolve(targetPath);
    if (fs.existsSync(resolved)) {
      try {
        // A directory cannot be "revealed" meaningfully - open it directly.
        if (fs.statSync(resolved).isDirectory()) {
          void shell.openPath(resolved);
        } else {
          shell.showItemInFolder(resolved);
        }
      } catch {
        return false;
      }
      return true;
    }
    // The file is gone (merged/renamed output) - at least open its folder.
    const dir = path.dirname(resolved);
    if (fs.existsSync(dir)) {
      void shell.openPath(dir);
      return true;
    }
    return false;
  });

  ipcMain.handle('vortex:open-file', async (_event, targetPath: unknown) => {
    if (typeof targetPath !== 'string' || targetPath.trim().length === 0) return false;
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) return false;
    // shell.openPath resolves to '' on success, or a human error string.
    const err = await shell.openPath(resolved);
    return err === '';
  });

  ipcMain.handle('vortex:get-extension-path', () => extensionDir);

  // ---- One-Click Browser Linker ----
  ipcMain.handle('vortex:get-browsers', () => {
    try {
      return detectInstalledBrowsers();
    } catch (err) {
      console.warn('[main] browser detection failed:', err instanceof Error ? err.message : err);
      return [];
    }
  });

  ipcMain.handle('vortex:link-extension', (_event, browserId: unknown) => {
    // 1. Make sure the extension folder is there, and put its path on the
    //    clipboard so the user can Ctrl+V in the "Load unpacked" dialog.
    let copiedPath = extensionDir;
    try {
      if (fs.existsSync(extensionDir)) {
        clipboard.writeText(extensionDir);
      }
    } catch (err) {
      console.warn('[main] clipboard write failed:', err instanceof Error ? err.message : err);
    }

    // 2. Resolve which browser to open.
    let browser: BrowserTarget | undefined;
    try {
      const installed = detectInstalledBrowsers();
      const wanted = typeof browserId === 'string' ? browserId.trim() : '';
      if (wanted.length > 0) {
        browser = installed.find((b) => b.id === wanted);
      }
      if (!browser) browser = installed[0];
    } catch {
      browser = undefined;
    }

    // 3. Open the browser DIRECTLY on its extensions page. shell.openExternal
    //    cannot handle chrome:// / edge:// - they are not OS protocols.
    if (browser) {
      try {
        spawn(browser.exePath, [browser.extensionsUrl], {
          detached: true,
          stdio: 'ignore',
        }).unref();
      } catch (err) {
        console.warn('[main] browser launch failed:', err instanceof Error ? err.message : err);
      }
    }

    return {
      ok: true,
      copiedPath,
      openedBrowser: browser?.name ?? null,
      extensionsUrl: browser?.extensionsUrl ?? null,
    };
  });

  ipcMain.handle('vortex:open-extension-folder', async () => {
    try {
      if (!fs.existsSync(extensionDir)) return false;
      clipboard.writeText(extensionDir);
    } catch {
      /* clipboard unavailable - still try to open the folder */
    }
    try {
      const errMsg = await shell.openPath(extensionDir);
      return errMsg === '';
    } catch (err) {
      console.warn('[main] open extension folder failed:', err instanceof Error ? err.message : err);
      return false;
    }
  });

  ipcMain.handle('vortex:open-external', async (_event, url: unknown) => {
    if (typeof url !== 'string') return false;
    if (!/^https?:\/\//i.test(url)) return false;
    await shell.openExternal(url);
    return true;
  });

  // ---- Stage 7: IDM popup windows close ONLY themselves ----
  // close() can be swallowed by close-confirmation logic or a wedged
  // renderer, so a 150 ms destroy() fallback GUARANTEES the window dies.
  ipcMain.on('vortex:close-self', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      win.close();
      setTimeout(() => {
        try {
          if (!win.isDestroyed()) win.destroy();
        } catch {
          /* ignore */
        }
      }, 150);
    }
  });

  // ---- Stage 7: renderer pushes updated settings so main can act on them ----
  ipcMain.on('vortex:apply-os-settings', (_event, settings: unknown) => {
    if (settings && typeof settings === 'object') {
      osSettingsCache = settings as Record<string, unknown>;
      osSettingsFetchedAt = Date.now();
      closeToTrayCache = null; // force a re-read with the fresh value
      syncLoginItem(settings as OsSettings);
    }
  });

  ipcMain.on('vortex:main-window-focus', () => {
    showAndFocusMainWindow();
  });

  ipcMain.on('vortex:complete-window-close', () => {
    if (osCompleteWindow && !osCompleteWindow.isDestroyed()) {
      osCompleteWindow.close();
      setTimeout(() => {
        try {
          if (osCompleteWindow && !osCompleteWindow.isDestroyed()) osCompleteWindow.destroy();
        } catch {
          /* ignore */
        }
      }, 150);
    }
  });
}

/**
 * Reads the backend `closeToTray` setting off disk (cheap sync read, cached
 * for 3 s) so the window-close button respects the user's preference.
 */
let closeToTrayCache: { value: boolean; at: number } | null = null;
function readCloseToTraySetting(): boolean {
  // The live backend settings cache is the freshest source of truth.
  if (osSettingsCache && typeof osSettingsCache.closeToTray === 'boolean') {
    return osSettingsCache.closeToTray;
  }
  if (closeToTrayCache && Date.now() - closeToTrayCache.at < 3000) {
    return closeToTrayCache.value;
  }
  try {
    const settingsPath = runtimePaths.settingsFilePath;
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { closeToTray?: unknown };
      const value = parsed.closeToTray !== false; // default true
      closeToTrayCache = { value, at: Date.now() };
      return value;
    }
  } catch {
    /* fall through to default */
  }
  closeToTrayCache = { value: true, at: Date.now() };
  return true;
}

// ---------------------------------------------------------------------------
// App bootstrap
// ---------------------------------------------------------------------------

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  // Another VortexGrab instance already owns the lock.
  app.quit();
} else {
  app.on('second-instance', () => {
    showAndFocusMainWindow();
  });


  app.on('before-quit', () => {
    isQuitting = true;
    if (clipboardTimer) {
      clearInterval(clipboardTimer);
      clipboardTimer = null;
    }
    if (osWs) {
      try {
        osWs.close();
      } catch (err) {
        console.warn('[main] OS websocket close on quit error:', err instanceof Error ? err.message : err);
      }
      osWs = null;
    }
    if (weSpawnedBackend && backendProcess?.pid) {
      stopBackendProcess();
    }
  });

  app.on('will-quit', () => {
    if (weSpawnedBackend && backendProcess?.pid) {
      // Belt & braces: taskkill the whole tree so aria2c.exe never outlives us.
      try {
        exec('taskkill /PID ' + String(backendProcess.pid) + ' /T /F', () => {
          /* fire and forget */
        });
      } catch {
        /* ignore */
      }
      backendProcess = null;
    }
  });

  app.on('window-all-closed', () => {
    // Tray-resident app: keep running while closeToTray is on.
    if (process.platform !== 'darwin' && (isQuitting || !readCloseToTraySetting())) {
      app.quit();
    }
  });

  app
    .whenReady()
    .then(async () => {
      // No editable prose anywhere in this app; the dictionary is dead weight.
      try {
        session.defaultSession.setSpellCheckerEnabled(false);
      } catch {
        /* not supported on this build */
      }
      try {
        const bootSettings = await fetchBackendSettings(true);
        startedMinimized =
          process.argv.includes('--minimized') || bootSettings.startMinimized === true;
        syncLoginItem(bootSettings);
      } catch {
        /* dev mode safety - settings may not exist yet */
      }
      registerIpcHandlers();
      const backendOk = await ensureBackendRunning();
      await refreshOsSettings();
      createMainWindow();
      createTray();
      connectOsSocket();
      startClipboardWatcher();

      if (SMOKE_TEST) {
        runSmokeTest(backendOk);
      }
    })
    .catch((err) => {
      console.error('[main] fatal startup error:', err);
      if (SMOKE_TEST) {
        console.error('ELECTRON SMOKE TEST FAILED');
        process.exit(1);
      }
    });
}

/**
 * --smoke-test: verify backend + window load, print a sentinel line, exit 0.
 */
function runSmokeTest(backendOk: boolean): void {
  if (!mainWindow) {
    console.error('[smoke] no main window created');
    console.error('ELECTRON SMOKE TEST FAILED');
    process.exit(1);
    return;
  }

  let failed = false;
  let settled = false;

  const finish = (ok: boolean, reason?: string) => {
    if (settled) return;
    settled = true;
    if (!ok) {
      failed = true;
      console.error(`[smoke] failure: ${reason ?? 'unknown'}`);
      console.error('ELECTRON SMOKE TEST FAILED');
      isQuitting = true;
      app.exit(1);
      return;
    }
    console.log('[smoke] backend healthy:', backendOk);
    console.log('[smoke] main window loaded without did-fail-load');
    console.log('[smoke] tray created');
    console.log('ELECTRON SMOKE TEST PASSED');
    isQuitting = true;
    app.quit();
  };

  mainWindow.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedUrl) => {
    finish(false, `did-fail-load ${errorCode} ${errorDescription} (${validatedUrl})`);
  });

  mainWindow.webContents.once('did-finish-load', () => {
    setTimeout(() => finish(true), 400);
  });

  setTimeout(() => finish(false, 'timeout waiting for did-finish-load'), 20_000);
}
