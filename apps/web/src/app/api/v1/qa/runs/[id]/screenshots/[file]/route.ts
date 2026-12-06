import fs from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { getScreenshotsRoot } from '@/lib/api-auth';
import { requireWorkspaceOf, runWorkspaceId } from '@/lib/workspace';
import { db } from '@/lib/db';
import { schema } from '@qualyx/core';
import { and, eq } from 'drizzle-orm';
import { isValidUuid } from '@/lib/http';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; file: string }> },
) {
  const { id, file } = await params;
  const gate = await requireWorkspaceOf(request, 'read', () => runWorkspaceId(id), 'Screenshot not found');
  if (!gate.ok) return gate.response;
  const { access } = gate;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Screenshot not found' }, { status: 404 });
  }

  const [run] = await db
    .select({ id: schema.runs.id })
    .from(schema.runs)
    .where(and(eq(schema.runs.id, id), eq(schema.runs.workspaceId, access.workspace.id)))
    .limit(1);
  if (!run) return NextResponse.json({ error: 'Screenshot not found' }, { status: 404 });

  const safeRunId = path.basename(id);
  const safeFile = path.basename(file);
  if (!/\.(png|jpg|jpeg|webp)$/i.test(safeFile)) {
    return NextResponse.json({ error: 'Invalid image file' }, { status: 400 });
  }

  const fullPath = path.join(getScreenshotsRoot(), safeRunId, safeFile);
  if (!fs.existsSync(fullPath)) {
    return NextResponse.json({ error: 'Screenshot not found' }, { status: 404 });
  }

  const ext = path.extname(safeFile).toLowerCase();
  const contentType =
    ext === '.jpg' || ext === '.jpeg'
      ? 'image/jpeg'
      : ext === '.webp'
      ? 'image/webp'
      : 'image/png';

  const bytes = fs.readFileSync(fullPath);
  return new NextResponse(bytes, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
