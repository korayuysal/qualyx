import { describe, it, expect, vi } from 'vitest';
import { handleMcpMessage } from '../../mailosaur-mcp.js';

function fakeMessages() {
  return {
    search: vi.fn().mockResolvedValue({
      items: [{ id: 'm1', type: 'Email', subject: 'Confirm your account', to: [{ email: 'jan@abcd1234.mailosaur.net' }] }],
    }),
    getById: vi.fn().mockResolvedValue({
      id: 'm1',
      type: 'Email',
      server: 'abcd1234',
      subject: 'Confirm your account',
      text: { body: 'Your code is 123456', codes: [{ value: '123456' }], links: [] },
      html: { links: [{ href: 'https://shop.example.com/confirm?t=1', text: 'Confirm' }], codes: [] },
    }),
  };
}

const call = (id: number, name: string, args: Record<string, unknown>) => ({
  jsonrpc: '2.0' as const,
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

function payload(response: Record<string, unknown> | undefined) {
  const result = response?.result as { content: Array<{ text: string }>; isError: boolean };
  return { isError: result.isError, data: result.content[0].text };
}

describe('Mailosaur MCP server', () => {
  it('answers initialize and lists its two tools', async () => {
    const messages = fakeMessages();
    const init = await handleMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      messages,
      'abcd1234',
    );
    expect(init?.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} } });

    const list = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, messages, 'abcd1234');
    expect((list?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual([
      'search_messages',
      'get_message',
    ]);
  });

  it('does not answer notifications', async () => {
    expect(await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, fakeMessages(), 'abcd1234')).toBeUndefined();
  });

  it('searches only the configured server', async () => {
    const messages = fakeMessages();
    const response = await handleMcpMessage(call(3, 'search_messages', { sentTo: 'jan@abcd1234.mailosaur.net' }), messages, 'abcd1234');

    expect(messages.search).toHaveBeenCalledWith('abcd1234', { sentTo: 'jan@abcd1234.mailosaur.net' }, expect.any(Object));
    expect(JSON.parse(payload(response).data)).toEqual([
      expect.objectContaining({ id: 'm1', subject: 'Confirm your account' }),
    ]);
  });

  it('returns text, links and codes of a message', async () => {
    const response = await handleMcpMessage(call(4, 'get_message', { id: 'm1' }), fakeMessages(), 'abcd1234');
    const message = JSON.parse(payload(response).data);

    expect(message.codes).toEqual(['123456']);
    expect(message.links).toEqual([{ href: 'https://shop.example.com/confirm?t=1', text: 'Confirm' }]);
    expect(message.text).toBe('Your code is 123456');
  });

  it('refuses a message of another server', async () => {
    const response = await handleMcpMessage(call(5, 'get_message', { id: 'm1' }), fakeMessages(), 'other-server');
    expect(payload(response)).toEqual({ isError: true, data: 'Message not found' });
  });

  it('reports Mailosaur errors as tool errors, and unknown methods as JSON-RPC errors', async () => {
    const messages = fakeMessages();
    messages.search.mockRejectedValueOnce(new Error('401 Unauthorized'));
    const failed = await handleMcpMessage(call(6, 'search_messages', { sentTo: 'x@y.z' }), messages, 'abcd1234');
    expect(payload(failed)).toEqual({ isError: true, data: 'Mailosaur error: 401 Unauthorized' });

    const unknown = await handleMcpMessage({ jsonrpc: '2.0', id: 7, method: 'resources/list' }, messages, 'abcd1234');
    expect(unknown?.error).toMatchObject({ code: -32601 });
  });
});
