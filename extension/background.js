// VortexGrab extension - background service worker (Manifest V3, ES module).
// ALL backend fetch calls live here; content.js / popup.js talk to the backend
// exclusively through chrome.runtime.sendMessage.

const DEFAULT_SETTINGS = {
  backendUrl: 'http://127.0.0.1:49152',
  // IDM-style "Download Video" pill ON by default - but content.js gates it
  // strictly (platform page, real <video> element, or a sniffed hls/video/
  // embed stream), so it never appears on plain article pages.
  showFloatingButton: true,
  interceptTorrents: true,
  // Stage 7: auto-intercept browser downloads into VortexGrab.
  interceptDownloads: true,
  // Hostnames where the user dismissed the floating pill (persists per domain).
  mutedHosts: [],
};

// Backend grab timeout is 60s; allow transport overhead on top of it.
const GRAB_TIMEOUT_MS = 75000;
const FAST_TIMEOUT_MS = 8000;
const MAX_MEDIA_PER_TAB = 25;
const SESSION_KEY = 'vortexTabMedia';

async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  if (!Array.isArray(merged.mutedHosts)) merged.mutedHosts = [];
  return merged;
}

/** Persist the pill-muted hostname list, de-duplicated and capped. */
async function setMutedHosts(next) {
  const cleaned = Array.from(
    new Set((Array.isArray(next) ? next : []).filter((h) => typeof h === 'string' && h.length > 0))
  ).slice(-300);
  await chrome.storage.local.set({ mutedHosts: cleaned });
  return cleaned;
}

// ---------------------------------------------------------------------------
// Backend API bridge
// ---------------------------------------------------------------------------

function normalizeBackendError(err) {
  const message = err instanceof Error ? err.message : String(err);
  if (
    /failed to fetch/i.test(message) ||
    /networkerror/i.test(message) ||
    /load failed/i.test(message) ||
    /econnrefused/i.test(message)
  ) {
    return new Error('BACKEND_OFFLINE');
  }
  return err instanceof Error ? err : new Error(message);
}

async function apiFetch(path, options = {}) {
  const settings = await getSettings();
  const base = (settings.backendUrl || DEFAULT_SETTINGS.backendUrl).replace(/\/+$/, '');
  const isGrab = path.startsWith('/api/grab');
  const timeoutMs = isGrab ? GRAB_TIMEOUT_MS : FAST_TIMEOUT_MS;

  let res;
  try {
    res = await fetch(`${base}${path}`, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw normalizeBackendError(err);
  }

  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = { ok: false, error: text.slice(0, 300) || 'HTTP ' + res.status };
  }
  return { status: res.status, body };
}

// ---------------------------------------------------------------------------
// Per-tab media store - in-memory cache backed by chrome.storage.session so
// MV3 service-worker suspension never wipes detected streams.
// ---------------------------------------------------------------------------

const tabMedia = new Map();
let hydrated = false;
let hydratePromise = null;
let persistTimer = null;

function sessionAvailable() {
  try {
    return Boolean(chrome.storage && chrome.storage.session);
  } catch {
    return false;
  }
}

function serializeTabMedia() {
  const out = {};
  for (const [tabId, map] of tabMedia.entries()) {
    out[String(tabId)] = Array.from(map.values());
  }
  return out;
}

function hydrateTabMedia() {
  if (hydrated) return Promise.resolve();
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    hydrated = true;
    if (!sessionAvailable()) return;
    try {
      const stored = await chrome.storage.session.get(SESSION_KEY);
      const raw = stored?.[SESSION_KEY];
      if (!raw || typeof raw !== 'object') return;
      for (const [tabIdStr, entries] of Object.entries(raw)) {
        const tabId = Number(tabIdStr);
        if (!Number.isFinite(tabId) || !Array.isArray(entries)) continue;
        const map = new Map();
        for (const entry of entries) {
          if (entry && typeof entry.url === 'string') map.set(entry.url, entry);
        }
        if (map.size > 0) tabMedia.set(tabId, map);
      }
    } catch {
      /* session storage unavailable - memory only */
    }
  })();
  return hydratePromise;
}

function persistTabMediaNow() {
  if (!sessionAvailable()) return;
  try {
    void chrome.storage.session.set({ [SESSION_KEY]: serializeTabMedia() });
  } catch {
    /* ignore persistence failures */
  }
}

function persistTabMediaSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistTabMediaNow();
  }, 250);
}

function getTabMap(tabId) {
  if (!tabMedia.has(tabId)) tabMedia.set(tabId, new Map());
  return tabMedia.get(tabId);
}

async function updateBadge(tabId) {
  const map = tabMedia.get(tabId);
  const count = map ? map.size : 0;
  try {
    await chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' });
    if (count > 0) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#3B82F6' });
    }
  } catch {
    /* tab may have closed */
  }
}

async function notifyContentScript(tabId) {
  const map = tabMedia.get(tabId);
  const items = map ? Array.from(map.values()) : [];
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'VORTEX_MEDIA_DETECTED', items });
  } catch {
    /* content script not injected yet - safe to ignore */
  }
}

function recordMedia(tabId, entry) {
  const map = getTabMap(tabId);
  const key = entry.url;

  // Merge the real HTTP headers captured by onBeforeSendHeaders so embedded /
  // CDN players replay with the exact Referer + User-Agent the page used.
  const captured = cachedRequestHeaders(entry.url);
  if (captured) {
    if (!entry.referer && captured.referer) entry.referer = captured.referer;
    if (!entry.userAgent && captured.userAgent) entry.userAgent = captured.userAgent;
    if (!entry.frameUrl && captured.frameUrl) entry.frameUrl = captured.frameUrl;
  }

  // Generic filename hints ("media", "master", "playlist"...) tell the user
  // nothing - resolve the real tab title asynchronously, best-effort.
  if (
    entry.titleHint &&
    typeof entry.titleHint === 'string' &&
    GENERIC_TITLE_HINTS.has(entry.titleHint.toLowerCase()) &&
    typeof tabId === 'number'
  ) {
    void (async () => {
      let realTitle = null;
      try {
        const tab = await chrome.tabs.get(tabId);
        realTitle = (tab?.title || '').trim() || null;
      } catch {
        realTitle = null;
      }
      const current = map.get(key);
      if (realTitle && current && GENERIC_TITLE_HINTS.has((current.titleHint || '').toLowerCase())) {
        current.titleHint = realTitle;
        persistTabMediaSoon();
        void updateBadge(tabId);
      }
    })();
  }

  const existing = map.get(key);

  if (existing) {
    if (!existing.contentLength && entry.contentLength) existing.contentLength = entry.contentLength;
    if (!existing.kind && entry.kind) existing.kind = entry.kind;
    if (!existing.referer && entry.referer) existing.referer = entry.referer;
    if (!existing.userAgent && entry.userAgent) existing.userAgent = entry.userAgent;
    if (!existing.frameUrl && entry.frameUrl) existing.frameUrl = entry.frameUrl;
    if (
      existing.titleHint &&
      GENERIC_TITLE_HINTS.has(existing.titleHint.toLowerCase()) &&
      entry.titleHint &&
      !GENERIC_TITLE_HINTS.has(entry.titleHint.toLowerCase())
    ) {
      existing.titleHint = entry.titleHint;
    }
  } else {
    if (map.size >= MAX_MEDIA_PER_TAB) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, entry);
  }

  persistTabMediaSoon();
  void updateBadge(tabId);
  void notifyContentScript(tabId);
}

// ---------------------------------------------------------------------------
// URL / header sniffing helpers
// ---------------------------------------------------------------------------

const DETECTABLE_EXTS = {
  '.m3u8': 'hls',
  '.mpd': 'hls',
  '.torrent': 'torrent',
  '.mp4': 'video',
  '.webm': 'video',
  '.mkv': 'video',
  '.mov': 'video',
};

const IGNORED_EXTS = [
  '.ts', '.m4s', '.aac', '.vtt', '.srt', '.key', '.png', '.jpg', '.jpeg',
  '.webp', '.gif', '.css', '.js', '.woff', '.woff2', '.ttf', '.svg',
];

const IGNORED_FRAGMENTS = ['/segment', 'frag-', 'range='];

function escapeForRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Match the extension anywhere in the path, but never as a prefix of a longer
// token (so /video.mp4 hits while /foo.mp4abc does not).
function extRegex(ext) {
  return new RegExp(escapeForRegex(ext) + '(?![a-z0-9])', 'i');
}

function pathnameOf(rawUrl) {
  try {
    return new URL(rawUrl).pathname.toLowerCase();
  } catch {
    return rawUrl.toLowerCase();
  }
}

