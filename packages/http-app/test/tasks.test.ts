// SPDX-License-Identifier: Apache-2.0
// MCP Tasks on the team server (ADR-0030): off unless the host gives a task host, bound to person, token and workspace,
// ended with the access, charged and recorded when the work ends.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import {
  createLogger,
  createTaskHost,
  type FetchLike,
  silentLogger,
  systemClock,
  type TaskHost,
  type TaskLimits,
  type TelemetrySource,
} from '@storeadmin-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import { storeFetch } from '../../core/test/harness/fake-store.ts';
import { shopData, shopHandler } from '../../core/test/harness/shop.ts';
import { recordCodeExtensions } from '../src/index.ts';
import { codeExtension, deployment, SET, TAGS, tagStore } from './code-harness.ts';
import { call, type Person, PUBLIC_URL, type TestApp, type TestOptions, testApp } from './helpers.ts';
import { connectApp, SLUG, scene } from './oauth-harness.ts';
import { writeToken } from './writes-harness.ts';

const REPORT = { name: 'report_orders_at_risk', arguments: {} };
const PACKS = ['orders', 'reports'];

/** The invented shop, whose order searches wait while `held`, until they are released or their signal fires. */
function heldShop() {
  const answer = shopHandler(shopData());
  const state = { held: false, waiting: 0, aborted: 0, release: () => {} };
  let gate = new Promise<void>((resolve) => {
    state.release = resolve;
  });
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (state.held && u.pathname.endsWith('/orders')) {
      state.waiting++;
      await Promise.race([
        gate,
        new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => {
            state.aborted++;
            reject(new DOMException('aborted', 'AbortError'));
          }),
        ),
      ]);
    }
    const [status, body] = answer({
      url,
      method: init.method ?? 'GET',
      path: u.pathname,
      query: u.searchParams,
      headers: new Headers(init.headers),
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    }) ?? [404, { message: 'Request does not match any route.' }];
    return new Response(JSON.stringify(body), { status });
  };
  const again = () => {
    state.release();
    gate = new Promise<void>((resolve) => {
      state.release = resolve;
    });
  };
  return { state, fetch, again };
}

const opened: Array<{ t: TestApp; tasks?: TaskHost }> = [];
afterEach(async () => {
  for (const { t, tasks } of opened.splice(0)) {
    await tasks?.close();
    await t.close();
  }
});

const host = (limits: Partial<TaskLimits> = {}) =>
  createTaskHost({ logger: silentLogger, clock: systemClock, limits });

async function app(options: TestOptions & { tasks?: TaskHost | false } = {}) {
  const shop = heldShop();
  const tasks = options.tasks === false ? undefined : (options.tasks ?? host());
  const t = await testApp({
    ...options,
    deps: { fetch: shop.fetch, ...(tasks === undefined ? {} : { tasks }), ...options.deps },
  });
  opened.push({ t, ...(tasks === undefined ? {} : { tasks }) });
  const person = async (slug = 'harbor') => {
    const workspace = await t.addWorkspace(slug, { packs: PACKS });
    return t.person(workspace, { packs: PACKS });
  };
  return { t, shop, tasks: tasks as TaskHost, person };
}

