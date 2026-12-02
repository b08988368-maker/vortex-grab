#!/usr/bin/env node
/**
 * Stage 5 automated verifier:
 *  1. GET /api/settings + PATCH round-trip (update + clean restore)
 *  2. desktop build artifacts exist
 *  3. Electron smoke test (spawns backend, window loads, exit 0)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BACKEND = 'http://127.0.0.1:49152';
const DESKTOP = path.join(ROOT, 'desktop');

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
// 0. Ensure a backend is running (spawn our own if none)
// ---------------------------------------------------------------------------

let backendProc = null;
async function backendHealthy() {
  try {
    const res = await fetch(`${BACKEND}/api/health`, { signal: AbortSignal.timeout(1500) });
    return res.status === 200;
  } catch {
    return false;
  }
}

if (!(await backendHealthy())) {
  console.log('[verify5] no backend running, spawning one...');
  backendProc = spawn(process.execPath, [path.join(ROOT, 'backend', 'dist', 'server.js')], {
    cwd: path.join(ROOT, 'backend'),
    env: process.env,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  backendProc.stderr.on('data', (c) => console.error(`[verify5:backend] ${c.toString().trim()}`));
  const deadline = Date.now() + 20000;
  while (!(await backendHealthy())) {
    if (Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 300));
  }
}
assert(await backendHealthy(), 'backend healthy on 127.0.0.1:49152');

// ---------------------------------------------------------------------------
// 1. Settings API: GET + PATCH round-trip with clean restore
// ---------------------------------------------------------------------------

console.log('[1] /api/settings');
try {
  const getRes = await fetch(`${BACKEND}/api/settings`);
  const getData = await getRes.json();
  assert(getRes.status === 200 && getData.ok === true, 'GET /api/settings ok');
  assert(
    typeof getData.settings?.downloadsDir === 'string' && getData.settings.downloadsDir.length > 0,
    'settings.downloadsDir is a non-empty string'
  );
  assert(
    Number.isInteger(getData.settings?.maxConcurrentDownloads),
    'settings.maxConcurrentDownloads is an integer'
  );
  assert(
    getData.settings.maxConcurrentDownloads >= 1 && getData.settings.maxConcurrentDownloads <= 10,
    'maxConcurrentDownloads within [1, 10]'
  );

  const original = { ...getData.settings };
  const upValue = original.maxConcurrentDownloads === 10 ? 9 : original.maxConcurrentDownloads + 1;

  const patchRes = await fetch(`${BACKEND}/api/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxConcurrentDownloads: upValue }),
  });
  const patchData = await patchRes.json();
  assert(patchRes.status === 200 && patchData.ok === true, 'PATCH maxConcurrentDownloads ok');
  assert(patchData.settings?.maxConcurrentDownloads === upValue, `value updated to ${upValue}`);

  const restoreRes = await fetch(`${BACKEND}/api/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxConcurrentDownloads: original.maxConcurrentDownloads }),
  });
  const restoreData = await restoreRes.json();
  assert(restoreRes.status === 200, 'restore PATCH status 200');
  assert(
    restoreData.settings?.maxConcurrentDownloads === original.maxConcurrentDownloads,
    `value restored to ${original.maxConcurrentDownloads}`
  );

  const badRes = await fetch(`${BACKEND}/api/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxConcurrentDownloads: 99 }),
  });
  assert(badRes.status === 400, 'out-of-range maxConcurrentDownloads rejected with 400');

  const healthRes = await fetch(`${BACKEND}/api/health`);
  const healthData = await healthRes.json();
  assert(
    healthRes.status === 200 && healthData.downloadsDir === getData.settings.downloadsDir,
    '/api/health downloadsDir mirrors settings.downloadsDir'
  );
} catch (err) {
  assert(false, `settings API: ${err.message}`);
}

// ---------------------------------------------------------------------------
// 2. Desktop build artifacts
// ---------------------------------------------------------------------------

console.log('[2] desktop build artifacts');
assert(fs.existsSync(path.join(DESKTOP, 'dist', 'index.html')), 'desktop/dist/index.html exists');
assert(
  fs.existsSync(path.join(DESKTOP, 'dist-electron', 'main.js')),
  'desktop/dist-electron/main.js exists'
);
assert(
  fs.existsSync(path.join(DESKTOP, 'dist-electron', 'preload.js')),
  'desktop/dist-electron/preload.js exists'
);

// ---------------------------------------------------------------------------
// 3. Electron smoke test
// ---------------------------------------------------------------------------

console.log('[3] Electron smoke test (--smoke-test)');
const electronCmd = path.join(DESKTOP, 'node_modules', 'electron', 'dist', 'electron.exe');
assert(fs.existsSync(electronCmd), 'electron.exe binary exists');

if (fs.existsSync(electronCmd)) {
  const smokeResult = await new Promise((resolve) => {
    const child = spawn(electronCmd, [DESKTOP, '--smoke-test'], {
      cwd: DESKTOP,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } catch {
        /* ignore */
      }
      resolve({ code: 1, stdout, stderr, timedOut: true });
    }, 30000);
    child.stdout.on('data', (c) => {
      stdout += c.toString();
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString();
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut: false });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut: false });
    });
  });

  if (smokeResult.timedOut) {
    assert(false, 'smoke test timed out after 30s');
  } else {
    assert(smokeResult.code === 0, `smoke test exit code 0 (got ${smokeResult.code})`);
    assert(
      smokeResult.stdout.includes('ELECTRON SMOKE TEST PASSED'),
      'output contains ELECTRON SMOKE TEST PASSED'
    );
  }

  if (smokeResult.code !== 0 || smokeResult.stdout.includes('ELECTRON SMOKE TEST FAILED')) {
    console.log('--- smoke stdout ---');
    console.log(smokeResult.stdout.slice(-2500));
    console.log('--- smoke stderr ---');
    console.log(smokeResult.stderr.slice(-2500));
  }
}

// ---------------------------------------------------------------------------
// Cleanup: kill the backend we spawned
// ---------------------------------------------------------------------------

if (backendProc?.pid) {
  try {
    backendProc.kill('SIGINT');
    spawn('taskkill', ['/PID', String(backendProc.pid), '/T', '/F'], { windowsHide: true });
  } catch {
    /* ignore */
  }
}

console.log('');
if (failures > 0) {
  console.error(`STAGE 5 VERIFICATION FAILED (${failures} failure(s))`);
  process.exit(1);
}
console.log('STAGE 5 VERIFICATION PASSED');
process.exit(0);
