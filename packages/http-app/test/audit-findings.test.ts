// SPDX-License-Identifier: Apache-2.0
// What the review of the first version found, tried the way it was found.
import { afterEach, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import { createApp } from '../src/index.ts';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { call, PUBLIC_URL } from './helpers.ts';

let t: AdminApp;
afterEach(() => t.close());

const ORDER = call('get_order', { order_number: '000000001' });

/** A request whose body is held back until `send`. */
function held(path: string, token: string, method: string, body: object) {
  let send = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      send = () => {
        c.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        c.close();
      };
    },
  });
  const answer = Promise.resolve(
    t.app.request(`${PUBLIC_URL}${path}`, {
      method,
      body: stream,
      duplex: 'half',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
    } as RequestInit),
  );
  return { answer, send: () => send() };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('a token that an admin makes for a member', () => {
  it.each([
    ['admin', false],
    ['owner', true],
  ] as const)('made by an %s, shows customer data that is switched on later: %s', async (role, shows) => {
    t = await adminApp();
    const w = await t.addWorkspace('harbor', { customerData: true });
    const userId = await t.addUser();
    const grant = await t.addGrant(w.id, userId);
    const made = await t.api(t[role], 'POST', '/tokens', { userId, workspaceId: w.id, name: 'copy' });
    expect(made.body).toMatchObject({ issuedBy: t[role].userId });
    await t.api(t.owner, 'PATCH', `/grants/${grant.id}`, { customerData: true });
    const text = await (await t.post('harbor', made.body.token, ORDER)).text();
    expect(text).toContain('000000001');
    expect(text.includes('ada@example.com')).toBe(shows);
  });
});

describe('a request that holds its body back', () => {
  it('cannot use a role its person has lost', async () => {
    t = await adminApp();
    const other = await t.signedIn('owner');
    const h = held('/admin/api/v1/users', other.token, 'POST', {
      name: 'Eve',
      email: 'eve@example.com',
      role: 'owner',
    });
    await settle();
    await t.api(t.owner, 'PATCH', `/users/${other.userId}`, { disabled: true });
    h.send();
    expect((await h.answer).status).toBe(401);
    expect((await t.storage.users.list()).items.map((u) => u.name)).not.toContain('Eve');
  });

  it('cannot call a tool after the person was disabled', async () => {
    t = await adminApp();
    const p = await t.person('harbor');
    const h = held('/w/harbor/mcp', p.token, 'POST', ORDER);
    await settle();
    await t.api(t.owner, 'PATCH', `/users/${p.userId}`, { disabled: true });
    h.send();
    expect((await h.answer).status).toBe(401);
    expect(t.requests).toEqual([]);
  });

  it('brings no token back with a person who is enabled again', async () => {
    t = await adminApp();
    const p = await t.person('harbor');
    const admin = await t.signedIn('admin');
    const list = () => t.post('harbor', p.token, ORDER).then((r) => r.status);
    expect(await list()).toBe(200);
    for (const id of [p.userId, admin.userId])
      for (const disabled of [true, false])
        expect((await t.api(t.owner, 'PATCH', `/users/${id}`, { disabled })).status).toBe(200);
    expect(await list()).toBe(401);
    expect((await t.api(admin, 'GET', '/users')).status).toBe(401);
  });

  it('changes nothing after the time limit', async () => {
    t = await adminApp({ config: { requestTimeoutMs: 50 } });
    const h = held('/admin/api/v1/users', t.owner.token, 'POST', { name: 'Eve', email: 'eve@example.com' });
    expect((await h.answer).status).toBe(504);
    h.send();
    await settle();
    expect((await t.storage.users.list()).items).toHaveLength(2);
  });
});

it('an admin who sends customer data as it was does not switch it on again', async () => {
  t = await adminApp();
  const w = await t.addWorkspace('harbor', { customerData: true });
  const update = t.storage.workspaces.update;
  let first = true;
  Object.assign(t.storage.workspaces, {
    async update(...args: Parameters<typeof update>) {
      // An owner switches it off between the check and the change.
      if (first) {
        first = false;
        await update(w.id, { customerData: false });
      }
      return update(...args);
    },
  });
  await t.api(t.admin, 'PATCH', `/workspaces/${w.id}`, { customerData: true, name: 'Harbor 2' });
  expect(await t.storage.workspaces.get(w.id)).toMatchObject({ name: 'Harbor 2', customerData: false });
});

it('whoami with refresh does not go around a pause, and looks at most every ten minutes', async () => {
  t = await adminApp();
  const p = await t.person('harbor');
  await t.post('harbor', p.token, call('whoami', { refresh: true }));
  const looked = t.requests.length;
  for (let i = 0; i < 4; i++) {
    t.advance(31_000);
    await t.post('harbor', p.token, call('whoami', { refresh: true }));
  }
  expect(t.requests).toHaveLength(looked);
  const row = await t.storage.credentials.get(p.workspace.credentialId as string);
  t.advance(600_000);
  await t.storage.limits.setBackoff(`bo:${row?.id}:${row?.revision}`, t.deps.clock.now() + 60_000);
  await t.post('harbor', p.token, call('whoami', { refresh: true }));
  expect(t.requests).toHaveLength(looked);
  // The pause ended: the look that was refused does not count as one.
  t.advance(61_000);
  await t.post('harbor', p.token, call('whoami', { refresh: true }));
  expect(t.requests.length).toBeGreaterThan(looked);
});

