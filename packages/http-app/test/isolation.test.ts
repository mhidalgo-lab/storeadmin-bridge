// SPDX-License-Identifier: Apache-2.0
// What only a server for several projects can get wrong (ADR-0016, ADR-0017): caches, sign-ins and limits that everybody
// shares, between two projects on two stores and between people of one project. The tools themselves are tested in core.
import type { Client } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import type { FakeRequest, Handler } from '../../core/test/harness/fake-store.ts';
import { OUTSIDE, type Shop, shopData, shopHandler, twoSites } from '../../core/test/harness/shop.ts';
import { call, type Person, type TestApp, testApp } from './helpers.ts';
import { grant as approveApp, connectApp, exchange, scene } from './oauth-harness.ts';
import { BEN } from './panel-harness.ts';

let t: TestApp;
afterEach(() => t.close());

const OTHER_URL = 'https://other-store.example.com';
/** Everything of the second project carries this. */
const THEIRS = /zzother|other-store|lagoon/i;
const BASE = { websites: ['base'], storeViews: [] };
const LOGIN = '/rest/V1/integration/admin/token';

const CALLS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ['whoami', {}],
  ['whoami', { connection: 'lagoon' }],
  ['list_stores', {}],
  ['search_products', {}],
  ['get_product', { sku: 'MUG-1' }],
  ['get_product', { sku: 'ZZOTHER-1' }],
  ['list_categories', {}],
  ['get_attribute', { code: 'color' }],
  ['search_orders', {}],
  ['get_order', { order_id: 1 }],
  ['list_order_documents', { order_id: 2 }],
  ['get_stock', { sku: 'MUG-1' }],
  ['diagnose_product', { sku: 'MUG-1' }],
  ['diagnose_order', { order_id: 1 }],
  ['get_order', { order_id: 1, connection: 'lagoon' }],
];

async function say(client: Client, name: string, args: Record<string, unknown> = {}) {
  const got = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
    structuredContent?: unknown;
  };
  const text = (got.content[0]?.text ?? '') + JSON.stringify(got.structuredContent ?? {});
  return { text, failed: got.isError === true };
}

const byHost =
  (theirs: Shop): Handler =>
  (r) =>
    new URL(r.url).origin === OTHER_URL ? shopHandler(theirs)(r) : undefined;

describe('two projects', () => {
  it('see nothing of each other in any answer or error, in either order', async () => {
    t = await testApp({ handler: byHost(shopData((text) => `ZZOTHER ${text}`)) });
    const storeId = await t.addStore('zzother-store', OTHER_URL);
    const lagoon = await t.addWorkspace('lagoon', { name: 'ZZOTHER project', storeId });
    await t.enableExtension(
      lagoon.id,
      await t.addExtension(CLAIMS.replaceAll('acme-warranty', 'zzother-claims')),
    );
    const theirs = await t.person(lagoon, { extensions: ['zzother-claims'] });
    const ours = await t.person('harbor');
    const them = await t.connect('lagoon', theirs.token);
    const us = await t.connect('harbor', ours.token);
    // The other project fills the caches first, and again between our calls.
    for (const [name, args] of CALLS) {
      await say(them, name, args);
      const r = await say(us, name, args);
      if (!('connection' in args) && args['sku'] !== 'ZZOTHER-1') expect(r.failed, r.text).toBe(false);
      // An argument of the caller may be repeated to them.
      const asked = Object.values(args).map(String);
      const rest = asked.reduce((text, a) => text.replaceAll(a, ''), r.text);
      expect(rest, `${name} ${JSON.stringify(args)}`).not.toMatch(THEIRS);
    }
    expect((await say(them, 'search_products')).text).toMatch(/ZZOTHER/);
    const listed = JSON.stringify(await us.listTools());
    expect(listed).not.toMatch(/zzother/i);
    expect(JSON.stringify(await them.listTools())).toMatch(/zzother/);
  });

  it('answers a foreign, an unknown and a malformed project alike', async () => {
    t = await testApp();
    const p = await t.person('harbor');
    await t.person('lagoon');
    const answers = await Promise.all(
      ['lagoon', 'no-such', 'No_Such'].map(async (slug) => {
        const res = await t.post(slug, p.token, call('whoami'));
        return [res.status, await res.text()];
      }),
    );
    expect(answers[0]?.[0]).toBe(401);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect(t.requests).toEqual([]);
  });

  it('do not share a store limit, a slot or a pause, even with the same names in the store', async () => {
    t = await testApp({
      handler: (r) =>
        new URL(r.url).origin === OTHER_URL && r.path.endsWith('/orders')
          ? [429, { message: 'wait' }, { 'retry-after': '60' }]
          : undefined,
    });
    const storeId = await t.addStore('second', OTHER_URL);
    const theirs = await t.person(await t.addWorkspace('lagoon', { storeId }));
    const ours = await t.person('harbor');
    expect((await say(await t.connect('lagoon', theirs.token), 'search_orders')).failed).toBe(true);
    expect((await say(await t.connect('harbor', ours.token), 'search_orders')).failed).toBe(false);
  });
});