async function connect(t: TestApp, slug: string, token: string) {
  const tasks = new TasksClientExtension();
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    { versionNegotiation: { mode: 'auto' }, extensions: [tasks] },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/w/${slug}/mcp`), {
      fetch: async (url, init) => t.app.request(String(url), init),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const start = async () => {
    const outcome = await tasks.callTool(REPORT);
    if (outcome.kind !== 'task') throw new Error(`expected a task: ${JSON.stringify(outcome)}`);
    return outcome.task.taskId;
  };
  const done = async (id: string) =>
    (await tasks.waitFor(id, { pollIntervalMs: 5 })) as unknown as {
      status: string;
      statusMessage: string;
      result?: { isError?: boolean; content: Array<{ text: string }> };
    };
  return { client, tasks, start, done };
}

const of = (t: TestApp, me: Person, slug = me.workspace.slug) => connect(t, slug, me.token);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(ok: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400 && !(await ok()); i++) await pause(5);
  expect(await ok()).toBe(true);
}
const rows = async (t: TestApp) => (await t.audit()).filter((r) => r.kind === 'tool').reverse();
const actions = async (t: TestApp) => (await rows(t)).map((r) => `${r.action}:${r.outcome}`);
const usage = async (t: TestApp, me: Person) =>
  (await t.storage.quotas.usage([me.grant.id], t.deps.clock.now())).get(me.grant.id);

describe('without a task host', () => {
  it('announces nothing and answers a client that could follow a task as before', async () => {
    const a = await app({ tasks: false });
    const me = await a.person();
    const c = await of(a.t, me);
    expect(c.client.getServerCapabilities()?.extensions).toBeUndefined();
    expect((await c.tasks.callTool(REPORT)).kind).toBe('result');
    await expect(c.tasks.get(crypto.randomUUID())).rejects.toThrow(/Method not found/i);
    expect(await actions(a.t)).toEqual(['report_orders_at_risk:ok']);
  });
});

describe('with a task host', () => {
  it('records the start, and the call with its quota and telemetry once when the work ends', async () => {
    let exported = 0;
    const calls: string[] = [];
    const telemetry: TelemetrySource = {
      scope: () => ({
        observer: { toolCall: (r) => void calls.push(r.tool) },
        done: () => {
          exported++;
          return undefined;
        },
      }),
    };
    const a = await app({ deps: { telemetry } });
    const me = await a.person();
    await a.t.storage.workspaces.update(me.workspace.id, { quotas: { upstreamPerDay: 100 } });
    const c = await of(a.t, me);
    expect(c.client.getServerCapabilities()?.extensions).toHaveProperty('io.modelcontextprotocol/tasks');
    a.shop.state.held = true;
    const id = await c.start();
    await until(() => a.shop.state.waiting > 0);
    // Reserved, and nothing of the call written yet.
    expect(await usage(a.t, me)).toMatchObject({ upstreamDay: 6 });
    expect(await actions(a.t)).toEqual(['tasks.create.report_orders_at_risk:ok']);
    expect([calls.length, exported]).toEqual([0, 0]);
    a.shop.state.held = false;
    a.shop.again();
    const done = await c.done(id);
    expect(done).toMatchObject({ status: 'completed' });
    expect(done.result?.content[0]?.text).toContain('order(s) at risk');
    await until(() => exported === 1);
    expect(await actions(a.t)).toEqual(['tasks.create.report_orders_at_risk:ok', 'report_orders_at_risk:ok']);
    const ended = (await rows(a.t))[1];
    expect(ended?.upstreamRequests).toBeGreaterThan(0);
    expect(await usage(a.t, me)).toMatchObject({ callsDay: 1, upstreamDay: ended?.upstreamRequests });
    expect(calls).toEqual(['report_orders_at_risk']);
  });

  it('shows a task to its person, token and workspace only', async () => {
    const a = await app();
    const me = await a.person();
    const mine = await of(a.t, me);
    const id = await mine.start();
    await mine.done(id);
    const phone = await a.t.addToken(me.userId, me.workspace.id);
    const other = await a.t.person(me.workspace, { packs: PACKS });
    const cove = await a.t.addWorkspace('cove', { packs: PACKS });
    await a.t.addGrant(cove.id, me.userId, { packs: PACKS });
    const there = await a.t.addToken(me.userId, cove.id);
    for (const c of [
      await connect(a.t, 'harbor', phone.token),
      await of(a.t, other),
      await connect(a.t, 'cove', there.token),
    ]) {
      await expect(c.tasks.get(id)).rejects.toThrow(/Task not found/);
      await expect(c.tasks.cancel(id)).rejects.toThrow(/Task not found/);
    }
    expect((await mine.tasks.get(id)).status).toBe('completed');
  });

  it('gives no result after an extension is taken from the grant', async () => {
    const a = await app();
    const me = await a.person();
    await a.t.enableExtension(me.workspace.id, await a.t.addExtension(CLAIMS));
    await a.t.storage.grants.update(me.grant.id, { extensions: ['acme-warranty'] });
    const c = await of(a.t, me);
    const id = await c.start();
    await c.done(id);
    expect((await c.tasks.get(id)).status).toBe('completed');
    await a.t.storage.grants.update(me.grant.id, { extensions: [] });
    await expect(c.tasks.get(id)).rejects.toThrow(/Task not found/);
  });

  it.each<[string, (t: TestApp, me: Person) => Promise<unknown>]>([
    [
      'a store limit',
      (t, me) => t.storage.grants.update(me.grant.id, { storeLimit: { websites: ['base'], storeViews: [] } }),
    ],
    ['other packs of the grant', (t, me) => t.storage.grants.update(me.grant.id, { packs: ['orders'] })],
    [
      'customer data switched on',
      async (t, me) => {
        await t.storage.workspaces.update(me.workspace.id, { customerData: true });
        await t.storage.grants.update(me.grant.id, { customerData: true });
      },
    ],
    [
      'another credential',
      async (t, me) =>
        t.storage.workspaces.update(me.workspace.id, {
          credentialId: await t.addCredential(me.workspace.storeId),
        }),
    ],
  ])('gives no result after %s', async (_name, change) => {
    const a = await app();
    const me = await a.person();
    const c = await of(a.t, me);
    const id = await c.start();
    await c.done(id);
    await change(a.t, me);
    await expect(c.tasks.get(id)).rejects.toThrow(/Task not found/);
  });

  it.each<[string, (t: TestApp, me: Person) => Promise<string>]>([
    [
      'a revoked token',
      async (t, me) => {
        await t.storage.tokens.revoke(me.tokenId, t.deps.clock.now());
        return (await t.addToken(me.userId, me.workspace.id)).token;
      },
    ],
    [
      'a removed grant',
      async (t, me) => {
        await t.storage.grants.delete(me.grant.id, t.deps.clock.now());
        await t.addGrant(me.workspace.id, me.userId, { packs: PACKS });
        return (await t.addToken(me.userId, me.workspace.id)).token;
      },
    ],
    [
      'a person who was disabled for a while',
      async (t, me) => {
        await t.storage.users.update(me.userId, { disabledAt: 1 });
        await pause(60);
        await t.storage.users.update(me.userId, { disabledAt: null });
        return (await t.addToken(me.userId, me.workspace.id)).token;
      },
    ],
  ])('keeps no result for %s', async (_name, end) => {
    const a = await app({ tasks: host({ sweepMs: 20 }) });
    const me = await a.person();
    const c = await of(a.t, me);
    const id = await c.start();
    await c.done(id);
    expect(a.tasks.kept().tasks).toBe(1);
    const token = await end(a.t, me);
    await until(() => a.tasks.kept().tasks === 0);
    const again = await connect(a.t, 'harbor', token);
    await expect(again.tasks.get(id)).rejects.toThrow(/Task not found/);
  });

  it.each<[string, (t: TestApp, me: Person) => Promise<unknown>]>([
    ['the token is revoked', (t, me) => t.storage.tokens.revoke(me.tokenId, t.deps.clock.now())],
    ['the grant is removed', (t, me) => t.storage.grants.delete(me.grant.id, t.deps.clock.now())],
    ['the person is disabled', (t, me) => t.storage.users.update(me.userId, { disabledAt: 1 })],
    ['the packs change', (t, me) => t.storage.grants.update(me.grant.id, { packs: ['orders'] })],
  ])('stops running work when %s, and records why', async (_name, change) => {
    const a = await app({ tasks: host({ recheckMs: 10 }) });
    const me = await a.person();
    const c = await of(a.t, me);
    a.shop.state.held = true;
    await c.start();
    await until(() => a.shop.state.waiting > 0);
    await change(a.t, me);
    await until(async () => (await actions(a.t)).includes('report_orders_at_risk:error'));
    expect(a.shop.state.aborted).toBeGreaterThan(0);
    const ended = (await rows(a.t)).find((r) => r.action === 'report_orders_at_risk');
    expect(ended?.errorCode).toBe('SAB_ACCESS_ENDED');
  });

  it('cancels the requests to the store, and records the cancel and the call', async () => {
    const a = await app();
    const me = await a.person();
    await a.t.storage.workspaces.update(me.workspace.id, { quotas: { upstreamPerDay: 100 } });
    const c = await of(a.t, me);
    a.shop.state.held = true;
    const id = await c.start();
    await until(() => a.shop.state.waiting > 0);
    await c.tasks.cancel(id);
    await until(async () => (await rows(a.t)).length === 3);
    expect(a.shop.state.aborted).toBe(a.shop.state.waiting);
    expect((await actions(a.t)).sort()).toEqual([
      'report_orders_at_risk:error',
      'tasks.cancel.report_orders_at_risk:ok',
      'tasks.create.report_orders_at_risk:ok',
    ]);
    const ended = (await rows(a.t)).find((r) => r.action === 'report_orders_at_risk');
    expect(ended?.errorCode).toBe('SAB_CALL_CANCELLED');
    expect(await usage(a.t, me)).toMatchObject({ upstreamDay: ended?.upstreamRequests });
  });

  it('records and settles running work when the host closes', async () => {
    const a = await app();
    const me = await a.person();
    await a.t.storage.workspaces.update(me.workspace.id, { quotas: { upstreamPerDay: 100 } });
    const c = await of(a.t, me);
    a.shop.state.held = true;
    await c.start();
    await until(() => a.shop.state.waiting > 0);
    await a.tasks.close();
    expect(await actions(a.t)).toEqual([
      'tasks.create.report_orders_at_risk:ok',
      'report_orders_at_risk:error',
    ]);
    expect((await rows(a.t))[1]?.errorCode).toBe('SAB_CALL_STOPPED');
    expect((await usage(a.t, me))?.upstreamDay).toBe((await rows(a.t))[1]?.upstreamRequests);
  });

  it('answers a call past the running limit of a person, or of a workspace, in its request', async () => {
    for (const limits of [{ runningPerPerson: 1 }, { runningPerWorkspace: 1 }]) {
      const a = await app({ tasks: host(limits) });
      const me = await a.person();
      const next = limits.runningPerWorkspace ? await a.t.person(me.workspace, { packs: PACKS }) : me;
      const c = await of(a.t, me);
      a.shop.state.held = true;
      await c.start();
      await until(() => a.shop.state.waiting > 0);
      a.shop.state.held = false;
      const plain = await (await of(a.t, next)).tasks.callTool(REPORT);
      // It ran as a call does: what may stop it is what stops any call, like the share of a person of one store.
      expect(plain.kind).toBe('result');
      expect(JSON.stringify(plain)).not.toContain('tasks-');
      // One task was made, and the second call is recorded as a plain one.
      const seen = await actions(a.t);
      expect(seen.filter((x) => x.startsWith('tasks.create.'))).toHaveLength(1);
      expect(seen.some((x) => x.startsWith('report_orders_at_risk:'))).toBe(true);
    }
  });

  it('records a plain call whose client went away as cancelled', async () => {
    const a = await app();
    const me = await a.person();
    const gone = new AbortController();
    a.shop.state.held = true;
    const request = a.t.app.request(`${PUBLIC_URL}/w/harbor/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${me.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(call(REPORT.name)),
      signal: gone.signal,
    });
    await until(() => a.shop.state.waiting > 0);
    gone.abort();
    await Promise.resolve(request).catch(() => undefined);
    await until(async () => (await rows(a.t)).length === 1);
    expect((await rows(a.t))[0]?.errorCode).toBe('SAB_CALL_CANCELLED');
  });

  // workerd cannot force a collection. Node runs the same code.
  it.skipIf(navigator.userAgent === 'Cloudflare-Workers')(
    'keeps nothing of the request of a finished task',
    async () => {
      const { setFlagsFromString } = await import('node:v8');
      const { runInNewContext } = await import('node:vm');
      setFlagsFromString('--expose-gc');
      const gc = runInNewContext('gc') as () => void;
      const a = await app();
      const me = await a.person();
      const requests: Array<WeakRef<Request>> = [];
      const tasks = new TasksClientExtension();
      const client = new Client(
        { name: 'test', version: '0.0.0' },
        { versionNegotiation: { mode: 'auto' }, extensions: [tasks] },
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/w/harbor/mcp`), {
          fetch: async (url, init) => {
            const request = new Request(String(url), init);
            if (String(init?.body).includes('"tools/call"')) requests.push(new WeakRef(request));
            return a.t.app.request(request);
          },
          requestInit: { headers: { authorization: `Bearer ${me.token}` } },
        }),
      );
      const outcome = await tasks.callTool(REPORT);
      if (outcome.kind !== 'task') throw new Error('expected a task');
      await tasks.waitFor(outcome.task.taskId, { pollIntervalMs: 5 });
      expect(requests).toHaveLength(1);
      for (let i = 0; i < 40 && requests[0]?.deref() !== undefined; i++) {
        await pause(5);
        gc();
      }
      expect(requests[0]?.deref()).toBeUndefined();
      expect(a.tasks.kept().tasks).toBe(1);
    },
  );

  it('tells a client of 2025 nothing of tasks', async () => {
    const a = await app();
    const me = await a.person();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/w/harbor/mcp`), {
        fetch: async (url, init) => a.t.app.request(String(url), init),
        requestInit: { headers: { authorization: `Bearer ${me.token}` } },
      }),
    );
    expect(client.getServerCapabilities()?.extensions).toBeUndefined();
  });

  it('writes no result to the database or the log', async () => {
    const a = await app();
    const me = await a.person();
    const c = await of(a.t, me);
    const done = await c.done(await c.start());
    expect(done.result?.content[0]?.text).toContain('000000001');
    const seen = JSON.stringify(await a.t.audit()) + a.t.logs.join('\n');
    expect(seen).not.toContain('000000001');
  });

  it('does not make a task of a call that a quota refused', async () => {
    const a = await app();
    const me = await a.person();
    await a.t.storage.workspaces.update(me.workspace.id, { quotas: { upstreamPerDay: 1 } });
    const c = await of(a.t, me);
    expect(JSON.stringify(await c.tasks.callTool(REPORT))).toContain('SAB_QUOTA_EXCEEDED');
    expect(await actions(a.t)).toEqual(['report_orders_at_risk:refused']);
  });

  it('answers a client without the extension, and one of 2025, as before', async () => {
    const a = await app();
    const me = await a.person();
    const res = await a.t.post('harbor', me.token, call(REPORT.name));
    expect(await res.text()).toContain('order(s) at risk');
    expect(await actions(a.t)).toEqual(['report_orders_at_risk:ok']);
  });
});

