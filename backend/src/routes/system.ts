import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import { CONFIG } from '../config.js';
import { aria2Manager } from '../services/aria2Manager.js';
import { settingsStore } from '../services/settingsStore.js';
import { execBinary } from '../utils/exec.js';
import { getCookieSyncStatus, syncedCookiePath, writeSyncedCookies, } from '../utils/cookies.js';
export const systemRouter = Router();
const UPDATE_TIMEOUT_MS = 180000; // self-update downloads a new binary
const extensionState = {
    browser: null,
    version: null,
    lastSeenAt: null,
};
/** A ping older than this is considered stale (extension/profiles closed). */
const EXTENSION_LINK_TTL_MS = 3 * 60 * 1000;
function snapshotExtensionStatus() {
    const everLinked = extensionState.lastSeenAt !== null;
    const linked = everLinked && Date.now() - extensionState.lastSeenAt < EXTENSION_LINK_TTL_MS;
    return {
        linked,
        everLinked,
        browser: extensionState.browser,
        version: extensionState.version,
        lastSeenAt: extensionState.lastSeenAt,
    };
}
const extensionPingSchema = z
    .object({
    browser: z.string().max(64).optional(),
    version: z.string().max(64).optional(),
})
    .passthrough();
/** POST /api/system/extension-ping - heartbeat from the browser extension. */
systemRouter.post('/extension-ping', (req, res) => {
    const parsed = extensionPingSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
        res.status(400).json({ ok: false, error: 'Validation error: invalid ping body' });
        return;
    }
    extensionState.lastSeenAt = Date.now();
    if (typeof parsed.data.browser === 'string' && parsed.data.browser.trim().length > 0) {
        extensionState.browser = parsed.data.browser.trim();
    }
    if (typeof parsed.data.version === 'string' && parsed.data.version.trim().length > 0) {
        extensionState.version = parsed.data.version.trim();
    }
    res.status(200).json({ ok: true });
});
/** GET /api/system/extension-status - live link state for the desktop UI. */
systemRouter.get('/extension-status', (_req, res) => {
    res.status(200).json({ ok: true, ...snapshotExtensionStatus() });
});
/**
 * POST /api/system/update-ytdlp
 * Runs `yt-dlp -U` with execFile (no shell), returning the raw updater output
 * plus the resulting version. Safe to call repeatedly.
 */
