// SPDX-License-Identifier: Apache-2.0
// Two questions that take several reads and some knowledge of the platform. Each check says pass, attention, fail or
// unknown, and never guesses: what could not be read is unknown.

import { adminLinks } from '../commerce/admin-links.ts';
import type { Row } from '../commerce/answer.ts';
import { connectionKey } from '../commerce/connection.ts';
import { hasModule } from '../commerce/profile.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { defineOperation } from '../extensions/manifest.ts';
import type { Pack } from '../registry.ts';
import { defineStoreTool } from '../store-tool.ts';
import { together } from '../together.ts';
import { categoriesUnder, categoryIds, product, readProduct } from './catalog.ts';
import { oneOrder, orders, WHICH_ORDER } from './orders.ts';
import {
  attempt,
  type Check,
  diagnosis,
  list,
  num,
  recordIn,
  rowsIn,
  SKU,
  storeViews,
  type Verdict,
  yes,
} from './shared.ts';
import { stockItem } from './stock.ts';

/** On the Cloud Service the query has the same name and another form (ADR-0022). */
const shown = defineOperation(
  'storefront.product',
  {
    graphql:
      'query ($sku: String!) { products(filter: {sku: {eq: $sku}}) { total_count items { sku stock_status price_range { minimum_price { final_price { value currency } } } } } }',
    params: { sku: { type: 'string' } },
    answer: { rows: 'data.products.items', total: 'data.products.total_count' },
  },
  ['self-managed'],
);

/** Types whose price and stock come from the products inside them. */
const COMPOSITE = new Set(['configurable', 'bundle', 'grouped']);

const check = (name: string, result: Verdict, detail: string): Check => ({ check: name, result, detail });

