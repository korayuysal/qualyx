import { NextResponse } from 'next/server';
import { asc, eq } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { db } from '@/lib/db';
import { requireWorkspace } from '@/lib/workspace';

export async function GET(request: Request) {
  const gate = await requireWorkspace(request, 'read');
  if (!gate.ok) return gate.response;

  const members = await db
    .select({
      userId: schema.users.id,
      name: schema.users.name,
      email: schema.users.email,
      role: schema.workspaceMembers.role,
      joinedAt: schema.workspaceMembers.createdAt,
    })
    .from(schema.workspaceMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.workspaceMembers.userId))
    .where(eq(schema.workspaceMembers.workspaceId, gate.access.workspace.id))
    .orderBy(asc(schema.workspaceMembers.createdAt));
  return NextResponse.json(members);
}