describe('people of one project', () => {
  const project = async (handler?: Handler) => {
    t = await testApp({ shop: twoSites(), ...(handler === undefined ? {} : { handler }) });
    const w = await t.addWorkspace('harbor');
    await t.enableExtension(w.id, await t.addExtension(CLAIMS));
    return w;
  };

  it('keep their own store limit, whoever filled the caches', async () => {
    const w = await project();
    const all = await t.person(w);
    const limited = await t.person(w, { storeLimit: BASE });
    const other = await t.person(w, { storeLimit: { websites: ['qxz_site'], storeViews: [] } });
    const [a, b, c] = await Promise.all([all, limited, other].map((p) => t.connect('harbor', p.token)));
    for (const [name, args] of CALLS.filter(([, args]) => !('connection' in args))) {
      await Promise.all([say(a as Client, name, args), say(c as Client, name, args)]);
      expect((await say(b as Client, name, args)).text, name).not.toMatch(OUTSIDE);
    }
    expect((await say(a as Client, 'search_orders')).text).toMatch(/900009601/);
    expect((await say(c as Client, 'search_orders')).text).toMatch(/900009601/);
    expect((await say(b as Client, 'search_orders')).text).toMatch(/000000002/);
    expect((await say(c as Client, 'search_orders')).text).not.toMatch(/000000002/);
  });

  it('see no pack, extension or customer data that only the other one has', async () => {
    const w = await project();
    const full = await t.person(w, { extensions: ['acme-warranty'] });
    const small = await t.person(w, { packs: ['catalog'] });
    await say(await t.connect('harbor', full.token), 'whoami');
    const client = await t.connect('harbor', small.token);
    const names = (await client.listTools()).tools.map((x) => x.name);
    expect(names).not.toContain('search_orders');
    expect(names.join()).not.toMatch(/acme/);
    expect((await say(client, 'whoami')).text).not.toMatch(/acme|search_orders/);
  });

  it('read the store structure once for everybody', async () => {
    const w = await project();
    const people = [await t.person(w, { storeLimit: BASE }), await t.person(w, { storeLimit: BASE })];
    for (const p of people) await say(await t.connect('harbor', p.token), 'search_orders');
    expect(t.requests.filter((r) => r.path.endsWith('/store/websites'))).toHaveLength(1);
  });

  it('lose access with the next request', async () => {
    const w = await project();
    const p = await t.person(w);
    expect((await t.post('harbor', p.token, call('whoami'))).status).toBe(200);
    await t.storage.tokens.revoke(p.tokenId, t.deps.clock.now());
    expect((await t.post('harbor', p.token, call('whoami'))).status).toBe(401);
  });
});

