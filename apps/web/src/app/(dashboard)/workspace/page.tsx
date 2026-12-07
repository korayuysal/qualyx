import { and, asc, desc, eq, gt, isNull, or } from 'drizzle-orm';
import { ROLE_DESCRIPTIONS, WORKSPACE_ROLES, roleAllows, schema, workspaceRunLimits, workspaceRunUsage } from '@qualyx/core';
import { db } from '@/lib/db';
import { requirePageWorkspace } from '@/lib/workspace';
import { WorkspaceSettings } from './workspace-settings';

export const dynamic = 'force-dynamic';

export default async function WorkspacePage() {
  const access = await requirePageWorkspace();
  const ws = access.workspace.id;
  const canManage = roleAllows(access.role, 'manage');

  const members = await db
    .select({
      userId: schema.users.id,
      name: schema.users.name,
      email: schema.users.email,
      role: schema.workspaceMembers.role,
    })
    .from(schema.workspaceMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.workspaceMembers.userId))
    .where(eq(schema.workspaceMembers.workspaceId, ws))
    .orderBy(asc(schema.workspaceMembers.createdAt));

  const invites = canManage
    ? await db
        .select({
          id: schema.inviteCodes.id,
          code: schema.inviteCodes.code,
          role: schema.inviteCodes.role,
          expiresAt: schema.inviteCodes.expiresAt,
        })
        .from(schema.inviteCodes)
        .where(and(eq(schema.inviteCodes.workspaceId, ws), isNull(schema.inviteCodes.usedBy), or(isNull(schema.inviteCodes.expiresAt), gt(schema.inviteCodes.expiresAt, new Date()))))
        .orderBy(desc(schema.inviteCodes.createdAt))
    : [];

  const apiKeys = canManage
    ? await db
        .select({
          id: schema.apiKeys.id,
          name: schema.apiKeys.name,
          prefix: schema.apiKeys.prefix,
          role: schema.apiKeys.role,
          createdAt: schema.apiKeys.createdAt,
          lastUsedAt: schema.apiKeys.lastUsedAt,
          expiresAt: schema.apiKeys.expiresAt,
        })
        .from(schema.apiKeys)
        .where(and(eq(schema.apiKeys.workspaceId, ws), isNull(schema.apiKeys.revokedAt)))
        .orderBy(desc(schema.apiKeys.createdAt))
    : [];

  const limits = await workspaceRunLimits(db, ws);
  const usage = await workspaceRunUsage(db, ws, new Date());

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold">{access.workspace.name}</h1>
        <p className="mt-1 text-sm text-gray-400">
          Scenarios, runs, schedules and integrations belong to this workspace. Your role here is{' '}
          <span className="font-medium text-gray-200">{access.role}</span>.
        </p>
      </div>
      <WorkspaceSettings
        canManage={canManage}
        canCreateWorkspace={access.isPlatformAdmin}
        currentUserId={access.userId}
        members={members}
        invites={invites.map((i) => ({ ...i, expiresAt: i.expiresAt?.toISOString() ?? null }))}
        apiKeys={apiKeys.map((k) => ({
          ...k,
          createdAt: k.createdAt.toISOString(),
          lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
          expiresAt: k.expiresAt?.toISOString() ?? null,
        }))}
        limits={limits}
        usage={{ runsLastDay: usage.runsLastDay, runningNow: usage.runningNow, spentThisMonthUsd: usage.spentThisMonthUsd }}
        roles={WORKSPACE_ROLES.map((r) => ({ role: r, description: ROLE_DESCRIPTIONS[r] }))}
      />
    </div>
  );
}
