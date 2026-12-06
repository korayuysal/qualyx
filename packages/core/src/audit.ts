import { inArray, lte, sql } from 'drizzle-orm';
import { auditEvents } from './db/schema.js';
import type { QualyxPgDatabase } from './password-reset.js';

/** Audit events are kept this long; the database refuses to delete newer ones. */
export const AUDIT_RETENTION_DAYS = 365;

export type AuditActorType = 'user' | 'api_key' | 'schedule' | 'system';

export interface AuditActor {
  type: AuditActorType;
  userId?: string | null;
  ip?: string | null;
}

export interface AuditEntry {
  /** Null for events outside any workspace, such as sign-ins. */
  workspaceId: string | null;
  /** `<thing>.<verb>`, e.g. `scenario.update`. */
  action: string;
  targetType?: string;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
}

/** The database or an open transaction; pass the transaction so the event and the change commit together. */
type Executor = Pick<QualyxPgDatabase, 'insert' | 'execute'>;

export async function recordAudit(exec: Executor, actor: AuditActor, entry: AuditEntry): Promise<void> {
  await exec.insert(auditEvents).values({
    workspaceId: entry.workspaceId,
    actorType: actor.type,
    actorUserId: actor.userId ?? null,
    action: entry.action,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    metadata: entry.metadata ?? {},
    ip: actor.ip ? actor.ip.slice(0, 64) : null,
  });
}

/**
 * Name the actor for the database triggers (run status changes) for the rest of the transaction.
 * Outside a transaction it has no effect.
 */
export async function setAuditActor(exec: Executor, actor: AuditActor): Promise<void> {
  await exec.execute(
    sql`select set_config('qualyx.actor_type', ${actor.type}, true),
      set_config('qualyx.actor_user_id', ${actor.userId ?? ''}, true),
      set_config('qualyx.actor_ip', ${actor.ip?.slice(0, 64) ?? ''}, true)`,
  );
}

/** Names of the fields in `updates` whose value differs from `before`. Values are not logged: they may be secret. */
export function changedFields(before: Record<string, unknown>, updates: Record<string, unknown>, ignore: string[] = []): string[] {
  return Object.keys(updates)
    // Drizzle leaves a column alone when its value is undefined.
    .filter((k) => !ignore.includes(k) && updates[k] !== undefined)
    .filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(updates[k] ?? null))
    .sort();
}

/** Delete events past the retention period. Returns how many were deleted. */
export async function pruneAuditEvents(db: QualyxPgDatabase, batchSize = 10_000): Promise<number> {
  let total = 0;
  // Small batches: a first run after a long outage must not hold one huge transaction.
  for (;;) {
    // The database clock, as in the delete guard: a worker clock running ahead would otherwise make it refuse.
    const expired = db
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(lte(auditEvents.createdAt, sql`now() - make_interval(days => ${AUDIT_RETENTION_DAYS})`))
      .limit(batchSize);
    const deleted = await db.delete(auditEvents).where(inArray(auditEvents.id, expired)).returning({ id: auditEvents.id });
    total += deleted.length;
    if (deleted.length < batchSize) return total;
  }
}
