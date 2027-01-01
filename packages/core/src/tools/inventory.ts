// SPDX-License-Identifier: Apache-2.0
// Inventory sources of the whole store (ADR-0021). One product is the job of get_stock.
import { z } from 'zod';
import type { Row } from '../commerce/answer.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { shapeResult } from '../output/result.ts';
import { CACHE_MODEL } from '../query-cache.ts';
import type { Pack } from '../registry.ts';
import { defineStoreTool } from '../store-tool.ts';
import { together } from '../together.ts';
import type { Access } from './access.ts';
import { attempt, filtersFrom, list, num, PAGE, pageResult, rowsIn, yes } from './shared.ts';
import { stocks } from './stock.ts';

export const sources: Operation = defineOperation(
  'inventory.sources',
  { rest: 'GET /V1/inventory/sources', search: {}, sort: ['source_code'] },
  undefined,
  CACHE_MODEL,
);
export const stockSources: Operation = defineOperation(
  'inventory.stock_sources',
  { rest: 'GET /V1/inventory/stock-source-links', search: {} },
  undefined,
  CACHE_MODEL,
);
export const sourceQuantities: Operation = defineOperation('inventory.source_quantities', {
  rest: 'GET /V1/inventory/source-items',
  search: { source_code: ['eq'], quantity: ['lteq'], status: ['eq'] },
  sort: ['quantity', 'source_item_id'],
});

const listSources = defineStoreTool({
  name: 'list_sources',
  title: 'List inventory sources',
  description:
    'List the warehouses and other places that hold inventory (sources): whether each is enabled, its country, and which stock and websites it delivers to, by priority. For the quantities of one product use get_stock; for products that run out use list_low_stock. Not paged.',
  pack: 'inventory',
  storeScope: 'hidden',
  cost: 3,
  needs: [sources],
  input: {},
  async handler(_args, call) {
    const [places, stockList, links] = await together([
      call
        .run(sources, {
          fields: [
            'source_code',
            'name',
            'enabled',
            'country_id',
            'region',
            'extension_attributes.is_pickup_location_active',
          ],
          sort: { field: 'source_code', direction: 'ASC' },
          limit: 100,
        })
        .then(rowsIn),
      attempt(
        call
          .run(stocks, {
            fields: ['stock_id', 'name', 'extension_attributes.sales_channels.code'],
            limit: 100,
          })
          .then(rowsIn),
      ),
      attempt(
        call.run(stockSources, { fields: ['stock_id', 'source_code', 'priority'], limit: 100 }).then(rowsIn),
      ),
    ]);
    const notes: string[] = [];
    const known = 'failed' in links ? [] : links.value.rows;
    if ('failed' in links)
      notes.push(
        `Which source belongs to which stock could not be read (${links.failed}), so it is not known.`,
      );
    if ('failed' in stockList)
      notes.push(`The stocks could not be read (${stockList.failed}), so their websites are not known.`);
    if (places.hasMore) notes.push('The store has more sources: only 100 are shown.');
    if ('value' in stockList && stockList.value.hasMore)
      notes.push('The store has more stocks: only 100 are shown.');
    if ('value' in links && links.value.hasMore)
      notes.push('The store has more links of sources to stocks than were read: some may be missing here.');
    const items = places.rows.map((s) => ({
      source: s['source_code'],
      name: s['name'],
      enabled: yes(s['enabled']),
      country: s['country_id'],
      region: s['region'],
      pickup_location: yes((s['extension_attributes'] as Row | undefined)?.['is_pickup_location_active']),
      stock_ids:
        'failed' in links
          ? undefined
          : known.filter((l) => l['source_code'] === s['source_code']).map((l) => l['stock_id']),
    }));
    const stockRows = ('failed' in stockList ? [] : stockList.value.rows).map((s) => ({
      stock_id: s['stock_id'],
      stock: s['name'],
      websites: list((s['extension_attributes'] as Row | undefined)?.['sales_channels']).map(
        (c) => c['code'],
      ),
      sources_by_priority:
        'failed' in links
          ? undefined
          : known
              .filter((l) => num(l['stock_id']) === num(s['stock_id']))
              .sort((a, b) => num(a['priority']) - num(b['priority']))
              .map((l) => l['source_code']),
    }));
    return shapeResult(call.ctx, {
      summary: (shown) =>
        `${shown(items)} source(s) and ${shown(stockRows)} stock(s), ${call.where}. They are the same for the whole store.`,
      notes,
      blocks: [
        {
          source: 'sources',
          rows: items,
          columns: ['source', 'name', 'enabled', 'country', 'region', 'pickup_location', 'stock_ids'],
        },
        {
          source: 'stocks',
          rows: stockRows,
          columns: ['stock_id', 'stock', 'websites', 'sources_by_priority'],
        },
      ],
      structured: { items, stocks: stockRows },
    });
  },
});

