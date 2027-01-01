// SPDX-License-Identifier: Apache-2.0
// MCP Tasks (ADR-0030): which tools may run as one, who sees a task, the limits, and what happens to work and results.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildMcpServer,
  builtInRegistry,
  codeExtensionPack,
  createBudget,
  createTaskHost,
  DEFAULT_LIMITS,
  defineTool,
  isTaskCapable,
  QueryCache,
  silentLogger,
  systemClock,
  type TaskBinding,
  type TaskHost,
  type TaskLimits,
  type ToolCallEvent,
  type ToolContext,
  type ToolDefinition,
} from '../src/index.ts';
import { type Any, accepted, reader } from './harness/code.ts';
import { fakeStore } from './harness/fake-store.ts';
import { testContext } from './harness/index.ts';

const hosts: TaskHost[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const host of hosts.splice(0)) await host.close();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !ok(); i++) await pause(5);
  expect(ok()).toBe(true);
}

/** A tool whose work the test holds, releases and watches. */
function slow(options: { deaf?: boolean; size?: number; name?: string } = {}) {
  const state = { held: false, started: 0, aborted: 0 };
  const tool = defineTool({
    name: options.name ?? 'slow_report',
    title: 'Slow report',
    description: 'Takes as long as the test wants.',
    kind: 'read',
    pack: 'test',
    storeScope: 'global',
    cost: 3,
    task: true,
    inputSchema: z.object({ note: z.string().max(40).optional() }),
    handler: async (_args, ctx) => {
      state.started++;
      ctx.budget.spend(1);
      if (state.held)
        await new Promise<void>((resolve, reject) => {
          releases.push(resolve);
          ctx.signal?.addEventListener('abort', () => {
            state.aborted++;
            if (!options.deaf) reject(new Error('stopped'));
          });
        });
      return { text: 'x'.repeat(options.size ?? 4) };
    },
  });
  return { state, tool };
}

interface Setup {
  readonly tools?: readonly ToolDefinition[];
  readonly limits?: Partial<TaskLimits>;
  readonly context?: () => ToolContext;
  readonly clock?: { now(): number };
}

function setup(options: Setup = {}) {
  const report = slow();
  const tools = options.tools ?? [report.tool];
  const host = createTaskHost({
    logger: silentLogger,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  hosts.push(host);
  const events: ToolCallEvent[] = [];
  const ended: string[] = [];
  /** A client of one caller: its requests are answered with its binding. */
  const client = async (binding: Partial<TaskBinding> = {}) => {
    const who: TaskBinding = { person: 'ada', key: 'ada/laptop/harbor', scope: 'one', ...binding };
    const handler = createMcpHandler(() =>
      buildMcpServer({
        tools,
        tasks: host.forRequest({ ...who, onEnd: async () => void ended.push(who.person) }).hosting,
        contextFor:
          options.context ?? (() => testContext({ budget: createBudget(DEFAULT_LIMITS.callBudget) })),
        onToolCall: (e) => events.push(e),
      }),
    );
    const tasks = new TasksClientExtension();
    const mcp = new Client(
      { name: 'test', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' }, extensions: [tasks] },
    );
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
        fetch: (input, init) => handler.fetch(new Request(String(input), init)),
      }),
    );
    const call = (args: Record<string, unknown> = {}, name = tools[0]?.name ?? '') =>
      tasks.callTool({ name, arguments: args });
    const start = async (args: Record<string, unknown> = {}, name?: string) => {
      const outcome = await call(args, name);
      if (outcome.kind !== 'task') throw new Error(`expected a task: ${JSON.stringify(outcome)}`);
      return outcome.task.taskId;
    };
    const done = async (id: string) =>
      (await tasks.waitFor(id, { pollIntervalMs: 5 })) as unknown as {
        status: string;
        statusMessage: string;
        result?: { isError?: boolean; content: Array<{ text: string }> };
      };
    const refusal = async (args: Record<string, unknown> = {}) => {
      const outcome = await call(args);
      expect(outcome.kind).toBe('result');
      return JSON.stringify(outcome);
    };
    return { mcp, tasks, call, start, done, refusal };
  };
  return { host, client, events, ended, ...report };
}

