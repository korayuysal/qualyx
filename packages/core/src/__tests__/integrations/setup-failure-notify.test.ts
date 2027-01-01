import { describe, it, expect, vi } from 'vitest';
import { Executor } from '../../executor.js';
import { runClaude } from '../../claude-runner.js';
import { SlackNotifier } from '../../integrations/slack.js';
import { EmailNotifier } from '../../integrations/email.js';
import { shouldTriggerPolicy } from '../../integrations/dispatcher.js';
import type { QualyxConfig } from '../../types/index.js';

vi.mock('../../claude-runner.js', () => ({
  runClaude: vi.fn(),
  isClaudeAvailable: vi.fn().mockResolvedValue(true),
}));

const config: QualyxConfig = {
  organization: { name: 'Org' },
  apps: [
    {
      name: 'shop',
      url: 'https://shop.test',
      setup: ['Log in'],
      rules: [{ id: 'r1', name: 'Checkout', severity: 'critical', steps: ['Buy'], validations: ['Paid'] }],
    },
  ],
};

describe('a failed setup triggers failure notifications', () => {
  it('counts as a failed run for every notifier and policy', async () => {
    vi.mocked(runClaude).mockResolvedValueOnce({
      status: 'failed',
      steps: [],
      validations: [],
      error: 'Login button not found',
    });
    const run = await new Executor(config, { retries: 0 }).run();

    expect(run.failed).toBe(1);
    expect(
      new SlackNotifier({ webhook_url: 'https://hooks.slack.test/x', on_failure: true, on_success: false }).shouldNotify(run),
    ).toBe(true);
    expect(
      new EmailNotifier({
        provider: 'smtp',
        to: ['a@b.test'],
        on_failure: true,
        on_success: false,
      } as never).shouldNotify(run),
    ).toBe(true);
    expect(shouldTriggerPolicy('failure', run)).toBe(true);
    expect(shouldTriggerPolicy('success', run)).toBe(false);
  });
});
