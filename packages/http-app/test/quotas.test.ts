// SPDX-License-Identifier: Apache-2.0
// Per-grant quotas (ADR-0028): on the MCP route, in the admin API and in the panel.
import { builtInRegistry } from '@storeadmin-bridge/core';
import { describe, expect, it } from 'vitest';
import { adminApp } from './admin-harness.ts';
import { call, listTools, type Person, type TestApp, testApp } from './helpers.ts';
import { panelApp } from './panel-harness.ts';
import {
  ARGS,
  TOOL,
  thingStore,
  WRITES,
  writeClient,
  writeRegistries,
  writer,
  writesSent,
} from './writes-harness.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** `frozen` apps start at the real time: the reset is told as the next UTC midnight of their clock. */
const midnight = (t: TestApp): string =>
  new Date((Math.floor(t.deps.clock.now() / DAY) + 1) * DAY).toISOString().replace('.000Z', 'Z');

async function send(t: TestApp, me: Person, body: unknown, token = me.token) {
  const res = await t.post(me.workspace.slug, token, body);
  const text = await res.text();
  const data = text.startsWith('{') ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? '{}');
  const result = (
    JSON.parse(data) as {
      result?: {
        isError?: boolean;
        content?: Array<{ text: string }>;
        structuredContent?: Record<string, unknown>;
      };
    }
  ).result;
  return {
    status: res.status,
    headers: res.headers,
    isError: result?.isError === true,
    text: result?.content?.map((c) => c.text).join('') ?? text,
    structured: result?.structuredContent,
  };
}
const run = (t: TestApp, me: Person, name = 'whoami', args: Record<string, unknown> = {}) =>
  send(t, me, call(name, args));

const usage = async (t: TestApp, me: Person) =>
  (await t.storage.quotas.usage([me.grant.id], t.deps.clock.now())).get(me.grant.id);
const setWorkspace = (t: TestApp, me: Person, quotas: object) =>
  t.storage.workspaces.update(me.workspace.id, { quotas: quotas as never });
const cost = (name: string): number =>
  builtInRegistry()
    .list()
    .find((x) => x.name === name)?.cost ?? 0;
const SEARCH = ['search_products', { name: 'm' }] as const;
/** The first calls also look at the store, which no call counts. */
const warm = async (t: TestApp, me: Person) => {
  await run(t, me);
  await run(t, me);
};

