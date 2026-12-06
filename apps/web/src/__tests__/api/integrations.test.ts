import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { decryptSecret, schema } from '@qualyx/core';
import { freshDatabase, params, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);

const integrations = await import('@/app/api/integrations/route');
const integration = await import('@/app/api/integrations/[id]/route');

const mailosaur = { type: 'mailosaur', name: 'Test inbox', config: { api_key: 'msk_live_secret_123', server_id: 'abcd1234' } };

async function stored(id: string) {
  const [row] = await state.db.select().from(schema.integrations).where(eq(schema.integrations.id, id));
  return row;
}

describe('/api/integrations', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('lets only admins add integrations', async () => {
    expect((await integrations.POST(request('/api/integrations', { body: mailosaur }))).status).toBe(401);
    await signInAs('member');
    const res = await integrations.POST(request('/api/integrations', { body: mailosaur }));
    expect(res.status).toBe(403);
  });

  it('stores a Mailosaur inbox encrypted and only shows a masked key', async () => {
    await signInAs('admin');
    const res = await integrations.POST(request('/api/integrations', { body: mailosaur }));
    expect(res.status).toBe(201);
    const body = await res.json();

    expect(JSON.stringify(body)).not.toContain('msk_live_secret_123');
    expect(body.configPreview.server_id).toBe('abcd1234');

    const row = await stored(body.id);
    expect(row.configEncrypted).not.toContain('msk_live_secret_123');
    expect(JSON.parse(decryptSecret(row.configEncrypted, undefined, `${row.id}:mailosaur`))).toEqual(mailosaur.config);

    const list = await integrations.GET(request('/api/integrations'));
    expect(list.status).toBe(200);
    const items = await list.json();
    expect(items).toEqual([expect.objectContaining({ id: body.id, type: 'mailosaur' })]);
    expect(String(items[0].configPreview.api_key)).not.toBe('');
    expect(JSON.stringify(items)).not.toContain('msk_live_secret_123');
  });

  it('refuses a Mailosaur inbox without a key or with a bad server ID', async () => {
    await signInAs('admin');
    for (const config of [{ server_id: 'abcd1234' }, { api_key: 'k', server_id: 'no spaces!' }, { api_key: 'k' }]) {
      const res = await integrations.POST(request('/api/integrations', { body: { ...mailosaur, config } }));
      expect(res.status).toBe(400);
    }
  });

  it('refuses Slack webhooks outside hooks.slack.com and webhook URLs that do not parse', async () => {
    await signInAs('admin');
    const slack = await integrations.POST(
      request('/api/integrations', { body: { type: 'slack', name: 'S', config: { webhook_url: 'https://evil.example.com/hook' } } }),
    );
    expect(slack.status).toBe(400);

    const webhook = await integrations.POST(
      request('/api/integrations', { body: { type: 'webhook', name: 'W', config: { url: 'not a url' } } }),
    );
    expect(webhook.status).toBe(400);
  });

  it('refuses unknown integration types', async () => {
    await signInAs('admin');
    const res = await integrations.POST(request('/api/integrations', { body: { type: 'pager', name: 'P', config: {} } }));
    expect(res.status).toBe(400);
  });

  it('lets admins rename, disable and delete an integration, but not members', async () => {
    await signInAs('admin');
    const { id } = await (await integrations.POST(request('/api/integrations', { body: mailosaur }))).json();

    const patch = await integration.PATCH(
      request(`/api/integrations/${id}`, { method: 'PATCH', body: { name: 'Inbox 2', enabled: false } }),
      params({ id }),
    );
    expect(patch.status).toBe(200);
    expect(await stored(id)).toMatchObject({ name: 'Inbox 2', enabled: false });

    await signInAs('member');
    const memberDelete = await integration.DELETE(request(`/api/integrations/${id}`, { method: 'DELETE' }), params({ id }));
    expect(memberDelete.status).toBe(403);

    await signInAs('admin');
    const del = await integration.DELETE(request(`/api/integrations/${id}`, { method: 'DELETE' }), params({ id }));
    expect(del.status).toBeLessThan(300);
    expect(await stored(id)).toBeUndefined();
  });
});
