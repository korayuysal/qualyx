import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isWorkerHealthy, MAX_TICK_AGE_MS, startHeartbeat } from '../heartbeat.js';

const URL = 'https://hc-ping.com/test-uuid';

function setup(overrides: { isHealthy?: () => Promise<boolean>; fetch?: typeof fetch } = {}) {
  const fetch = vi.fn(overrides.fetch ?? (async () => new Response('OK')));
  const log = vi.fn();
  const stop = startHeartbeat({
    url: URL,
    isHealthy: overrides.isHealthy ?? (async () => true),
    fetch: fetch as unknown as typeof globalThis.fetch,
    log,
  });
  return { fetch, log, stop };
}

describe('startHeartbeat', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('pings right away and then every minute while healthy', async () => {
    const { fetch, stop } = setup();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(URL, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(4);
    stop();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('does not ping while unhealthy, and resumes when healthy again', async () => {
    let healthy = false;
    const { fetch, log, stop } = setup({ isHealthy: async () => healthy });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('[heartbeat] worker unhealthy, not pinging');
    healthy = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    stop();
  });

  it('treats a failing health check as unhealthy', async () => {
    const { fetch, stop } = setup({ isHealthy: async () => Promise.reject(new Error('db down')) });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled();
    stop();
  });

  it('logs failed pings and keeps going', async () => {
    let calls = 0;
    const { fetch, log, stop } = setup({
      fetch: async () => {
        calls++;
        if (calls === 1) throw new Error('getaddrinfo ENOTFOUND');
        if (calls === 2) return new Response('nope', { status: 500 });
        return new Response('OK');
      },
    });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledWith('[heartbeat] ping failed: getaddrinfo ENOTFOUND');
    expect(log).toHaveBeenCalledWith('[heartbeat] ping returned 500');
    expect(log.mock.calls.flat().join(' ')).not.toContain('test-uuid'); // the ping URL is a secret
    stop();
  });

  it('aborts a ping that hangs after 10 seconds', async () => {
    const signals: AbortSignal[] = [];
    const { fetch, log, stop } = setup({
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init!.signal!;
          signals.push(signal);
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(signals[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0].aborted).toBe(true);
    expect(log).toHaveBeenCalledWith('[heartbeat] ping failed: aborted');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    stop();
  });

  it('does not ping when the health check hangs', async () => {
    const { fetch, log, stop } = setup({ isHealthy: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(log).toHaveBeenCalledWith('[heartbeat] worker unhealthy, not pinging');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled();
    stop();
  });
});

describe('isWorkerHealthy', () => {
  const now = Date.parse('2026-12-07T03:00:00Z');

  it('is healthy when the database answers and the tick ran recently', async () => {
    const pingDb = vi.fn(async () => undefined);
    await expect(isWorkerHealthy(pingDb, now - 60_000, now)).resolves.toBe(true);
    expect(pingDb).toHaveBeenCalled();
  });

  it('is unhealthy when the schedule tick has not run for over three minutes', async () => {
    await expect(isWorkerHealthy(async () => undefined, now - MAX_TICK_AGE_MS - 1, now)).resolves.toBe(false);
  });

  it('fails when the database does not answer', async () => {
    await expect(isWorkerHealthy(() => Promise.reject(new Error('down')), now, now)).rejects.toThrow('down');
  });
});