describe('tool call quotas', () => {
  it('leaves a grant without a quota as before: nothing counted', async () => {
    const t = await testApp();
    const me = await t.person();
    let touched = 0;
    const { charge, settle } = t.storage.quotas;
    t.storage.quotas.charge = (...a) => {
      touched++;
      return charge(...a);
    };
    t.storage.quotas.settle = (...a) => {
      touched++;
      return settle(...a);
    };
    const r = await run(t, me);
    expect(r.structured).not.toHaveProperty('quota');
    expect(touched).toBe(0);
    expect(await usage(t, me)).toBeUndefined();
    expect((await t.audit()).filter((x) => x.action === 'whoami')).toHaveLength(1);
  });

  it('settles in the batch of the audit row: one statement more than without a quota', async () => {
    const t = await testApp();
    const me = await t.person();
    await run(t, me);
    await setWorkspace(t, me, { callsPerDay: 100, upstreamPerDay: 1000 });
    const seen: string[] = [];
    const { charge, settle } = t.storage.quotas;
    const append = t.storage.audit.append;
    t.storage.quotas.charge = (...a) => {
      seen.push('charge');
      return charge(...a);
    };
    t.storage.quotas.settle = (...a) => {
      seen.push(a[3] === undefined ? 'settle' : 'settle+audit');
      return settle(...a);
    };
    t.storage.audit.append = (...a) => {
      seen.push('append');
      return append(...a);
    };
    await run(t, me);
    // Declared and made are the same for whoami here: nothing to settle, the row is the same append.
    const first = seen.splice(0);
    // Fails at its first request, so it made less than it declared.
    await run(t, me, 'diagnose_product', { sku: 'NOPE', store_view: 'default' });
    expect(first[0]).toBe('charge');
    expect(first).toHaveLength(2);
    expect(seen).toEqual(['charge', 'settle+audit']);
  });

  it('refuses the call over the daily quota with its reset, sends nothing, and serves it the next day', async () => {
    const t = await testApp({ frozen: true });
    const me = await t.person();
    await setWorkspace(t, me, { callsPerDay: 2 });
    expect((await run(t, me)).isError).toBe(false);
    expect((await run(t, me)).isError).toBe(false);
    const before = t.requests.length;
    const refused = await run(t, me, ...SEARCH);
    expect(refused).toMatchObject({ status: 200, isError: true });
    expect(refused.text).toContain('SAB_QUOTA_EXCEEDED');
    expect(refused.text).toContain('daily tool call quota');
    expect(refused.text).toContain('limit 2');
    expect(refused.text).toContain(midnight(t));
    expect(t.requests.length).toBe(before);
    t.advance(DAY);
    expect((await run(t, me)).isError).toBe(false);
  });

  it('gives the last unit to one of two concurrent callers', async () => {
    const t = await testApp();
    const me = await t.person();
    const phone = await t.addToken(me.userId, me.workspace.id);
    await setWorkspace(t, me, { callsPerDay: 1 });
    const answers = await Promise.all([
      send(t, me, call('whoami')),
      send(t, me, call('whoami'), phone.token),
    ]);
    expect(answers.map((a) => a.isError).sort()).toEqual([false, true]);
    expect((await usage(t, me))?.callsDay).toBe(1);
  });

  it('counts tool calls only: listing, ping and tools that are not offered stay open', async () => {
    const t = await testApp();
    const me = await t.person();
    await setWorkspace(t, me, { callsPerDay: 1 });
    await run(t, me);
    for (const body of [
      listTools,
      { jsonrpc: '2.0', id: 1, method: 'ping', params: {} },
      { jsonrpc: '2.0', id: 1, method: 'prompts/list', params: {} },
      call('no_such_tool'),
    ]) {
      const answer = await send(t, me, body);
      expect(answer.status).toBe(200);
      expect(answer.text).not.toContain('SAB_QUOTA_EXCEEDED');
    }
    expect((await usage(t, me))?.callsDay).toBe(1);
  });

  it('writes one audit row per grant and minute for refusals', async () => {
    const t = await testApp({ frozen: true });
    const me = await t.person();
    await setWorkspace(t, me, { callsPerDay: 1 });
    for (let i = 0; i < 5; i++) await run(t, me);
    const refusals = async () => (await t.audit()).filter((r) => r.errorCode === 'SAB_QUOTA_EXCEEDED');
    expect(await refusals()).toHaveLength(1);
    expect((await refusals())[0]).toMatchObject({
      kind: 'tool',
      action: 'whoami',
      outcome: 'refused',
      userId: me.userId,
      upstreamRequests: 0,
    });
    t.advance(61_000);
    await run(t, me);
    expect(await refusals()).toHaveLength(2);
  });

  it('keeps grants apart and applies a grant’s own quota over the workspace’s', async () => {
    const t = await testApp();
    const me = await t.person();
    await setWorkspace(t, me, { callsPerDay: 1 });
    const second = await t.person(me.workspace);
    expect((await run(t, me)).isError).toBe(false);
    expect((await run(t, me)).isError).toBe(true);
    expect((await run(t, second)).isError).toBe(false);
    await t.storage.grants.update(me.grant.id, { quotas: { callsPerDay: 'unlimited' } });
    expect((await run(t, me)).isError).toBe(false);
    expect((await run(t, me)).isError).toBe(false);
    expect((await run(t, second)).isError).toBe(true);
  });

  it('tells whoami what is left, this call counted', async () => {
    const t = await testApp({ frozen: true });
    const me = await t.person();
    await setWorkspace(t, me, { callsPerDay: 5, upstreamPerMonth: 100 });
    const r = await run(t, me);
    expect(r.structured?.['quota']).toEqual([
      { metric: 'calls', period: 'day', limit: 5, remaining: 4, resetsAt: midnight(t) },
      expect.objectContaining({ metric: 'upstream', period: 'month', limit: 100 }),
    ]);
    expect(r.text).toContain('4 of 5 tool calls left this day');
  });
});