describe('which tools may run as a task', () => {
  it('are the reports and nothing that changes a store', () => {
    const all = builtInRegistry().list();
    expect(
      all
        .filter(isTaskCapable)
        .map((t) => t.name)
        .sort(),
    ).toEqual([
      'compare_store_views',
      'report_catalog_quality',
      'report_orders_at_risk',
      'report_promotion_conflicts',
    ]);
    const writes = all.filter((t) => t.write !== undefined);
    expect(writes.length).toBeGreaterThan(0);
    // Not even one that says it takes long.
    expect(writes.filter((t) => isTaskCapable({ ...t, task: true }))).toEqual([]);
  });

  it('runs other tools, and refused arguments, in the request', async () => {
    const quick = defineTool({
      name: 'quick',
      title: 'Quick',
      description: 'Answers at once.',
      kind: 'read',
      pack: 'test',
      storeScope: 'global',
      cost: 0,
      inputSchema: z.object({}),
      handler: async () => ({ text: 'ok' }),
    });
    const { tool } = slow();
    const t = setup({ tools: [tool, quick] });
    const me = await t.client();
    expect((await me.call({}, 'quick')).kind).toBe('result');
    expect((await me.call({ note: 'n'.repeat(41) })).kind).toBe('result');
    expect(t.events.map((e) => e.errorCode)).toEqual([null, 'SAB_INPUT_INVALID']);
  });

  it('is announced only by a server that has a host', async () => {
    const handler = createMcpHandler(() => buildMcpServer({ tools: [slow().tool], contextFor: testContext }));
    const mcp = new Client(
      { name: 'test', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' }, extensions: [new TasksClientExtension()] },
    );
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
        fetch: (input, init) => handler.fetch(new Request(String(input), init)),
      }),
    );
    expect(mcp.getServerCapabilities()?.extensions).toBeUndefined();
    const t = setup();
    expect((await t.client()).mcp.getServerCapabilities()?.extensions).toHaveProperty(
      'io.modelcontextprotocol/tasks',
    );
  });
});

