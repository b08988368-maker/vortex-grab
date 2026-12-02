// VortexGrab toolbar popup - talks to the backend only via background.js.
// Trusted-Types safe: every dynamic node is built with createElement /
// textContent / appendChild / replaceChildren. This file contains ZERO
// HTML-string assignment, so it can never be blocked by a page or extension
// context enforcing require-trusted-types-for 'script'.

const send = (msg) => new Promise((resolve) => {
  try {
    chrome.runtime.sendMessage(msg, (res) => {
      void chrome.runtime.lastError;
      resolve(res ?? { ok: false, error: 'no response' });
    });
  } catch (err) {
    resolve({ ok: false, error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// DOM refs
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

const statusPill = $('statusPill');
const statusText = $('statusText');
const urlInput = $('urlInput');
const grabTabBtn = $('grabTabBtn');
const activePageLabel = $('activePageLabel');
const activeTitleLabel = $('activeTitleLabel');
const grabBtn = $('grabBtn');
const pasteResult = $('pasteResult');
const tabMediaList = $('tabMediaList');
const tabCount = $('tabCount');
const downloadsList = $('downloadsList');
const dlCount = $('dlCount');
const toggleFloating = $('toggleFloating');
const toggleTorrents = $('toggleTorrents');
const toggleIntercept = $('toggleIntercept');
const resetPillBtn = $('resetPill');

/** Pure-DOM factory: create a node, optionally with a class and text. */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/** SVG factory for the inline grab-arrow icon. */
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) { for (const key of Object.keys(attrs)) node.setAttribute(key, attrs[key]); }
  if (!node.getAttribute('xmlns')) node.setAttribute('xmlns', SVG_NS);
  return node;
}

/** "Grab Page" button content: SVG icon + label as real nodes. */
function paintGrabTabLabel() {
  if (!grabTabBtn) return;
  const icon = svgEl('svg', {
    width: '11', height: '11', viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true',
  });
  icon.appendChild(svgEl('path', {
    d: 'M12 3v11m0 0 4.5-4.5M12 14l-4.5-4.5',
    stroke: 'currentColor', 'stroke-width': '2.6',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  }));
  icon.appendChild(svgEl('path', {
    d: 'M5 19h14',
    stroke: 'currentColor', 'stroke-width': '2.6', 'stroke-linecap': 'round',
  }));
  grabTabBtn.replaceChildren();
  grabTabBtn.appendChild(icon);
  grabTabBtn.appendChild(el('span', null, 'Grab Page'));
}

/** "Loading..." row with CSS spinner; clears previous contents. */
function renderLoadingInto(host) {
  if (!host) return;
  host.replaceChildren();
  const wrap = el('div', 'loading');
  wrap.appendChild(el('span', 'spinner'));
  wrap.appendChild(el('span', null, 'Fetching formats...'));
  host.appendChild(wrap);
  host.classList.add('show');
}

/** Visible grab failure box (message + optional detail line). */
function showGrabError(message, detail) {
  if (!pasteResult) return;
  pasteResult.replaceChildren();
  const box = el('div', 'grab-error');
  box.appendChild(el('div', 'grab-error-msg', message));
  if (detail) box.appendChild(el('div', 'grab-error-detail', detail));
  pasteResult.appendChild(box);
  pasteResult.classList.add('show');
}

// Small transient toast pinned to the bottom of the popup.
let toastTimer = null;
function showToast(message, kind) {
  const node = document.getElementById('toast');
  if (!node) return;
  node.textContent = message;
  node.className = 'toast toast-' + (kind === 'error' ? 'error' : kind === 'warn' ? 'warn' : 'ok') + ' show';
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.className = 'toast'; }, 2600);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0) return null;
  return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
}

function setStatus(online) {
  if (statusPill) statusPill.className = `status ${online ? 'status-online' : 'status-offline'}`;
  if (statusText) statusText.textContent = online ? 'Ready' : 'Offline';
}

