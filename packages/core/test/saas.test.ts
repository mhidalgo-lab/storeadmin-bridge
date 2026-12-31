// SPDX-License-Identifier: Apache-2.0
// Adobe Commerce as a Cloud Service (ADR-0022), against a store that answers as Adobe's documentation says.
import { describe, expect, it } from 'vitest';
import {
  builtInRegistry,
  type Connection,
  createBudget,
  defineOperation,
  exchangeImsCode,
  IMS_TOKEN_URL,
  imsAuthorizeUrl,
  normaliseStoreUrl,
  parseExtension,
  platformOf,
  readProfile,
  runFixtures,
  runOperation,
  Secret,
  SignInState,
  signInIms,
  Toolset,
} from '../src/index.ts';
import { CLIENT, fakeSaas, SAAS_URL, type SaasOptions, SERVER } from './harness/fake-saas.ts';
import { type Handler, search } from './harness/fake-store.ts';
import { testContext } from './harness/index.ts';
import { PACK_FIXTURES } from './harness/packs/index.ts';
import { connectShop } from './harness/shop.ts';

const NOW = Date.UTC(2026, 0, 1);
const code = (c: string) => expect.objectContaining({ code: c });
const rows: Handler = (r) => {
  if (/\/V1\/orders$/.test(r.path)) return search([{ entity_id: 1 }], r.query);
  if (r.path.endsWith('/V1/modules')) return [200, ['Magento_Store', 'Magento_Sales']];
  return undefined;
};
const setup = (options: SaasOptions = {}, inner: Handler = rows) => {
  const t = fakeSaas(inner, options);
  let now = NOW;
  const ctx = (budget = 20) => testContext({ clock: { now: () => now }, budget: createBudget(budget) });
  return {
    ...t,
    ctx,
    later: (ms: number) => {
      now += ms;
    },
    get: (storeView?: string, c = ctx()) =>
      t.session.get({ path: '/V1/orders', ...(storeView === undefined ? {} : { storeView }) }, c),
  };
};
const PERSON: Connection['credential'] = {
  kind: 'ims',
  clientId: CLIENT.clientId,
  orgId: CLIENT.orgId,
  token: new Secret('token-of-a-person'),
  until: NOW / 1000 + 3600,
};

describe('the address', () => {
  it.each([
    [SAAS_URL, 'saas'],
    ['https://na1.api.commerce.adobe.com/t', 'saas'],
    ['https://store.example.com', 'self-managed'],
    ['https://api.commerce.adobe.com.example.com/t', 'self-managed'],
    ['https://xapi.commerce.adobe.com/t', 'self-managed'],
    ['https://example.com/na1.api.commerce.adobe.com/t', 'self-managed'],
  ])('%s is %s', (url, platform) => {
    expect(normaliseStoreUrl(url)).toEqual({ url });
    expect(platformOf(url)).toBe(platform);
  });

  it.each([
    'https://na1.api.commerce.adobe.com',
    'https://na1.api.commerce.adobe.com/t/V1',
    'https://na1.api.commerce.adobe.com:8443/t',
    'https://na1.api.commerce.adobe.com./t',
    'https://a.b.api.commerce.adobe.com/t',
    'https://na1.api.commerce.adobe.com/t%2Fx',
  ])('refuses %s', (url) => expect(normaliseStoreUrl(url)).toHaveProperty('problem'));

  it.each<[string, Partial<Connection>]>([
    ['an Adobe credential for another host', { url: 'https://store.example.com' }],
    ['the same, called self-managed', { url: 'https://store.example.com', platform: 'self-managed' }],
    ['another kind of credential', { credential: { kind: 'bearer', token: new Secret('x') } }],
  ])('sends nothing for %s', async (_what, over) => {
    const t = setup({ over });
    await expect(t.get()).rejects.toThrow(code('SAB_CONFIG_MISSING'));
    expect([...t.requests, ...t.signIns]).toEqual([]);
  });
});