describe('one credential for everybody', () => {
  const admin = async (login: Handler) => {
    t = await testApp({ handler: (r) => (r.path === LOGIN ? login(r) : undefined) });
    const storeId = await t.addStore();
    const credentialId = await t.addCredential(storeId, { kind: 'admin', password: 'a-password' }, 'bot');
    return t.addWorkspace('harbor', { storeId, credentialId });
  };
  const logins = () => t.requests.filter((r) => r.path === LOGIN).length;

  it('signs in once', async () => {
    const w = await admin(() => [200, 'a-token-of-the-test']);
    const people: Person[] = [await t.person(w), await t.person(w)];
    for (const p of people) await say(await t.connect('harbor', p.token), 'search_orders');
    expect(logins()).toBe(1);
  });

  it('never repeats a refused password, which would lock the account', async () => {
    const w = await admin(() => [401, { message: 'The account sign-in was incorrect.' }]);
    for (const p of [await t.person(w), await t.person(w)]) {
      const client = await t.connect('harbor', p.token);
      for (let i = 0; i < 3; i++) expect((await say(client, 'search_orders')).failed).toBe(true);
    }
    expect(logins()).toBe(1);
  });

  it('pauses everybody when the store asks for it', async () => {
    let paused = true;
    const asked: FakeRequest[] = [];
    t = await testApp({
      handler: (r) => {
        if (!r.path.endsWith('/orders')) return undefined;
        asked.push(r);
        return paused ? [429, { message: 'wait' }, { 'retry-after': '60' }] : undefined;
      },
    });
    const w = await t.addWorkspace('harbor');
    const [p, q] = [await t.person(w), await t.person(w)];
    await say(await t.connect('harbor', p.token), 'search_orders');
    const before = asked.length;
    paused = false;
    const held = await say(await t.connect('harbor', q.token), 'search_orders');
    expect(held.text).toMatch(/SAB_RATE_LIMITED/);
    expect(asked).toHaveLength(before);
    t.advance(61_000);
    expect((await say(await t.connect('harbor', q.token), 'search_orders')).failed).toBe(false);
  });

  it('sends nothing when the shared limits cannot be checked', async () => {
    t = await testApp();
    const p = await t.person('harbor');
    const client = await t.connect('harbor', p.token);
    await say(client, 'whoami');
    Object.assign(t.storage.limits, { take: () => Promise.reject(new Error('gone')) });
    const before = t.requests.filter((r) => r.path.endsWith('/orders')).length;
    expect((await say(client, 'search_orders')).text).toMatch(/SAB_RATE_LIMITED/);
    expect(t.requests.filter((r) => r.path.endsWith('/orders'))).toHaveLength(before);
  });
});

describe('one busy person', () => {
  it('leaves a slot for the others and gets all their own answers', async () => {
    const waiting: Array<() => void> = [];
    let open = false;
    let most = 0;
    let running = 0;
    const slow = shopHandler(shopData());
    t = await testApp({
      deps: {
        fetch: async (url, init) => {
          const u = new URL(url);
          const got = slow({
            url,
            method: init.method ?? 'GET',
            path: u.pathname,
            query: u.searchParams,
            headers: new Headers(init.headers),
            body: undefined,
          }) ?? [200, ['Magento_Store']];
          if (u.pathname.endsWith('/orders')) {
            most = Math.max(most, ++running);
            if (!open) await new Promise<void>((go) => waiting.push(go));
            running--;
          }
          return new Response(JSON.stringify(got[1]), { status: got[0] });
        },
      },
    });
    const w = await t.addWorkspace('harbor');
    const [busy, other] = [await t.person(w), await t.person(w)];
    const b = await t.connect('harbor', busy.token);
    const many = Array.from({ length: 6 }, () => say(b, 'search_orders'));
    while (waiting.length < 2) await new Promise((r) => setTimeout(r, 5));
    const theirs = say(await t.connect('harbor', other.token), 'search_orders');
    while (waiting.length < 3) await new Promise((r) => setTimeout(r, 5));
    expect(most).toBe(3);
    open = true;
    for (const go of waiting) go();
    expect((await theirs).failed).toBe(false);
    for (const r of await Promise.all(many)) expect(r.failed, r.text).toBe(false);
    expect(most).toBe(3);
  }, 5_000);
});