async function checkHealth() {
  const res = await send({ type: 'VORTEX_HEALTH' });
  setStatus(res?.online === true);
  return res?.online === true;
}

// Resolve the active tab ONCE so media lookups carry a real tabId.
let activeTabId = null;
let activeTabUrl = null;
let activeTabTitle = null;

async function resolveActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab?.id ?? null;
    activeTabUrl = tab?.url ?? null;
    activeTabTitle = tab?.title ?? null;
  } catch {
    activeTabId = null;
    activeTabUrl = null;
    activeTabTitle = null;
  }
  // Populate the Current Page Quick-Grab Bar: domain + page title.
  let host = 'no active tab';
  try {
    host = activeTabUrl && /^https?:/i.test(activeTabUrl) ? new URL(activeTabUrl).hostname : 'no active tab';
  } catch {
    host = activeTabUrl ? activeTabUrl.slice(0, 60) : 'no active tab';
  }
  if (activePageLabel) {
    activePageLabel.textContent = host;
    activePageLabel.title = activeTabUrl ?? '';
  }
  if (activeTitleLabel) {
    activeTitleLabel.textContent = activeTabTitle && activeTabTitle !== host ? activeTabTitle : ' ';
    activeTitleLabel.title = activeTabTitle ?? '';
  }
}

async function resolveActiveTabId() {
  const res = await send({ type: 'VORTEX_GET_TAB_MEDIA' }); // background falls back to active tab
  if (res?.ok) {
    // We re-query to discover the tabId the background picked for us.
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      activeTabId = tabs?.[0]?.id ?? null;
    } catch {
      activeTabId = null;
    }
  }
  return activeTabId;
}

/** True for sites the backend/yt-dlp handles natively as "platform" pages. */
function isKnownPlatformUrl(rawUrl) {
  const u = String(rawUrl || '');
  return (
    /youtube\.com\/(watch|shorts)/i.test(u) ||
    /youtu\.be\//i.test(u) ||
    /tiktok\.com\//i.test(u) ||
    /instagram\.com\/(reel|p)\//i.test(u) ||
    /(twitter|x)\.com\/.+\/status\//i.test(u) ||
    /vimeo\.com\/\d/i.test(u) ||
    /twitch\.tv\//i.test(u) ||
    /facebook\.com\/(watch|reel)/i.test(u) ||
    /reddit\.com\/r\/.+\/comments\//i.test(u) ||
    /dailymotion\.com\/video\//i.test(u)
  );
}

/** First sniffed hls/video/embed stream that is a real network URL. */
async function sniffedStreamFallback() {
  try {
    const res = await send({ type: 'VORTEX_GET_TAB_MEDIA' });
    const items = Array.isArray(res?.items) ? res.items : [];
    return (
      items.find(
        (s) =>
          s &&
          s.url &&
          /^(hls|video|embed)$/i.test(String(s.kind || '')) &&
          !/^(blob:|data:)/i.test(s.url)
      ) ?? null
    );
  } catch {
    return null;
  }
}

