import { spawn, execFile } from 'node:child_process';
import { CONFIG } from '../config.js';
import { settingsStore } from './settingsStore.js';
const RPC_URL = `http://127.0.0.1:${CONFIG.aria2RpcPort}/jsonrpc`;
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
class Aria2Manager {
    child = null;
    /**
     * Spawn aria2c.exe as a background RPC daemon and wait until RPC is ready.
     */
    async start() {
        if (this.child && this.child.exitCode === null) {
            return; // already running
        }
        const currentSettings = settingsStore.getSettings();
        const args = [
            '--enable-rpc=true',
            '--rpc-listen-all=false',
            `--rpc-listen-port=${CONFIG.aria2RpcPort}`,
            `--rpc-secret=${CONFIG.aria2RpcSecret}`,
            `--dir=${CONFIG.paths.downloads}`,
            // 8 connections keeps CDNs/Cloudflare happy (16 triggers 403s) while
            // still saturating fast links.
            '--max-connection-per-server=8',
            '--split=8',
            '--min-split-size=1M',
            '--http-accept-gzip=true',
            `--max-concurrent-downloads=${currentSettings.maxConcurrentDownloads}`,
            '--continue=true',
            '--auto-file-renaming=true',
            '--allow-overwrite=false',
            '--enable-dht=true',
            '--bt-enable-lpd=true',
            '--enable-peer-exchange=true',
            '--bt-save-metadata=true',
            '--seed-time=0',
            '--quiet=true',
        ];
        if (currentSettings.speedLimitKbps > 0) {
            args.push(`--max-overall-download-limit=${currentSettings.speedLimitKbps}K`);
        }
        const child = spawn(CONFIG.paths.aria2c, args, {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        this.child = child;
        child.stdout?.on('data', (data) => {
            process.stdout.write(`[aria2c] ${data.toString()}`);
        });
        child.stderr?.on('data', (data) => {
            process.stderr.write(`[aria2c] ${data.toString()}`);
        });
        child.on('error', (err) => {
            console.error(`[aria2c] process error: ${err.message}`);
        });
        child.on('exit', (code, signal) => {
            if (code !== 0) {
                console.error(`[aria2c] unexpected exit (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);
            }
            if (this.child === child) {
                this.child = null;
            }
        });
        // Poll RPC until ready (every 150ms, max 5s)
        const startAt = Date.now();
        const timeoutMs = 5000;
        let lastError = null;
        for (;;) {
            try {
                await this.call('aria2.getVersion');
                return; // RPC ready
            }
            catch (err) {
                lastError = err;
            }
            if (Date.now() - startAt > timeoutMs) {
                throw new Error(`aria2c RPC failed to become ready within ${timeoutMs}ms: ${String(lastError)}`);
            }
            await delay(150);
        }
    }
    /**
     * Send a JSON-RPC 2.0 request to the local aria2 daemon.
     * The RPC secret is prepended as a "token:" param automatically.
     */
    async call(method, params = []) {
        const fullParams = [`token:${CONFIG.aria2RpcSecret}`, ...params];
        const body = JSON.stringify({
            jsonrpc: '2.0',
            method,
            params: fullParams,
            id: Date.now(),
        });
        let res;
        try {
            res = await fetch(RPC_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
                signal: AbortSignal.timeout(5000),
            });
        }
        catch (err) {
            throw new Error(`aria2 RPC request failed (${method}): ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`aria2 RPC HTTP ${res.status} (${method}): ${text.slice(0, 500)}`);
        }
        let json;
        try {
            json = (await res.json());
        }
        catch {
            throw new Error(`aria2 RPC returned invalid JSON (${method})`);
        }
        if (json.error) {
            throw new Error(`aria2 RPC error (${method}): ${json.error.message} (code=${json.error.code})`);
        }
        return json.result;
    }
    /**
     * Gracefully stop aria2: RPC shutdown, then kill the process tree
     * (child.kill + taskkill fallback) so no orphan aria2c.exe remains.
     */
    async stop() {
        const child = this.child;
        if (!child)
            return;
        // Best-effort graceful RPC shutdown
        try {
            await Promise.race([
                this.call('aria2.shutdown'),
                delay(1500),
            ]);
        }
        catch {
            // ignore - we'll force-kill below
        }
        if (child.exitCode !== null || child.signalCode !== null) {
            this.child = null;
            return;
        }
        // Force termination
        child.kill();
        const pid = child.pid;
        if (pid !== undefined) {
            // Windows fallback: kill the whole process tree
            try {
                execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
                    /* ignore taskkill errors (process may already be gone) */
                });
            }
            catch {
                // ignore
            }
        }
        // Wait briefly for exit
        await new Promise<void>((resolve) => {
            const onExit = () => {
                clearTimeout(timer);
                resolve();
            };
            child.once('exit', onExit);
            const timer = setTimeout(() => {
                child.removeListener('exit', onExit);
                resolve();
            }, 1000);
        });
        if (this.child === child) {
            this.child = null;
        }
    }
    /**
     * True if a child process is currently tracked and alive.
     */
    isRunning() {
        return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
    }
}
export const aria2Manager = new Aria2Manager();
