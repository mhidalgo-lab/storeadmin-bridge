// SPDX-License-Identifier: Apache-2.0
// Changes that a person approves, on the team server (ADR-0023), end to end over MCP and the panel: the switches, the
// approval pages, approval in the client, one send per approval, who may see a pending change, limits and the trail.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateMasterKey, loadKeyring } from '@storeadmin-bridge/auth';
import { afterEach, describe, expect, it } from 'vitest';
import { storageWriteApprovals } from '../src/writes.ts';
import { testApp } from './helpers.ts';
import { ADA, ALL_PROVIDERS, BEN, type Panel, type PanelOptions, panelApp } from './panel-harness.ts';
import {
  ARGS,
  TOOL,
  thingStore,
  WRITES,
  writeClient,
  writeRegistries,
  writer,
  writesSent,
  writeToken,
} from './writes-harness.ts';

const DAY = 24 * 60 * 60_000;
const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function scene(
  o: { writer?: Parameters<typeof writer>[1]; panel?: PanelOptions } = {},
): Promise<ReturnType<typeof build>> {
  return build(o);
}

async function build(o: { writer?: Parameters<typeof writer>[1]; panel?: PanelOptions }) {
  const store = thingStore();
  const p = await panelApp({
    registries: writeRegistries(),
    handler: store.handler,
    ...o.panel,
    config: { writes: WRITES, ...o.panel?.config },
  });
  const adaUser = await p.user(ADA.email, 'member', ADA.name);
  await p.user(BEN.email, 'member', BEN.name);
  const me = await writer(p, { ...o.writer, userId: adaUser.id });
  const ada = p.client();
  await ada.signIn('oidc', ADA);
  const ben = p.client();
  await ben.signIn('oidc', BEN);
  const client = await writeClient(p, me.workspace.slug, me.token);
  return { p, me, ada, ben, client, store };
}

/** Proposes a change and returns its id. */
async function proposed(
  client: Awaited<ReturnType<typeof writeClient>>,
  args: object = ARGS,
): Promise<string> {
  const r = await client.call({ ...args });
  expect(r.structured['status'], r.text).toBe('approval_required');
  return String(r.structured['approvalId']);
}

const page = (id: string): string => `/account/approvals/${id}`;
const writeRows = async (p: Panel) =>
  (await p.storage.audit.list({ limit: 100 })).items.filter((r) => r.action.startsWith('write.'));

