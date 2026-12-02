import { Router } from 'express';
import { z } from 'zod';
import { aria2Manager } from '../services/aria2Manager.js';
import { settingsStore } from '../services/settingsStore.js';
export const settingsRouter = Router();
const patchSettingsSchema = z
    .object({
    // `downloadsDir` is the canonical key; `downloadDir` is an accepted alias.
    downloadsDir: z.string().min(1).max(1024).optional(),
    downloadDir: z.string().min(1).max(1024).optional(),
    maxConcurrentDownloads: z.number().int().min(1).max(8).optional(),
    organizeByType: z.boolean().optional(),
    speedLimitKbps: z.number().int().min(0).max(10 * 1024 * 1024).optional(),
    cookiesFromBrowser: z
        .enum(['extension', 'none', 'chrome', 'edge', 'brave', 'firefox'])
        .nullable()
        .optional(),
    cookiesFilePath: z.string().max(1024).nullable().optional(),
    autoGrabClipboard: z.boolean().optional(),
    closeToTray: z.boolean().optional(),
    // Stage 7 additive OS / IDM flags.
    startWithWindows: z.boolean().optional(),
    startMinimized: z.boolean().optional(),
    minimizeToTray: z.boolean().optional(),
    showConfirmPopup: z.boolean().optional(),
    showCompletionPopup: z.boolean().optional(),
    desktopNotifications: z.boolean().optional(),
    interceptAllDownloads: z.boolean().optional(),
})
    .strict();
function zodErrorMessage(err) {
    const first = err.issues[0];
    if (!first)
        return 'Validation error';
    const path = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
    return `${path}${first.message}`;
}
settingsRouter.get('/', (_req, res) => {
    res.status(200).json({ ok: true, settings: settingsStore.getSettings() });
});
settingsRouter.patch('/', (req, res) => {
    const parsed = patchSettingsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
        res
            .status(400)
            .json({ ok: false, error: `Validation error: ${zodErrorMessage(parsed.error)}` });
        return;
    }
    try {
        const payload = { ...parsed.data };
        // Coerce the legacy nullable cookie form into the new 'none' enum.
        if (payload.cookiesFromBrowser === null)
            payload.cookiesFromBrowser = 'none';
        const before = settingsStore.getSettings();
        const settings = settingsStore.updateSettings(payload);
        // Live speed-limit + concurrency propagation to the running aria2 daemon.
        const speedChanged = settings.speedLimitKbps !== before.speedLimitKbps ||
            settings.maxConcurrentDownloads !== before.maxConcurrentDownloads;
        if (speedChanged && aria2Manager.isRunning()) {
            const limit = settings.speedLimitKbps > 0 ? `${settings.speedLimitKbps}K` : '0';
            void aria2Manager
                .call('aria2.changeGlobalOption', [
                {
                    'max-overall-download-limit': limit,
                    'max-concurrent-downloads': String(settings.maxConcurrentDownloads),
                },
            ])
                .catch(() => {
                /* daemon may have stopped between the check and the call */
            });
        }
        res.status(200).json({ ok: true, settings });
    }
    catch (err) {
        res.status(422).json({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
        });
    }
});
