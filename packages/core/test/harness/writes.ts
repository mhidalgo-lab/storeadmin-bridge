// SPDX-License-Identifier: Apache-2.0
// For the tests of write tools: a server with an invented shop, approvals in memory, and a client that answers questions.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, InMemoryTransport } from '@modelcontextprotocol/server';
import {
  buildMcpServer,
  type Connection,
  createLogger,
  createStores,
  type FetchLike,
  MemoryWriteApprovals,
  type ToolCallEvent,
  type ToolContext,
  type ToolDefinition,
  webCryptoRandom,
} from '../../src/index.ts';
import { type FakeRequest, fakeStore, type Handler, storeFetch } from './fake-store.ts';
import { testContext } from './index.ts';

export type Answer = {
  readonly action: 'accept' | 'decline' | 'cancel';
  readonly content?: Record<string, unknown>;
};
export interface WriteResult {
  readonly isError: boolean;
  readonly text: string;
  readonly structured: Record<string, unknown>;
}

export interface WriteSetup {
  readonly approvals: MemoryWriteApprovals;
  /** Every request the store got. */
  readonly requests: FakeRequest[];
  /** What the store was asked to change. */
  writes(): FakeRequest[];
  /** The text of each question a person was asked, and its form. */
  readonly asked: Array<{ message: string; requestedSchema?: { properties: Record<string, unknown> } }>;
  /** Names of the audit events, in order. */
  events(): string[];
  readonly logs: string[];
  readonly clock: { now: number };
  call(args: Record<string, unknown>, tool?: string): Promise<WriteResult>;
  tools(): Promise<Array<{ name: string; description?: string; annotations?: Record<string, unknown> }>>;
}

export interface WriteSetupOptions {
  readonly tools: readonly ToolDefinition[];
  /** The store. Any other path is one it does not have. */
  readonly store?: Handler;
  /** In place of `store`: what sends the requests. */
  readonly fetch?: FetchLike;
  readonly connection?: Partial<Connection>;
  /** Default: every box ticked. */
  readonly answer?: Answer | ((asked: WriteSetup['asked'][number]) => Answer | Promise<Answer>);
  /** False: a client that cannot ask. */
  readonly elicitation?: { form?: object; url?: object } | false;
  /** With an approval page, as a team server has. Approve with `approvals.approveOnPanel`. */
  readonly panel?: boolean;
  readonly policy?: 'client' | 'panel';
  readonly dailyLimit?: number;
  /** `session`: a client of 2025 with stdio. `stateless`: the same with HTTP, where it cannot be asked. */
  readonly era?: 'modern' | 'session' | 'stateless';
  readonly approvals?: MemoryWriteApprovals;
  /** What the host adds to every context, such as a query cache. */
  readonly context?: Partial<ToolContext>;
  readonly onToolCall?: (event: ToolCallEvent) => void;
}

const everyBox = (asked: WriteSetup['asked'][number]): Answer => ({
  action: 'accept',
  content: Object.fromEntries(Object.keys(asked.requestedSchema?.properties ?? {}).map((k) => [k, true])),
});

export async function writeSetup(o: WriteSetupOptions): Promise<WriteSetup> {
  const era = o.era ?? 'modern';
  const requests: FakeRequest[] = [];
  const base = fakeStore();
  const fetch = o.fetch ?? storeFetch((r) => o.store?.(r), requests);
  const connection: Connection = {
    ...base.session.connection,
    writes: {},
    ...o.connection,
  };
  const logs: string[] = [];
  const clock = { now: Date.parse('2026-12-01T10:00:00Z') };
  const time = { now: () => clock.now };
  const logger = createLogger({ level: 'info', sink: (line) => logs.push(line) });
  const approvals =
    o.approvals ??
    new MemoryWriteApprovals({
      clock: time,
      random: webCryptoRandom,
      logger,
      ...(o.dailyLimit === undefined ? {} : { dailyLimit: o.dailyLimit }),
      ...(o.policy === undefined ? {} : { policy: o.policy }),
      ...(o.panel === true
        ? { approvalUrl: (id) => `https://sab.example.test/account/approvals/${id}` }
        : {}),
    });
  const stores = createStores([connection], connection.name, { fetch, loginHint: () => 'Sign in again.' });
  const build = () =>
    buildMcpServer({
      tools: o.tools,
      contextFor: () => testContext({ stores, clock: time, logger, writes: approvals, ...o.context }),
      sessionful: era === 'session',
      ...(o.onToolCall === undefined ? {} : { onToolCall: o.onToolCall }),
    });
  const asked: WriteSetup['asked'] = [];
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    {
      capabilities: (o.elicitation === false ? {} : { elicitation: o.elicitation ?? { form: {} } }) as never,
      ...(era === 'modern' ? { versionNegotiation: { mode: 'auto' as const } } : {}),
    },
  );
  if (o.elicitation !== false)
    client.setRequestHandler('elicitation/create', async (request) => {
      const params = request.params as unknown as WriteSetup['asked'][number];
      asked.push(params);
      const a = o.answer ?? everyBox;
      return (typeof a === 'function' ? await a(params) : a) as never;
    });
  if (era === 'session') {
    const [c, s] = InMemoryTransport.createLinkedPair();
    await build().connect(s);
    await client.connect(c);
  } else {
    const handler = createMcpHandler(build);
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://127.0.0.1/mcp'), {
        fetch: (input, init) =>
          handler.fetch(new Request(input instanceof Request ? input : String(input), init)),
      }),
    );
  }
  return {
    approvals,
    requests,
    asked,
    logs,
    clock,
    writes: () => requests.filter((r) => r.method !== 'GET' && r.path !== '/graphql'),
    events: () =>
      logs.map((l) => (JSON.parse(l) as { msg: string }).msg).filter((m) => m.startsWith('write.')),
    async call(args, tool = o.tools[0]?.name ?? '') {
      const r = (await client.callTool({ name: tool, arguments: args })) as {
        isError?: boolean;
        content: Array<{ text?: string }>;
        structuredContent?: Record<string, unknown>;
      };
      return {
        isError: r.isError === true,
        text: r.content.map((c) => c.text ?? '').join('\n'),
        structured: r.structuredContent ?? {},
      };
    },
    tools: async () => (await client.listTools()).tools as never,
  };
}
