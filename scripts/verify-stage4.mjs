#!/usr/bin/env node
/**
 * Stage 4 automated verifier — manifest, icon PNG magic, JS syntax,
 * security assertions (no direct localhost fetch from content.js),
 * and popup.html wiring.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT = path.join(ROOT, 'extension');

let failures = 0;
const assert = (cond, msg) => {
  if (cond) {
    console.log(`  PASS ${msg}`);
  } else {
    console.error(`  FAIL ${msg}`);
    failures++;
  }
};

// ---------------------------------------------------------------------------
// 1. manifest.json
// ---------------------------------------------------------------------------

console.log('[1] manifest.json');
const manifestPath = path.join(EXT, 'manifest.json');
assert(fs.existsSync(manifestPath), 'manifest.json exists');

let manifest = null;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert(true, 'manifest.json is valid JSON');
} catch (err) {
  assert(false, `manifest.json parse: ${err.message}`);
}

if (manifest) {
  assert(manifest.manifest_version === 3, 'manifest_version === 3');
  assert(manifest.name === 'VortexGrab — Video & Torrent Grabber', `name matches ("${manifest.name}")`);
  assert(manifest.version === '1.1.0', 'version === 1.1.0');
  assert(manifest.icons?.['16'] === 'icons/icon16.png', 'icons 16 path');
  assert(manifest.icons?.['48'] === 'icons/icon48.png', 'icons 48 path');
  assert(manifest.icons?.['128'] === 'icons/icon128.png', 'icons 128 path');
  assert(manifest.action?.default_popup === 'popup.html', 'action.default_popup === popup.html');
  assert(manifest.background?.service_worker === 'background.js', 'background.service_worker === background.js');
  assert(manifest.background?.type === 'module', 'background.type === module');
  assert(Array.isArray(manifest.permissions)
    && ['webRequest', 'tabs', 'storage', 'contextMenus', 'scripting', 'downloads', 'cookies'].every((p) => manifest.permissions.includes(p)),
    'permissions include webRequest, tabs, storage, contextMenus, scripting, downloads, cookies');
  assert(manifest.host_permissions?.includes('<all_urls>'), 'host_permissions include <all_urls>');
  assert(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length === 2,
    'two content_scripts entries (top frame + all frames)');
  const csTop = (manifest.content_scripts ?? []).find((c) => (c.js ?? []).includes('content.js'));
  const csFrame = (manifest.content_scripts ?? []).find((c) => (c.js ?? []).includes('frame-detector.js'));
  assert(!!csTop, 'content_scripts js includes content.js');
  assert(csTop?.run_at === 'document_idle', 'content.js run_at === document_idle');
  assert(csTop?.all_frames === false, 'content.js all_frames === false');
  assert(!!csFrame, 'content_scripts js includes frame-detector.js');
  assert(csFrame?.all_frames === true, 'frame-detector.js all_frames === true');
  assert(csFrame?.run_at === 'document_idle', 'frame-detector.js run_at === document_idle');
}

// ---------------------------------------------------------------------------
// 2. Referenced files exist & non-empty + PNG magic
// ---------------------------------------------------------------------------

console.log('[2] Referenced files & PNG magic');
for (const rel of ['icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png', 'background.js', 'content.js', 'frame-detector.js', 'popup.html', 'popup.css', 'popup.js']) {
  const p = path.join(EXT, rel);
  const ok = fs.existsSync(p) && fs.statSync(p).size > 0;
  assert(ok, `${rel} exists and non-empty`);
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
for (const rel of ['icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png']) {
  const buf = fs.readFileSync(path.join(EXT, rel));
  assert(buf.subarray(0, 8).equals(PNG_MAGIC), `${rel} starts with valid PNG magic bytes`);
}

// ---------------------------------------------------------------------------
// 3. JS syntax via node --check
// ---------------------------------------------------------------------------

console.log('[3] JS syntax (node --check)');
for (const rel of ['background.js', 'content.js', 'frame-detector.js', 'popup.js']) {
  const p = path.join(EXT, rel);
  try {
    execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' });
    assert(true, `${rel} passes node --check`);
  } catch (err) {
    assert(false, `${rel} syntax: ${err.stderr?.toString().trim().split('\n')[0] ?? err.message}`);
  }
}

// ---------------------------------------------------------------------------
// 4. Security: content.js must not fetch the backend directly
// ---------------------------------------------------------------------------

console.log('[4] Security: content.js backend isolation');
const contentSource = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');
const directFetchPatterns = [
  /fetch\s*\(\s*['"`]http:\/\/(127\.0\.0\.1|localhost)/i,
  /fetch\s*\(\s*['"`]https?:\/\/(127\.0\.0\.1|localhost)/i,
  /new\s+WebSocket\s*\(\s*['"`]ws:\/\/(127\.0\.0\.1|localhost)/i,
  /XMLHttpRequest/i,
];
for (const re of directFetchPatterns) {
  assert(!re.test(contentSource), `content.js has no direct local fetch/WebSocket/XHR (${re.source.slice(0, 42)}…)`);
}
assert(contentSource.includes('chrome.runtime.sendMessage'), 'content.js uses chrome.runtime.sendMessage for backend calls');
assert(!/fetch\s*\(/.test(contentSource), 'content.js contains no fetch() calls at all');

const frameSource = fs.readFileSync(path.join(EXT, 'frame-detector.js'), 'utf8');
for (const re of directFetchPatterns) {
  assert(!re.test(frameSource), `frame-detector.js has no direct local fetch/WebSocket/XHR (${re.source.slice(0, 42)}…)`);
}
assert(frameSource.includes('VORTEX_FRAME_VIDEO_FOUND'), 'frame-detector.js reports VORTEX_FRAME_VIDEO_FOUND');
assert(frameSource.includes('chrome.runtime.sendMessage'), 'frame-detector.js uses chrome.runtime.sendMessage');
assert(!/fetch\s*\(/.test(frameSource), 'frame-detector.js contains no fetch() calls at all');

// ---------------------------------------------------------------------------
// 5. popup.html wiring
// ---------------------------------------------------------------------------

console.log('[5] popup.html wiring');
const popupHtml = fs.readFileSync(path.join(EXT, 'popup.html'), 'utf8');
assert(popupHtml.includes('popup.css'), 'popup.html references popup.css');
assert(popupHtml.includes('popup.js'), 'popup.html references popup.js');
assert(fs.existsSync(path.join(EXT, 'popup.css')) && fs.statSync(path.join(EXT, 'popup.css')).size > 0, 'popup.css exists');
assert(fs.existsSync(path.join(EXT, 'popup.js')) && fs.statSync(path.join(EXT, 'popup.js')).size > 0, 'popup.js exists');

// background.js wiring sanity
const bgSource = fs.readFileSync(path.join(EXT, 'background.js'), 'utf8');
for (const handler of ['VORTEX_HEALTH', 'VORTEX_GET_TAB_MEDIA', 'VORTEX_GRAB_URL', 'VORTEX_START_DOWNLOAD',
  'VORTEX_GET_DOWNLOADS', 'VORTEX_PAUSE_DOWNLOAD', 'VORTEX_RESUME_DOWNLOAD',
  'VORTEX_GET_SETTINGS', 'VORTEX_SAVE_SETTINGS', 'VORTEX_FORCE_GRAB_TAB', 'VORTEX_FRAME_VIDEO_FOUND',
  'VORTEX_SET_INTERCEPT', 'VORTEX_GET_INTERCEPT', 'VORTEX_INTERCEPT_LINK']) {
  assert(bgSource.includes(handler), `background.js handles ${handler}`);
}
assert(bgSource.includes('onDeterminingFilename'), 'background.js intercepts chrome.downloads.onDeterminingFilename');
assert(bgSource.includes('chrome.downloads.cancel') && bgSource.includes('chrome.downloads.erase'),
  'background.js cancels + erases intercepted downloads');
assert(bgSource.includes('bypass-pop'), 'background.js polls /api/intercept/bypass-pop for Use Browser');
// Stage 8/9/10 additions: cookie sync + prefetch + safe suggest ordering.
assert(bgSource.includes('syncCookiesToBackend'), 'background.js syncs cookies via syncCookiesToBackend');
assert(bgSource.includes('/api/system/sync-cookies'), 'background.js posts the Netscape jar to /api/system/sync-cookies');
assert(bgSource.includes('chrome.cookies.getAll'), 'background.js reads chrome.cookies.getAll');
assert(bgSource.includes('VORTEX_PAGE_READY'), 'background.js handles VORTEX_PAGE_READY prefetch');
assert(bgSource.includes('ensureFreshCookieSync'), 'background.js refreshes cookie sync before grabs');
// The onDeterminingFilename listener MUST defer suggest() to a finally block
// guarded by handledByVortex so no download is ever silently dropped.
assert(bgSource.includes('handledByVortex'), 'onDeterminingFilename guard variable handledByVortex present');
const fnmListener = bgSource.slice(bgSource.indexOf('onDeterminingFilename.addListener'));
assert(fnmListener.includes('finally') && fnmListener.includes('handledByVortex'),
  'onDeterminingFilename uses try/finally with handledByVortex guard');
assert(/return true;\s*\/\/ async suggest\(\)/.test(fnmListener.slice(0, 4000)),
  'onDeterminingFilename returns true for the async intercept path');
// content.js must only announce pages - never fetch the backend itself.
const pageReadySource = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8');
assert(pageReadySource.includes('VORTEX_PAGE_READY'), 'content.js announces VORTEX_PAGE_READY');
assert(!/fetch\s*\(/.test(pageReadySource), 'content.js contains no fetch() calls at all');
assert(bgSource.includes('onBeforeRequest') && bgSource.includes('onHeadersReceived'),
  'background.js sniffs webRequest events');
assert(bgSource.includes('Access-Control-Allow-Private-Network') === false,
  'background.js needs no PNA shim (backend supplies the header)');

// Synchronous `return true` is mandatory: an async listener breaks the channel.
const listenerMatch = /onMessage\.addListener\([\s\S]*?return true;\s*\/\/ MUST be synchronous/.test(bgSource);
assert(listenerMatch === true, 'onMessage listener returns true synchronously');
assert(!/onMessage\.addListener\(async/.test(bgSource), 'onMessage listener is NOT declared async');
assert(bgSource.includes('chrome.storage.session'), 'background.js persists tab media in chrome.storage.session');
assert(bgSource.includes('chrome.scripting.executeScript'), 'background.js auto-injects content.js via chrome.scripting');

console.log('');
if (failures > 0) {
  console.error(`STAGE 4 VERIFICATION FAILED (${failures} failure(s))`);
  process.exit(1);
}
console.log('STAGE 4 VERIFICATION PASSED');
process.exit(0);
