import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
// ROOT_DIR = <repo root> (two levels above backend/src). In a packaged build
// this points inside resources/backend, so every path below is overridable
// via VORTEX_* env vars set by the Electron main process.
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..', '..');
/** Trimmed env var, or null when unset/blank. */
function envPath(name) {
    const raw = process.env[name];
    if (typeof raw !== 'string')
        return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? path.resolve(trimmed) : null;
}
const binDir = envPath('VORTEX_BIN_DIR') ?? path.join(ROOT_DIR, 'bin', 'win32');
const dataDir = envPath('VORTEX_DATA_DIR') ?? path.join(ROOT_DIR, 'backend', 'data');
const downloadsDir = envPath('VORTEX_DOWNLOADS_DIR') ?? path.join(ROOT_DIR, 'downloads');
export const CONFIG = {
    host: '127.0.0.1',
    port: Number(process.env.PORT) || 49152,
    aria2RpcPort: 6800,
    aria2RpcSecret: 'vortex_local_rpc_2025',
    paths: {
        root: ROOT_DIR,
        downloads: downloadsDir,
        binDir,
        dataDir,
        downloadsStateFile: path.join(dataDir, 'downloads.json'),
        ytdlp: path.join(binDir, 'yt-dlp.exe'),
        aria2c: path.join(binDir, 'aria2c.exe'),
        ffmpeg: path.join(binDir, 'ffmpeg.exe'),
        ffprobe: path.join(binDir, 'ffprobe.exe'),
    },
};
// Ensure required directories exist synchronously on startup
for (const dir of [CONFIG.paths.dataDir, CONFIG.paths.downloads]) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}