function isBackendOrExtensionUrl(url) {
  return (
    url.startsWith('http://127.0.0.1:49152') ||
    url.startsWith('http://localhost:49152') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('moz-extension://') ||
    url.startsWith('chrome://') ||
    url.startsWith('edge://')
  );
}

function shouldIgnoreUrl(rawUrl) {
  const lower = rawUrl.toLowerCase();
  // YouTube media chunks are handled by yt-dlp on the tab URL instead.
  if (/googlevideo\.com\/videoplayback/i.test(lower)) return true;

  const pathname = pathnameOf(rawUrl);
  if (IGNORED_EXTS.some((ext) => extRegex(ext).test(pathname))) return true;
  if (IGNORED_FRAGMENTS.some((frag) => lower.includes(frag))) return true;
  return false;
}

function mediaKindFromUrl(rawUrl) {
  const pathname = pathnameOf(rawUrl);
  for (const [ext, kind] of Object.entries(DETECTABLE_EXTS)) {
    if (extRegex(ext).test(pathname)) return kind;
  }
  return null;
}

function hasVideoExtension(rawUrl) {
  const pathname = pathnameOf(rawUrl);
  return ['.mp4', '.webm', '.mkv', '.mov'].some((ext) => extRegex(ext).test(pathname));
}

/** Path fragments that always mean "decoration / telemetry", never media. */
const DECORATIVE_PATH_FRAGMENTS = [
  '/preview',
  '/thumb',
  '/avatar',
  '/banner',
  '/hero',
  '/bg-video',
  '/background',
  '/pixel',
  '/favicon',
  '/beacon',
  '/analytics',
];

/** True for thumb/preview/banner/hero/pixel style asset URLs. */
function isDecorativeMediaPath(rawUrl) {
  const lower = rawUrl.toLowerCase();
  return DECORATIVE_PATH_FRAGMENTS.some((frag) => lower.includes(frag));
}

// Hints that carry no information - the real tab title is far more useful.
const GENERIC_TITLE_HINTS = new Set(['media', 'master', 'playlist', 'index', 'video', 'chunklist']);

// ---------------------------------------------------------------------------
// Real request headers (Referer / Origin / User-Agent)
// Embedded + CDN players reject requests without the exact headers the page
// used, which is the #1 cause of 403s. Capture them per media URL in a bounded
// LRU (400 entries, 5 minute TTL) so a grab can replay them later.
// ---------------------------------------------------------------------------

const REQUEST_HEADER_TTL_MS = 5 * 60 * 1000;
const REQUEST_HEADER_MAX = 400;
const requestHeadersCache = new Map(); // url -> { referer, userAgent, frameUrl, at }

function rememberRequestHeaders(rawUrl, entry) {
  if (!rawUrl) return;
  // Re-inserting an existing key refreshes its LRU position.
  if (requestHeadersCache.has(rawUrl)) requestHeadersCache.delete(rawUrl);
  requestHeadersCache.set(rawUrl, entry);
  while (requestHeadersCache.size > REQUEST_HEADER_MAX) {
    const oldest = requestHeadersCache.keys().next().value;
    if (oldest === undefined) break;
    requestHeadersCache.delete(oldest);
  }
}

/** Read captured headers for a URL, honouring the TTL and refreshing recency. */
function cachedRequestHeaders(rawUrl) {
  if (!rawUrl) return null;
  const entry = requestHeadersCache.get(rawUrl);
  if (!entry) return null;
  if (Date.now() - entry.at > REQUEST_HEADER_TTL_MS) {
    requestHeadersCache.delete(rawUrl);
    return null;
  }
  // Refresh LRU position on read.
  requestHeadersCache.delete(rawUrl);
  requestHeadersCache.set(rawUrl, entry);
  return entry;
}

try {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      try {
        if (isBackendOrExtensionUrl(details.url)) return;
        const sent = details.requestHeaders ?? [];
        let referer = null;
        let origin = null;
        let userAgent = null;
        for (const h of sent) {
          if (!h || typeof h.name !== 'string') continue;
          const name = h.name.toLowerCase();
          if (name === 'referer') referer = h.value ?? null;
          else if (name === 'origin') origin = h.value ?? null;
          else if (name === 'user-agent') userAgent = h.value ?? null;
        }
        rememberRequestHeaders(details.url, {
          // Referer wins; Origin is the fallback for players that only send it.
          referer: referer || origin || null,
          userAgent: userAgent || null,
          frameUrl: details.documentUrl || details.initiator || null,
          at: Date.now(),
        });
      } catch {
        /* header capture is strictly best-effort */
      }
    },
    // Scope the filter: without `types` Chrome wakes the service worker for
    // EVERY image/CSS/font/script request and normal browsing crawls.
    { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'media', 'xmlhttprequest', 'other'] },
    // requestHeaders is enough: Referer/Origin/User-Agent need no extraHeaders.
    ['requestHeaders']
  );
} catch {
  /* some Chromium forks reject the listener - sniffing still works without it */
}

function titleHintFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const segs = u.pathname.split('/').filter(Boolean);
    let last = segs[segs.length - 1] || u.hostname;
    try {
      last = decodeURIComponent(last);
    } catch {
      /* keep encoded */
    }
    const cleaned = last.replace(/\.[a-z0-9]{1,5}$/i, '');
    return cleaned || u.hostname;
  } catch {
    return 'media';
  }
}

// ---------------------------------------------------------------------------
// webRequest sniffing
// ---------------------------------------------------------------------------

chrome.webRequest.onBeforeRequest.addListener((details) => {
  if (details.tabId < 0) return;
  const rawUrl = details.url;
  if (isBackendOrExtensionUrl(rawUrl)) return;
  if (shouldIgnoreUrl(rawUrl)) return;

  const kind = mediaKindFromUrl(rawUrl);
  if (!kind) return;

  // Decoration, thumbnails and tracking pixels are never real media.
  if (isDecorativeMediaPath(rawUrl)) return;

  // Also require the extension to be one we can genuinely use as a source.
  const mediaExt = /\.(m3u8|mpd|torrent|mp4|webm|mkv|mov)(?![a-z0-9])/i.test(pathnameOf(rawUrl));
  if (!mediaExt) return;

  const map = getTabMap(details.tabId);
  if (map.has(rawUrl)) return;

  recordMedia(details.tabId, {
    url: rawUrl,
    kind,
    titleHint: titleHintFromUrl(rawUrl),
    contentLength: null,
    detectedAt: Date.now(),
    tabUrl: details.documentUrl || rawUrl,
  });
}, { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'media', 'xmlhttprequest', 'other'] });

chrome.webRequest.onHeadersReceived.addListener((details) => {
  if (details.tabId < 0) return;
  const rawUrl = details.url;
  if (isBackendOrExtensionUrl(rawUrl)) return;
  if (shouldIgnoreUrl(rawUrl)) return;

  const headers = details.responseHeaders ?? [];
  let contentType = '';
  let contentLength = null;
  for (const h of headers) {
    const name = h.name.toLowerCase();
    if (name === 'content-type') contentType = (h.value ?? '').toLowerCase();
    else if (name === 'content-length') {
      const n = Number(h.value);
      if (Number.isFinite(n) && n > 0) contentLength = n;
    }
  }

  const isPlaylist =
    contentType.includes('mpegurl') ||
    contentType.includes('dash+xml') ||
    /\.(m3u8|mpd)(\?|$)/i.test(pathnameOf(rawUrl));
  const isTorrent =
    contentType.includes('bittorrent') ||
    mediaKindFromUrl(rawUrl) === 'torrent';
  const isVideo = contentType.startsWith('video/');
  const isOctetStream =
    contentType.includes('application/octet-stream') && hasVideoExtension(rawUrl);

  // Decoration / tracking pixels never count as media.
  if (isDecorativeMediaPath(rawUrl)) return;

  // A 250 KB floor catches short clips/reels while ignoring icons; a missing
  // length means chunked/live streaming, which we always accept.
  const videoSizeOk = isVideo && (contentLength === null || contentLength >= 250000);

  if (!isPlaylist && !isTorrent && !isOctetStream && !videoSizeOk) return;

  const kind = isPlaylist ? 'hls' : isTorrent ? 'torrent' : 'video';

  const map = getTabMap(details.tabId);
  if (map.has(rawUrl)) {
    const entry = map.get(rawUrl);
    if (entry && !entry.contentLength && contentLength) entry.contentLength = contentLength;
    if (entry && !entry.kind) entry.kind = kind;
    return;
  }

  recordMedia(details.tabId, {
    url: rawUrl,
    kind,
    titleHint: titleHintFromUrl(rawUrl),
    contentLength,
    detectedAt: Date.now(),
    tabUrl: details.documentUrl || rawUrl,
  });
}, { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'media', 'xmlhttprequest', 'other'] }, ['responseHeaders']);

