/** The workspace that existing data moved into (migration 0005). */
export const DEFAULT_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';

export const WORKSPACE_ROLES = ['admin', 'editor', 'runner', 'viewer'] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

/**
 * What a role may do in its workspace. Each role includes everything below it:
 * - read: see scenarios, runs, reports, schedules and channels
 * - run: start, cancel and re-send runs
 * - edit: create, change and delete scenarios and schedules
 * - manage: integrations, members, invites and workspace settings
 */
export type WorkspacePermission = 'read' | 'run' | 'edit' | 'manage';

const ROLE_LEVEL: Record<WorkspaceRole, number> = { viewer: 0, runner: 1, editor: 2, admin: 3 };
const PERMISSION_LEVEL: Record<WorkspacePermission, number> = { read: 0, run: 1, edit: 2, manage: 3 };

export function isWorkspaceRole(value: unknown): value is WorkspaceRole {
  return typeof value === 'string' && (WORKSPACE_ROLES as readonly string[]).includes(value);
}

export function roleAllows(role: WorkspaceRole, permission: WorkspacePermission): boolean {
  return ROLE_LEVEL[role] >= PERMISSION_LEVEL[permission];
}

export const ROLE_DESCRIPTIONS: Record<WorkspaceRole, string> = {
  admin: 'Everything, plus integrations, members and invites',
  editor: 'Create, change and delete scenarios and schedules, and run them',
  runner: 'Start and cancel runs, and read everything',
  viewer: 'Read scenarios, runs and reports',
};

/** "QA Team (EU)" -> "qa-team-eu". Empty when nothing usable is left. */
export function workspaceSlug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-') // runs are now single dashes, so trimming one at each end is enough
    .replace(/^-/, '')
    .slice(0, 48)
    .replace(/-$/, '');
}
