import type { PgBoss } from 'pg-boss';
import { getDb, pruneAuditEvents } from '@qualyx/core';
import { ensurePeriodicQueue } from './queue.js';

export const JOB_AUDIT_RETENTION = 'qualyx-audit-retention';
const RETENTION_CRON = '30 3 * * *';

export async function ensureAuditRetention(boss: PgBoss): Promise<void> {
  await ensurePeriodicQueue(boss, JOB_AUDIT_RETENTION);
  await boss.schedule(JOB_AUDIT_RETENTION, RETENTION_CRON);
}

/** Daily: drop audit events older than the retention period. */
export async function handleAuditRetention(): Promise<void> {
  const deleted = await pruneAuditEvents(getDb());
  if (deleted > 0) console.log(`[audit] deleted ${deleted} events past retention`);
}
