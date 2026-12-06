import { describe, it, expect, vi, beforeEach } from 'vitest';
import bcryptjs from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { hashResetToken, schema } from '@qualyx/core';
import { freshDatabase, request, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);

const forgot = await import('@/app/api/auth/forgot-password/route');
const reset = await import('@/app/api/auth/reset-password/route');

const NEW_PASSWORD = 'a much longer new password';

async function addUserWithToken(token: string, expiresAt = new Date(Date.now() + 30 * 60_000)) {
  const [user] = await state.db
    .insert(schema.users)
    .values({ email: 'reset@example.com', name: 'Reset', passwordHash: await bcryptjs.hash('old password', 4) })
    .returning();
  await state.db.insert(schema.passwordResetTokens).values({ userId: user.id, tokenHash: hashResetToken(token), expiresAt });
  return user;
}

async function passwordHash(id: string) {
  const [user] = await state.db.select().from(schema.users).where(eq(schema.users.id, id));
  return user;
}

describe('password reset routes', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('answers the same for known and unknown emails', async () => {
    await addUserWithToken('unused');
    const known = await forgot.POST(request('/x', { body: { email: 'reset@example.com' } }));
    const unknown = await forgot.POST(request('/x', { body: { email: 'nobody@example.com' } }));
    expect([known.status, await known.json()]).toEqual([unknown.status, await unknown.json()]);
  });

  it('sets the new password once, ends old sessions, and refuses the link a second time', async () => {
    const user = await addUserWithToken('good-token');

    const res = await reset.POST(request('/x', { body: { token: 'good-token', password: NEW_PASSWORD } }));

    expect(res.status).toBe(200);
    const updated = await passwordHash(user.id);
    expect(await bcryptjs.compare(NEW_PASSWORD, updated.passwordHash ?? '')).toBe(true);
    expect(updated.passwordChangedAt).not.toBeNull();

    const again = await reset.POST(request('/x', { body: { token: 'good-token', password: 'yet another password!' } }));
    expect(again.status).toBe(400);
  });

  it('refuses unknown and expired tokens and leaves the password alone', async () => {
    const user = await addUserWithToken('old-token', new Date(Date.now() - 1000));

    expect((await reset.POST(request('/x', { body: { token: 'old-token', password: NEW_PASSWORD } }))).status).toBe(400);
    expect((await reset.POST(request('/x', { body: { token: 'made-up', password: NEW_PASSWORD } }))).status).toBe(400);
    expect(await bcryptjs.compare('old password', (await passwordHash(user.id)).passwordHash ?? '')).toBe(true);
  });

  it('refuses bodies that are not JSON objects', async () => {
    expect((await reset.POST(request('/x', { body: '[]' }))).status).toBe(400);
    expect((await forgot.POST(request('/x', { body: '{' }))).status).toBe(400);
  });
});