describe('a task', () => {
  it('answers at once and gives the result when the work ends, which is observed then', async () => {
    const t = setup();
    t.state.held = true;
    const me = await t.client();
    const id = await me.start({ note: 'secret words' });
    await until(() => t.state.started === 1);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const working = await me.tasks.get(id);
    expect(working).toMatchObject({ status: 'working' });
    // Numbers only: nothing of the call.
    expect(JSON.stringify(working)).toContain('1 request(s) so far');
    expect(JSON.stringify(working)).not.toContain('secret');
    expect(t.events).toEqual([]);
    releases.splice(0)[0]?.();
    expect(await me.done(id)).toMatchObject({ status: 'completed', result: { content: [{ text: 'xxxx' }] } });
    expect(t.events).toMatchObject([{ status: 'ok', upstreamRequests: 1 }]);
    expect(t.ended).toEqual(['ada']);
  });

  it('is nobody else: another person, token or workspace cannot read or cancel it', async () => {
    const t = setup();
    t.state.held = true;
    const id = await (await t.client()).start();
    for (const key of ['bob/laptop/harbor', 'ada/phone/harbor', 'ada/laptop/cove']) {
      const other = await t.client({ key });
      await expect(other.tasks.get(id)).rejects.toThrow(/Task not found/);
      await expect(other.tasks.cancel(id)).rejects.toThrow(/Task not found/);
    }
    // Still there, and still running, for its owner.
    expect((await (await t.client()).tasks.get(id)).status).toBe('working');
    expect(t.state.aborted).toBe(0);
    await expect((await t.client()).tasks.get('0')).rejects.toThrow(/Task not found/);
  });

  it('is lost when what its owner reaches changes, and does not come back', async () => {
    const t = setup();
    const me = await t.client();
    const id = await me.start();
    await me.done(id);
    await expect((await t.client({ scope: 'two' })).tasks.get(id)).rejects.toThrow(/Task not found/);
    await expect(me.tasks.get(id)).rejects.toThrow(/Task not found/);
    const second = await me.start();
    await me.done(second);
    await expect((await t.client({ tools: new Set() })).tasks.get(second)).rejects.toThrow(/Task not found/);
  });

  it('stops its work when it is cancelled, and records the call once', async () => {
    const t = setup();
    t.state.held = true;
    const me = await t.client();
    const id = await me.start();
    await until(() => t.state.started === 1);
    await me.tasks.cancel(id);
    expect((await me.tasks.get(id)).status).toBe('cancelled');
    await until(() => t.ended.length === 1);
    expect(t.state.aborted).toBe(1);
    expect(t.events).toMatchObject([{ status: 'error', upstreamRequests: 1 }]);
    await me.tasks.cancel(id);
    expect((await me.tasks.get(id)).status).toBe('cancelled');
  });

  it('records work that ignores its signal, once, without waiting for it', async () => {
    const deaf = slow({ deaf: true });
    const t = setup({ tools: [deaf.tool], limits: { timeLimitMs: 20, abandonMs: 20 } });
    deaf.state.held = true;
    const me = await t.client();
    expect(await me.done(await me.start())).toMatchObject({
      status: 'failed',
      statusMessage: 'The task ran longer than this server allows.',
    });
    expect(t.events).toMatchObject([{ status: 'error', errorCode: 'SAB_UPSTREAM_TIMEOUT' }]);
    releases.splice(0)[0]?.();
    await pause(20);
    expect(t.events).toHaveLength(1);
    expect(t.ended).toHaveLength(1);
  });

  it('stops when a look at the access says it ended, and when that cannot be looked at', async () => {
    for (const recheck of [
      async () => undefined,
      async () => ({ scope: 'two' }),
      async () => {
        throw new Error('no database');
      },
    ]) {
      const t = setup({ limits: { recheckMs: 5, uncheckedMs: 20 } });
      t.state.held = true;
      const me = await t.client({ recheck });
      const id = await me.start();
      await until(() => t.state.aborted === 1);
      expect(await me.done(id)).toMatchObject({
        status: 'failed',
        statusMessage: 'Access ended while the task was running.',
      });
    }
  });

  it('keeps no result when access ended just as the work did', async () => {
    const t = setup({ limits: { recheckMs: 60_000 } });
    const me = await t.client({ recheck: async () => undefined });
    const done = await me.done(await me.start());
    expect(done.status).toBe('failed');
    expect(done.result).toBeUndefined();
  });

  it('expires with its result', async () => {
    let now = Date.now();
    const t = setup({ clock: { now: () => now } });
    const me = await t.client();
    const id = await me.start();
    await me.done(id);
    now += 15 * 60_000;
    await expect(me.tasks.get(id)).rejects.toThrow(/Task not found/);
  });

  it('is stopped and recorded when the host closes, and nothing starts afterwards', async () => {
    const t = setup();
    t.state.held = true;
    const me = await t.client();
    const id = await me.start();
    await until(() => t.state.started === 1);
    await t.host.close();
    expect(t.state.aborted).toBe(1);
    expect(t.events).toHaveLength(1);
    expect(t.ended).toHaveLength(1);
    await expect(me.tasks.get(id)).rejects.toThrow(/Task not found/);
    expect(await me.refusal()).toContain('shutting down');
    expect(t.state.started).toBe(1);
  });
});