/** Without a number in the question. */
const LOW = 5;

const listLowStock = defineStoreTool({
  name: 'list_low_stock',
  title: 'List products low in stock',
  description:
    'List the products (SKUs) that are running out or almost out of stock and may need to be reordered: at most some quantity left in a source, lowest first, for one source or all. It is the raw count on the shelf; for what can still be sold of one SKU, with open orders taken off, use get_stock. Paged: pass nextCursor back as cursor.',
  pack: 'inventory',
  storeScope: 'hidden',
  cost: 1,
  needs: [sourceQuantities],
  input: {
    quantity_to: z
      .number()
      .min(0)
      .max(1_000_000)
      .optional()
      .describe(`At most this many left. Default ${LOW}`),
    source: z
      .string()
      .regex(/^[\w.-]{1,255}$/, 'must be a source code')
      .optional()
      .describe('Code of one source, from list_sources. Default: all'),
    in_stock: z.boolean().optional().describe('Only those marked as in stock there, or as out of stock'),
    ...PAGE,
  },
  handler: (args, call) => {
    const most = args.quantity_to ?? LOW;
    return pageResult(call, {
      tool: 'list_low_stock',
      noun: 'source quantities',
      op: sourceQuantities,
      args,
      input: {
        fields: ['sku', 'source_code', 'quantity', 'status'],
        filters: filtersFrom(
          {
            ...args,
            quantity_to: most,
            in_stock: args.in_stock === undefined ? undefined : args.in_stock ? 1 : 0,
          },
          [
            ['quantity_to', 'quantity', 'lteq'],
            ['source', 'source_code', 'eq'],
            ['in_stock', 'status', 'eq'],
          ],
        ),
        // Many rows have the same quantity: without a second field pages would overlap.
        sort: { field: 'quantity', direction: 'ASC', tieBy: 'source_item_id' },
      },
      columns: ['sku', 'source', 'quantity', 'in_stock'],
      row: (r) => ({
        sku: r['sku'],
        source: r['source_code'],
        quantity: r['quantity'],
        in_stock: yes(r['status']),
      }),
      notes: [
        `A quantity of ${most} or less in one source, whatever the other sources hold. Open orders are not taken off: get_stock says what can still be sold.`,
        'Disabled products, and products whose stock is not managed, are in the list too.',
      ],
    });
  },
});

export const inventoryAccess: readonly Access[] = [
  {
    permission: 'Stores > Inventory > Sources',
    pack: 'inventory',
    tools: ['list_sources', 'list_low_stock'],
    op: sources,
    input: { fields: ['source_code'], limit: 1 },
    optional: true,
  },
  {
    permission: 'Stores > Inventory > Stocks',
    pack: 'inventory',
    tools: ['list_sources'],
    op: stocks,
    input: { fields: ['stock_id'], limit: 1 },
    optional: true,
  },
  {
    permission: 'Stores > Inventory > Stocks > Source to Stock Assigning',
    pack: 'inventory',
    tools: ['list_sources'],
    op: stockSources,
    input: { fields: ['stock_id'], limit: 1 },
    optional: true,
  },
];

export const inventoryPack: Pack = {
  id: 'inventory',
  title: 'Sources, stocks and low stock',
  byDefault: false,
  tools: [listSources, listLowStock],
};