// Clear per-tab state on top-level navigation.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    tabMedia.delete(tabId);
    persistTabMediaNow();
    void updateBadge(tabId);
  }
  // Warm the backend grab cache the moment a page finishes loading, so the
  // first pill click returns instantly - even if the floating pill is off.
  if (changeInfo.status === 'complete' && tab?.url && isPrefetchableUrl(tab.url)) {
    void prefetchPage({ url: tab.url }, { tab });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabMedia.delete(tabId);
  persistTabMediaNow();
});

// ---------------------------------------------------------------------------
// Auto-inject the top-frame UI into already-open tabs
// ---------------------------------------------------------------------------

const CONTENT_SCRIPT_FILES = ['content.js'];

async function injectIntoExistingTabs(reason) {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  } catch {
    return;
  }
  for (const tab of tabs) {
    if (typeof tab.id !== 'number') continue;
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: CONTENT_SCRIPT_FILES,
      });
    } catch {
      // Restricted pages (web store, chrome://, PDFs) legitimately reject.
    }
  }
  console.log('[vortex] auto-inject into ' + tabs.length + ' tab(s) (' + reason + ')');
}

chrome.runtime.onInstalled.addListener((details) => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'vortex-grab-link',
      title: 'Download with VortexGrab',
      contexts: ['link', 'video', 'audio'],
    });
    chrome.contextMenus.create({
      id: 'vortex-grab-page',
      title: 'Grab Videos on This Page',
      contexts: ['page'],
    });
  });
  void injectIntoExistingTabs('installed:' + details.reason);
});

chrome.runtime.onStartup.addListener(() => {
  void injectIntoExistingTabs('startup');
});

// ---------------------------------------------------------------------------
// Toolbar badge: live active-download count (aggregate, not per-tab)
// ---------------------------------------------------------------------------

const BADGE_POLL_ALARM = 'vortexBadgePoll';
const BADGE_COLOR = '#3B82F6';

function activeDownloadCount(items) {
  return (items ?? []).filter((it) => {
    const status = it?.status;
    return status === 'downloading' || status === 'merging' || status === 'fetching_meta' || status === 'queued';
  }).length;
}

async function updateGlobalBadge() {
  try {
    const settings = await getSettings();
    const base = (settings.backendUrl || DEFAULT_SETTINGS.backendUrl).replace(/\/+$/, '');
    let items = [];
    try {
      const res = await fetch(`${base}/api/downloads`, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const body = await res.json();
        if (body?.ok && Array.isArray(body.items)) items = body.items;
      }
    } catch {
      items = [];
    }
    const count = activeDownloadCount(items);
    await chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
    if (count > 0) {
      await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
    }
  } catch {
    /* badge updates are best-effort */
  }
}

const BYPASS_ALARM = 'vortexBypassPoll';

try {
  chrome.alarms.create(BADGE_POLL_ALARM, { periodInMinutes: 0.5, delayInMinutes: 0.25 });
  chrome.alarms.create(BYPASS_ALARM, { periodInMinutes: 0.5, delayInMinutes: 0.25 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === BADGE_POLL_ALARM) {
      void updateGlobalBadge();
      // Heartbeat: keeps the desktop "Extension Linked" state green.
      void pingBackendExtension();
      // Keep the warm health + intercept flags fresh so interception starts
      // the moment the backend comes online (and never stays stale-offline).
      void refreshCaches();
    }
    if (alarm.name === BYPASS_ALARM) void drainBypassQueueAlarm();
  });
} catch {
  /* alarms unavailable - badge simply stays empty */
}

/** Alarm-driven fallback drain of /bypass-pop for surviving SW restarts. */
async function drainBypassQueueAlarm() {
  if (bypassPolls.size === 0) return;
  const settings = await getSettings();
  const base = (settings.backendUrl || DEFAULT_SETTINGS.backendUrl).replace(/\/+$/, '');
  let drained = [];
  try {
    const res = await fetch(`${base}/api/intercept/bypass-pop`, { signal: AbortSignal.timeout(3000) });
    const body = await res.json().catch(() => null);
    drained = Array.isArray(body?.urls) ? body.urls : [];
  } catch {
    return;
  }
  for (const url of drained) {
    markBypassUrl(url);
    bypassPolls.delete(url);
    try {
      await chrome.downloads.download({ url });
    } catch {
      /* cannot restart - ignore */
    }
  }
  for (const [url, entry] of Array.from(bypassPolls.entries())) {
    if (Date.now() - entry.startedAt > 45000) bypassPolls.delete(url);
  }
}

// Refresh the badge when the SW wakes for a download action.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'VORTEX_START_DOWNLOAD' || msg?.type === 'VORTEX_START_TORRENT_FILE') {
    setTimeout(() => void updateGlobalBadge(), 1500);
  }
  return false;
});

// ---------------------------------------------------------------------------
// Context menus
// ---------------------------------------------------------------------------

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void (async () => {
    if (!tab?.id) return;
    const targetUrl = info.linkUrl || info.srcUrl || info.pageUrl || '';
    if (!targetUrl) return;

    // Make sure the UI exists on this tab before messaging it.
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: CONTENT_SCRIPT_FILES,
      });
    } catch {
      /* restricted page */
    }

    const isMagnet = /^magnet:/i.test(targetUrl);
    const isTorrentFile = /\.torrent(\?|#|$)/i.test(targetUrl);

    if (isMagnet || isTorrentFile) {
      try {
        await apiFetch('/api/downloads', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: targetUrl }),
        });
      } catch {
        /* offline */
      }
      return;
    }

    const openUrl =
      info.menuItemId === 'vortex-grab-page' ? info.pageUrl || targetUrl : targetUrl;

    // Route straight through the backend's /api/intercept endpoint so the
    // native Electron Confirm Download window opens. The old in-page popup
    // (VORTEX_OPEN_POPUP_FOR_URL) depended on a content script that CSP /
    // Trusted Types sites can block - the backend cannot be blocked.
    try {
      const cookies = await getCookiesForUrl(openUrl);
      await apiFetch('/api/intercept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: openUrl,
          filename: filenameFromMenuTarget(openUrl) || tab?.title || null,
          fileSize: null,
          mime: null,
          referrer: info.pageUrl || null,
          cookies,
          userAgent: navigator.userAgent,
          source: 'browser',
        }),
      });
    } catch {
      // Backend offline: fall back to the in-page card if it is available.
      try {
        await chrome.tabs.sendMessage(tab.id, {
          type: 'VORTEX_OPEN_POPUP_FOR_URL',
          url: openUrl,
        });
      } catch {
        /* content script unavailable too - nothing more we can do */
      }
    }
  })();
});