describe('apps of different people', () => {
  const PERSONAL_LOGIN = '/rest/V1/integration/admin/token';
  const part = (v: unknown) => btoa(JSON.stringify(v)).replaceAll('=', '');

  /** A sign-in at the store answers a token that names who signed in. */
  const named: Handler = (r) =>
    r.path === PERSONAL_LOGIN
      ? [
          200,
          `${part({ alg: 'HS256' })}.${part({
            exp: Math.floor(Date.now() / 1000) + 3600,
            who: (r.body as { username: string }).username,
          })}.c2ln`,
        ]
      : undefined;

  it('opens a personal workspace with the login of the person who approved, and no other', async () => {
    const s = await scene({ handler: named });
    t = s.p;
    const workspace = await s.p.addWorkspace('own', { mode: 'personal' });
    const ben = await s.p.user(BEN.email, 'member', BEN.name);
    const benBrowser = s.p.client();
    await benBrowser.signIn('oidc', BEN);
    for (const [browser, userId, username] of [
      [s.ada, s.userId, 'ada-store'],
      [benBrowser, ben.id, 'ben-store'],
    ] as const) {
      await s.p.addGrant(workspace.id, userId);
      await browser.get('/account/workspaces/own/login');
      const saved = await browser.submit('/account/workspaces/own/login', {
        authKind: 'login',
        username,
        password: 'an invented password',
      });
      expect(saved.status).toBe(303);
    }
    const resource = 'https://bridge.example.com/w/own/mcp';
    for (const [browser, username] of [
      [s.ada, 'ada-store'],
      [benBrowser, 'ben-store'],
    ] as const) {
      const got = await exchange(s.p, await approveApp(browser, { params: { resource } }));
      s.p.requests.length = 0;
      const client = await s.p.connect('own', got.json.access_token);
      expect((await say(client, 'search_orders')).failed).toBe(false);
      const who = s.p.requests
        .map((r) => r.headers.get('authorization')?.split('.')[1])
        .filter((x) => x !== undefined)
        .map((x) => JSON.parse(atob(x)).who);
      expect(new Set(who)).toEqual(new Set([username]));
    }
  });

  it('keeps the connection of one person from another, and from another workspace', async () => {
    const s = await scene();
    t = s.p;
    const mine = await connectApp(s);
    const ben = await s.p.user(BEN.email, 'member', BEN.name);
    await s.p.addGrant(s.workspace.id, ben.id);
    const benBrowser = s.p.client();
    await benBrowser.signIn('oidc', BEN);
    const theirs = await exchange(s.p, await approveApp(benBrowser));
    const lagoon = await s.p.addWorkspace('lagoon');
    await s.p.addGrant(lagoon.id, s.userId);
    expect((await s.p.post('lagoon', mine.access, call('whoami'))).status).toBe(401);

    const devices = (await s.p.storage.tokens.list({ limit: 50 })).items.filter((x) => x.oauthClientId);
    const bens = devices.find((d) => d.userId === ben.id);
    expect(devices).toHaveLength(2);
    // Ada cannot end Ben's connection, and disabling Ada leaves his.
    await s.ada.get('/account');
    const forged = await s.ada.submit(`/account/devices/${bens?.id}/revoke`, { confirm: 'yes' });
    expect(forged.status).toBe(404);
    expect((await s.p.post(s.workspace.slug, theirs.json.access_token, call('whoami'))).status).toBe(200);
    await s.p.storage.users.update(s.userId, { disabledAt: 1 });
    expect((await s.p.post(s.workspace.slug, mine.access, call('whoami'))).status).toBe(401);
    expect((await s.p.post(s.workspace.slug, theirs.json.access_token, call('whoami'))).status).toBe(200);
  });

  it('gives no customer data that the person did not tick', async () => {
    const s = await scene();
    t = s.p;
    const workspace = await s.p.addWorkspace('lagoon', { customerData: true });
    await s.p.addGrant(workspace.id, s.userId, { customerData: true });
    const resource = 'https://bridge.example.com/w/lagoon/mcp';
    const ask = async (extra: Record<string, string>) => {
      const g = await approveApp(s.ada, { params: { resource }, extra });
      const token = (await exchange(s.p, g)).json.access_token;
      return (await say(await s.p.connect('lagoon', token), 'get_order', { order_id: 1 })).text;
    };
    const ticked = await ask({ customerData: 'true' });
    const plain = await ask({});
    expect(plain).not.toContain('@example.');
    expect(ticked).not.toBe(plain);
    expect(ticked).toContain('@example.');
  });
});
