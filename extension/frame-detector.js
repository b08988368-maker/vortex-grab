// VortexGrab frame detector — tiny, ALL_FRAMES content script.
// Runs inside every (cross-origin) iframe / embedded player and reports any
// <video> it finds to the background worker, which relays the hit to the TOP
// frame so the unified floating pill can appear over the page.
//
// Scans repeatedly (load, +1.5s, DOM mutations, play/loadedmetadata) because
// MSE players start with a blob: URL that only gains a real source once the
// user presses Play.
//
// This script deliberately stays silent otherwise: no fetch, no DOM changes.

(() => {
  'use strict';
  if (window.__vortexFrameDetector) return;
  window.__vortexFrameDetector = true;

  const reportedSrcs = new Set();
  let mutationTimer = null;

  function scan() {
    const videos = document.querySelectorAll('video');
    for (const v of videos) {
      // Decorative silent loops are not players.
      if (v.muted && v.loop && !v.controls) continue;

      const src =
        v.currentSrc || v.getAttribute('src') || v.querySelector('source')?.src || '';
      const rect = v.getBoundingClientRect();
      const hasSource = Boolean(src);
      const visible = rect.width >= 150 && rect.height >= 90;
      if (!visible && !hasSource) continue;

      const isHttp = /^https?:\/\//i.test(src);
      const isBlob = /^blob:/i.test(src);
      // One report per distinct source per frame: a blob: src keys off the
      // frame URL so the embed page itself is reported at most once.
      const key = isHttp ? src : isBlob ? 'blob:' + location.href : '';
      if (!key || reportedSrcs.has(key)) continue;
      reportedSrcs.add(key);

      try {
        chrome.runtime.sendMessage({
          type: 'VORTEX_FRAME_VIDEO_FOUND',
          pageUrl: location.href,
          src: isHttp ? src : null,
          isBlob,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      } catch {
        /* extension context invalidated */
      }
    }
  }

  const debouncedScan = () => {
    if (mutationTimer) return;
    mutationTimer = setTimeout(() => {
      mutationTimer = null;
      scan();
    }, 400);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      scan();
      setTimeout(scan, 1500);
    });
  } else {
    scan();
    setTimeout(scan, 1500);
  }

  // Play / metadata events: MSE players only expose a real src once started.
  try {
    document.addEventListener('loadedmetadata', scan, true);
    document.addEventListener('play', scan, true);
  } catch {
    /* event capture unavailable */
  }

  // Late-mounting embeds (e.g. SPA players)
  new MutationObserver(() => {
    debouncedScan();
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