/** Best-effort display filename for a context-menu target URL. */
function filenameFromMenuTarget(url) {
  try {
    const parsed = new URL(url);
    const base = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
    if (base) {
      // Generic SPA route segments ("/watch", "/shorts/abc" ...) are NOT file
      // names. Returning them produced downloads literally called "watch".
      // Hand back '' so the caller can fall through to the tab title.
      if (!/\.[a-z0-9]{1,8}$/i.test(base)) {
        const GENERIC_ROUTES = new Set([
          'watch',
          'video',
          'videos',
          'reel',
          'reels',
          'shorts',
          'embed',
          'live',
          'status',
        ]);
        if (GENERIC_ROUTES.has(base.toLowerCase())) return '';
      }
      return decodeURIComponent(base).slice(0, 200);
    }
    return parsed.hostname || '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Stage 7: browser download interception (IDM-style)
// chrome.downloads.onDeterminingFilename captures every download BEFORE it is
// written to disk. Fast path: synchronous suggest() + return for anything we
// do not own. Intercept path: return true immediately, then inside an async
// IIFE we cancel + erase the browser download FIRST and forward it to the
// VortexGrab backend /api/intercept endpoint. If the user picks "Use Browser"
// in the confirm popup we poll /bypass-pop and restart the native download.
// A try/finally guarantee means a download is NEVER silently dropped: if
// anything fails before we take ownership, suggest() runs.
// Works identically on Brave / Chrome / Edge / Opera / Vivaldi.
// ---------------------------------------------------------------------------

const BYPASS_KEY = 'vortexBypassUrls';
const BYPASS_URL_TTL_MS = 60 * 1000;

let bypassUrls = new Map(); // url -> expiresAt
let bypassHydrated = false;
let cachedBackendOnline = true; // warm flag so early downloads are fast
let cachedInterceptEnabled = true; // warm flag for the master switch
let lastHealthCheckAt = 0;
let lastHealthCheckOk = true;
let interceptSettingCache = null; // { value: boolean, at: number }
const bypassPolls = new Map(); // url -> { startedAt }

async function hydrateBypassUrls() {
  if (bypassHydrated) return;
  bypassHydrated = true;
  try {
    const stored = await chrome.storage.session.get(BYPASS_KEY);
    const raw = stored?.[BYPASS_KEY];
    if (!Array.isArray(raw)) return;
    const now = Date.now();
    for (const entry of raw) {
      if (entry && typeof entry.url === 'string') {
        if (typeof entry.expiresAt === 'number' && entry.expiresAt > now) {
          bypassUrls.set(entry.url, entry.expiresAt);
        }
      }
    }
  } catch {
    /* session storage unavailable - memory only */
  }
}

function persistBypassUrls() {
  if (!sessionAvailable()) return;
  try {
    const now = Date.now();
    const out = [];
    for (const [url, expiresAt] of bypassUrls.entries()) {
      if (expiresAt > now) out.push({ url, expiresAt });
    }
    void chrome.storage.session.set({ [BYPASS_KEY]: out });
  } catch {
    /* ignore */
  }
}

function markBypassUrl(url) {
  if (!url) return;
  bypassUrls.set(url, Date.now() + BYPASS_URL_TTL_MS);
  persistBypassUrls();
}

function takeBypassUrl(url) {
  if (!url) return false;
  const expiresAt = bypassUrls.get(url);
  if (!expiresAt) return false;
  bypassUrls.delete(url);
  const stillValid = expiresAt > Date.now();
  persistBypassUrls();
  return stillValid;
}

/** Cheap backend health probe with a short-lived cache. */
async function backendHealthyFast() {
  const now = Date.now();
  if (lastHealthCheckAt > 0) {
    // An OFFLINE verdict is trusted for a short window (fast retries when the
    // app is down); an ONLINE verdict is trusted longer (the common case).
    const ttl = lastHealthCheckOk ? 3000 : 1500;
    if (now - lastHealthCheckAt < ttl) return lastHealthCheckOk;
  }
  lastHealthCheckAt = now;
  try {
    const settings = await getSettings();
    const base = (settings.backendUrl || DEFAULT_SETTINGS.backendUrl).replace(/\/+$/, '');
    // 1200ms: a cold backend boot can take >300ms to answer /api/health; the
    // old 300ms timeout produced constant false "offline" verdicts which made
    // onDeterminingFilename skip interception entirely.
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1200) });
    lastHealthCheckOk = res.ok;
    cachedBackendOnline = res.ok;
    return res.ok;
  } catch {
    lastHealthCheckOk = false;
    cachedBackendOnline = false;
    return false;
  }
}

/** Cached read of the backend interceptAllDownloads master switch. */
async function interceptAllAllowed() {
  const now = Date.now();
  if (interceptSettingCache && now - interceptSettingCache.at < 5000) {
    return interceptSettingCache.value;
  }
  try {
    const settings = await getSettings();
    const base = (settings.backendUrl || DEFAULT_SETTINGS.backendUrl).replace(/\/+$/, '');
    const res = await fetch(`${base}/api/settings`, { signal: AbortSignal.timeout(1500) });
    const body = await res.json();
    const value = body?.ok === true ? body.settings?.interceptAllDownloads !== false : true;
    interceptSettingCache = { value, at: now };
    cachedInterceptEnabled = value;
    return value;
  } catch {
    interceptSettingCache = { value: true, at: now };
    return true;
  }
}

/** Refresh both warm flags (startup, alarm, and after every grab). */
async function refreshCaches() {
  await backendHealthyFast();
  await interceptAllAllowed();
}

/** Rehydrate the intercept master switch after an MV3 service-worker wake. */
async function hydrateInterceptSetting() {
  try {
    const s = await getSettings();
    cachedInterceptEnabled = s.interceptDownloads !== false;
  } catch {
    cachedInterceptEnabled = true;
  }
}

function isLocalhostUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  } catch {
    return true;
  }
}

function isPrivateBackendUrl(rawUrl) {
  return (
    rawUrl.startsWith('http://127.0.0.1') ||
    rawUrl.startsWith('http://localhost') ||
    rawUrl.startsWith('chrome-extension://') ||
    rawUrl.startsWith('moz-extension://') ||
    rawUrl.startsWith('chrome://') ||
    rawUrl.startsWith('edge://') ||
    rawUrl.startsWith('brave://') ||
    rawUrl.startsWith('vivaldi://') ||
    rawUrl.startsWith('opera://')
  );
}

