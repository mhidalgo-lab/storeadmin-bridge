// SPDX-License-Identifier: Apache-2.0
// The query cache (ADR-0025): what may be cached, who may read it, what never comes from it, and how much it holds.
import { describe, expect, it } from 'vitest';
import { storeViews } from '../src/commerce/store-limit.ts';
import {
  builtInRegistry,
  type Connection,
  createBudget,
  createCacheUse,
  DEFAULT_LIMITS,
  defineOperation,
  type OperationInput,
  parseManifest,
  QueryCache,
  runOperation,
  Secret,
  type SharedCacheTier,
} from '../src/index.ts';
import { categories } from '../src/tools/catalog.ts';
import { configs } from '../src/tools/stores.ts';
import { type FakeReply, fakeStore } from './harness/fake-store.ts';
import { testContext } from './harness/index.ts';
import { connectShop, shopData, shopHandler, twoSites } from './harness/shop.ts';
import { writeSetup } from './harness/writes.ts';

const clockAt = () => {
  let t = 1_800_000_000_000;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
};

const VIEWS = [{ id: 1, code: 'default' }];
const oauth = (secret: string) => ({
  kind: 'oauth' as const,
  consumerKey: new Secret('k'),
  consumerSecret: new Secret(secret),
  accessToken: new Secret('t'),
  accessTokenSecret: new Secret('u'),
});

function memoryTier(calls = 10) {
  const store = new Map<string, string>();
  const used = { get: 0, put: 0 };
  const tier: SharedCacheTier = {
    maxCallsPerToolCall: calls,
    async get(k) {
      used.get += 1;
      return store.get(k);
    },
    async put(k, v) {
      used.put += 1;
      store.set(k, v);
    },
  };
  return { store, used, tier };
}

/** A process with the cache on. `read` is one tool call of one connection that reads one operation. */
function host(options: { shared?: SharedCacheTier; cache?: QueryCache } = {}) {
  const clock = clockAt();
  const cache =
    options.cache ??
    new QueryCache({ clock, ...(options.shared === undefined ? {} : { shared: options.shared }) });
  let answer: () => FakeReply = () => [200, VIEWS];
  const read = async (
    over: Partial<Connection> = {},
    op = storeViews,
    input: Partial<OperationInput> = {},
  ) => {
    const { session, requests } = fakeStore(() => answer(), { credential: oauth('s'), ...over });
    const use = createCacheUse();
    const ctx = testContext({
      clock,
      queryCache: cache,
      cacheUse: use,
      budget: createBudget(DEFAULT_LIMITS.callBudget),
    });
    const result = await runOperation(ctx, session, op, { fields: ['id', 'code'], ...input });
    return { result, requests: requests.length, use, ctx };
  };
  return {
    clock,
    cache,
    read,
    answers: (next: () => FakeReply) => {
      answer = next;
    },
  };
}

