import { contextBridge, ipcRenderer } from 'electron';

export interface BrowserTarget {
  id: string;
  name: string;
  exePath: string;
  extensionsUrl: string;
}

export interface LinkExtensionResult {
  ok: boolean;
  copiedPath: string;
  openedBrowser: string | null;
  extensionsUrl: string | null;
}

export interface VortexDesktopApi {
  // Window controls
  minimize: () => Promise<boolean>;
  maximize: () => Promise<boolean>;
  closeWindow: () => Promise<boolean>;
  quitApp: () => Promise<boolean>;
  isMaximized: () => Promise<boolean>;
  onMaximizedChange: (cb: (maximized: boolean) => void) => () => void;
  // Native pickers / shell
  pickFolder: () => Promise<string | null>;
  pickTorrentFile: () => Promise<{ filename: string; contentBase64: string } | null>;
  getExtensionPath: () => Promise<string>;
  openExternal: (url: string) => Promise<boolean>;
  // One-Click Browser Linker
  getInstalledBrowsers: () => Promise<BrowserTarget[]>;
  linkExtensionToBrowser: (browserId?: string) => Promise<LinkExtensionResult>;
  openExtensionFolder: () => Promise<boolean>;
  // Stage 6 additive aliases
  selectFolder: (defaultPath?: string) => Promise<string | null>;
  selectFile: (options?: {
    title?: string;
    filters?: { name: string; extensions: string[] }[];
  }) => Promise<string | null>;
  revealInExplorer: (targetPath: string) => Promise<boolean>;
  openFile: (targetPath: string) => Promise<boolean>;
  minimizeWindow: () => void;
  toggleMaximizeWindow: () => void;
  closeWindowToTray: () => void;
  getPlatform: () => string;
  // Stage 7 additive API (IDM popups + OS settings sync)
  closeSelfWindow: () => void;
  applySettings: (settings: Record<string, unknown>) => void;
  applyOsSettings: (settings: Record<string, unknown>) => void;
  focusMainWindow: () => void;
  closeCompleteWindow: () => void;
}

contextBridge.exposeInMainWorld('vortexDesktop', {
  // ---- legacy API (unchanged) ----
  minimize: () => ipcRenderer.invoke('vortex:window-minimize'),
  maximize: () => ipcRenderer.invoke('vortex:window-maximize'),
  closeWindow: () => ipcRenderer.invoke('vortex:window-close'),
  quitApp: () => ipcRenderer.invoke('vortex:window-quit'),
  isMaximized: () => ipcRenderer.invoke('vortex:window-is-maximized'),
  pickFolder: () => ipcRenderer.invoke('vortex:pick-folder'),
  pickTorrentFile: () => ipcRenderer.invoke('vortex:pick-torrent-file'),
  getExtensionPath: () => ipcRenderer.invoke('vortex:get-extension-path'),
  openExternal: (url: string) => ipcRenderer.invoke('vortex:open-external', url),

  // ---- One-Click Browser Linker ----
  getInstalledBrowsers: () => ipcRenderer.invoke('vortex:get-browsers'),
  linkExtensionToBrowser: (browserId?: string) =>
    ipcRenderer.invoke('vortex:link-extension', browserId ?? null),
  openExtensionFolder: () => ipcRenderer.invoke('vortex:open-extension-folder'),

  // ---- Stage 6 additive API ----
  selectFolder: (defaultPath?: string) =>
    ipcRenderer.invoke('vortex:select-folder', defaultPath ?? null),
  selectFile: (options?: { title?: string; filters?: { name: string; extensions: string[] }[] }) =>
    ipcRenderer.invoke('vortex:select-file', options ?? null),
  revealInExplorer: (targetPath: string) => ipcRenderer.invoke('vortex:reveal-in-explorer', targetPath),
  openFile: (targetPath: string) => ipcRenderer.invoke('vortex:open-file', targetPath),
  minimizeWindow: () => {
    void ipcRenderer.invoke('vortex:window-minimize');
  },
  toggleMaximizeWindow: () => {
    void ipcRenderer.invoke('vortex:window-maximize');
  },
  closeWindowToTray: () => {
    void ipcRenderer.invoke('vortex:window-close');
  },
  getPlatform: () => process.platform,
  closeSelfWindow: () => {
    ipcRenderer.send('vortex:close-self');
  },
  applySettings: (settings: Record<string, unknown>) => {
    ipcRenderer.send('vortex:apply-os-settings', settings);
  },
  applyOsSettings: (settings: Record<string, unknown>) => {
    ipcRenderer.send('vortex:apply-os-settings', settings);
  },
  focusMainWindow: () => {
    ipcRenderer.send('vortex:main-window-focus');
  },
  closeCompleteWindow: () => {
    ipcRenderer.send('vortex:complete-window-close');
  },
  onMaximizedChange: (cb: (maximized: boolean) => void): (() => void) => {
    const listener = (_event: unknown, value: boolean): void => cb(Boolean(value));
    ipcRenderer.on('vortex:maximized', listener as never);
    return () => {
      ipcRenderer.removeListener('vortex:maximized', listener as never);
    };
  },
} satisfies VortexDesktopApi);
