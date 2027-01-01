// SPDX-License-Identifier: Apache-2.0

import type { Row } from '../commerce/answer.ts';
import { ErrorCode } from '../errors.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { shapeResult } from '../output/result.ts';
import { CACHE_MODEL } from '../query-cache.ts';
import type { Pack } from '../registry.ts';
import { defineStoreTool } from '../store-tool.ts';
import { together } from '../together.ts';
import { facts, readProduct } from './catalog.ts';
import { attempt, list, num, recordIn, rowsIn, SKU, yes } from './shared.ts';

export const stockItem: Operation = defineOperation('stock.item', {
  rest: 'GET /V1/stockItems/{sku}',
  params: { sku: { type: 'string' } },
});
export const sourceItems: Operation = defineOperation('inventory.source_items', {
  rest: 'GET /V1/inventory/source-items',
  search: { sku: ['eq'] },
});
export const stocks: Operation = defineOperation(
  'inventory.stocks',
  { rest: 'GET /V1/inventory/stocks', search: {} },
  undefined,
  CACHE_MODEL,
);
export const salable: Operation = defineOperation('inventory.salable', {
  rest: 'GET /V1/inventory/get-product-salable-quantity/{sku}/{stock_id}',
  params: { sku: { type: 'string' }, stock_id: { type: 'integer' } },
});

/** A store may have many stocks; each takes a request. */
const MAX_STOCKS = 5;

