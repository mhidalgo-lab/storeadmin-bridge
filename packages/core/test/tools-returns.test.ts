// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { connectShop, type ShopResult, shopData, twoSites } from './harness/shop.ts';

type Row = Record<string, unknown>;
const items = (r: ShopResult) => r.structured['items'] as Row[];

describe('returns', () => {
  it('are found by status, order and day, newest first', async () => {
    const t = await connectShop();
    expect(items(await t.call('search_returns')).map((r) => r['return_id'])).toEqual([1, 2, 3]);
    expect(items(await t.call('search_returns', { status: 'closed' }))).toMatchObject([
      { return_number: '700000002', order_number: '000000003', units: 1 },
    ]);
    expect(items(await t.call('search_returns', { order_number: '000000004' }))).toHaveLength(1);
    expect(items(await t.call('search_returns', { requested_to: '2026-05-10' }))).toMatchObject([
      { return_id: 3 },
    ]);
    expect(items(await t.call('search_returns', { store_view: 'fr' }))).toMatchObject([{ return_id: 2 }]);
  });

  it('show lines with labels and products, and tracking', async () => {
    const r = await (await connectShop()).call('get_return', { return_number: '700000001' });
    expect(r.structured).toMatchObject({
      return: { return_id: 1, status: 'pending', order_number: '000000002' },
      lines: [
        {
          sku: 'MUG-1',
          reason: 'Wrong color',
          condition: 'Damaged',
          resolution: 'Refund',
          requested: 1,
        },
      ],
      tracking: [{ carrier: 'Post', number: 'BACK-1' }],
    });
    expect(r.structured).not.toHaveProperty('comments');
    // What nobody filled in is not zero.
    expect((r.structured['lines'] as Row[])[0]?.['approved']).toBeUndefined();
  });

  it('show comments and e-mail where the connection allows customer data', async () => {
    const t = await connectShop({ connection: { customerData: true } });
    expect((await t.call('get_return', { return_id: 1 })).structured).toMatchObject({
      return: { customer_email: 'ada@example.com' },
      comments: [{ by: 'customer', comment: 'Ada: it is broken' }],
    });
  });

  it('is not an empty one when it does not exist, nor another one', async () => {
    const t = await connectShop();
    const r = await t.call('get_return', { return_id: 77 });
    expect(r.text).toMatch(/^SAB_NOT_FOUND/);
    expect(r.requests.map((q) => q.path)).toEqual(['/rest/V1/returns']);
    const shop = shopData();
    const careless = await connectShop({
      shop,
      extra: (q) =>
        q.path.endsWith('/returns') ? [200, { items: shop.lists['/returns'], total_count: 3 }] : undefined,
    });
    expect((await careless.call('get_return', { return_id: 77 })).text).toMatch(/^SAB_NOT_FOUND/);
    for (const args of [{}, { return_id: 1, return_number: '700000001' }])
      expect((await t.call('get_return', args)).text).toContain('either return_number or return_id');
  });

  it('says when a number is not unique', async () => {
    const shop = shopData();
    (shop.lists['/returns'] as Row[])[1] = {
      ...(shop.lists['/returns']?.[1] as Row),
      increment_id: '700000001',
    };
    const r = await (await connectShop({ shop })).call('get_return', { return_number: '700000001' });
    expect(r.text).toContain('Several store views');
  });

  it('shows ids where labels and order cannot be read', async () => {
    const t = await connectShop({
      extra: (r) =>
        /returnsAttributeMetadata$|\/orders$/.test(r.path) ? [403, { message: 'no' }] : undefined,
    });
    const r = await t.call('get_return', { return_id: 1 });
    expect(r.structured['lines']).toMatchObject([{ order_item_id: 1, reason: '10' }]);
    expect(r.text).toContain('their ids are shown');
    expect(r.text).toContain('The order could not be read');
  });

  it('of another website answers like none for a person with a limit', async () => {
    const t = await connectShop({
      shop: twoSites(),
      connection: { storeLimit: { websites: ['base'], storeViews: [] } },
    });
    const theirs = await t.call('get_return', { return_id: 9601 });
    expect(theirs.text).toMatch(/^SAB_NOT_FOUND/);
    expect((await t.call('get_return', { return_id: 777 })).text).toBe(theirs.text);
  });
});