// One-click: grab whatever page the user is currently viewing.
async function grabActiveTab() {
  if (!grabTabBtn) return;
  const target = activeTabUrl;
  if (!target || !/^https?:/i.test(target)) {
    showGrabError('This tab cannot be grabbed', 'Only normal http/https pages can be grabbed.');
    return;
  }

  grabTabBtn.disabled = true;
  grabTabBtn.textContent = 'Grabbing...';
  renderLoadingInto(pasteResult);

  // Non-platform pages (SPA shells with an <iframe> player, e.g.
  // aistudio.google.com) usually yield no formats from yt-dlp. Prefer a
  // sniffed HLS/video/embed stream captured by the content script.
  if (!isKnownPlatformUrl(target)) {
    const sniffed = await sniffedStreamFallback();
    if (sniffed) {
      const res = await send({
        type: 'VORTEX_GRAB_URL',
        url: sniffed.url,
        referer: sniffed.referer || sniffed.tabUrl || target,
        userAgent: sniffed.userAgent || undefined,
      });
      if (res?.ok && res.result) {
        grabTabBtn.disabled = false;
        paintGrabTabLabel();
        renderQualities(res.result);
        showToast('Formats extracted ✓', 'ok');
        return;
      }
    }
  }

  // Always grab the PAGE url with itself as the referer - the backend then
  // picks the right extractor (yt-dlp / HLS / direct) for it.
  const res = await send({
    type: 'VORTEX_GRAB_URL',
    url: target,
    referer: target,
  });

  grabTabBtn.disabled = false;
  paintGrabTabLabel();

  if (res?.ok && res.result) {
    renderQualities(res.result);
    showToast('Formats extracted ✓', 'ok');
    return;
  }

  // Final fallback: the page grab failed (422 HTML/auth wall on an SPA shell).
  // Retry with a sniffed stream captured behind the iframe.
  const fallback = await sniffedStreamFallback();
  if (fallback) {
    const retry = await send({
      type: 'VORTEX_GRAB_URL',
      url: fallback.url,
      referer: fallback.referer || fallback.tabUrl || target,
      userAgent: fallback.userAgent || undefined,
    });
    if (retry?.ok && retry.result) {
      renderQualities(retry.result);
      showToast('Formats extracted ✓', 'ok');
      return;
    }
  }

  if (res?.offline) {
    showGrabError('VortexGrab backend is offline', 'Launch the desktop app first, then retry.');
  } else {
    showGrabError(res?.error ?? 'Grab failed', target);
  }
}

if (grabTabBtn) grabTabBtn.addEventListener('click', () => void grabActiveTab());

// ---------------------------------------------------------------------------
// Quality list
// ---------------------------------------------------------------------------

function qualityBadge(q) {
  if (q.kind === 'audio_only') return q.ext === 'mp3' ? 'MP3' : q.ext.toUpperCase();
  if (q.kind === 'torrent') return 'TORRENT';
  if (q.kind === 'direct') return (q.ext || 'FILE').toUpperCase();
  if (q.height) return `${q.height}p${q.fps && q.fps >= 50 ? q.fps : ''}`;
  return 'BEST';
}

function renderQualities(result) {
  if (!pasteResult) return;
  pasteResult.replaceChildren();
  const qualities = Array.isArray(result.qualities) ? result.qualities : [];

  if (qualities.length === 0) {
    pasteResult.appendChild(el('div', 'empty', 'No downloadable formats found'));
  } else {
    qualities.forEach((q, idx) => {
      const meta = [
        q.ext ? q.ext.toUpperCase() : null,
        q.vcodec,
        formatBytes(q.filesize),
      ].filter(Boolean).join(' · ');

      const row = el('div', 'qrow');
      row.appendChild(el('span', 'qbadge', qualityBadge(q)));
      const info = el('span', 'qinfo');
      info.appendChild(el('div', 'qname', q.label ?? 'Quality'));
      info.appendChild(el('div', 'qmeta', meta || '—'));
      row.appendChild(info);

      const getBtn = el('button', 'btn-xs', 'Get');
      getBtn.type = 'button';
      getBtn.setAttribute('data-idx', String(idx));
      getBtn.addEventListener('click', () => {
        const picked = (result.qualities ?? [])[idx];
        if (!picked) return;
        getBtn.textContent = '...';
        getBtn.disabled = true;
        void startDownload(result, picked, getBtn);
      });
      row.appendChild(getBtn);
      pasteResult.appendChild(row);
    });
  }
  pasteResult.classList.add('show');
}

