import { useMemo, useRef } from 'react';
import { motion } from 'framer-motion';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { formatSpeedShort } from '../utils/format';
import type { DownloadStats } from '../types';
import type { WsStatus } from '../hooks/useVortexSocket';

interface StatusBarProps {
  status: WsStatus;
  stats: DownloadStats;
}

const HISTORY_LEN = 48;
const GRAPH_W = 64;
const GRAPH_H = 12;

/**
 * Throughput sparkline. Keeps a rolling window of download rates and draws a
 * normalised polyline — no chart library, no canvas, one SVG path per update.
 */
function useThroughputHistory(bps: number): number[] {
  const history = useRef<number[]>([]);

  if (history.current.length === 0) history.current = new Array(HISTORY_LEN).fill(0);

  // Push once per distinct sample. `bps` changes on every stats frame.
  const last = useRef(-1);
  if (bps !== last.current) {
    last.current = bps;
    history.current.push(bps);
    if (history.current.length > HISTORY_LEN) history.current.shift();
  }

  return history.current;
}

export default function StatusBar({ status, stats }: StatusBarProps) {
  const online = status === 'online';
  const label = online ? 'Connected' : status === 'connecting' ? 'Connecting...' : 'Offline';
  const dot = online ? 'bg-ok' : status === 'connecting' ? 'bg-warn' : 'bg-err';

  const samples = useThroughputHistory(stats.totalDownloadBps);

  const spark = useMemo(() => {
    const peak = Math.max(1, ...samples);
    const step = GRAPH_W / (HISTORY_LEN - 1);
    return samples
      .map((value, i) => {
        const x = (i * step).toFixed(2);
        const y = (GRAPH_H - (value / peak) * (GRAPH_H - 1)).toFixed(2);
        return `${i === 0 ? 'M' : 'L'}${x},${y}`;
      })
      .join(' ');
  }, [samples]);

  return (
    <footer className="amg-carbon-bar relative z-20 flex h-8 shrink-0 select-none items-center justify-between overflow-hidden border-t border-line bg-canvas/85 px-3 text-[11.5px] backdrop-blur">
      <div className="flex items-center gap-3">
        <span className="flex items-center gap-1.5 rounded-full border border-line bg-surface px-2 py-px">
          <span className={`status-dot ${dot}`} />
          <span className={online ? 'text-sub' : 'text-warn'}>{label}</span>
        </span>
        {stats.activeCount > 0 ? (
          <span className="flex items-center gap-1.5">
            <motion.span
              className="status-dot bg-accent"
              animate={{ opacity: [1, 0.25, 1] }}
              transition={{ duration: 1.4, repeat: Infinity, ease: 'easeInOut' }}
            />
            <span className="mono tabular text-muted">
              Active: <span className="text-ink font-medium">{stats.activeCount}</span> &middot; Queued:{' '}
              <span className="text-ink font-medium">{stats.queuedCount}</span>
            </span>
          </span>
        ) : (
          <span className="mono tabular text-muted">
            Active: {stats.activeCount} &middot; Queued: {stats.queuedCount}
          </span>
        )}
      </div>
      <div className="flex items-center gap-3">
        <svg
          width={GRAPH_W}
          height={GRAPH_H}
          viewBox={`0 0 ${GRAPH_W} ${GRAPH_H}`}
          className="overflow-visible"
          aria-hidden
          title="Download throughput, last 48 samples"
        >
          <defs>
            <linearGradient id="spark-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#EF233C" stopOpacity="0.45" />
              <stop offset="100%" stopColor="#EF233C" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path
            d={`${spark} L${GRAPH_W},${GRAPH_H} L0,${GRAPH_H} Z`}
            fill="url(#spark-fill)"
            stroke="none"
          />
          <path
            d={spark}
            fill="none"
            stroke="#EF233C"
            strokeWidth="1.1"
            strokeLinejoin="round"
            strokeLinecap="round"
            opacity={stats.activeCount > 0 ? 0.95 : 0.35}
          />
        </svg>
        <motion.span
          key={Math.round(stats.totalDownloadBps)}
          initial={{ opacity: 0.65 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.18 }}
          className="mono tabular flex items-center gap-1 text-ink font-medium"
        >
          <ArrowDown className="h-[10px] w-[10px] text-[#EF233C]" strokeWidth={2.2} />
          {formatSpeedShort(stats.totalDownloadBps)}
        </motion.span>
        <span className="mono tabular flex items-center gap-1 text-sub">
          <ArrowUp className="h-[10px] w-[10px] text-[#F59E0B]" strokeWidth={2.2} />
          {formatSpeedShort(stats.totalUploadBps)}
        </span>
        <span className="hidden text-muted md:inline">Ctrl+V to grab link</span>
      </div>
    </footer>
  );
}