describe('the switches', () => {
  it('tell the assistant at the start whether changes are possible', async () => {
    const instructions = async (s: Awaited<ReturnType<typeof scene>>) => {
      const res = await s.p.app.request(`${s.p.base}/w/${s.me.workspace.slug}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${s.me.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 't', version: '0' },
          },
        }),
      });
      return res.text();
    };
    expect(await instructions(await scene())).toContain('only a person can approve it');
    const off = await instructions(await scene({ writer: { grant: false } }));
    expect(off).toContain('Read-only tools');
  });

  it.each([
    ['the workspace', { workspace: false }],
    ['the grant', { grant: false }],
    ['the token', { token: false }],
  ])('offers no write tool when %s does not allow changes', async (_level, off) => {
    const s = await scene({ writer: off });
    expect(await s.client.tools()).not.toContain(TOOL);
  });

  it('offers none when the server does not allow changes, whatever the records say', async () => {
    const t = await testApp({ registries: writeRegistries() });
    const me = await writer(t);
    const client = await writeClient(t, me.workspace.slug, me.token);
    expect(await client.tools()).not.toContain(TOOL);
  });

  it('offers it when every level does', async () => {
    const s = await scene();
    expect(await s.client.tools()).toContain(TOOL);
  });
});

describe('approval on the page', () => {
  it('shows the whole change to its person, takes their approval and sends once', async () => {
    const s = await scene();
    const label = `line one\n  <b>line</b> two ${'x'.repeat(2_000)} end`;
    // Text of the store with a character nobody can see.
    s.store.thing.label = 'old\u200b label';
    const r = await s.client.call({ id: 7, label });
    const id = String(r.structured['approvalId']);
    expect(r.structured['status'], r.text).toBe('approval_required');
    expect(r.structured['approvalUrl']).toBe(`https://bridge.example.com${page(id)}`);
    expect(writesSent(s.p)).toEqual([]);

    const list = await s.ada.get('/account/approvals');
    expect(list.text).toContain(page(id));
    const shown = await s.ada.get(page(id));
    expect(shown.status).toBe(200);
    for (const part of [
      'https://store.example.com',
      '&lt;b&gt;line&lt;/b&gt; two ',
      `${'x'.repeat(2_000)} end`,
      'old&lt;U+200B&gt; label',
      'laptop-',
      'min, until',
      'Approve only what you asked for yourself.',
    ])
      expect(shown.text).toContain(part);
    expect(shown.text).not.toContain('<b>line');
    expect(shown.text).not.toMatch(/<script[^>]*>[^<]|style="/i);

    const done = await s.ada.submit(page(id), { decision: 'approve' });
    expect(done.status, done.text).toBe(303);
    expect((await s.ada.get(done.location ?? '')).text).toContain('tell it that you approved');
    expect(writesSent(s.p)).toEqual([]);

    const sent = await s.client.call({ id: 7, label, approval_id: id });
    expect(sent.structured['status'], sent.text).toBe('done');
    expect(writesSent(s.p)).toHaveLength(1);
    expect(s.store.thing.label).toBe(label);

    const again = await s.client.call({ id: 7, label, approval_id: id });
    expect(again.text).toMatch(/^SAB_APPROVAL_INVALID/);
    expect(writesSent(s.p)).toHaveLength(1);

    const rows = await writeRows(s.p);
    expect(rows.map((x) => `${x.action}:${x.outcome}`).reverse()).toEqual([
      'write.proposed:ok',
      'write.approved:ok',
      'write.intent:ok',
      'write.outcome:ok',
    ]);
    expect(rows.every((x) => x.targetId === id && x.userId === s.me.userId)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('line one');
    expect(s.p.logs.join()).not.toContain('line one');
    // Over: nothing of its text is kept.
    expect(await s.p.storage.pendingWrites.get(id, { userId: s.me.userId })).toMatchObject({
      status: 'done',
      summary: '',
      changes: [],
    });
  });

  it('needs every box ticked, checked on the server', async () => {
    const s = await scene();
    const id = await proposed(s.client, { ...ARGS, loud: true });
    const shown = await s.ada.get(page(id));
    expect(shown.text).toContain('name="confirm_loud"');
    expect(shown.text).not.toMatch(/name="confirm_loud"[^>]*checked/);
    const no = await s.ada.submit(page(id), { decision: 'approve' });
    expect(no.status).toBe(422);
    expect(no.text).toContain('Tick every box');
    expect((await s.p.storage.pendingWrites.get(id, { userId: s.me.userId }))?.status).toBe('pending');
    const yes = await s.ada.submit(page(id), { decision: 'approve', confirm_loud: 'yes' });
    expect(yes.status).toBe(303);
  });

  it('is not there for another person, and takes no form without its token', async () => {
    const s = await scene();
    const id = await proposed(s.client);
    expect((await s.ben.get(page(id))).status).toBe(404);
    expect((await s.ben.get('/account/approvals')).text).not.toContain(id);
    const csrf = await s.ben.csrf();
    for (const decision of ['approve', 'decline'])
      expect((await s.ben.submit(page(id), { decision }, { csrf })).status).toBe(404);
    expect((await s.ada.submit(page(id), { decision: 'approve' }, { csrf: null })).status).toBe(403);
    expect((await s.ada.submit(page(id), { decision: 'approve' }, { csrf })).status).toBe(403);
    expect((await s.p.storage.pendingWrites.get(id, { userId: s.me.userId }))?.status).toBe('pending');
    expect((await s.p.client().get(page(id))).status).toBe(303);
    // No admin and no token reaches it through the admin API.
    const admin = await s.p.addToken(await s.p.addUser('Root', 'owner'), undefined, 'admin');
    const res = await s.p.app.request(`https://bridge.example.com/admin/api/v1/own/approvals/${id}`, {
      headers: { authorization: `Bearer ${admin.token}` },
    });
    expect(res.status).toBe(404);
  });

  it('needs a recent sign-in to approve, and none to decline', async () => {
    const s = await scene();
    const id = await proposed(s.client);
    const old = await s.p.session((await s.p.storage.users.get(s.me.userId)) ?? 'member', {
      authenticatedAt: s.p.deps.clock.now() - DAY / 24,
    });
    const approve = await old.submit(page(id), { decision: 'approve' }, { csrf: await old.csrf() });
    expect(approve.status).toBe(303);
    expect(approve.location).toContain('/auth/reauth?');
    expect(approve.location).toContain(encodeURIComponent(page(id)));
    expect((await s.p.storage.pendingWrites.get(id, { userId: s.me.userId }))?.status).toBe('pending');
    const decline = await old.submit(page(id), { decision: 'decline' });
    expect(decline.location).toContain('change_declined');
    const r = await s.client.call({ ...ARGS, approval_id: id });
    expect(r.structured['status'], r.text).toBe('declined');
    expect(writesSent(s.p)).toEqual([]);
    expect((await writeRows(s.p))[0]).toMatchObject({ action: 'write.declined', outcome: 'refused' });
  });

  it('cannot be used by another token, workspace or grant', async () => {
    const s = await scene();
    const id = await proposed(s.client);
    await s.ada.submit(page(id), { decision: 'approve' }, { csrf: await s.ada.csrf(page(id)) });
    const second = await writeToken(s.p, s.me.userId, s.me.workspace.id);
    const other = await writer(s.p, { slug: 'lake', userId: s.me.userId });
    const stranger = await s.p.addUser();
    await s.p.addGrant(s.me.workspace.id, stranger, { writes: true });
    const theirs = await writeToken(s.p, stranger, s.me.workspace.id);
    for (const [slug, token] of [
      ['harbor', second.token],
      ['lake', other.token],
      ['harbor', theirs.token],
    ] as const) {
      const client = await writeClient(s.p, slug, token);
      const r = await client.call({ ...ARGS, approval_id: id });
      expect(r.text).toContain('unknown, expired or not yours');
    }
    expect(writesSent(s.p)).toEqual([]);
  });

  it('sends nothing when a switch was turned off after the approval', async () => {
    const s = await scene();
    const id = await proposed(s.client);
    await s.ada.submit(page(id), { decision: 'approve' }, { csrf: await s.ada.csrf(page(id)) });
    await s.p.storage.grants.update(s.me.grant.id, { writes: false });
    const r = await s.p.post(s.me.workspace.slug, s.me.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: TOOL, arguments: { ...ARGS, approval_id: id } },
    });
    expect(await r.text()).toMatch(/SAB_|not found|Unknown/i);
    expect(writesSent(s.p)).toEqual([]);
  });

  it('counts approvals of the day against the grant', async () => {
    const s = await scene({ panel: { config: { writes: { ...WRITES, perGrant: 1 } } } });
    const first = await proposed(s.client);
    const second = await proposed(s.client, { ...ARGS, label: 'another' });
    await s.ada.submit(page(first), { decision: 'approve' }, { csrf: await s.ada.csrf(page(first)) });
    const no = await s.ada.submit(page(second), { decision: 'approve' });
    expect(no.status).toBe(429);
    expect((await s.client.call(ARGS)).text).toMatch(/^SAB_WRITE_LIMIT/);
  });
});

describe('approval in the client', () => {
  it('asks and sends in one call where the workspace allows it', async () => {
    const s = await scene({ writer: { approval: 'client' } });
    const asked: unknown[] = [];
    const client = await writeClient(s.p, 'harbor', s.me.token, { elicitation: true, asked });
    const r = await client.call(ARGS);
    expect(r.structured['status'], r.text).toBe('done');
    expect(asked).toHaveLength(1);
    expect(writesSent(s.p)).toHaveLength(1);
    expect((await writeRows(s.p)).find((x) => x.action === 'write.approved')?.argNames).toContain(
      'via=client',
    );
  });

  it('never counts the client where the workspace says the page', async () => {
    const s = await scene();
    const asked: unknown[] = [];
    const client = await writeClient(s.p, 'harbor', s.me.token, { elicitation: true, asked });
    const r = await client.call(ARGS);
    expect(r.structured['status'], r.text).toBe('approval_required');
    expect(asked).toEqual([]);
    expect(writesSent(s.p)).toEqual([]);
  });
});

describe('one send', () => {
  it('gives two apps on one database one send for two calls at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sab-writes-'));
    temporary.push(dir);
    const database = {
      path: join(dir, 'team.db'),
      keyring: await loadKeyring({ current: generateMasterKey(1) }),
    };
    const store = thingStore();
    const options = {
      registries: writeRegistries(),
      handler: store.handler,
      config: { writes: WRITES },
      database,
      identity: ALL_PROVIDERS,
    };
    const one = await testApp(options);
    const two = await testApp(options);
    const me = await writer(one);
    const clients = [await writeClient(one, 'harbor', me.token), await writeClient(two, 'harbor', me.token)];
    const id = await proposed(clients[0] as (typeof clients)[0]);
    await one.storage.pendingWrites.decide(
      id,
      { userId: me.userId },
      'approve',
      'panel',
      one.deps.clock.now(),
      { grantId: me.grant.id, perGrant: 20, perServer: 200 },
    );
    const results = await Promise.all(clients.map((c) => c.call({ ...ARGS, approval_id: id })));
    expect(results.filter((r) => r.structured['status'] === 'done')).toHaveLength(1);
    expect(results.filter((r) => r.isError)).toHaveLength(1);
    expect(writesSent(one).length + writesSent(two).length).toBe(1);
    await two.close();
    await one.close();
  });

  it('records the outcome when the time limit ends the call while the store answers', async () => {
    const store = thingStore();
    let fail: ((e: Error) => void) | undefined;
    const t = await testApp({
      registries: writeRegistries(),
      handler: store.handler,
      config: { writes: WRITES },
      identity: ALL_PROVIDERS,
    });
    const me = await writer(t);
    const id = await proposed(await writeClient(t, 'harbor', me.token));
    await t.storage.pendingWrites.decide(id, { userId: me.userId }, 'approve', 'panel', t.deps.clock.now(), {
      grantId: me.grant.id,
      perGrant: 20,
      perServer: 200,
    });
    // The same database behind an app with a short limit, whose store never answers the change.
    const inner = t.deps.fetch;
    const { createApp } = await import('../src/index.ts');
    const deps = {
      ...t.deps,
      // Long enough for a busy machine to sign in, plan and send before it ends.
      config: { ...t.deps.config, requestTimeoutMs: 1_500 },
      fetch: (url: string, init: Parameters<typeof inner>[1]) =>
        init.method === 'PUT'
          ? new Promise<Response>((_, reject) => {
              fail = reject;
              init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            })
          : inner(url, init),
    };
    const slow = createApp(deps, {
      ...t.services,
      access: (await import('../src/index.ts')).createStoreAccess(deps),
    });
    const background: Promise<unknown>[] = [];
    const res = await slow.request(
      'https://bridge.example.com/w/harbor/mcp',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${me.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: TOOL, arguments: { ...ARGS, approval_id: id } },
        }),
      },
      {},
      {
        waitUntil: (p: Promise<unknown>) => void background.push(p),
        passThroughOnException: () => {},
        props: {},
      },
    );
    expect(res.status).toBe(504);
    expect(fail).toBeDefined();
    await Promise.all(background);
    expect(await t.storage.pendingWrites.get(id, { userId: me.userId })).toMatchObject({
      status: 'done',
      outcome: 'unknown',
    });
    expect((await t.audit()).find((r) => r.action === 'write.outcome')).toMatchObject({
      outcome: 'error',
      errorCode: 'SAB_WRITE_OUTCOME_UNKNOWN',
    });
  });

  it('does not use an approval up when the time of the call is over', async () => {
    const t = await testApp({ config: { writes: WRITES } });
    const me = await writer(t);
    const approvals = storageWriteApprovals({
      storage: t.storage,
      config: t.deps.config,
      clock: t.deps.clock,
      random: t.deps.random,
      caller: {
        userId: me.userId,
        tokenId: me.tokenId,
        workspaceId: me.workspace.id,
        grantId: me.grant.id,
      },
      policy: 'panel',
      experimental: false,
      source: () => ({ pack: 'orders' }),
      page: true,
    });
    const ctx = { requestId: 'r' } as Parameters<typeof approvals.claim>[2];
    const { id } = await approvals.propose(
      {
        tool: TOOL,
        connection: 'harbor',
        operation: 'set-thing',
        fingerprint: 'f',
        summary: 's',
        changes: [],
        confirmations: [],
        notes: [],
        targets: [],
      },
      ctx,
    );
    await t.storage.pendingWrites.decide(id, { userId: me.userId }, 'approve', 'panel', t.deps.clock.now(), {
      grantId: me.grant.id,
      perGrant: 20,
      perServer: 200,
    });
    await expect(approvals.claim(id, 'f', { ...ctx, signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: 'SAB_UPSTREAM_TIMEOUT',
    });
    expect((await approvals.get(id))?.status).toBe('approved');
  });
});
