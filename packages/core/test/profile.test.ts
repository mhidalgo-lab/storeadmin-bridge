// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  type Connection,
  createBudget,
  DEFAULT_LIMITS,
  defineOperation,
  hasOperation,
  Profiles,
  parseProfile,
  readProfile,
  type StoreProfile,
  type StoreSession,
  type Stores,
  ToolRegistry,
  Toolset,
} from '../src/index.ts';
import { defineStoreTool } from '../src/store-tool.ts';
import { type FakeReply, fakeStore } from './harness/fake-store.ts';
import { testContext } from './harness/index.ts';

const HOUR = 3_600_000;

/** A store whose answers a test changes as it goes. */
function changing(over: Partial<Connection> = {}) {
  const store = {
    version: [200, 'Magento/2.4 (Community)'] as FakeReply,
    modules: [200, ['Magento_Store', 'Magento_Sales']] as FakeReply,
    paths: ['/V1/orders', '/V1/orders/{id}', '/V1/products/{sku}'],
    schema: undefined as FakeReply | undefined,
    graphql: [200, { data: { __typename: 'Query' } }] as FakeReply,
  };
  const fake = fakeStore((r) => {
    if (r.path === '/magento_version') return store.version;
    if (r.path === '/rest/V1/modules') return store.modules;
    if (r.path === '/graphql') return store.graphql;
    if (r.path === '/rest/all/schema')
      return store.schema ?? [200, { paths: Object.fromEntries(store.paths.map((p) => [p, { get: {} }])) }];
    return undefined;
  }, over);
  const asked = (path: string) => fake.requests.filter((r) => r.path === path).length;
  return { store, asked, session: fake.session, requests: fake.requests };
}

let now = Date.parse('2026-06-01T00:00:00Z');
const look = () => {
  const base = testContext();
  return {
    clock: { ...base.clock, now: () => now },
    random: base.random,
    budget: createBudget(20),
    limits: DEFAULT_LIMITS,
  };
};
const read = (s: StoreSession, previous?: StoreProfile, full = false) =>
  readProfile(s, look(), previous, full);

const orders = defineOperation('orders', { rest: 'GET /V1/orders' });
const order = defineOperation('order', {
  rest: 'GET /V1/orders/{order_id}',
  params: { order_id: { type: 'integer' } },
});
const returns = defineOperation('returns', { rest: 'GET /V1/returns' });
const shown = defineOperation('shown', {
  graphql: 'query { storeConfig { id } }',
  answer: { rows: 'data.storeConfig' },
});

