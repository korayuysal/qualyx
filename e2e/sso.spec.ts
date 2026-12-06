import { test, expect, type Page } from '@playwright/test';
import { ADMIN } from './env';
import { signIn } from './helpers';
import { nextSsoUser } from './oidc-provider';

async function ssoSignIn(page: Page) {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in with Test SSO' }).click();
}

async function passwordSignIn(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test('a new SSO user is signed up without a password and asked for an invite code', async ({ page }) => {
  const stamp = Date.now();
  const email = `sso-${stamp}@e2e.test`;
  await nextSsoUser({ sub: `new-${stamp}`, email, email_verified: true, name: 'Sam Sso' });
  await ssoSignIn(page);
  await expect(page.getByRole('heading', { name: 'You are not in a workspace yet' })).toBeVisible();
  expect((await (await page.request.get('/api/auth/session')).json()).user.email).toBe(email);

  await page.context().clearCookies();
  await passwordSignIn(page, email, '');
  await passwordSignIn(page, email, 'any password at all');
  await expect(page.getByText('Invalid email or password')).toBeVisible();
});

test('a verified SSO email takes over its password account; an unverified one is refused', async ({ page, browser }) => {
  const stamp = Date.now();
  const email = `link-${stamp}@e2e.test`;
  const password = 'link password e2e';
  await signIn(page, ADMIN);
  const invite = await (await page.request.post('/api/workspaces/invites', { data: { role: 'editor' } })).json();
  const registered = await page.request.post('/api/auth/register', {
    data: { email, name: 'Lin K', password, inviteCode: invite.code },
  });
  expect(registered.status()).toBe(200);

  const user = await (await browser.newContext()).newPage();
  await nextSsoUser({ sub: `unverified-${stamp}`, email, email_verified: false });
  await ssoSignIn(user);
  await expect(user).toHaveURL(/\/login\?error=sso_email_not_verified/);
  await expect(user.getByText('Your sign-in provider did not confirm your email address.')).toBeVisible();

  await nextSsoUser({ sub: `verified-${stamp}`, email, email_verified: true });
  await ssoSignIn(user);
  await expect(user.getByTestId('workspace-role')).toHaveText('Your role: editor');

  // The password someone set before is gone.
  await user.context().clearCookies();
  await passwordSignIn(user, email, password);
  await expect(user.getByText('Invalid email or password')).toBeVisible();

  await page.goto('/audit?scope=platform');
  await expect(page.getByTestId('audit-table').locator('tr', { hasText: 'Linked a single sign-on account' }).first()).toContainText(email);
});

test('an email outside the allowed domains is refused with a reason', async ({ page }) => {
  await nextSsoUser({ sub: `eve-${Date.now()}`, email: 'eve@elsewhere.example', email_verified: true });
  await ssoSignIn(page);
  await expect(page).toHaveURL(/\/login\?error=sso_domain_not_allowed/);
  await expect(page.getByText('Your email domain is not allowed to sign in here.')).toBeVisible();
  expect((await (await page.request.get('/api/auth/session')).json())?.user).toBeUndefined();
});

test('a provider that sends the email only from userinfo still signs people in', async ({ page }) => {
  const stamp = Date.now();
  const email = `userinfo-${stamp}@e2e.test`;
  await nextSsoUser({ sub: `ui-${stamp}`, email, email_verified: true, emailOnlyInUserinfo: true });
  await ssoSignIn(page);
  await expect(page.getByRole('heading', { name: 'You are not in a workspace yet' })).toBeVisible();
  expect((await (await page.request.get('/api/auth/session')).json()).user.email).toBe(email);
});
