// SPDX-License-Identifier: Apache-2.0
// A credential is tried before it is stored: every way a sign-in can end, and no secret in anything that comes out.
import { openCredential } from '@storeadmin-bridge/auth';
import { afterEach, describe, expect, it } from 'vitest';
import type { FakeRequest, Handler } from '../../core/test/harness/fake-store.ts';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { STORE_URL } from './helpers.ts';

let t: AdminApp;
afterEach(() => t.close());

const TOKEN = 'invented-integration-token-000000001';
const PASSWORD = 'invented pass word 1';
const OAUTH = {
  authKind: 'oauth',
  consumerKey: 'invented-consumer-key',
  consumerSecret: 'invented-consumer-secret',
  accessToken: 'invented-access-token-0007',
  accessTokenSecret: 'invented-token-secret',
};
const SECRET_VALUES = [TOKEN, PASSWORD, ...Object.values(OAUTH).slice(1)];
const SIGN_IN = '/rest/V1/integration/admin/token';
const MODULES = '/rest/V1/modules';

const only =
  (path: string, ...reply: NonNullable<ReturnType<Handler>>): Handler =>
  (r: FakeRequest) =>
    r.path === path ? reply : undefined;

async function setup(handler?: Handler) {
  t = await adminApp(handler === undefined ? {} : { handler });
  const storeId = (await t.api(t.owner, 'POST', '/stores', { name: 'shop', url: `${STORE_URL}/` })).body
    .id as string;
  const add = (secret: object, name = 'main') =>
    t.api(t.owner, 'POST', '/credentials', { storeId, name, ...secret });
  const stored = async () => (await t.storage.credentials.list()).items;
  return { storeId, add, stored };
}

async function clean(): Promise<void> {
  const seen = await t.seen();
  for (const value of SECRET_VALUES) expect(seen).not.toContain(value);
  for (const c of (await t.storage.credentials.list()).items) expect(seen).not.toContain(c.sealed.ct);
  expect(seen).not.toContain('"sealed"');
}

describe('adding a credential', () => {
  it.each([
    ['an integration', OAUTH, '…0007'],
    ['a bearer token', { authKind: 'bearer', token: TOKEN }, '…0001'],
  ])('stores %s the store accepts', async (_name, secret, hint) => {
    const s = await setup();
    const res = await s.add(secret);
    expect(res.status, res.text).toBe(201);
    expect(res.body).toMatchObject({ hint, validation: { status: 'ok' }, revision: 1 });
    expect(t.requests.map((r) => r.path)).toEqual([MODULES]);
    const [record] = await s.stored();
    expect(record && (await openCredential(t.keyring, record, STORE_URL)).kind).toBe(secret.authKind);
    await clean();
  });

  it('signs an admin user in once and shows the user name, never the password', async () => {
    const s = await setup(only(SIGN_IN, 200, 'invented-admin-token-0123456789'));
    const res = await s.add({ authKind: 'admin', username: 'reader', password: PASSWORD });
    expect(res.status, res.text).toBe(201);
    expect(res.body).toMatchObject({ username: 'reader', hint: '…', validation: { status: 'ok' } });
    expect(t.requests.map((r) => r.path)).toEqual([SIGN_IN, MODULES]);
    await clean();
  });

  it.each([
    ['a wrong password', [401, { message: 'invented store text' }], 'SAB_UPSTREAM_AUTH'],
    [
      'a user with a one-time code',
      [400, { parameters: { active_providers: ['google'] } }],
      'SAB_SIGN_IN_REQUIRED',
    ],
    ['a user who must set a code up', [400, { message: 'invented store text' }], 'SAB_UPSTREAM_AUTH'],
  ] as const)('refuses %s after one try, and stores nothing', async (_name, [status, body], code) => {
    const s = await setup(only(SIGN_IN, status, body));
    const res = await s.add({ authKind: 'admin', username: 'reader', password: PASSWORD });
    expect(res.status, res.text).toBe(422);
    expect(res.body.error).toMatchObject({ code });
    expect(res.body.error.hint).toContain('integration');
    expect(res.text).not.toContain('invented store text');
    expect(t.requests.filter((r) => r.path === SIGN_IN)).toHaveLength(1);
    expect(await s.stored()).toEqual([]);
    expect((await t.audit())[0]).toMatchObject({ action: 'credential.create', outcome: 'refused' });
    await clean();
  });

  it.each([OAUTH, { authKind: 'bearer', token: TOKEN }])(
    'refuses an $authKind secret the store does not accept',
    async (secret) => {
      const s = await setup(only(MODULES, 401, { message: 'invented store text' }));
      const res = await s.add(secret);
      expect(res.status, res.text).toBe(422);
      expect(res.body.error.code).toBe('SAB_UPSTREAM_AUTH');
      expect(await s.stored()).toEqual([]);
      await clean();
    },
  );

  it.each([
    ['fails', [503, {}]],
    ['is limiting requests', [429, {}]],
    ['does not have the address', [404, {}]],
    ['redirects', [301, {}, { location: 'https://elsewhere.example.com/' }]],
    ['answers as something else', [200, { welcome: true }]],
  ] as const)('stores it as unknown when the store %s', async (_name, reply) => {
    const s = await setup(only(MODULES, ...(reply as unknown as NonNullable<ReturnType<Handler>>)));
    const res = await s.add(OAUTH);
    expect(res.status, res.text).toBe(201);
    expect(res.body.validation).toMatchObject({
      status: 'unknown',
      errorCode: expect.stringMatching(/^SAB_/),
    });
    await clean();
  });

  it('stores it as unknown when the store cannot be reached', async () => {
    const s = await setup(() => {
      throw new TypeError('invented network failure');
    });
    const res = await s.add({ authKind: 'admin', username: 'reader', password: PASSWORD });
    expect(res.body.validation).toMatchObject({ status: 'unknown' });
    await clean();
  });

  it('sends nothing to an address the server does not allow any more', async () => {
    const s = await setup();
    Object.assign(t.deps, { resolvesToPrivate: async () => true });
    const res = await s.add(OAUTH);
    expect(res.status).toBe(422);
    expect(t.requests).toEqual([]);
  });

  it('refuses values that are missing, extra or spaced, without repeating them', async () => {
    const s = await setup();
    for (const secret of [
      { authKind: 'bearer', token: `${TOKEN} x` },
      { authKind: 'bearer', token: TOKEN, password: PASSWORD },
      { authKind: 'admin', password: PASSWORD },
      { authKind: 'other', token: TOKEN },
      { ...OAUTH, accessTokenSecret: undefined },
    ])
      expect((await s.add(secret)).status).toBe(400);
    expect(t.requests).toEqual([]);
    await clean();
  });
});

