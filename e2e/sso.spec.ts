import { test, expect } from '@playwright/test';
import { ADMIN } from './env';
import { nextSsoUser } from './oidc-provider';

test('a new SSO user is signed up and asked for an invite code', async ({ page }) => {
  const stamp = Date.now();
  await nextSsoUser({ sub: `new-${stamp}`, email: `sso-${stamp}@e2e.test`, email_verified: true, name: 'Sam Sso' });
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in with Test SSO' }).click();
  await expect(page.getByRole('heading', { name: 'You are not in a workspace yet' })).toBeVisible();
  // No password was set: the password form cannot sign them in.
  const session = await (await page.request.get('/api/auth/session')).json();
  expect(session.user.email).toBe(`sso-${stamp}@e2e.test`);
});

test('an existing user with a verified email signs in through SSO as themselves', async ({ page }) => {
  await nextSsoUser({ sub: `admin-${Date.now()}`, email: ADMIN.email, email_verified: true, name: 'Someone Else' });
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in with Test SSO' }).click();
  await expect(page.getByTestId('workspace-role')).toHaveText('Your role: admin');

  await page.goto('/audit?scope=platform');
  await expect(page.getByTestId('audit-table').locator('tr', { hasText: 'Linked a single sign-on account' }).first()).toContainText(ADMIN.email);
});

test('an email outside the allowed domains is refused with a reason', async ({ page }) => {
  await nextSsoUser({ sub: `eve-${Date.now()}`, email: 'eve@elsewhere.example', email_verified: true });
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in with Test SSO' }).click();
  await expect(page).toHaveURL(/\/login\?error=sso_domain_not_allowed/);
  await expect(page.getByRole('alert')).toHaveText('Your email domain is not allowed to sign in here.');
  expect((await (await page.request.get('/api/auth/session')).json())?.user).toBeUndefined();
});
