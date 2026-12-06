import { recordAudit, setAuditActor, type AuditActor, type AuditEntry } from '@qualyx/core';
import type { WorkspaceAccess } from '@/lib/workspace';
import type { db as appDb } from '@/lib/db';

type Executor = Pick<typeof appDb, 'insert' | 'execute'>;

/** The client address as the proxy in front of the app reports it. */
export function clientIp(request: Request): string | null {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || request.headers.get('x-real-ip')?.trim() || null;
}

/** Works for a workspace access or a bare identity (routes outside a workspace). */
export function actorOf(access: { mode: string; userId?: string | null }, request: Request): AuditActor {
  if (access.mode === 'api_key' || !access.userId) return { type: 'api_key', ip: clientIp(request) };
  return { type: 'user', userId: access.userId, ip: clientIp(request) };
}

/** Log a change in the caller's workspace, inside the transaction that makes it. */
export async function audit(
  exec: Executor,
  access: WorkspaceAccess,
  request: Request,
  entry: Omit<AuditEntry, 'workspaceId'> & { workspaceId?: string | null },
): Promise<void> {
  await recordAudit(exec, actorOf(access, request), {
    ...entry,
    workspaceId: entry.workspaceId === undefined ? access.workspace.id : entry.workspaceId,
  });
}

/** For run status changes made in this transaction: the trigger then credits the caller, not the system. */
export async function auditActorForTriggers(exec: Executor, access: WorkspaceAccess, request: Request): Promise<void> {
  await setAuditActor(exec, actorOf(access, request));
}