describe('reading a profile', () => {
  it('takes product, version, modules, endpoints and GraphQL from the store', async () => {
    const { session, requests } = changing();
    const p = await read(session);
    expect(p).toMatchObject({
      product: 'Magento Open Source',
      version: '2.4',
      modules: ['Magento_Sales', 'Magento_Store'],
      reads: ['/V1/orders', '/V1/orders/{}', '/V1/products/{}'],
      graphql: 'open',
      problems: {},
    });
    // The version page needs no login, so it gets none.
    expect(requests.find((r) => r.path === '/magento_version')?.headers.get('authorization')).toBeNull();
    expect(parseProfile(JSON.parse(JSON.stringify(p)))).toEqual(JSON.parse(JSON.stringify(p)));
  });

  it.each<[FakeReply, FakeReply, string]>([
    [[200, 'Magento/2.4 (Enterprise)'], [200, ['Magento_Store']], 'Adobe Commerce'],
    [[200, 'Mage-OS/2.4 (Community)'], [200, ['Magento_Store']], 'Mage-OS'],
    [[404, ''], [200, ['Magento_Store', 'Magento_AdminGws']], 'Adobe Commerce'],
    [[404, ''], [200, ['MageOS_RMA']], 'Mage-OS'],
    [[200, '<html>shop</html>'], [200, ['Magento_Store']], 'Magento Open Source'],
  ])('names the product (%#)', async (version, modules, product) => {
    const { store, session } = changing();
    Object.assign(store, { version, modules });
    expect((await read(session)).product).toBe(product);
  });

  it('is useful without a schema and without a version', async () => {
    const { store, session } = changing();
    Object.assign(store, { version: [404, ''], schema: [500, { message: 'broken' }] });
    const p = await read(session);
    expect(p.modules).toHaveLength(2);
    expect(p.reads).toBeUndefined();
    expect(Object.keys(p.problems).sort()).toEqual(['endpoints', 'version']);
    for (const op of [orders, returns, shown]) expect(hasOperation(p, op)).toBe(true);
  });

  it.each<[string, FakeReply]>([
    ['refused', [403, { message: 'no' }]],
    ['missing', [404, '']],
    ['answering with an error only', [200, { errors: [{ message: 'token needed' }] }]],
  ])('says that GraphQL is closed when it is %s', async (_what, reply) => {
    const { store, session } = changing();
    store.graphql = reply;
    const p = await read(session);
    expect(p.graphql).toBe('closed');
    expect([hasOperation(p, shown), hasOperation(p, orders)]).toEqual([false, true]);
  });

  it('does not take a fault of GraphQL for closed', async () => {
    const { store, session } = changing();
    store.graphql = [500, ''];
    const p = await read(session);
    expect(p.graphql).toBeUndefined();
    expect(hasOperation(p, shown)).toBe(true);
  });

  it('compares endpoints without the names of their parameters', async () => {
    const p = await read(changing().session);
    expect([orders, order, returns].map((op) => hasOperation(p, op))).toEqual([true, true, false]);
  });

  it('asks nothing more when the credential is refused', async () => {
    const { store, session, asked } = changing();
    store.modules = [401, { message: 'The consumer is not authorized to access %resources.' }];
    const p = await read(session);
    expect(asked('/rest/all/schema')).toBe(0);
    expect(p.reads).toBeUndefined();
    expect(p.problems.endpoints).toBe(p.problems.modules);
  });
});

describe('looking again', () => {
  it('reads the endpoints only when something changed, after a week, or when asked', async () => {
    const { store, session, asked } = changing();
    const first = await read(session);
    const schema = () => asked('/rest/all/schema');
    now += 25 * HOUR;
    const second = await read(session, first);
    expect(schema()).toBe(1);
    expect(second.reads).toEqual(first.reads);
    now += 8 * 24 * HOUR;
    const third = await read(session, second);
    expect(schema()).toBe(2);
    await read(session, third, true);
    expect(schema()).toBe(3);
    store.modules = [200, ['Magento_Store', 'Magento_Sales', 'Acme_New']];
    await read(session, third);
    expect(schema()).toBe(4);
  });

  it('upgrade adds a path, module removed', async () => {
    const { store, session } = changing();
    const before = await read(session);
    store.version = [200, 'Magento/2.5 (Community)'];
    store.modules = [200, ['Magento_Store']];
    store.paths = [...store.paths, '/V1/returns'];
    const after = await read(session, before);
    expect(after.changed).toMatchObject({
      fromVersion: '2.4',
      modulesAdded: 0,
      modulesRemoved: 1,
      endpointsAdded: 1,
      endpointsRemoved: 0,
    });
    expect([hasOperation(before, returns), hasOperation(after, returns)]).toEqual([false, true]);
  });

  it('keeps what it knew while a store is failing, but not after a change it can see', async () => {
    const { store, session } = changing();
    const before = await read(session);
    store.schema = [503, ''];
    const failing = await read(session, before, true);
    expect(failing.reads).toEqual(before.reads);
    expect(failing.changed).toBeUndefined();
    store.version = [200, 'Magento/2.5 (Community)'];
    expect((await read(session, before)).reads).toBeUndefined();
  });

  it.each([null, 1, 'x', [], { v: 2 }, { v: 1, checkedAt: 'now', problems: {} }])(
    'ignores a kept file with %j',
    (v) => {
      expect(parseProfile(v)).toBeUndefined();
    },
  );
});