const diagnoseProduct = defineStoreTool({
  name: 'diagnose_product',
  live: true,
  title: 'Diagnose a product',
  description:
    'Explain why a shopper cannot see or buy a product in a store view: checks status, visibility, website, categories, price and stock, and compares them with what the storefront really answers to a guest (not on Adobe Commerce as a Cloud Service). Use get_product to see plain values, and get_stock for quantities. Not paged. Up to 4 store requests.',
  pack: 'diagnostics',
  storeScope: 'check',
  cost: 4,
  needs: [product],
  input: { sku: SKU },
  async handler(args, call) {
    const { sku } = args;
    // The id is only asked for to link the product.
    const linked = call.connection.storeAdminUrl === undefined ? [] : ['id'];
    const p = await readProduct(call, sku, [
      ...linked,
      'sku',
      'type_id',
      'status',
      'visibility',
      'price',
      'extension_attributes.website_ids',
      'extension_attributes.category_links.category_id',
      'custom_attributes',
    ]);
    const { visible } = call;
    const chosen = visible?.view;
    const [views, stock, storefront] = await together([
      chosen !== undefined
        ? undefined
        : attempt(
            call.run(storeViews, { fields: ['code', 'website_id', 'is_active'], limit: 100 }).then(rowsIn),
          ),
      // With a limit the general figures are not read: they may be those of another website's source.
      attempt(
        visible !== undefined || sku.includes('/')
          ? Promise.reject(new SabError(ErrorCode.NotSupported, 'A slash cannot go into the address.'))
          : call
              .run(stockItem, {
                params: { sku },
                fields: ['qty', 'is_in_stock', 'manage_stock', 'backorders'],
              })
              .then(recordIn),
      ),
      attempt(
        call
          .run(shown, {
            params: { sku },
            fields: ['sku', 'stock_status', 'price_range.minimum_price.final_price'],
            limit: 5,
          })
          .then(rowsIn),
      ),
    ]);
    const checks: Check[] = [];
    const more = (p['extension_attributes'] ?? {}) as Row;
    const composite = COMPOSITE.has(String(p['type_id']));

    checks.push(
      num(p['status']) === 1
        ? check('status', 'pass', 'The product is enabled.')
        : check('status', 'fail', 'The product is disabled in this store view.'),
    );
    const visibility = num(p['visibility']);
    checks.push(
      visibility === 4
        ? check('visibility', 'pass', 'Visible in the catalog and in search.')
        : visibility === 2
          ? check('visibility', 'attention', 'Visible in the catalog only: search does not find it.')
          : visibility === 3
            ? check('visibility', 'attention', 'Visible in search only: categories do not list it.')
            : check(
                'visibility',
                'fail',
                'Not visible individually: shoppers only reach it as a variant or part of another product.',
              ),
    );

    const websiteIds = Array.isArray(more['website_ids'])
      ? (more['website_ids'] as unknown[])
          .map(num)
          .filter((id) => visible === undefined || visible.websiteIds.includes(id))
      : undefined;
    const view: Row | undefined =
      chosen !== undefined
        ? { website_id: chosen.websiteId, is_active: chosen.active }
        : views === undefined || 'failed' in views
          ? undefined
          : views.value.rows.find((v) => v['code'] === call.storeView);
    if (websiteIds === undefined)
      checks.push(check('website', 'unknown', 'The store does not say which websites it is in.'));
    else if (websiteIds.length === 0)
      checks.push(check('website', 'fail', 'The product is not in any website.'));
    else if (view === undefined)
      checks.push(
        call.storeView === undefined
          ? check(
              'website',
              'pass',
              `In ${websiteIds.length} website(s). Name a store_view to check that one.`,
            )
          : check('website', 'unknown', 'The website of this store view could not be read.'),
      );
    else
      checks.push(
        websiteIds.includes(num(view['website_id']))
          ? check('website', 'pass', 'The product is in the website of this store view.')
          : check('website', 'fail', 'The product is not in the website of this store view.'),
      );
    if (view !== undefined && !yes(view['is_active']))
      checks.push(check('store view', 'fail', 'The store view itself is not active.'));

    // With a limit only the tree of this store view counts: other categories belong to other stores.
    const assigned =
      chosen === undefined
        ? { value: categoryIds(p) }
        : await attempt(
            categoriesUnder(
              call,
              categoryIds(p),
              chosen.rootCategoryId === undefined ? [] : [chosen.rootCategoryId],
            ),
          );
    if ('failed' in assigned)
      checks.push(check('categories', 'unknown', `The categories could not be read (${assigned.failed}).`));
    else
      checks.push(
        assigned.value.length > 0
          ? check('categories', 'pass', `In ${assigned.value.length} category(ies).`)
          : check('categories', 'attention', 'In no category: only search or a direct link leads to it.'),
      );
    if (composite) checks.push(check('price', 'pass', 'The price comes from the products inside it.'));
    else
      checks.push(
        num(p['price']) > 0
          ? check('price', 'pass', 'It has a price.')
          : check('price', 'attention', 'The price is zero or not set.'),
      );

    const notes: string[] = [];
    const seen =
      'failed' in storefront
        ? undefined
        : storefront.value.rows.find((r) => String(r['sku']).toLowerCase() === sku.toLowerCase());
    if (visible !== undefined) {
      const status = seen?.['stock_status'];
      checks.push(
        status === 'IN_STOCK'
          ? check('stock', 'pass', 'The storefront of this store view shows it in stock.')
          : status === 'OUT_OF_STOCK'
            ? check('stock', 'fail', 'The storefront of this store view shows it as out of stock.')
            : check('stock', 'unknown', 'Its stock is not known here: see get_stock.'),
      );
    } else if ('failed' in stock)
      checks.push(check('stock', 'unknown', `The stock could not be read (${stock.failed}).`));
    else {
      const s = stock.value;
      if (!yes(s['manage_stock']))
        checks.push(check('stock', 'pass', 'Stock is not managed: it can always be sold.'));
      else if (!yes(s['is_in_stock']))
        // The general mark only follows the source "default": it is wrong where a product is kept in others.
        checks.push(
          'failed' in storefront || seen?.['stock_status'] === 'IN_STOCK'
            ? check(
                'stock',
                'attention',
                'The general mark says out of stock. With several sources it can be wrong: see get_stock.',
              )
            : check('stock', 'fail', 'Marked as out of stock.'),
        );
      else if (!composite && num(s['qty']) <= 0 && num(s['backorders']) === 0)
        checks.push(
          check('stock', 'attention', 'Marked as in stock, but the general quantity is zero: see get_stock.'),
        );
      else checks.push(check('stock', 'pass', 'Marked as in stock.'));
    }

    if ('failed' in storefront)
      checks.push(
        check(
          'storefront',
          'unknown',
          call.connection.platform === 'saas'
            ? 'On Adobe Commerce as a Cloud Service this server does not compare with the storefront yet.'
            : `GraphQL did not answer (${storefront.failed}), so what a shopper sees is not known.`,
        ),
      );
    else {
      if (seen === undefined) {
        checks.push(check('storefront', 'fail', 'The storefront does not return this product to a guest.'));
        if (!checks.some((c) => c.result === 'fail' && c.check !== 'storefront')) {
          notes.push(
            'The settings that were checked do not explain it. Usual causes: the search index is old (reindex), a category or product permission, or a parent product.',
          );
          if (
            hasModule(
              call.ctx.toolset?.profiles?.get(connectionKey(call.connection)),
              'Magento_SharedCatalog',
            ) === true
          )
            notes.push(
              'This store has shared catalogs (B2B): the product may be missing from the public one.',
            );
        }
      } else if (seen['stock_status'] === 'OUT_OF_STOCK')
        checks.push(
          check(
            'storefront',
            'fail',
            'The storefront shows it as out of stock: see get_stock for the quantity that can be sold.',
          ),
        );
      else checks.push(check('storefront', 'pass', 'The storefront shows it to a guest, in stock.'));
    }
    return diagnosis(
      call,
      'one product',
      checks,
      notes,
      { sku },
      adminLinks(call.connection, [['product', p['id']]]),
    );
  },
});