describe('a stored credential', () => {
  it('takes a new secret of the same kind, and keeps the old one when that is refused', async () => {
    let refuse = false;
    const s = await setup((r) => (refuse && r.path === MODULES ? [401, {}] : undefined));
    const id = (await s.add({ authKind: 'bearer', token: TOKEN })).body.id;
    const [first] = await s.stored();
    expect((await t.api(t.owner, 'PUT', `/credentials/${id}/secret`, OAUTH)).status).toBe(422);
    refuse = true;
    const replacement = { authKind: 'bearer', token: `${TOKEN}-second` };
    expect((await t.api(t.owner, 'PUT', `/credentials/${id}/secret`, replacement)).status).toBe(422);
    expect((await s.stored())[0]?.sealed).toEqual(first?.sealed);
    refuse = false;
    const done = await t.api(t.owner, 'PUT', `/credentials/${id}/secret`, replacement);
    expect(done.body).toMatchObject({ revision: 2, validation: { status: 'ok' } });
    const [now] = await s.stored();
    const opened = now && (await openCredential(t.keyring, now, STORE_URL));
    expect(opened?.kind === 'bearer' && opened.token.reveal()).toBe(replacement.token);
    await clean();
  });

  it('is tried again on request, and records that it failed', async () => {
    let refuse = false;
    const s = await setup((r) => (refuse && r.path === MODULES ? [401, {}] : undefined));
    const id = (await s.add(OAUTH)).body.id;
    refuse = true;
    const res = await t.api(t.owner, 'POST', `/credentials/${id}/test`);
    expect(res.status, res.text).toBe(200);
    expect(res.body.validation).toMatchObject({ status: 'failed', errorCode: 'SAB_UPSTREAM_AUTH' });
    expect((await s.stored())[0]?.validation?.status).toBe('failed');
    await clean();
  });

  it('cannot be tried or used once its store address is changed in the database', async () => {
    const s = await setup();
    const id = (await s.add(OAUTH)).body.id;
    const get = t.storage.stores.get;
    Object.assign(t.storage.stores, {
      get: async (storeId: string) => {
        const store = await get(storeId);
        return store && { ...store, url: 'https://elsewhere.example.com' };
      },
    });
    t.requests.length = 0;
    expect((await t.api(t.owner, 'POST', `/credentials/${id}/test`)).status).toBe(500);
    expect(t.requests).toEqual([]);
    await clean();
  });

  it('cannot be deleted while a workspace uses it, nor its store', async () => {
    const s = await setup();
    const credentialId = (await s.add(OAUTH)).body.id;
    const made = await t.api(t.owner, 'POST', '/workspaces', { slug: 'harbor', name: 'H', credentialId });
    expect(made.status, made.text).toBe(201);
    expect((await t.api(t.owner, 'DELETE', `/credentials/${credentialId}`)).status).toBe(409);
    expect((await t.api(t.owner, 'DELETE', `/stores/${s.storeId}`)).status).toBe(409);
    expect((await t.api(t.owner, 'DELETE', `/workspaces/${made.body.id}`)).status).toBe(204);
    expect((await t.api(t.owner, 'DELETE', `/credentials/${credentialId}`)).status).toBe(204);
    expect((await t.api(t.owner, 'DELETE', `/stores/${s.storeId}`)).status).toBe(204);
  });
});

describe('a store address', () => {
  it.each([
    'http://store.example.com',
    'https://192.168.1.10',
    'https://user:pass@store.example.com',
    'https://store.example.com/rest',
    'not an address',
  ])('is refused: %s', async (url) => {
    t = await adminApp();
    const res = await t.api(t.owner, 'POST', '/stores', { name: 'bad', url });
    expect(res.status, res.text).toBe(422);
    expect((await t.storage.stores.list()).items).toEqual([]);
  });
});
