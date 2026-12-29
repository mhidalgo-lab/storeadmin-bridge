// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  type Connection,
  type Credential,
  createBudget,
  createStores,
  normaliseStoreUrl,
  oauthHeader,
  restUrl,
  type SavedLogins,
  Secret,
  StoreSession,
  tokenExpiry,
} from '../src/index.ts';
import { testContext } from './harness/index.ts';

const NOW = Date.UTC(2026, 0, 1);
const OAUTH: Credential = {
  kind: 'oauth',
  consumerKey: new Secret('ck'),
  consumerSecret: new Secret('cs'),
  accessToken: new Secret('at'),
  accessTokenSecret: new Secret('ats'),
};
const ADMIN: Credential = { kind: 'admin', username: 'jane', password: new Secret('correct horse') };
const b64 = (v: unknown) => btoa(JSON.stringify(v)).replaceAll('=', '');
let serial = 0;
const jwt = (validS = 3600) =>
  `${b64({ alg: 'HS256' })}.${b64({ exp: NOW / 1000 + validS, n: serial++ })}.c2lnbmF0dXJl`;

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly auth: string;
  readonly body: Record<string, string> | undefined;
}
type Reply = readonly [status: number, body?: unknown, headers?: Record<string, string>];
const NONCE: Reply = [401, { message: 'The nonce is already being used by the consumer with ID %1' }];
const DENIED: Reply = [401, { message: "The consumer isn't authorized to access %resources." }];
const isLogin = (s: Sent) => s.url.includes('/integration/admin/token');
const isProbe = (s: Sent) => s.url.includes('/V1/modules');

function setup(
  credential: Credential | undefined,
  answer: (s: Sent, n: number) => Reply,
  over: Partial<Connection> = {},
  saved?: SavedLogins,
) {
  const sent: Sent[] = [];
  const session = new StoreSession({
    connection: {
      name: 'test',
      url: 'https://store.example.com',
      platform: 'self-managed',
      customerData: false,
      ...(credential === undefined ? {} : { credential }),
      ...over,
    },
    fetch: async (url, init) => {
      expect(init.redirect).toBe('manual');
      const headers = new Headers(init.headers);
      const s: Sent = {
        url,
        method: init.method ?? 'GET',
        auth: headers.get('authorization') ?? '',
        body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
      };
      sent.push(s);
      await Promise.resolve();
      const [status, body, extra] = answer(s, sent.length);
      return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: extra ?? {} });
    },
    ...(saved === undefined ? {} : { savedLogins: saved }),
    loginHint: 'Run the login command.',
  });
  let now = NOW;
  const ctx = () => testContext({ clock: { now: () => now } });
  return {
    sent,
    ctx,
    later: (ms: number) => {
      now += ms;
    },
    get: (path = '/V1/orders', c = ctx()) => session.get({ path }, c),
  };
}
const code = (c: string) => expect.objectContaining({ code: c });

describe('addresses', () => {
  it.each([
    ['https://store.example.com/', 'https://store.example.com'],
    ['https://example.com/shop//', 'https://example.com/shop'],
    ['http://localhost:8480', 'http://localhost:8480'],
  ])('accepts %s', (input, url) => expect(normaliseStoreUrl(input)).toEqual({ url }));

  it.each([
    'store.example.com',
    'http://store.example.com',
    'http://localhost.example.com',
    'https://jane:pw@store.example.com',
    'https://store.example.com/?a=1',
    'https://store.example.com/rest/V1',
    'file:///etc/passwd',
  ])('refuses %s, without repeating it', (input) => {
    const r = normaliseStoreUrl(input);
    expect(r).toHaveProperty('problem');
    expect(JSON.stringify(r)).not.toContain('jane');
  });

  const c = {
    name: 'a',
    url: 'https://example.com/shop',
    platform: 'self-managed',
    customerData: false,
  } as const;
  it('builds paths only below the store', () => {
    expect(restUrl(c, '/V1/products/a%20b')).toBe('https://example.com/shop/rest/V1/products/a%20b');
    expect(restUrl({ ...c, storeView: 'fr' }, '/V1/orders')).toBe(
      'https://example.com/shop/rest/fr/V1/orders',
    );
    expect(restUrl({ ...c, storeView: 'fr' }, '/V1/orders', 'de')).toContain('/rest/de/V1/');
  });
  it.each([
    '/V1/../x',
    '/V1/%2e%2e/x',
    '/V1/a/./b',
    '/V1/a//b',
    '/V1/a%2Fb',
    '/V1/a%5cb',
    '/V1/a?b=1',
    '/V1/a#b',
    '/V1/',
    'V1/a',
    '//evil.example/V1/a',
    '/V1/a\\b',
    '/V1/a%zz',
  ])('refuses the path %s', (path) => expect(() => restUrl(c, path)).toThrow(code('SAB_INPUT_INVALID')));
});

