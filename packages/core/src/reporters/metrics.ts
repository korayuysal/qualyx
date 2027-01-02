import type { PerformanceMetrics } from '../types/index.js';

export interface MetricRow {
  label: string;
  value: string;
}

function formatTime(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

/** Rows for the console and HTML reporters, in a fixed order. Empty when there are no metrics. */
export function formatMetrics(m?: PerformanceMetrics): MetricRow[] {
  if (!m) return [];
  const rows: MetricRow[] = [];
  const time = (label: string, v?: number) => {
    if (v !== undefined) rows.push({ label, value: formatTime(v) });
  };
  time('Page load', m.pageLoadTime);
  time('DOM content loaded', m.domContentLoaded);
  time('First contentful paint', m.firstContentfulPaint);
  time('Largest contentful paint', m.largestContentfulPaint);
  time('Time to interactive', m.timeToInteractive);
  if (m.totalRequestCount !== undefined) {
    rows.push({ label: 'Requests', value: String(Math.round(m.totalRequestCount)) });
  }
  if (m.totalTransferSize !== undefined) {
    rows.push({ label: 'Transferred', value: formatBytes(m.totalTransferSize) });
  }
  return rows;
}
