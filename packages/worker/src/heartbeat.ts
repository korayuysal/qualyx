// Dead-man's switch: while the worker is healthy it GETs HEARTBEAT_URL (healthchecks.io or similar) every minute.
// When the pings stop, the monitoring service alerts the owner.

export const HEARTBEAT_INTERVAL_MS = 60_000;
export const HEARTBEAT_TIMEOUT_MS = 10_000;
/** The schedule tick runs every minute; three missed ticks mean the queue is not being worked. */
export const MAX_TICK_AGE_MS = 3 * 60_000;

export type HeartbeatOptions = {
  url: string;
  /** Resolves true when the worker can do its job. A rejection counts as unhealthy. */
  isHealthy: () => Promise<boolean>;
  fetch?: typeof fetch;
  intervalMs?: number;
  timeoutMs?: number;
  log?: (message: string) => void;
};

/** Start pinging; returns a function that stops it. Never throws: a failed ping only logs. */
export function startHeartbeat({
  url,
  isHealthy,
  fetch: doFetch = fetch,
  intervalMs = HEARTBEAT_INTERVAL_MS,
  timeoutMs = HEARTBEAT_TIMEOUT_MS,
  log = (message) => console.warn(message),
}: HeartbeatOptions): () => void {
  let busy = false;

  async function beat() {
    if (busy) return; // a slow check or ping must not pile up
    busy = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const healthy = await Promise.race([
        isHealthy().catch(() => false),
        new Promise<boolean>((resolve) => controller.signal.addEventListener('abort', () => resolve(false))),
      ]);
      if (!healthy) {
        log('[heartbeat] worker unhealthy, not pinging');
        return;
      }
      const res = await doFetch(url, { signal: controller.signal });
      if (!res.ok) log(`[heartbeat] ping returned ${res.status}`);
    } catch (err) {
      log(`[heartbeat] ping failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
      busy = false;
    }
  }

  void beat();
  const interval = setInterval(() => void beat(), intervalMs);
  return () => clearInterval(interval);
}

/** Healthy: the database answers and the per-minute schedule tick ran recently (or the worker just started). */
export async function isWorkerHealthy(
  pingDb: () => Promise<unknown>,
  lastTickAt: number,
  now = Date.now(),
): Promise<boolean> {
  if (now - lastTickAt > MAX_TICK_AGE_MS) return false;
  await pingDb();
  return true;
}
