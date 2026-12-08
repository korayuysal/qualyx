/**
 * A small MCP server (stdio) that lets the agent read the test inbox without a shell.
 * Claude Code starts it with its own environment, which holds MAILOSAUR_API_KEY and MAILOSAUR_SERVER_ID:
 * the agent can search and read messages but never sees the key.
 */
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import MailosaurClient from 'mailosaur';

type Messages = Pick<MailosaurClient['messages'], 'search' | 'getById'>;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const MAX_BODY_CHARS = 4000;

export const MAILOSAUR_MCP_TOOLS = [
  {
    name: 'search_messages',
    description:
      'Find emails or SMS the app sent to the test inbox. Waits up to 10 seconds for one to arrive. Returns summaries (id, subject, from, to, received), newest first.',
    inputSchema: {
      type: 'object',
      properties: {
        sentTo: { type: 'string', description: 'The email address or phone number you entered in the app' },
        subject: { type: 'string', description: 'Optional text the subject contains' },
      },
      required: ['sentTo'],
    },
  },
  {
    name: 'get_message',
    description: 'Read one message by the id from search_messages: subject, text, links and codes.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
];

function text(value: unknown, isError = false) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }], isError };
}

async function callTool(messages: Messages, serverId: string, name: string, args: Record<string, unknown>) {
  if (name === 'search_messages') {
    if (typeof args.sentTo !== 'string' || !args.sentTo) return text('sentTo is required', true);
    const criteria = { sentTo: args.sentTo, ...(typeof args.subject === 'string' ? { subject: args.subject } : {}) };
    const result = await messages.search(serverId, criteria, { timeout: 10_000, errorOnTimeout: false, itemsPerPage: 20 });
    return text(
      (result.items ?? []).map((m) => ({ id: m.id, type: m.type, subject: m.subject, from: m.from, to: m.to, received: m.received })),
    );
  }
  if (name === 'get_message') {
    if (typeof args.id !== 'string' || !args.id) return text('id is required', true);
    const m = await messages.getById(args.id);
    // The key may reach other servers: keep the agent on this test inbox.
    if (m.server && m.server !== serverId) return text('Message not found', true);
    const links = [...(m.html?.links ?? []), ...(m.text?.links ?? [])].map((l) => ({ href: l.href, text: l.text }));
    const codes = [...(m.html?.codes ?? []), ...(m.text?.codes ?? [])].map((c) => c.value);
    return text({
      id: m.id,
      type: m.type,
      subject: m.subject,
      from: m.from,
      to: m.to,
      received: m.received,
      text: (m.text?.body ?? '').slice(0, MAX_BODY_CHARS),
      links,
      codes,
    });
  }
  return text(`Unknown tool: ${name}`, true);
}

/** Handle one JSON-RPC message; returns the response, or undefined for notifications. */
export async function handleMcpMessage(
  message: JsonRpcRequest,
  messages: Messages,
  serverId: string,
): Promise<Record<string, unknown> | undefined> {
  const { id, method, params = {} } = message;
  if (id === undefined || id === null) return undefined;
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });

  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'qualyx-mailosaur', version: '1.0.0' },
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: MAILOSAUR_MCP_TOOLS });
    case 'tools/call':
      try {
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        return reply(await callTool(messages, serverId, String(params.name), args));
      } catch (err) {
        return reply(text(`Mailosaur error: ${err instanceof Error ? err.message : String(err)}`, true));
      }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

function main(): void {
  const apiKey = process.env.MAILOSAUR_API_KEY;
  const serverId = process.env.MAILOSAUR_SERVER_ID;
  if (!apiKey || !serverId) {
    process.stderr.write('MAILOSAUR_API_KEY and MAILOSAUR_SERVER_ID are required\n');
    process.exit(1);
  }
  const messages = new MailosaurClient(apiKey).messages;
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let message: JsonRpcRequest;
    try {
      message = JSON.parse(line) as JsonRpcRequest;
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    void handleMcpMessage(message, messages, serverId).then((response) => {
      if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
