import { memo, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowDownToLine, ClipboardPaste, PauseCircle, PlayCircle, Search, XCircle } from 'lucide-react';
import type { DownloadItem } from '../types';
import DownloadCard from './DownloadCard';

export type DownloadsFilter = 'all' | 'active' | 'completed' | 'torrents';

const FILTERS: { key: DownloadsFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'active', label: 'Active' },
  { key: 'completed', label: 'Completed' },
  { key: 'torrents', label: 'Torrents' },
];

export function matchesFilter(item: DownloadItem, filter: DownloadsFilter): boolean {
  if (filter === 'completed') return item.status === 'completed';
  if (filter === 'torrents') return item.kind === 'torrent_magnet' || item.kind === 'torrent_file';
  if (filter === 'active') {
    return (
      item.status === 'queued' ||
      item.status === 'fetching_meta' ||
      item.status === 'downloading' ||
      item.status === 'merging' ||
      item.status === 'paused'
    );
  }
  return true;
}

function isActive(item: DownloadItem): boolean {
  return (
    item.status === 'downloading' ||
    item.status === 'queued' ||
    item.status === 'fetching_meta' ||
    item.status === 'merging'
  );
}

interface Props {
  downloads: DownloadItem[];
  filter: DownloadsFilter;
  onFilterChange: (filter: DownloadsFilter) => void;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onRetry: (id: string) => void;
  onRemove: (id: string, deleteFiles: boolean) => void;
  onOpenFolder: (id: string) => void;
  onOpenFile: (id: string) => void;
  onPauseAll: () => void;
  onResumeAll: () => void;
  onClearCompleted: () => void;
  onAddTorrent: () => void;
  onPasteGrab: () => void;
  /** Hand a typed/pasted URL to the grabber view instead of queueing directly. */
  onGrabUrl: (url: string) => void;
}

export default memo(function DownloadsListView(props: Props) {
  const [search, setSearch] = useState('');
  const normalized = search.trim().toLowerCase();

  const visible = useMemo(() => {
    return props.downloads
      .filter((d) => matchesFilter(d, props.filter))
      .filter(
        (d) =>
          normalized.length === 0 ||
          d.title.toLowerCase().includes(normalized) ||
          (d.filePath ?? d.outputDir ?? d.saveDir).toLowerCase().includes(normalized)
      );
  }, [props.downloads, props.filter, normalized]);

  const counts = useMemo(() => {
    const map: Record<DownloadsFilter, number> = { all: props.downloads.length, active: 0, completed: 0, torrents: 0 };
    for (const d of props.downloads) {
      if (matchesFilter(d, 'active')) map.active += 1;
      if (matchesFilter(d, 'completed')) map.completed += 1;
      if (matchesFilter(d, 'torrents')) map.torrents += 1;
    }
    return map;
  }, [props.downloads]);

  const hasActive = props.downloads.some(isActive);
  const hasPaused = props.downloads.some((d) => d.status === 'paused');
  const hasCompleted = props.downloads.some(
    (d) => d.status === 'completed' || d.status === 'cancelled'
  );
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      {/* 2-tier toolbar: header row (filters + search), action row (bulk ops) */}
      <div className="shrink-0 border-b border-line px-4 pb-2.5 pt-2.5">
        {/* Tier 1 - filters + search */}
        <div className="flex h-9 items-center gap-2">
          <div className="relative flex shrink-0 items-center gap-0.5 rounded-md border border-line bg-surface p-0.5">
            {FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => props.onFilterChange(f.key)}
                className={
                  'relative shrink-0 whitespace-nowrap rounded px-2.5 py-[4px] text-[12.5px] transition ' +
                  (props.filter === f.key ? 'font-medium text-ink' : 'text-sub hover:text-ink')
                }
              >
                {props.filter === f.key && (
                  <motion.span
                    layoutId="filterTabIndicator"
                    className="absolute inset-0 rounded border-b-2 border-accent bg-elevated shadow-[0_6px_14px_-10px_rgba(239,35,60,0.8)]"
                    transition={{ type: 'spring', stiffness: 520, damping: 34 }}
                  />
                )}
                <span className="relative z-10">
                  {f.label}
                  {counts[f.key] > 0 && (
                    <span className="mono ml-1 text-[10.5px] text-muted">{counts[f.key]}</span>
                  )}
                </span>
              </button>
            ))}
          </div>

          <div className="relative min-w-[160px] flex-1">
            <Search
              className="pointer-events-none absolute left-2 top-1/2 h-[13px] w-[13px] -translate-y-1/2 text-muted"
              strokeWidth={2}
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search downloads"
              className="input !py-[5px] pl-[26px] !text-[12.5px]"
              spellCheck={false}
            />
          </div>
        </div>

        {/* Tier 2 - actions */}
        <div className="mt-1.5 flex h-9 items-center gap-1.5">
          <button
            type="button"
            onClick={props.onPasteGrab}
            className="btn-secondary h-9 shrink-0 whitespace-nowrap !px-3 !py-0 !text-[12.5px]"
          >
            <ClipboardPaste className="h-3 w-3 shrink-0" strokeWidth={1.9} />
            + Grab Link
          </button>
          <button
            type="button"
            onClick={props.onAddTorrent}
            className="btn-secondary h-9 shrink-0 whitespace-nowrap !px-3 !py-0 !text-[12.5px]"
          >
            <ArrowDownToLine className="h-3 w-3 shrink-0" strokeWidth={1.9} />
            + .torrent
          </button>
          <div className="min-w-2 flex-1" />
          <button
            type="button"
            onClick={props.onPauseAll}
            disabled={!hasActive}
            className="btn-secondary h-9 shrink-0 whitespace-nowrap !px-3 !py-0 !text-[12.5px]"
          >
            <PauseCircle className="h-3 w-3 shrink-0" strokeWidth={1.9} />
            Pause All
          </button>
          <button
            type="button"
            onClick={props.onResumeAll}
            disabled={!hasPaused}
            className="btn-secondary h-9 shrink-0 whitespace-nowrap !px-3 !py-0 !text-[12.5px]"
          >
            <PlayCircle className="h-3 w-3 shrink-0" strokeWidth={1.9} />
            Resume All
          </button>
          <button
            type="button"
            onClick={props.onClearCompleted}
            disabled={!hasCompleted}
            className="btn-ghost h-9 shrink-0 whitespace-nowrap !px-3 !py-0 !text-[12.5px] hover:!text-err"
          >
            <XCircle className="h-3 w-3 shrink-0" strokeWidth={1.9} />
            Clear Done
          </button>
        </div>
      </div>

      {/* Rows */}
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-3">
        {visible.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            {normalized.length > 0 || props.downloads.length > 0 ? (
              <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-line px-10 py-12">
                <p className="text-[12px] text-muted">
                  {normalized.length > 0 ? 'No downloads match your search' : 'No items in this filter'}
                </p>
              </div>
            ) : (
              <EmptyState
                onGrabUrl={props.onGrabUrl}
                onAddTorrent={props.onAddTorrent}
                onPasteGrab={props.onPasteGrab}
              />
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <AnimatePresence initial={false}>
              {visible.map((item, index) => (
                <DownloadCard
                  key={item.id}
                  item={item}
                  index={index}
                  onPause={props.onPause}
                  onResume={props.onResume}
                  onRetry={props.onRetry}
                  onRemove={props.onRemove}
                  onOpenFolder={props.onOpenFolder}
                  onOpenFile={props.onOpenFile}
                />
              ))}
            </AnimatePresence>
          </div>
        )}
      </div>
    </div>
  );
});

