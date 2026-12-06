import { test, expect } from '@playwright/test';
import { ADMIN } from './env';
import { signIn } from './helpers';

test('pages need a signed-in user', async ({ page }) => {
  await page.goto('/scenarios');
  await expect(page).toHaveURL(/\/login/);
});

test('a wrong password is refused', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password').fill('not-the-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  await expect(page.getByText('Invalid email or password')).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test('signing in and out', async ({ page }) => {
  await signIn(page, ADMIN);
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto('/scenarios');
  await expect(page).toHaveURL(/\/login/);
});

test('the API refuses requests without a session or key', async ({ request }) => {
  const res = await request.get('/api/scenarios');
  expect(res.status()).toBe(401);
});
