import { and, desc, eq, gte, isNull, like, lt, or, sql, type SQL } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { db } from '@/lib/db';
import { isValidUuid } from '@/lib/http';

export interface AuditFilter {
  /** A workspace id, or null for events outside any workspace (sign-ins, password changes). */
  workspaceId: string | null;
  /** `scenario` matches every scenario action, `scenario.update` only that one. */
  action?: string | null;
  actorUserId?: string | null;
  targetId?: string | null;
  from?: Date | null;
  /** Exclusive. */
  to?: Date | null;
  /** Id of the last event of the previous page. */
  before?: string | null;
  limit?: number;
}

export type AuditRow = Awaited<ReturnType<typeof queryAuditEvents>>[number];

export const AUDIT_PAGE_MAX = 200;
/** Rows read per query while streaming a CSV export. */
export const AUDIT_EXPORT_BATCH = 5_000;

export function auditPageSize(limit: number | undefined, max = AUDIT_PAGE_MAX): number {
  return Math.min(Math.max(1, Math.floor(limit ?? 50)), max);
}

export async function queryAuditEvents(filter: AuditFilter, max = AUDIT_PAGE_MAX) {
  const e = schema.auditEvents;
  const where: SQL[] = [filter.workspaceId ? eq(e.workspaceId, filter.workspaceId) : isNull(e.workspaceId)];
  const action = filter.action?.trim();
  if (action) {
    const escaped = action.replace(/[\\%_]/g, (c) => `\\${c}`);
    where.push(action.includes('.') ? eq(e.action, action) : like(e.action, `${escaped}.%`));
  }
  if (filter.actorUserId) where.push(eq(e.actorUserId, filter.actorUserId));
  if (filter.targetId) where.push(eq(e.targetId, filter.targetId));
  if (filter.from) where.push(gte(e.createdAt, filter.from));
  if (filter.to) where.push(lt(e.createdAt, filter.to));
  if (filter.before) {
    // Compare in the database: created_at has microseconds that a JS Date would drop. The cursor must be an event
    // of the same log, or its timestamp would leak another workspace's activity.
    const sameLog = filter.workspaceId ? sql`${e.workspaceId} = ${filter.workspaceId}` : sql`${e.workspaceId} is null`;
    const cursor = sql`(select ${e.createdAt} from ${e} where ${e.id} = ${filter.before} and ${sameLog})`;
    where.push(or(lt(e.createdAt, cursor), and(eq(e.createdAt, cursor), lt(e.id, filter.before)))!);
  }

  const limit = auditPageSize(filter.limit, max);
  return db
    .select({
      id: e.id,
      createdAt: e.createdAt,
      action: e.action,
      actorType: e.actorType,
      actorUserId: e.actorUserId,
      actorEmail: schema.users.email,
      actorName: schema.users.name,
      targetType: e.targetType,
      targetId: e.targetId,
      metadata: e.metadata,
      ip: e.ip,
    })
    .from(e)
    .leftJoin(schema.users, eq(schema.users.id, e.actorUserId))
    .where(and(...where))
    .orderBy(desc(e.createdAt), desc(e.id))
    .limit(limit);
}

/** Parse filter query parameters; a bad value is an error, not silently ignored. */
export function parseAuditParams(params: URLSearchParams): { ok: true; filter: Omit<AuditFilter, 'workspaceId'> } | { ok: false; error: string } {
  const date = (name: string) => {
    const raw = params.get(name);
    if (!raw) return { value: null };
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return { error: `${name} must be a date` };
    // A bare day as "to" includes that whole day: stop before the next one.
    if (name === 'to' && /^\d{4}-\d{2}-\d{2}$/.test(raw)) d.setUTCDate(d.getUTCDate() + 1);
    return { value: d };
  };
  const from = date('from');
  const to = date('to');
  if ('error' in from) return { ok: false, error: from.error! };
  if ('error' in to) return { ok: false, error: to.error! };
  for (const name of ['actor', 'before']) {
    const value = params.get(name);
    if (value && !isValidUuid(value)) return { ok: false, error: `${name} must be an id` };
  }
  const limit = Number(params.get('limit') || 50);
  return {
    ok: true,
    filter: {
      action: params.get('action'),
      actorUserId: params.get('actor') || null,
      targetId: params.get('target'),
      from: from.value,
      to: to.value,
      before: params.get('before') || null,
      limit: Number.isFinite(limit) ? limit : 50,
    },
  };
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  // Spreadsheets run cells starting with these as formulas.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const AUDIT_CSV_HEADER = 'time,action,actor_type,actor_user_id,actor_email,target_type,target_id,ip,details\r\n';

export function auditCsvLines(rows: AuditRow[]): string {
  const lines = rows.map((r) =>
    [
      r.createdAt.toISOString(),
      r.action,
      r.actorType,
      r.actorUserId,
      r.actorEmail,
      r.targetType,
      r.targetId,
      r.ip,
      r.metadata,
    ]
      .map(csvCell)
      .join(','),
  );
  return lines.map((l) => `${l}\r\n`).join('');
}

/** Every matching event as CSV, newest first, read in batches so a year of a busy workspace fits in memory. */
export function auditCsvStream(filter: AuditFilter, batchSize = AUDIT_EXPORT_BATCH): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let before = filter.before ?? null;
  let started = false;
  return new ReadableStream({
    async pull(controller) {
      if (!started) {
        started = true;
        controller.enqueue(encoder.encode(AUDIT_CSV_HEADER));
      }
      const rows = await queryAuditEvents({ ...filter, before, limit: batchSize }, batchSize);
      if (rows.length > 0) controller.enqueue(encoder.encode(auditCsvLines(rows)));
      if (rows.length < batchSize) controller.close();
      else before = rows[rows.length - 1].id;
    },
  });
}