describe('requests', () => {
  it('name the store view in a header, and sign in once', async () => {
    const t = setup();
    expect((await t.get('fr')).status).toBe(200);
    expect((await t.get()).status).toBe(200);
    expect(t.signIns).toHaveLength(1);
    expect(t.requests.map((r) => [new URL(r.url).pathname, r.headers.get('store')])).toEqual([
      ['/AbCdEf123456/V1/orders', 'fr'],
      ['/AbCdEf123456/V1/orders', null],
    ]);
  });

  it('take the store view of the connection', async () => {
    const t = setup({ over: { storeView: 'de' } });
    await t.get();
    expect(t.requests[0]?.headers.get('store')).toBe('de');
  });

  it('ask for a new token shortly before the old one ends', async () => {
    const t = setup({ expiresIn: 600 });
    await t.get();
    t.later(560_000);
    await t.get();
    expect(t.signIns).toHaveLength(1);
    t.later(20_000);
    await t.get();
    expect(t.signIns).toHaveLength(2);
  });

  it('share one sign-in between calls at the same time, and count it', async () => {
    const t = setup();
    await Promise.all([t.get(), t.get(), t.get()]);
    expect(t.signIns).toHaveLength(1);
    await expect(setup().get(undefined, t.ctx(1))).rejects.toThrow(code('SAB_BUDGET_EXHAUSTED'));
  });

  it('replace a token that ended early', async () => {
    const t = setup();
    await t.get();
    t.end();
    expect((await t.get()).status).toBe(200);
    expect(t.signIns).toHaveLength(2);
  });

  it('say so when the store does not know the token, without going round', async () => {
    const t = setup({}, () => [401, { message: 'no' }]);
    await expect(t.get()).rejects.toThrow(code('SAB_UPSTREAM_AUTH'));
    expect(t.signIns).toHaveLength(2);
    expect(t.requests.length).toBeLessThanOrEqual(4);
    // Nor with the next calls.
    const sent = t.requests.length;
    await expect(t.get()).rejects.toThrow(code('SAB_UPSTREAM_AUTH'));
    expect([t.requests.length, t.signIns.length]).toEqual([sent, 2]);
  });

  it('tell a missing permission from a bad token', async () => {
    const t = setup({}, (r) => (r.path.endsWith('/orders') ? [401, { message: 'no' }] : rows(r)));
    await expect(t.get()).rejects.toThrow(code('SAB_UPSTREAM_FORBIDDEN'));
    expect(t.signIns).toHaveLength(1);
  });

  it('explain a wrong organization', async () => {
    const t = setup({ over: { credential: { ...SERVER, orgId: 'OTHER0001@AdobeOrg' } as never } });
    await expect(t.get()).rejects.toThrow(
      expect.objectContaining({ hint: expect.stringMatching(/organization id/) }),
    );
  });
});