describe('what may be cached', () => {
  it('is exactly the declared reads of the store structure, the catalogue model and labels', async () => {
    // Every operation a file of the tools exports, and those of the store limit.
    const names = [
      'b2b',
      'catalog',
      'catalog-writes',
      'content',
      'content-writes',
      'customers',
      'diagnostics',
    ];
    const more = [
      'inventory',
      'order-writes',
      'orders',
      'promotion-writes',
      'promotions',
      'reports',
      'returns',
    ];
    const modules = await Promise.all([
      import('../src/commerce/store-limit.ts'),
      ...[...names, ...more, 'stock', 'stores', 'whoami'].map((n) => import(`../src/tools/${n}.ts`)),
    ]);
    const cached = new Set<string>();
    for (const value of modules.flatMap((m) => Object.values(m as Record<string, unknown>))) {
      const op = value as { id?: unknown; cache?: unknown } | null;
      if (typeof op?.id === 'string' && op.cache !== undefined) cached.add(op.id);
    }
    expect([...cached].sort()).toEqual(
      [
        'catalog.attribute',
        'catalog.categories',
        'customer.groups',
        'inventory.sources',
        'inventory.stock_sources',
        'inventory.stocks',
        'returns.attributes',
        'store.configs',
        'store.groups',
        'store.views',
        'store.websites',
      ].sort(),
    );
    expect(configs.cache?.ttlMs).toBe(300_000);
  });

  it('refuses a declaration on a query or for too long, and no manifest can make one', () => {
    const query = {
      graphql: 'query { a { b } }',
      answer: { rows: 'data.a' },
    };
    expect(() => defineOperation('x.y', query, undefined, { ttlMs: 1_000 })).toThrow(/REST read/);
    expect(() => defineOperation('x.y', { rest: 'GET /V1/a' }, undefined, { ttlMs: 11 * 60_000 })).toThrow(
      /10 minutes/,
    );
    const manifest = {
      manifest: 1,
      id: 'acme-x',
      version: '1.0.0',
      title: 'X',
      description: 'An invented extension.',
      operations: { list: { rest: 'GET /V1/acme/x', cache: { ttlMs: 1_000 } } },
      tools: {},
    };
    expect(parseManifest(manifest).errors.join()).toMatch(/operations\.list.*cache/);
  });
});

describe('a hit', () => {
  it('makes no request, spends no budget and passes neither the limiter nor the gate', async () => {
    const h = host();
    const first = await h.read();
    expect(first.requests).toBe(1);
    const { session, requests } = fakeStore(() => [500, {}], { credential: oauth('s') });
    const use = createCacheUse();
    const ctx = testContext({
      clock: h.clock,
      queryCache: h.cache,
      cacheUse: use,
      budget: createBudget(0),
      gate: {
        enter: () => {
          throw new Error('gate used');
        },
      },
    });
    h.clock.advance(42_000);
    const second = await runOperation(ctx, session, storeViews, { fields: ['id', 'code'] });
    expect(second).toEqual(first.result);
    expect(requests).toHaveLength(0);
    expect(use.hits).toBe(1);
  });

  it('is the same answer only for the same credential, address and request', async () => {
    const h = host();
    await h.read();
    for (const over of [
      { credential: oauth('rotated') },
      { url: 'https://other.example.com' },
      { storeView: 'fr' },
      { key: 'another' },
    ])
      expect((await h.read(over)).requests, JSON.stringify(Object.keys(over))).toBe(1);
    expect((await h.read({}, storeViews, { fields: ['id'] })).requests).toBe(1);
    expect((await h.read({}, storeViews, { storeView: 'de' })).requests).toBe(1);
    expect((await h.read()).requests).toBe(0);
  });

  it('is a copy of its own', async () => {
    const h = host();
    const a = await h.read();
    if (a.result.kind === 'list') (a.result.rows[0] as Record<string, unknown>)['code'] = 'changed';
    const b = await h.read();
    expect(b.result.kind === 'list' && b.result.rows[0]?.['code']).toBe('default');
  });

  it('ends with its lifetime', async () => {
    const h = host();
    await h.read();
    h.clock.advance(299_000);
    expect((await h.read()).requests).toBe(0);
    h.clock.advance(2_000);
    expect((await h.read()).requests).toBe(1);
  });

  it('never comes from an error, an empty list or an unexpected answer', async () => {
    const h = host();
    for (const reply of [
      [500, { message: 'x' }],
      [200, []],
      [200, 'nonsense'],
    ] as FakeReply[]) {
      h.answers(() => reply);
      await h.read().catch(() => undefined);
      expect(h.cache.size, JSON.stringify(reply)).toBe(0);
    }
  });

  it('is not used without a tool call, without a credential or for another operation', async () => {
    const h = host();
    await h.read();
    const { session, requests } = fakeStore(() => [200, VIEWS], { credential: oauth('s') });
    await runOperation(testContext({ clock: h.clock, queryCache: h.cache }), session, storeViews, {
      fields: ['id', 'code'],
    });
    expect(requests).toHaveLength(1);
    const { cache: _, ...plain } = storeViews;
    expect((await h.read({}, plain)).requests).toBe(1);
    expect((await h.read({}, plain)).requests).toBe(1);
  });
});

