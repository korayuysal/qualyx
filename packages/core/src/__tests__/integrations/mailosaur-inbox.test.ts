import { describe, it, expect, vi } from 'vitest';

const serversGet = vi.fn();
vi.mock('mailosaur', () => ({
  default: vi.fn(function () {
    return { servers: { get: serversGet }, messages: { create: vi.fn() } };
  }),
}));

const { checkMailosaurServer } = await import('../../integrations/mailosaur.js');
const { dispatchStoredIntegration, sendTestIntegrationNotification } = await import(
  '../../integrations/dispatcher.js'
);

const mailosaurIntegration = {
  id: 'i1',
  type: 'mailosaur' as const,
  name: 'Test inbox',
  enabled: true,
  notifyOn: 'always' as const,
  config: { api_key: 'key', server_id: 'abcd1234' },
};

const failedRun = {
  runId: 'r1',
  startedAt: '',
  completedAt: '',
  duration: 0,
  totalTests: 1,
  passed: 0,
  failed: 1,
  skipped: 0,
  environment: 'default',
  results: [],
};

describe('checkMailosaurServer', () => {
  it('passes when the server can be read', async () => {
    serversGet.mockResolvedValueOnce({ id: 'abcd1234' });
    await expect(checkMailosaurServer({ api_key: 'key', server_id: 'abcd1234' })).resolves.toBeUndefined();
    expect(serversGet).toHaveBeenCalledWith('abcd1234');
  });

  it.each([
    [401, 'Mailosaur rejected the API key'],
    [404, 'Mailosaur server "abcd1234" was not found'],
  ])('explains HTTP %s', async (status, message) => {
    serversGet.mockRejectedValueOnce(Object.assign(new Error('x'), { httpStatusCode: status }));
    await expect(checkMailosaurServer({ api_key: 'key', server_id: 'abcd1234' })).rejects.toThrow(message);
  });
});

describe('Mailosaur as a stored integration', () => {
  it('never receives run reports', async () => {
    const outcome = await dispatchStoredIntegration(mailosaurIntegration, failedRun, 'Scenario', undefined, {
      forceSend: true,
    });
    expect(outcome.status).toBe('skipped');
  });

  it('"test" checks the connection instead of sending a report', async () => {
    serversGet.mockResolvedValueOnce({ id: 'abcd1234' });
    expect((await sendTestIntegrationNotification(mailosaurIntegration)).status).toBe('sent');

    serversGet.mockRejectedValueOnce(Object.assign(new Error('x'), { httpStatusCode: 401 }));
    const failed = await sendTestIntegrationNotification(mailosaurIntegration);
    expect(failed).toMatchObject({ status: 'failed', error: 'Mailosaur rejected the API key' });
  });
});