async function startDownload(result, q, btn) {
  // Always-confirm flow: every quality click routes through /api/intercept so
  // the Electron Confirm window opens (IDM-style) instead of downloading blind.
  const res = await send({
    type: 'VORTEX_INTERCEPT_DOWNLOAD',
    payload: {
      url: result.url,
      directUrl: q.directUrl ?? null,
      title: result.title,
      filename: result.title,
      fileSize: q.filesizeBytes ?? q.filesize ?? null,
      thumbnail: result.thumbnail ?? null,
      kind: result.kind,
      qualityId: q.id,
      qualityLabel: q.label,
      ext: q.ext,
      qualities: result.qualities ?? null,
      headers: result.headers ?? null,
      source: 'browser',
    },
  });
  if (res.ok) {
    btn.textContent = '✓';
    showToast(res.prompted ? 'Confirm in VortexGrab window ✓' : 'Sent to VortexGrab ✓', 'ok');
    void refreshDownloads();
  } else {
    btn.textContent = 'Get';
    btn.disabled = false;
    const detail = res.offline ? 'VortexGrab is offline' : (res.error ?? 'Failed');
    showToast(detail, 'error');
    const errBox = el('div', 'empty', detail);
    errBox.style.color = '#FCA5A5';
    if (pasteResult) pasteResult.appendChild(errBox);
  }
}

// ---------------------------------------------------------------------------
// Manual URL grab
// ---------------------------------------------------------------------------

async function grabUrl() {
  if (!urlInput) return;
  const url = urlInput.value.trim();
  if (!url) { urlInput.focus(); return; }

  if (grabBtn) { grabBtn.disabled = true; grabBtn.textContent = 'Grabbing...'; }
  renderLoadingInto(pasteResult);

  const res = await send({ type: 'VORTEX_GRAB_URL', url });

  if (grabBtn) { grabBtn.disabled = false; grabBtn.textContent = 'Grab'; }

  if (res.ok) {
    renderQualities(res.result);
  } else if (res.offline) {
    showGrabError('VortexGrab backend is offline', 'Launch the desktop app first, then retry.');
  } else {
    showGrabError(res.error ?? 'Grab failed', res.detail);
  }
}

if (grabBtn) grabBtn.addEventListener('click', () => void grabUrl());
if (urlInput) {
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void grabUrl();
  });
}

// ---------------------------------------------------------------------------
// This Tab
// ---------------------------------------------------------------------------

// Map extension sniff kinds to valid backend createDownloadSchema enums.
const backendKindOf = (kind) =>
  kind === 'hls' ? 'hls_stream'
    : kind === 'torrent' ? 'torrent_file'
    : kind === 'embed' ? 'video_platform'
    : 'direct_file';

const tagOf = (kind) => {
  if (kind === 'hls') return ['tag-hls', 'HLS'];
  if (kind === 'torrent') return ['tag-torrent', 'TORRENT'];
  if (kind === 'embed') return ['tag-embed', 'EMBED'];
  return ['tag-video', 'MP4'];
};