it('an extension cannot push out one that is on', async () => {
  t = await adminApp();
  const w = await t.addWorkspace('harbor');
  const named = (id: string, tool: string) =>
    CLAIMS.replace('id: acme-warranty', `id: ${id}`).replace('  list_jobs:', `  ${tool}:`);
  // Both are served as acme_x_list_things.
  const on = await t.addExtension(named('acme-x', 'list_things'));
  const next = await t.addExtension(named('acme', 'x_list_things'));
  for (const [first, second] of [
    [on, next],
    [next, on],
  ] as const) {
    const ids = { [on]: 'acme-x', [next]: 'acme' };
    await t.enableExtension(w.id, first);
    const res = await t.api(t.owner, 'PUT', `/workspaces/${w.id}/extensions/${ids[second]}`, {
      digest: second,
      expect: null,
    });
    expect(res.status, res.text).toBe(409);
    await t.storage.workspaceExtensions.remove(w.id, ids[first] as string);
  }
});

it('no token is made when the grant goes away meanwhile', async () => {
  t = await adminApp();
  const p = await t.person('harbor');
  const create = t.storage.tokens.create;
  Object.assign(t.storage.tokens, {
    async create(...args: Parameters<typeof create>) {
      await t.storage.grants.delete(p.grant.id, t.deps.clock.now());
      return create(...args);
    },
  });
  const res = await t.api(t.owner, 'POST', '/tokens', {
    userId: p.userId,
    workspaceId: p.workspace.id,
    name: 'late',
  });
  expect(res.status, res.text).toBe(409);
});

it('a look at the store sends one request at a time', async () => {
  let now = 0;
  let most = 0;
  t = await adminApp();
  const send = t.deps.fetch;
  Object.assign(t.deps, {
    fetch: async (...args: Parameters<typeof send>) => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 5));
      now--;
      return send(...args);
    },
  });
  const app = createApp(t.deps);
  const p = await t.person('harbor');
  await app.request(`${PUBLIC_URL}/w/harbor/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${p.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(call('whoami', { refresh: true })),
  });
  expect(most).toBe(1);
});

it.each(['/w/harbor/mcp', '/admin/api/v1/users'])(
  '%s does not read the body of an unknown token',
  async (path) => {
    t = await adminApp();
    await t.person('harbor');
    const kind = path.startsWith('/w/') ? 'sabd_' : 'saba_';
    // Never sent to its end: an answer proves that nobody waited for it.
    const h = held(path, `${kind}${'A'.repeat(43)}`, 'POST', {});
    expect((await h.answer).status).toBe(401);
  },
);

it('a tool call whose body comes after the time limit does nothing', async () => {
  t = await adminApp({ config: { requestTimeoutMs: 50 } });
  const p = await t.person('harbor');
  const h = held('/w/harbor/mcp', p.token, 'POST', call('whoami', { refresh: true }));
  expect((await h.answer).status).toBe(504);
  h.send();
  await settle();
  expect(t.requests).toEqual([]);
  expect((await t.storage.audit.list()).items.filter((r) => r.kind === 'tool')).toEqual([]);
});

it('a credential that was tried by somebody who lost the role meanwhile keeps its old result', async () => {
  t = await adminApp();
  const other = await t.signedIn('owner');
  const w = await t.addWorkspace('harbor');
  const before = (await t.storage.credentials.get(w.credentialId as string))?.validation;
  const send = t.deps.fetch;
  Object.assign(t.deps, {
    fetch: async (...args: Parameters<typeof send>) => {
      await t.storage.users.update(other.userId, { role: 'member' });
      return send(...args);
    },
  });
  t.advance(1_000);
  const app = createApp(t.deps);
  const res = await app.request(`${PUBLIC_URL}/admin/api/v1/credentials/${w.credentialId}/test`, {
    method: 'POST',
    headers: { authorization: `Bearer ${other.token}` },
  });
  expect(res.status).toBe(401);
  expect((await t.storage.credentials.get(w.credentialId as string))?.validation).toEqual(before);
});

it('an extension that is left out already does not stand in the way of another', async () => {
  t = await adminApp();
  const w = await t.addWorkspace('harbor');
  const named = (id: string, tool: string) =>
    CLAIMS.replace('id: acme-warranty', `id: ${id}`).replace('  list_jobs:', `  ${tool}:`);
  // As after an upgrade: both were on, and their names clash by now.
  await t.enableExtension(w.id, await t.addExtension(named('acme-x', 'list_things')));
  await t.enableExtension(w.id, await t.addExtension(named('acme', 'x_list_things')));
  const digest = await t.addExtension(named('other', 'list_others'));
  const res = await t.api(t.owner, 'PUT', `/workspaces/${w.id}/extensions/other`, { digest, expect: null });
  expect(res.status, res.text).toBe(200);
});
