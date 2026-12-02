import { Download, Link2, Puzzle, Settings } from 'lucide-react';
import { motion } from 'framer-motion';
import type { DownloadStats, ExtensionStatus } from '../types';
import { driveLabel, useStorage } from '../hooks/useStorage';

export type ViewKey = 'downloads' | 'grabber' | 'settings';

interface SidebarProps {
  active: ViewKey;
  onChange: (view: ViewKey) => void;
  stats: DownloadStats;
  downloadsDir: string | null;
  /** Emitted when the user clicks the pinned Disk Storage widget. */
  onOpenStorageSettings: () => void;
  /** Live browser-extension heartbeat, or null before the first poll lands. */
  extensionStatus: ExtensionStatus | null;
  /** Emitted when the user clicks the Extension Status pill. */
  onOpenExtensionGuide: () => void;
}

const NAV: { key: ViewKey; label: string; icon: typeof Download }[] = [
  { key: 'downloads', label: 'Downloads', icon: Download },
  { key: 'grabber', label: 'Link Grabber', icon: Link2 },
  { key: 'settings', label: 'Settings', icon: Settings },
];

function storageBar(free: number | null, total: number | null): { pct: number; color: string } {
  if (!free || !total || total <= 0) return { pct: 0, color: 'bg-accent' };
  const freePct = (free / total) * 100;
  if (free < 5 * 1024 * 1024 * 1024) return { pct: freePct, color: 'bg-err' };
  if (freePct < 10) return { pct: freePct, color: 'bg-warn' };
  return { pct: freePct, color: 'bg-accent' };
}

function gb(n: number): string {
  const value = n / (1024 * 1024 * 1024);
  if (value >= 100) return value.toFixed(0);
  if (value >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

export default function Sidebar({
  active,
  onChange,
  stats,
  downloadsDir,
  onOpenStorageSettings,
  extensionStatus,
  onOpenExtensionGuide,
}: SidebarProps) {
  const { storage } = useStorage(downloadsDir);
  const bar = storageBar(storage?.freeBytes ?? null, storage?.totalBytes ?? null);
  const free = storage?.freeBytes ?? null;
  const total = storage?.totalBytes ?? null;
  const linked = extensionStatus?.linked === true;

  return (
    <nav className="flex h-full w-[232px] shrink-0 flex-col overflow-hidden border-r border-line bg-surface">
      <div className="flex flex-col gap-px p-2">
        {NAV.map((entry) => {
          const Icon = entry.icon;
          const isActive = active === entry.key;
          const badge =
            entry.key === 'downloads'
              ? stats.activeCount + stats.queuedCount
              : null;
          return (
            <motion.button
              key={entry.key}
              type="button"
              onClick={() => onChange(entry.key)}
              whileHover={{ x: 4 }}
              whileTap={{ scale: 0.98 }}
              transition={{ type: 'spring', stiffness: 520, damping: 34 }}
              className={`group relative flex h-[38px] items-center gap-2.5 rounded-md px-2.5 text-[13px] transition-colors ${
                isActive ? 'font-medium text-ink' : 'text-sub hover:text-ink'
              }`}
            >
              {isActive && (
                <motion.span
                  layoutId="navActivePill"
                  className="absolute inset-0 overflow-hidden rounded-md bg-white/[0.07]"
                  transition={{ type: 'spring', stiffness: 500, damping: 32 }}
                >
                  {/* AMG Red Caliper Strip */}
                  <span className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r bg-accent shadow-[0_0_14px_#EF233C]" />
                </motion.span>
              )}
              <Icon
                className={`relative z-10 h-4 w-4 ${isActive ? 'text-ink' : 'text-muted group-hover:text-sub'}`}
                strokeWidth={1.9}
              />
              <span className={`relative z-10 flex-1 text-left ${isActive ? '' : 'group-hover:text-ink'}`}>
                {entry.label}
              </span>
              {badge !== null && badge > 0 && (
                <span className="mono relative z-10 flex items-center gap-1 rounded bg-accent/15 px-1.5 text-[10.5px] leading-[17px] text-accentGlow">
                  <span className="relative flex h-1 w-1">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-75" />
                    <span className="relative inline-flex h-1 w-1 rounded-full bg-accent" />
                  </span>
                  {badge}
                </span>
              )}
            </motion.button>
          );
        })}
      </div>

      {/* Extension Status pill */}
      <motion.button
        type="button"
        onClick={onOpenExtensionGuide}
        whileHover={{ y: -1 }}
        transition={{ type: 'spring', stiffness: 420, damping: 30 }}
        title={linked ? 'Browser extension linked' : 'Link the browser extension'}
        className={`mx-2 mb-2 flex items-center gap-2 rounded-md border px-2.5 py-2 text-left transition ${
          linked
            ? 'border-ok/25 bg-ok/[0.06] hover:border-ok/40'
            : 'border-warn/25 bg-warn/[0.06] hover:border-warn/40'
        }`}
      >
        <span className="relative flex h-2 w-2 shrink-0">
          {!linked && (
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-warn opacity-75" />
          )}
          <span
            className={`relative inline-flex h-2 w-2 rounded-full ${linked ? 'bg-ok' : 'bg-warn'}`}
          />
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={`block truncate text-[11px] font-medium leading-[15px] ${
              linked ? 'text-ok' : 'text-warn'
            }`}
          >
            {linked ? 'Extension Linked' : 'Link Browser Extension'}
          </span>
          <span className="mono block truncate text-[10px] leading-[13px] text-muted">
            {linked && extensionStatus?.browser
              ? `${extensionStatus.browser}${extensionStatus.version ? ` v${extensionStatus.version}` : ''}`
              : 'Setup guide'}
          </span>
        </span>
        <Puzzle
          className={`h-3.5 w-3.5 shrink-0 ${linked ? 'text-ok/70' : 'text-warn/70'}`}
          strokeWidth={1.9}
        />
      </motion.button>

      {/* Pinned Disk Storage widget */}
      <motion.button
        type="button"
        onClick={onOpenStorageSettings}
        whileHover={{ y: -1 }}
        transition={{ type: 'spring', stiffness: 420, damping: 30 }}
        title="Open Storage Settings"
        className="amg-carbon-bar mx-2 mb-2 mt-auto rounded-md border border-line bg-canvas p-3 text-left transition hover:border-accent/35 hover:shadow-[0_0_18px_-10px_rgba(239,35,60,0.55)]"
      >
        <p className="clamp-1 text-[11px] font-medium text-sub">
          {driveLabel(downloadsDir)}
        </p>
        <p className="mono mt-0.5 text-[11px] leading-[16px] text-ink">
          {free !== null ? `${gb(free)} GB free` : '— free'}
          {total !== null && <span className="text-muted"> of {gb(total)} GB</span>}
        </p>
        <div className="mt-2 h-[5px] overflow-hidden rounded-full bg-elevated">
          <motion.div
            className={`h-full rounded-full ${bar.color}`}
            initial={{ width: 0 }}
            animate={{ width: `${Math.min(100, Math.max(2, bar.pct))}%` }}
            transition={{ duration: 0.55, ease: [0.22, 1, 0.36, 1] }}
          />
        </div>
      </motion.button>
    </nav>
  );
}
