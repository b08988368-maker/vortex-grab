import { Router } from 'express';
import { z } from 'zod';
import { linkGrabber } from '../services/linkGrabber.js';
export const grabRouter = Router();
// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------
export const grabBodySchema = z.object({
    url: z.string().min(1).max(4096),
    referer: z.string().url().optional(),
    userAgent: z.string().max(512).optional(),
    /** Raw `a=1; b=2` cookie header from the browser. Used to probe
     *  CDN/auth-protected media (e.g. Google AI Studio *.run.app streams).
     *  Never echoed back in the response. */
    cookie: z.string().max(32768).optional(),
    bypassCache: z.boolean().optional(),
});
export const batchBodySchema = z.object({
    urls: z.array(z.string().min(1).max(4096)).min(1).max(10),
    referer: z.string().url().optional(),
    userAgent: z.string().max(512).optional(),
});
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function zodErrorMessage(err) {
    const first = err.issues[0];
    if (!first)
        return 'Validation error';
    const path = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
    return `${path}${first.message}`;
}
function isInvalidProtocolError(err) {
    const message = err instanceof Error ? err.message : String(err);
    return /unsupported url protocol/i.test(message) || /invalid url/i.test(message);
}
// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
grabRouter.post('/grab', (req, res) => {
    void (async () => {
        const parsed = grabBodySchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: `Validation error: ${zodErrorMessage(parsed.error)}` });
            return;
        }
        try {
            const response = await linkGrabber.grab(parsed.data);
            res.status(200).json({
                ok: true,
                cached: response.cached,
                durationMs: response.durationMs,
                result: response.result,
            });
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (isInvalidProtocolError(err)) {
                res.status(400).json({ ok: false, error: message });
                return;
            }
            res.status(422).json({ ok: false, error: message });
        }
    })();
});
grabRouter.post('/grab/batch', (req, res) => {
    void (async () => {
        const parsed = batchBodySchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ ok: false, error: `Validation error: ${zodErrorMessage(parsed.error)}` });
            return;
        }
        try {
            const items = await linkGrabber.grabBatch(parsed.data.urls, {
                ...(parsed.data.referer ? { referer: parsed.data.referer } : {}),
                ...(parsed.data.userAgent ? { userAgent: parsed.data.userAgent } : {}),
            });
            res.status(200).json({ ok: true, items });
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            res.status(422).json({ ok: false, error: message });
        }
    })();
});
grabRouter.delete('/grab/cache', (_req, res) => {
    linkGrabber.clearCache();
    res.status(200).json({ ok: true });
});