describe('losing access', () => {
  it.each([
    ['a write or a 401 of the whole credential', (c: QueryCache) => c.revoke('fake')],
    ['a 403 of the operation', (c: QueryCache) => c.revoke('fake', storeViews.id)],
  ])('is not undone by a read that was under way: %s', async (_, revoke) => {
    const shared = memoryTier();
    const h = host({ shared: shared.tier });
    h.answers(() => {
      revoke(h.cache);
      return [200, VIEWS];
    });
    await h.read();
    expect(h.cache.size).toBe(0);
    expect(shared.store.size).toBe(0);
    h.answers(() => [200, VIEWS]);
    h.clock.advance(1);
    expect((await h.read()).requests).toBe(1);
    expect((await h.read()).requests).toBe(0);
  });

  it('happens also where the refusal is learnt without an operation', async () => {
    const h = host();
    await h.read();
    await h.read({ key: 'else' });
    // As the store profile, whoami or a connection test ask: the session alone.
    const { session } = fakeStore(
      () => [401, { message: 'no' }],
      { credential: oauth('s') },
      {
        queryCache: h.cache,
      },
    );
    const ctx = testContext({ clock: h.clock, budget: createBudget(5) });
    await expect(session.get({ path: '/V1/modules' }, ctx)).rejects.toThrow();
    h.clock.advance(1);
    expect((await h.read()).requests).toBe(1);
    expect((await h.read({ key: 'else' })).requests).toBe(0);
  });

  const refusal = async (status: number) => {
    const h = host();
    await h.read();
    await h.read({}, configs);
    await h.read({ key: 'else' });
    h.answers(() => [status, { message: 'no' }]);
    // The bearer probe of a 401 answers the same, so the credential is taken as refused.
    await expect(h.read({}, categories, { fields: ['id'] })).rejects.toThrow();
    h.answers(() => [200, VIEWS]);
    return h;
  };

  it('drops everything of the credential on a 401, and nothing of another', async () => {
    const h = await refusal(401);
    expect((await h.read()).requests).toBe(1);
    expect((await h.read({}, configs)).requests).toBe(1);
    expect((await h.read({ key: 'else' })).requests).toBe(0);
  });

  it('drops the answers of that operation on a 403', async () => {
    const h = host();
    await h.read();
    await h.read({}, configs);
    h.answers(() => [403, { message: 'no' }]);
    await expect(h.read({}, configs, { fields: ['code'] })).rejects.toThrow();
    h.answers(() => [200, VIEWS]);
    expect((await h.read()).requests).toBe(0);
    expect((await h.read({}, configs)).requests).toBe(1);
  });
});