const VIRTUAL = new Set(['virtual', 'downloadable']);

interface Line {
  readonly toInvoice: number;
  readonly toShip: number;
  /** Part was shipped and part refunded, and only some versions of the platform count something as left. */
  readonly unclear: boolean;
}

const isVirtual = (i: Row): boolean => yes(i['is_virtual']) || VIRTUAL.has(String(i['product_type']));
const left = (i: Row, ...done: number[]): number =>
  Math.max(0, num(i['qty_ordered']) - num(i['qty_canceled']) - done.reduce((a, b) => a + b, 0));
const unInvoiced = (i: Row): number => left(i, num(i['qty_invoiced']));
/** Mage-OS 4.2 and Adobe Commerce 2.4.9 take off both; some patch versions take off the larger one. */
const unShipped = (i: Row): number => left(i, num(i['qty_shipped']), num(i['qty_refunded']));
const unShippedAtMost = (i: Row): number => left(i, Math.max(num(i['qty_shipped']), num(i['qty_refunded'])));

/** What is still to invoice and to ship, by the rules of the platform. */
function openLines(items: readonly Row[]): Line[] {
  return items
    .filter((i) => !i['parent_item_id'])
    .map((i) => {
      const parts = items.filter((x) => x['parent_item_id'] === i['item_id']);
      // A bundle is shipped whole or in parts: either way of counting may reach zero first.
      const open = (count: (x: Row) => number, those: readonly Row[]) =>
        parts.length === 0
          ? count(i)
          : Math.min(
              count(i),
              those.reduce((n, x) => n + count(x), 0),
            );
      const goods = parts.filter((x) => !isVirtual(x));
      const toShip = isVirtual(i) ? 0 : open(unShipped, goods);
      return {
        toInvoice: open(unInvoiced, parts),
        toShip,
        unclear: !isVirtual(i) && toShip === 0 && open(unShippedAtMost, goods) > 0,
      };
    });
}

const DAY_MS = 86_400_000;