systemRouter.post('/update-ytdlp', (_req, res) => {
    void (async () => {
        try {
            const { stdout } = await execBinary(CONFIG.paths.ytdlp, ['-U'], UPDATE_TIMEOUT_MS);
            const versionOut = await execBinary(CONFIG.paths.ytdlp, ['--version'], 30000);
            res.status(200).json({
                ok: true,
                version: versionOut.stdout.trim(),
                output: stdout.trim(),
            });
        }
        catch (err) {
            // yt-dlp exits non-zero when already up to date on some builds; still
            // report the real message instead of a generic failure.
            const message = err instanceof Error ? err.message : String(err);
            const alreadyCurrent = /up to date|is up to date/i.test(message);
            res.status(alreadyCurrent ? 200 : 500).json({
                ok: alreadyCurrent,
                error: alreadyCurrent ? undefined : message,
                output: message,
            });
        }
    })();
});
/** GET /api/system/ytdlp-version - cheap version probe for the UI. */
systemRouter.get('/ytdlp-version', (_req, res) => {
    void (async () => {
        try {
            const { stdout } = await execBinary(CONFIG.paths.ytdlp, ['--version'], 30000);
            res.status(200).json({ ok: true, version: stdout.trim() });
        }
        catch (err) {
            res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
    })();
});
/** GET /api/system/engines - readiness of the three sidecar binaries. */
systemRouter.get('/engines', (_req, res) => {
    void (async () => {
        const probe = async (key, bin, args) => {
            try {
                const { stdout } = await execBinary(bin, args, 20000);
                const firstLine = stdout.trim().split(String.fromCharCode(10))[0] ?? '';
                return { name: key, ok: true, version: firstLine };
            }
            catch (err) {
                return { name: key, ok: false, version: null, error: err instanceof Error ? err.message : String(err) };
            }
        };
        const [ytdlp, aria2c, ffmpeg] = await Promise.all([
            probe('yt-dlp', CONFIG.paths.ytdlp, ['--version']),
            probe('aria2c', CONFIG.paths.aria2c, ['--version']),
            probe('ffmpeg', CONFIG.paths.ffmpeg, ['-version']),
        ]);
        let aria2Rpc = null;
        try {
            const v = await aria2Manager.call('aria2.getVersion');
            aria2Rpc = v.version;
        }
        catch {
            aria2Rpc = null;
        }
        const cookies = getCookieSyncStatus();
        res.status(200).json({
            ok: true,
            engines: [ytdlp, aria2c, ffmpeg],
            aria2Rpc,
            cookies: {
                syncedAt: cookies.syncedAt,
                count: cookies.count,
                browser: cookies.browser,
                path: syncedCookiePath(),
                exists: cookies.syncedAt !== null,
            },
            extension: snapshotExtensionStatus(),
        });
    })();
});
systemRouter.get('/storage', (req, res) => {
    void (async () => {
        const rawParam = typeof req.query.path === 'string' ? req.query.path : '';
        const target = path.resolve(rawParam.trim().length > 0 ? rawParam : settingsStore.getSettings().downloadsDir);
        // Walk up until an existing directory is found so non-existent target
        // subpaths still report the real capacity of their drive.
        let existing = target;
        for (;;) {
            if (fs.existsSync(existing))
                break;
            const parent = path.dirname(existing);
            if (parent === existing)
                break; // drive root reached
            existing = parent;
        }
        let exists = false;
        let writable = false;
        let totalBytes = null;
        let freeBytes = null;
        let usedBytes = null;
        try {
            exists = fs.existsSync(target) && fs.statSync(target).isDirectory();
        }
        catch {
            exists = false;
        }
        try {
            await fs.promises.access(existing, fs.constants.W_OK);
            writable = true;
        }
        catch {
            writable = false;
        }
        try {
            const stats = await fs.promises.statfs(existing);
            const bsize = Number(stats.bsize);
            totalBytes = bsize * Number(stats.blocks);
            freeBytes = bsize * Number(stats.bavail);
            usedBytes = totalBytes - freeBytes;
        }
        catch (err) {
            res.status(500).json({
                ok: false,
                error: `statfs failed: ${err instanceof Error ? err.message : String(err)}`,
                path: target,
                resolvedMountPath: existing,
                exists,
                writable,
                totalBytes: null,
                freeBytes: null,
                usedBytes: null,
            });
            return;
        }
        res.status(200).json({
            ok: true,
            path: target,
            resolvedMountPath: existing,
            exists,
            writable,
            totalBytes,
            freeBytes,
            usedBytes,
        });
    })();
});
// ---------------------------------------------------------------------------
// Open / reveal path: POST /api/system/open-path
// ---------------------------------------------------------------------------
const openPathSchema = z
    .object({
    path: z.string().min(1).max(2048),
    mode: z.enum(['reveal', 'open']),
})
    .strict();
systemRouter.post('/open-path', (req, res) => {
    const parsed = openPathSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
        res.status(400).json({ ok: false, error: `Validation error: ${parsed.error.issues[0]?.message ?? 'invalid'}` });
        return;
    }
    const targetPath = path.resolve(parsed.data.path);
    if (!fs.existsSync(targetPath)) {
        res.status(404).json({ ok: false, error: `Path not found: ${targetPath}` });
        return;
    }
    try {
        if (process.platform === 'win32') {
            if (parsed.data.mode === 'reveal') {
                // explorer /select expects a comma-prefixed argument; spawn without a
                // shell so the path is never interpreted by cmd.
                spawn('explorer.exe', ['/select,', targetPath], {
                    detached: true,
                    stdio: 'ignore',
                    windowsHide: true,
                }).unref();
            }
            else {
                // FileProtocolHandler avoids any cmd string interpolation entirely.
                spawn('rundll32', ['url.dll,FileProtocolHandler', targetPath], {
                    detached: true,
                    stdio: 'ignore',
                    windowsHide: true,
                }).unref();
            }
        }
        else {
            spawn('xdg-open', [parsed.data.mode === 'reveal' ? path.dirname(targetPath) : targetPath], {
                detached: true,
                stdio: 'ignore',
            }).unref();
        }
        res.status(200).json({ ok: true });
    }
    catch (err) {
        res.status(500).json({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
        });
    }
});
// ---------------------------------------------------------------------------
// Extension live cookie sync (Stage 8)
// ---------------------------------------------------------------------------
const syncCookiesSchema = z
    .object({
    netscapeCookies: z.string().min(1).max(524288),
    browser: z.string().max(64).optional(),
    count: z.number().int().min(0).max(100000).optional(),
})
    .strict();
/** POST /api/system/sync-cookies - persist the extension's Netscape jar. */
systemRouter.post('/sync-cookies', (req, res) => {
    const parsed = syncCookiesSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
        res.status(400).json({
            ok: false,
            error: `Validation error: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return;
    }
    try {
        const status = writeSyncedCookies(parsed.data.netscapeCookies, {
            browser: parsed.data.browser,
            count: parsed.data.count,
        });
        res.status(200).json({
            ok: true,
            syncedAt: status.syncedAt,
            count: status.count,
            browser: status.browser,
            path: syncedCookiePath(),
        });
    }
    catch (err) {
        res.status(500).json({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
        });
    }
});
/** GET /api/system/cookies-status - last extension sync info. */
systemRouter.get('/cookies-status', (_req, res) => {
    const status = getCookieSyncStatus();
    res.status(200).json({
        ok: true,
        syncedAt: status.syncedAt,
        count: status.count,
        browser: status.browser,
        path: syncedCookiePath(),
        exists: status.syncedAt !== null,
    });
});