describe('signature', () => {
  it('sorts by name before value, encodes brackets and signs with both secrets', async () => {
    const header = await oauthHeader({
      method: 'GET',
      url: 'https://store.example.com/rest/V1/orders',
      query: [
        ['filter', "it's 1+1"],
        ['filter[a]', '%x*'],
      ],
      credential: OAUTH as Extract<Credential, { kind: 'oauth' }>,
      clock: { now: () => NOW },
      random: { bytes: (n) => new Uint8Array(n).fill(171) },
    });
    const nonce = 'ab'.repeat(16);
    // Written by hand from RFC 5849, section 3.4.1. "filter" goes before "filter%5Ba%5D".
    const params = `filter=it%27s%201%2B1&filter%5Ba%5D=%25x%2A&oauth_consumer_key=ck&oauth_nonce=${nonce}&oauth_signature_method=HMAC-SHA256&oauth_timestamp=${NOW / 1000}&oauth_token=at&oauth_version=1.0`;
    const base = `GET&https%3A%2F%2Fstore.example.com%2Frest%2FV1%2Forders&${params.replaceAll('%', '%25').replaceAll('&', '%26').replaceAll('=', '%3D')}`;
    const utf8 = new TextEncoder();
    const hmac = { name: 'HMAC', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('raw', utf8.encode('cs&ats'), hmac, false, ['sign']);
    const mac = btoa(
      String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(base)))),
    );
    expect(header).toContain(`oauth_signature="${encodeURIComponent(mac)}"`);
    expect(header).not.toMatch(/cs|ats"/);
  });
});

describe('integration', () => {
  it('signs each request with a new nonce', async () => {
    const t = setup(OAUTH, () => [200, {}]);
    await t.get();
    await t.get();
    expect(t.sent[0]?.auth).toMatch(/^OAuth /);
    expect(t.sent[0]?.auth).not.toBe(t.sent[1]?.auth);
  });

  it('tells a missing permission from a refused credential', async () => {
    await expect(setup(OAUTH, (s) => (isProbe(s) ? [200, []] : DENIED)).get()).rejects.toThrow(
      code('SAB_UPSTREAM_FORBIDDEN'),
    );
    await expect(setup(OAUTH, () => DENIED).get()).rejects.toThrow(code('SAB_UPSTREAM_AUTH'));
    const bearer = setup({ kind: 'bearer', token: new Secret('t') }, () => DENIED);
    await expect(bearer.get()).rejects.toMatchObject({
      code: 'SAB_UPSTREAM_AUTH',
      hint: expect.stringContaining('by default'),
    });
  });

  it('tries once more when the reason is hidden behind the nonce message', async () => {
    const t = setup(OAUTH, (_s, n) => (n === 1 ? NONCE : [200, { ok: true }]));
    expect((await t.get()).status).toBe(200);
    expect(t.sent).toHaveLength(2);
  });

  it('does not blame the credential when only this request fails that way', async () => {
    const t = setup(OAUTH, (s) => (isProbe(s) ? [200, []] : NONCE));
    await expect(t.get()).rejects.toThrow(code('SAB_UPSTREAM_UNAVAILABLE'));
    expect(t.sent).toHaveLength(3);
  });

  it('blames the credential when every request fails that way', async () => {
    const t = setup(OAUTH, () => NONCE);
    await expect(t.get()).rejects.toThrow(code('SAB_UPSTREAM_AUTH'));
    expect(t.sent).toHaveLength(3);
  });

  it('reports a redirect and does not follow it; its address is not shown as ours', async () => {
    const t = setup(OAUTH, () => [302, undefined, { location: 'https://evil.example/' }]);
    await expect(t.get()).rejects.toMatchObject({ code: 'SAB_UPSTREAM_REJECTED', localDetails: false });
    expect(t.sent).toHaveLength(1);
  });

  it('recognises the password of the website itself', async () => {
    const t = setup(OAUTH, () => [401, 'no', { 'www-authenticate': 'Basic realm="x"' }]);
    await expect(t.get()).rejects.toMatchObject({ hint: expect.stringContaining('let through') });
    expect(t.sent).toHaveLength(1);
  });

  it('leaves the other answers to the caller, and spends the budget on each request', async () => {
    const t = setup(OAUTH, () => [503]);
    const ctx = t.ctx();
    expect((await t.get('/V1/orders', ctx)).status).toBe(503);
    expect(ctx.budget.used).toBe(1);
    await expect(t.get('/V1/orders', { ...ctx, budget: createBudget(0) })).rejects.toThrow(
      code('SAB_BUDGET_EXHAUSTED'),
    );
  });
});

