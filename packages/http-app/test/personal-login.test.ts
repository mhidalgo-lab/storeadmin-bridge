// SPDX-License-Identifier: Apache-2.0
// Members' own store logins (ADR-0019): one person's login is never used for another, the password and the code are
// never kept, and a store account cannot be locked or guessed through this server.
import { openPersonal } from '@storeadmin-bridge/auth';
import type { SessionRecord } from '@storeadmin-bridge/storage';
import { afterEach, describe, expect, it } from 'vitest';
import type { FakeRequest, Handler } from '../../core/test/harness/fake-store.ts';
import type { ApiError } from '../src/admin/errors.ts';
import { type Method, runOperation } from '../src/admin/frame.ts';
import { operations } from '../src/admin/index.ts';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { call, STORE_URL } from './helpers.ts';

let t: AdminApp;
afterEach(() => t.close());

const PASSWORD = 'invented pass word 7';
const CODE = '204060';
const PLAIN = '/rest/V1/integration/admin/token';
const GOOGLE = '/rest/V1/tfa/provider/google/authenticate';
const b64 = (v: unknown) => btoa(JSON.stringify(v)).replaceAll('=', '');
const jwt = (who: string, seconds = 3600) =>
  `${b64({ alg: 'HS256' })}.${b64({ exp: Math.floor(Date.now() / 1000) + seconds, who })}.c2lnbmF0dXJl`;

const tokens: string[] = [];
/** Answers a sign-in with a token that names the user. */
const store: Handler = (r: FakeRequest) => {
  if (r.path !== PLAIN && r.path !== GOOGLE) return undefined;
  const token = jwt((r.body as { username: string }).username);
  tokens.push(token);
  return [200, token];
};
const bearerOf = (r: FakeRequest | undefined) => r?.headers.get('authorization')?.replace('Bearer ', '');
const whoOf = (r: FakeRequest | undefined) =>
  JSON.parse(atob(bearerOf(r)?.split('.')[1] ?? 'e30=')).who as string | undefined;

async function setup(handler: Handler = store) {
  tokens.length = 0;
  t = await adminApp({ handler });
  const workspace = await t.addWorkspace('own', { mode: 'personal' });
  const answers: string[] = [];
  const join = async (name: string) => {
    const userId = await t.addUser(name);
    await t.addGrant(workspace.id, userId);
    return userId;
  };
  /** One operation as this person, signed in `ageMs` ago. */
  async function as(userId: string, method: Method, path: string, body?: unknown, ageMs = 0, id?: string) {
    const user = await t.storage.users.get(userId);
    const op = operations().get(`${method} ${path}`);
    if (user === undefined || op === undefined) throw new Error('unknown user or operation');
    const now = t.deps.clock.now();
    const session = { id: 'ses_1', userId, authenticatedAt: now - ageMs } as SessionRecord;
    try {
      const reply = await runOperation(t.deps, t.services, op, {
        actor: { user, session },
        now,
        requestId: 'req_test',
        param: (name) => (name === 'id' ? (id ?? workspace.id) : undefined),
        sent: () => body,
        query: [],
        async again() {
          const still = await t.storage.users.get(userId);
          if (still === undefined || still.disabledAt !== undefined) throw new Error('gone');
          return { user: still, session };
        },
        stopIfLate: () => undefined,
      });
      answers.push(JSON.stringify(reply.body ?? null));
      return { status: reply.status ?? 200, code: undefined, body: reply.body as Record<string, unknown> };
    } catch (e) {
      const { status, code, message, options } = e as ApiError;
      answers.push(`${message} ${JSON.stringify(options)}`);
      return { status, code, body: { message, ...options } as Record<string, unknown> };
    }
  }
  const login = (userId: string, over: object = {}, ageMs = 0) =>
    as(
      userId,
      'PUT',
      '/own/workspaces/:id/login',
      { authKind: 'login', username: 'jane', password: PASSWORD, ...over },
      ageMs,
    );
  const signIns = () => t.requests.filter((r) => r.path === PLAIN || r.path === GOOGLE);
  return { workspace, join, as, login, signIns, answers };
}

