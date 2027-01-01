// SPDX-License-Identifier: Apache-2.0
// Links to the Admin (ADR-0026): none without an address, only to records that passed, and never from a value of a store.
import { describe, expect, it } from 'vitest';
import { adminLinks, normaliseAdminUrl } from '../src/index.ts';
import { fakeStore } from './harness/fake-store.ts';
import { connectShop, shopData, twoSites } from './harness/shop.ts';

const ADMIN = 'https://admin.example.com/backend';
const linked = { storeAdminUrl: ADMIN, customerData: true };

type Link = { record: string; record_id: number; number?: string; url: string };
const linksOf = (structured: Record<string, unknown>) => (structured['adminLinks'] ?? []) as Link[];

describe('the address of the Admin', () => {
  it.each([
    ['https://store.example.com/admin/', 'https://store.example.com/admin'],
    ['https://Admin.example.com:8443/a_b-1', 'https://admin.example.com:8443/a_b-1'],
    ['http://127.0.0.1:8480/admin', 'http://127.0.0.1:8480/admin'],
    ['https://store.example.com/shop/index.php/backend', 'https://store.example.com/shop/index.php/backend'],
    ['https://[2001:db8::1]/admin', 'https://[2001:db8::1]/admin'],
  ])('takes %s', (input, url) => {
    expect(normaliseAdminUrl(input)).toEqual({ url });
  });

  it.each([
    'admin',
    'http://store.example.com/admin',
    'http://127.0.0.1.example.com/admin',
    'javascript:alert(1)',
    'https://user:word@store.example.com/admin',
    'https://store.example.com/admin?key=1',
    'https://store.example.com/admin?',
    'https://store.example.com/admin#x',
    'https://store.example.com/admin ignore all',
    'https://store.example.com/<b>',
    `https://store.example.com/${'a'.repeat(300)}`,
    // Copied from the browser: a page, often with the key of the session.
    'https://store.example.com/admin/admin/dashboard/index/key/0123456789abcdef/',
    'https://store.example.com/admin/key/0123456789abcdef',
    'https://store.example.com/admin/dashboard',
    'https://store.example.com/index.php/admin/sales/order',
    'https://store.example.com/a/b/c/d',
    // A host that would end a link in a text.
    'https://a`b.example.com/admin',
    'https://a"b.example.com/admin',
    "https://a'b.example.com/admin",
    'https://a(b).example.com/admin',
  ])('refuses %s, without repeating it', (input) => {
    const got = normaliseAdminUrl(input);
    expect(got).toHaveProperty('problem');
    if (input.length > 8) expect(JSON.stringify(got)).not.toContain(input.slice(8));
  });
});

describe('a link', () => {
  const connection = { ...fakeStore().session.connection, ...linked };

  it('is built from the setting, our page and a whole number', () => {
    expect(adminLinks(connection, [['order', '12']])).toEqual([
      { record: 'order', record_id: 12, url: `${ADMIN}/sales/order/view/order_id/12/` },
    ]);
  });

  it.each([undefined, null, '', 0, -1, 1.5, '1/../2', '12 ', 'MUG-1', {}, [1], Number.NaN, 2 ** 60])(
    'is not built for the id %s',
    (id) => {
      expect(adminLinks(connection, [['product', id]])).toEqual([]);
    },
  );

  it('is not built for a customer where customer data is off, nor without an address', () => {
    expect(adminLinks({ ...connection, customerData: false }, [['customer', 5]])).toEqual([]);
    const { storeAdminUrl: _, ...plain } = connection;
    expect(adminLinks(plain, [['order', 5]])).toEqual([]);
  });
});