describe('the sign-in of Adobe', () => {
  it('sends a refused secret once, and shows nothing of it', async () => {
    const t = setup({
      ims: () =>
        Response.json({ error: 'invalid_client', error_description: CLIENT.secret }, { status: 400 }),
    });
    const errors = [await t.get().catch((e) => e), await t.get().catch((e) => e)];
    for (const e of errors) {
      expect(e).toEqual(code('SAB_UPSTREAM_AUTH'));
      expect(`${e.message} ${e.hint} ${JSON.stringify(e.details ?? '')} ${e.cause}`).not.toContain(
        CLIENT.secret,
      );
    }
    expect(t.signIns).toHaveLength(1);
    expect(t.requests).toHaveLength(0);
  });

  it.each<[string, () => Response, string]>([
    ['a failure', () => new Response('', { status: 503 }), 'SAB_UPSTREAM_UNAVAILABLE'],
    [
      'a redirect',
      () => new Response('', { status: 302, headers: { location: 'https://evil.example' } }),
      '',
    ],
    ['no token', () => Response.json({ access_token: 5 }), 'SAB_UPSTREAM_ERROR'],
    [
      'a token that breaks a header',
      () => Response.json({ access_token: `${'a'.repeat(20)}\nx: y` }),
      'SAB_UPSTREAM_ERROR',
    ],
    ['a web page', () => new Response('<html>'), 'SAB_UPSTREAM_ERROR'],
    [
      'a huge answer',
      () => Response.json({ access_token: 'a'.repeat(20), more: 'x'.repeat(70_000) }),
      'SAB_UPSTREAM_ERROR',
    ],
  ])('is tried again after %s', async (_what, ims, expected) => {
    const t = setup({ ims });
    await expect(t.get()).rejects.toThrow(expected === '' ? /./ : code(expected));
    await expect(t.get()).rejects.toThrow(expected === '' ? /./ : code(expected));
    expect(t.signIns.map((s) => s.url)).toEqual([IMS_TOKEN_URL, IMS_TOKEN_URL]);
    expect(t.requests).toHaveLength(0);
  });

  it.each<[string, () => Response, string]>([
    [
      'a missing API or profile',
      () => Response.json({ error: 'invalid_scope', error_description: 'LEAK' }, { status: 400 }),
      'SAB_UPSTREAM_REJECTED',
    ],
    ['a proxy that blocks', () => new Response('<html>LEAK', { status: 403 }), 'SAB_UPSTREAM_FORBIDDEN'],
    ['too many requests', () => new Response('LEAK', { status: 429 }), 'SAB_UPSTREAM_RATE_LIMITED'],
  ])('waits a minute after %s, and then tries again', async (_what, ims, expected) => {
    let works = false;
    const good = () => Response.json({ access_token: 'token-after-all-is-well', expires_in: 3600 });
    const t = setup({ ims: () => (works ? good() : ims()), tokens: ['token-after-all-is-well'] });
    for (let i = 0; i < 3; i++) {
      const e = await t.get().catch((x) => x);
      expect(e).toEqual(code(expected));
      expect(`${e.message} ${e.hint}`).not.toContain('LEAK');
    }
    expect(t.signIns).toHaveLength(1);
    works = true;
    t.later(60_000);
    expect((await t.get()).status).toBe(200);
  });

  it('remembers a 401 as a refused secret', async () => {
    const t = setup({ ims: () => new Response('', { status: 401 }) });
    await expect(t.get()).rejects.toThrow(code('SAB_UPSTREAM_AUTH'));
    t.later(3_600_000);
    await expect(t.get()).rejects.toThrow(code('SAB_UPSTREAM_AUTH'));
    expect(t.signIns).toHaveLength(1);
  });

  it('does not believe a life longer than a day', async () => {
    const o = { timeoutMs: 1000, now: NOW };
    const of = async (expires_in: unknown) => {
      const fetch = async () => Response.json({ access_token: 'a'.repeat(20), expires_in });
      const r = await signInIms({ clientId: 'c', clientSecret: new Secret('s') }, { ...o, fetch });
      return r.kind === 'token' ? (r.until ?? 0) - NOW / 1000 : undefined;
    };
    expect(await Promise.all([of(600), of(1e12), of(-5), of('x'), of(undefined)])).toEqual([
      600, 86_400, 3_600, 3_600, 3_600,
    ]);
  });

  it('exchanges the code of a person, with the secret in a header only', async () => {
    let sent: RequestInit | undefined;
    const fetch = async (_url: string, init: RequestInit) => {
      sent = init;
      return Response.json({ access_token: 'a'.repeat(20), refresh_token: 'never kept', expires_in: 60 });
    };
    const client = { clientId: 'client-id', clientSecret: new Secret('top-secret') };
    const r = await exchangeImsCode(client, 'the-code', { fetch, timeoutMs: 1000, now: NOW });
    expect(Object.keys(r).sort()).toEqual(['kind', 'token', 'until']);
    expect(sent?.body).toBe('grant_type=authorization_code&code=the-code');
    expect(new Headers(sent?.headers).get('authorization')).toBe(`Basic ${btoa('client-id:top-secret')}`);
    const url = new URL(imsAuthorizeUrl('client-id', 'https://bridge.example.com/cb', 's t'));
    expect(url.host).toBe('ims-na1.adobelogin.com');
    expect(url.searchParams.get('redirect_uri')).toBe('https://bridge.example.com/cb');
    expect(url.searchParams.get('scope')).not.toContain('offline_access');
  });
});

