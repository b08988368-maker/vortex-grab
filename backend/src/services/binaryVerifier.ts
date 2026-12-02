import fs from 'node:fs';
import { CONFIG } from '../config.js';
import { execBinary } from '../utils/exec.js';
import path from 'node:path';
function firstLine(text) {
    const line = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
    return line.trim();
}
async function assertExists(binaryPath) {
    if (!fs.existsSync(binaryPath)) {
        throw new Error(`Missing binary: ${binaryPath}\n` +
            `Run scripts/setup-binaries.ps1 first (powershell -ExecutionPolicy Bypass -File .\scripts\setup-binaries.ps1)`);
    }
}
/**
 * Verifies all four sidecar binaries exist and execute cleanly,
 * returning the first line of each version output.
 */
export async function verifyAllBinaries() {
    const status = {
        ytdlp: '',
        ffmpeg: '',
        ffprobe: '',
        aria2c: '',
    };
    const missing = [];
    for (const [key, binPath] of Object.entries({
        ytdlp: CONFIG.paths.ytdlp,
        ffmpeg: CONFIG.paths.ffmpeg,
        ffprobe: CONFIG.paths.ffprobe,
        aria2c: CONFIG.paths.aria2c,
    })) {
        if (!fs.existsSync(binPath))
            missing.push(`${key} (${binPath})`);
    }
    if (missing.length > 0) {
        throw new Error(`Missing binary binaries: ${missing.join(', ')}\n` +
            `Run scripts/setup-binaries.ps1 first:\n` +
            `  powershell -ExecutionPolicy Bypass -File .${path.sep}scripts${path.sep}setup-binaries.ps1`);
    }
    // PyInstaller-packed binaries (yt-dlp.exe) can take several seconds on a
    // cold start while Windows Defender scans them, so use a generous timeout.
    const VERSION_TIMEOUT_MS = 30000;
    // Run the four version probes CONCURRENTLY: on a freshly installed copy
    // (every EXE unseen by Defender) serial probing added ~20s to backend boot,
    // which pushed packaged first-run health checks past their timeout.
    const [ytdlpOut, aria2Out, ffmpegOut, ffprobeOut] = await Promise.all([
        execBinary(CONFIG.paths.ytdlp, ['--version'], VERSION_TIMEOUT_MS),
        execBinary(CONFIG.paths.aria2c, ['--version'], VERSION_TIMEOUT_MS),
        execBinary(CONFIG.paths.ffmpeg, ['-version'], VERSION_TIMEOUT_MS),
        execBinary(CONFIG.paths.ffprobe, ['-version'], VERSION_TIMEOUT_MS),
    ]);
    status.ytdlp = firstLine(ytdlpOut.stdout) || 'unknown';
    status.aria2c = firstLine(aria2Out.stdout) || firstLine(aria2Out.stderr) || 'unknown';
    status.ffmpeg = firstLine(ffmpegOut.stdout) || firstLine(ffmpegOut.stderr) || 'unknown';
    status.ffprobe = firstLine(ffprobeOut.stdout) || firstLine(ffprobeOut.stderr) || 'unknown';
    return status;
}
