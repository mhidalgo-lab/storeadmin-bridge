// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { connectShop, type ShopResult, twoSites } from './harness/shop.ts';

type Row = Record<string, unknown>;
const items = (r: ShopResult) => r.structured['items'] as Row[];
const PERSONAL = { connection: { customerData: true } };

describe('customers', () => {
  it('without permission shows ids, groups and dates, and asks for nothing else', async () => {
    const t = await connectShop();
    const r = await t.call('search_customers', { group_id: 1 });
    expect(items(r)).toEqual([
      expect.objectContaining({ customer_id: 3, website_id: 2, store_view_id: 2 }),
      expect.objectContaining({ customer_id: 1, group_id: 1 }),
    ]);
    expect(Object.keys(items(r)[0] as Row)).not.toContain('email');
    expect(r.text).toContain('Customer data is hidden');
    const one = await t.call('get_customer', { customer_id: 1 });
    expect(one.structured).toMatchObject({ customer: { customer_id: 1, group: 'General' } });
    expect(one.structured).not.toHaveProperty('addresses');
    for (const q of [...r.requests, ...one.requests].filter((x) => x.path.includes('customers')))
      expect(q.query.get('fields')).toBe(
        'items[id,group_id,website_id,store_id,created_at,updated_at],total_count',
      );
  });

  it.each([
    ['search_customers', { email: 'ada@example.com' }],
    ['search_customers', { last_name: 'Exa' }],
    ['get_customer', { email: 'ada@example.com' }],
  ])('%s refuses %j without permission, before any request', async (name, args) => {
    const r = await (await connectShop()).call(name, args);
    expect(r.text).toMatch(/^SAB_INPUT_INVALID: This connection does not allow customer data/);
    expect(r.text).not.toMatch(/ada@|Exa/);
    expect(r.requests).toHaveLength(0);
  });

  it('with permission shows name, e-mail and addresses, never birthday or tax number', async () => {
    const t = await connectShop(PERSONAL);
    expect(items(await t.call('search_customers', { last_name: 'xamp' }))).toMatchObject([
      { customer_id: 1, name: 'Ada Example', email: 'ada@example.com' },
    ]);
    const r = await t.call('get_customer', { email: 'ADA@example.com' });
    // The invented store compares by case; the real ones do not.
    expect(r.isError).toBe(true);
    const one = await t.call('get_customer', { email: 'ada@example.com' });
    expect(one.structured).toMatchObject({
      customer: { name: 'Ada Example' },
      addresses: [{ city: 'Vienna', region: 'Wien', default_for: 'billing, shipping' }],
    });
    expect(one.text + JSON.stringify(one.structured)).not.toMatch(/1990|TAX-SECRET|NICK-SECRET/);
    for (const q of one.requests)
      expect(q.query.get('fields')).not.toMatch(/dob|tax_?vat|vat_id|custom_attr/);
  });

  it('needs one way to name the customer, and says when an e-mail is not unique', async () => {
    const shop = twoSites();
    const rows = shop.lists['/customers/search'] as Row[];
    shop.lists['/customers/search'] = rows.map((r) => ({ ...r, email: 'ada@example.com' }));
    const t = await connectShop({ shop, ...PERSONAL });
    for (const args of [{}, { customer_id: 1, email: 'ada@example.com' }])
      expect((await t.call('get_customer', args)).text).toContain('either customer_id or email');
    expect((await t.call('get_customer', { email: 'ada@example.com' })).text).toContain('Several websites');
  });

  it('keeps to the store view that is named', async () => {
    const t = await connectShop();
    expect(items(await t.call('search_customers', { store_view: 'fr' }))).toMatchObject([{ customer_id: 3 }]);
    expect((await t.call('get_customer', { customer_id: 1, store_view: 'fr' })).text).toMatch(
      /^SAB_NOT_FOUND/,
    );
  });
});

describe('for a person limited to one website', () => {
  const connection = { storeLimit: { websites: ['base'], storeViews: [] }, customerData: true };
  const limited = () => connectShop({ shop: twoSites(), connection });

  it.each([
    [{ customer_id: 9601 }, { customer_id: 777 }],
    [{ email: 'qxz@example.com' }, { email: 'nobody@example.com' }],
  ])('a customer of another website %j answers like none', async (theirs, none) => {
    const t = await limited();
    const [a, b] = [await t.call('get_customer', theirs), await t.call('get_customer', none)];
    expect(a.text).toMatch(/^SAB_NOT_FOUND/);
    expect(b.text).toBe(a.text);
  });

  it('shows who has one store view of a website only the people who signed up there', async () => {
    const shop = twoSites();
    shop.views.push({ id: 3, code: 'base_de', website_id: 1, store_group_id: 1, is_active: 1 });
    const one = (shop.lists['/customers/search'] as Row[]).find((c) => c['id'] === 1) as Row;
    (shop.lists['/customers/search'] as Row[]).push({ ...one, id: 70, store_id: 3 });
    const ids = async (storeLimit: { websites: string[]; storeViews: string[] }) => {
      // By the number of pages nobody may learn that there are more people, or what they are called.
      const p = await connectShop({ shop, connection: { storeLimit, customerData: true } });
      const page = await p.call('search_customers', { last_name: 'Exa', limit: 1 });
      expect('nextCursor' in page.structured).toBe(storeLimit.websites.length > 0);
      const t = await connectShop({ shop, connection: { storeLimit } });
      const found = items(await t.call('search_customers')).map((c) => c['customer_id']);
      const direct = await t.call('get_customer', { customer_id: 70 });
      return [found.includes(1), found.includes(70), !direct.isError];
    };
    expect(await ids({ websites: [], storeViews: ['default'] })).toEqual([true, false, false]);
    expect(await ids({ websites: ['base'], storeViews: [] })).toEqual([true, true, true]);
    expect(await ids({ websites: ['base'], storeViews: ['qxz_view'] })).toEqual([true, true, true]);
  });

  it('ends when the store sends a customer of another website', async () => {
    const t = await connectShop({
      shop: twoSites(),
      connection,
      extra: (r) =>
        r.path.endsWith('/customers/search')
          ? [200, { items: [{ id: 9601, website_id: 9077, store_id: 1 }], total_count: 1 }]
          : undefined,
    });
    expect((await t.call('search_customers')).text).toMatch(/^SAB_UPSTREAM_ERROR/);
    expect((await t.call('get_customer', { customer_id: 9601 })).text).toMatch(/^SAB_NOT_FOUND/);
  });

  it('shows every group, without the ids of other websites', async () => {
    const r = await (await limited()).call('list_customer_groups');
    expect(items(r).find((g) => g['group_id'] === 8)).toEqual({
      group_id: 8,
      name: 'Partners',
      not_in_website_ids: [1],
    });
  });
});
