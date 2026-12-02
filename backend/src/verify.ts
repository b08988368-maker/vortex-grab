import { spawn, execFile } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { z } from 'zod';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '..');
const PORT = 49158;
const require = createRequire(import.meta.url);
const tsxCli = require.resolve('tsx/cli');
const HealthSchema = z.object({
    status: z.string(),
    stage: z.number(),
    server: z.string(),
    downloadsDir: z.string(),
    binaries: z.object({
        ytdlp: z.string(),
        ffmpeg: z.string(),
        ffprobe: z.string(),
        aria2c: z.string(),
        aria2Rpc: z.string(),
    }),
});
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
async function pollHealth(url, timeoutMs) {
    const startAt = Date.now();
    let lastError = null;
    while (Date.now() - startAt < timeoutMs) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
            if (res.ok) {
                const json = (await res.json());
                return HealthSchema.parse(json);
            }
            lastError = new Error(`HTTP ${res.status}`);
        }
        catch (err) {
            lastError = err;
        }
        await delay(250);
    }
    throw new Error(`health endpoint not ready within ${timeoutMs}ms: ${String(lastError)}`);
}
interface WsHandshake {
    type: string;
    stage?: number;
    [key: string]: unknown;
}

function waitForWsMessage(wsUrl: string, timeoutMs: number): Promise<WsHandshake> {
    return new Promise<WsHandshake>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const timer = setTimeout(() => {
            ws.terminate();
            reject(new Error(`WebSocket 'connected' message not received within ${timeoutMs}ms`));
        }, timeoutMs);
        ws.on('message', (raw) => {
            clearTimeout(timer);
            try {
                const parsed = JSON.parse(String(raw));
                ws.close();
                resolve(parsed);
            }
            catch {
                ws.terminate();
                reject(new Error('WebSocket message was not valid JSON'));
            }
        });
        ws.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
    });
}
async function stopChild(child) {
    if (child.exitCode !== null || child.signalCode !== null)
        return;
    const exited = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
    });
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
    console.log(`[verify] spawning server on port ${PORT}...`);
    const serverTs = path.join(BACKEND_ROOT, 'src', 'server.ts');
    if (!fs.existsSync(serverTs)) {
        throw new Error(`server.ts not found at ${serverTs}`);
    }
    const child = spawn(process.execPath, [tsxCli, serverTs], {
        cwd: BACKEND_ROOT,
        env: { ...process.env, PORT: String(PORT) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    child.stdout?.on('data', (d) => process.stdout.write(`[server] ${d}`));
    child.stderr?.on('data', (d) => process.stderr.write(`[server] ${d}`));
    child.on('exit', (code, signal) => {
        if (code !== null && code !== 0) {
            console.error(`[verify] server exited unexpectedly (code=${code}, signal=${signal})`);
        }
    });
    child.on('error', (err) => {
        console.error('[verify] failed to spawn server:', err);
    });
    try {
        // 1. Health endpoint with zod validation
        const health = await pollHealth(`http://127.0.0.1:${PORT}/api/health`, 15000);
        console.log('[verify] health response:');
        console.log(JSON.stringify(health, null, 2));
        if (health.status !== 'ok') {
            throw new Error(`Expected status 'ok', got '${health.status}'`);
        }
        if (health.stage < 1) {
            throw new Error(`Expected stage >= 1, got ${health.stage}`);
        }
        const binaryKeys = ['ytdlp', 'ffmpeg', 'ffprobe', 'aria2c', 'aria2Rpc'];
        for (const key of binaryKeys) {
            const value = health.binaries[key];
            if (typeof value !== 'string' || value.trim().length === 0) {
                throw new Error(`binaries.${key} must be a non-empty string, got '${String(value)}'`);
            }
        }
        console.log('[verify] health endpoint + zod schema OK');
        // 2. WebSocket 'connected' handshake
        const msg = await waitForWsMessage(`ws://127.0.0.1:${PORT}/ws`, 3000);
        console.log('[verify] websocket message:', JSON.stringify(msg));
        if (msg.type !== 'connected') {
            throw new Error(`Expected ws message type 'connected', got '${String(msg.type)}'`);
        }
        // The handshake stage increments as later stages ship; accept any
        // stage >= 1 while still validating the field type.
        if (typeof msg.stage !== 'number' || msg.stage < 1) {
            throw new Error(`Expected ws message stage >= 1, got ${String(msg.stage)}`);
        }
        console.log('[verify] websocket handshake OK');
        await stopChild(child);
        console.log('STAGE 1 VERIFICATION PASSED');
        process.exit(0);
    }
    catch (err) {
        console.error('[verify] VERIFICATION FAILED:', err);
        await stopChild(child);
        process.exit(1);
    }
}
main().catch((err) => {
    console.error('[verify] unexpected error:', err);
    process.exit(1);
});
