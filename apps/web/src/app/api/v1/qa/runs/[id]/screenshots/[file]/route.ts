import fs from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { getScreenshotsRoot } from '@/lib/api-auth';

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; file: string }> },
) {
  const { id, file } = await context.params;
  const safeId = path.basename(id);
  const safeFile = path.basename(file);
  if (!/\.(png|jpg|jpeg|webp)$/i.test(safeFile)) {
    return NextResponse.json({ error: 'Invalid screenshot file type' }, { status: 400 });
  }

  const fullPath = path.join(getScreenshotsRoot(), safeId, safeFile);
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
      'Cache-Control': 'public, max-age=300',
    },
  });
}