describe('the shared tier', () => {
  it('is filled by a tool that reads several things at once and has two calls, as on Free', async () => {
    const shared = memoryTier(2);
    const clock = { now: () => Date.parse('2026-06-01T12:00:00Z') };
    const isolate = () =>
      connectShop({ context: { queryCache: new QueryCache({ clock, shared: shared.tier }) } });
    await (await isolate()).call('list_stores');
    expect(shared.used).toEqual({ get: 1, put: 1 });
    expect(shared.store.size).toBe(1);
    // Which of its three reads gets the two calls depends on which digest is ready first. An isolate that finds nothing
    // stores one more of them, so the fourth finds one in any order.
    const answers: string[] = [];
    for (let n = 0; n < 3; n++) answers.push((await (await isolate()).call('list_stores')).text);
    expect(answers.join('\n')).toContain('kept since');
  });

  it('never gets what an admin user was answered', async () => {
    const shared = memoryTier();
    const h = host({ shared: shared.tier });
    const admin = {
      credential: { kind: 'admin' as const, username: 'jane', token: new Secret('t'.repeat(32)) },
    };
    await h.read(admin);
    expect(shared.used).toEqual({ get: 0, put: 0 });
    expect((await h.read(admin)).requests).toBe(0);
  });

  it('carries an answer to another process, until it is revoked there', async () => {
    const shared = memoryTier();
    const a = host({ shared: shared.tier });
    await a.read();
    const b = host({ shared: shared.tier });
    expect((await b.read()).requests).toBe(0);
    for (const key of shared.store.keys()) expect(key).toMatch(/^[0-9a-f]{64}$/);
    const c = host({ shared: shared.tier });
    c.cache.revoke('fake');
    expect((await c.read()).requests).toBe(1);
  });

  it('never gets what a personal login was answered', async () => {
    const shared = memoryTier();
    const h = host({ shared: shared.tier });
    await h.read({ personal: true });
    expect(shared.used).toEqual({ get: 0, put: 0 });
    expect((await h.read({ personal: true })).requests).toBe(0);
  });

  it('keeps to the calls it was given, and failures do not matter', async () => {
    const shared = memoryTier(1);
    const h = host({ shared: shared.tier });
    await h.read();
    // With one call there is no read, which would leave none to store with.
    expect(shared.used).toEqual({ get: 0, put: 1 });
    const broken: SharedCacheTier = {
      maxCallsPerToolCall: 10,
      get: async () => {
        throw new Error('down');
      },
      put: async () => {
        throw new Error('down');
      },
    };
    expect((await host({ shared: broken }).read()).requests).toBe(1);
  });

  it('refuses entries that are damaged or older than the lifetime of this build', async () => {
    const shared = memoryTier();
    const a = host({ shared: shared.tier });
    await a.read();
    const [key, value] = [...shared.store][0] as [string, string];
    for (const bad of [
      'nonsense',
      value.replace(/^\d+ \d+/, '1 99999999999999'),
      value.replace(/^\d+ \d+\n/, ''),
    ]) {
      shared.store.set(key, bad);
      expect((await host({ shared: shared.tier }).read()).requests, bad.slice(0, 40)).toBe(1);
    }
  });
});

describe('bounds', () => {
  it('holds so many entries and bytes, and no entry over its cap', async () => {
    const clock = clockAt();
    const cache = new QueryCache({ clock, maxEntries: 2, maxBytes: 100, maxEntryBytes: 60 });
    const use = createCacheUse();
    const key = (n: number) => ({ connection: 'c', operation: 'o', digest: String(n) });
    const policy = { ttlMs: 1_000 };
    await cache.set(key(0), 'x'.repeat(61), policy, use, false);
    expect(cache.size).toBe(0);
    for (const n of [1, 2, 3]) await cache.set(key(n), 'x'.repeat(40), policy, use, false);
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(80);
    expect(await cache.get(key(1), policy, use, false)).toBeUndefined();
  });
});