const getStock = defineStoreTool({
  name: 'get_stock',
  title: 'Get stock of a product',
  description:
    'Read the stock of one SKU: quantity in each inventory source, quantity that can still be sold in each stock (open orders taken off), and the settings for backorders and minimum quantity. For price and attributes use get_product; for why it cannot be bought use diagnose_product. Not paged. Up to 8 store requests.',
  pack: 'stock',
  // With a limit the product is read first, and only the stocks of visible websites are shown (ADR-0017).
  storeScope: 'check',
  cost: 3 + MAX_STOCKS,
  needs: [stockItem],
  input: { sku: SKU },
  async handler(args, call) {
    const { sku } = args;
    const { visible } = call;
    // Before anything about its stock: a product of another website answers like a missing one.
    if (visible !== undefined) await readProduct(call, sku, ['sku']);
    const inAddress = !sku.includes('/');
    const [item, bySource, stockList] = await together([
      !inAddress
        ? undefined
        : call
            .run(stockItem, {
              params: { sku },
              fields: [
                'qty',
                'is_in_stock',
                'manage_stock',
                'backorders',
                'min_qty',
                'min_sale_qty',
                'max_sale_qty',
                'notify_stock_qty',
              ],
            })
            .then(recordIn),
      // Quantities per source are not shown with a limit, so they are not asked for.
      visible === undefined
        ? attempt(
            call
              .run(sourceItems, {
                fields: ['source_code', 'quantity', 'status'],
                filters: [{ field: 'sku', condition: 'eq', value: sku }],
                limit: 100,
              })
              .then(rowsIn),
          )
        : undefined,
      attempt(
        call
          .run(stocks, {
            fields: ['stock_id', 'name', 'extension_attributes.sales_channels.code'],
            limit: 100,
          })
          .then(rowsIn),
      ),
    ]);
    const notes: string[] = [];
    if (item === undefined)
      notes.push(
        'This SKU has a slash, so the store cannot be asked for its general quantity or for what can be sold.',
      );
    // The general figure is that of the source "default", whichever website it serves. It is only shown with a limit
    // where the store has no stocks at all.
    const oneStock = 'failed' in stockList && stockList.failed === ErrorCode.NotSupported;
    const general =
      item === undefined
        ? {}
        : {
            ...(visible === undefined || oneStock
              ? { in_stock: yes(item['is_in_stock']), quantity: item['qty'] }
              : {}),
            stock_is_managed: yes(item['manage_stock']),
            backorders: ['no', 'yes', 'yes, and the customer is told'][num(item['backorders'])] ?? 'unknown',
            out_of_stock_at: item['min_qty'],
            min_per_order: item['min_sale_qty'],
            max_per_order: item['max_sale_qty'],
            low_stock_notice_at: item['notify_stock_qty'],
          };
    const sources =
      bySource === undefined || 'failed' in bySource
        ? []
        : bySource.value.rows.map((r) => ({
            source: r['source_code'],
            quantity: r['quantity'],
            in_stock: yes(r['status']),
          }));
    if (bySource === undefined) {
      notes.push('Quantities per inventory source are not shown with your limit to some stores.');
      if ('failed' in stockList)
        notes.push(`The stocks could not be read (${stockList.failed}): how much can be sold is not known.`);
    } else if ('failed' in bySource && 'failed' in stockList)
      notes.push(
        `Inventory sources could not be read (${bySource.failed}): the store does not use them, or the credential has no permission. Only the general figure is shown.`,
      );
    else if ('failed' in bySource)
      notes.push(`The sources could not be read (${bySource.failed}), so they are not known.`);
    else if ('failed' in stockList)
      notes.push(`The stocks could not be read (${stockList.failed}): how much can be sold is not known.`);
    if (sources.length > 1 || sources.some((s) => s.source !== 'default'))
      notes.push(
        'This product is kept in several sources, or in another one than "default". The general quantity only follows the source "default": use the sources and stocks instead.',
      );
    if (item !== undefined && !yes(item['manage_stock']))
      notes.push('Stock is not managed for this product: it can be sold without any.');

    const channels = (s: Row): unknown[] =>
      list((s['extension_attributes'] as Row | undefined)?.['sales_channels'])
        .map((c) => c['code'])
        .filter((c) => visible === undefined || visible.websiteCodes.includes(c as string));
    const known =
      !inAddress || 'failed' in stockList
        ? []
        : stockList.value.rows.filter((s) => visible === undefined || channels(s).length > 0);
    if (known.length > MAX_STOCKS)
      notes.push(
        `The store has ${known.length} stocks; the quantity that can be sold is shown for ${MAX_STOCKS} of them.`,
      );
    const failures = new Set<string>();
    const perStock = await together(
      known.slice(0, MAX_STOCKS).map(async (s): Promise<Row> => {
        const got = await attempt(
          call
            .run(salable, { params: { sku, stock_id: num(s['stock_id']) }, fields: ['value'] })
            .then(recordIn),
        );
        if ('failed' in got) failures.add(got.failed);
        return {
          stock: s['name'],
          stock_id: s['stock_id'],
          websites: channels(s),
          can_be_sold: 'failed' in got ? undefined : got.value['value'],
        };
      }),
    );
    // The store refuses the question itself for a product that has no stock there.
    const noFigure = [ErrorCode.UpstreamRejected, ErrorCode.NotFound].filter((c) => failures.delete(c));
    if (noFigure.length > 0)
      notes.push(
        'An empty can_be_sold can mean that the product is not in that stock, or that its type has no stock of its own, such as configurable.',
      );
    if (failures.size > 0)
      notes.push(
        `How much can be sold could not be read (${[...failures].join(', ')}): where it is empty it is not known.`,
      );
    return shapeResult(call.ctx, {
      summary: `Stock of one product in ${visible === undefined ? `${sources.length} source(s) and ` : ''}${perStock.length} stock(s), ${call.where}.`,
      notes,
      blocks: [
        { source: 'general', rows: facts(general), columns: ['field', 'value'] },
        { source: 'sources', rows: sources, columns: ['source', 'quantity', 'in_stock'] },
        { source: 'stocks', rows: perStock, columns: ['stock', 'stock_id', 'websites', 'can_be_sold'] },
      ],
      structured: { sku, general, sources, stocks: perStock },
    });
  },
});

export const stockPack: Pack = {
  id: 'stock',
  title: 'Stock and inventory sources',
  byDefault: true,
  tools: [getStock],
};
