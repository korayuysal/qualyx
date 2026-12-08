import { NextResponse } from 'next/server';
import { eq, like, or } from 'drizzle-orm';
import { recordAudit, schema, workspaceSlug } from '@qualyx/core';
import { actorOf } from '@/lib/audit';
import { db } from '@/lib/db';
import { verifyApiOrSession } from '@/lib/api-auth';
import { isPlainObject, parseJsonBody } from '@/lib/http';
import { isUniqueViolation, listAccessibleWorkspaces, requireWorkspace } from '@/lib/workspace';

/** The workspaces the caller can open, and which one requests currently go to. */
export async function GET(request: Request) {
  const gate = await requireWorkspace(request, 'read');
  if (!gate.ok) return gate.response;
  const identity = await verifyApiOrSession(request);
  const { workspaces, isPlatformAdmin } = await listAccessibleWorkspaces(identity);
  return NextResponse.json({ current: gate.access.workspace.id, isPlatformAdmin, workspaces });
}

/** Platform admins create workspaces and become their first admin. */
export async function POST(request: Request) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  // Platform admins only: a signed-in admin or the server-wide key, never a workspace key.
  if (identity.role !== 'admin') {
    return NextResponse.json({ error: 'Only platform admins can create workspaces' }, { status: 403 });
  }

  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;
  const name = isPlainObject(bodyRes.data) && typeof bodyRes.data.name === 'string' ? bodyRes.data.name.trim() : '';
  const base = workspaceSlug(name);
  if (!name || name.length > 80 || !base) {
    return NextResponse.json({ error: 'Give the workspace a name of up to 80 characters' }, { status: 400 });
  }

  // Two admins may pick the same name at once: on a slug clash, look again and take the next free suffix.
  for (let attempt = 0; attempt < 5; attempt++) {
    const taken = new Set(
      (
        await db
          .select({ slug: schema.workspaces.slug })
          .from(schema.workspaces)
          .where(or(eq(schema.workspaces.slug, base), like(schema.workspaces.slug, `${base}-%`)))
      ).map((r) => r.slug),
    );
    let slug = base;
    for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;

    try {
      const workspace = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(schema.workspaces)
          .values({ name, slug, createdBy: identity.userId ?? null })
          .returning();
        if (identity.userId) {
          await tx
            .insert(schema.workspaceMembers)
            .values({ workspaceId: created.id, userId: identity.userId, role: 'admin' });
        }
        await recordAudit(tx, actorOf(identity, request), {
          workspaceId: created.id,
          action: 'workspace.create',
          targetType: 'workspace',
          targetId: created.id,
          metadata: { name, slug },
        });
        return created;
      });
      return NextResponse.json(workspace, { status: 201 });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  }
  return NextResponse.json({ error: 'Could not pick a free name for the workspace, try again' }, { status: 409 });
}