describe('the limits', () => {
  it('on running tasks, of a person and of the process; a cancelled one counts until its work ends', async () => {
    const deaf = slow({ deaf: true });
    const t = setup({ tools: [deaf.tool], limits: { runningPerPerson: 1, running: 2, abandonMs: 40 } });
    deaf.state.held = true;
    const ada = await t.client();
    const id = await ada.start();
    await until(() => deaf.state.started === 1);
    await ada.tasks.cancel(id);
    expect(await ada.refusal()).toContain('SAB_RATE_LIMITED');
    await until(() => t.ended.length === 1);
    await ada.start();
    const bob = await t.client({ person: 'bob', key: 'bob' });
    await bob.start();
    const eve = await t.client({ person: 'eve', key: 'eve' });
    expect(await eve.refusal()).toContain('as many tasks as it can');
  });

  it('hold for calls that arrive together on one hosting, as over stdio', async () => {
    const report = slow();
    report.state.held = true;
    const host = createTaskHost({ logger: silentLogger, limits: { runningPerPerson: 2 } });
    hosts.push(host);
    const events: ToolCallEvent[] = [];
    const { hosting } = host.forRequest({ person: 'local', key: 'local', scope: '' });
    const handler = createMcpHandler(() =>
      buildMcpServer({
        tools: [report.tool],
        tasks: hosting,
        contextFor: () => testContext({ budget: createBudget(DEFAULT_LIMITS.callBudget) }),
        onToolCall: (e) => events.push(e),
      }),
    );
    const tasks = new TasksClientExtension();
    const mcp = new Client(
      { name: 'test', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' }, extensions: [tasks] },
    );
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
        fetch: (input, init) => handler.fetch(new Request(String(input), init)),
      }),
    );
    const outcomes = await Promise.all(
      [1, 2, 3, 4].map(() => tasks.callTool({ name: 'slow_report', arguments: {} })),
    );
    const ids = outcomes.flatMap((o) => (o.kind === 'task' ? [o.task.taskId] : []));
    expect(new Set(ids).size).toBe(2);
    await until(() => report.state.started === 2);
    for (const release of releases.splice(0)) release();
    for (const id of ids) expect((await tasks.waitFor(id, { pollIntervalMs: 5 })).status).toBe('completed');
    expect(events.filter((e) => e.status === 'ok')).toHaveLength(2);
  });

  it('on kept tasks', async () => {
    const t = setup({ limits: { keptPerPerson: 1, kept: 2 } });
    const ada = await t.client();
    await ada.done(await ada.start());
    expect(await ada.refusal()).toContain('too many recent tasks');
    const bob = await t.client({ person: 'bob', key: 'bob' });
    await bob.done(await bob.start());
    const eve = await t.client({ person: 'eve', key: 'eve' });
    expect(await eve.refusal()).toContain('as many tasks as it can');
  });

  it('on the size of one result, and of all that are kept', async () => {
    for (const [limits, words] of [
      [{ resultBytes: 500 }, 'larger than a task may keep'],
      [{ bytesPerPerson: 1_500 }, 'too many results'],
      [{ bytes: 1_500 }, 'too many results'],
    ] as const) {
      const big = slow({ size: 1_000 });
      const t = setup({ tools: [big.tool], limits });
      const me = await t.client();
      if (!('resultBytes' in limits))
        expect((await me.done(await me.start())).result?.isError).toBeUndefined();
      const done = await me.done(await me.start());
      expect(done.result).toMatchObject({ isError: true });
      expect(done.result?.content[0]?.text).toContain(words);
    }
  });
});

describe('what keeps working inside a task', () => {
  it('a code extension and its time limit', async () => {
    const source = (run: unknown) => reader(run);
    for (const [run, timeoutMs, text] of [
      [
        async (_i: unknown, store: Any) => ({
          tables: [{ name: 'n', rows: (await store.read('orders', { limit: 2 })).rows }],
        }),
        60_000,
        'entity_id',
      ],
      [() => new Promise(() => undefined), 20, 'did not answer within'],
    ] as const) {
      const tool = codeExtensionPack(await accepted(source(run)), { timeoutMs }).tools[0] as ToolDefinition;
      expect(isTaskCapable(tool)).toBe(true);
      const { session } = fakeStore();
      const t = setup({
        tools: [tool],
        context: () =>
          testContext({
            budget: createBudget(DEFAULT_LIMITS.callBudget),
            stores: { connections: [session.connection], defaultName: 'fake', session: () => session },
          }),
      });
      const me = await t.client();
      const done = await me.done(await me.start());
      expect(done.status).toBe('completed');
      expect(done.result?.content[0]?.text).toContain(text);
    }
  });

  it('the query cache: the second task is answered from it', async () => {
    const queryCache = new QueryCache({ clock: systemClock });
    const { session, requests } = fakeStore();
    const tool = builtInRegistry()
      .list()
      .find((x) => x.name === 'list_stores') as ToolDefinition;
    const t = setup({
      tools: [{ ...tool, task: true }],
      context: () =>
        testContext({
          queryCache,
          budget: createBudget(DEFAULT_LIMITS.callBudget),
          stores: { connections: [session.connection], defaultName: 'fake', session: () => session },
        }),
    });
    const me = await t.client();
    await me.done(await me.start());
    const first = requests.length;
    expect(first).toBeGreaterThan(0);
    await me.done(await me.start());
    expect(requests.length - first).toBeLessThan(first);
  });
});
