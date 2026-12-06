import { test, expect } from '@playwright/test';
import { ADMIN } from './env';
import { signIn } from './helpers';

test('an admin sees who changed what, filters it and exports it', async ({ page }) => {
  const name = `Audited ${Date.now()}`;
  await signIn(page, ADMIN);
  const created = await page.request.post('/api/scenarios', {
    data: { name, prompt: 'Open the page', url: 'https://shop.example.com' },
  });
  expect(created.status()).toBe(201);

  await page.goto('/');
  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Audit log' })).toBeVisible();
  const row = page.getByTestId('audit-table').locator('tr', { hasText: `Created scenario “${name}”` });
  await expect(row).toBeVisible();
  await expect(row).toContainText(ADMIN.email);

  await page.getByLabel('What').selectOption('run');
  await page.getByRole('button', { name: 'Filter' }).click();
  await expect(page).toHaveURL(/action=run/);
  await expect(page.getByText(`Created scenario “${name}”`)).toHaveCount(0);

  const csv = await page.request.get('/api/audit?format=csv&action=scenario');
  expect(csv.status()).toBe(200);
  expect(await csv.text()).toContain(name);

  await page.goto('/audit?scope=platform');
  await expect(page.getByTestId('audit-table').locator('tr', { hasText: 'Signed in' }).first()).toContainText(ADMIN.email);
});