describe('a task of an app', () => {
  it('goes on when the access token it started with ends, because the device is what is checked', async () => {
    const shop = heldShop();
    const logger = createLogger({ sink: () => {} });
    const tasks = createTaskHost({ logger, limits: { recheckMs: 10 } });
    const s = await scene({ deps: { fetch: shop.fetch, tasks } });
    opened.push({ t: s.p, tasks });
    await s.p.storage.workspaces.update(s.workspace.id, { packs: PACKS });
    const [grant] = (await s.p.storage.grants.list({ userId: s.userId, limit: 1 })).items;
    await s.p.storage.grants.update(grant?.id ?? '', { packs: PACKS });
    const first = await connectApp(s);
    const c = await connect(s.p, SLUG, first.access);
    shop.state.held = true;
    const id = await c.start();
    await until(() => shop.state.waiting > 0);
    s.p.advance(3_600_001);
    await pause(50);
    expect(shop.state.aborted).toBe(0);
    shop.state.held = false;
    shop.again();
    await until(async () => (await actions(s.p)).includes('report_orders_at_risk:ok'));
    await expect(c.tasks.get(id)).rejects.toThrow();
  });
});

describe('a task and a code extension', () => {
  /** A deployment with one code extension, on for a person who also has the reports. The tag read can be held. */
  async function withCode(limits: Partial<TaskLimits> = {}) {
    const one = await codeExtension();
    const tags = { held: false, waiting: 0 };
    const answer = storeFetch(tagStore, []);
    const shop = heldShop();
    const fetch: FetchLike = async (url, init) => {
      if (!new URL(url).pathname.startsWith('/rest/V1/acme/')) return shop.fetch(url, init);
      if (tags.held) {
        tags.waiting++;
        await new Promise((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        );
      }
      return answer(url, init);
    };
    const tasks = host({ recheckMs: 10, ...limits });
    const t = await testApp({
      deps: { fetch, tasks, codeExtensions: [one] },
      config: { writes: { experimental: false } },
    });
    opened.push({ t, tasks });
    await recordCodeExtensions(t.storage, [one], t.deps.clock.now());
    const workspace = await t.addWorkspace('harbor', { packs: PACKS, writes: true, writeApproval: 'panel' });
    const person = await t.person(workspace, { packs: PACKS, writes: true });
    const me = { ...person, ...(await writeToken(t, person.userId, workspace.id)) };
    await t.enableExtension(workspace.id, one.digest);
    await t.storage.workspaceExtensions.setWrites({
      workspaceId: workspace.id,
      extensionId: 'acme-tags',
      digest: one.digest,
      writes: true,
    });
    await t.storage.grants.update(me.grant.id, { extensions: ['acme-tags'] });
    return { t, one, tags, shop, tasks, me, workspace };
  }
  type Setup = Awaited<ReturnType<typeof withCode>>;

  const startTool = async (c: Awaited<ReturnType<typeof of>>, name: string) => {
    const outcome = await c.tasks.callTool({ name, arguments: {} });
    if (outcome.kind !== 'task') throw new Error(`expected a task: ${JSON.stringify(outcome)}`);
    return outcome.task.taskId;
  };

  it('runs a reading tool as a task, and never a writing one', async () => {
    const s = await withCode();
    const c = await of(s.t, s.me);
    expect((await c.client.listTools()).tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([TAGS, SET]),
    );
    const done = await c.done(await startTool(c, TAGS));
    expect(done.result?.content[0]?.text).toContain('blue');
    expect((await c.tasks.callTool({ name: SET, arguments: { id: 7, label: 'new' } })).kind).toBe('result');
    expect(await actions(s.t)).not.toContain(`tasks.create.${SET}:ok`);
  });

  const endings: Array<[string, (s: Setup) => Promise<unknown>]> = [
    [
      'another declaration is accepted',
      async (s) => {
        const next = await codeExtension({
          version: '1.1.0',
          description: 'Lists each tag, said otherwise.',
        });
        await recordCodeExtensions(s.t.storage, [next], s.t.deps.clock.now());
        await s.t.storage.workspaceExtensions.set(
          { workspaceId: s.workspace.id, digest: next.digest, expect: s.one.digest },
          s.t.deps.clock.now(),
        );
      },
    ],
    ['it is switched off', (s) => s.t.storage.workspaceExtensions.remove(s.workspace.id, 'acme-tags')],
    ['it is taken from the grant', (s) => s.t.storage.grants.update(s.me.grant.id, { extensions: [] })],
    ['the grant is removed', (s) => s.t.storage.grants.delete(s.me.grant.id, s.t.deps.clock.now())],
  ];

  it.each(endings)('stops a running one and keeps no result when %s', async (_name, end) => {
    const s = await withCode();
    const c = await of(s.t, s.me);
    s.tags.held = true;
    const id = await startTool(c, TAGS);
    await until(() => s.tags.waiting > 0);
    await end(s);
    await until(async () => (await actions(s.t)).includes(`${TAGS}:error`));
    expect(s.tasks.kept().bytes).toBe(0);
    await expect(c.tasks.get(id)).rejects.toThrow();
  });

  it.each(endings)('drops a finished one when %s', async (_name, end) => {
    const s = await withCode({ sweepMs: 20 });
    const c = await of(s.t, s.me);
    const id = await startTool(c, TAGS);
    await c.done(id);
    await end(s);
    await until(() => s.tasks.kept().tasks === 0);
    await expect(c.tasks.get(id)).rejects.toThrow();
  });

  it('loses every result where the extension is paused, those of built-in reports too', async () => {
    const s = await withCode();
    const c = await of(s.t, s.me);
    const ids = [await startTool(c, TAGS), await c.start()];
    for (const id of ids) await c.done(id);
    // The same tasks asked of a deployment that declares something else: the workspace has the extension paused there.
    const next = await codeExtension({ version: '1.1.0', description: 'Lists each tag, said otherwise.' });
    const there = await of(deployment(s.t, [next]), s.me);
    for (const id of ids) await expect(there.tasks.get(id)).rejects.toThrow(/Task not found/);
  });
});
