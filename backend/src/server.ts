import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import { CONFIG } from './config.js';
import { verifyAllBinaries } from './services/binaryVerifier.js';
import { aria2Manager } from './services/aria2Manager.js';
import { grabRouter } from './routes/grab.js';
import { downloadsRouter } from './routes/downloads.js';
import { settingsRouter } from './routes/settings.js';
import { systemRouter } from './routes/system.js';
import { interceptRouter } from './routes/intercept.js';
import { downloadManager } from './services/downloadManager.js';
import { settingsStore } from './services/settingsStore.js';
let handles = null;
const ALLOWED_ORIGIN_PREFIXES = [
    'http://localhost:',
    'http://127.0.0.1:',
    'chrome-extension://',
    'moz-extension://',
    'null', // file:// pages (Electron production renderer) send Origin: null
];
const corsOptions = {
    origin(origin, callback) {
        // Allow requests with no Origin header (local tools / same-origin / curl)
        if (!origin)
            return callback(null, true);
        // `Origin: null` is what file:// renderers (packaged Electron) send.
        if (ALLOWED_ORIGIN_PREFIXES.some((p) => origin === p || origin.startsWith(p))) {
            return callback(null, true);
        }
        // Never throw here: throwing makes Express render an HTML 500, which
        // breaks JSON clients. Denying the origin simply omits CORS headers.
        return callback(null, false);
    },
};
export function createApp(initialBinaries) {
    const app = express();
    // Chromium Private Network Access preflight: when a public/extension page
    // requests the local backend, Chrome sends an OPTIONS with
    // Access-Control-Request-Private-Network; mirror the approval header.
    app.use((req, res, next) => {
        if (req.headers['access-control-request-private-network']) {
            res.setHeader('Access-Control-Allow-Private-Network', 'true');
        }
        next();
    });
    app.use(cors(corsOptions));
    app.use(express.json({ limit: '2mb' }));
    app.get('/api/health', (_req, res) => {
        void (async () => {
            try {
                // Reuse the verified binary status from startup (fast, avoids
                // re-spawning every binary on each health poll).
                const binaries = initialBinaries;
                let aria2Rpc = 'unknown';
                try {
                    const version = await aria2Manager.call('aria2.getVersion');
                    aria2Rpc = version.version;
                }
                catch {
                    aria2Rpc = 'unavailable';
                }
                res.status(200).json({
                    status: 'ok',
                    stage: 1,
                    server: `${CONFIG.host}:${CONFIG.port}`,
                    downloadsDir: settingsStore.getSettings().downloadsDir,
                    binaries: {
                        ytdlp: binaries.ytdlp,
                        ffmpeg: binaries.ffmpeg,
                        ffprobe: binaries.ffprobe,
                        aria2c: binaries.aria2c,
                        aria2Rpc,
                    },
                });
            }
            catch (err) {
                res.status(500).json({
                    status: 'error',
                    stage: 1,
                    message: err instanceof Error ? err.message : String(err),
                });
            }
        })();
    });
    return app;
}
/**
 * Mount the Stage 2 Link Grabber router at /api.
 * Kept separate so /api/health stays defined directly on the app.
 */
export function mountRoutes(app) {
    app.use('/api', grabRouter);
    app.use('/api/downloads', downloadsRouter);
    app.use('/api/settings', settingsRouter);
    app.use('/api/system', systemRouter);
    app.use('/api/intercept', interceptRouter);
    return app;
}
export async function startServer() {
    if (handles)
        return handles;
    // 1. Verify all sidecar binaries
    const binaries = await verifyAllBinaries();
    console.log('[vortex-grab] all binaries verified');
    // 2. Start aria2 RPC daemon
    await aria2Manager.start();
    console.log('[vortex-grab] aria2 RPC daemon ready');
    // 3. Express + HTTP server + WebSocket
    const app = createApp(binaries);
    mountRoutes(app);
    const server = http.createServer(app);
    const wss = new WebSocketServer({ server, path: '/ws' });
    // Restore persisted download state and hook the WS broadcaster
    downloadManager.initializeFromDisk();
    downloadManager.attachWebSocketServer(wss);
    wss.on('connection', (socket) => {
        socket.send(JSON.stringify({ type: 'connected', stage: 3, timestamp: Date.now() }));
        socket.send(JSON.stringify({
            type: 'downloads:snapshot',
            items: downloadManager.getSnapshotForApi(),
        }));
        socket.on('message', (data) => {
            try {
                const msg = JSON.parse(String(data));
                if (msg && msg.type === 'ping') {
                    socket.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
                }
            }
            catch {
                // malformed message - ignore safely
            }
        });
        socket.on('error', () => {
            /* ignore socket errors */
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(CONFIG.port, CONFIG.host, () => resolve());
    });
    console.log(`[vortex-grab] HTTP + WS listening on http://${CONFIG.host}:${CONFIG.port}`);
    handles = { app, server, wss };
    return handles;
}
/**
 * Best-effort engine tree cleanup on shutdown: taskkill by image name for any
 * stray yt-dlp.exe / ffmpeg.exe children that outlived their tracked parent.
 */
async function killKnownEngineTrees() {
    const { execFile } = await import('node:child_process');
    const images = ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe'];
    await Promise.all(images.map((image) => new Promise<void>((resolve) => {
        try {
            execFile('taskkill', ['/IM', image, '/F'], { windowsHide: true }, () => resolve());
        }
        catch {
            resolve();
        }
    })));
}
export async function stopServer() {
    const h = handles;
    if (!h)
        return;
    handles = null;
    // Close all websocket connections
    for (const client of h.wss.clients) {
        try {
            client.close();
        }
        catch {
            /* ignore */
        }
    }
    await new Promise<void>((resolve) => {
        h.wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
        h.server.close(() => resolve());
    });
    await downloadManager.shutdown();
    await aria2Manager.stop();
    await killKnownEngineTrees();
    console.log('[vortex-grab] server stopped');
}
// Auto-start only when executed directly as the entry module
function isDirectRun() {
    const entry = process.argv[1];
    if (!entry)
        return false;
    try {
        const entryUrl = pathToFileURL(path.resolve(entry)).href.toLowerCase();
        const selfUrl = import.meta.url.toLowerCase();
        return entryUrl === selfUrl;
    }
    catch {
        return false;
    }
}
if (isDirectRun()) {
    startServer().catch((err) => {
        console.error('[vortex-grab] failed to start:', err);
        process.exitCode = 1;
    });
    const shutdown = (signal) => {
        console.log(`[vortex-grab] received ${signal}, shutting down...`);
        stopServer()
            .catch((err) => console.error('[vortex-grab] shutdown error:', err))
            .finally(() => process.exit(0));
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGBREAK', () => shutdown('SIGBREAK'));
}
