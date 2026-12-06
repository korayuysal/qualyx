import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  decideRunAction,
  runWithDeadline,
  MSG_NEVER_QUEUED,
  MSG_START_TOO_LATE,
  msgWorkerLost,
} from '../watchdog.js';

const MIN = 60_000;
const created = Date.parse('2026-12-06T10:00:00Z');
const at = (minutes: number) => created + minutes * MIN;

describe('decideRunAction', () => {
  describe('job missing from the queue', () => {
    it('waits for the first 5 minutes', () => {
      expect(decideRunAction({ now: at(5), createdAt: created, job: null })).toEqual({ kind: 'wait' });
    });

    it('requeues once after 5 minutes', () => {
      expect(decideRunAction({ now: at(6), createdAt: created, job: null })).toEqual({ kind: 'requeue' });
    });

    it('gives the requeued job another 5 minutes', () => {
      expect(decideRunAction({ now: at(10), createdAt: created, requeuedAt: at(6), job: null })).toEqual({
        kind: 'wait',
      });
    });

    it('fails when the requeued job is missing too', () => {
      expect(decideRunAction({ now: at(12), createdAt: created, requeuedAt: at(6), job: null })).toEqual({
        kind: 'fail',
        error: MSG_NEVER_QUEUED,
        cancelJob: false,
      });
    });

    it('fails instead of requeueing a run created over an hour ago', () => {
      expect(decideRunAction({ now: at(61), createdAt: created, job: null })).toEqual({
        kind: 'fail',
        error: MSG_START_TOO_LATE,
        cancelJob: false,
      });
    });
  });

  describe('job waiting in the queue', () => {
    it('waits while other runs are ahead of it', () => {
      expect(decideRunAction({ now: at(30), createdAt: created, job: { state: 'created' } })).toEqual({
        kind: 'wait',
      });
    });

    it('cancels and fails a job that waited over an hour', () => {
      expect(decideRunAction({ now: at(61), createdAt: created, job: { state: 'created' } })).toEqual({
        kind: 'fail',
        error: MSG_START_TOO_LATE,
        cancelJob: true,
      });
    });
  });

  it('leaves an active job to the worker deadline', () => {
    expect(decideRunAction({ now: at(90), createdAt: created, job: { state: 'active' } })).toEqual({
      kind: 'wait',
    });
  });

  it.each(['failed', 'completed', 'cancelled'])('fails a running run whose job is %s', (state) => {
    expect(decideRunAction({ now: at(6), createdAt: created, job: { state } })).toEqual({
      kind: 'fail',
      error: msgWorkerLost(state),
      cancelJob: false,
    });
  });
});

describe('runWithDeadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the result when the work finishes in time', async () => {
    const onTimeout = vi.fn(async () => {});
    await expect(runWithDeadline(Promise.resolve('done'), 1000, onTimeout)).resolves.toBe('done');
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('passes on errors from the work', async () => {
    await expect(runWithDeadline(Promise.reject(new Error('boom')), 1000, async () => {})).rejects.toThrow(
      'boom',
    );
  });

  it('stops waiting at the deadline and calls onTimeout', async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn(async () => {});
    const never = new Promise<string>(() => {});

    const result = runWithDeadline(never, 60 * MIN, onTimeout);
    const assertion = expect(result).rejects.toThrow('deadline');
    await vi.advanceTimersByTimeAsync(60 * MIN);

    await assertion;
    expect(onTimeout).toHaveBeenCalledOnce();
  });

  it('does not crash on a late failure of abandoned work', async () => {
    vi.useFakeTimers();
    let failLater!: (err: Error) => void;
    const work = new Promise<string>((_, reject) => {
      failLater = reject;
    });

    const result = runWithDeadline(work, 1000, async () => {});
    const assertion = expect(result).rejects.toThrow('deadline');
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;

    failLater(new Error('late'));
    await vi.advanceTimersByTimeAsync(0); // an unhandled rejection here would fail the test run
  });
});
