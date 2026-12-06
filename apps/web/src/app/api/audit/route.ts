import { NextResponse } from 'next/server';
import { requireWorkspace } from '@/lib/workspace';
import { auditCsvStream, auditPageSize, parseAuditParams, queryAuditEvents } from '@/lib/audit-query';

/**
 * The audit log of the current workspace, newest first, for its admins. `?scope=platform` gives events outside any
 * workspace (sign-ins, password changes) to platform admins. `?format=csv` downloads every matching event.
 */
export async function GET(request: Request) {
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const params = new URL(request.url).searchParams;
  const platform = params.get('scope') === 'platform';
  if (platform && !access.isPlatformAdmin) {
    return NextResponse.json({ error: 'Only platform admins can see sign-ins and other account events' }, { status: 403 });
  }
  const parsed = parseAuditParams(params);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const workspaceId = platform ? null : access.workspace.id;

  if (params.get('format') === 'csv') {
    const name = platform ? 'platform' : access.workspace.slug;
    return new NextResponse(auditCsvStream({ ...parsed.filter, workspaceId }), {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="qualyx-audit-${name}.csv"`,
      },
    });
  }

  const events = await queryAuditEvents({ ...parsed.filter, workspaceId });
  return NextResponse.json({
    events,
    nextBefore: events.length === auditPageSize(parsed.filter.limit) ? events[events.length - 1].id : null,
  });
}
