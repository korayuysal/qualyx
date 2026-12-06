import { test, expect } from '@playwright/test';
import { ADMIN } from './env';
import { createAndRun, signIn } from './helpers';

// The worker runs these through the stand-in Claude CLI (e2e/bin/claude); the shop URLs are never opened.

test.beforeEach(async ({ page }) => {
  await signIn(page, ADMIN);
});

test('a checkout flow gets generated test data, runs, and stops before paying', async ({ page }) => {
  await page.goto('/scenarios/new');
  await page.getByPlaceholder(/^Example: Test https:\/\/myapp\.com/).fill('Add a shirt to the cart and check out on https://shop.e2e.test');
  await page.getByRole('button', { name: 'Build Flow Plan' }).click();

  // Suggested from the brief; payment test mode stays off for an unknown site.
  await expect(page.getByRole('checkbox', { name: /Generate fake customer and traveler data/ })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: /payments run in test\/sandbox mode/ })).not.toBeChecked();

  await page.getByRole('button', { name: 'Create & Run Now' }).click();
  await expect(page).toHaveURL(/\/runs\/[0-9a-f-]{36}$/);
  await expect(page.getByText('COMPLETED')).toBeVisible({ timeout: 45_000 });

  const report = await (await page.request.get(`${page.url().replace('/runs/', '/api/runs/')}/report?format=json`)).json();
  const [result] = report.results;
  expect(result.test_data.customer.email).toMatch(/@/);
  expect(JSON.stringify(result.validations)).toContain('Not checked: stopped before payment');
  // The agent got the generated customer to fill the form with.
  expect(result.steps.map((s: { step: string }) => s.step)).toContain(
    `Fill the customer form as ${result.test_data.customer.email}`,
  );
});

test('a failing flow shows the failure', async ({ page }) => {
  await createAndRun(page, 'Open https://shop.e2e.test and buy the E2E_FAIL item');

  await expect(page.getByText('FAILED', { exact: true }).first()).toBeVisible({ timeout: 45_000 });
  await page.getByRole('button', { name: /^FAILED / }).click();
  await expect(page.getByText('Buy button not found').first()).toBeVisible();
});

test('a cancelled run stays cancelled when the agent finishes anyway', async ({ page }) => {
  await createAndRun(page, 'Open https://shop.e2e.test and wait for E2E_SLOW results');
  await expect(page.getByText('Running...')).toBeVisible();

  await page.getByRole('button', { name: 'Cancel Run' }).click();
  await expect(page.getByText('CANCELLED')).toBeVisible();

  // The stand-in still answers "passed" after 8s: the worker must not overwrite the cancellation.
  const runApi = page.url().replace('/runs/', '/api/v1/qa/runs/');
  await page.waitForTimeout(10_000);
  expect((await (await page.request.get(runApi)).json()).status).toBe('cancelled');
  await page.reload();
  await expect(page.getByText('CANCELLED')).toBeVisible();
});
