// VortexGrab content script - Trusted-Types-safe Shadow DOM floating pill,
// quality card, SPA navigation watcher and magnet/.torrent interceptor.
//
// SECURITY: this script NEVER talks to the backend directly. Every backend
// call is routed through chrome.runtime.sendMessage (background.js owns all
// HTTP traffic to 127.0.0.1).
//
// TRUSTED TYPES: YouTube (and other sites) enforce
// require-trusted-types-for script, which makes HTML-string assignment
// throw and would leave .vx-card as an empty black box. This file
// therefore contains ZERO HTML-string assignment (no markup parsers used) -
// the entire UI is built with createElement / createElementNS / textContent /
// replaceChildren / appendChild.

(() => {
  'use strict';

  // -------------------------------------------------------------------------
  // Reload-safe single-instance bootstrap
  // -------------------------------------------------------------------------
  if (typeof window.__vortexGrabAlive === 'function' && window.__vortexGrabAlive()) return;
  if (typeof window.__vortexGrabCleanup === 'function') {
    try {
      window.__vortexGrabCleanup();
    } catch {
      /* stale instance could not tear itself down - continue anyway */
    }
  }
  window.__vortexGrabAlive = () => {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  };

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------
  let settings = { showFloatingButton: true, interceptTorrents: true, interceptDownloads: true };
  let mutedHosts = [];
  let pillDismissed = false;
  let sniffedItems = [];
  let grabCache = new Map(); // url -> { ok, result?, error?, offline? }
  let currentGrabUrl = null;
  let grabSeq = 0;
  let pillPosition = null; // { top, left } after the user drags the pill
  /** Element the pill is currently anchored to (avoids DOM scans on scroll). */
  let cachedAnchorEl = null;

  let host = null;
  let shadow = null;
  let pill = null;
  let card = null;
  let toast = null;
  let onRuntimeMessage = null;

  const trackedIntervals = new Set();
  const trackedTimeouts = new Set();
  const trackedListeners = []; // { target, type, fn, capture }
  let mutationObserverRef = null;

  function addTrackedListener(target, type, fn, capture) {
    target.addEventListener(type, fn, capture);
    trackedListeners.push({ target, type, fn, capture });
  }

  function addTrackedInterval(fn, ms) {
    const id = setInterval(fn, ms);
    trackedIntervals.add(id);
    return id;
  }

  function addTrackedTimeout(fn, ms) {
    const id = setTimeout(() => {
      trackedTimeouts.delete(id);
      fn();
    }, ms);
    trackedTimeouts.add(id);
    return id;
  }

  // -------------------------------------------------------------------------
  // Full teardown - root node, observers, timers, listeners, alive flag
  // -------------------------------------------------------------------------
  window.__vortexGrabCleanup = () => {
    for (const id of trackedIntervals) {
      try {
        clearInterval(id);
      } catch {
        /* already cleared */
      }
    }
    trackedIntervals.clear();
    for (const id of trackedTimeouts) {
      try {
        clearTimeout(id);
      } catch {
        /* already cleared */
      }
    }
    trackedTimeouts.clear();
    for (const entry of trackedListeners) {
      try {
        entry.target.removeEventListener(entry.type, entry.fn, entry.capture);
      } catch {
        /* listener already detached */
      }
    }
    trackedListeners.length = 0;
    if (mutationObserverRef) {
      try {
        mutationObserverRef.disconnect();
      } catch {
        /* observer already gone */
      }
    }
    mutationObserverRef = null;
    try {
      document.removeEventListener('mousedown', onDocMouseDown, true);
    } catch {
      /* not attached */
    }
    try {
      if (onRuntimeMessage) chrome.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    } catch {
      /* extension context already invalidated */
    }
    try {
      if (host && typeof host.remove === 'function') host.remove();
    } catch {
      /* host already detached */
    }
    try {
      const stale = document.getElementById('vortex-grab-root');
      if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
    } catch {
      /* nothing left to remove */
    }
    host = null;
    shadow = null;
    pill = null;
    card = null;
    toast = null;
    try {
      window.__vortexGrabCleanup = null;
      window.__vortexGrabAlive = null;
    } catch {
      /* window is going away */
    }
  };

  // -------------------------------------------------------------------------
  // Messaging helper - guards against an invalidated extension context
  // -------------------------------------------------------------------------
  const send = (msg) => new Promise((resolve) => {
    if (!chrome.runtime?.id) {
      resolve({
        ok: false,
        error: 'Extension reloaded — please refresh the page or retry.',
        invalidated: true,
      });
      return;
    }
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        void chrome.runtime.lastError; // consume so the console stays clean
        resolve(res ?? { ok: false, error: 'No response from VortexGrab' });
      });
    } catch (err) {
      resolve({ ok: false, error: String(err) });
    }
  });

  // Pure-DOM helpers (replaces the old HTML-string building entirely).
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) node.setAttribute(key, attrs[key]);
    }
    if (!node.getAttribute('xmlns')) node.setAttribute('xmlns', SVG_NS);
    return node;
  }

  /** AMG crimson download-arrow mark shared by the pill and the card header. */
  function logoMark(size, stroke) {
    const span = el('span', 'vx-logo');
    span.style.width = size + 'px';
    span.style.height = size + 'px';
    const svg = svgEl('svg', {
      viewBox: '0 0 24 24',
      fill: 'none',
      width: String(Math.max(10, Math.round(size * 0.6))),
      height: String(Math.max(10, Math.round(size * 0.6))),
    });
    svg.appendChild(svgEl('path', {
      d: 'M12 3v11m0 0 4.5-4.5M12 14l-4.5-4.5',
      stroke,
      'stroke-width': '2.6',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }));
    svg.appendChild(svgEl('path', {
      d: 'M5 19h14',
      stroke,
      'stroke-width': '2.6',
      'stroke-linecap': 'round',
    }));
    span.appendChild(svg);
    return span;
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '—';
    const units = ['B', 'KB', 'MB', 'GB'];
    let v = bytes;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
  }

  function formatDuration(seconds) {
    if (!seconds || seconds <= 0) return null;
    const total = Math.round(seconds);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function extractorTag(kind, extractor) {
    if (kind === 'hls') return 'HLS';
    if (kind === 'direct_file') return 'MP4';
    if (kind === 'torrent_magnet' || kind === 'torrent_file') return 'TORRENT';
    return String(extractor ?? 'web').toUpperCase().slice(0, 10);
  }

  function qualityBadge(q) {
    if (q.kind === 'audio_only') return q.ext === 'mp3' ? 'MP3' : String(q.ext ?? 'AUDIO').toUpperCase();
    if (q.kind === 'torrent') return 'TORRENT';
    if (q.kind === 'direct') return String(q.ext || 'FILE').toUpperCase();
    if (q.height) return q.height + 'p' + (q.fps && q.fps >= 50 ? String(Math.round(q.fps)) : '');
    return 'BEST';
  }

  // ---------------------------------------------------------------------------
  // Shadow DOM host + styles
  // ---------------------------------------------------------------------------

  host = document.createElement('div');
  host.id = 'vortex-grab-root';
  host.style.cssText = 'all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;';
  shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `

    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; }

    /* Matte AMG Magno palette: carbon #0D0E11 / surface #14161A / crimson #EF233C */
    .vx-pill {
      position: fixed;
      pointer-events: auto;
      display: flex; align-items: center; gap: 6px;
      height: 26px;
      padding: 0 7px 0 5px;
      border-radius: 7px;
      background: #0D0E11;
      border: 1px solid rgba(255,255,255,0.10);
      box-shadow: 0 6px 20px rgba(0,0,0,0.55);
      color: #FAFAFA; font-size: 11.5px; font-weight: 650; letter-spacing: .2px;
      cursor: pointer; user-select: none;
      transition: border-color .15s ease, opacity .18s ease, transform .12s ease, box-shadow .18s ease;
      z-index: 2147483646;
    }
    .vx-pill:hover {
      border-color: rgba(239,35,60,0.45);
      box-shadow: 0 6px 22px rgba(0,0,0,0.55), 0 0 14px -4px rgba(239,35,60,0.55);
    }
    .vx-pill:active { transform: scale(.97); }
    .vx-pill.vx-hidden { opacity: 0; pointer-events: none; transform: scale(.92); }
    .vx-pill.vx-dragging { opacity: .92; cursor: grabbing; }

    .vx-icon {
      width: 16px; height: 16px; border-radius: 5px; display: grid; place-items: center;
      background: #EF233C; flex: 0 0 auto;
      box-shadow: 0 0 10px -3px rgba(239,35,60,0.9);
    }
    .vx-icon svg { width: 10px; height: 10px; display: block; }
    .vx-count {
      min-width: 15px; height: 15px; padding: 0 4px; border-radius: 999px;
      background: rgba(239,35,60,0.16); color: #FF8A97; font-size: 10px;
      display: grid; place-items: center; font-weight: 800;
      border: 1px solid rgba(239,35,60,0.32);
    }
    .vx-pill-x {
      width: 14px; height: 14px; border: none; padding: 0; margin-left: 2px;
      display: grid; place-items: center; cursor: pointer;
      background: transparent; color: #5A5F69; font-size: 12px; line-height: 1;
      border-radius: 4px;
    }
    .vx-pill-x:hover { color: #FAFAFA; background: rgba(255,255,255,0.08); }

    .vx-card {
      position: fixed; pointer-events: auto;
      width: 380px; min-height: 150px; max-height: 480px;
      display: none; flex-direction: column;
      border-radius: 12px;
      background: #0D0E11;
      color: #F4F5F7;
      border: 1px solid rgba(255,255,255,0.12);
      border-top: 2px solid #EF233C;
      box-shadow: 0 24px 60px rgba(0,0,0,0.85);
      overflow: hidden; opacity: 1;
      z-index: 2147483647;
    }
    .vx-card.vx-open { display: flex !important; }
    @keyframes vx-in { from { opacity: 0; transform: translateY(6px) scale(.985); } to { opacity: 1; transform: none; } }

    .vx-head {
      display: flex; align-items: center; gap: 8px;
      padding: 11px 14px; border-bottom: 1px solid rgba(255,255,255,0.08);
      background: #14161A;
      flex: 0 0 auto;
    }
    .vx-logo {
      width: 20px; height: 20px; border-radius: 6px; background: #EF233C; flex: 0 0 auto;
      display: grid; place-items: center;
      box-shadow: 0 0 10px -3px rgba(239,35,60,0.95);
    }
    .vx-logo svg { width: 12px; height: 12px; }
    .vx-title { font-size: 12.5px; font-weight: 700; flex: 1 1 auto; color: #FAFAFA; letter-spacing: .1px; }
    .vx-head-act {
      flex: 0 0 auto; height: 22px; padding: 0 8px; border-radius: 6px; cursor: pointer;
      background: rgba(239,35,60,0.10); color: #FF8A97;
      border: 1px solid rgba(239,35,60,0.28);
      font-size: 10.5px; font-weight: 700; letter-spacing: .2px;
      transition: background .15s ease, color .15s ease, border-color .15s ease;
    }
    .vx-head-act:hover { background: rgba(239,35,60,0.20); color: #FAFAFA; border-color: rgba(239,35,60,0.5); }
    .vx-close {
      width: 22px; height: 22px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.08); cursor: pointer;
      background: #1A1D22; color: #9CA3AF; font-size: 14px; line-height: 1;
      display: grid; place-items: center;
    }
    .vx-close:hover { background: rgba(239,35,60,0.24); color: #FECACA; border-color: rgba(239,35,60,0.4); }

    .vx-body {
      flex: 1 1 auto; min-height: 90px; max-height: 390px;
      overflow-y: auto; padding: 12px 14px; color: #F4F5F7;
    }
    .vx-body::-webkit-scrollbar { width: 7px; }
    .vx-body::-webkit-scrollbar-thumb { background: rgba(148,163,184,0.26); border-radius: 8px; }
    .vx-body::-webkit-scrollbar-track { background: transparent; }

    .vx-tabs { display: flex; gap: 5px; padding: 9px 12px 0; flex-wrap: wrap; flex: 0 0 auto; }
    .vx-tab {
      padding: 4px 9px; border-radius: 6px; font-size: 10.5px; font-weight: 650; cursor: pointer;
      background: #1A1D22; color: #9CA3AF; border: 1px solid rgba(255,255,255,0.07);
      max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      transition: color .14s ease, border-color .14s ease, background .14s ease;
    }
    .vx-tab:hover { color: #FAFAFA; border-color: rgba(255,255,255,0.16); }
    .vx-tab.vx-active { background: rgba(239,35,60,0.14); color: #FF8A97; border-color: rgba(239,35,60,0.42); }

    .vx-media { display: flex; gap: 10px; margin-bottom: 11px; }
    .vx-thumb {
      width: 96px; height: 56px; border-radius: 7px; object-fit: cover; flex: 0 0 auto;
      background: rgba(148,163,184,0.12);
      border: 1px solid rgba(255,255,255,0.07);
    }
    .vx-meta { min-width: 0; display: flex; flex-direction: column; gap: 5px; justify-content: center; }
    .vx-name { font-size: 12px; font-weight: 650; line-height: 1.32; word-break: break-word; color: #F4F5F7; }
    .vx-sub { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .vx-pilltag {
      font-size: 9px; font-weight: 800; letter-spacing: .55px; padding: 2px 6px; border-radius: 4px;
      background: rgba(239,35,60,0.12); color: #FF8A97; border: 1px solid rgba(239,35,60,0.3);
    }
    .vx-dim { font-size: 10.5px; color: #9CA3AF; }

    .vx-q {
      display: flex; align-items: center; gap: 9px; padding: 7px 9px; border-radius: 7px;
      background: #14161A; margin-bottom: 6px;
      border: 1px solid rgba(255,255,255,0.08);
      transition: border-color .14s ease, background .14s ease;
    }
    .vx-q:hover { border-color: rgba(239,35,60,0.28); background: #16181D; }
    .vx-badge {
      min-width: 54px; text-align: center; padding: 3px 7px; border-radius: 5px;
      background: #1A1D22; border: 1px solid rgba(255,255,255,0.09);
      color: #F4F5F7; font-size: 10.5px; font-weight: 800; letter-spacing: .2px; flex: 0 0 auto;
    }
    .vx-qinfo { flex: 1 1 auto; min-width: 0; }
    .vx-qtop { font-size: 11.5px; font-weight: 600; color: #F4F5F7; }
    .vx-qbot { font-size: 10.5px; color: #9CA3AF; margin-top: 1px; }
    .vx-dl {
      flex: 0 0 auto; padding: 5px 11px; border-radius: 6px; border: 1px solid transparent; cursor: pointer;
      font-size: 11px; font-weight: 800; color: #0D0E11;
      background: #FAFAFA;
      transition: filter .15s ease, transform .1s ease, box-shadow .15s ease;
    }
    .vx-dl:hover { filter: brightness(1.1); box-shadow: 0 0 14px -4px rgba(239,35,60,0.6); }
    .vx-dl:active { transform: scale(.96); }
    .vx-dl.vx-queued { background: rgba(16,185,129,0.14); color: #34D399; cursor: default; border-color: rgba(16,185,129,0.32); box-shadow: none; }

    .vx-state { display: flex; flex-direction: column; align-items: center; gap: 9px; padding: 24px 10px; text-align: center; }
    .vx-spin {
      width: 24px; height: 24px; border-radius: 50%;
      border: 2.5px solid rgba(255,255,255,0.10); border-top-color: #EF233C;
      animation: vx-spin .75s linear infinite;
    }
    @keyframes vx-spin { to { transform: rotate(360deg); } }
    .vx-state-txt { font-size: 12px; color: #F4F5F7; font-weight: 650; }
    .vx-state-hint { font-size: 10.5px; color: #9CA3AF; max-width: 240px; line-height: 1.45; }
    .vx-retry {
      margin-top: 2px; padding: 6px 15px; border-radius: 6px; border: 1px solid transparent; cursor: pointer;
      font-size: 11.5px; font-weight: 800; color: #0D0E11;
      background: #FAFAFA;
      transition: filter .15s ease, transform .1s ease;
    }
    .vx-retry:hover { filter: brightness(1.1); }
    .vx-retry:active { transform: scale(.97); }
    .vx-err {
      display: block; padding: 8px 10px; border-radius: 6px; margin: 2px 0 9px;
      background: rgba(239,35,60,0.07); border: 1px solid rgba(239,35,60,0.24);
      color: #FCA5A5; font-size: 10.5px; font-family: ui-monospace, 'Cascadia Code', Menlo, monospace;
      white-space: pre-wrap; word-break: break-word; max-height: 110px; overflow-y: auto;
      text-align: left;
    }

    .vx-row2 { display: flex; gap: 7px; justify-content: center; flex-wrap: wrap; }
    .vx-retry-ghost {
      background: #1A1D22; color: #F4F5F7;
      border: 1px solid rgba(255,255,255,0.10);
    }
    .vx-retry-ghost:hover { border-color: rgba(239,35,60,0.4); }
    .vx-toast {
      position: fixed; right: 24px; bottom: 24px; pointer-events: none;
      padding: 10px 15px; border-radius: 9px; font-size: 12px; font-weight: 650;
      background: #0D0E11; color: #F4F5F7;
      border: 1px solid rgba(255,255,255,0.10);
      box-shadow: 0 12px 34px rgba(0,0,0,0.6);
      opacity: 0; transform: translateY(8px);
      transition: opacity .2s ease, transform .2s ease;
      z-index: 2147483647;
    }
    .vx-toast.vx-show { opacity: 1; transform: none; }
  `;
  shadow.appendChild(style);

  // Floating pill (pure DOM nodes - Trusted Types safe)
  pill = document.createElement('div');
  pill.className = 'vx-pill vx-hidden';
  pill.setAttribute('role', 'button');
  pill.setAttribute('tabindex', '0');
  pill.title = 'VortexGrab - click to grab, drag to move';
  pill.appendChild(logoMark(16, '#0D0E11'));
  const pillLabel = el('span', 'vx-label', 'Download Video');
  pill.appendChild(pillLabel);
  const pillCount = el('span', 'vx-count', '0');
  pillCount.style.display = 'none';
  pill.appendChild(pillCount);
  const pillDismiss = el('button', 'vx-pill-x', '×');
  pillDismiss.type = 'button';
  pillDismiss.setAttribute('data-vx', 'pill-dismiss');
  pillDismiss.title = 'Hide pill on this site';
  pill.appendChild(pillDismiss);
  shadow.appendChild(pill);

  // Quality pop-up card
  card = document.createElement('div');
  card.className = 'vx-card';
  shadow.appendChild(card);

  // Toast
  toast = document.createElement('div');
  toast.className = 'vx-toast';
  shadow.appendChild(toast);

  // The host is mounted LAZILY. With showFloatingButton=false (the default)
  // the page stays 100% untouched - no extra element, no shadow root in the
  // DOM tree. ensureMounted() runs the instant the pill must be shown (user
  // toggled it on, or the popup asked us to open the card for a URL).
  function ensureMounted() {
    if (!host || host.isConnected) return;
    try {
      document.documentElement.appendChild(host);
    } catch {
      /* documentElement momentarily unavailable */
    }
  }

  let toastTimer = null;
  function showToast(message) {
    toast.textContent = message;
    toast.classList.add('vx-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('vx-show'), 3500);
  }

  // ---------------------------------------------------------------------------
  // Video detection
  // ---------------------------------------------------------------------------

  const PLATFORM_PATTERNS = [
    /youtube\.com\/(watch|shorts)/i,
    /youtu\.be\//i,
    /tiktok\.com\/.*\/video\//i,
    /instagram\.com\/(reel|p)\//i,
    /(twitter|x)\.com\/.+\/status\//i,
    /vimeo\.com\/\d+/i,
    /twitch\.tv\//i,
    /facebook\.com\/(watch|reel)\//i,
    /reddit\.com\/r\/.+\/comments\//i,
    /dailymotion\.com\/video\//i,
  ];

  /**
   * <video> scan. Uses the native `video` selector only (<0.1ms even on huge
   * pages). The previous implementation walked root.querySelectorAll('*') to
   * discover open shadow roots, which turned every scroll/resize into a full
   * DOM traversal and made heavy sites lag. Shadow-DOM players are instead
   * covered by the content-script's `all_frames` injection plus the sniffer.
   */
  function collectVideos(root, out, depth) {
    if (!root || depth > 6) return out;
    let nodes = [];
    try {
      nodes = root.querySelectorAll('video');
    } catch {
      return out;
    }
    for (const v of nodes) out.push(v);
    return out;
  }

  /**
   * True when a <video> element is real, watchable media - not a decorative
   * silent loop, a background/hero clip or a tiny preview tile.
   * The pill must never appear on normal sites because of those.
   */
  function isRealVideo(v, rect) {
    const hasSource = !!(v.currentSrc || v.getAttribute('src'));
    // A muted looping clip with no controls is landing-page decor - but ONLY
    // on non-platform sites. YouTube previews / Shorts, Twitter/X, Reddit and
    // Instagram all autoplay muted, so muting alone must never hide the pill.
    if (v.muted && v.loop && !v.controls && !isPlatformPage()) return false;
    // Decorative tiles - unless the user can actually operate the player.
    if ((rect.width < 240 || rect.height < 140) && !v.controls) return false;
    if (v.readyState === 0 && !hasSource) return false;
    return true;
  }

  /**
   * Cached <video> element list. The native `video` query is cheap, but
   * `canplay`/`loadedmetadata` fire continuously while seeking and a busy SPA
   * can otherwise re-scan dozens of times per second. 800ms is invisible to
   * the user and keeps scrolling/seek-heavy sites perfectly smooth.
   */
  const VIDEO_SCAN_TTL_MS = 800;
  let videoScanCache = null; // { at: number, list: HTMLVideoElement[] }

  function scanVideoElements() {
    const now = Date.now();
    if (videoScanCache && now - videoScanCache.at < VIDEO_SCAN_TTL_MS) {
      return videoScanCache.list;
    }
    const list = collectVideos(document, [], 0);
    videoScanCache = { at: now, list };
    return list;
  }

  /** Drop the cache so the next position pass sees freshly added players. */
  function invalidateVideoScan() {
    videoScanCache = null;
  }

  function visibleVideoElements() {
    const found = [];
    const videos = scanVideoElements();
    const platform = isPlatformPage();
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      const hasSource = !!(v.currentSrc || v.getAttribute('src'));
      // Lower size threshold for real players: any controllable video, any
      // video on a known platform, or a reasonably sized non-decorative tile.
      const acceptable =
        platform ||
        v.controls ||
        (rect.width >= 180 &&
          rect.height >= 100 &&
          !(v.muted && v.loop && !v.controls));
      if (!acceptable && !hasSource) continue;
      if (!isRealVideo(v, rect)) continue;
      found.push({ el: v, rect });
    }
    return found;
  }

  function isPlatformPage() {
    const href = window.location.href;
    return PLATFORM_PATTERNS.some((re) => re.test(href));
  }

  /** True when this page is worth showing the pill on at all.
   *  STRICTLY video-gated: platforms, real <video> elements, or a sniffed
   *  network stream. The pill must NEVER appear on plain article pages. */
  function shouldShowPill() {
    return (
      isPlatformPage() ||
      visibleVideoElements().length > 0 ||
      sniffedItems.some(
        (i) => i.kind === 'hls' || i.kind === 'video' || i.kind === 'embed'
      )
    );
  }

  function bestVideoAnchor() {
    const candidates = visibleVideoElements();
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => (b.rect.width * b.rect.height) - (a.rect.width * a.rect.height));
    const visible = candidates.find((c) => c.rect.width > 0 && c.rect.height > 0);
    return visible ?? null;
  }

  /**
   * Iframe fallback for sites with no top-level <video> (an <iframe> player
   * embed, e.g. a streaming app in an app frame): anchor the pill to the
   * visible player iframe instead of floating in the page corner.
   */
  function bestIframeAnchor() {
    if (
      !sniffedItems.some(
        (i) => i.kind === 'hls' || i.kind === 'video' || i.kind === 'embed'
      )
    ) {
      return null;
    }
    const frameUrls = sniffedItems
      .map((i) => i.frameUrl)
      .filter((u) => typeof u === 'string' && u.length > 0);
    const candidates = [];
    for (const frame of document.querySelectorAll('iframe')) {
      let rect;
      try {
        rect = frame.getBoundingClientRect();
      } catch {
        continue;
      }
      if (rect.width < 200 || rect.height < 120) continue;
      if (rect.bottom < 0 || rect.right < 0) continue;
      if (rect.top > window.innerHeight || rect.left > window.innerWidth) continue;
      candidates.push({ el: frame, rect });
    }
    if (candidates.length === 0) return null;
    // Prefer an iframe whose src matches a sniffed frame origin.
    let match = null;
    for (const cand of candidates) {
      let srcOrigin = null;
      try {
        const src =
          cand.el.getAttribute('src') || cand.el.src || '';
        if (src) srcOrigin = new URL(src, window.location.href).origin;
      } catch {
        srcOrigin = null;
      }
      const sameOrigin = frameUrls.some(
        (fu) => {
          try {
            return new URL(fu, window.location.href).origin === srcOrigin;
          } catch {
            return false;
          }
        }
      );
      if (srcOrigin && sameOrigin) {
        match = cand;
        break;
      }
    }
    if (match) return match;
    // Otherwise pick the largest visible iframe.
    candidates.sort(
      (a, b) => (b.rect.width * b.rect.height) - (a.rect.width * a.rect.height)
    );
    return candidates[0] ?? null;
  }

  // ---------------------------------------------------------------------------
  // Pill positioning
  // ---------------------------------------------------------------------------

  function positionPill() {
    if (!settings.showFloatingButton || pillDismissed) {
      pill.classList.add('vx-hidden');
      // Never leave our host in the page while the pill is disabled.
      if (host && host.isConnected && !card.classList.contains('vx-open')) {
        try {
          host.remove();
        } catch {
          /* already detached */
        }
      }
      return;
    }
    // Pill enabled -> the shadow host must exist in the page.
    ensureMounted();
    // Hidden tab: skip the scan entirely (nothing can be displayed).
    if (document.hidden && !card.classList.contains('vx-open')) return;
    if (document.fullscreenElement) {
      pill.classList.add('vx-hidden');
      return;
    }
    // Only surface the pill on pages that actually have media OR platforms
    // we know how to grab, so it never becomes random clutter.
    if (!shouldShowPill() && !card.classList.contains('vx-open')) {
      pill.classList.add('vx-hidden');
      return;
    }
    pill.classList.remove('vx-hidden');
    // Belt-and-braces: some page CSS (or a stale previous instance) can leave
    // the pill display/opacity/visibility in a broken state - force it live.
    pill.style.display = 'flex';
    pill.style.opacity = '1';
    pill.style.visibility = 'visible';

    // A user-dragged position (saved per origin) wins over auto-anchoring.
    if (pillPosition) {
      cachedAnchorEl = null;
      pill.style.top = `${pillPosition.top}px`;
      pill.style.right = 'auto';
      pill.style.left = `${pillPosition.left}px`;
      pill.style.bottom = 'auto';
    } else {
      const anchor = bestVideoAnchor() || bestIframeAnchor();
      // Cache the element so scroll/resize only re-read its rect - never a
      // querySelectorAll sweep on the page.
      cachedAnchorEl = anchor ? anchor.el : null;
      if (anchor) {
        const { rect } = anchor;
        // Iframe anchors tuck 10px inside the player frame; video anchors 12.
        const pad = anchor.el instanceof HTMLVideoElement ? 12 : 10;
        const top = Math.min(Math.max(rect.top + pad, 8), window.innerHeight - 60);
        const right = Math.min(
          Math.max(window.innerWidth - rect.right + pad, 8),
          window.innerWidth - 60
        );
        pill.style.top = `${top}px`;
        pill.style.right = `${right}px`;
        pill.style.left = 'auto';
        pill.style.bottom = 'auto';
      } else {
        pill.style.top = 'auto';
        pill.style.right = '24px';
        pill.style.bottom = '24px';
        pill.style.left = 'auto';
      }
    }
    if (card.classList.contains('vx-open')) positionCard();
  }

  /**
   * Ultra-cheap reposition for scroll / resize. NEVER queries the DOM: it only
   * re-reads the cached anchor's rect. This is what keeps heavy pages smooth.
   */
  function repositionOnly() {
    if (!pill || card.classList.contains('vx-open')) return;
    if (document.hidden) return;
    if (pillPosition) return; // user-dragged position is fixed
    const el = cachedAnchorEl;
    if (!el || !el.isConnected) return;
    let rect;
    try {
      rect = el.getBoundingClientRect();
    } catch {
      return;
    }
    if (rect.width <= 0 || rect.height <= 0) return;
    const pad = el instanceof HTMLVideoElement ? 12 : 10;
    const top = Math.min(Math.max(rect.top + pad, 8), window.innerHeight - 60);
    const right = Math.min(
      Math.max(window.innerWidth - rect.right + pad, 8),
      window.innerWidth - 60
    );
    pill.style.top = `${top}px`;
    pill.style.right = `${right}px`;
    pill.style.left = 'auto';
    pill.style.bottom = 'auto';
  }

  function positionCard() {
    const pillRect = pill.getBoundingClientRect();
    // Keep the FULL 380px card inside [12, innerWidth-392] x [12, innerHeight-240].
    const cardH = Math.min(480, Math.max(220, window.innerHeight - 24));
    const cardW = Math.min(380, Math.max(260, window.innerWidth - 24));
    card.style.maxHeight = cardH + 'px';
    card.style.minHeight = '150px';
    card.style.width = cardW + 'px';
    let left = pillRect.right - cardW;
    left = Math.min(Math.max(left, 12), Math.max(12, window.innerWidth - cardW - 12));
    let top = pillRect.bottom + 10;
    if (top + cardH > window.innerHeight - 12) {
      top = Math.max(12, pillRect.top - cardH - 10);
    }
    // Clamp the final top so the header is always visible.
    top = Math.min(Math.max(top, 12), Math.max(12, window.innerHeight - 240));
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
    card.style.right = 'auto';
    card.style.bottom = 'auto';
  }

  // ---------------------------------------------------------------------------
  // Draggable pill: >4px movement counts as a drag (and suppresses the click),
  // otherwise it is a normal click that opens the quality card.
  // ---------------------------------------------------------------------------

  const PILL_POS_KEY = 'vx-pill-pos';

  function loadPillPosition() {
    try {
      const raw = sessionStorage.getItem(PILL_POS_KEY + ':' + location.origin);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (typeof parsed?.top === 'number' && typeof parsed?.left === 'number') return parsed;
      return null;
    } catch {
      return null;
    }
  }

  function savePillPosition(top, left) {
    try {
      sessionStorage.setItem(PILL_POS_KEY + ':' + location.origin, JSON.stringify({ top, left }));
    } catch {
      /* storage blocked */
    }
  }

  let drag = null; // { startX, startY, originTop, originLeft, moved }
  let suppressClick = false;

  pill.addEventListener('pointerdown', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest?.('[data-vx="pill-dismiss"]')) return;
    if (e.button !== 0) return;
    const rect = pill.getBoundingClientRect();
    drag = {
      startX: e.clientX,
      startY: e.clientY,
      originTop: rect.top,
      originLeft: rect.left,
      moved: false,
    };
    pill.setPointerCapture?.(e.pointerId);
  });

  pill.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) {
      drag.moved = true;
      pill.classList.add('vx-dragging');
    }
    if (!drag.moved) return;
    e.preventDefault();
    const top = Math.min(Math.max(drag.originTop + dy, 4), window.innerHeight - 32);
    const left = Math.min(Math.max(drag.originLeft + dx, 4), window.innerWidth - 80);
    pillPosition = { top, left };
    pill.style.top = `${top}px`;
    pill.style.left = `${left}px`;
    pill.style.right = 'auto';
    pill.style.bottom = 'auto';
  });

  const endDrag = (e) => {
    if (!drag) return;
    const wasDrag = drag.moved;
    drag = null;
    pill.classList.remove('vx-dragging');
    try {
      pill.releasePointerCapture?.(e.pointerId);
    } catch {
      /* pointer already released */
    }
    if (wasDrag && pillPosition) {
      suppressClick = true;
      savePillPosition(pillPosition.top, pillPosition.left);
      window.setTimeout(() => {
        suppressClick = false;
      }, 0);
    }
  };
  pill.addEventListener('pointerup', endDrag);
  pill.addEventListener('pointercancel', endDrag);

  pillPosition = loadPillPosition();

  let rafPending = false;
  function requestPosition() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      positionPill();
    });
  }

  // Scroll / resize: the CHEAP path. Only re-reading the cached anchor rect
  // keeps every frame under 0.1ms even on pages with tens of thousands of
  // nodes (a full re-scan here was the source of the browser-lag report).
  addTrackedListener(window, 'scroll', repositionOnly, { passive: true, capture: true });
  addTrackedListener(window, 'resize', repositionOnly, { passive: true });
  addTrackedListener(document, 'fullscreenchange', requestPosition, false);
  // Lazy-loaded videos only exist as real media once the browser starts
  // decoding them - listening in the capture phase on <document> catches
  // loadedmetadata/canplay for EVERY <video> element, including ones inside
  // iframes' sibling trees, and immediately reveals the pill.
  addTrackedListener(document, 'loadedmetadata', requestPosition, true);
  addTrackedListener(document, 'canplay', requestPosition, true);


  // ---------------------------------------------------------------------------
  // Quality card rendering
  // ---------------------------------------------------------------------------

  function closeCard() {
    card.classList.remove('vx-open');
    // CRITICAL BUG (fixed): openCard() sets inline display:flex, so removing
    // .vx-open alone left the card VISIBLE and impossible to close.
    card.style.display = 'none';
    card.style.opacity = '';
    card.style.visibility = '';
    document.removeEventListener('mousedown', onDocMouseDown, true);
    // If the floating pill is disabled there is nothing left to show, so the
    // shadow host is detached again (page stays completely untouched).
    if (!settings.showFloatingButton && host && host.isConnected) {
      try {
        host.remove();
      } catch {
        /* already detached */
      }
    }
  }

  function onDocMouseDown(e) {
    const path = e.composedPath?.() ?? [];
    if (path.includes(card) || path.includes(pill)) return;
    closeCard();
  }

  function openCard() {
    // The card can be opened even when the floating pill is disabled
    // (toolbar popup / context menu) - the host must exist first.
    ensureMounted();
    card.classList.add('vx-open');
    // Explicit inline styles: page CSS can otherwise override the shadow-root
    // sheet, and a card that is display:none / opacity:0 is indistinguishable
    // from "the popup never appeared".
    card.style.display = 'flex';
    card.style.opacity = '1';
    card.style.visibility = 'visible';
    positionCard();
    document.addEventListener('mousedown', onDocMouseDown, true);
  }

  /**
   * Card header - ALWAYS the first child of the card, always built from real
   * DOM nodes only: logo mark, title, Force Grab pill, close button.
   */
  function buildHeader(subtitle, options = {}) {
    const head = el('div', 'vx-head');
    head.appendChild(logoMark(20, '#0D0E11'));
    head.appendChild(el('span', 'vx-title', subtitle ?? 'VortexGrab'));
    if (options.force) {
      const forceBtn = el('button', 'vx-head-act', '⚡ Force Grab');
      forceBtn.type = 'button';
      forceBtn.setAttribute('data-vx', 'forcegrab');
      forceBtn.title = 'Re-scan this page, ignoring every cache';
      head.appendChild(forceBtn);
    }
    const close = el('button', 'vx-close', '×');
    close.type = 'button';
    close.setAttribute('data-vx', 'close');
    close.title = 'Close';
    head.appendChild(close);
    return head;
  }

  /** Source tabs: shown whenever more than one source exists. */
  function buildSourceTabs(sources, activeUrl) {
    if (!Array.isArray(sources) || sources.length <= 1) return null;
    const wrap = el('div', 'vx-tabs');
    for (const s of sources) {
      const label =
        s.kind === 'page' ? 'Page Video'
        : s.kind === 'hls' ? 'HLS Stream'
        : s.kind === 'torrent' ? 'Torrent'
        : s.kind === 'embed' ? 'Embedded Player'
        : 'Direct MP4';
      const tab = el('div', 'vx-tab', label);
      if (s.url === activeUrl) tab.classList.add('vx-active');
      tab.setAttribute('data-vx', 'tab');
      tab.setAttribute('data-url', String(s.url ?? ''));
      tab.title = String(s.url ?? '');
      wrap.appendChild(tab);
    }
    return wrap;
  }

  /** Loading state: header + tabs + spinner, rendered synchronously. */
  function renderLoadingCard(sources, sourceUrl) {
    card.replaceChildren();
    card.appendChild(buildHeader('VortexGrab', { force: true }));
    const tabs = buildSourceTabs(sources, sourceUrl);
    if (tabs) card.appendChild(tabs);
    const body = el('div', 'vx-body');
    const state = el('div', 'vx-state');
    state.appendChild(el('div', 'vx-spin'));
    state.appendChild(el('div', 'vx-state-txt', 'Extracting qualities...'));
    state.appendChild(
      el('div', 'vx-state-hint', 'First run may take a few seconds while yt-dlp starts up.')
    );
    body.appendChild(state);
    card.appendChild(body);
    return body;
  }

  /** Offline / error state with Retry + Force Grab buttons. */
  function renderStateCard(kind, message, sources, sourceUrl) {
    card.replaceChildren();
    const isError = kind === 'error';
    card.appendChild(buildHeader(isError ? 'Grab failed' : 'VortexGrab', { force: true }));
    const tabs = buildSourceTabs(sources, sourceUrl);
    if (tabs) card.appendChild(tabs);
    const body = el('div', 'vx-body');
    const state = el('div', 'vx-state');
    state.appendChild(
      el('div', 'vx-state-txt', isError ? 'Could not grab this URL' : 'VortexGrab is offline')
    );
    if (isError && message) {
      state.appendChild(el('code', 'vx-err', message));
    } else {
      state.appendChild(
        el('div', 'vx-state-hint', 'Start the VortexGrab app (127.0.0.1:49152) and try again.')
      );
    }
    const row = el('div', 'vx-row2');
    const retry = el('button', 'vx-retry', 'Retry');
    retry.type = 'button';
    retry.setAttribute('data-vx', 'retry');
    row.appendChild(retry);
    const force = el('button', 'vx-retry vx-retry-ghost', 'Force Grab Page');
    force.type = 'button';
    force.setAttribute('data-vx', 'forcegrab');
    row.appendChild(force);
    state.appendChild(row);
    body.appendChild(state);
    card.appendChild(body);
  }

  /** Full result: media header + one quality row per format. */
  function renderResultCard(result, sources, sourceUrl) {
    card.replaceChildren();
    card.appendChild(buildHeader('VortexGrab', { force: true }));
    const tabs = buildSourceTabs(sources, sourceUrl);
    if (tabs) card.appendChild(tabs);

    const body = el('div', 'vx-body');

    const media = el('div', 'vx-media');
    if (result.thumbnail) {
      const img = el('img', 'vx-thumb');
      img.src = String(result.thumbnail);
      img.alt = '';
      img.setAttribute('referrerpolicy', 'no-referrer');
      img.addEventListener('error', () => {
        img.style.visibility = 'hidden';
      });
      media.appendChild(img);
    }
    const meta = el('div', 'vx-meta');
    meta.appendChild(el('div', 'vx-name', result.title ?? 'Media'));
    const sub = el('div', 'vx-sub');
    sub.appendChild(el('span', 'vx-pilltag', extractorTag(result.kind, result.extractor)));
    const duration = formatDuration(result.duration);
    if (duration) sub.appendChild(el('span', 'vx-dim', duration));
    meta.appendChild(sub);
    media.appendChild(meta);
    body.appendChild(media);

    const qualities = Array.isArray(result.qualities) ? result.qualities : [];
    if (qualities.length === 0) {
      const state = el('div', 'vx-state');
      state.appendChild(el('div', 'vx-state-txt', 'No qualities found'));
      body.appendChild(state);
    } else {
      qualities.forEach((q, idx) => {
        const row = el('div', 'vx-q');
        row.appendChild(el('span', 'vx-badge', qualityBadge(q)));
        const info = el('span', 'vx-qinfo');
        info.appendChild(el('div', 'vx-qtop', q.label ?? 'Quality'));
        const codecBits = [q.ext ? String(q.ext).toUpperCase() : null, q.vcodec]
          .filter(Boolean)
          .join(' · ');
        info.appendChild(
          el('div', 'vx-qbot', (codecBits || '-') + ' · ' + formatBytes(q.filesize))
        );
        row.appendChild(info);
        const dl = el('button', 'vx-dl', 'Download');
        dl.type = 'button';
        dl.setAttribute('data-vx', 'dl');
        dl.setAttribute('data-idx', String(idx));
        row.appendChild(dl);
        body.appendChild(row);
      });
    }

    card.appendChild(body);
  }

  /** Last-resort visible error card - the card can never end up empty. */
  function renderErrorCard(message) {
    try {
      card.replaceChildren();
      card.appendChild(buildHeader('VortexGrab error', { force: true }));
      const body = el('div', 'vx-body');
      const state = el('div', 'vx-state');
      state.appendChild(el('div', 'vx-state-txt', 'Something went wrong'));
      state.appendChild(el('code', 'vx-err', message || 'Unknown error'));
      const row = el('div', 'vx-row2');
      const retry = el('button', 'vx-retry', 'Retry');
      retry.type = 'button';
      retry.setAttribute('data-vx', 'retry');
      row.appendChild(retry);
      state.appendChild(row);
      body.appendChild(state);
      card.appendChild(body);
      card.classList.add('vx-open');
    } catch {
      /* even the error card failed - nothing else we can do */
    }
  }

  // ---------------------------------------------------------------------------
  // Grab flow
  // ---------------------------------------------------------------------------

  function buildSources() {
    const sources = [];
    sources.push({ kind: 'page', url: window.location.href, referer: window.location.href });
    for (const item of sniffedItems) {
      if (item.url === window.location.href) continue;
      // blob:/data: URLs can never be downloaded by the backend - skip them.
      if (/^(blob:|data:)/i.test(item.url ?? '')) continue;
      sources.push({ kind: item.kind ?? 'video', url: item.url, referer: item.referer ?? item.tabUrl });
    }
    return sources;
  }

  /**
   * Smart default source for a pill click:
   * platform pages -> the page URL (yt-dlp handles them), everything else ->
   * the first sniffed HLS/video stream so random streaming sites work on the
   * very first click instead of failing on the HTML document.
   */
  function defaultSourceUrl() {
    if (isPlatformPage()) return window.location.href;
    const stream = sniffedItems.find(
      (item) =>
        (item.kind === 'hls' || item.kind === 'video') &&
        !/^(blob:|data:)/i.test(item.url ?? '')
    );
    return stream ? stream.url : window.location.href;
  }

  /**
   * Renders the card for one source URL. Wrapped in try/catch so ANY failure
   * surfaces as a visible error card - the .vx-card can never be an empty
   * black box. The header + spinner are rendered SYNCHRONOUSLY before the
   * backend round-trip so the user always sees real content immediately.
   */
  async function renderCardFor(sourceUrl, opts = {}) {
    try {
      currentGrabUrl = sourceUrl;
      const sources = buildSources();
      const seq = ++grabSeq;
      const bypassCache = opts.bypassCache === true;
      const sourceObj = sources.find((s) => s.url === sourceUrl) ?? null;

      // 1) Synchronous loading card: header + tabs + spinner BEFORE awaiting.
      card.classList.add('vx-open');
      const body = renderLoadingCard(sources, sourceUrl);

      // 2) Cached fast path.
      const cached = bypassCache ? undefined : grabCache.get(sourceUrl);
      let response = cached;

      // 3) Slow-grab hint timer.
      const hintTimer = addTrackedTimeout(() => {
        if (grabSeq === seq && card.contains(body)) {
          const hint = body.querySelector('.vx-state-hint');
          if (hint) hint.textContent = 'Still extracting... yt-dlp may be starting for the first time.';
        }
      }, 3000);

      // 4) Backend round-trip (via background.js only).
      if (!response) {
        response = await send({
          type: 'VORTEX_GRAB_URL',
          url: sourceUrl,
          referer: sourceObj?.referer || window.location.href,
          ...(sourceObj?.userAgent ? { userAgent: sourceObj.userAgent } : {}),
          ...(bypassCache ? { bypassCache: true } : {}),
        });
        if (grabSeq !== seq) return; // superseded by a newer request
        if (response.ok) grabCache.set(sourceUrl, response);
      }

      if (!card.classList.contains('vx-open')) return;

      if (response.offline) {
        renderStateCard('offline', null, sources, sourceUrl);
      } else if (response.ok && response.result) {
        renderResultCard(response.result, sources, sourceUrl);
      } else {
        renderStateCard('error', response.error ?? 'Unknown error', sources, sourceUrl);
      }
    } catch (err) {
      renderErrorCard(err?.message || String(err));
    }
  }

  function bindCardEvents() {
    card.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target : e.target?.parentElement;
      const action = target?.closest?.('[data-vx]')?.getAttribute('data-vx');

    if (!action) return;
    if (action === 'forcegrab') {
      grabCache.delete(window.location.href);
      void renderCardFor(window.location.href, { bypassCache: true });
      return;
    }

      if (action === 'close') {
        // Stop propagation so the document mousedown-outside listener (and
        // any page handler) never races the explicit close click.
        e.stopPropagation();
        closeCard();
      } else if (action === 'retry') {
        if (currentGrabUrl) grabCache.delete(currentGrabUrl);
        void renderCardFor(currentGrabUrl ?? window.location.href, { bypassCache: true });
      } else if (action === 'tab') {
        const url = target.closest('[data-url]')?.getAttribute('data-url');
        if (url) void renderCardFor(url);
      } else if (action === 'dl') {
        void onDownloadClick(target.closest('[data-idx]'), target);
      }
    });
  }

  bindCardEvents();

  // Escape always closes the quality card (keyboard parity with the × button).
  addTrackedListener(
    document,
    'keydown',
    (e) => {
      if (e.key === 'Escape' && card.classList.contains('vx-open')) {
        e.preventDefault();
        e.stopPropagation();
        closeCard();
      }
    },
    true
  );

  async function onDownloadClick(idxEl, button) {
    if (!currentGrabUrl || !idxEl) return;
    const cached = grabCache.get(currentGrabUrl);
    const result = cached?.result;
    if (!result) return;
    const idx = Number(idxEl.getAttribute('data-idx'));
    const q = result.qualities?.[idx];
    if (!q) return;

    button.classList.add('vx-queued');
    button.textContent = '✓ Queued';
    button.disabled = true;

    // Replay the sniffed headers (referer + userAgent) so CDN/embed downloads
    // are not rejected with 403.
    const sourceObj = buildSources().find((s) => s.url === currentGrabUrl) ?? null;
    const downloadHeaders = {
      ...(result.headers ?? {}),
      ...(sourceObj?.referer ? { referer: sourceObj.referer } : {}),
      ...(sourceObj?.userAgent ? { userAgent: sourceObj.userAgent } : {}),
    };

    // Always-confirm flow: route through /api/intercept so the Electron
    // Confirm window opens with the full quality list (IDM-style).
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
        headers: downloadHeaders,
        source: 'browser',
      },
    });

    if (res.ok) {
      showToast(
        res.prompted
          ? '🚀 Confirm download in VortexGrab window!'
          : '🚀 Download queued in VortexGrab!'
      );
    } else if (res.offline) {
      showToast('❌ VortexGrab offline — start the app first');
      button.classList.remove('vx-queued');
      button.textContent = 'Download';
      button.disabled = false;
    } else {
      showToast(`⚠️ ${res.error ?? 'Download failed'}`);
      button.classList.remove('vx-queued');
      button.textContent = 'Download';
      button.disabled = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Magnet / .torrent interceptor
  // ---------------------------------------------------------------------------

  addTrackedListener(document, 'click', (e) => {
    if (!settings.interceptTorrents) return;

    const anchor = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (!anchor) return;
    const href = anchor.getAttribute('href') ?? '';

    const isMagnet = /^magnet:/i.test(href);
    let isTorrent = false;
    try {
      isTorrent = new URL(href, window.location.href).pathname.toLowerCase().endsWith('.torrent');
    } catch {
      isTorrent = href.toLowerCase().includes('.torrent');
    }
    if (!isMagnet && !isTorrent) return;

    e.preventDefault();
    e.stopPropagation();

    const absolute = isMagnet ? href : new URL(href, window.location.href).href;

    void (async () => {
      // Route through the background intercept API so the IDM-style confirm
      // popup (or silent start) handles it consistently.
      const res = await send({
        type: 'VORTEX_INTERCEPT_LINK',
        url: absolute,
        referrer: window.location.href,
      });
      if (res?.ok) {
        showToast(res.prompted ? 'Torrent sent to VortexGrab - confirm in the app' : 'Torrent queued in VortexGrab!');
      } else if (res?.offline) {
        showToast('❌ VortexGrab offline — start the app first');
      } else {
        showToast(`⚠️ ${res?.error ?? 'Could not queue torrent'}`);
      }
    })();
  }, true);

  // ---------------------------------------------------------------------------
  // Floating pill interactions
  // ---------------------------------------------------------------------------

  pill.addEventListener('click', (e) => {
    if (suppressClick) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest?.('[data-vx="pill-dismiss"]')) return;
    if (card.classList.contains('vx-open')) {
      closeCard();
      return;
    }
    // 1) Open immediately AND paint header + spinner synchronously.
    openCard();
    const smartUrl = defaultSourceUrl();
    const sources = buildSources();
    renderLoadingCard(sources, smartUrl); // never an empty black box
    // 2) Position AFTER the loading card exists - the card now has real
    //    dimensions, so the 380px panel is measured and clamped correctly.
    positionCard();
    // 3) Then let renderCardFor run the real backend round-trip.
    void renderCardFor(smartUrl);
  });

  // Dismiss (x) - hides the pill on this hostname permanently (persisted by
  // background.js in chrome.storage.local as settings.mutedHosts).
  pill.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target?.closest?.('[data-vx="pill-dismiss"]')) return;
    e.preventDefault();
    e.stopPropagation();
    pillDismissed = true;
    pill.classList.add('vx-hidden');
    if (!mutedHosts.includes(location.hostname)) mutedHosts.push(location.hostname);
    void send({ type: 'VORTEX_MUTE_HOST', host: location.hostname });
    showToast('Pill hidden on this site');
  }, true);

  // ---------------------------------------------------------------------------
  // SPA navigation watcher
  // ---------------------------------------------------------------------------

  let lastUrl = window.location.href;

  // Stage 10: tell the background worker about interesting pages so it can
  // silently warm the backend grab cache (prefetch). Backend fetch stays in
  // background.js - content.js never talks to 127.0.0.1 directly.
  let lastReadyUrl = '';
  function announcePageReady() {
    const href = window.location.href;
    if (!href || href === lastReadyUrl) return;
    if (!/^https?:/i.test(href)) return;
    lastReadyUrl = href;
    try {
      chrome.runtime.sendMessage({ type: 'VORTEX_PAGE_READY', url: href }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      /* extension context invalidated */
    }
  }

  function onUrlChanged() {
    if (window.location.href === lastUrl) return;
    lastUrl = window.location.href;
    // New page: reset cached grabs & close any open card
    grabCache = new Map();
    currentGrabUrl = null;
    grabSeq++;
    invalidateVideoScan();
    closeCard();
    requestPosition();
    announcePageReady();
  }

  // YouTube-specific navigation event
  addTrackedListener(window, 'yt-navigate-finish', onUrlChanged, true);

  // history API hooks
  const pushState = history.pushState?.bind(history);
  if (pushState) {
    history.pushState = function (...args) {
      const result = pushState(...args);
      onUrlChanged();
      return result;
    };
  }
  const replaceState = history.replaceState?.bind(history);
  if (replaceState) {
    history.replaceState = function (...args) {
      const result = replaceState(...args);
      onUrlChanged();
      return result;
    };
  }
  addTrackedListener(window, 'popstate', onUrlChanged, true);

  // Poll for URL changes every second (covers sites that mutate URL subtly)
  addTrackedInterval(onUrlChanged, 1000);

  // Initial page-announce (background prefetch warm-up).
  announcePageReady();

  // ---------------------------------------------------------------------------
  // MutationObserver (debounced 500ms) for dynamically added players
  // ---------------------------------------------------------------------------

  let mutationDebounce = null;
  const observer = new MutationObserver(() => {
    // Skip all work while the tab is hidden - nothing visible can move.
    if (document.hidden) return;
    clearTimeout(mutationDebounce);
    mutationDebounce = setTimeout(() => {
      if (document.hidden) return;
      requestPosition();
    }, 900);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  mutationObserverRef = observer;

  // ---------------------------------------------------------------------------
  // Messages from background.js / popup
  // ---------------------------------------------------------------------------

  onRuntimeMessage = (msg, _sender, sendResponse) => {
    if (msg?.type === 'VORTEX_MEDIA_DETECTED') {
      sniffedItems = Array.isArray(msg.items) ? msg.items : [];
      updateCountBadge();
      invalidateVideoScan();
      requestPosition();
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === 'VORTEX_OPEN_POPUP_FOR_URL') {
      openCard();
      void renderCardFor(msg.url ?? window.location.href);
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === 'VORTEX_PING') {
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === 'VORTEX_RESET_PILL') {
      pillDismissed = false;
      mutedHosts = mutedHosts.filter((h) => h !== location.hostname);
      void send({ type: 'VORTEX_UNMUTE_HOST', host: location.hostname });
      pillPosition = null;
      try {
        sessionStorage.removeItem(PILL_POS_KEY + ':' + location.origin);
      } catch {
        /* storage blocked */
      }
      invalidateVideoScan();
      requestPosition();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  };
  const onRuntimeMessageRegistered = () => {
    try {
      return Boolean(chrome.runtime && chrome.runtime.onMessage);
    } catch {
      return false;
    }
  };
  if (onRuntimeMessageRegistered()) chrome.runtime.onMessage.addListener(onRuntimeMessage);

  function updateCountBadge() {
    if (!pill) return;
    const badge = pill.querySelector('.vx-count');
    if (!badge) return;
    if (sniffedItems.length > 0) {
      badge.textContent = String(sniffedItems.length);
      badge.style.display = 'grid';
    } else {
      badge.style.display = 'none';
    }
  }

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------

  void (async () => {
    const res = await send({ type: 'VORTEX_GET_SETTINGS' });
    if (res?.ok && res.settings) {
      settings = {
        showFloatingButton: res.settings.showFloatingButton === true,
        interceptTorrents: res.settings.interceptTorrents ?? true,
        interceptDownloads: res.settings.interceptDownloads ?? true,
      };
      mutedHosts = Array.isArray(res.settings.mutedHosts) ? res.settings.mutedHosts : [];
      // Domain-level dismissal survives reloads via chrome.storage.local.
      if (mutedHosts.includes(location.hostname)) pillDismissed = true;
    }
    const media = await send({ type: 'VORTEX_GET_TAB_MEDIA' });
    if (media?.ok && Array.isArray(media.items)) {
      sniffedItems = media.items;
      updateCountBadge();
    }
    requestPosition();
  })();
})();
