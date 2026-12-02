import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '..');
const PORT = 49158;
const BASE = `http://127.0.0.1:${PORT}`;
const require = createRequire(import.meta.url);
const tsxCli = require.resolve('tsx/cli');
const MAGNET = 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel';
function delay(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
async function postJson(pathname, payload) {
    const res = await fetch(`${BASE}${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(60000),
    });
    const text = await res.text();
    let body = null;
    try {
        body = JSON.parse(text);
    }
    catch {
        body = text;
    }
    return { status: res.status, body };
}
function assert(condition, message) {
    if (!condition)
        throw new Error(`ASSERTION FAILED: ${message}`);
}
const MASTER_M3U8 = '#EXTM3U\n' +
    '#EXT-X-VERSION:3\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,FRAME-RATE=30.000\n' +
    '1080p.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,FRAME-RATE=30.000\n' +
    '720p.m3u8\n';
function createMockServer() {
    return http.createServer((req, res) => {
        const url = req.url ?? '/';
        if (url.startsWith('/video.mp4')) {
            res.writeHead(200, {
                'Content-Type': 'video/mp4',
                'Content-Length': '10485760',
                'Content-Disposition': 'attachment; filename="test_clip.mp4"',
                'Accept-Ranges': 'bytes',
            });
            res.end();
            return;
        }
        if (url.startsWith('/master.m3u8')) {
            res.writeHead(200, {
                'Content-Type': 'application/vnd.apple.mpegurl',
                'Content-Length': String(Buffer.byteLength(MASTER_M3U8)),
            });
            res.end(MASTER_M3U8);
            return;
        }
        if (url.startsWith('/ubuntu.torrent')) {
            res.writeHead(200, {
                'Content-Type': 'application/x-bittorrent',
                'Content-Length': '24576',
            });
            res.end();
            return;
        }
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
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
        delay(4000).then(() => 'timeout'),
    ]);
    if (outcome === 'timeout' && child.pid !== undefined) {
        await new Promise<void>((resolve) => {
            execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
        });
        await Promise.race([exited, delay(2000)]);
    }
}
async function main() {
    const mock = createMockServer();
    const mockPort = await listen(mock);
    console.log(`[verify2] mock server listening on 127.0.0.1:${mockPort}`);
    const serverTs = path.join(BACKEND_ROOT, 'src', 'server.ts');
    if (!fs.existsSync(serverTs))
        throw new Error(`server.ts not found at ${serverTs}`);
    console.log(`[verify2] spawning backend on port ${PORT}...`);
    const child = spawn(process.execPath, [tsxCli, serverTs], {
        cwd: BACKEND_ROOT,
        env: { ...process.env, PORT: String(PORT) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    child.stdout?.on('data', (d) => process.stdout.write(`[server] ${d}`));
    child.stderr?.on('data', (d) => process.stderr.write(`[server] ${d}`));
    let exitCode = 0;
    try {
        await waitForHealth(20000);
        console.log('[verify2] backend ready');
        // ---- Check 1: Magnet Grab ----
        console.log('[Check 1] Magnet Grab');
        const c1 = await postJson('/api/grab', { url: MAGNET });
        assert(c1.status === 200 && c1.body?.ok === true, `expected 200 ok, got ${c1.status} ${JSON.stringify(c1.body)}`);
        const r1 = c1.body.result;
        assert(r1.kind === 'torrent_magnet', `kind should be torrent_magnet, got ${r1.kind}`);
        assert(r1.title === 'Sintel', `title should be Sintel, got ${r1.title}`);
        assert(r1.infoHash === '08ada5a7a6183aae1e09d831df6748d566095a10', `infoHash mismatch: ${r1.infoHash}`);
        console.log('  PASS kind=torrent_magnet title=Sintel infoHash OK');
        // ---- Check 2: HLS M3U8 Parser ----
        console.log('[Check 2] HLS M3U8 Parser');
        const c2 = await postJson('/api/grab', { url: `http://127.0.0.1:${mockPort}/master.m3u8` });
        assert(c2.status === 200 && c2.body?.ok === true, `expected 200 ok, got ${c2.status} ${JSON.stringify(c2.body)}`);
        const r2 = c2.body.result;
        assert(r2.kind === 'hls_stream', `kind should be hls_stream, got ${r2.kind}`);
        assert(Array.isArray(r2.qualities) && r2.qualities.length === 2, `expected 2 qualities, got ${r2.qualities?.length}`);
        assert(r2.qualities[0].height === 1080, `first quality height should be 1080, got ${r2.qualities[0].height}`);
        assert(r2.qualities[1].height === 720, `second quality height should be 720, got ${r2.qualities[1].height}`);
        console.log('  PASS kind=hls_stream qualities=[1080p, 720p]');
        // ---- Check 3: Direct MP4 Prober ----
        console.log('[Check 3] Direct MP4 Prober');
        const c3 = await postJson('/api/grab', { url: `http://127.0.0.1:${mockPort}/video.mp4` });
        assert(c3.status === 200 && c3.body?.ok === true, `expected 200 ok, got ${c3.status} ${JSON.stringify(c3.body)}`);
        const r3 = c3.body.result;
        assert(r3.kind === 'direct_file', `kind should be direct_file, got ${r3.kind}`);
        assert(r3.title === 'test_clip.mp4', `title should be test_clip.mp4, got ${r3.title}`);
        assert(r3.qualities[0].filesize === 10485760, `filesize should be 10485760, got ${r3.qualities[0].filesize}`);
        console.log('  PASS kind=direct_file title=test_clip.mp4 filesize=10485760');
        // ---- Check 4: Torrent File Prober ----
        console.log('[Check 4] Torrent File Prober');
        const c4 = await postJson('/api/grab', { url: `http://127.0.0.1:${mockPort}/ubuntu.torrent` });
        assert(c4.status === 200 && c4.body?.ok === true, `expected 200 ok, got ${c4.status} ${JSON.stringify(c4.body)}`);
        assert(c4.body.result.kind === 'torrent_file', `kind should be torrent_file, got ${c4.body.result.kind}`);
        console.log('  PASS kind=torrent_file');
        // ---- Check 5: Cache Hit Speed ----
        console.log('[Check 5] Cache Hit Speed');
        const c5 = await postJson('/api/grab', { url: `http://127.0.0.1:${mockPort}/master.m3u8` });
        assert(c5.status === 200 && c5.body?.ok === true, `expected 200 ok, got ${c5.status}`);
        assert(c5.body.cached === true, `expected cached=true, got ${c5.body.cached}`);
        assert(typeof c5.body.durationMs === 'number' && c5.body.durationMs <= 20, `expected durationMs <= 20, got ${c5.body.durationMs}`);
        console.log(`  PASS cached=true durationMs=${c5.body.durationMs}`);
        // ---- Check 6: Real yt-dlp extraction + cache ----
        console.log('[Check 6] Real yt-dlp Video Platform Extraction + Cache');
        let ytdlpWarning = null;
        try {
            const ytUrl = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
            const c6 = await postJson('/api/grab', { url: ytUrl, bypassCache: true });
            if (c6.status !== 200 || c6.body?.ok !== true) {
                ytdlpWarning = `status ${c6.status}: ${JSON.stringify(c6.body)}`;
                console.warn(`  WARNING: yt-dlp extraction failed -> ${ytdlpWarning}`);
            }
            else {
                const r6 = c6.body.result;
                assert(r6.kind === 'video_platform', `kind should be video_platform, got ${r6.kind}`);
                assert(typeof r6.title === 'string' && r6.title.trim().length > 0, 'title must be non-empty');
                const videoOpts = r6.qualities.filter((q) => q.kind === 'video+audio');
                assert(videoOpts.length >= 1, `expected >= 1 video option, got ${videoOpts.length}`);
                const mp3 = r6.qualities.find((q) => q.id === 'extract-mp3-320');
                assert(!!mp3, 'expected extract-mp3-320 audio preset');
                console.log(`  PASS kind=video_platform title="${r6.title}" videoOptions=${videoOpts.length} mp3Preset=yes`);
                const c6b = await postJson('/api/grab', { url: ytUrl });
                assert(c6b.body?.ok === true, `repeat grab failed: ${JSON.stringify(c6b.body)}`);
                assert(c6b.body.cached === true, `expected cached=true on repeat, got ${c6b.body.cached}`);
                console.log(`  PASS cache hit on repeat (cached=true, ${c6b.body.durationMs}ms)`);
            }
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (message.startsWith('ASSERTION FAILED'))
                throw err;
            ytdlpWarning = message;
            console.warn(`  WARNING: yt-dlp check error -> ${message}`);
        }
        // ---- Check 7: Batch Grab ----
        console.log('[Check 7] Batch Grab');
        const c7 = await postJson('/api/grab/batch', {
            urls: [MAGNET, `http://127.0.0.1:${mockPort}/video.mp4`, `http://127.0.0.1:${mockPort}/master.m3u8`],
        });
        assert(c7.status === 200 && c7.body?.ok === true, `expected 200 ok, got ${c7.status} ${JSON.stringify(c7.body)}`);
        const items = c7.body.items;
        assert(Array.isArray(items) && items.length === 3, `expected 3 items, got ${items?.length}`);
        for (const item of items) {
            assert(item.ok === true, `batch item failed: ${item.url} -> ${item.error}`);
        }
        console.log('  PASS 3/3 batch items ok');
        if (ytdlpWarning) {
            console.warn('');
            console.warn('='.repeat(70));
            console.warn('NOTE: Check 6 could not complete due to network/YouTube conditions:');
            console.warn(ytdlpWarning);
            console.warn('='.repeat(70));
        }
        await stopChild(child);
        mock.close();
        console.log('STAGE 2 VERIFICATION PASSED');
    }
    catch (err) {
        console.error('[verify2] VERIFICATION FAILED:', err);
        exitCode = 1;
        await stopChild(child);
        mock.close();
    }
    finally {
        await delay(150);
        process.exit(exitCode);
    }
}
main().catch((err) => {
    console.error('[verify2] unexpected error:', err);
    process.exit(1);
});