describe('store request quotas', () => {
  it('reserves the declared cost and then counts what the call really made', async () => {
    const t = await testApp();
    const me = await t.person();
    await warm(t, me);
    await setWorkspace(t, me, { upstreamPerDay: 1000 });
    const before = t.requests.length;
    await run(t, me, ...SEARCH);
    await run(t, me, 'get_product', { sku: 'MUG-1' });
    const made = t.requests.length - before;
    expect(made).toBeGreaterThan(0);
    const rows = (await t.audit()).filter((r) => r.kind === 'tool');
    expect((await usage(t, me))?.upstreamDay).toBe(rows.reduce((n, r) => n + (r.upstreamRequests ?? 0), 0));
    expect((await usage(t, me))?.upstreamDay).toBe(made);
  });

  it('refuses a call whose declared cost no longer fits, without sending anything', async () => {
    const t = await testApp();
    const me = await t.person();
    await warm(t, me);
    expect(cost('diagnose_product')).toBeGreaterThan(1);
    await setWorkspace(t, me, { upstreamPerDay: cost('diagnose_product') - 1 });
    const before = t.requests.length;
    const r = await run(t, me, 'diagnose_product', { sku: 'MUG-1', store_view: 'default' });
    expect(r.text).toContain('SAB_QUOTA_EXCEEDED');
    expect(r.text).toContain('requests to the store');
    expect(t.requests.length).toBe(before);
    // A tool that asks the store nothing still runs.
    expect((await run(t, me)).isError).toBe(false);
  });

  it('reserves more for a person with a store limit, whose calls may read the structure too', async () => {
    const t = await testApp();
    const free = await t.person('harbor');
    const limited = await t.person(free.workspace, { storeLimit: { websites: [], storeViews: ['default'] } });
    await setWorkspace(t, free, { upstreamPerDay: cost('search_products') });
    const args = { name: 'm', store_view: 'default' };
    expect((await run(t, free, 'search_products', args)).text).not.toContain('SAB_QUOTA_EXCEEDED');
    expect((await run(t, limited, 'search_products', args)).text).toContain('SAB_QUOTA_EXCEEDED');
  });

  it('gives the reservation back when the server answers without running the tool', async () => {
    const t = await testApp();
    const me = await t.person();
    await setWorkspace(t, me, { upstreamPerDay: 1000, callsPerDay: 10 });
    // No id: a notification, which runs nothing.
    await send(t, me, { jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_product' } });
    expect(await usage(t, me)).toMatchObject({ callsDay: 1, upstreamDay: 0 });
  });

  it('fails closed when a set quota cannot be checked', async () => {
    const t = await testApp();
    const me = await t.person();
    await warm(t, me);
    await setWorkspace(t, me, { callsPerDay: 100 });
    t.storage.quotas.charge = () => Promise.reject(new Error('down'));
    const before = t.requests.length;
    const r = await run(t, me, ...SEARCH);
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('5');
    expect(t.requests.length).toBe(before);
  });
});

describe('a settlement that fails', () => {
  for (const applied of [false, true])
    it(`keeps the audit row of the call, once, when the batch ${applied ? 'was' : 'was not'} applied`, async () => {
      const t = await testApp();
      const me = await t.person();
      await setWorkspace(t, me, { upstreamPerDay: 1000 });
      await warm(t, me);
      const settle = t.storage.quotas.settle;
      let failed = 0;
      t.storage.quotas.settle = async (...a) => {
        if (applied) await settle(...a);
        failed++;
        throw new Error('the answer was lost');
      };
      // It ends before it made what it declares, so there is something to settle.
      await run(t, me, 'diagnose_product', { sku: 'NOPE', store_view: 'default' });
      expect(failed).toBe(1);
      const rows = (await t.audit()).filter((r) => r.action === 'diagnose_product');
      expect(rows).toHaveLength(1);
    });
});

describe('quotas and changes (ADR-0023)', () => {
  const scene = async (callsPerDay: number) => {
    const store = thingStore();
    const t = await testApp({
      registries: writeRegistries(),
      handler: store.handler,
      config: { writes: WRITES },
    });
    const me = await writer(t, { approval: 'client' });
    await setWorkspace(t, me, { callsPerDay, upstreamPerDay: 1000 });
    const client = await writeClient(t, me.workspace.slug, me.token, { elicitation: true });
    return { t, me, client, store };
  };

  it('counts both rounds of an approval and every request of the plan and the write', async () => {
    const { t, me, client, store } = await scene(10);
    await client.tools();
    await warm(t, me);
    await t.storage.workspaces.update(me.workspace.id, { quotas: { callsPerDay: null } });
    await t.storage.workspaces.update(me.workspace.id, { quotas: { callsPerDay: 10 } });
    const counted = (await usage(t, me))?.upstreamDay ?? 0;
    const calls = (await usage(t, me))?.callsDay ?? 0;
    const before = t.requests.length;
    const r = await client.call({ ...ARGS });
    expect(r.isError, r.text).toBe(false);
    expect(store.thing.label).toBe(ARGS.label);
    const rows = (await t.audit()).filter((x) => x.action === TOOL && x.durationMs !== undefined);
    expect(rows).toHaveLength(2);
    const used = await usage(t, me);
    expect(used?.callsDay).toBe(calls + 2);
    expect((used?.upstreamDay ?? 0) - counted).toBe(t.requests.length - before);
    expect(writesSent(t)).toHaveLength(1);
  });

  it('sends nothing when the quota has no room for the round that would send', async () => {
    const { t, client } = await scene(1);
    const r = await client.call({ ...ARGS });
    expect(r.text).toContain('SAB_QUOTA_EXCEEDED');
    expect(writesSent(t)).toHaveLength(0);
  });
});

describe('quotas in the admin API', () => {
  it('sets, changes and removes quotas, audits them by name and shows the usage', async () => {
    const a = await adminApp();
    const me = await a.person();
    const w = await a.api(a.admin, 'PATCH', `/workspaces/${me.workspace.id}`, {
      quotas: { callsPerDay: 5 },
    });
    expect(w.status, w.text).toBe(200);
    expect(w.body.quotas).toEqual({ callsPerDay: 5 });
    const g = await a.api(a.owner, 'PATCH', `/grants/${me.grant.id}`, {
      quotas: { upstreamPerDay: 'unlimited', callsPerMonth: 9 },
    });
    expect(g.body.quotas).toEqual({ upstreamPerDay: 'unlimited', callsPerMonth: 9 });
    expect((await a.audit()).map((r) => r.action)).toEqual(
      expect.arrayContaining(['workspace.quotas', 'grant.quotas']),
    );
    // Anything else in the same change keeps the ordinary name.
    await a.api(a.admin, 'PATCH', `/workspaces/${me.workspace.id}`, {
      name: 'Renamed',
      quotas: { callsPerDay: 4 },
    });
    expect((await a.audit()).map((r) => r.action)).toContain('workspace.update');

    await run(a, me);
    const u = await a.api(a.owner, 'GET', `/workspaces/${me.workspace.id}/usage`);
    expect(u.body.items).toEqual([
      expect.objectContaining({
        grantId: me.grant.id,
        quotas: { callsPerDay: 4, callsPerMonth: 9 },
        usage: expect.objectContaining({ callsDay: 1 }),
      }),
    ]);
    const cleared = await a.api(a.owner, 'PATCH', `/grants/${me.grant.id}`, {
      quotas: { upstreamPerDay: null, callsPerMonth: null },
    });
    expect(cleared.body.quotas).toBeUndefined();
  });

  it('lets an admin set a quota where there is none and lower one, and only an owner loosen it', async () => {
    const a = await adminApp();
    const me = await a.person();
    const path = `/workspaces/${me.workspace.id}`;
    const patch = (who: typeof a.admin, quotas: object) => a.api(who, 'PATCH', path, { quotas });
    const now = async () => (await a.storage.workspaces.get(me.workspace.id))?.quotas;

    expect((await patch(a.admin, { callsPerDay: 5, upstreamPerDay: null })).status).toBe(200);
    expect((await patch(a.admin, { callsPerDay: 4, callsPerMonth: 50 })).status).toBe(200);
    expect((await patch(a.admin, { callsPerDay: 4 })).status).toBe(200);
    for (const quotas of [
      { callsPerDay: null },
      { callsPerDay: 5 },
      { callsPerMonth: 40, callsPerDay: null },
    ]) {
      const refused = await patch(a.admin, quotas);
      expect(refused.status, JSON.stringify(quotas)).toBe(403);
      expect(refused.text).toContain('Only an owner can raise or remove a quota');
    }
    expect(await now()).toEqual({ callsPerDay: 4, callsPerMonth: 50 });
    expect((await patch(a.owner, { callsPerDay: 9, callsPerMonth: null })).status).toBe(200);
    expect(await now()).toEqual({ callsPerDay: 9 });
  });

  it('lets only an owner loosen what applies to a grant, also by making it again', async () => {
    const a = await adminApp();
    const me = await a.person();
    const path = `/grants/${me.grant.id}`;
    const patch = (who: typeof a.admin, quotas: object) => a.api(who, 'PATCH', path, { quotas });
    await a.storage.workspaces.update(me.workspace.id, { quotas: { callsPerDay: 10 } });

    for (const quotas of [
      { callsPerDay: 11 },
      { callsPerDay: 'unlimited' },
      { upstreamPerDay: 'unlimited' },
    ]) {
      const refused = await patch(a.admin, quotas);
      expect(refused.status, JSON.stringify(quotas)).toBe(403);
      expect(refused.text).toContain('Only an owner can raise or remove a quota');
    }
    expect((await patch(a.admin, { callsPerDay: 3, upstreamPerDay: 50 })).status).toBe(200);
    for (const quotas of [{ callsPerDay: 4 }, { callsPerDay: null }, { upstreamPerDay: null }])
      expect((await patch(a.admin, quotas)).status, JSON.stringify(quotas)).toBe(403);
    // What an owner gave above the workspace, an admin may take back to it.
    expect((await patch(a.owner, { callsPerDay: 'unlimited' })).status).toBe(200);
    expect((await patch(a.admin, { callsPerDay: null })).status).toBe(200);
    expect((await patch(a.admin, { callsPerDay: 2 })).status).toBe(200);

    expect((await a.api(a.admin, 'DELETE', path)).status).toBeLessThan(300);
    const again = { workspaceId: me.workspace.id, userId: me.userId, extensions: [] };
    const make = (quotas?: object) =>
      a.api(a.admin, 'POST', '/grants', { ...again, ...(quotas === undefined ? {} : { quotas }) });
    for (const quotas of [{ callsPerDay: 3 }, { upstreamPerDay: 'unlimited' }])
      expect((await make(quotas)).status, JSON.stringify(quotas)).toBe(403);
    const made = await make();
    expect(made.status, made.text).toBe(201);
    expect(made.body.quotas).toEqual({ callsPerDay: 2, upstreamPerDay: 50 });
  });

  it('holds a new grant of an admin to the quota of the workspace', async () => {
    const a = await adminApp();
    const me = await a.person();
    await a.storage.grants.delete(me.grant.id, 0);
    await a.storage.workspaces.update(me.workspace.id, { quotas: { callsPerDay: 10 } });
    const again = { workspaceId: me.workspace.id, userId: me.userId, extensions: [] };
    const make = (quotas: object) => a.api(a.admin, 'POST', '/grants', { ...again, quotas });
    for (const quotas of [{ callsPerDay: 11 }, { callsPerDay: 'unlimited' }])
      expect((await make(quotas)).status, JSON.stringify(quotas)).toBe(403);
    expect((await make({ callsPerDay: 10, callsPerMonth: 5000 })).status).toBe(201);
  });

  it('does not undo an owner who lowers while the change of an admin is on its way', async () => {
    const a = await adminApp();
    const me = await a.person();
    await a.storage.workspaces.update(me.workspace.id, { quotas: { callsPerDay: 100 } });
    const { update } = a.storage.grants;
    a.storage.grants.update = async (...args) => {
      await a.storage.workspaces.update(me.workspace.id, { quotas: { callsPerDay: 5 } });
      return update(...args);
    };
    const r = await a.api(a.admin, 'PATCH', `/grants/${me.grant.id}`, { quotas: { callsPerDay: 90 } });
    expect(r.status, r.text).toBe(409);
    expect((await a.storage.grants.get(me.grant.id))?.quotas).toBeUndefined();
  });

  it('refuses quotas on a grant an admin makes for themselves', async () => {
    const a = await adminApp();
    const me = await a.person();
    const own = { workspaceId: me.workspace.id, userId: a.admin.userId, extensions: [] };
    for (const quotas of [{ callsPerDay: 'unlimited' }, { callsPerDay: 1 }])
      expect((await a.api(a.admin, 'POST', '/grants', { ...own, quotas })).status).toBe(403);
    const made = await a.api(a.admin, 'POST', '/grants', own);
    expect(made.status, made.text).toBe(201);
  });

  it('refuses values that are not a quota, members, and an admin on their own grant', async () => {
    const a = await adminApp();
    const me = await a.person();
    const path = `/workspaces/${me.workspace.id}`;
    for (const quotas of [
      { callsPerDay: 0 },
      { callsPerDay: -1 },
      { callsPerDay: 1.5 },
      { callsPerDay: '5' },
      { callsPerDay: 'unlimited' },
      { callsPerDay: 1_000_000_001 },
      { other: 1 },
      { __proto__x: 1 },
    ])
      expect((await a.api(a.owner, 'PATCH', path, { quotas })).status, JSON.stringify(quotas)).toBe(400);
    const member = await a.signedIn('member');
    // The admin API takes no token of a member.
    expect((await a.api(member, 'PATCH', path, { quotas: { callsPerDay: 1 } })).status).toBe(401);
    expect((await a.api(member, 'GET', `${path}/usage`)).status).toBe(401);
    const own = await a.addGrant(me.workspace.id, a.admin.userId);
    expect((await a.api(a.admin, 'PATCH', `/grants/${own.id}`, { quotas: { callsPerDay: 99 } })).status).toBe(
      403,
    );
  });
});

describe('quotas in the panel', () => {
  it('sets them with a form, shows the usage and asks for the CSRF token', async () => {
    const p = await panelApp();
    const me = await p.person();
    const owner = await p.signIn('owner');
    const page = `/admin/workspaces/${me.workspace.id}`;
    expect((await owner.get(page)).text).toContain('Tool calls per day');
    const saved = await owner.submit(`${page}/quotas`, { callsPerDay: '7', upstreamPerDay: '' });
    expect(saved.status, saved.text).toBe(303);
    expect((await p.storage.workspaces.get(me.workspace.id))?.quotas).toEqual({ callsPerDay: 7 });
    const bad = await owner.submit(`${page}/quotas`, { callsPerDay: 'many' });
    expect(bad.status).toBe(400);
    expect((await owner.submit(`${page}/quotas`, { callsPerDay: '1' }, { csrf: null })).status).toBe(403);

    await owner.get(`${page}/grants/${me.userId}`);
    const own = await owner.submit(`/admin/grants/${me.grant.id}/quotas`, { callsPerDay: 'unlimited' });
    expect(own.status, own.text).toBe(303);
    expect((await p.storage.grants.get(me.grant.id))?.quotas).toEqual({ callsPerDay: 'unlimited' });
    await p.storage.grants.update(me.grant.id, { quotas: { callsPerDay: 3 } });
    await run(p, me);
    const usagePage = await owner.get(`${page}/usage`);
    expect(usagePage.status).toBe(200);
    expect(usagePage.text).toContain('1 of 3');
  });

  it('offers an admin no more than what applies to a person', async () => {
    const p = await panelApp();
    const me = await p.person();
    await p.storage.workspaces.update(me.workspace.id, { quotas: { callsPerDay: 5, callsPerMonth: 50 } });
    await p.storage.grants.update(me.grant.id, { quotas: { callsPerMonth: 20 } });
    const page = `/admin/workspaces/${me.workspace.id}/grants/${me.userId}`;
    const admin = await p.signIn('admin');
    const html = (await admin.get(page)).text;
    const input = (name: string) => new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(html)?.[0] ?? '';
    expect(input('callsPerDay')).toContain('max="5"');
    expect(input('callsPerDay')).not.toContain('required');
    expect(input('callsPerMonth')).toMatch(/max="20"/);
    expect(input('callsPerMonth')).toContain('required');
    expect(html).not.toContain('write unlimited');
    const path = `/admin/grants/${me.grant.id}/quotas`;
    expect((await admin.submit(path, { callsPerDay: '6', callsPerMonth: '20' })).status).toBe(403);
    expect((await admin.submit(path, { callsPerDay: '', callsPerMonth: '' })).status).toBe(403);
    const lower = await admin.submit(path, { callsPerDay: '', callsPerMonth: '10' });
    expect(lower.status, lower.text).toBe(303);
    const owner = await p.signIn('owner');
    expect((await owner.get(page)).text).toContain('write unlimited');
  });

  it('tells an admin what only an owner can do, and offers no more', async () => {
    const p = await panelApp();
    const me = await p.person();
    await p.storage.workspaces.update(me.workspace.id, { quotas: { callsPerDay: 5 } });
    const page = `/admin/workspaces/${me.workspace.id}`;
    const owner = await p.signIn('owner');
    expect((await owner.get(page)).text).not.toContain('Only an owner can raise or remove');
    const admin = await p.signIn('admin');
    const html = (await admin.get(page)).text;
    expect(html).toContain('Only an owner can raise or remove a quota');
    expect(html).toMatch(
      /<input[^>]*name="callsPerDay"[^>]*required[^>]*max="5"|<input[^>]*name="callsPerDay"[^>]*max="5"/,
    );
    expect((await admin.submit(`${page}/quotas`, { callsPerDay: '' })).status).toBe(403);
    expect((await admin.submit(`${page}/quotas`, { callsPerDay: '6' })).status).toBe(403);
    const lower = await admin.submit(`${page}/quotas`, { callsPerDay: '3', callsPerMonth: '' });
    expect(lower.status, lower.text).toBe(303);
    expect((await p.storage.workspaces.get(me.workspace.id))?.quotas).toEqual({ callsPerDay: 3 });
  });
});
