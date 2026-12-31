// SPDX-License-Identifier: Apache-2.0
// Imports write many rows in one second. A database gives rows with the same value in any order, so a list sorted by time
// or position alone repeats some on the next page and loses others. The invented store does that too.
import { describe, expect, it } from 'vitest';
import { connectShop, type Shop, shopData } from './harness/shop.ts';

type Row = Record<string, unknown>;
const AT = '2026-05-01 10:00:00';
/** Seven rows like the first one, with nothing but their ids to tell them apart. */
const seven = (rows: readonly Row[] | undefined, over: (id: number) => Row): Row[] =>
  Array.from({ length: 7 }, (_, i) => ({ ...(rows?.[0] as Row), ...over(i + 8) }));

const CASES: ReadonlyArray<[string, Row, string, (shop: Shop) => void]> = [
  [
    'search_products',
    {},
    'sku',
    (s) => {
      s.products = seven(s.products, (id) => ({
        id,
        entity_id: id,
        sku: `CUP-${id}`,
        updated_at: AT,
      })) as never;
    },
  ],
  [
    'search_orders',
    {},
    'order_id',
    (s) => {
      s.orders = seven(s.orders, (id) => ({ entity_id: id, increment_id: `${id}`, created_at: AT })) as never;
    },
  ],
  [
    'list_categories',
    {},
    'id',
    (s) => {
      s.categories = seven(s.categories, (id) => ({ id, position: 1 })) as never;
    },
  ],
  [
    'search_customers',
    {},
    'customer_id',
    (s) => {
      const path = '/customers/search';
      s.lists[path] = seven(s.lists[path], (id) => ({ id, created_at: AT }));
    },
  ],
  [
    'search_content',
    { kind: 'page' },
    'id',
    (s) => {
      const path = '/cmsPage/search';
      s.lists[path] = seven(s.lists[path], (id) => ({ id, page_id: id, update_time: AT }));
    },
  ],
];

describe('pages of rows with the same time or position', () => {
  it.each(CASES)('%s shows each row once', async (name, args, key, fill) => {
    const shop = shopData();
    fill(shop);
    const t = await connectShop({ shop });
    const seen: unknown[] = [];
    let cursor: unknown;
    do {
      const r = await t.call(name, { ...args, limit: 3, ...(cursor === undefined ? {} : { cursor }) });
      expect(r.isError, r.text).toBe(false);
      seen.push(...((r.structured['items'] ?? r.structured['categories']) as Row[]).map((x) => x[key]));
      cursor = r.structured['nextCursor'];
    } while (cursor !== undefined);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });
});
