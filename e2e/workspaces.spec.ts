import { test, expect, type Page } from '@playwright/test';
import { ADMIN } from './env';
import { signIn } from './helpers';

async function scenarioNames(page: Page) {
  const res = await page.request.get('/api/scenarios');
  expect(res.status()).toBe(200);
  return ((await res.json()) as { name: string }[]).map((s) => s.name);
}

test('an admin creates a workspace and invites a viewer, who sees only that workspace and cannot run', async ({
  page,
  browser,
}) => {
  const stamp = Date.now();
  const workspaceName = `Payments ${stamp}`;
  await signIn(page, ADMIN);

  // Something in Default that must not show up in the new workspace.
  const seeded = await page.request.post('/api/scenarios', {
    data: { name: `Default only ${stamp}`, prompt: 'Open the page', url: 'https://shop.example.com' },
  });
  expect(seeded.status()).toBe(201);

  await page.goto('/workspace');
  await page.getByLabel('Workspace name').fill(workspaceName);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: workspaceName })).toBeVisible();
  await expect(page.getByLabel('Workspace', { exact: true })).toHaveValue(/.+/);
  expect(await scenarioNames(page)).not.toContain(`Default only ${stamp}`);
  // The pages, not only the API, show the new workspace's data.
  await page.goto('/scenarios');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByText(`Default only ${stamp}`)).toHaveCount(0);
  await page.goto('/workspace');

  await page.getByLabel('Invite role').selectOption('viewer');
  await page.getByRole('button', { name: 'Create invite' }).click();
  const code = (await page.getByTestId('new-invite-code').textContent())?.trim() ?? '';
  expect(code).not.toBe('');

  const viewerContext = await browser.newContext();
  const viewer = await viewerContext.newPage();
  await viewer.goto(`/register?code=${encodeURIComponent(code)}`);
  await viewer.getByLabel('Name').fill('Vera Viewer');
  await viewer.getByLabel('Email').fill(`viewer-${stamp}@e2e.test`);
  await viewer.getByLabel('Password').fill('viewer password e2e');
  await viewer.getByRole('button', { name: 'Create account' }).click();
  await viewer.waitForURL((url) => url.pathname === '/');

  await expect(viewer.locator('#workspace-switcher')).toHaveText(workspaceName);
  await expect(viewer.getByTestId('workspace-role')).toHaveText('Your role: viewer');
  expect(await scenarioNames(viewer)).toEqual([]);

  const run = await viewer.request.post('/api/runs', { data: { scenarioId: (await seeded.json()).id } });
  expect(run.status()).toBe(403);
  const create = await viewer.request.post('/api/scenarios', {
    data: { name: 'Not allowed', prompt: 'p', url: 'https://shop.example.com' },
  });
  expect(create.status()).toBe(403);

  // The admin sees the new member and can switch back to Default.
  await page.reload();
  await expect(page.getByTestId('member-row').filter({ hasText: `viewer-${stamp}@e2e.test` })).toBeVisible();
  await page.getByLabel('Workspace', { exact: true }).selectOption({ label: 'Default' });
  await page.waitForURL((url) => url.pathname === '/');
  await expect.poll(() => scenarioNames(page)).toContain(`Default only ${stamp}`);
  await page.goto('/scenarios');
  await expect(page.getByText(`Default only ${stamp}`)).toBeVisible();
  await viewerContext.close();
});

test('a signed-in user without a workspace is asked for an invite code', async ({ browser, page }) => {
  const stamp = Date.now();
  await signIn(page, ADMIN);
  await page.goto('/workspace');
  const created = await page.request.post('/api/workspaces', { data: { name: `Mobile ${stamp}` } });
  expect(created.status()).toBe(201);
  const switched = await page.request.post('/api/workspaces/switch', { data: { workspaceId: (await created.json()).id } });
  expect(switched.status()).toBe(200);
  const invite = await page.request.post('/api/workspaces/invites', { data: { role: 'editor' } });
  const { code } = (await invite.json()) as { code: string };

  // Sign up into the new workspace, then get removed from it: the user is left with no workspace.
  const ctx = await browser.newContext();
  const user = await ctx.newPage();
  await user.goto(`/register?code=${encodeURIComponent(code)}`);
  await user.getByLabel('Name').fill('Nomad');
  await user.getByLabel('Email').fill(`nomad-${stamp}@e2e.test`);
  await user.getByLabel('Password').fill('nomad password e2e');
  await user.getByRole('button', { name: 'Create account' }).click();
  await user.waitForURL((url) => url.pathname === '/');

  const members = (await (await page.request.get('/api/workspaces/members')).json()) as { userId: string; email: string }[];
  const nomad = members.find((m) => m.email === `nomad-${stamp}@e2e.test`);
  expect(nomad).toBeDefined();
  expect((await page.request.delete(`/api/workspaces/members/${nomad!.userId}`)).status()).toBe(200);

  await user.reload();
  await expect(user.getByRole('heading', { name: 'You are not in a workspace yet' })).toBeVisible();
  const again = await page.request.post('/api/workspaces/invites', { data: { role: 'runner' } });
  await user.getByLabel('Invite code').fill(((await again.json()) as { code: string }).code);
  await user.getByRole('button', { name: 'Join' }).click();
  await expect(user.getByTestId('workspace-role')).toHaveText('Your role: runner');
  await ctx.close();
});
