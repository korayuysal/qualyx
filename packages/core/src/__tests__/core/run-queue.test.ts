import { describe, it, expect } from 'vitest';
import { enqueueRunJob, JOB_RUN_SCENARIO, type RunQueueSender } from '../../run-queue.js';

// Mirrors pg-boss 10: send() to a queue that was never created returns null.
function fakeBoss(): RunQueueSender & { queues: Set<string>; sent: Array<{ name: string; data: object; options: object }> } {
  const queues = new Set<string>();
  const sent: Array<{ name: string; data: object; options: object }> = [];
  return {
    queues,
    sent,
    async createQueue(name) {
      queues.add(name);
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
    expect(boss.queues.has(JOB_RUN_SCENARIO)).toBe(true);
    expect(boss.sent).toEqual([{ name: JOB_RUN_SCENARIO, data: job, options: { id: job.runId } }]);
  });

  it('passes the singleton key through', async () => {
    const boss = fakeBoss();
    await enqueueRunJob(boss, job, { singletonKey: 'schedule:abc:1' });

    expect(boss.sent[0].options).toEqual({ singletonKey: 'schedule:abc:1', id: job.runId });
  });

  it('throws when the job was not stored', async () => {
    const boss = fakeBoss();
    boss.send = async () => null;

    await expect(enqueueRunJob(boss, job)).rejects.toThrow(`Run ${job.runId} was not queued`);
  });
});
