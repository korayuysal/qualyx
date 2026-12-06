/** One line saying what an audit event was, for people reading the log. */
export function describeAuditEvent(action: string, metadata: Record<string, unknown>): string {
  const str = (k: string) => (typeof metadata[k] === 'string' ? (metadata[k] as string) : '');
  const quoted = (k: string) => (str(k) ? ` “${str(k)}”` : '');
  const changed = Array.isArray(metadata.changed) && metadata.changed.length > 0
    ? `: ${(metadata.changed as unknown[]).map(String).join(', ')}`
    : '';
  switch (action) {
    case 'scenario.create': return `Created scenario${quoted('name')}`;
    case 'scenario.update': return `Changed scenario${quoted('name')}${changed}`;
    case 'scenario.delete': return `Deleted scenario${quoted('name')}`;
    case 'schedule.create': return `Created schedule ${str('cronExpression')}`.trim();
    case 'schedule.update': return `Changed schedule${changed}`;
    case 'schedule.delete': return 'Deleted schedule';
    case 'integration.create': return `Added ${str('type')} channel${quoted('name')}`;
    case 'integration.update': return `Changed channel${quoted('name')}${changed}`;
    case 'integration.delete': return `Deleted channel${quoted('name')}`;
    case 'integration.test': return `Sent a test to${quoted('name')} (${str('status')})`;
    case 'run.started': return `Started a run (${str('triggeredBy')})`;
    case 'run.completed': return `Run finished: ${Number(metadata.passed ?? 0)} passed, ${Number(metadata.failed ?? 0)} failed`;
    case 'run.failed': return 'Run failed';
    case 'run.cancelled': return 'Run cancelled';
    case 'run.notify': return `Re-sent the report to${quoted('channelName')} (${str('status')})`;
    case 'member.join': return `Joined as ${str('role')}`;
    case 'member.role_change': return `Changed role from ${str('from')} to ${str('to')}`;
    case 'member.remove': return `Removed member (${str('role')})`;
    case 'invite.create': return `Created an invite for a${str('role') === 'admin' ? 'n' : ''} ${str('role')}`;
    case 'invite.revoke': return 'Withdrew an invite';
    case 'workspace.create': return `Created workspace${quoted('name')}`;
    case 'user.register':
      if (str('role')) return `Signed up as ${str('role')}${str('method') === 'sso' ? ' with SSO' : ''}`;
      return str('method') === 'sso' ? 'Signed up with SSO' : 'Signed up';
    case 'user.login': return str('method') === 'sso' ? 'Signed in with SSO' : 'Signed in';
    case 'user.sso_linked': return 'Linked a single sign-on account';
    case 'user.login_failed': return str('email') ? `Failed sign-in for ${str('email')}` : 'Failed sign-in';
    case 'user.password_reset_requested': return 'Asked for a password reset link';
    case 'user.password_changed': return 'Changed password with a reset link';
    default: return action;
  }
}
