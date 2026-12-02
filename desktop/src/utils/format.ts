const KB = 1024;
const MB = KB * 1024;
const GB = MB * 1024;

export function formatBytes(bytes: number | null | undefined, decimals = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < KB) return `${Math.round(bytes)} B`;
  if (bytes < MB) return `${(bytes / KB).toFixed(decimals)} KB`;
  if (bytes < GB) return `${(bytes / MB).toFixed(decimals)} MB`;
  return `${(bytes / GB).toFixed(decimals)} GB`;
}

export function formatSpeed(bytesPerSec: number | null | undefined): string {
  const value = bytesPerSec ?? 0;
  if (!Number.isFinite(value) || value <= 0) return '0 B/s';
  return `${formatBytes(value)}/s`;
}

export function formatSpeedShort(bytesPerSec: number | null | undefined): string {
  const value = bytesPerSec ?? 0;
  if (!Number.isFinite(value) || value <= 0) return '0.0 MB/s';
  return `${(value / MB).toFixed(1)} MB/s`;
}

export function formatDuration(totalSeconds: number | null | undefined): string {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds) || totalSeconds < 0) {
    return '00:00';
  }
  const secs = Math.floor(totalSeconds);
  const hours = Math.floor(secs / 3600);
  const minutes = Math.floor((secs % 3600) / 60);
  const seconds = secs % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return '--:--';
  }
  if (seconds > 86_400 * 2) return '2d+';
  return formatDuration(seconds);
}

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '0.0%';
  return `${value.toFixed(1)}%`;
}

export function truncateMiddle(text: string, max = 62): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 3) / 2);
  return `${text.slice(0, half)}...${text.slice(text.length - half)}`;
}