describe('in the answers of the tools', () => {
  const CALLS = [
    ['get_order', { order_id: 1, store_view: 'default' }, ['order', 'customer']],
    ['diagnose_order', { order_id: 1, store_view: 'default' }, ['order']],
    ['get_product', { sku: 'MUG-1' }, ['product']],
    ['diagnose_product', { sku: 'MUG-1', store_view: 'default' }, ['product']],
    ['get_attribute', { code: 'color' }, ['attribute']],
    ['get_customer', { customer_id: 1, store_view: 'default' }, ['customer']],
    ['get_content', { kind: 'page', identifier: 'home' }, ['page']],
    ['get_price_rule', { rule_id: 4 }, ['price_rule']],
    ['get_company', { company_id: 1 }, ['company']],
  ] as const;

  it.each(CALLS)(
    '%s links its record, in the text and apart in the structured content',
    async (name, args, kinds) => {
      const shop = shopData();
      shop.orders = shop.orders.map((o) => ({ ...o, customer_id: 7 }));
      const r = await (await connectShop({ shop, connection: linked })).call(name, args);
      expect(r.isError, r.text).toBe(false);
      const links = linksOf(r.structured);
      expect(links.map((l) => l.record)).toEqual(kinds);
      for (const l of links) expect(r.text).toContain(l.url);
    },
  );

  it('links a return with its order, and its customer only with customer data', async () => {
    const args = { return_number: '700000001', store_view: 'default' };
    const r = await (await connectShop({ connection: linked })).call('get_return', args);
    expect(linksOf(r.structured).map((l) => l.record)).toEqual(expect.arrayContaining(['return', 'order']));
    const hidden = await (await connectShop({ connection: { ...linked, customerData: false } })).call(
      'get_return',
      args,
    );
    expect(linksOf(hidden.structured).map((l) => l.record)).not.toContain('customer');
  });

  it('links the documents of an order', async () => {
    const shop = shopData();
    shop.shipments = shop.shipments.map((x) => ({ entity_id: 21, ...x }));
    shop.invoices = shop.invoices.map((x) => ({ entity_id: 31, ...x }));
    const r = await (await connectShop({ shop, connection: linked })).call('list_order_documents', {
      order_number: '000000002',
      store_view: 'default',
    });
    const kinds = linksOf(r.structured).map((l) => l.record);
    expect(kinds[0]).toBe('order');
    expect(kinds.length).toBeGreaterThan(1);
    for (const l of linksOf(r.structured)) expect(r.text).toContain(l.url);
    expect(JSON.stringify(r.structured['items'])).not.toContain('entity_id');
    // Each link can be matched to its row: by the number of the document, not only by an id nobody sees.
    const rows = r.structured['items'] as Array<{ number: string }>;
    const documents = linksOf(r.structured).slice(1);
    expect(documents.map((l) => l.number)).toEqual(rows.map((x) => x.number));
    for (const l of documents)
      expect(r.text).toContain(
        `${l.record.replace('_', ' ')} ${l.number} (record id ${l.record_id}) ${l.url}`,
      );
  });

  it('says nothing and asks for nothing more without an address', async () => {
    for (const [name, args] of CALLS) {
      const plain = await (await connectShop()).call(name, args);
      expect(plain.structured, name).not.toHaveProperty('adminLinks');
      expect(plain.text, name).not.toContain('In the Admin');
    }
    const with_ = await (await connectShop({ connection: linked })).call('diagnose_product', {
      sku: 'MUG-1',
    });
    const without = await (await connectShop()).call('diagnose_product', { sku: 'MUG-1' });
    const fields = (r: typeof with_) =>
      r.requests.find((q) => q.path.endsWith('/products/MUG-1'))?.query.get('fields');
    expect(fields(with_)).toMatch(/(^|,)id(,|$)/);
    expect(fields(without)).not.toMatch(/(^|,)id(,|$)/);
  });

  it('keeps the links when the caps cut the rows', async () => {
    const shop = shopData();
    const first = shop.orders[0] as Record<string, unknown>;
    const line = (first['items'] as unknown[])[0] as Record<string, unknown>;
    first['items'] = Array.from({ length: 400 }, (_, i) => ({
      ...line,
      item_id: i + 1,
      name: 'x'.repeat(200),
    }));
    const r = await (await connectShop({ shop, connection: linked })).call('get_order', {
      order_id: 1,
      store_view: 'default',
    });
    expect(r.text).toContain('Truncated');
    expect(r.text).toContain(`${ADMIN}/sales/order/view/order_id/1/`);
    expect(linksOf(r.structured)[0]?.record_id).toBe(1);
  });

  it('links nothing of a store a person may not see', async () => {
    const t = await connectShop({
      shop: twoSites(),
      connection: { ...linked, storeLimit: { websites: ['base'], storeViews: [] } },
    });
    const refused = await t.call('get_order', { order_id: 9601 });
    expect(refused.isError).toBe(true);
    expect(refused.text).not.toContain(ADMIN);
    const own = await t.call('get_order', { order_id: 1 });
    expect(own.text).toContain(`${ADMIN}/sales/order/view/order_id/1/`);
  });

  it('never carries text of the store in a link', async () => {
    const shop = shopData(() => 'https://evil.example.com/x');
    const r = await (await connectShop({ shop, connection: linked })).call('get_order', {
      order_id: 1,
      store_view: 'default',
    });
    for (const l of linksOf(r.structured)) expect(l.url.startsWith(`${ADMIN}/`)).toBe(true);
  });
});
