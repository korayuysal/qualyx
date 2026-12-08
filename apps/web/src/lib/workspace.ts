import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { roleAllows, schema, type WorkspacePermission, type WorkspaceRole } from '@qualyx/core';
import { db } from '@/lib/db';
import { isValidUuid } from '@/lib/http';
import { sessionIdentity, verifyApiOrSession, type ApiAuthResult } from '@/lib/api-auth';
import { takeRequest } from '@/lib/rate-limit';

/** The workspace the browser last switched to. */
export const WORKSPACE_COOKIE = 'qualyx_workspace';
/** API clients pick a workspace by id or slug; without it they get the oldest workspace. */
export const WORKSPACE_HEADER = 'x-qualyx-workspace';

export interface WorkspaceAccess {
  workspace: { id: string; name: string; slug: string };
  role: WorkspaceRole;
  userId: string | null;
  mode: 'api_key' | 'session';
  /** users.role = admin, or the server-wide API key: can open and manage every workspace. */
  isPlatformAdmin: boolean;
  /** Set when the caller is a workspace API key. */
  apiKeyId: string | null;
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
    if (key !== name) continue;
    try {
      return decodeURIComponent(rest.join('='));
    } catch {
      return null; // a mangled cookie is treated like no cookie
    }
  }
  return null;
}

/**
 * The workspace header, if sent. A header that is present but empty (say, an unset CI variable) must not
 * fall back to the cookie or the default workspace: it becomes a value no workspace matches.
 */
function explicitWorkspace(request: Request): string | null {
  if (!request.headers.has(WORKSPACE_HEADER)) return null;
  return request.headers.get(WORKSPACE_HEADER)?.trim() || ' ';
}

function matches(ws: { id: string; slug: string }, requested: string) {
  return ws.id === requested || ws.slug === requested.toLowerCase();
}

/** Workspaces a user can open, with their role in each; platform admins get every workspace as admin. */
export async function listAccessibleWorkspaces(identity: Pick<ApiAuthResult, 'mode' | 'userId' | 'role' | 'apiKey'>) {
  if (identity.apiKey) {
    const { workspaceId, role } = identity.apiKey;
    const workspaces = await db
      .select({ id: schema.workspaces.id, name: schema.workspaces.name, slug: schema.workspaces.slug })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, workspaceId));
    return { isPlatformAdmin: false, workspaces: workspaces.map((w) => ({ ...w, role })) };
  }
  const isPlatformAdmin = identity.role === 'admin';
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
    apiKeyId: identity.apiKey?.id ?? null,
  };
}

export type AccessResult = { ok: true; access: WorkspaceAccess } | { ok: false; response: NextResponse };

function denied(role: WorkspaceRole, permission: WorkspacePermission): AccessResult {
  return {
    ok: false,
    response: NextResponse.json(
      { error: `Your role in this workspace (${role}) cannot ${PERMISSION_VERBS[permission]}` },
      { status: 403 },
    ),
  };
}

function rateLimited(identity: ApiAuthResult): AccessResult | null {
  if (!identity.apiKey) return null;
  const wait = takeRequest(identity.apiKey.id);
  if (wait === null) return null;
  return {
    ok: false,
    response: NextResponse.json(
      { error: 'Too many requests for this API key; slow down', retry_after_seconds: wait },
      { status: 429, headers: { 'Retry-After': String(wait) } },
    ),
  };
}

/**
 * For routes about one row (a run in a link from Slack or email): use the row's own workspace, whatever the
 * switcher cookie says, as long as the caller can open it. Otherwise the row is "not found". An explicit
 * workspace header must still match.
 */
export async function requireWorkspaceOf(
  request: Request,
  permission: WorkspacePermission,
  findWorkspaceId: () => Promise<string | null | undefined>,
  notFound = 'Not found',
): Promise<AccessResult> {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return { ok: false, response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  }
  const limited = rateLimited(identity);
  if (limited) return limited;
  const missing: AccessResult = { ok: false, response: NextResponse.json({ error: notFound }, { status: 404 }) };
  const workspaceId = await findWorkspaceId();
  if (!workspaceId) return missing;
  const fromHeader = explicitWorkspace(request);
  const access = await resolveWorkspaceAccess(identity, workspaceId);
  if (!access || access.workspace.id !== workspaceId) return missing;
  if (fromHeader && !matches(access.workspace, fromHeader)) return missing;
  if (!roleAllows(access.role, permission)) return denied(access.role, permission);
  return { ok: true, access };
}

/**
 * Authenticate, pick the workspace and check the role. Routes then scope every query by
 * `access.workspace.id`, so ids from other workspaces are simply not found.
 */
export async function requireWorkspace(request: Request, permission: WorkspacePermission): Promise<AccessResult> {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return { ok: false, response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  }

  const limited = rateLimited(identity);
  if (limited) return limited;

  const fromHeader = explicitWorkspace(request);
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
  if (!roleAllows(access.role, permission)) return denied(access.role, permission);
  return { ok: true, access };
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

/** A dashboard page about one row: its own workspace if the user can open it, else null. */
export async function pageWorkspaceOf(workspaceId: string): Promise<WorkspaceAccess | null> {
  const identity = await sessionIdentity();
  if (!identity.authorized) return null;
  const access = await resolveWorkspaceAccess(identity, workspaceId);
  return access && access.workspace.id === workspaceId ? access : null;
}

/** The workspace a run belongs to, or null for an unknown or malformed id. */
export async function runWorkspaceId(runId: string): Promise<string | null> {
  if (!isValidUuid(runId)) return null;
  const [run] = await db
    .select({ workspaceId: schema.runs.workspaceId })
    .from(schema.runs)
    .where(eq(schema.runs.id, runId))
    .limit(1);
  return run?.workspaceId ?? null;
}

/** Channel ids that are not integrations of the workspace: a scenario must never notify another team's channels. */
export async function foreignChannelIds(workspaceId: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const own = await db
    .select({ id: schema.integrations.id })
    .from(schema.integrations)
    .where(and(eq(schema.integrations.workspaceId, workspaceId), inArray(schema.integrations.id, [...ids])));
  const ownIds = new Set(own.map((r) => r.id));
  return ids.filter((id) => !ownIds.has(id));
}

export { isUniqueViolation } from './db-errors';