async function cookiesFor(rawUrl) {
  const jar = [];
  const seen = new Set();
  const push = (list) => {
    if (!Array.isArray(list)) return;
    for (const c of list) {
      if (!c || !c.name) continue;
      const key = `${c.domain || ''}|${c.path || '/'}|${c.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      jar.push(c);
    }
  };
  try {
    push(await chrome.cookies.getAll({ url: rawUrl }));
  } catch {
    /* URL not queryable */
  }
  // CHIPS: partitioned cookies (e.g. Google AI Studio inside *.run.app
  // iframes) live in a separate partition and are invisible to the plain
  // query above. Older Chromium builds (<119) reject `partitionKey`, so this
  // is best-effort inside its own try/catch.
  try {
    push(await chrome.cookies.getAll({ url: rawUrl, partitionKey: {} }));
  } catch {
    /* Chromium < 119: partitionKey unsupported */
  }
  return jar;
}

function joinCookieJar(jar) {
  const seen = new Set();
  const parts = [];
  for (const c of jar) {
    if (!c || !c.name) continue;
    const key = `${c.domain || ''}|${c.path || '/'}|${c.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(`${c.name}=${c.value}`);
  }
  return parts.length > 0 ? parts.join('; ') : null;
}

async function getCookiesForUrl(rawUrl) {
  const jar = await cookiesFor(rawUrl);
  return joinCookieJar(jar);
}

/**
 * Cookies for the REAL download target (redirect endpoint), plus the
 * originating URL's cookies merged in without duplicates. Chromium 403s are
 * almost always caused by sending the pre-redirect cookie set to a CDN host.
 */
async function getMergedCookies(targetUrl, rawUrl) {
  const targetJar = await cookiesFor(targetUrl);
  if (!rawUrl || rawUrl === targetUrl) return joinCookieJar(targetJar);
  const sourceJar = await cookiesFor(rawUrl);
  const byKey = new Map();
  for (const c of sourceJar) {
    if (c && c.name) byKey.set(`${c.domain || ''}|${c.path || '/'}|${c.name}`, c);
  }
  // Target cookies win over source cookies for the same cookie key.
  for (const c of targetJar) {
    if (c && c.name) byKey.set(`${c.domain || ''}|${c.path || '/'}|${c.name}`, c);
  }
  return joinCookieJar(Array.from(byKey.values()));
}

function filenameFromItem(item) {
  const current = typeof item.filename === 'string' ? item.filename : '';
  if (current) {
    const parts = current.split(/[\/]/);
    return parts[parts.length - 1] || current;
  }
  try {
    const u = new URL(item.url);
    const segs = u.pathname.split('/').filter(Boolean);
    const last = segs[segs.length - 1];
    if (last && !/\.html?$/i.test(last)) {
      try {
        return decodeURIComponent(last);
      } catch {
        return last;
      }
    }
    return u.hostname;
  } catch {
    return 'download';
  }
}

/** Fast synchronous skip check - mirrors the async intercept gate below. */
function shouldSkipIntercept(item, rawUrl) {
  if (!rawUrl || isPrivateBackendUrl(rawUrl) || !/^https?:\/\//i.test(rawUrl)) return true;
  if (isLocalhostUrl(rawUrl)) return true;
  const mime = (item.mime || '').toLowerCase();
  // Inline HTML documents are navigations, not downloads.
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return true;
  // Any extension-triggered download is skipped - this prevents re-intercepting
  // downloads we restart ourselves from pollBypassQueue / drainBypassQueueAlarm.
  if (item.byExtensionId) return true;
  if (/\.(html?|xhtml|crx|mhtml)(\?|#|$)/i.test(item.filename ?? '')) return true;
  return false;
}

/** While a prompt is pending, poll /bypass-pop so "Use Browser" works. */
async function pollBypassQueue(originalUrl, promptId) {
  if (originalUrl) {
    bypassPolls.set(originalUrl, { startedAt: Date.now() });
    setTimeout(() => bypassPolls.delete(originalUrl), 45000);
  }
  const settings = await getSettings();
  const base = (settings.backendUrl || DEFAULT_SETTINGS.backendUrl).replace(/\/+$/, '');
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const res = await fetch(`${base}/api/intercept/bypass-pop`, {
        signal: AbortSignal.timeout(3000),
      });
      const body = await res.json().catch(() => null);
      const urls = Array.isArray(body?.urls) ? body.urls : [];
      if (urls.length > 0) {
        for (const url of urls) {
          markBypassUrl(url);
          bypassPolls.delete(url);
          try {
            await chrome.downloads.download({ url });
          } catch {
            /* cannot restart - ignore */
          }
        }
        return;
      }
      // Prompt resolved another way (download/queue/cancel/expired) - stop.
      try {
        const check = await fetch(
          `${base}/api/intercept/prompts/${encodeURIComponent(promptId)}`,
          { signal: AbortSignal.timeout(3000) }
        );
        const checkBody = await check.json().catch(() => null);
        if (checkBody?.ok === false) return;
      } catch {
        /* backend hiccup - keep polling until the window elapses */
      }
    } catch {
      /* transient network error - keep polling */
    }
  }
}

// ---------------------------------------------------------------------------
// onDeterminingFilename - the ONE listener.
// Ordering rules (critical):
//   1. Every skip path calls suggest() synchronously and returns false.
//   2. The intercept path returns true IMMEDIATELY (no await before it);
//      suggest() runs in the finally block only if we did not take ownership.
// ---------------------------------------------------------------------------
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const rawUrl = item.url || item.finalUrl || '';

  function allowBrowser() {
    try {
      suggest();
    } catch {
      /* already finalized */
    }
    return false;
  }

  // 1. A download the user explicitly handed back to the browser.
  if (bypassUrls.size > 0 && takeBypassUrl(rawUrl)) return allowBrowser();

  // 2. Master toggle off (warm cache).
  if (!cachedInterceptEnabled) return allowBrowser();

  // 3. Synchronous content checks (local backend, html, crx, other extensions).
  if (shouldSkipIntercept(item, rawUrl)) return allowBrowser();

  // NOTE: there is deliberately NO synchronous `cachedBackendOnline` check
  // here. That flag is stale right after an MV3 service-worker wake or a
  // backend restart, and it used to make every download bypass interception
  // until the next alarm tick. Health is now decided asynchronously below.

  // 4. Intercept path: async, suggest() deferred to the finally block.
  // While the listener has returned true, Chromium holds the download paused
  // waiting for suggest() - so we POST to the backend FIRST and only cancel +
  // erase the browser download once the backend accepted it. If anything
  // fails/times out, handledByVortex stays false and finally calls suggest(),
  // so the browser completes the download normally (no silent loss).
  let handledByVortex = false;
  void (async () => {
    try {
      await hydrateBypassUrls();
      const settings = await getSettings();
      if (settings.interceptDownloads === false) return;

      const healthy = await backendHealthyFast();
      if (!healthy) return;
      const allowed = await interceptAllAllowed();
      if (!allowed) return;
      if (takeBypassUrl(rawUrl)) return;

      // The final (post-redirect) URL is what the backend will actually fetch;
      // using the pre-redirect URL is the classic cause of CDN 403s.
      const targetUrl = item.finalUrl || rawUrl;
      const cookies = await getMergedCookies(targetUrl, rawUrl);
      const referrer =
        item.referrer || (rawUrl !== targetUrl ? rawUrl : null) || null;
      const base = (settings.backendUrl || DEFAULT_SETTINGS.backendUrl).replace(/\/+$/, '');
      const res = await fetch(`${base}/api/intercept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          url: targetUrl,
          filename: filenameFromItem(item),
          fileSize:
            typeof item.totalBytes === 'number' && item.totalBytes > 0 ? item.totalBytes : null,
          mime: item.mime || null,
          referrer,
          cookies,
          userAgent: navigator.userAgent,
          source: 'browser',
        }),
      });
      if (!res.ok) return; // backend rejected - hand the download back
      const body = await res.json().catch(() => null);
      if (!body?.ok) return; // backend declined - hand the download back

      // Backend accepted: take ownership (cancel + erase the browser item).
      try {
        await chrome.downloads.cancel(item.id);
        await chrome.downloads.erase({ id: item.id });
      } catch {
        return; // already finished - nothing to intercept
      }
      handledByVortex = true; // VortexGrab owns this download from here

      if (body.prompted && body.promptId) {
        void pollBypassQueue(rawUrl, body.promptId);
      }
    } catch {
      /* fall through to finally - suggest() hands the download back */
    } finally {
      if (!handledByVortex) {
        try {
          suggest();
        } catch {
          /* suggest throws if the item was already finalized */
        }
      }
    }
  })();
  return true; // async suggest()
});

// ---------------------------------------------------------------------------
// Stage 9: cross-browser cookie sync (Brave / Chrome / Edge / Opera / Vivaldi)
// The extension reads the browser cookie jar via chrome.cookies and writes a
// Netscape-format file on the backend, so yt-dlp never has to decrypt
// Chromium's DPAPI / App-Bound DB (yt-dlp issue #7271).
// ---------------------------------------------------------------------------

let lastCookieSyncAt = 0;
let cookieSyncInFlight = null;
// 5 minutes: chrome.cookies.getAll is expensive on large jars and the synced
// jar only needs to be fresh-ish, not second-accurate.
const COOKIE_SYNC_MIN_INTERVAL_MS = 5 * 60 * 1000;

function detectBrowserName() {
  const ua = navigator.userAgent || '';
  if (/Edg\//.test(ua)) return 'edge';
  if (/OPR\//.test(ua)) return 'opera';
  if (/Brave\//i.test(ua)) return 'brave';
  if (/Vivaldi/i.test(ua)) return 'vivaldi';
  return 'chrome';
}

function netscapeLine(cookie) {
  let domain = cookie.domain || '';
  if (domain.startsWith('http')) {
    try {
      domain = new URL(domain).hostname;
    } catch {
      domain = 'localhost';
    }
  }
  if (!domain) domain = 'localhost';
  const includeSub = domain.startsWith('.') ? 'TRUE' : 'FALSE';
  const path = cookie.path || '/';
  const secure = cookie.secure ? 'TRUE' : 'FALSE';
  const expiry =
    typeof cookie.expirationDate === 'number' && cookie.expirationDate > 0
      ? String(Math.floor(cookie.expirationDate))
      : '0';
  const name = String(cookie.name || '').replace(/[\s;]/g, '');
  const value = String(cookie.value ?? '').replace(/[\r\n]/g, '');
  if (!name) return null;
  return [domain, includeSub, path, secure, expiry, name, value].join('\t');
}

function buildNetscapeJar(cookies) {
  const lines = ['# Netscape HTTP Cookie File', '# Generated by VortexGrab extension.'];
  for (const cookie of cookies) {
    const line = netscapeLine(cookie);
    if (line) lines.push(line);
  }
  return lines.join('\n') + '\n';
}

async function syncCookiesToBackend(trigger = 'manual', force = false) {
  const now = Date.now();
  if (!force && now - lastCookieSyncAt < 5 * 60 * 1000) {
    return { ok: true, skipped: true, trigger };
  }
  if (cookieSyncInFlight) return cookieSyncInFlight;
  cookieSyncInFlight = (async () => {
    try {
      const settings = await getSettings();
      const base = (settings.backendUrl || DEFAULT_SETTINGS.backendUrl).replace(/\/+$/, '');
      // Merge the standard cookie set with any partitioned (CHIPS) cookies so
      // session cookies from partitioned iframe apps (e.g. *.run.app inside
      // Google AI Studio) are synced to the backend jar too. Older Chromium
      // builds (<119) reject `partitionKey` - hence the try/catch.
      const standard = await chrome.cookies.getAll({});
      let partitioned = [];
      try {
        partitioned = await chrome.cookies.getAll({ partitionKey: {} });
      } catch {
        /* Chromium < 119: partitionKey unsupported */
      }
      const byKey = new Map();
      for (const c of Array.isArray(standard) ? standard : []) {
        if (c && c.name) byKey.set(`${c.domain || ''}|${c.path || '/'}|${c.name}`, c);
      }
      for (const c of Array.isArray(partitioned) ? partitioned : []) {
        if (c && c.name) {
          const key = `${c.domain || ''}|${c.path || '/'}|${c.name}`;
          if (!byKey.has(key)) byKey.set(key, c);
        }
      }
      const jar = Array.from(byKey.values());
      if (!Array.isArray(jar) || jar.length === 0) {
        lastCookieSyncAt = now;
        return { ok: true, count: 0, trigger };
      }
      // Prioritise persistent, long-lived cookies; trim until under the cap.
      const ranked = jar
        .filter((c) => c && c.name)
        .sort((a, b) => (b.expirationDate || 0) - (a.expirationDate || 0));
      let keep = ranked.length;
      let payload = buildNetscapeJar(ranked.slice(0, keep));
      while (payload.length > 400 * 1024 && keep > 100) {
        keep = Math.floor(keep * 0.9);
        payload = buildNetscapeJar(ranked.slice(0, keep));
      }
      const res = await fetch(`${base}/api/system/sync-cookies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          netscapeCookies: payload,
          browser: detectBrowserName(),
          count: keep,
        }),
      });
      const body = await res.json().catch(() => null);
      lastCookieSyncAt = now;
      return { ok: body?.ok === true, count: keep, trigger };
    } catch {
      return { ok: false, trigger };
    } finally {
      cookieSyncInFlight = null;
    }
  })();
  return cookieSyncInFlight;
}

