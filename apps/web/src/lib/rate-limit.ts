/**
 * Requests per minute per workspace API key. In memory: the app runs as one process; with several, each would
 * allow this many, which is still a cap.
 */
const DEFAULT_PER_MINUTE = 120;
const WINDOW_MS = 60_000;
const windows = new Map<string, { start: number; count: number }>();

function perMinute(): number {
  const value = Number(process.env.QUALYX_API_RATE_LIMIT_PER_MINUTE);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_PER_MINUTE;
}

/** Counts one request; returns the seconds to wait when over the limit, else null. */
export function takeRequest(key: string, now = Date.now()): number | null {
  const current = windows.get(key);
  if (!current || now - current.start >= WINDOW_MS) {
    windows.set(key, { start: now, count: 1 });
    if (windows.size > 10_000) {
      for (const [k, w] of windows) if (now - w.start >= WINDOW_MS) windows.delete(k);
    }
    return null;
  }
  if (current.count >= perMinute()) return Math.max(1, Math.ceil((current.start + WINDOW_MS - now) / 1000));
  current.count++;
  return null;
}

export function resetRateLimits(): void {
  windows.clear();
}
