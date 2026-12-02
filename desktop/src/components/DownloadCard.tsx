import { memo, useState, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { ArrowDown, ArrowUp, ExternalLink, FolderOpen, Pause, Play, RotateCcw, Trash2 } from 'lucide-react';
import { formatBytes, formatEta, formatPercent, formatSpeed } from '../utils/format';
import type { DownloadItem, DownloadStatus } from '../types';

interface DownloadCardProps {
  item: DownloadItem;
  /** Position in the list — drives the staggered entrance. */
  index?: number;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onRemove: (id: string, deleteFiles: boolean) => void;
  onOpenFolder: (id: string) => void;
  onOpenFile: (id: string) => void;
  onRetry: (id: string) => void;
}

const STATUS_STYLE: Record<DownloadStatus, { dot: string; label: string; text: string }> = {
  queued: { dot: 'bg-muted', label: 'Queued', text: 'text-muted' },
  fetching_meta: { dot: 'bg-warn', label: 'Fetching meta', text: 'text-warn' },
  downloading: { dot: 'bg-accent', label: 'Downloading', text: 'text-accent' },
  merging: { dot: 'bg-warn', label: 'Merging', text: 'text-warn' },
  paused: { dot: 'bg-muted', label: 'Paused', text: 'text-sub' },
  completed: { dot: 'bg-ok', label: 'Completed', text: 'text-ok' },
  error: { dot: 'bg-err', label: 'Error', text: 'text-err' },
  cancelled: { dot: 'bg-muted', label: 'Cancelled', text: 'text-muted' },
};

function sourceTag(item: DownloadItem): string {
  const source = item.sourceType;
  if (source === 'aria2_magnet') return 'magnet';
  if (source === 'aria2_torrent') return 'torrent';
  if (source === 'aria2_http') return 'http';
  if (source === 'ytdlp') return 'yt-dlp';
  return item.kind === 'torrent_magnet' || item.kind === 'torrent_file' ? 'torrent' : 'yt-dlp';
}

function barColor(status: DownloadStatus): string {
  if (status === 'merging') return 'bg-warn';
  if (status === 'error') return 'bg-err';
  if (status === 'completed') return 'bg-ok';
  if (status === 'paused') return 'bg-muted';
  return 'bg-accent';
}

interface ActionsProps {
  item: DownloadItem;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onRetry: (id: string) => void;
  onOpenFile: (id: string) => void;
  onOpenFolder: (id: string) => void;
  onAskRemove: () => void;
}

function ActionBtn({
  onClick,
  title,
  className,
  children,
}: {
  onClick: () => void;
  title: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <motion.button
      type="button"
      onClick={onClick}
      whileHover={{ scale: 1.15 }}
      whileTap={{ scale: 0.88 }}
      transition={{ type: 'spring', stiffness: 600, damping: 26 }}
      className={'btn-ghost !px-1.5 ' + (className ?? '')}
      title={title}
    >
      {children}
    </motion.button>
  );
}

function Actions({ item, onPause, onResume, onRetry, onOpenFile, onOpenFolder, onAskRemove }: ActionsProps) {
  const canPause =
    item.status === 'downloading' || item.status === 'queued' || item.status === 'merging' || item.status === 'fetching_meta';
  const canResume = item.status === 'paused';
  const canRetry = item.status === 'error' || item.status === 'cancelled';
  const completed = item.status === 'completed';

  return (
    <div className="app-no-drag flex shrink-0 items-center gap-0.5 opacity-55 transition-opacity group-hover:opacity-100">
      {canPause && (
        <ActionBtn onClick={() => onPause(item.id)} title="Pause">
          <Pause className="h-[13px] w-[13px]" strokeWidth={1.9} />
        </ActionBtn>
      )}
      {canResume && (
        <ActionBtn onClick={() => onResume(item.id)} title="Resume">
          <Play className="h-[13px] w-[13px]" strokeWidth={1.9} />
        </ActionBtn>
      )}
      {canRetry && (
        <ActionBtn onClick={() => onRetry(item.id)} title="Retry">
          <RotateCcw className="h-[13px] w-[13px]" strokeWidth={1.9} />
        </ActionBtn>
      )}
      {completed && (
        // Rendered even when item.filePath is null: /reconcile can still
        // locate merged/renamed files on disk.
        <ActionBtn onClick={() => onOpenFile(item.id)} title="Open file">
          <ExternalLink className="h-[13px] w-[13px]" strokeWidth={1.9} />
        </ActionBtn>
      )}
      <ActionBtn onClick={() => onOpenFolder(item.id)} title="Show in Explorer">
        <FolderOpen className="h-[13px] w-[13px]" strokeWidth={1.9} />
      </ActionBtn>
      <ActionBtn onClick={onAskRemove} title="Remove" className="hover:!text-err">
        <Trash2 className="h-[13px] w-[13px]" strokeWidth={1.9} />
      </ActionBtn>
    </div>
  );
}

export default memo(function DownloadCard(props: DownloadCardProps) {
  return <DownloadRow {...props} />;
});

function DownloadRow({ item, index = 0, onPause, onResume, onRemove, onOpenFolder, onOpenFile, onRetry }: DownloadCardProps) {
  const [confirming, setConfirming] = useState(false);
  const st = STATUS_STYLE[item.status] ?? STATUS_STYLE.queued;
  const isTorrent = item.kind === 'torrent_magnet' || item.kind === 'torrent_file';
  const completed = item.status === 'completed';

  const total = item.totalBytes || item.totalBytesOrNull || 0;
  const peers = item.peers ?? item.torrent?.peers ?? 0;
  const seeds = item.seeds ?? item.torrent?.seeders ?? 0;
  const upload = item.uploadSpeedBps ?? item.torrent?.uploadSpeedBytesPerSec ?? 0;

  const metaLeft =
    formatPercent(item.progress) +
    ' - ' +
    formatBytes(item.downloadedBytes) +
    (total > 0 ? ' / ' + formatBytes(total) : '');

  const metaRight = completed
    ? formatBytes(total || item.downloadedBytes)
    : item.status === 'error'
      ? 'failed'
      : formatSpeed(item.speedBytesPerSec) + ' - ETA ' + formatEta(item.etaSeconds);

  const pathLabel = item.fileName ?? item.filePath ?? item.outputDir ?? item.saveDir;

  return (
    <motion.div
      data-card
      custom={index}
      variants={{
        hidden: { opacity: 0, x: -16, scale: 0.98 },
        visible: (i: number) => ({
          opacity: 1,
          x: 0,
          scale: 1,
          transition: {
            type: 'spring',
            stiffness: 460,
            damping: 30,
            delay: Math.min(i, 12) * 0.022,
          },
        }),
      }}
      initial="hidden"
      animate="visible"
      exit={{ opacity: 0, x: 20, scale: 0.97, transition: { duration: 0.15 } }}
      whileHover={{ y: -2, borderColor: 'rgba(239,35,60,0.45)', transition: { duration: 0.15 } }}
      className={
        'card-cv group overflow-hidden rounded-md border border-line bg-surface px-4 py-3 ' +
        (item.status === 'downloading' ? 'amg-card-active' : '')
      }
    >
      <div className="flex items-center gap-2">
        <span className={'status-dot shrink-0 ' + st.dot} />
        <span className="clamp-1 min-w-0 flex-1 text-[13.5px] font-medium text-ink" title={item.title}>
          {item.title}
        </span>
        <span className="mono shrink-0 rounded border border-line px-1 text-[10px] uppercase leading-[15px] text-muted">
          {sourceTag(item)}
        </span>
        <span className={'mono shrink-0 text-[11.5px] ' + st.text}>{st.label}</span>
        <Actions
          item={item}
          onPause={onPause}
          onResume={onResume}
          onRetry={onRetry}
          onOpenFile={onOpenFile}
          onOpenFolder={onOpenFolder}
          onAskRemove={() => setConfirming(true)}
        />
      </div>

      <div className="mt-1.5 flex items-center gap-2.5 pl-[14px]">
        <div className="progress-track relative h-[6px] w-[160px] shrink-0 overflow-hidden rounded-full bg-elevated">
          <div
            className={
              'progress-fill rounded-full ' +
              (item.status === 'downloading'
                ? 'progress-fill-active bg-gradient-to-r from-[#7F1D1D] via-[#EF233C] to-[#FF6B7A]'
                : barColor(item.status))
            }
            style={{ transform: `scaleX(${Math.min(100, Math.max(0, item.progress)) / 100})` }}
          >
            {item.status === 'downloading' && (
              <>
                <span className="amg-stripes absolute inset-0 rounded-full" />
                <span className="amg-laser inset-y-0 rounded-full" />
              </>
            )}
          </div>
        </div>
        <span className="mono shrink-0 text-[11.5px] text-sub">{metaLeft}</span>
        <span
          className={
            'mono min-w-0 flex-1 truncate text-[11.5px] ' + (item.status === 'error' ? 'text-err' : 'text-sub')
          }
        >
          {metaRight}
        </span>
        {isTorrent && (
          <span className="mono shrink-0 text-[10.5px] text-muted">
            {'S ' + seeds + ' - P ' + peers + (upload > 0 ? ' - up ' + formatSpeed(upload) : '')}
          </span>
        )}
        {item.formatLabel && (
          <span className="mono clamp-1 max-w-[150px] shrink-0 text-[10.5px] text-muted">{item.formatLabel}</span>
        )}
      </div>

      <div className="mt-1 flex items-center gap-2 pl-[14px]">
        <span className="mono clamp-1 min-w-0 flex-1 text-[11px] text-muted" title={pathLabel}>
          {pathLabel}
        </span>
        {item.status === 'downloading' && upload > 0 && (
          <span className="mono shrink-0 text-[11px] text-muted">
            <ArrowUp className="inline h-[10px] w-[10px]" strokeWidth={2} /> {formatSpeed(upload)}
          </span>
        )}
        {item.status === 'downloading' && (
          <span className="mono shrink-0 text-[11px] text-muted">
            <ArrowDown className="inline h-[10px] w-[10px]" strokeWidth={2} /> {formatSpeed(item.speedBytesPerSec)}
          </span>
        )}
      </div>

      {confirming && (
        <div className="mt-2 flex items-center gap-2 rounded border border-err/30 bg-err/[0.06] px-2 py-1.5">
          <span className="min-w-0 flex-1 truncate text-[11px] text-[#FCA5A5]">
            Remove <span className="font-medium">{item.title}</span> from the list?
          </span>
          <button
            type="button"
            onClick={() => {
              setConfirming(false);
              onRemove(item.id, false);
            }}
            className="btn-secondary !py-0.5 !text-[11px]"
          >
            Remove
          </button>
          <button
            type="button"
            onClick={() => {
              setConfirming(false);
              onRemove(item.id, true);
            }}
            className="btn-secondary !border-err/40 !py-0.5 !text-[11px] !text-err"
          >
            Delete File
          </button>
          <button type="button" onClick={() => setConfirming(false)} className="btn-ghost !text-[11px]">
            Cancel
          </button>
        </div>
      )}

      {item.errorMessage && item.status === 'error' && (
        <p className="mono mt-1.5 whitespace-pre-wrap break-words rounded border border-err/20 bg-err/[0.05] px-2 py-1 text-[10.5px] leading-[15px] text-[#FCA5A5]">
          {item.errorMessage}
        </p>
      )}
    </motion.div>
  );
}
