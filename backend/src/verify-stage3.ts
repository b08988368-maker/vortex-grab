import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '..');
const PORT = 49158;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;
const require = createRequire(import.meta.url);
const tsxCli = require.resolve('tsx/cli');
const TEST_DIR = path.join(os.tmpdir(), 'vortex-stage3-test');
function delay(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
function assert(condition, message) {
    if (!condition)
        throw new Error(`ASSERTION FAILED: ${message}`);
}
async function postJson(pathname, payload) {
    const res = await fetch(`${BASE}${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(90000),
    });
    const text = await res.text();
    let body;
    try {
        body = JSON.parse(text);
    }
    catch {
        body = text;
    }
    return { status: res.status, body };
}
async function getJson(pathname) {
    const res = await fetch(`${BASE}${pathname}`, { signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    let body;
    try {
        body = JSON.parse(text);
    }
    catch {
        body = text;
    }
    return { status: res.status, body };
}
async function patchJson(pathname, payload) {
    const res = await fetch(`${BASE}${pathname}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let body;
    try {
        body = JSON.parse(text);
    }
    catch {
        body = text;
    }
    return { status: res.status, body };
}
async function deleteReq(pathname) {
    const res = await fetch(`${BASE}${pathname}`, { method: 'DELETE', signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    let body;
    try {
        body = JSON.parse(text);
    }
    catch {
        body = text;
    }
    return { status: res.status, body };
}
// ---------------------------------------------------------------------------
// Mock HTTP server with Range support
// ---------------------------------------------------------------------------
const FAST_SIZE = 2 * 1024 * 1024; // 2 MB
const THROTTLED_SIZE = 1024 * 1024; // 1 MB
const CHUNK = 64 * 1024; // 64 KB
const CHUNK_DELAY_MS = 120; // ~500 KB/s
function deterministicBytes(size, offset = 0) {
    const buf = Buffer.allocUnsafe(size);
    for (let i = 0; i < size; i++) {
        buf[i] = (offset + i) % 251;
    }
    return buf;
}
function parseRange(rangeHeader, totalSize) {
    if (!rangeHeader)
        return null;
    const m = rangeHeader.match(/bytes=(\d+)-(\d*)/i);
    if (!m)
        return null;
    const start = Number(m[1]);
    const end = m[2] === '' || m[2] === undefined ? totalSize - 1 : Number(m[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= totalSize)
        return null;
    return { start, end: Math.min(end, totalSize - 1) };
}
function createMockServer() {
    return http.createServer((req, res) => {
        const url = (req.url ?? '/').split('?')[0];
        const isFast = url.startsWith('/fast-2mb.bin');
        const isSlow = url.startsWith('/throttled-1mb.bin');
        if (!isFast && !isSlow) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('not found');
            return;
        }
        const totalSize = isFast ? FAST_SIZE : THROTTLED_SIZE;
        const range = parseRange(req.headers.range, totalSize);
        if (range) {
            const len = range.end - range.start + 1;
            res.writeHead(206, {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(len),
                'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
                'Accept-Ranges': 'bytes',
            });
        }
        else {
            res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(totalSize),
                'Accept-Ranges': 'bytes',
            });
        }
        if (req.method === 'HEAD') {
            res.end();
            return;
        }
        const start = range ? range.start : 0;
        const total = range ? range.end - range.start + 1 : totalSize;
        if (isFast) {
            res.end(deterministicBytes(total, start));
            return;
        }
        // Throttled: stream in 64KB chunks with a delay each
        let sent = 0;
        let aborted = false;
        req.on('aborted', () => { aborted = true; });
        res.on('close', () => { aborted = true; });
        const pump = () => {
            if (aborted)
                return;
            if (sent >= total) {
                res.end();
                return;
            }
            const size = Math.min(CHUNK, total - sent);
            res.write(deterministicBytes(size, start + sent));
            sent += size;
            setTimeout(pump, CHUNK_DELAY_MS);
        };
        pump();
    });
}
function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            if (addr && typeof addr === 'object')
                resolve(addr.port);
            else
                reject(new Error('failed to obtain mock server port'));
        });
    });
}
class WsClient {
    socket;
    open = true;
    constructor() {
        this.socket = new WebSocket(WS_URL);
        // Attach a persistent error handler immediately so a refused connection
        // (backend not yet up) never crashes the process.
        this.socket.on('error', (err) => {
            if (this.open)
                console.warn(`[verify3] WS error (reconnecting allowed): ${err.message}`);
        });
    }
    async connect() {
        // Retry connection until the backend is ready
        for (let attempt = 0; attempt < 40; attempt++) {
            try {
                await new Promise<void>((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error('WS connect timeout')), 3000);
                    const onOpen = () => {
                        clearTimeout(timer);
                        cleanup();
                        resolve();
                    };
                    const onError = () => {
                        clearTimeout(timer);
                        cleanup();
                        reject(new Error('WS connect refused'));
                    };
                    const cleanup = () => {
                        this.socket.off('open', onOpen);
                        this.socket.off('error', onError);
                    };
                    this.socket.once('open', onOpen);
                    this.socket.once('error', onError);
                });
                return;
            }
            catch {
                await delay(500);
            }
        }
        throw new Error(`could not connect to WS at ${WS_URL}`);
    }
    waitFor(type, predicate, timeoutMs = 15000) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.socket.off('message', onMessage);
                reject(new Error(`WS event '${type}' not received within ${timeoutMs}ms`));
            }, timeoutMs);
            const onMessage = (raw) => {
                try {
                    const ev = JSON.parse(String(raw));
                    if (ev.type === type && (!predicate || predicate(ev))) {
                        clearTimeout(timer);
                        this.socket.off('message', onMessage);
                        resolve(ev);
                    }
                }
                catch {
                    /* ignore malformed */
                }
            };
            this.socket.on('message', onMessage);
        });
    }
    async waitForItemCompleted(id, timeoutMs) {
        // Listen to both 'downloads:updated' and 'downloads:progress'
        const events = [];
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.socket.off('message', onMessage);
                reject(new Error(`item ${id.slice(0, 6)} did not complete within ${timeoutMs}ms; events seen: ${events
                    .map((e) => `${e.type}:${e.item?.status ?? '?'}`)
                    .slice(-20)
                    .join(', ')}`));
            }, timeoutMs);
            const onMessage = (raw) => {
                try {
                    const ev = JSON.parse(String(raw));
                    const item = ev.items?.find?.((i) => i.id === id) ?? (ev.item?.id === id ? ev.item : null);
                    if (!item)
                        return;
                    events.push(ev);
                    if (item.status === 'completed') {
                        clearTimeout(timer);
                        this.socket.off('message', onMessage);
                        resolve(ev);
                    }
                }
                catch {
                    /* ignore */
                }
            };
            this.socket.on('message', onMessage);
        });
    }
    close() {
        if (!this.open)
            return;
        this.open = false;
        try {
            this.socket.close();
        }
        catch {
            /* ignore */
        }
    }
}
// ---------------------------------------------------------------------------
// Backend lifecycle
// ---------------------------------------------------------------------------
async function waitForHealth(timeoutMs) {
    const startAt = Date.now();
    let lastError = null;
    while (Date.now() - startAt < timeoutMs) {
        try {
            const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
            if (res.ok)
                return;
            lastError = new Error(`HTTP ${res.status}`);
        }
        catch (err) {
            lastError = err;
        }
        await delay(250);
    }
    throw new Error(`backend health not ready within ${timeoutMs}ms: ${String(lastError)}`);
}
async function stopChild(child) {
    if (child.exitCode !== null || child.signalCode !== null)
        return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill();
    const outcome = await Promise.race([
        exited.then(() => 'exit'),
        delay(6000).then(() => 'timeout'),
    ]);
    if (outcome === 'timeout' && child.pid !== undefined) {
        await new Promise<void>((resolve) => {
            execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
        });
        await Promise.race([exited, delay(2000)]);
    }
}
function cleanupTestDir() {
    try {
        if (fs.existsSync(TEST_DIR)) {
            fs.rmSync(TEST_DIR, { recursive: true, force: true });
        }
    }
    catch (err) {
        console.warn(`[verify3] could not remove test dir: ${String(err)}`);
    }
}
// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
    cleanupTestDir();
    fs.mkdirSync(TEST_DIR, { recursive: true });
    console.log(`[verify3] test download dir: ${TEST_DIR}`);
    const mock = createMockServer();
    const mockPort = await listen(mock);
    console.log(`[verify3] mock server listening on 127.0.0.1:${mockPort}`);
    const serverTs = path.join(BACKEND_ROOT, 'src', 'server.ts');
    assert(fs.existsSync(serverTs), `server.ts not found at ${serverTs}`);
    console.log(`[verify3] spawning backend on port ${PORT}...`);
    const child = spawn(process.execPath, [tsxCli, serverTs], {
        cwd: BACKEND_ROOT,
        env: { ...process.env, PORT: String(PORT) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    child.stdout?.on('data', (d) => process.stdout.write(`[server] ${d}`));
    child.stderr?.on('data', (d) => process.stderr.write(`[server] ${d}`));
    let ws = null;
    let exitCode = 0;
    let organizeByTypeWas = null;
    try {
        await waitForHealth(25000);
        console.log('[verify3] backend ready');
        // This suite pins exact saveDir paths. Auto subfolder routing (the new
        // default) would nest files, so disable it for these checks and restore
        // the user's setting at the end.
        try {
            const settingsRes = await getJson('/api/settings');
            organizeByTypeWas = settingsRes.body?.settings?.organizeByType === true;
            await patchJson('/api/settings', { organizeByType: false });
        }
        catch {
            organizeByTypeWas = null;
        }
        ws = new WsClient();
        // Register listeners BEFORE connecting so the server's immediate
        // handshake + snapshot frames are never missed.
        const connectedPromise = ws.waitFor('connected', undefined, 10000);
        const snapshotPromise = ws.waitFor('downloads:snapshot', undefined, 10000);
        await ws.connect();
        const connected = await connectedPromise;
        assert(connected.stage >= 1, `expected connected stage >= 1, got ${connected.stage}`);
        const snapshot = await snapshotPromise;
        assert(Array.isArray(snapshot.items), 'downloads:snapshot must contain items array');
        console.log('[verify3] WS handshake + snapshot OK\n');
        // ---- Check 1: aria2 direct file + disk integrity ----
        console.log('[Check 1] aria2 Direct File Download + Disk Integrity');
        const c1 = await postJson('/api/downloads', {
            url: `http://127.0.0.1:${mockPort}/fast-2mb.bin`,
            title: 'fast-2mb',
            kind: 'direct_file',
            ext: 'bin',
            saveDir: TEST_DIR,
        });
        assert(c1.status === 201 && c1.body?.ok === true, `expected 201, got ${c1.status} ${JSON.stringify(c1.body)}`);
        const d1 = c1.body.item;
        assert(d1.engine === 'aria2', `engine should be aria2, got ${d1.engine}`);
        const ev1 = await ws.waitForItemCompleted(d1.id, 20000);
        const f1 = ev1.item;
        assert(f1.progress === 100, `progress should be 100, got ${f1.progress}`);
        const p1 = path.join(TEST_DIR, 'fast-2mb.bin');
        assert(fs.existsSync(p1), `file should exist: ${p1}`);
        const s1 = fs.statSync(p1).size;
        assert(s1 === 2097152, `file size should be 2097152, got ${s1}`);
        console.log(`  PASS completed, file size = ${s1} bytes\n`);
        // ---- Check 2: aria2 pause & resume mid-download ----
        console.log('[Check 2] aria2 Pause & Resume');
        const c2 = await postJson('/api/downloads', {
            url: `http://127.0.0.1:${mockPort}/throttled-1mb.bin`,
            title: 'throttled-1mb',
            kind: 'direct_file',
            ext: 'bin',
            saveDir: TEST_DIR,
        });
        assert(c2.status === 201 && c2.body?.ok === true, `expected 201, got ${c2.status} ${JSON.stringify(c2.body)}`);
        const d2 = c2.body.item;
        await ws.waitFor('downloads:progress', (ev) => ev.items?.some?.((i) => i.id === d2.id && i.downloadedBytes > 0), 10000);
        const pauseRes = await postJson(`/api/downloads/${d2.id}/pause`, {});
        assert(pauseRes.status === 200 && pauseRes.body?.ok === true, `pause failed: ${JSON.stringify(pauseRes.body)}`);
        assert(pauseRes.body.item.status === 'paused', `expected paused, got ${pauseRes.body.item.status}`);
        console.log('  paused OK');
        await delay(300);
        const resumeRes = await postJson(`/api/downloads/${d2.id}/resume`, {});
        assert(resumeRes.status === 200 && resumeRes.body?.ok === true, `resume failed: ${JSON.stringify(resumeRes.body)}`);
        const ev2 = await ws.waitForItemCompleted(d2.id, 30000);
        const f2 = ev2.item;
        assert(f2.progress === 100, `progress should be 100 after resume, got ${f2.progress}`);
        const p2 = path.join(TEST_DIR, 'throttled-1mb.bin');
        assert(fs.existsSync(p2), `file should exist: ${p2}`);
        const s2 = fs.statSync(p2).size;
        assert(s2 === 1048576, `file size should be 1048576, got ${s2}`);
        console.log(`  PASS resume completed, file size = ${s2} bytes\n`);
        // ---- Check 3: Magnet queuing + clean cancel ----
        console.log('[Check 3] Magnet Link Queuing & Clean Cancellation');
        const c3 = await postJson('/api/downloads', {
            url: 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel',
            saveDir: TEST_DIR,
        });
        assert(c3.status === 201 && c3.body?.ok === true, `expected 201, got ${c3.status} ${JSON.stringify(c3.body)}`);
        const d3 = c3.body.item;
        assert(d3.engine === 'aria2', `engine should be aria2, got ${d3.engine}`);
        assert(typeof d3.aria2Gid === 'string' && d3.aria2Gid.length > 0, `aria2Gid must be non-empty, got ${d3.aria2Gid}`);
        assert(d3.torrent !== null && typeof d3.torrent === 'object', 'torrent telemetry must be non-null');
        await delay(500);
        const del3 = await deleteReq(`/api/downloads/${d3.id}?deleteFiles=true`);
        assert(del3.status === 200 && del3.body?.ok === true, `delete failed: ${JSON.stringify(del3.body)}`);
        console.log('  PASS magnet queued (gid present) and cleanly cancelled\n');
        // ---- Check 4: Real yt-dlp + ffmpeg video download ----
        console.log('[Check 4] Real yt-dlp + ffmpeg Video Download');
        const ytUrl = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
        const grabRes = await postJson('/api/grab', { url: ytUrl, bypassCache: true });
        assert(grabRes.status === 200 && grabRes.body?.ok === true, `grab failed: ${JSON.stringify(grabRes.body)}`);
        const grabResult = grabRes.body.result;
        const videoQualities = grabResult.qualities.filter((q) => q.kind === 'video+audio');
        assert(videoQualities.length > 0, 'grab returned no video qualities');
        // Pick the smallest resolution available
        const sorted = [...videoQualities].sort((a, b) => (a.height ?? 9999) - (b.height ?? 9999));
        const chosen = sorted[0];
        console.log(`  chosen quality: ${chosen.id} -> ${chosen.label}`);
        const c4 = await postJson('/api/downloads', {
            url: grabResult.url,
            title: grabResult.title,
            thumbnail: grabResult.thumbnail,
            kind: grabResult.kind,
            qualityId: chosen.id,
            qualityLabel: chosen.label,
            ext: chosen.ext,
            saveDir: TEST_DIR,
            ...(grabResult.headers ? { headers: grabResult.headers } : {}),
        });
        assert(c4.status === 201 && c4.body?.ok === true, `download create failed: ${JSON.stringify(c4.body)}`);
        const d4 = c4.body.item;
        assert(d4.engine === 'ytdlp', `engine should be ytdlp, got ${d4.engine}`);
        const ev4 = await ws.waitForItemCompleted(d4.id, 60000);
        const f4 = ev4.item;
        assert(typeof f4.filePath === 'string' && f4.filePath.length > 0, 'completed item must have filePath');
        assert(fs.existsSync(f4.filePath), `downloaded file must exist on disk: ${f4.filePath}`);
        const s4 = fs.statSync(f4.filePath).size;
        assert(s4 > 10000, `downloaded file must be > 10000 bytes, got ${s4}`);
        console.log(`  PASS yt-dlp download completed, file size = ${s4} bytes\n`);
        // ---- Check 5: Persistence + delete cleanup ----
        console.log('[Check 5] Persistence + Delete Cleanup');
        const stateFile = path.join(BACKEND_ROOT, 'data', 'downloads.json');
        assert(fs.existsSync(stateFile), `state file must exist: ${stateFile}`);
        const stateRaw = fs.readFileSync(stateFile, 'utf8');
        const parsedState = JSON.parse(stateRaw);
        assert(Array.isArray(parsedState), 'downloads.json must contain an array');
        console.log(`  PASS downloads.json parses cleanly (${parsedState.length} items)`);
        // Delete every item that lives in the test dir
        const listRes = await getJson('/api/downloads');
        assert(listRes.status === 200 && listRes.body?.ok === true, 'GET /api/downloads failed');
        const testItems = listRes.body.items.filter((i) => i.saveDir === TEST_DIR);
        for (const item of testItems) {
            const del = await deleteReq(`/api/downloads/${item.id}?deleteFiles=true`);
            assert(del.status === 200 && del.body?.ok === true, `delete failed for ${item.id}: ${JSON.stringify(del.body)}`);
        }
        const afterRes = await getJson('/api/downloads');
        const stillThere = afterRes.body.items.filter((i) => i.saveDir === TEST_DIR);
        assert(stillThere.length === 0, `expected 0 test items after cleanup, found ${stillThere.length}`);
        console.log(`  PASS removed ${testItems.length} test items, GET no longer contains them\n`);
        ws?.close();
        await stopChild(child);
        mock.close();
        cleanupTestDir();
        console.log(`[verify3] cleaned up ${TEST_DIR}`);
        console.log('STAGE 3 VERIFICATION PASSED');
    }
    catch (err) {
        console.error('[verify3] VERIFICATION FAILED:', err);
        exitCode = 1;
        ws?.close();
        await stopChild(child);
        mock.close();
        cleanupTestDir();
    }
    finally {
        if (organizeByTypeWas !== null) {
            try {
                await patchJson('/api/settings', { organizeByType: organizeByTypeWas });
            }
            catch {
                /* best-effort restore */
            }
        }
        await delay(200);
        process.exit(exitCode);
    }
}
main().catch((err) => {
    console.error('[verify3] unexpected error:', err);
    process.exit(1);
});