describe('profiles and tools', () => {
  const tool = (name: string, pack: string, needs: typeof orders) =>
    defineStoreTool({
      name,
      title: name,
      description: 'Reads something from the store, for a test.',
      pack,
      storeScope: 'global',
      cost: 1,
      needs: [needs],
      input: {},
      handler: async (_args, call) => {
        await call.run(needs, { fields: ['entity_id'] });
        return { text: call.where };
      },
    });

  function setup(over: Partial<Connection> = {}) {
    const fake = changing(over);
    const changes: string[] = [];
    const kept: StoreProfile[] = [];
    const profiles = new Profiles({
      sessions: () => [fake.session],
      contextFor: look,
      cache: { read: async () => kept.at(-1), write: async (_c, p) => void kept.push(p) },
      onChange: (name) => changes.push(name),
    });
    const registry = new ToolRegistry()
      .registerPack({
        id: 'orders',
        title: 'Orders',
        byDefault: true,
        tools: [tool('list_orders', 'orders', orders)],
      })
      .registerPack({
        id: 'returns',
        title: 'Returns',
        byDefault: true,
        tools: [tool('list_returns', 'returns', returns)],
      })
      .registerPack({
        id: 'extra',
        title: 'Extra',
        byDefault: false,
        tools: [tool('list_extra', 'extra', orders)],
      });
    const stores = {
      connections: [fake.session.connection],
      defaultName: 'fake',
      session: () => fake.session,
    } as unknown as Stores;
    const toolset = new Toolset({ registry, stores, profiles, maxCost: 40 });
    const names = () => toolset.offered().map((t) => t.name);
    const call = async (name: string) => {
      const t = registry.list().find((x) => x.name === name);
      return t?.handler({}, testContext({ stores, toolset }));
    };
    return { ...fake, profiles, toolset, names, call, changes, kept };
  }

  it('offers everything until the store was seen, then what it has', async () => {
    const t = setup();
    expect(t.names()).toEqual(['list_orders', 'list_returns']);
    await t.profiles.refresh('fake');
    expect(t.names()).toEqual(['list_orders']);
    expect(t.toolset.unavailable(t.session.connection)).toEqual(['list_returns']);
    expect(t.changes).toEqual(['fake']);
    now += HOUR;
    await t.profiles.refresh('fake');
    expect(t.changes).toHaveLength(1);
  });

  it('tells the host when only the modules changed: they decide the GraphQL tools of extensions', async () => {
    const t = setup();
    await t.profiles.refresh('fake');
    t.store.modules = [200, ['Magento_Store', 'Acme_New']];
    now += HOUR;
    await t.profiles.refresh('fake');
    expect(t.changes).toHaveLength(2);
  });

  it('refuses a call to a tool of a pack that is off, or that the store cannot run', async () => {
    const t = setup();
    await t.profiles.refresh('fake');
    await expect(t.call('list_extra')).rejects.toThrow(/switched off/);
    await expect(t.call('list_returns')).rejects.toThrow(/does not offer/);
    expect((await t.call('list_orders'))?.text).toContain('on "fake"');
  });

  it('names a pack that is off only when the store is known to have what it needs', async () => {
    const t = setup();
    const off = (over = {}) => t.toolset.packsOff({ ...t.session.connection, ...over }).map((p) => p.id);
    expect(off()).toEqual([]);
    await t.profiles.refresh('fake');
    expect(off()).toEqual(['extra']);
    expect(off({ packs: ['extra'] })).toEqual(['orders']);
    // A slash at the end of a declared path is the same endpoint.
    t.store.paths = ['/V1/orders/'];
    now += HOUR;
    await t.profiles.refresh('fake');
    expect(off()).toEqual(['extra']);
  });

  it('follows the packs of the connection', () => {
    expect(setup({ packs: ['extra'] }).names()).toEqual(['list_extra']);
    expect(setup({ packs: [] }).names()).toEqual([]);
  });

  it('permission removed: looks again when a listed endpoint is gone, not more than once in 10 minutes', async () => {
    const t = setup();
    await t.profiles.refresh('fake');
    t.store.paths = ['/V1/returns'];
    now += HOUR;
    t.profiles.routeMissing('fake');
    t.profiles.routeMissing('fake');
    await t.profiles.refresh('fake');
    expect(t.names()).toEqual(['list_returns']);
    expect(t.asked('/rest/all/schema')).toBe(2);
    now += 60_000;
    t.profiles.routeMissing('fake');
    expect(t.asked('/rest/all/schema')).toBe(2);
  });

  it('looks in the background on first use and when a day old', async () => {
    const t = setup();
    t.profiles.touch('fake');
    t.profiles.touch('fake');
    await expect.poll(() => t.kept.length).toBe(1);
    now += HOUR;
    t.profiles.touch('fake');
    now += 24 * HOUR;
    t.profiles.touch('fake');
    await expect.poll(() => t.kept.length).toBe(2);
    expect(t.asked('/rest/V1/modules')).toBe(2);
  });

  it('reads the endpoints when asked, also while another look is running', async () => {
    const t = setup();
    t.kept.push(await read(t.session));
    await t.profiles.load();
    now += 25 * HOUR;
    t.store.paths = ['/V1/returns'];
    t.profiles.touch('fake');
    await t.profiles.refresh('fake');
    expect(t.names()).toEqual(['list_returns']);
  });

  it('looks at the start when the kept profile is old, so that a hidden tool comes back', async () => {
    const t = setup();
    t.store.paths = ['/V1/other'];
    t.kept.push(await read(t.session));
    await t.profiles.load();
    expect(t.names()).toEqual([]);
    t.store.paths = ['/V1/orders'];
    now += 8 * 24 * HOUR;
    t.profiles.start();
    await expect.poll(() => t.names()).toEqual(['list_orders']);
  });

  it('asks nothing of a connection without a credential, and offers it no tools', async () => {
    const t = setup({ credential: undefined as never });
    await t.profiles.refresh('fake');
    expect(t.requests).toHaveLength(0);
    expect(t.names()).toEqual([]);
  });

  it('starts with the profile of the last run', async () => {
    const t = setup();
    t.kept.push(await read(t.session));
    await t.profiles.load();
    expect(t.names()).toEqual(['list_orders']);
  });

  it('for one request: knows what the others know, but waits only for its own look', async () => {
    const t = setup();
    const [a, b] = [t.profiles.forRequest(), t.profiles.forRequest()];
    let answer = (_: unknown): void => {};
    const real = t.store.modules;
    t.store.modules = new Promise((resolve) => {
      answer = resolve;
    }) as never;
    a.touch('fake');
    // The look of the first request has not ended, and the second neither repeats it nor waits for it.
    b.touch('fake');
    await b.settled();
    expect(t.kept).toHaveLength(0);
    answer(real);
    await a.settled();
    expect(t.kept).toHaveLength(1);
    expect(b.get('fake')).toEqual(t.kept[0]);
    expect(t.profiles.get('fake')).toEqual(t.kept[0]);
    // Known now: nothing more to ask.
    b.touch('fake');
    await b.settled();
    expect(t.asked('/rest/V1/modules')).toBe(1);
  });

  it('never reads the endpoints where they are too much, and keeps none of an older look', async () => {
    const t = changing();
    const before = await read(t.session);
    const schemas = t.asked('/rest/all/schema');
    now += 8 * 24 * HOUR;
    const after = await readProfile(t.session, look(), before, true, undefined, false);
    expect(t.asked('/rest/all/schema')).toBe(schemas);
    expect(after.reads).toBeUndefined();
    expect(after.modules).toEqual(before.modules);
    expect(hasOperation(after, returns)).toBe(true);
  });
});