function renderTabMedia(items) {
  if (!tabMediaList) return;
  if (tabCount) tabCount.textContent = String(items.length);

  tabMediaList.replaceChildren();

  if (!items.length) {
    tabMediaList.appendChild(
      el('div', 'empty', 'No media detected on this tab. Click Force Grab to retry.')
    );
    return;
  }

  items.forEach((item, idx) => {
    const [tagClass, tagLabel] = tagOf(item.kind);
    const subtitle = (item.url || item.tabUrl || '') +
      (item.contentLength > 0 ? ' · ' + formatBytes(item.contentLength) : '');

    const row = el('div', 'item');
    const txt = el('div', 'item-txt');
    txt.appendChild(el('div', 'item-title', item.titleHint || item.title || item.url));
    txt.appendChild(el('div', 'item-sub', subtitle));
    const tags = el('div', 'item-tags');
    tags.appendChild(el('span', 'tag ' + tagClass, tagLabel));
    txt.appendChild(tags);
    row.appendChild(txt);

    const actions = el('div', 'item-actions');
    const formatsBtn = el('button', 'btn-xs', 'Formats');
    formatsBtn.type = 'button';
    formatsBtn.title = 'Extract every quality for this stream';
    formatsBtn.setAttribute('data-act', 'grab');
    formatsBtn.setAttribute('data-idx', String(idx));
    formatsBtn.addEventListener('click', () => {
      formatsBtn.textContent = '...';
      formatsBtn.disabled = true;
      // Extract qualities through the grab API, replaying the captured
      // referer/user-agent so protected streams never 403.
      void send({
        type: 'VORTEX_GRAB_URL',
        url: item.url,
        referer: item.referer || item.tabUrl || undefined,
        userAgent: item.userAgent || undefined,
      }).then((res) => {
        formatsBtn.textContent = 'Formats';
        formatsBtn.disabled = false;
        if (res?.ok && res.result) {
          renderQualities(res.result);
          showToast('Formats extracted ✓', 'ok');
        } else if (res?.offline) {
          showGrabError('VortexGrab backend is offline', 'Launch the desktop app first, then retry.');
        } else {
          showGrabError(res?.error ?? 'Could not extract formats', item.url);
        }
      });
    });
    actions.appendChild(formatsBtn);

    const getBtn = el('button', 'btn-xs btn-primary', 'Get');
    getBtn.type = 'button';
    getBtn.title = 'Download immediately';
    getBtn.setAttribute('data-act', 'dl');
    getBtn.setAttribute('data-idx', String(idx));
    getBtn.addEventListener('click', () => {
      getBtn.textContent = '...';
      getBtn.disabled = true;
      const backendKind = backendKindOf(item.kind);
      // Always-confirm flow: route through /api/intercept so the Confirm
      // window opens. Infer a sensible ext for direct videos from the URL.
      let ext;
      if (item.kind === 'hls') ext = 'mp4';
      else if (item.kind === 'torrent') ext = 'torrent';
      else if (item.kind === 'video') {
        const m = /\.([a-z0-9]{1,5})(?:[?#]|$)/i.exec(item.url || '');
        ext = m && /^(mp4|webm|mkv|mov)$/i.test(m[1]) ? m[1].toLowerCase() : 'mp4';
      }
      const headers = {
        ...(item.referer ? { referer: item.referer } : item.tabUrl ? { referer: item.tabUrl } : {}),
        ...(item.userAgent ? { userAgent: item.userAgent } : {}),
      };
      void send({
        type: 'VORTEX_INTERCEPT_DOWNLOAD',
        payload: {
          url: item.url,
          title: item.titleHint || item.title || undefined,
          filename: item.titleHint || item.title || undefined,
          fileSize: item.contentLength > 0 ? item.contentLength : null,
          kind: backendKind,
          ...(ext ? { ext } : {}),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          source: 'browser',
        },
      }).then((res) => {
        if (res.ok) {
          getBtn.textContent = '✓';
          showToast(res.prompted ? 'Confirm in VortexGrab window ✓' : 'Sent to VortexGrab ✓', 'ok');
          void refreshDownloads();
        } else {
          getBtn.textContent = 'Get';
          getBtn.disabled = false;
          const errBox = el('div', 'empty',
            res.offline ? 'VortexGrab is offline' : (res.error ?? 'Failed'));
          errBox.style.color = '#FCA5A5';
          tabMediaList.appendChild(errBox);
        }
      });
    });
    actions.appendChild(getBtn);
    row.appendChild(actions);
    tabMediaList.appendChild(row);
  });
}

async function refreshTabMedia() {
  const res = await send({ type: 'VORTEX_GET_TAB_MEDIA' });
  renderTabMedia(res.ok ? (res.items ?? []) : []);
}

const forceGrabBtn = $('forceGrab');
if (forceGrabBtn) {
  forceGrabBtn.addEventListener('click', () => {
    forceGrabBtn.textContent = 'Scanning...';
    forceGrabBtn.disabled = true;
    void send({ type: 'VORTEX_FORCE_GRAB_TAB' }).then((res) => {
      forceGrabBtn.textContent = 'Force Scan & Grab Tab';
      forceGrabBtn.disabled = false;
      if (res.ok) {
        renderTabMedia(res.items ?? []);
        if (res.result) {
          renderQualities(res.result);
          showToast('Formats extracted ✓', 'ok');
        } else if (!(res.items ?? []).length) {
          showGrabError('Force grab found nothing', 'No media sniffed and no video element on this page.');
        }
      } else {
        showGrabError(res.offline ? 'VortexGrab backend is offline' : (res.error ?? 'Force grab failed'));
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

function statusLabel(item) {
  switch (item.status) {
    case 'downloading': return 'Downloading';
    case 'queued': return 'Queued';
    case 'paused': return 'Paused';
    case 'completed': return 'Done';
    case 'error': return 'Error';
    case 'merging': return 'Merging';
    case 'seeding': return 'Seeding';
    default: return item.status || 'Unknown';
  }
}

function paintProgress(host, fillClass, pct) {
  const bar = el('div', 'progress');
  const fill = el('span', fillClass);
  fill.style.width = `${pct}%`;
  bar.appendChild(fill);
  host.appendChild(bar);
}

function paintActiveStrip(items) {
  const strip = document.getElementById('activeStrip');
  if (!strip) return;
  // Compact Active Downloads strip above the list.
  const active = items.filter((it) =>
    it.status === 'downloading' || it.status === 'merging' ||
    it.status === 'fetching_meta' || it.status === 'queued'
  );
  strip.replaceChildren();
  if (!active.length) {
    strip.hidden = true;
    return;
  }
  const totalDl = active.reduce(
    (sum, it) => sum + (it.speedBytesPerSec ?? it.speedBps ?? it.speed ?? 0), 0
  );
  const top = active.slice().sort((a, b) => (b.progress ?? 0) - (a.progress ?? 0))[0];
  const pct = Math.max(0, Math.min(100, Math.round(top.progress ?? 0)));
  strip.hidden = false;

  const topRow = el('div', 'strip-top');
  topRow.appendChild(el('span', 'strip-count', `${active.length} active`));
  topRow.appendChild(el('span', 'strip-speed', formatSpeed(totalDl) ?? ''));
  strip.appendChild(topRow);
  strip.appendChild(el('div', 'strip-title', top ? (top.title || top.url) : ''));
  paintProgress(strip, 'progress-fill amg-stripes', pct);
}

function renderDownloads(items) {
  if (!downloadsList) return;
  if (dlCount) dlCount.textContent = String(items.length);
  paintActiveStrip(items);

  downloadsList.replaceChildren();

  if (!items.length) {
    downloadsList.appendChild(el('div', 'empty', 'No downloads yet'));
    return;
  }

  items.slice(0, 8).forEach((item) => {
    const pct = Math.max(0, Math.min(100, Math.round(item.progress ?? 0)));
    const speed = formatSpeed(item.speedBytesPerSec ?? item.speedBps ?? item.speed);
    const bits = [statusLabel(item)];
    if (item.status === 'downloading' && speed) bits.push(speed);
    if (item.totalBytes) bits.push(formatBytes(item.totalBytes));

    // Inline Pause / Resume for anything not finished yet.
    const isActive = item.status === 'downloading' || item.status === 'queued' ||
      item.status === 'merging' || item.status === 'fetching_meta';
    const isPaused = item.status === 'paused';
    let actionBtn = null;
    if (isActive) {
      actionBtn = el('button', 'btn-xs', 'Pause');
      actionBtn.setAttribute('data-dl-act', 'pause');
    } else if (isPaused) {
      actionBtn = el('button', 'btn-xs btn-primary', 'Resume');
      actionBtn.setAttribute('data-dl-act', 'resume');
    }
    if (actionBtn) {
      actionBtn.type = 'button';
      actionBtn.setAttribute('data-dl-id', String(item.id ?? ''));
      actionBtn.addEventListener('click', () => {
        actionBtn.disabled = true;
        actionBtn.textContent = '...';
        void send({
          type: actionBtn.getAttribute('data-dl-act') === 'pause'
            ? 'VORTEX_PAUSE_DOWNLOAD' : 'VORTEX_RESUME_DOWNLOAD',
          id: actionBtn.getAttribute('data-dl-id'),
        }).then((res) => {
          if (!res?.ok) showToast(res?.error ?? 'Action failed', 'error');
          void refreshDownloads();
        });
      });
    }

    const row = el('div', 'item');
    const txt = el('div', 'item-txt');
    txt.appendChild(el('div', 'item-title', item.title || item.url));
    txt.appendChild(el('div', 'item-sub', bits.join(' · ')));
    paintProgress(txt, item.status === 'downloading' ? 'progress-fill amg-stripes' : 'progress-fill', pct);
    row.appendChild(txt);
    if (actionBtn) row.appendChild(actionBtn);
    downloadsList.appendChild(row);
  });
}

let downloadsTimer = null;

async function refreshDownloads() {
  const res = await send({ type: 'VORTEX_GET_DOWNLOADS' });
  renderDownloads(res.ok ? (res.items ?? []) : []);
}

// ---------------------------------------------------------------------------
// Settings toggles
// ---------------------------------------------------------------------------

async function loadSettings() {
  const res = await send({ type: 'VORTEX_GET_SETTINGS' });
  const s = res?.settings ?? {};
  // showFloatingButton defaults to false (the in-page pill is opt-in now),
  // so only a strict `=== true` counts as enabled.
  if (toggleFloating) toggleFloating.checked = s.showFloatingButton === true;
  if (toggleTorrents) toggleTorrents.checked = s.interceptTorrents !== false;
  if (toggleIntercept) toggleIntercept.checked = s.interceptDownloads !== false;
}

function bindToggle(node, key) {
  if (!node) return;
  node.addEventListener('change', async () => {
    await send({ type: 'VORTEX_SAVE_SETTINGS', settings: { [key]: node.checked } });
  });
}

bindToggle(toggleFloating, 'showFloatingButton');
bindToggle(toggleTorrents, 'interceptTorrents');
if (toggleIntercept) {
  toggleIntercept.addEventListener('change', async () => {
    const res = await send({ type: 'VORTEX_SET_INTERCEPT', enabled: toggleIntercept.checked });
    if (!res?.ok) {
      showToast(res?.error ?? 'Could not save', 'error');
      toggleIntercept.checked = !toggleIntercept.checked;
    } else {
      showToast(toggleIntercept.checked ? 'Auto-Intercept on' : 'Auto-Intercept off');
    }
  });
}
if (resetPillBtn) {
  resetPillBtn.addEventListener('click', async () => {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    // Persisted domain mute must be lifted first, otherwise the pill stays
    // hidden on every reload of this host.
    let host = null;
    try {
      host = active?.url ? new URL(active.url).hostname : null;
    } catch {
      host = null;
    }
    if (host) await send({ type: 'VORTEX_UNMUTE_HOST', host });
    if (!active?.id) {
      showToast('Pill restored on this site');
      window.close();
      return;
    }
    try {
      await chrome.tabs.sendMessage(active.id, { type: 'VORTEX_RESET_PILL' });
      showToast('Pill restored on this site');
    } catch {
      showToast('Reload the page to show the pill', 'warn');
    }
    window.close();
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  await checkHealth();
  await resolveActiveTab();
  await Promise.all([refreshTabMedia(), refreshDownloads(), loadSettings()]);
  downloadsTimer = setInterval(() => {
    void refreshDownloads();
    void checkHealth();
  }, 2000);
}

document.addEventListener('DOMContentLoaded', () => { void boot(); });
window.addEventListener('unload', () => { if (downloadsTimer) clearInterval(downloadsTimer); });