describe('adding a store login of your own', () => {
  it('keeps the token only: no password or code is stored, answered, logged or audited', async () => {
    const s = await setup();
    const ada = await s.join('Ada');
    const got = await s.login(ada, { code: '204 060' });
    expect(got).toMatchObject({ status: 200, body: { authKind: 'login', username: 'jane' } });
    expect(got.body['expiresAt']).toBeGreaterThan(Date.now());
    expect(s.signIns()).toHaveLength(1);
    expect(s.signIns()[0]).toMatchObject({ path: GOOGLE, body: { username: 'jane', otp: CODE } });

    const row = await t.storage.personalCredentials.get(s.workspace.id, ada);
    if (row === undefined) throw new Error('not stored');
    const secrets = await openPersonal(t.keyring, row, STORE_URL);
    expect(Object.keys(secrets).sort()).toEqual(['kind', 'token', 'username']);
    expect(secrets.kind === 'admin' ? secrets.token?.reveal() : undefined).toBe(tokens[0]);

    const seen = [await t.seen(), ...s.answers, JSON.stringify(row)].join('\n');
    for (const secret of [PASSWORD, CODE, tokens[0] as string]) expect(seen).not.toContain(secret);
    expect(s.answers.join()).not.toContain(row.sealed.ct);
    expect((await t.audit())[0]).toMatchObject({
      action: 'personal-credential.set',
      outcome: 'ok',
      userId: ada,
      targetId: row.id,
      workspaceId: s.workspace.id,
    });
  });

  it('asks for the code when the store does, and stores nothing until then', async () => {
    const s = await setup((r) =>
      r.path === PLAIN ? [400, { message: '2fa', parameters: { active_providers: ['google'] } }] : store(r),
    );
    const ada = await s.join('Ada');
    expect(await s.login(ada)).toMatchObject({ status: 422, code: 'SAB_SIGN_IN_REQUIRED' });
    expect(await t.storage.personalCredentials.get(s.workspace.id, ada)).toBeUndefined();
    expect(await s.login(ada, { code: CODE })).toMatchObject({ status: 200 });
  });

  it.each([
    ['another second factor', [400, { parameters: { active_providers: ['u2fkey'] } }], 'SAB_NOT_SUPPORTED'],
    ['no second factor set up', [400, { message: 'no' }], 'SAB_UPSTREAM_AUTH'],
    ['a wrong password', [401, { message: 'no' }], 'SAB_UPSTREAM_AUTH'],
    ['a blocked request', [403, 'blocked'], 'SAB_UPSTREAM_FORBIDDEN'],
    ['a store that is down', [503, 'down'], 'SAB_UPSTREAM_UNAVAILABLE'],
  ] as const)('explains %s, sends it once and keeps nothing', async (_, reply, code) => {
    const s = await setup((r) => (r.path === PLAIN ? [reply[0], reply[1]] : undefined));
    const ada = await s.join('Ada');
    expect(await s.login(ada)).toMatchObject({ status: 422, code });
    expect(s.signIns()).toHaveLength(1);
    expect(await t.storage.personalCredentials.get(s.workspace.id, ada)).toBeUndefined();
    expect([await t.seen(), ...s.answers].join('\n')).not.toContain(PASSWORD);
  });

  it('needs a recent sign-in, a grant and a personal workspace', async () => {
    const s = await setup();
    const ada = await s.join('Ada');
    expect(await s.login(ada, {}, 11 * 60_000)).toMatchObject({ status: 403 });
    expect(await s.login(await t.addUser('Stranger'))).toMatchObject({ status: 404 });
    const shared = await t.addWorkspace('shared');
    await t.addGrant(shared.id, ada);
    const body = { authKind: 'login', username: 'jane', password: PASSWORD };
    expect(await s.as(ada, 'PUT', '/own/workspaces/:id/login', body, 0, shared.id)).toMatchObject({
      status: 422,
    });
    expect(s.signIns()).toHaveLength(0);
  });

  it('drops a login when the person was disabled while the store answered', async () => {
    const s = await setup((r) => store(r));
    const ada = await s.join('Ada');
    const { get } = t.storage.personalCredentials;
    // The first read of the current login comes just before the store is asked.
    Object.assign(t.storage.personalCredentials, {
      get: async (w: string, u: string) => {
        const found = await get.call(t.storage.personalCredentials, w, u);
        await t.storage.users.update(ada, { disabledAt: t.deps.clock.now() });
        return found;
      },
    });
    expect((await s.login(ada)).status).not.toBe(200);
    expect(await get.call(t.storage.personalCredentials, s.workspace.id, ada)).toBeUndefined();
  });
});

