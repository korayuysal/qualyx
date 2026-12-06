import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { and, asc, eq } from 'drizzle-orm';
import { roleAllows, schema, type WorkspacePermission, type WorkspaceRole } from '@qualyx/core';
import { db } from '@/lib/db';
import { sessionIdentity, verifyApiOrSession, type ApiAuthResult } from '@/lib/api-auth';

/** The workspace the browser last switched to. */
export const WORKSPACE_COOKIE = 'qualyx_workspace';
/** API clients pick a workspace by id or slug; without it they get the oldest workspace. */
export const WORKSPACE_HEADER = 'x-qualyx-workspace';

export interface WorkspaceAccess {
  workspace: { id: string; name: string; slug: string };
  role: WorkspaceRole;
  userId: string | null;
  mode: 'api_key' | 'session';
  /** users.role = admin, or the API key: can open and manage every workspace. */
  isPlatformAdmin: boolean;
}

const PERMISSION_VERBS: Record<WorkspacePermission, string> = {
  read: 'view this workspace',
  run: 'start or cancel runs',
  edit: 'change scenarios or schedules',
  manage: 'manage integrations, members or invites',
};

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

function matches(ws: { id: string; slug: string }, requested: string) {
  return ws.id === requested || ws.slug === requested.toLowerCase();
}

/** Workspaces a user can open, with their role in each; platform admins get every workspace as admin. */
export async function listAccessibleWorkspaces(identity: Pick<ApiAuthResult, 'mode' | 'userId' | 'role'>) {
  const isPlatformAdmin = identity.mode === 'api_key' || identity.role === 'admin';
  const memberships = identity.userId
    ? await db
        .select({
          id: schema.workspaces.id,
          name: schema.workspaces.name,
          slug: schema.workspaces.slug,
          role: schema.workspaceMembers.role,
        })
        .from(schema.workspaceMembers)
        .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.workspaceMembers.workspaceId))
        .where(eq(schema.workspaceMembers.userId, identity.userId))
        .orderBy(asc(schema.workspaceMembers.createdAt))
    : [];
  if (!isPlatformAdmin) return { isPlatformAdmin, workspaces: memberships };

  const all = await db
    .select({ id: schema.workspaces.id, name: schema.workspaces.name, slug: schema.workspaces.slug })
    .from(schema.workspaces)
    .orderBy(asc(schema.workspaces.createdAt));
  const memberIds = new Set(memberships.map((m) => m.id));
  return {
    isPlatformAdmin,
    // Own workspaces first, so a platform admin lands where they work.
    workspaces: [
      ...memberships.map((m) => ({ ...m, role: 'admin' as const })),
      ...all.filter((w) => !memberIds.has(w.id)).map((w) => ({ ...w, role: 'admin' as const })),
    ],
  };
}

export async function resolveWorkspaceAccess(
  identity: ApiAuthResult,
  requested: string | null,
): Promise<WorkspaceAccess | null> {
  if (!identity.authorized || identity.mode === 'none') return null;
  const { isPlatformAdmin, workspaces } = await listAccessibleWorkspaces(identity);
  const chosen = (requested ? workspaces.find((w) => matches(w, requested)) : undefined) ?? workspaces[0];
  if (!chosen) return null;
  return {
    workspace: { id: chosen.id, name: chosen.name, slug: chosen.slug },
    role: chosen.role,
    userId: identity.userId ?? null,
    mode: identity.mode,
    isPlatformAdmin,
  };
}

export type AccessResult = { ok: true; access: WorkspaceAccess } | { ok: false; response: NextResponse };

/**
 * Authenticate, pick the workspace and check the role. Routes then scope every query by
 * `access.workspace.id`, so ids from other workspaces are simply not found.
 */
export async function requireWorkspace(request: Request, permission: WorkspacePermission): Promise<AccessResult> {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return { ok: false, response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  }

  const fromHeader = request.headers.get(WORKSPACE_HEADER)?.trim() || null;
  const access = await resolveWorkspaceAccess(identity, fromHeader ?? readCookie(request, WORKSPACE_COOKIE));
  if (!access) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'You are not a member of any workspace' }, { status: 403 }),
    };
  }
  // An explicit header must not silently fall back to another workspace (a stale cookie may).
  if (fromHeader && !matches(access.workspace, fromHeader)) {
    return { ok: false, response: NextResponse.json({ error: 'Workspace not found' }, { status: 404 }) };
  }
  if (!roleAllows(access.role, permission)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: `Your role in this workspace (${access.role}) cannot ${PERMISSION_VERBS[permission]}` },
        { status: 403 },
      ),
    };
  }
  return { ok: true, access };
}

/** Whether a user is a member of a workspace (platform admins count as members everywhere). */
export async function memberRole(workspaceId: string, userId: string): Promise<WorkspaceRole | null> {
  const [row] = await db
    .select({ role: schema.workspaceMembers.role })
    .from(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.userId, userId)))
    .limit(1);
  return row?.role ?? null;
}

/**
 * Workspace for a dashboard page, from the session and the switcher cookie. Null when the user
 * belongs to no workspace; the layout explains that.
 */
export async function pageWorkspace(): Promise<WorkspaceAccess | null> {
  const identity = await sessionIdentity();
  if (!identity.authorized) return null;
  const requested = (await cookies()).get(WORKSPACE_COOKIE)?.value ?? null;
  return resolveWorkspaceAccess(identity, requested);
}

/** For pages inside the dashboard layout, which has already handled the signed-out and no-workspace cases. */
export async function requirePageWorkspace(): Promise<WorkspaceAccess> {
  const access = await pageWorkspace();
  if (!access) notFound();
  return access;
}
