import { describe, it, expect } from 'vitest';
import { describeAuditEvent } from '@/lib/audit-describe';

describe('describeAuditEvent', () => {
  it('says what happened in words', () => {
    expect(describeAuditEvent('scenario.update', { name: 'Checkout', changed: ['name', 'url'] })).toBe('Changed scenario “Checkout”: name, url');
    expect(describeAuditEvent('run.completed', { passed: 3, failed: 1 })).toBe('Run finished: 3 passed, 1 failed');
    expect(describeAuditEvent('member.role_change', { from: 'viewer', to: 'runner' })).toBe('Changed role from viewer to runner');
    expect(describeAuditEvent('invite.create', { role: 'admin' })).toBe('Created an invite for an admin');
    expect(describeAuditEvent('invite.create', { role: 'viewer' })).toBe('Created an invite for a viewer');
    expect(describeAuditEvent('user.login_failed', { email: 'a@example.com' })).toBe('Failed sign-in for a@example.com');
  });

  it('falls back to the action name and tolerates missing details', () => {
    expect(describeAuditEvent('something.new', {})).toBe('something.new');
    expect(describeAuditEvent('scenario.create', {})).toBe('Created scenario');
    expect(describeAuditEvent('run.completed', {})).toBe('Run finished: 0 passed, 0 failed');
  });
});
