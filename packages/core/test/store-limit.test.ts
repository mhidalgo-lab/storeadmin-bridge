// SPDX-License-Identifier: Apache-2.0
// A person limited to the website "base" of a store with two (ADR-0017): every tool, against a store that keeps to its
// filters and against one that ignores them all.
import { describe, expect, it } from 'vitest';
import {
  builtInRegistry,
  type Connection,
  type StoreLimit,
  type StoreStructure,
  systemClock,
  TtlCache,
} from '../src/index.ts';
import { type Handler, RawBody } from './harness/fake-store.ts';
import { PACK_FIXTURES } from './harness/packs/index.ts';
import { connectShop, OUTSIDE, type Shop, type ShopResult, shopHandler, twoSites } from './harness/shop.ts';

type Row = Record<string, unknown>;

const LIMIT: StoreLimit = { websites: ['base'], storeViews: [] };
const LIMITED = { storeLimit: LIMIT, customerData: true };

/** Ignores every filter and page, and sends every field. */
function ignoring(shop: Shop): Handler {
  const honest = shopHandler(shop);
  return (r) => {
    const unfiltered = [...r.query].filter(([k]) => !k.startsWith('searchCriteria[filterGroups]'));
    const query = new URLSearchParams(unfiltered.filter(([k]) => !k.startsWith('searchCriteria')));
    const got = honest({ ...r, query });
    return got === undefined ? undefined : [got[0], new RawBody(JSON.stringify(got[1]))];
  };
}

/** Calls of each tool: what the person may see, and attempts on the other website. */
const CALLS: Readonly<Record<string, readonly Row[]>> = {
  whoami: [{}],
  list_stores: [{}, { store_view: 'default' }],
  search_products: [{}, { limit: 1 }, { category_id: 2091 }, { name: 'm' }],
  get_product: [{ sku: 'MUG-1' }, { sku: 'A/B 1' }, { sku: 'QXZ-SKU' }, { sku: 'QXZ/SKU' }],
  list_categories: [{}, { parent_id: 2090 }, { level: 1 }, { name: 'category' }],
  get_attribute: [{ code: 'color' }],
  search_orders: [{}, { limit: 1 }, { state: 'new' }, { store_view: 'default' }],
  get_order: [
    { order_id: 1 },
    { order_number: '000000001' },
    { order_id: 9601 },
    { order_number: '900009601' },
  ],
  list_order_documents: [{ order_number: '000000002' }, { order_id: 9601 }],
  get_stock: [{ sku: 'MUG-1' }, { sku: 'A/B 1' }, { sku: 'QXZ-SKU' }, { sku: 'QXZ/SKU' }],
  diagnose_product: [{ sku: 'MUG-1' }, { sku: 'A/B 1' }, { sku: 'QXZ-SKU' }],
  diagnose_order: [{ order_id: 4 }, { order_number: '000000001' }, { order_id: 9601 }],
  ...Object.assign({}, ...PACK_FIXTURES.map((p) => p.limited)),
};
/** Tools that a person with a limit does not get. */
const HIDDEN = builtInRegistry()
  .list()
  .filter((t) => t.storeScope === 'hidden')
  .map((t) => t.name);
const reads = (name: string) =>
  builtInRegistry()
    .list()
    .find((t) => t.name === name)?.kind === 'read';
const ALL = Object.entries(CALLS).flatMap(([name, list]) => list.map((args) => [name, args] as const));
const costOf = (name: string) => {
  const tool = builtInRegistry()
    .list()
    .find((t) => t.name === name);
  return tool?.limitedCost ?? tool?.cost ?? 0;
};
const everything = (r: ShopResult) => r.text + JSON.stringify(r.structured);

const limited = (handler?: (shop: Shop) => Handler, connection: Partial<Connection> = LIMITED) => {
  const shop = twoSites();
  return connectShop({ shop, connection, ...(handler === undefined ? {} : { extra: handler(shop) }) });
};

