import { describe, it, expect } from 'vitest';
import { enqueueRunJob, JOB_RUN_SCENARIO, RUN_QUEUE_OPTIONS, type RunQueueSender } from '../../run-queue.js';

// Mirrors pg-boss 10: send() to a queue that was never created returns null.
function fakeBoss(): RunQueueSender & {
  queues: Map<string, object | undefined>;
  sent: Array<{ name: string; data: object; options: object }>;
} {
  const queues = new Map<string, object | undefined>();
  const sent: Array<{ name: string; data: object; options: object }> = [];
  return {
    queues,
    sent,
    async createQueue(name, options) {
      if (!queues.has(name)) queues.set(name, options);
    },
    async send(name, data, options) {
      if (!queues.has(name)) return null;
      sent.push({ name, data, options });
      return (options as { id: string }).id;
    },
  };
}

const job = {
  runId: '28134fca-235c-4842-8f37-8e004c0ceed1',
  scenarioId: '0b1d4c3e-6a59-4b2a-9f1e-2c3d4e5f6a7b',
};

describe('enqueueRunJob', () => {
  it('creates the run queue so the job is not dropped', async () => {
    const boss = fakeBoss();
    const id = await enqueueRunJob(boss, job);

    expect(id).toBe(job.runId);
    expect(boss.queues.get(JOB_RUN_SCENARIO)).toEqual(RUN_QUEUE_OPTIONS);
    expect(boss.sent).toEqual([
      { name: JOB_RUN_SCENARIO, data: job, options: { ...RUN_QUEUE_OPTIONS, id: job.runId } },
    ]);
  });

  it('passes the singleton key through', async () => {
    const boss = fakeBoss();
    await enqueueRunJob(boss, job, { singletonKey: 'schedule:abc:1' });

    expect(boss.sent[0].options).toEqual({ ...RUN_QUEUE_OPTIONS, singletonKey: 'schedule:abc:1', id: job.runId });
  });

  it('throws when the job was not stored', async () => {
    const boss = fakeBoss();
    boss.send = async () => null;

    await expect(enqueueRunJob(boss, job)).rejects.toThrow(`Run ${job.runId} was not queued`);
  });

  it('creates the queue without retries, expiring after the run deadline', () => {
    expect(RUN_QUEUE_OPTIONS.retryLimit).toBe(0);
    expect(RUN_QUEUE_OPTIONS.expireInSeconds).toBeGreaterThan(60 * 60);
  });
});
