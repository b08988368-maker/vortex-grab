import { useCallback, useEffect, useRef, useState } from 'react';
import { BACKEND_BASE, type StorageInfo } from '../types';

const DEFAULT_REFRESH_MS = 30_000;

/**
 * Polls `GET /api/system/storage` for the sidebar storage card.
 *
 * The shipped hook fetches immediately, re-fetches on a timer tick, and nulls
 * the result when the payload carries no numeric `totalBytes` (backend offline,
 * or the probe failed on the target volume). It never surfaces an error - a
 * missing disk simply renders "- free" in the UI.
 */
export function useStorage(path: string | null, refreshMs = DEFAULT_REFRESH_MS) {
  const [storage, setStorage] = useState<StorageInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const mounted = useRef(true);

  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const query = path ? `?path=${encodeURIComponent(path)}` : '';
    setLoading(true);

    void (async () => {
      try {
        const data = (await (
          await fetch(`${BACKEND_BASE}/api/system/storage${query}`)
        ).json()) as StorageInfo & { ok?: boolean };
        if (cancelled) return;
        setStorage(data && typeof data.totalBytes === 'number' ? data : null);
      } catch {
        if (!cancelled) setStorage(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [path, tick]);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((t) => t + 1), refreshMs);
    return () => window.clearInterval(timer);
  }, [refreshMs]);

  return { storage, loading, refresh };
}

/**
 * Short label for the volume a downloads directory lives on.
 * `C:\Users\x\Downloads` -> "Downloads (C:)"; anything unparseable -> "Downloads".
 */
export function driveLabel(dir: string | null | undefined): string {
  if (!dir) return 'Disk';
  const match = /^([A-Za-z]):/.exec(dir);
  return match ? `Downloads (${match[1].toUpperCase()}:)` : 'Downloads';
}
