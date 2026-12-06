import { describe, it, expect, vi, beforeEach } from 'vitest';
import bcryptjs from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { WS, freshDatabase, request, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);

const register = await import('@/app/api/auth/register/route');

const account = { email: 'new@example.com', password: 'correct horse battery', name: 'New User' };

async function addInvite(code: string, expiresAt?: Date) {
  await state.db.insert(schema.inviteCodes).values({ code, workspaceId: WS, expiresAt: expiresAt ?? null });
}

describe('POST /api/auth/register', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('creates a member with a hashed password and uses up the invite', async () => {
    await addInvite('WELCOME1');

    const res = await register.POST(request('/api/auth/register', { body: { ...account, inviteCode: 'WELCOME1' } }));

    expect(res.status).toBe(200);
    const [user] = await state.db.select().from(schema.users).where(eq(schema.users.email, account.email));
    expect(user.role).toBe('member');
    expect(user.passwordHash).not.toContain(account.password);
    expect(await bcryptjs.compare(account.password, user.passwordHash ?? '')).toBe(true);
    const [invite] = await state.db.select().from(schema.inviteCodes);
    expect(invite.usedBy).toBe(user.id);
  });

  it('refuses a used, unknown or expired invite', async () => {
    await addInvite('ONCE');
    await register.POST(request('/api/auth/register', { body: { ...account, inviteCode: 'ONCE' } }));

    const reused = await register.POST(request('/api/auth/register', { body: { ...account, email: 'b@example.com', inviteCode: 'ONCE' } }));
    expect(reused.status).toBe(400);

    const unknown = await register.POST(request('/api/auth/register', { body: { ...account, email: 'c@example.com', inviteCode: 'NOPE' } }));
    expect(unknown.status).toBe(400);

    await addInvite('OLD', new Date(Date.now() - 60_000));
    const expired = await register.POST(request('/api/auth/register', { body: { ...account, email: 'd@example.com', inviteCode: 'OLD' } }));
    expect(expired.status).toBe(400);
    expect((await expired.json()).error).toMatch(/expired/);
    expect(await state.db.select().from(schema.users)).toHaveLength(1);
  });

  it('refuses an email that is already registered', async () => {
    await addInvite('A');
    await addInvite('B');
    await register.POST(request('/api/auth/register', { body: { ...account, inviteCode: 'A' } }));

    const again = await register.POST(request('/api/auth/register', { body: { ...account, inviteCode: 'B' } }));

    expect(again.status).toBe(400);
    expect(await state.db.select().from(schema.users)).toHaveLength(1);
  });

  it('requires every field', async () => {
    await addInvite('X');
    const res = await register.POST(request('/api/auth/register', { body: { email: 'a@example.com', inviteCode: 'X' } }));
    expect(res.status).toBe(400);
  });
});
