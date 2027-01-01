// SPDX-License-Identifier: Apache-2.0
import { PACK_FIXTURES } from './packs/index.ts';

type Row = Record<string, unknown>;

/** One call of each tool that works, the most expensive way. */
export const CALLS: ReadonlyArray<readonly [string, Row]> = [
  ['whoami', {}],
  ['list_stores', {}],
  ['search_products', { name: 'm' }],
  ['get_product', { sku: 'MUG-1' }],
  ['list_categories', {}],
  ['get_attribute', { code: 'color' }],
  ['search_orders', { store_view: 'default' }],
  ['get_order', { order_id: 1, store_view: 'default' }],
  ['list_order_documents', { order_number: '000000002', store_view: 'default' }],
  ['get_stock', { sku: 'MUG-1' }],
  ['diagnose_product', { sku: 'MUG-1', store_view: 'default' }],
  ['diagnose_order', { order_id: 1, store_view: 'default' }],
  ...PACK_FIXTURES.flatMap((p) => p.calls),
];