describe('a person with an Adobe ID', () => {
  it('uses their token until it ends, and then signs in again', async () => {
    const t = setup({ over: { credential: PERSON, personal: true }, tokens: ['token-of-a-person'] });
    expect((await t.get()).status).toBe(200);
    t.later(3_590_000);
    await expect(t.get()).rejects.toThrow(code('SAB_SIGN_IN_REQUIRED'));
    expect(t.signIns).toHaveLength(0);
  });

  it('is asked to sign in when the store ends the token', async () => {
    const t = setup({ over: { credential: PERSON, personal: true } });
    await expect(t.get()).rejects.toThrow(code('SAB_SIGN_IN_REQUIRED'));
    const before = t.requests.length;
    await expect(t.get()).rejects.toThrow(code('SAB_SIGN_IN_REQUIRED'));
    expect(t.requests).toHaveLength(before);
  });

  it('never goes on with the end of an older token', async () => {
    // The state of a sign-in is kept while the person signs in again.
    const state = new SignInState();
    const of = (token: string, until: number) =>
      setup({
        over: { credential: { ...PERSON, token: new Secret(token), until } as never, personal: true },
        tokens: [token],
        session: { signIn: state },
      });
    await of('first-token-of-a-person', NOW / 1000 + 60).get();
    const second = of('second-token-of-a-person', NOW / 1000 + 7200);
    second.later(120_000);
    expect((await second.get()).status).toBe(200);
  });
});

describe('what is known about the store', () => {
  it('is its modules, and nothing else is asked', async () => {
    const t = setup();
    const p = await readProfile(t.session, t.ctx(), undefined, true);
    expect(p).toMatchObject({
      product: 'Adobe Commerce as a Cloud Service',
      modules: ['Magento_Sales', 'Magento_Store'],
      problems: {},
    });
    expect(p.reads).toBeUndefined();
    expect(p.graphql).toBeUndefined();
    expect(t.requests.map((r) => new URL(r.url).pathname)).toEqual(['/AbCdEf123456/V1/modules']);
  });

  it('does not offer CMS, and suggests the packs that work', async () => {
    const t = setup({ over: { packs: ['orders', 'content'] } });
    const { connection } = t.session;
    const profile = await readProfile(t.session, t.ctx(), undefined, true);
    const toolset = new Toolset({
      registry: builtInRegistry(),
      stores: { connections: [connection], defaultName: 'fake', session: () => t.session },
      maxCost: 20,
      profiles: { get: () => profile, touch: () => undefined } as never,
    });
    expect(toolset.unavailable(connection).sort()).toEqual(['get_content', 'search_content']);
    const off = toolset.packsOff(connection).map((p) => p.id);
    expect(off).toContain('returns');
    expect(off).not.toContain('content');
  });

  it('sends nothing for an operation of another platform', async () => {
    const t = setup();
    const op = defineOperation('x', { rest: 'GET /V1/orders' }, ['self-managed']);
    await expect(runOperation(t.ctx(), t.session, op, { fields: ['entity_id'] })).rejects.toThrow(
      code('SAB_NOT_SUPPORTED'),
    );
    expect(t.requests).toHaveLength(0);
  });
});

