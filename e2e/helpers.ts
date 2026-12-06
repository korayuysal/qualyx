import { expect, type Page } from '@playwright/test';

export async function signIn(page: Page, user: { email: string; password: string }) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  // The login page navigates client-side and then refreshes: let both finish before the test navigates on.
  await page.waitForURL((url) => url.pathname === '/');
  await page.waitForLoadState('networkidle');
}

/** Describe a flow in plain English, let Qualyx build it, then create and run it. Returns on the run page. */
export async function createAndRun(page: Page, brief: string) {
  await page.goto('/scenarios/new');
  await page.getByPlaceholder(/^Example: Test https:\/\/myapp\.com/).fill(brief);
  await page.getByRole('button', { name: 'Build Flow Plan' }).click();
  await expect(page.getByPlaceholder('https://app.example.com')).not.toHaveValue('');
  await page.getByRole('button', { name: 'Create & Run Now' }).click();
  await expect(page).toHaveURL(/\/runs\/[0-9a-f-]{36}$/);
}