describe('guessing and locking', () => {
  it('stops one person after five tries, and lets them go on later', async () => {
    const s = await setup((r) => (r.path === PLAIN ? [401, { message: 'no' }] : undefined));
    const ada = await s.join('Ada');
    for (let i = 0; i < 5; i++) expect((await s.login(ada, { username: `u${i}` })).status).toBe(422);
    expect(await s.login(ada, { username: 'u9' })).toMatchObject({ status: 429, code: 'SAB_RATE_LIMITED' });
    expect(s.signIns()).toHaveLength(5);
    t.advance(16 * 60_000);
    expect((await s.login(ada)).status).toBe(422);
  });

  it('stops several people who try one user name, however it is written', async () => {
    const s = await setup((r) => (r.path === PLAIN ? [401, { message: 'no' }] : undefined));
    const people = [await s.join('Ada'), await s.join('Bo'), await s.join('Cy')];
    const names = ['jane', 'JANE', 'jáne'];
    const got: number[] = [];
    for (let i = 0; i < 6; i++)
      got.push((await s.login(people[i % 3] as string, { username: names[i % 3] })).status);
    expect(got).toEqual([422, 422, 422, 422, 422, 429]);
    expect(s.signIns()).toHaveLength(5);
  });
});

describe('using a personal workspace', () => {
  it('asks the store as each person, and refuses who has not signed in', async () => {
    const s = await setup();
    const [ada, bo, cy] = [await s.join('Ada'), await s.join('Bo'), await s.join('Cy')];
    await s.login(ada, { username: 'ada-store' });
    await s.login(bo, { username: 'bo-store' });
    for (const [user, name] of [
      [ada, 'ada-store'],
      [bo, 'bo-store'],
      [ada, 'ada-store'],
    ] as const) {
      const made = await s.as(user, 'POST', '/own/tokens', { workspaceId: s.workspace.id, name: 'laptop' });
      expect(made.status).toBe(201);
      t.requests.length = 0;
      const text = await (
        await t.post('own', made.body['token'] as string, call('search_orders', { limit: 1 }))
      ).text();
      expect(text).not.toContain('"isError":true');
      expect(t.requests.length).toBeGreaterThan(0);

      // The version page and the GraphQL schema are asked for without a login.
      const signed = t.requests.filter((r) => bearerOf(r) !== undefined);
      expect(signed.some((r) => r.path === '/rest/V1/orders')).toBe(true);
      for (const r of signed) expect(whoOf(r)).toBe(name);
    }
    const made = await s.as(cy, 'POST', '/own/tokens', { workspaceId: s.workspace.id, name: 'laptop' });
    t.requests.length = 0;
    const text = await (await t.post('own', made.body['token'] as string, call('search_orders'))).text();
    expect(text).toContain('SAB_SIGN_IN_REQUIRED');
    expect(text).toContain('/account/workspaces/own/login');
    expect(t.requests).toHaveLength(0);
  });

  it('refuses after the login is removed or has ended, and never signs in by itself', async () => {
    const s = await setup();
    const ada = await s.join('Ada');
    await s.login(ada);
    const made = await s.as(ada, 'POST', '/own/tokens', { workspaceId: s.workspace.id, name: 'laptop' });
    const ask = async () =>
      (await t.post('own', made.body['token'] as string, call('search_orders', { limit: 1 }))).text();
    expect(await ask()).not.toContain('"isError":true');
    t.requests.length = 0;
    t.advance(2 * 3_600_000);
    expect(await ask()).toContain('SAB_SIGN_IN_REQUIRED');
    expect(s.signIns()).toHaveLength(0);
    expect((await s.as(ada, 'DELETE', '/own/workspaces/:id/login')).status).toBe(200);
    expect(await ask()).toContain('SAB_SIGN_IN_REQUIRED');
    expect((await s.as(ada, 'DELETE', '/own/workspaces/:id/login')).status).toBe(404);
  });

  it('nobody makes a token for another person there, not even an owner', async () => {
    const s = await setup();
    const ada = await s.join('Ada');
    await s.login(ada);
    const body = { userId: ada, workspaceId: s.workspace.id, name: 'theirs' };
    expect((await t.api(t.owner, 'POST', '/tokens', body)).status).toBeGreaterThanOrEqual(400);
    expect((await t.storage.tokens.list({ userId: ada })).items).toHaveLength(0);
    // One written past the API is refused when it is used.
    const { token } = await t.addToken(ada, s.workspace.id);
    t.requests.length = 0;
    const res = await t.post('own', token, call('search_orders'));
    expect(`${res.status} ${await res.text()}`).not.toMatch(/"isError":false|"orders"/);
    expect(t.requests).toHaveLength(0);
  });
});

