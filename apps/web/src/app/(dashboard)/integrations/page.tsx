import { db } from '@/lib/db';
import { getAppBaseUrl } from '@/lib/http';
import { schema } from '@qualyx/core';
import { desc } from 'drizzle-orm';
import { IntegrationsClient } from './integrations-client';

export const dynamic = 'force-dynamic';

export default async function IntegrationsPage() {
  const rows = await db
    .select()
    .from(schema.integrations)
    .orderBy(desc(schema.integrations.updatedAt));

  const appUrl = getAppBaseUrl() || 'https://your-qualyx-host';

  const initialIntegrations = rows.map((row) => ({
    id: row.id,
    type: row.type,
    name: row.name,
    enabled: row.enabled,
    isDefault: row.isDefault,
    notifyOn: row.notifyOn,
    configPreview: (row.configPreview ?? {}) as Record<string, unknown>,
    lastTestedAt: row.lastTestedAt?.toISOString() ?? null,
    lastTestStatus: row.lastTestStatus ?? null,
    lastTestError: row.lastTestError ?? null,
    updatedAt: row.updatedAt.toISOString(),
  }));

  return <IntegrationsClient initialIntegrations={initialIntegrations} appUrl={appUrl} />;
}