describe('admin user', () => {
  it('signs in once for calls made together, and again when the token is about to expire', async () => {
    const t = setup(ADMIN, (s) => (isLogin(s) ? [200, jwt()] : [200, {}]));
    await Promise.all([t.get(), t.get(), t.get()]);
    expect(t.sent.filter(isLogin)).toHaveLength(1);
    expect(t.sent.find(isLogin)?.body).toEqual({ username: 'jane', password: 'correct horse' });
    t.later(3_580_000);
    await t.get();
    expect(t.sent.filter(isLogin)).toHaveLength(2);
  });

  it('never repeats a refused login', async () => {
    const t = setup(ADMIN, () => [401, { message: 'The account sign-in was incorrect' }]);
    for (let i = 0; i < 3; i++) await expect(t.get()).rejects.toThrow(code('SAB_UPSTREAM_AUTH'));
    expect(t.sent).toHaveLength(1);
  });

  it('may try again after a failure that is not a refusal', async () => {
    const t = setup(ADMIN, (s, n) => (n === 1 ? [503] : isLogin(s) ? [200, jwt()] : [200, {}]));
    await expect(t.get()).rejects.toThrow(code('SAB_UPSTREAM_UNAVAILABLE'));
    expect((await t.get()).status).toBe(200);
  });

  it('asks for a person when a code is needed, then uses the login they made', async () => {
    let saved: Secret | undefined;
    const t = setup(
      ADMIN,
      (s) => (isLogin(s) ? [400, { message: 'x', parameters: { active_providers: ['google'] } }] : [200, {}]),
      {},
      { read: async () => saved },
    );
    for (let i = 0; i < 2; i++)
      await expect(t.get()).rejects.toMatchObject({
        code: 'SAB_SIGN_IN_REQUIRED',
        hint: 'Run the login command.',
      });
    expect(t.sent).toHaveLength(1);
    saved = new Secret(jwt());
    expect((await t.get()).status).toBe(200);
    expect(t.sent[1]?.auth).toBe(`Bearer ${saved.reveal()}`);
    // Once that login ends the password is tried once more: two-factor may have been turned off meanwhile.
    t.later(3_600_000);
    for (let i = 0; i < 2; i++) await expect(t.get()).rejects.toThrow(code('SAB_SIGN_IN_REQUIRED'));
    expect(t.sent).toHaveLength(3);
  });

  it('without a password it sends nothing and asks for a person', async () => {
    const t = setup({ kind: 'admin', username: 'jane' }, () => [200, {}]);
    await expect(t.get()).rejects.toThrow(code('SAB_SIGN_IN_REQUIRED'));
    expect(t.sent).toHaveLength(0);
  });

  it('replaces a token the store ended early, once', async () => {
    const good = jwt();
    let logins = 0;
    const t = setup(ADMIN, (s) => {
      if (isLogin(s)) return [200, logins++ === 0 ? jwt() : good];
      return s.auth === `Bearer ${good}` ? [200, {}] : DENIED;
    });
    expect((await t.get()).status).toBe(200);
    expect(logins).toBe(2);
  });

  it('does not sign in again for a missing permission', async () => {
    const t = setup(ADMIN, (s) => (isLogin(s) ? [200, jwt()] : isProbe(s) ? [200, []] : DENIED));
    await expect(t.get()).rejects.toThrow(code('SAB_UPSTREAM_FORBIDDEN'));
    expect(t.sent.filter(isLogin)).toHaveLength(1);
  });

  it('does not use a saved login again after the store ended it', async () => {
    const dead = new Secret(jwt());
    const t = setup({ kind: 'admin', username: 'jane' }, () => DENIED, {}, { read: async () => dead });
    await expect(t.get()).rejects.toThrow(code('SAB_SIGN_IN_REQUIRED'));
    const before = t.sent.length;
    await expect(t.get()).rejects.toThrow(code('SAB_SIGN_IN_REQUIRED'));
    expect(t.sent).toHaveLength(before);
  });
});

it('reads the expiry of a token, and nothing from one that has none', () => {
  expect(tokenExpiry(jwt(60))).toBe(NOW / 1000 + 60);
  for (const t of ['', 'abcdef', 'a.b.c', `a.${b64({ exp: 'x' })}.c`, `a.${b64(null)}.c`])
    expect(tokenExpiry(t)).toBeUndefined();
});

it('says that SaaS is not supported yet, without a request', async () => {
  const t = setup(undefined, () => [200], { platform: 'saas' });
  await expect(t.get()).rejects.toThrow(code('SAB_NOT_SUPPORTED'));
  expect(t.sent).toHaveLength(0);
});

it('finds connections by name, and names the choices when there is no default', () => {
  const one = (name: string): Connection => ({
    name,
    url: 'https://a.example',
    platform: 'saas',
    customerData: false,
  });
  const stores = createStores([one('a'), one('b')], undefined, {
    fetch: async () => new Response(),
    loginHint: () => '',
  });
  expect(stores.session('b').connection.name).toBe('b');
  expect(() => stores.session()).toThrow(code('SAB_CONNECTION_UNKNOWN'));
  expect(() => stores.session('constructor')).toThrow(code('SAB_CONNECTION_UNKNOWN'));
});
