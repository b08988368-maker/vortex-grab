import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Router } from 'express';
import { z } from 'zod';
import { downloadManager } from '../services/downloadManager.js';
export const downloadsRouter = Router();
const createDownloadSchema = z.object({
    url: z.string().min(1).max(4096),
    title: z.string().max(300).optional(),
    thumbnail: z.string().max(4096).nullable().optional(),
    kind: z
        .enum(['video_platform', 'hls_stream', 'direct_file', 'torrent_magnet', 'torrent_file'])
        .optional(),
    qualityId: z.string().max(256).optional(),
    qualityLabel: z.string().max(256).optional(),
    ext: z.string().max(16).optional(),
    mime: z.string().max(256).optional(),
    directUrl: z.string().max(4096).optional(),
    // `outputDir` (new) and `saveDir` (legacy) are both accepted.
    outputDir: z.string().min(1).max(1024).optional(),
    saveDir: z.string().min(1).max(1024).optional(),
    torrentBase64: z.string().min(1).max(40 * 1024 * 1024).optional(),
    headers: z
        .object({
        referer: z.string().max(2048).optional(),
        userAgent: z.string().max(512).optional(),
        cookie: z.string().max(32768).optional(),
    })
        .optional(),
    /** Queue without starting ("Download Later"). */
    startPaused: z.boolean().optional(),
});
const torrentFileSchema = z.object({
    filename: z.string().min(1),
    contentBase64: z.string().min(1),
    outputDir: z.string().min(1).max(1024).optional(),
    saveDir: z.string().min(1).max(1024).optional(),
});
function zodErrorMessage(err) {
    const first = err.issues[0];
    if (!first)
        return 'Validation error';
    const pathStr = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
    return `${pathStr}${first.message}`;
}
downloadsRouter.get('/', (_req, res) => {
    res.status(200).json({ ok: true, items: downloadManager.getSnapshotForApi() });
});
downloadsRouter.post('/', (req, res) => {
    void (async () => {
        const parsed = createDownloadSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: `Validation error: ${zodErrorMessage(parsed.error)}` });
            return;
        }
        try {
            const item = await downloadManager.enqueue(parsed.data);
            res.status(201).json({ ok: true, item });
        }
        catch (err) {
            res.status(422).json({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    })();
});
downloadsRouter.post('/torrent-file', (req, res) => {
    void (async () => {
        const parsed = torrentFileSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: `Validation error: ${zodErrorMessage(parsed.error)}` });
            return;
        }
        try {
            const item = await downloadManager.enqueueTorrentBase64({
                filename: parsed.data.filename,
                contentBase64: parsed.data.contentBase64,
                ...(parsed.data.outputDir ?? parsed.data.saveDir
                    ? { saveDir: parsed.data.outputDir ?? parsed.data.saveDir }
                    : {}),
            });
            res.status(201).json({ ok: true, item });
        }
        catch (err) {
            res.status(422).json({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    })();
});
downloadsRouter.get('/stats', (_req, res) => {
    res.status(200).json({ ok: true, stats: downloadManager.getStats() });
});
downloadsRouter.post('/pause-all', (req, res) => {
    void (async () => {
        const count = await downloadManager.pauseAll();
        res.status(200).json({ ok: true, count });
    })();
});
downloadsRouter.post('/resume-all', (req, res) => {
    void (async () => {
        const count = await downloadManager.resumeAll();
        res.status(200).json({ ok: true, count });
    })();
});
downloadsRouter.post('/:id/pause', (req, res) => {
    void (async () => {
        const item = await downloadManager.pause(req.params.id);
        if (!item) {
            res.status(404).json({ ok: false, error: 'Download not found' });
            return;
        }
        res.status(200).json({ ok: true, item });
    })();
});
downloadsRouter.post('/:id/resume', (req, res) => {
    void (async () => {
        const item = await downloadManager.resume(req.params.id);
        if (!item) {
            res.status(404).json({ ok: false, error: 'Download not found' });
            return;
        }
        res.status(200).json({ ok: true, item });
    })();
});
downloadsRouter.post('/:id/retry', (req, res) => {
    void (async () => {
        const item = await downloadManager.retry(req.params.id);
        if (!item) {
            res.status(404).json({ ok: false, error: 'Download not found' });
            return;
        }
        res.status(200).json({ ok: true, item });
    })();
});
downloadsRouter.delete('/:id', (req, res) => {
    void (async () => {
        // Both `deleteFile` (Stage 6) and `deleteFiles` (Stage 3) are accepted.
        const deleteFiles = req.query.deleteFile === 'true' || req.query.deleteFiles === 'true';
        const removed = await downloadManager.remove(req.params.id, deleteFiles);
        if (!removed) {
            res.status(404).json({ ok: false, error: 'Download not found' });
            return;
        }
        res.status(200).json({ ok: true, id: req.params.id });
    })();
});
downloadsRouter.post('/:id/reconcile', (req, res) => {
    const item = downloadManager.getItem(req.params.id);
    if (!item) {
        res.status(404).json({ ok: false, error: 'Download not found' });
        return;
    }
    const resolved = downloadManager.reconcileFilePath(item);
    res.status(200).json({
        ok: true,
        filePath: resolved,
        saveDir: path.resolve(item.saveDir),
    });
});
downloadsRouter.post('/:id/open-folder', (req, res) => {
    const item = downloadManager.getItem(req.params.id);
    if (!item) {
        res.status(404).json({ ok: false, error: 'Download not found' });
        return;
    }
    // Heal a stale filePath (merged/renamed output) before asking Explorer.
    const resolvedFile = downloadManager.reconcileFilePath(item);
    try {
        if (resolvedFile && fs.existsSync(resolvedFile)) {
            // Verbatim /select,"<path>" is the only form that reliably highlights
            // files containing spaces, brackets, commas or Unicode.
            // NOTE: NO windowsHide - explorer.exe maps it to SW_HIDE, which opens
            // the window invisibly (the classic "nothing happens" bug).
            spawn('explorer.exe', [`/select,"${resolvedFile}"`], {
                detached: true,
                stdio: 'ignore',
                windowsVerbatimArguments: true,
            }).unref();
        }
        else if (fs.existsSync(item.saveDir)) {
            spawn('explorer.exe', [path.resolve(item.saveDir)], {
                detached: true,
                stdio: 'ignore',
            }).unref();
        }
        else {
            res.status(404).json({ ok: false, error: 'File and folder not found on disk' });
            return;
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
downloadsRouter.post('/:id/open-file', (req, res) => {
    const item = downloadManager.getItem(req.params.id);
    if (!item) {
        res.status(404).json({ ok: false, error: 'Download not found' });
        return;
    }
    // Heal a stale filePath (merged/renamed output) before handing off to the OS.
    const resolvedFile = downloadManager.reconcileFilePath(item);
    if (!resolvedFile || !fs.existsSync(resolvedFile)) {
        res.status(404).json({ ok: false, error: 'File not found on disk' });
        return;
    }
    try {
        // rundll32 url.dll,FileProtocolHandler silently fails on paths containing
        // #, %, &, [id6] brackets. PowerShell Invoke-Item -LiteralPath via an env
        // var has zero quoting/injection surface and opens EVERY path verbatim.
        spawn('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-Command',
            'Invoke-Item -LiteralPath $env:VORTEX_TARGET',
        ], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: { ...process.env, VORTEX_TARGET: resolvedFile },
        }).unref();
        res.status(200).json({ ok: true, filePath: resolvedFile });
    }
    catch (err) {
        res.status(500).json({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
        });
    }
});