function EmptyState({
  onGrabUrl,
  onAddTorrent,
  onPasteGrab,
}: {
  onGrabUrl: (url: string) => void;
  onAddTorrent: () => void;
  onPasteGrab: () => void;
}) {
  const [value, setValue] = useState('');

  // Never queue directly from here - hand the URL to the grabber view so the
  // user gets the format picker for it.
  const submit = () => {
    const target = value.trim();
    if (!target) return;
    setValue('');
    onGrabUrl(target);
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: 'easeOut' }}
      className="flex w-full max-w-[520px] flex-col items-center gap-4 rounded-lg border border-dashed border-line bg-surface/40 px-8 py-10"
    >
      <div className="relative flex h-16 w-16 items-center justify-center">
        {/* AMG pulse rings */}
        <motion.span
          className="absolute inset-0 rounded-full border border-accent/25"
          animate={{ scale: [1, 1.35, 1], opacity: [0.55, 0, 0.55] }}
          transition={{ duration: 2.4, repeat: Infinity, ease: 'easeInOut' }}
        />
        {/* Dual counter-rotating AMG turbine rings */}
        <span
          aria-hidden
          className="absolute inset-0 rounded-full border-2 border-dashed border-accent/45"
          style={{ animation: 'amg-spin-slow 8s linear infinite' }}
        />
        <span
          aria-hidden
          className="absolute inset-[7px] rounded-full border-2 border-dotted border-white/25"
          style={{ animation: 'amg-spin-rev 5s linear infinite' }}
        />
        <motion.span
          className="absolute inset-[10px] rounded-full bg-accent/15"
          animate={{ opacity: [0.25, 0.6, 0.25], scale: [1, 1.08, 1] }}
          transition={{ duration: 1.8, repeat: Infinity, ease: 'easeInOut' }}
        />
        <div className="relative flex h-9 w-9 items-center justify-center rounded-full border border-accent/40 bg-elevated shadow-[0_0_22px_-6px_rgba(239,35,60,0.9)]">
          <ArrowDownToLine className="h-[18px] w-[18px] text-accent" strokeWidth={1.8} />
        </div>
      </div>
      <div className="text-center">
        <p className="text-[13px] font-medium text-ink">Nothing here yet</p>
        <p className="mt-0.5 text-[11.5px] text-muted">
          Paste a video, file or magnet link - or drop a .torrent file anywhere in this window.
        </p>
      </div>
      <div className="flex w-full max-w-[420px] items-center gap-2">
        <div className="relative flex-1">
          <ClipboardPaste
            className="pointer-events-none absolute left-2.5 top-1/2 h-[13px] w-[13px] -translate-y-1/2 text-muted"
            strokeWidth={2}
          />
          <input
            type="text"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit();
            }}
            placeholder="https:// ... / magnet:?xt=..."
            className="input pl-8 !text-[12px]"
            spellCheck={false}
          />
        </div>
        <motion.button
          type="button"
          onClick={() => submit()}
          whileHover={{ scale: 1.03 }}
          whileTap={{ scale: 0.98 }}
          transition={{ type: 'spring', stiffness: 500, damping: 30 }}
          className="btn-primary shrink-0 !py-[8px] !text-[12.5px]"
        >
          Grab
        </motion.button>
      </div>
      <div className="flex items-center gap-2">
        <button type="button" onClick={onAddTorrent} className="btn-ghost !text-[11.5px]">
          <ArrowDownToLine className="h-3 w-3" strokeWidth={1.9} />
          Add a .torrent file
        </button>
        <span className="text-[11px] text-muted">or</span>
        <button type="button" onClick={onPasteGrab} className="btn-ghost !text-[11.5px]">
          Open Link Grabber
        </button>
      </div>
    </motion.div>
  );
}
