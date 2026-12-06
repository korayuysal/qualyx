import { test, expect } from '@playwright/test';
import { ADMIN, MEMBER } from './env';
import { signIn } from './helpers';

const API_KEY = 'e2e-mailosaur-key-should-never-show';

test('an admin connects a Mailosaur inbox and never sees the key again', async ({ page }) => {
  await signIn(page, ADMIN);
  await page.goto('/integrations');

  await page.getByRole('button', { name: /Mailosaur Test Inbox/ }).click();
  const serverId = `e2e${Date.now().toString(36)}`; // the database is shared by all tests of a run
  await page.getByPlaceholder('abcd1234').fill(serverId);
  await page.locator('input[type="password"]').fill(API_KEY);
  await page.getByRole('button', { name: 'Save Integration' }).click();

  await expect(page.getByText('Connected "Mailosaur Test Inbox"')).toBeVisible();
  await page.reload();
  await expect(page.getByText(`server_id: ${serverId}`)).toBeVisible();
  expect(await page.content()).not.toContain(API_KEY);

  const list = await page.request.get('/api/integrations');
  expect(list.status()).toBe(200);
  expect(await list.text()).toContain(serverId);
  expect(await list.text()).not.toContain(API_KEY);

  // Leave no inbox behind for the other specs.
  const created = ((await list.json()) as Array<{ id: string; type: string }>).filter((i) => i.type === 'mailosaur');
  for (const { id } of created) expect((await page.request.delete(`/api/integrations/${id}`)).ok()).toBe(true);
});

test('a member cannot add integrations', async ({ page }) => {
  await signIn(page, MEMBER);
  const res = await page.request.post('/api/integrations', {
    data: { type: 'mailosaur', name: 'Sneaky', config: { api_key: 'k', server_id: 'abcd1234' } },
  });
  expect(res.status()).toBe(403);
});
