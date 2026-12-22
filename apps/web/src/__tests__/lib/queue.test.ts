import { describe, it, expect, vi } from 'vitest';
import { boss } from '../helpers';
import { getBoss } from '@/lib/queue';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('pg-boss', async () => (await import('../helpers')).pgBossModule);

describe('getBoss', () => {
  it('listens for errors, so a lost database connection does not end the web process', async () => {
    await getBoss();
    expect(boss.listeners.has('error')).toBe(true);
  });
});