describe('every built-in tool', () => {
  const CALLS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['whoami', {}],
    ['list_stores', {}],
    ['search_products', { name: 'm' }],
    ['get_product', { sku: 'MUG-1' }],
    ['list_categories', {}],
    ['get_attribute', { code: 'color' }],
    ['search_orders', { store_view: 'default' }],
    ['get_order', { order_id: 1, store_view: 'default' }],
    ['list_order_documents', { order_number: '000000002', store_view: 'default' }],
    ['get_stock', { sku: 'MUG-1' }],
    ['diagnose_product', { sku: 'MUG-1', store_view: 'default' }],
    ['diagnose_order', { order_id: 1, store_view: 'default' }],
    ...PACK_FIXTURES.flatMap((p) => p.calls),
  ];

  it.each(CALLS)('%s', async (name, args) => {
    const t = await connectShop({ saas: true });
    const r = await t.call(name, args);
    if (name.endsWith('_content')) {
      expect(r.text).toContain('SAB_NOT_SUPPORTED');
      expect(r.requests).toHaveLength(0);
      return;
    }
    expect(r.isError, r.text).toBe(false);
    expect(r.requests.every((q) => q.url.startsWith(`${SAAS_URL}/V1/`))).toBe(true);
    // The same questions in the same store views as on a self-managed store, except GraphQL.
    const other = await (await connectShop()).call(name, args);
    const asked = other.requests.filter((q) => q.path !== '/graphql');
    // Some are sent at the same time, in any order.
    expect(r.requests.map((q) => `${q.path.split('/V1/')[1]} ${q.headers.get('store')}`).sort()).toEqual(
      asked
        .map((q) => `${q.path.split('/V1/')[1]} ${/^\/rest\/(?!V1\/)(\w+)\//.exec(q.path)?.[1] ?? null}`)
        .sort(),
    );
    if (name === 'whoami') expect(r.text).toContain('experimental');
  });

  it('leaves the storefront open instead of guessing', async () => {
    const r = await (await connectShop({ saas: true })).call('diagnose_product', { sku: 'MUG-1' });
    expect(r.structured['checks']).toContainEqual(
      expect.objectContaining({ check: 'storefront', result: 'unknown' }),
    );
    expect(r.text).not.toContain('reindex');
  });
});

describe('extensions', () => {
  const manifest = (platforms: string) => `apiVersion: storeadmin-bridge/v1
id: acme-app
version: 1.0.0
title: Acme app (unofficial)
${platforms}
operations:
  things: { rest: GET /V1/acme/things }
tools:
  list_things:
    title: List things
    description: Lists the things of the Acme app, for tests. Not paged.
    operation: things
    fields: [id]
    storeScope: hidden
`;

  it('are for self-managed stores unless they say otherwise, with the same digest as before', async () => {
    const plain = (await parseExtension(manifest(''))).extension;
    expect(plain?.manifest.platforms).toBeUndefined();
    const both = await parseExtension(manifest('platforms: [self-managed, saas]'));
    expect(both.errors).toEqual([]);
    expect(both.extension?.digest).not.toBe(plain?.digest);
    for (const bad of ['platforms: []', 'platforms: [cloud]', 'platforms: [saas, saas]'])
      expect((await parseExtension(manifest(bad))).errors).not.toEqual([]);
  });

  it('can be tested without a store', async () => {
    const { extension } = await parseExtension(manifest('platforms: [saas]'));
    const cases = `
cases:
  - name: shows them
    tool: list_things
    answers: { things: [{ id: 7 }] }
    expect: { rows: 1 }
`;
    const report = await runFixtures(extension as never, cases);
    expect(report).toMatchObject({ errors: [], cases: [{ failures: [] }] });
  });

  it.each([
    '/V1/oauth2ac/clients',
    '/V1/system/config',
    '/V1/system/config/web',
    '/V1/webhooks/list',
    '/V1/oope_payment_method',
  ])('may not read %s', (path) => {
    expect(() => defineOperation('x', { rest: `GET ${path}` })).toThrow(/not allowed/);
  });
});
