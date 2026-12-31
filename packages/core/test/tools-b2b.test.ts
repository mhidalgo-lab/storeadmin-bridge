// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { connectShop, type ShopResult, shopData } from './harness/shop.ts';

type Row = Record<string, unknown>;
const items = (r: ShopResult) => r.structured['items'] as Row[];

describe('companies', () => {
  it('are found by name, status and group', async () => {
    const t = await connectShop();
    const all = await t.call('search_companies');
    expect(items(all).map((c) => c['status'])).toEqual(['blocked', 'pending', 'active']);
    expect(all.structured['total']).toBe(3);
    expect(items(await t.call('search_companies', { status: 'pending' }))).toMatchObject([
      { company_id: 2, name: 'Waiting Room' },
    ]);
    expect(items(await t.call('search_companies', { name: 'work', customer_group_id: 4 }))).toMatchObject([
      { company_id: 1, quotes_allowed: true },
    ]);
  });

  it('show credit and shared catalog, without contact data', async () => {
    const r = await (await connectShop()).call('get_company', { company_id: 1 });
    expect(r.structured).toMatchObject({
      company: { company_id: 1, status: 'active', quotes_allowed: true, purchase_orders_allowed: false },
      credit: { limit: 1000, balance: -200, available: 800, currency: 'EUR', may_exceed_limit: false },
      shared_catalog: { shared_catalog_id: 2, type: 'custom' },
    });
    expect(r.structured).not.toHaveProperty('contact');
    expect(r.text).toContain('Customer data is hidden');
    expect(r.text).toContain('is what the company owes');
  });

  it('show contact data where the connection allows it', async () => {
    const t = await connectShop({ connection: { customerData: true } });
    expect((await t.call('get_company', { company_id: 1 })).structured['contact']).toMatchObject({
      email: 'ada@example.com',
      address: '1 Sample Street, Vienna, AT',
      comment: 'Ada pays late',
    });
  });

  it('say what is not known: credit refused, no credit, no catalog, no such company', async () => {
    const t = await connectShop({
      extra: (r) =>
        r.path.endsWith('/companyCredits') || r.path.endsWith('/sharedCatalog')
          ? [401, { message: "The consumer isn't authorized to access %resources." }]
          : undefined,
    });
    const refused = await t.call('get_company', { company_id: 1 });
    expect(refused.isError).toBe(false);
    expect(refused.text).toMatch(/credit could not be read .*may access everything/);
    expect(refused.text).toContain('shared catalog could not be read');
    expect(refused.structured).not.toHaveProperty('credit');
    const none = await (await connectShop()).call('get_company', { company_id: 2 });
    expect(none.text).toContain('keeps no credit');
    expect(none.text).toContain('has no shared catalog');
    expect((await t.call('get_company', { company_id: 77 })).text).toContain('SAB_NOT_FOUND');
  });
});

describe('shared catalogs', () => {
  it('are listed with their type and group', async () => {
    const t = await connectShop();
    expect(items(await t.call('list_shared_catalogs', { type: 'custom' }))).toMatchObject([
      { shared_catalog_id: 2, name: 'Workshops', type: 'custom', customer_group_id: 4 },
    ]);
    expect(items(await t.call('list_shared_catalogs'))).toHaveLength(2);
  });
});

describe('quotes', () => {
  it('leaves ordinary carts out', async () => {
    const t = await connectShop();
    const r = await t.call('search_quotes');
    expect(items(r).map((q) => q['quote_id'])).toEqual([11, 12]);
    expect(items(r)[0]).toMatchObject({ status: 'created', total_before: 100, total: 90, company_id: 1 });
    expect(items(r)[0]).not.toHaveProperty('customer_email');
    // Free text, often of the buyer.
    expect(items(r)[0]?.['name']).toBeUndefined();
    expect(items(await t.call('search_quotes', { status: 'declined' }))).toHaveLength(1);
    expect(items(await t.call('search_quotes', { company_id: 1 }))).toHaveLength(1);
    expect(items(await t.call('search_quotes', { store_view: 'fr' }))).toMatchObject([{ quote_id: 12 }]);
  });

  it('never shows an ordinary cart, also when the store ignores the filter', async () => {
    const shop = shopData();
    const t = await connectShop({
      shop,
      connection: { customerData: true },
      extra: (r) =>
        r.path.endsWith('/carts/search')
          ? [200, { items: shop.lists['/carts/search'], total_count: 3 }]
          : undefined,
    });
    const r = await t.call('search_quotes');
    expect(items(r).map((q) => q['quote_id'])).toEqual([11, 12]);
    expect(items(r)[0]).toMatchObject({ customer: 'Ada Example', customer_email: 'ada@example.com' });
  });
});