/** Make sure the backend cookie jar is fresh before handing over a URL. */
async function ensureFreshCookieSync() {
  if (Date.now() - lastCookieSyncAt < 60 * 1000) return;
  try {
    await syncCookiesToBackend('pre-grab', true);
  } catch {
    /* best-effort */
  }
}

// ---------------------------------------------------------------------------
// Live extension heartbeat (desktop UI shows "Extension Linked")
// Fire-and-forget: a missing backend must never surface as an unhandled error
// or slow down the calling flow.
// ---------------------------------------------------------------------------

function pingBackendExtension() {
  return (async () => {
    try {
      const settings = await getSettings();
      const base = (settings.backendUrl || DEFAULT_SETTINGS.backendUrl).replace(/\/+$/, '');
      await fetch(`${base}/api/system/extension-ping`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(2000),
        body: JSON.stringify({
          browser: detectBrowserName(),
          version: chrome.runtime.getManifest()?.version ?? '1.1.0',
        }),
      });
    } catch {
      /* backend offline - the next ping will re-link */
    }
  })();
}

// Sync on startup and every 5 minutes.
void syncCookiesToBackend('startup');
try {
  chrome.alarms.create('vortexCookieSync', { periodInMinutes: 5, delayInMinutes: 1 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'vortexCookieSync') void syncCookiesToBackend('alarm');
  });
} catch {
  /* alarms unavailable */
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Message router
// MV3 RULE: onMessage listeners MUST synchronously return true and only call
// sendResponse from inside a promise continuation.
// ---------------------------------------------------------------------------

async function handleMessage(msg, sender) {
  switch (msg?.type) {
    case 'VORTEX_HEALTH': {
      try {
        void pingBackendExtension();
        await hydrateTabMedia();
        const { body } = await apiFetch('/api/health');
        return { ok: true, online: true, data: body };
      } catch {
        return { ok: false, online: false };
      }
    }

    case 'VORTEX_GET_TAB_MEDIA': {
      await hydrateTabMedia();
      // popup has no sender.tab and may not pass msg.tabId; fall back to the
      // active tab in the current window so the toolbar popup is useful.
      let tabId = sender.tab?.id ?? msg.tabId;
      if (typeof tabId !== 'number') {
        try {
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          tabId = active?.id;
        } catch {
          tabId = undefined;
        }
      }
      const map = typeof tabId === 'number' ? tabMedia.get(tabId) : undefined;
      return { ok: true, items: map ? Array.from(map.values()) : [] };
    }

    case 'VORTEX_GRAB_URL': {
      try {
        // Accept both flat messages ({type,url}) and nested ({type,payload:{url}}).
        const targetUrl = msg.url ?? msg.payload?.url;
        const isYouTube = /^(https?:\/\/)?([\w-]+\.)?(youtube\.com|youtu\.be)\//i.test(
          String(targetUrl ?? '')
        );
        // NEVER block a grab on cookie serialization. The cookie jar only
        // matters for authenticated/CDN-protected hosts, and YouTube must not
        // receive cookies at all. A first-ever sync gets at most 400ms; once
        // synced, refreshes happen in the background so /api/grab starts at
        // t=0ms and usually hits the prefetched cache entry.
        if (!isYouTube) {
          if (lastCookieSyncAt === 0) {
            await Promise.race([
              ensureFreshCookieSync(),
              new Promise((resolve) => setTimeout(resolve, 400)),
            ]);
          } else {
            void ensureFreshCookieSync();
          }
        }
        // Replay the REAL headers the page used when we captured this URL -
        // that is what makes embedded/CDN players succeed instead of 403ing.
        const referer =
          msg.referer ?? msg.payload?.referer ?? cachedRequestHeaders(targetUrl)?.referer;
        const userAgent =
          msg.userAgent ?? msg.payload?.userAgent ?? navigator.userAgent;
        const payload = {
          url: targetUrl,
          ...(referer ? { referer } : {}),
          ...(userAgent ? { userAgent } : {}),
        };
        // Partitioned (CHIPS) cookies + standard cookies, merged and deduped.
        // YouTube URLs must never receive cookies: an authenticated jar
        // switches the player to SABR-only streaming and formats disappear.
        if (!isYouTube) {
          const cookieJar = await getMergedCookies(targetUrl, referer || targetUrl);
          if (cookieJar) payload.cookie = cookieJar;
        }
        const { body } = await apiFetch('/api/grab', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (body?.ok) return { ok: true, result: body.result };
        return { ok: false, error: body?.error ?? 'grab failed' };
      } catch (err) {
        const offline = err instanceof Error && err.message === 'BACKEND_OFFLINE';
        return { ok: false, error: err.message, offline };
      }
    }

    case 'VORTEX_START_DOWNLOAD': {
      try {
        await ensureFreshCookieSync();
        const payload = { ...(msg.payload ?? msg) };
        delete payload.type;
        // Optional custom destination folder chosen in the popup.
        if (typeof msg.outputDir === 'string' && msg.outputDir.trim().length > 0) {
          payload.outputDir = msg.outputDir.trim();
        }
        // http(s) downloads need the live cookie jar + a browser UA or CDNs
        // reject them with 401/403.
        if (typeof payload.url === 'string' && /^https?:\/\//i.test(payload.url)) {
          const headers = { ...(payload.headers ?? {}) };
          if (!headers.cookie) {
            const captured = cachedRequestHeaders(payload.url);
            const cookieJar = await getCookiesForUrl(payload.url);
            if (cookieJar) headers.cookie = cookieJar;
            else if (captured?.referer && !headers.referer) headers.referer = captured.referer;
          }
          if (!headers.referer) {
            const captured = cachedRequestHeaders(payload.url);
            if (captured?.referer) headers.referer = captured.referer;
          }
          if (!headers.userAgent) {
            headers.userAgent = cachedRequestHeaders(payload.url)?.userAgent || navigator.userAgent;
          }
          payload.headers = headers;
        }
        const { body } = await apiFetch('/api/downloads', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (body?.ok) return { ok: true, item: body.item };
        return { ok: false, error: body?.error ?? 'download failed' };
      } catch (err) {
        const offline = err instanceof Error && err.message === 'BACKEND_OFFLINE';
        return { ok: false, error: err.message, offline };
      }
    }

    case 'VORTEX_START_TORRENT_FILE': {
      try {
        const { body } = await apiFetch('/api/downloads/torrent-file', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: msg.filename,
            contentBase64: msg.contentBase64,
            ...(typeof msg.outputDir === 'string' && msg.outputDir.trim().length > 0
              ? { outputDir: msg.outputDir.trim() }
              : {}),
          }),
        });
        if (body?.ok) return { ok: true, item: body.item };
        return { ok: false, error: body?.error ?? 'download failed' };
      } catch (err) {
        const offline = err instanceof Error && err.message === 'BACKEND_OFFLINE';
        return { ok: false, error: err.message, offline };
      }
    }

    case 'VORTEX_GET_DOWNLOADS': {
      try {
        const { body } = await apiFetch('/api/downloads');
        return { ok: true, items: body?.items ?? [] };
      } catch {
        return { ok: false, offline: true };
      }
    }

    case 'VORTEX_PAUSE_DOWNLOAD':
    case 'VORTEX_RESUME_DOWNLOAD': {
      try {
        const action = msg.type === 'VORTEX_PAUSE_DOWNLOAD' ? 'pause' : 'resume';
        const { body } = await apiFetch('/api/downloads/' + msg.id + '/' + action, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        return { ok: body?.ok === true, item: body?.item, error: body?.error };
      } catch (err) {
        const offline = err instanceof Error && err.message === 'BACKEND_OFFLINE';
        return { ok: false, error: err.message, offline };
      }
    }

    case 'VORTEX_DELETE_DOWNLOAD': {
      try {
        const { body } = await apiFetch(
          '/api/downloads/' + msg.id + '?deleteFiles=' + (msg.deleteFiles ? 'true' : 'false'),
          { method: 'DELETE' }
        );
        return { ok: body?.ok === true, error: body?.error };
      } catch (err) {
        const offline = err instanceof Error && err.message === 'BACKEND_OFFLINE';
        return { ok: false, error: err.message, offline };
      }
    }

    case 'VORTEX_SET_INTERCEPT': {
      const value = msg.enabled !== false;
      await chrome.storage.local.set({ interceptDownloads: value });
      cachedInterceptEnabled = value;
      interceptSettingCache = { value, at: Date.now() };
      // Mirror the toggle onto the backend master switch (best-effort).
      apiFetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interceptAllDownloads: value }),
      }).catch(() => {});
      return { ok: true, enabled: value, settings: await getSettings() };
    }

    case 'VORTEX_GET_INTERCEPT': {
      const settings = await getSettings();
      return { ok: true, enabled: settings.interceptDownloads !== false };
    }

    case 'VORTEX_INTERCEPT_DOWNLOAD': {
      // Always-confirm flow: popup / content-script quality cards route EVERY
      // download through the backend so the Electron Confirm window can open
      // (IDM-style). SECURITY: content scripts never talk to the backend
      // directly - this handler is the only bridge.
      const payload = msg.payload ?? msg;
      const targetUrl = typeof payload.url === 'string' ? payload.url : '';
      if (!targetUrl) return { ok: false, error: 'missing url' };
      const probeUrl = payload.directUrl || targetUrl;
      const referer =
        payload.headers?.referer ||
        payload.referer ||
        cachedRequestHeaders(probeUrl)?.referer ||
        cachedRequestHeaders(targetUrl)?.referer ||
        null;
      const userAgent =
        payload.headers?.userAgent ||
        payload.userAgent ||
        cachedRequestHeaders(probeUrl)?.userAgent ||
        navigator.userAgent;
      const cookies =
        payload.headers?.cookie || (await getMergedCookies(probeUrl, referer || targetUrl));
      const qualities = Array.isArray(payload.qualities)
        ? payload.qualities.slice(0, 40).map((q) => ({
            id: String(q.id),
            label: String(q.label ?? q.id),
            kind: String(q.kind ?? 'direct'),
            ext: String(q.ext ?? 'mp4'),
            filesize: typeof q.filesize === 'number' ? q.filesize : null,
            directUrl: typeof q.directUrl === 'string' ? q.directUrl : null,
          }))
        : null;
      await ensureFreshCookieSync();
      try {
        const { body } = await apiFetch('/api/intercept', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: targetUrl,
            filename:
              payload.filename ||
              payload.title ||
              filenameFromMenuTarget(targetUrl) ||
              null,
            fileSize: typeof payload.fileSize === 'number' ? payload.fileSize : null,
            mime: payload.mime ?? null,
            referrer: referer,
            cookies: cookies ?? null,
            userAgent,
            source: payload.source || 'browser',
            kind: payload.kind ?? null,
            qualityId: payload.qualityId ?? null,
            qualityLabel: payload.qualityLabel ?? null,
            ext: payload.ext ?? null,
            directUrl: payload.directUrl ?? null,
            thumbnail: payload.thumbnail ?? null,
            qualities,
          }),
        });
        if (body?.ok) {
          void ensureFreshCookieSync();
          return {
            ok: true,
            prompted: body.prompted === true,
            promptId: body.promptId ?? null,
            downloadId: body.downloadId ?? null,
          };
        }
        return { ok: false, error: body?.error ?? 'intercept failed' };
      } catch (err) {
        const offline = err instanceof Error && err.message === 'BACKEND_OFFLINE';
        return { ok: false, offline, error: err.message };
      }
    }

    case 'VORTEX_INTERCEPT_LINK': {
      // content.js asks the background to POST /api/intercept on its behalf
      // (SECURITY: the content script itself never talks to the backend).
      const url = typeof msg.url === 'string' ? msg.url : '';
      if (!url) return { ok: false, error: 'missing url' };
      const referer =
        typeof msg.referrer === 'string' && msg.referrer ? msg.referrer : null;
      // Merge the link's cookies with the referrer page's cookies so auth
      // walls (e.g. *.run.app CDNs behind Google AI Studio) can be probed.
      const cookies = await getMergedCookies(url, referer || url);
      try {
        const { body } = await apiFetch('/api/intercept', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url,
            referrer: referer,
            cookies: cookies ?? null,
            userAgent: navigator.userAgent,
            source: 'browser',
          }),
        });
        if (body?.ok) {
          void ensureFreshCookieSync();
          return {
            ok: true,
            prompted: body.prompted === true,
            promptId: body.promptId ?? null,
            downloadId: body.downloadId ?? null,
          };
        }
        return { ok: false, error: body?.error ?? 'intercept failed' };
      } catch (err) {
        const offline = err instanceof Error && err.message === 'BACKEND_OFFLINE';
        return { ok: false, offline, error: err.message };
      }
    }

    case 'VORTEX_SYNC_COOKIES': {
      const result = await syncCookiesToBackend('manual', true);
      return { ok: result?.ok !== false, ...result };
    }

    case 'VORTEX_PAGE_READY': {
      // Background prefetch: warm the backend's grab cache for video pages.
      void prefetchPage(msg, sender);
      return { ok: true };
    }

    case 'VORTEX_GET_SETTINGS': {
      const settings = await getSettings();
      return { ok: true, settings: { ...settings, mutedHosts: settings.mutedHosts ?? [] } };
    }

    case 'VORTEX_MUTE_HOST': {
      const host = typeof msg.host === 'string' && msg.host.length > 0 ? msg.host : null;
      if (!host) return { ok: false, error: 'missing host' };
      const settings = await getSettings();
      const next = (settings.mutedHosts ?? []).includes(host)
        ? settings.mutedHosts
        : [...(settings.mutedHosts ?? []), host];
      const mutedHosts = await setMutedHosts(next);
      return { ok: true, mutedHosts };
    }

    case 'VORTEX_UNMUTE_HOST': {
      const host = typeof msg.host === 'string' && msg.host.length > 0 ? msg.host : null;
      if (!host) return { ok: false, error: 'missing host' };
      const settings = await getSettings();
      const mutedHosts = await setMutedHosts((settings.mutedHosts ?? []).filter((h) => h !== host));
      return { ok: true, mutedHosts };
    }

    case 'VORTEX_SAVE_SETTINGS': {
      const patch = msg.settings ?? {};
      await chrome.storage.local.set(patch);
      return { ok: true, settings: await getSettings() };
    }

    case 'VORTEX_FORCE_GRAB_TAB': {
      // "Force Grab" must work on ANY http(s) page even when nothing was
      // auto-detected: re-inject the scanners, then fall back to extracting the
      // page URL itself through /api/grab.
      let tabId = sender.tab?.id ?? msg.tabId;
      let tab = null;
      try {
        if (typeof tabId !== 'number') {
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          tab = active ?? null;
          tabId = active?.id;
        } else {
          tab = await chrome.tabs.get(tabId);
        }
      } catch {
        tab = null;
      }

      const pageUrl = tab?.url ?? msg.pageUrl ?? null;

      if (typeof tabId === 'number') {
        try {
          await chrome.scripting.executeScript({
            target: { tabId, allFrames: false },
            files: ['content.js'],
          });
        } catch {
          /* restricted page (chrome://, web store) - ignore */
        }
        try {
          await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            files: ['frame-detector.js'],
          });
        } catch {
          /* ignore */
        }
        try {
          await chrome.tabs.sendMessage(tabId, { type: 'VORTEX_PING' });
        } catch {
          /* no content script */
        }
      }

      await hydrateTabMedia();
      const map = typeof tabId === 'number' ? tabMedia.get(tabId) : undefined;
      const items = map ? Array.from(map.values()) : [];
      if (items.length > 0) return { ok: true, items, pageUrl };

      if (!pageUrl || !/^https?:/i.test(pageUrl)) {
        return {
          ok: false,
          items: [],
          error: 'This page cannot be grabbed (only http/https pages are supported)',
        };
      }

      try {
        const { body } = await apiFetch('/api/grab', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: pageUrl }),
        });
        if (body?.ok && body.result) {
          return { ok: true, items: [], result: body.result, pageUrl };
        }
        return { ok: false, items: [], error: body?.error ?? 'Grab failed' };
      } catch (err) {
        const offline = err instanceof Error && err.message === 'BACKEND_OFFLINE';
        return {
          ok: false,
          items: [],
          offline,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    case 'VORTEX_GRAB_CURRENT_TAB': {
      // One-click "grab the page I am looking at" from the popup: resolve the
      // active tab, make sure the scanners are injected, and hand the popup
      // everything it needs (items + pageUrl) without a second round-trip.
      let tab = null;
      let tabId;
      try {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        tab = active ?? null;
        tabId = active?.id;
      } catch {
        tab = null;
      }
      if (typeof tabId !== 'number') return { ok: false, error: 'No active tab' };

      const pageUrl = tab?.url ?? null;
      if (!pageUrl || !/^https?:/i.test(pageUrl)) {
        return { ok: false, error: 'This tab cannot be grabbed (only http/https pages)' };
      }

      try {
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: false },
          files: ['content.js'],
        });
      } catch {
        /* restricted page (chrome://, web store) - ignore */
      }
      try {
        await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ['frame-detector.js'],
        });
      } catch {
        /* ignore */
      }

      await hydrateTabMedia();
      const map = tabMedia.get(tabId);
      const items = map ? Array.from(map.values()) : [];
      return { ok: true, items, pageUrl };
    }

    case 'VORTEX_FRAME_VIDEO_FOUND': {
      const tabId = sender.tab?.id;
      if (typeof tabId !== 'number') return { ok: false };

      await hydrateTabMedia();
      const senderTabUrl = sender.tab?.url ?? null;
      const frameUrl = typeof msg.pageUrl === 'string' ? msg.pageUrl : '';
      const src = typeof msg.src === 'string' ? msg.src : '';
      const isBlob = msg.isBlob === true;

      // Case 1: a real http(s) media URL inside the frame/player.
      if (/^https?:\/\//i.test(src)) {
        const kind = /\.(m3u8|mpd)(\?|$)/i.test(src) ? 'hls' : 'video';
        recordMedia(tabId, {
          url: src,
          kind,
          titleHint: titleHintFromUrl(src),
          contentLength: null,
          detectedAt: Date.now(),
          tabUrl: senderTabUrl || frameUrl || src,
          frameUrl,
          referer: frameUrl || senderTabUrl || null,
        });
        return { ok: true };
      }

      // Case 2: MSE player (blob:) inside a cross-origin iframe. We cannot
      // download a blob URL, so record the embed PAGE itself - but only when
      // no real hls/video stream was already captured for that same frame.
      if (isBlob && /^https?:\/\//i.test(frameUrl) && frameUrl !== senderTabUrl) {
        const map = getTabMap(tabId);
        const alreadyHasStream = Array.from(map.values()).some(
          (entry) =>
            (entry.kind === 'hls' || entry.kind === 'video') &&
            (entry.frameUrl === frameUrl || entry.url === frameUrl)
        );
        if (alreadyHasStream) return { ok: true };

        let host = frameUrl;
        try {
          host = new URL(frameUrl).hostname;
        } catch {
          host = frameUrl;
        }
        recordMedia(tabId, {
          url: frameUrl,
          kind: 'embed',
          titleHint: 'Embedded Player (' + host + ')',
          contentLength: null,
          detectedAt: Date.now(),
          tabUrl: senderTabUrl || frameUrl,
          frameUrl,
          referer: senderTabUrl || frameUrl,
        });
        return { ok: true };
      }

      const map = getTabMap(tabId);
      const items = map ? Array.from(map.values()) : [];
      try {
        await chrome.tabs.sendMessage(tabId, { type: 'VORTEX_MEDIA_DETECTED', items });
      } catch {
        /* top frame may not have content.js yet */
      }
      return { ok: true };
    }

    default:
      return { ok: false, error: 'Unknown message type: ' + String(msg?.type) };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then(sendResponse)
    .catch((err) =>
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) })
    );
  return true; // MUST be synchronous
});