const diagnoseOrder = defineStoreTool({
  name: 'diagnose_order',
  live: true,
  title: 'Diagnose an order',
  description:
    'Explain why an order is stuck or what it is waiting for: on hold, payment review, payment, invoice or shipment, and for how many days nothing changed. For its content use get_order, and for tracking numbers list_order_documents. Not paged.',
  pack: 'diagnostics',
  storeScope: 'check',
  views: 'filter',
  cost: 2,
  needs: [orders],
  input: WHICH_ORDER,
  async handler(args, call) {
    const o = await oneOrder(args, call, [
      'entity_id',
      'increment_id',
      'state',
      'status',
      'hold_before_state',
      'updated_at',
      'grand_total',
      'total_paid',
      'total_due',
      'total_refunded',
      'items.item_id',
      'items.parent_item_id',
      'items.product_type',
      'items.is_virtual',
      'items.qty_ordered',
      'items.qty_invoiced',
      'items.qty_shipped',
      'items.qty_refunded',
      'items.qty_canceled',
    ]);
    const state = String(o['state'] ?? '');
    const lines = openLines(list(o['items']));
    const toInvoice = lines.filter((l) => l.toInvoice > 0).length;
    const toShip = lines.filter((l) => l.toShip > 0).length;
    const unclear = lines.filter((l) => l.unclear).length;
    const checks: Check[] = [];
    const notes: string[] = [];
    const over = state === 'complete' || state === 'closed' || state === 'canceled';

    if (state === '')
      checks.push(check('state', 'unknown', 'The store does not give the state of this order.'));
    else if (state === 'holded')
      checks.push(check('state', 'fail', 'On hold: a person or a rule stopped it, and it must be released.'));
    else if (state === 'payment_review')
      checks.push(
        check(
          'state',
          'fail',
          'In payment review: the payment must be accepted or denied first, often because of a fraud check.',
        ),
      );
    else if (state === 'pending_payment')
      checks.push(
        check(
          'state',
          'attention',
          'Waiting for the payment provider to confirm. Unpaid ones are canceled after a time.',
        ),
      );
    else if (state === 'new')
      checks.push(check('state', 'attention', 'New: nothing was invoiced or shipped yet.'));
    else if (over)
      checks.push(check('state', 'pass', `Finished: ${state === 'closed' ? 'refunded and closed' : state}.`));
    else checks.push(check('state', 'pass', 'In progress.'));

    if (state === 'canceled' || state === 'closed')
      notes.push('Nothing more happens to an order in this state.');
    else {
      const due = num(o['total_due']);
      checks.push(
        due > 0
          ? check(
              'payment',
              'attention',
              'There is an amount to pay: not captured yet, or paid outside the store.',
            )
          : check('payment', 'pass', 'Nothing left to pay.'),
        toInvoice > 0
          ? check('invoice', 'attention', `${toInvoice} of ${lines.length} line(s) are not fully invoiced.`)
          : check('invoice', 'pass', 'Every line is invoiced.'),
        toShip > 0
          ? check('shipment', 'attention', `${toShip} of ${lines.length} line(s) are not fully shipped.`)
          : unclear > 0
            ? check(
                'shipment',
                'unknown',
                `${unclear} line(s) were partly shipped and partly refunded. If the refund was for units already sent, something is left to ship.`,
              )
            : check('shipment', 'pass', 'Nothing left to ship.'),
      );
      if (state === 'complete' && (toInvoice > 0 || toShip > 0 || due > 0))
        notes.push(
          'The order is complete although something is open: a person or an integration set the state by hand.',
        );
      if (state === 'processing' && toInvoice === 0 && toShip === 0 && unclear === 0)
        notes.push(
          'Everything is invoiced and shipped, but the state is still processing: look for an error of the last shipment or an integration.',
        );
    }
    const changed = Date.parse(`${String(o['updated_at'] ?? '').replace(' ', 'T')}Z`);
    if (Number.isNaN(changed))
      checks.push(check('last change', 'unknown', 'The store does not say when it last changed.'));
    else {
      const days = Math.max(0, Math.floor((call.ctx.clock.now() - changed) / DAY_MS));
      checks.push(
        check(
          'last change',
          !over && days >= 7 ? 'attention' : 'pass',
          days === 0 ? 'Changed in the last 24 hours.' : `Nothing changed for ${days} day(s).`,
        ),
      );
    }
    return diagnosis(
      call,
      'one order',
      checks,
      notes,
      {
        order_number: o['increment_id'],
        order_id: o['entity_id'],
        state: o['state'],
        status: o['status'],
      },
      adminLinks(call.connection, [['order', o['entity_id'], o['increment_id']]]),
    );
  },
});

export const diagnosticsPack: Pack = {
  id: 'diagnostics',
  title: 'Diagnoses of products and orders',
  byDefault: true,
  tools: [diagnoseProduct, diagnoseOrder],
};