describe('every built-in tool, for a person limited to one website', () => {
  // Tools that change something: tools-writes.test.ts.
  it('is in this suite', () => {
    expect([...Object.keys(CALLS), ...HIDDEN.filter((n) => reads(n))].sort()).toEqual(
      builtInRegistry()
        .list()
        .filter((t) => t.kind === 'read')
        .map((t) => t.name)
        .sort(),
    );
  });

  it('is not offered where it cannot be narrowed', async () => {
    const listed = (await (await limited()).client.listTools()).tools.map((t) => t.name);
    for (const name of HIDDEN) expect(listed).not.toContain(name);
  });

  it('would notice the other website: without a limit it is there', async () => {
    const t = await connectShop({ shop: twoSites() });
    for (const name of ['list_stores', 'search_products', 'search_orders', 'list_categories'])
      expect(everything(await t.call(name)), name).toMatch(OUTSIDE);
    expect(everything(await t.call('get_stock', { sku: 'MUG-1' }))).toMatch(OUTSIDE);
    expect(everything(await t.call('get_product', { sku: 'MUG-1' }))).toMatch(OUTSIDE);
  });

  it('does not learn from a search that a product is also in a category of another website', async () => {
    // MUG-1 is visible, and is in 2091, which is not.
    const open = await connectShop({ shop: twoSites() });
    expect((await open.call('search_products', { category_id: 2091 })).text).toContain('MUG-1');
    const t = await limited();
    const same = (r: ShopResult) => r.text.replace(/id="[0-9a-f]+"/g, '');
    for (const tool of ['search_products', 'report_catalog_quality']) {
      const hidden = await t.call(tool, { category_id: 2091 });
      expect(hidden.text, tool).not.toContain('MUG-1');
      expect(same(hidden), tool).toBe(same(await t.call(tool, { category_id: 777_777 })));
    }
    expect((await t.call('search_products', { category_id: 3 })).text).toContain('MUG-1');
  });

  describe.each([
    ['a store that keeps to its filters', undefined],
    ['a store that ignores every filter', ignoring],
  ])('%s', (_label, handler) => {
    it.each(ALL)('%s %j shows nothing of the other website, within its cost', async (name, args) => {
      const t = await limited(handler);
      const r = await t.call(name, args);
      expect(everything(r)).not.toMatch(OUTSIDE);
      expect(r.requests.length).toBeLessThanOrEqual(costOf(name));
      // No request is ever made in a store view of the other website.
      for (const q of r.requests) expect(q.path).not.toContain('qxz_view');
    });

    it.each(Object.keys(CALLS).filter((n) => n !== 'whoami'))(
      '%s refuses a store view of the other website and an unknown one alike, before anything else',
      async (name) => {
        const t = await limited(handler);
        const args = CALLS[name]?.[0] as Row;
        const theirs = await t.call(name, { ...args, store_view: 'qxz_view' });
        const none = await t.call(name, { ...args, store_view: 'nope' });
        expect(theirs.text).toMatch(/^SAB_STORE_NOT_GRANTED/);
        expect(none.text).toBe(theirs.text);
        for (const q of [...theirs.requests, ...none.requests])
          expect(q.path).toMatch(/\/V1\/store\/(?:storeViews|websites|storeGroups)$/);
      },
    );

    it.each([
      ['get_product', { sku: 'QXZ-SKU' }, { sku: 'NO-SUCH' }],
      ['get_product', { sku: 'QXZ/SKU' }, { sku: 'NO/SUCH' }],
      ['get_stock', { sku: 'QXZ-SKU' }, { sku: 'NO-SUCH' }],
      ['get_stock', { sku: 'QXZ/SKU' }, { sku: 'NO/SUCH' }],
      ['diagnose_product', { sku: 'QXZ-SKU' }, { sku: 'NO-SUCH' }],
      ['get_order', { order_id: 9601 }, { order_id: 777 }],
      ['get_order', { order_number: '900009601' }, { order_number: '777' }],
      ['diagnose_order', { order_id: 9601 }, { order_id: 777 }],
      ['list_order_documents', { order_id: 9601 }, { order_id: 777 }],
    ])('%s answers %j exactly like %j', async (name, theirs, none) => {
      const t = await limited(handler);
      const [a, b] = [await t.call(name, theirs), await t.call(name, none)];
      expect(a.isError).toBe(true);
      expect(a.text).toMatch(/^SAB_NOT_FOUND/);
      expect(b.text).toBe(a.text);
    });
  });

  // The calls of what the person may see must work, or the suite above would prove nothing.
  it.each(ALL.filter(([, args]) => !/qxz|9601|2090/i.test(JSON.stringify(args))))(
    '%s %j works',
    async (name, args) => {
      const r = await (await limited()).call(name, args);
      expect(r.isError, r.text).toBe(false);
    },
  );

  it.each([
    ['search_products', {}],
    ['search_orders', {}],
    ['list_categories', {}],
  ])('%s ends with an error when a row is outside, and gives no total', async (name, args) => {
    const r = await (await limited(ignoring)).call(name, args);
    expect(r.text).toMatch(/^SAB_UPSTREAM_ERROR: The store returned records outside your limit/);
    expect((await (await limited()).call(name, args)).structured).not.toHaveProperty('total');
  });

  it('checks the documents of an order too', async () => {
    const shop = twoSites();
    const honest = shopHandler(shop);
    const t = await connectShop({
      shop,
      connection: LIMITED,
      extra: (r) =>
        r.path.endsWith('/V1/invoices') ? honest({ ...r, query: new URLSearchParams() }) : undefined,
    });
    const r = await t.call('list_order_documents', { order_number: '000000002' });
    expect(r.text).toMatch(/^SAB_UPSTREAM_ERROR/);
    expect(everything(r)).not.toMatch(OUTSIDE);
  });

  it('does not take another product than the one asked for', async () => {
    const shop = twoSites();
    const honest = shopHandler(shop);
    const t = await connectShop({
      shop,
      connection: LIMITED,
      extra: (r) =>
        r.path.endsWith('/V1/products/QXZ-SKU')
          ? honest({ ...r, path: '/rest/V1/products/MUG-1' })
          : undefined,
    });
    const r = await t.call('get_stock', { sku: 'QXZ-SKU' });
    expect(r.text).toMatch(/^SAB_NOT_FOUND/);
    expect(r.requests.map((q) => q.path).join()).not.toContain('stockItems');
  });

  it('leaves the error message of the store out', async () => {
    const t = await limited(
      () => (r) =>
        r.path.endsWith('/V1/orders') ? [400, { message: 'qxz_site is not allowed' }] : undefined,
    );
    const r = await t.call('search_orders');
    expect(r.text).toMatch(/^SAB_UPSTREAM_REJECTED/);
    expect(r.text).not.toMatch(OUTSIDE);
  });

  it('shows what belongs to the visible website', async () => {
    const t = await limited();
    const product = await t.call('get_product', { sku: 'MUG-1' });
    expect(product.structured['product']).toMatchObject({ website_ids: [1], category_ids: ['3'] });
    expect((product.structured['product'] as Row)['variant_ids']).toBeUndefined();
    const tree = await t.call('list_categories');
    expect((tree.structured['items'] as Row[]).map((c) => c['id']).sort()).toEqual([2, 3]);
    const stock = await t.call('get_stock', { sku: 'MUG-1' });
    expect(stock.structured['sources']).toEqual([]);
    expect(stock.structured['general']).not.toHaveProperty('quantity');
    expect(stock.structured['general']).toHaveProperty('stock_is_managed');
    expect(stock.structured['stocks']).toMatchObject([
      { stock_id: 1, websites: ['base'], can_be_sold: 9 },
      { stock_id: 2, websites: ['base'], can_be_sold: 8 },
    ]);
    const stores = await t.call('list_stores');
    expect(stores.structured['items']).toMatchObject([{ code: 'default', website: 'base', currency: 'EUR' }]);
    // Twice the number of an order only counts where both are visible.
    expect((await t.call('get_order', { order_number: '000000001' })).isError).toBe(false);
  });

  it('shows the general quantity where the store has no stocks', async () => {
    const t = await limited(
      () => (r) =>
        r.path.includes('/inventory/') ? [404, { message: 'Request does not match any route.' }] : undefined,
    );
    const r = await t.call('get_stock', { sku: 'MUG-1' });
    expect(r.structured['general']).toMatchObject({ quantity: 0, in_stock: true });
  });
});