// ---------------------------------------------------------------------------
// WebSocket status tracking (health of the local backend)
// ---------------------------------------------------------------------------

let backendOnline = null;
let backendStage = null;
let wsReconnectTimer = null;

async function connectStatusSocket() {
  const settings = await getSettings();
  const base = (settings.backendUrl || DEFAULT_SETTINGS.backendUrl).replace(/^http/, 'ws');
  let socket;
  try {
    socket = new WebSocket(`${base}/ws`);
  } catch {
    scheduleReconnect();
    return;
  }

  const failTimer = setTimeout(() => {
    backendOnline = false;
    try {
      socket.close();
    } catch {
      /* ignore */
    }
    scheduleReconnect();
  }, 4000);

  socket.addEventListener('open', () => {
    clearTimeout(failTimer);
    backendOnline = true;
  });

  socket.addEventListener('message', (event) => {
    try {
      const data = JSON.parse(String(event.data));
      if (data?.type === 'connected') {
        backendOnline = true;
        if (typeof data.stage === 'number') backendStage = data.stage;
      }
    } catch {
      /* malformed frames */
    }
  });

  socket.addEventListener('close', () => {
    clearTimeout(failTimer);
    backendOnline = false;
    scheduleReconnect();
  });

  socket.addEventListener('error', () => {
    clearTimeout(failTimer);
    backendOnline = false;
  });
}