describe('an owner who makes an admin token in the name of somebody else', () => {
  it('still cannot use their store login', async () => {
    const s = await setup();
    const ada = await s.join('Ada');
    await s.login(ada);
    await t.api(t.owner, 'PATCH', `/users/${ada}`, { role: 'admin' });
    const theirs = await t.api(t.owner, 'POST', '/tokens', { userId: ada, kind: 'admin', name: 'x' });
    expect(theirs.status).toBe(201);
    const body = { userId: ada, workspaceId: s.workspace.id, name: 'y' };
    expect((await t.api(theirs.body.token, 'POST', '/tokens', body)).status).toBe(403);
    expect((await t.storage.tokens.list({ userId: ada, kind: 'device' })).items).toHaveLength(0);
  });
});

describe('what others see', () => {
  it('an admin sees that there is a login and can remove it, but not what it is', async () => {
    const s = await setup();
    const ada = await s.join('Ada');
    await s.login(ada, { username: 'ada-in-the-store' });
    const list = await t.api(t.admin, 'GET', '/personal-credentials');
    expect(list.body.items).toHaveLength(1);
    expect(list.text).not.toContain('ada-in-the-store');
    expect(list.text).not.toMatch(/"hint"|"sealed"/);
    const { id } = list.body.items[0];
    expect((await t.api(t.admin, 'GET', `/credentials/${id}`)).status).toBeGreaterThanOrEqual(400);
    expect((await t.api(t.admin, 'DELETE', `/personal-credentials/${id}`)).status).toBeLessThan(300);
    expect(await t.storage.personalCredentials.get(s.workspace.id, ada)).toBeUndefined();
  });

  it('operations about oneself are not on the admin API, and take no other person', async () => {
    const s = await setup();
    const [ada, bo] = [await s.join('Ada'), await s.join('Bo')];
    expect((await t.api(t.owner, 'GET', '/own/workspaces')).status).toBe(404);
    const { tokenId } = await t.addToken(ada, s.workspace.id);
    expect((await s.as(bo, 'POST', '/own/tokens/:id/revoke', {}, 0, tokenId)).status).toBe(404);
    expect((await t.storage.tokens.get(tokenId))?.revokedAt).toBeUndefined();
    expect((await s.as(ada, 'POST', '/own/tokens/:id/revoke', {}, 0, tokenId)).status).toBe(200);
  });
});
