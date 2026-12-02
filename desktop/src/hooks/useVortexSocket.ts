import { useCallback, useEffect, useRef, useState } from 'react';
import { WS_URL } from '../types';
import type { DownloadItem, DownloadStats } from '../types';

export type WsStatus = 'connecting' | 'online' | 'offline';

interface SocketState {
  status: WsStatus;
  downloads: DownloadItem[];
  stats: DownloadStats;
}

/** Zeroed aggregate used before the first frame arrives. */
const EMPTY_STATS: DownloadStats = {
  totalDownloadBps: 0,
  totalUploadBps: 0,
  activeCount: 0,
  queuedCount: 0,
};

/**
 * Aggregate throughput/queue counts for the status bar and sidebar badge.
 * Only used as a fallback when a frame arrives without `stats`.
 */
function computeStats(items: DownloadItem[]): DownloadStats {
  let totalDownloadBps = 0;
  let totalUploadBps = 0;
  let activeCount = 0;
  let queuedCount = 0;

  for (const item of items) {
    if (item.status === 'queued') queuedCount += 1;
    if (
      item.status === 'downloading' ||
      item.status === 'merging' ||
      item.status === 'fetching_meta'
    ) {
      activeCount += 1;
      totalDownloadBps += item.speedBytesPerSec || 0;
      totalUploadBps += item.uploadSpeedBps ?? item.torrent?.uploadSpeedBytesPerSec ?? 0;
    }
  }

  return { totalDownloadBps, totalUploadBps, activeCount, queuedCount };
}

function sameStats(a: DownloadStats, b: DownloadStats): boolean {
  return (
    a.totalDownloadBps === b.totalDownloadBps &&
    a.totalUploadBps === b.totalUploadBps &&
    a.activeCount === b.activeCount &&
    a.queuedCount === b.queuedCount
  );
}

/**
 * Merge a delta batch into the item list.
 *
 * Only entries that actually changed get a new object, and the array is copied
 * at most once. Preserving object identity for untouched rows is what lets
 * `React.memo` on the card skip them, so a progress tick for one download
 * re-renders one card instead of the whole list.
 */
function mergeBatch(prev: DownloadItem[], batch: DownloadItem[]): DownloadItem[] {
  let next: DownloadItem[] | null = null;
  const positions = new Map<string, number>();
  for (let i = 0; i < prev.length; i++) positions.set(prev[i].id, i);

  const additions: DownloadItem[] = [];

  for (const incoming of batch) {
    const at = positions.get(incoming.id);
    if (at === undefined) {
      additions.push(incoming);
      continue;
    }
    const current = (next ?? prev)[at];
    if (current === incoming) continue;
    if (current.updatedAt === incoming.updatedAt && current.status === incoming.status) {
      continue;
    }
    if (next === null) next = prev.slice();
    next[at] = incoming;
  }

  if (additions.length > 0) {
    if (next === null) next = prev.slice();
    next = additions.concat(next);
  }

  return next ?? prev;
}

/**
 * Real-time download state over the backend WebSocket with auto-reconnect.
 *
 * Wire contract:
 *   downloads:snapshot / downloads:state  -> full list + stats (structural change)
 *   downloads:progress                    -> { items: [...] } delta only
 *   downloads:stats                       -> { stats } aggregate only
 */
export function useVortexSocket(): SocketState {
  const [status, setStatus] = useState<WsStatus>('connecting');
  const [downloads, setDownloads] = useState<DownloadItem[]>([]);
  const [stats, setStats] = useState<DownloadStats>(EMPTY_STATS);
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectTimer = useRef<number | null>(null);
  const retryRef = useRef(0);
  const mountedRef = useRef(true);

  const applyStats = useCallback((incoming: DownloadStats | undefined) => {
    if (!incoming) return;
    setStats((prev) => (sameStats(prev, incoming) ? prev : incoming));
  }, []);

  const applyEvent = useCallback(
    (type: string, payload: Record<string, unknown>) => {
      const item = payload.item as DownloadItem | undefined;

      switch (type) {
        case 'downloads:snapshot':
        case 'downloads:state': {
          const items = payload.items as DownloadItem[];
          if (Array.isArray(items)) {
            setDownloads((prev) => (prev.length === items.length ? mergeBatch(prev, items) : items));
            applyStats((payload.stats as DownloadStats | undefined) ?? computeStats(items));
          }
          break;
        }

        case 'downloads:stats': {
          applyStats(payload.stats as DownloadStats | undefined);
          break;
        }

        case 'downloads:progress': {
          const batch = payload.items as DownloadItem[] | undefined;
          if (Array.isArray(batch) && batch.length > 0) {
            setDownloads((prev) => mergeBatch(prev, batch));
          } else if (item) {
            setDownloads((prev) => mergeBatch(prev, [item]));
          }
          break;
        }

        case 'downloads:added':
        case 'downloads:updated': {
          if (item) setDownloads((prev) => mergeBatch(prev, [item]));
          break;
        }

        case 'downloads:removed': {
          const id = (payload.id as string) ?? item?.id;
          if (id) setDownloads((prev) => (prev.some((d) => d.id === id) ? prev.filter((d) => d.id !== id) : prev));
          break;
        }

        default:
          break;
      }
    },
    [applyStats]
  );

  const connect = useCallback(() => {
    if (!mountedRef.current) return;
    setStatus('connecting');

    let socket: WebSocket;
    try {
      socket = new WebSocket(WS_URL);
    } catch {
      scheduleReconnect();
      return;
    }
    socketRef.current = socket;

    socket.onopen = () => {
      retryRef.current = 0;
      if (!mountedRef.current) return;
      setStatus('online');
    };

    socket.onmessage = (event) => {
      if (!mountedRef.current) return;
      try {
        const msg = JSON.parse(String(event.data)) as { type: string } & Record<string, unknown>;
        if (msg && typeof msg.type === 'string') applyEvent(msg.type, msg);
      } catch {
        /* malformed frame - ignore */
      }
    };

    socket.onclose = () => {
      socketRef.current = null;
      if (mountedRef.current) setStatus('offline');
      scheduleReconnect();
    };

    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    };
  }, [applyEvent]);

  const scheduleReconnect = useCallback(() => {
    if (reconnectTimer.current !== null || !mountedRef.current) return;
    const delay = Math.min(500 * Math.pow(2, retryRef.current), 5000);
    retryRef.current += 1;
    reconnectTimer.current = window.setTimeout(() => {
      reconnectTimer.current = null;
      connect();
    }, delay);
  }, [connect]);

  useEffect(() => {
    mountedRef.current = true;
    connect();
    return () => {
      mountedRef.current = false;
      if (reconnectTimer.current !== null) {
        window.clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      const socket = socketRef.current;
      if (socket) {
        socket.onclose = null;
        socket.onerror = null;
        socket.onmessage = null;
        try {
          socket.close();
        } catch {
          /* ignore */
        }
        socketRef.current = null;
      }
    };
  }, [connect]);

  return { status, downloads, stats };
}
