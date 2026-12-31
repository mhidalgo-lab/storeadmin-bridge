// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { connectShop, shopData } from './harness/shop.ts';

type Row = Record<string, unknown>;

describe('list_sources', () => {
  it('joins sources, stocks and websites, in order of priority, without contacts', async () => {
    const r = await (await connectShop()).call('list_sources');
    expect(r.structured).toMatchObject({
      items: [
        { source: 'default', enabled: true, pickup_location: false, stock_ids: [1] },
        { source: 'east', enabled: false, pickup_location: true, stock_ids: [1] },
      ],
      stocks: [{ stock_id: 1, websites: ['base'], sources_by_priority: ['east', 'default'] }],
    });
    for (const q of r.requests) expect(q.query.get('fields')).not.toMatch(/contact|phone|city/);
  });

  it.each([
    ['stock-source-links', /belongs to which stock could not be read \(SAB_UPSTREAM_FORBIDDEN\)/],
    ['stocks', /The stocks could not be read \(SAB_UPSTREAM_FORBIDDEN\)/],
  ])('says what is not known when %s is refused', async (path, words) => {
    const t = await connectShop({
      extra: (r) => (r.path.endsWith(`/inventory/${path}`) ? [403, { message: 'no' }] : undefined),
    });
    const r = await t.call('list_sources');
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(words);
    if (path !== 'stocks') expect((r.structured['items'] as Row[])[0]).not.toHaveProperty('stock_ids', []);
  });
});

describe('list_low_stock', () => {
  it('shows the lowest first, at most the quantity asked for', async () => {
    const shop = shopData();
    // One digit each: the fake store compares as text.
    (shop.sources[0] as Row)['quantity'] = 7;
    const t = await connectShop({ shop });
    const usual = await t.call('list_low_stock');
    expect(usual.structured['items']).toEqual([
      { sku: 'MUG-1', source: 'default', quantity: 0, in_stock: false },
    ]);
    expect(usual.text).toContain('A quantity of 5 or less in one source');
    const q = usual.requests[0]?.query;
    expect(q?.get('searchCriteria[sortOrders][0][direction]')).toBe('ASC');
    // A second field, so that rows with the same quantity keep their place between pages.
    expect(q?.get('searchCriteria[sortOrders][1][field]')).toBe('source_item_id');
  });

  it('filters by source and mark, and pages', async () => {
    const shop = shopData();
    // Same length: the fake store compares as text.
    shop.sources = ['1', '2', '3'].map((n) => ({
      sku: `S-${n}`,
      source_code: 'east',
      quantity: Number(n),
      status: 1,
    }));
    const t = await connectShop({ shop });
    const first = await t.call('list_low_stock', { source: 'east', limit: 2 });
    expect((first.structured['items'] as Row[]).map((i) => i['sku'])).toEqual(['S-1', 'S-2']);
    const cursor = first.structured['nextCursor'];
    const second = await t.call('list_low_stock', { source: 'east', cursor });
    expect((second.structured['items'] as Row[]).map((i) => i['sku'])).toEqual(['S-3']);
    expect((await t.call('list_low_stock', { in_stock: false })).text).toMatch(/^No source quantities found/);
    expect((await t.call('list_low_stock', { source: 'a b' })).text).toContain('must be a source code');
  });
});