describe('through the tools', () => {
  const on = () => ({
    queryCache: new QueryCache({ clock: { now: () => Date.parse('2026-06-01T12:00:00Z') } }),
  });

  it('says in the result that part of it was kept', async () => {
    const t = await connectShop({ context: on() });
    const first = await t.call('list_categories');
    expect(first.requests).toHaveLength(1);
    expect(first.text).not.toContain('kept since');
    const second = await t.call('list_categories');
    expect(second.requests).toHaveLength(0);
    expect(second.text).toContain('read 0 s ago and kept since');
    expect(second.structured['items']).toEqual(first.structured['items']);
  });

  it('never keeps orders, customers or products', async () => {
    const t = await connectShop({ context: on(), connection: { customerData: true } });
    for (const [name, args] of [
      ['search_orders', {}],
      ['search_customers', {}],
      ['get_product', { sku: 'MUG-1' }],
    ] as const) {
      await t.call(name, args);
      const again = await t.call(name, args);
      expect(again.requests.length, name).toBeGreaterThan(0);
    }
  });

  it('is not what a diagnosis reads', async () => {
    const t = await connectShop({ context: on() });
    await t.call('list_stores');
    const first = await t.call('diagnose_product', { sku: 'MUG-1', store_view: 'default' });
    const again = await t.call('diagnose_product', { sku: 'MUG-1', store_view: 'default' });
    // Sorted: reads made at the same time arrive in any order.
    const asked = (r: typeof again) => r.requests.map((q) => q.path).sort();
    expect(asked(again)).toEqual(asked(first));
    expect(again.text).not.toContain('kept since');
  });

  it('never works out the limit of a person from a kept answer', async () => {
    const shop = twoSites();
    const cache = on();
    const whole = await connectShop({ shop, context: cache });
    await whole.call('list_stores');
    const limited = await connectShop({
      shop,
      context: cache,
      connection: { storeLimit: { websites: ['base'], storeViews: [] } },
    });
    const r = await limited.call('list_stores');
    expect(r.requests.map((q) => q.path)).toEqual(
      expect.arrayContaining(['/rest/V1/store/storeViews', '/rest/V1/store/websites']),
    );
    expect(r.text).not.toMatch(/qxz/i);
  });

  it.each([
    ['get_stock', { sku: 'MUG-1' }],
    ['get_product', { sku: 'MUG-1' }],
  ])('%s asks the store for everything where a person has a limit', async (name, args) => {
    const shop = twoSites();
    const cache = on();
    const connection = { storeLimit: { websites: ['base'], storeViews: [] } };
    const whole = await connectShop({ shop, context: cache });
    await whole.call(name, args);
    const limited = await connectShop({ shop, context: cache, connection });
    const first = await limited.call(name, args);
    expect(first.isError, first.text).toBe(false);
    const again = await limited.call(name, args);
    // The lists behind the limit have their own, older rule (ADR-0017); everything else is asked each time.
    // Sorted: reads made at the same time arrive in any order.
    const asked = (r: typeof again) =>
      r.requests
        .map((q) => q.path)
        .filter((p) => !p.includes('/V1/store/'))
        .sort();
    expect(asked(again)).toEqual(asked(first));
    const what = name === 'get_stock' ? /\/V1\/inventory\/stocks/ : /\/V1\/categories/;
    expect(asked(again).join(' ')).toMatch(what);
    expect(again.text).not.toContain('kept since');
  });

  it('a write plans, checks again and reads back from the store, and drops what was kept', async () => {
    const cache = new QueryCache({ clock: { now: () => Date.parse('2026-12-01T10:00:00Z') } });
    const shop = shopData();
    const read = shopHandler(shop);
    const tools = builtInRegistry()
      .list()
      .filter((t) => t.name === 'update_price' || t.name === 'get_attribute');
    const s = await writeSetup({
      tools,
      context: { queryCache: cache },
      store: (r) => {
        if (r.path.endsWith('/products/attributes/price')) return [200, { scope: 'global' }];
        if (r.method !== 'GET') return [200, []];
        return read(r);
      },
    });
    const seen = (path: string) => s.requests.filter((r) => r.path.endsWith(path)).length;
    await s.call({ code: 'color' }, 'get_attribute');
    await s.call({ code: 'color' }, 'get_attribute');
    expect(seen('/attributes/color')).toBe(1);
    const done = await s.call({ sku: 'MUG-1', price: 30 }, 'update_price');
    expect(done.isError, done.text).toBe(false);
    // The plan and its second run, each from the store.
    expect(seen('/attributes/price')).toBe(2);
    expect(cache.size).toBe(0);
    await s.call({ code: 'color' }, 'get_attribute');
    expect(seen('/attributes/color')).toBe(2);
  });
});