describe('the limit', () => {
  const BOTH: StoreLimit = { websites: ['base'], storeViews: ['qxz_view'] };
  const cache = () => new TtlCache<StoreStructure>({ max: 10, ttlMs: 3_600_000, clock: systemClock });

  it('asks which store view to read in, unless the default one or the only one is visible', async () => {
    const two = await limited(undefined, { storeLimit: BOTH });
    const asked = await two.call('get_product', { sku: 'MUG-1' });
    expect(asked.text).toMatch(/^SAB_INPUT_INVALID: Name the store view/);
    expect(asked.text).toContain('default, qxz_view');
    expect((await two.call('get_product', { sku: 'MUG-1', store_view: 'qxz_view' })).isError).toBe(false);
    // Searches of records cover all of them.
    expect((await two.call('search_orders')).isError).toBe(false);
    const usual = await limited(undefined, { storeLimit: BOTH, storeView: 'qxz_view' });
    expect((await usual.call('get_product', { sku: 'MUG-1' })).text).toContain('store view "qxz_view"');
  });

  it('refuses when nothing of it is in the store, or the store cannot be read', async () => {
    for (const storeLimit of [
      { websites: [], storeViews: [] },
      { websites: ['admin'], storeViews: ['admin'] },
      { websites: ['gone'], storeViews: [] },
    ]) {
      const r = await (await limited(undefined, { storeLimit })).call('search_orders');
      expect(r.text).toMatch(/^SAB_STORE_NOT_GRANTED/);
      expect(r.requests).toHaveLength(3);
    }
    for (const reply of [
      [200, []],
      [403, { message: 'no' }],
      [200, { items: 1 }],
    ] as const) {
      const t = await limited(() => (r) => (r.path.endsWith('/store/websites') ? reply : undefined));
      const r = await t.call('search_orders');
      expect(r.isError).toBe(true);
      expect(r.requests.map((q) => q.path).join()).not.toContain('orders');
    }
  });

  it('is kept by the key of the credential, and resolved for each person', async () => {
    const structures = cache();
    const shop = twoSites();
    const person = (storeLimit: StoreLimit, key: string) =>
      connectShop({ shop, connection: { storeLimit, key }, context: { structures } });
    const first = await person(LIMIT, 'k1');
    expect((await first.call('search_orders')).requests).toHaveLength(4);
    expect((await first.call('search_orders')).requests).toHaveLength(1);
    // The same credential and another limit: no requests again, and another answer.
    const other = await (await person({ websites: ['qxz_site'], storeViews: [] }, 'k1')).call(
      'search_orders',
    );
    expect(other.requests).toHaveLength(1);
    expect((other.structured['items'] as Row[]).map((o) => o['store_view_id'])).toContain(9088);
    // Another credential reads its own.
    expect((await (await person(LIMIT, 'k2')).call('search_orders')).requests).toHaveLength(4);
  });

  it('keeps every store view, also past the first hundred', async () => {
    const shop = twoSites();
    for (let i = 0; i < 120; i++)
      shop.views.splice(1, 0, { id: 100 + i, code: `v${i}`, website_id: 9077, store_group_id: 9099 });
    const t = await connectShop({ shop, connection: LIMITED });
    const r = await t.call('search_orders', { store_view: 'default' });
    expect(r.isError, r.text).toBe(false);
  });

  it('is told by whoami', async () => {
    const r = await (await limited()).call('whoami');
    expect(r.text).toContain('On fake you are limited to websites base.');
    expect(r.structured['connections']).toMatchObject([{ storeLimit: LIMIT, storeView: '(store default)' }]);
    const hidden = await (await limited(undefined, { ...LIMITED, storeView: 'qxz_view' })).call('whoami');
    expect(hidden.structured['connections']).toMatchObject([{ storeView: '(not shown)' }]);
  });
});