// ---------------------------------------------------------------------------
// Stage 10: background prefetch
// Content scripts announce interesting pages; we silently POST /api/grab with
// prefetch:true so the backend's grab cache is warm before the user clicks.
// Deduplicated per tab + URL for 90s.
// ---------------------------------------------------------------------------

const PREFETCH_TTL_MS = 90 * 1000;
const prefetchKeys = new Map(); // `${tabId}|${url}` -> expiresAt

const PREFETCH_URL_RE =
  /(?:youtube\.com\/watch|youtube\.com\/shorts\/|youtu\.be\/|instagram\.com\/reel\/|facebook\.com\/(?:watch|reel|video)|tiktok\.com\/@|vimeo\.com\/\d|twitch\.tv\/videos|x\.com\/[^/]+\/status\/)/i;

function isPrefetchableUrl(rawUrl) {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return false;
  return PREFETCH_URL_RE.test(rawUrl);
}

function prefetchPage(msg, sender) {
  void (async () => {
    try {
      const url = typeof msg?.url === 'string' ? msg.url : '';
      const tabId = sender?.tab?.id ?? msg?.tabId;
      if (!isPrefetchableUrl(url)) return;

      await hydrateBypassUrls();
      const healthy = await backendHealthyFast();
      if (!healthy) return;

      const key = `${tabId}|${url}`;
      const now = Date.now();
      for (const [k, exp] of Array.from(prefetchKeys.entries())) {
        if (exp < now) prefetchKeys.delete(k);
      }
      const existing = prefetchKeys.get(key);
      if (existing && existing > now) return; // already prefetched recently
      prefetchKeys.set(key, now + PREFETCH_TTL_MS);

      // Trim the map so it cannot grow unbounded.
      if (prefetchKeys.size > 500) {
        for (const k of prefetchKeys.keys()) {
          prefetchKeys.delete(k);
          if (prefetchKeys.size <= 400) break;
        }
      }

      const settings = await getSettings();
      const base = (settings.backendUrl || DEFAULT_SETTINGS.backendUrl).replace(/\/+$/, '');
      await ensureFreshCookieSync();
      await fetch(`${base}/api/grab`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(GRAB_TIMEOUT_MS),
        body: JSON.stringify({ url, prefetch: true }),
      }).catch(() => null);
    } catch {
      /* prefetch is best-effort */
    }
  })();
}

function scheduleReconnect() {
  if (wsReconnectTimer) return;
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    void connectStatusSocket();
  }, 5000);
}

void hydrateTabMedia().then(() => connectStatusSocket());
// MV3 service workers are killed constantly - rehydrate the warm flags so an
// early download never sees a stale intercept setting.
void hydrateInterceptSetting();
void refreshCaches();
// Boot heartbeat: the desktop app shows "Extension Linked" the moment the SW
// wakes up (and the badge alarm keeps it fresh every 30s).
void pingBackendExtension();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'VORTEX_WS_STATUS') return false;
  sendResponse({ ok: true, online: backendOnline, stage: backendStage });
  return false;
});
