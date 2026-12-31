// SPDX-License-Identifier: Apache-2.0
// Changes to one product (ADR-0023): stock, price, and what it says. Behaviour of the platform: docs/RESEARCH.md.
import { z } from 'zod';
import type { Row } from '../commerce/answer.ts';
import { defineWriteOperation, type WriteOperation } from '../commerce/write-operation.ts';
import { ErrorCode, isSabError, SabError } from '../errors.ts';
import type { Pack } from '../registry.ts';
import { defineStoreWriteTool, type StoreCall } from '../store-tool.ts';
import type { ToolDefinition } from '../tool.ts';
import { DEFAULT_PRICE_CHANGE_PCT } from '../writes/memory.ts';
import type { PreviewChange, WriteConfirmation } from '../writes/types.ts';
import { attribute, product, products, readProduct } from './catalog.ts';
import { riskyContent } from './risky-content.ts';
import { attempt, list, num, recordIn, rowsIn, SKU, statusName, storeViews, yes } from './shared.ts';
import { sourceItems, stockItem } from './stock.ts';
import { configs } from './stores.ts';

const invalid = (message: string, hint?: string): SabError =>
  new SabError(ErrorCode.InputInvalid, message, hint === undefined ? {} : { hint });

/** A SKU is free text of the store: only one that looks like a code goes into our words. */
const skuName = (sku: string): string => (/^[\w.-]{1,64}$/.test(sku) ? `product ${sku}` : 'one product');

const yesNo = (v: unknown): string => (yes(v) ? 'yes' : 'no');

// ---- stock ----

export const saveSourceItems: WriteOperation = defineWriteOperation({
  id: 'inventory.save_source_items',
  write: 'POST /V1/inventory/source-items',
  body: z.strictObject({
    sourceItems: z.array(
      z.strictObject({ sku: z.string(), source_code: z.string(), quantity: z.number(), status: z.number() }),
    ),
  }),
});
/** For a store without inventory sources. With them it would only change the source "default". */
export const saveStockItem: WriteOperation = defineWriteOperation({
  id: 'stock.save_item',
  write: 'PUT /V1/products/{sku}/stockItems/{itemId}',
  params: { sku: { type: 'string' }, itemId: { type: 'integer' } },
  body: z.strictObject({
    stockItem: z.strictObject({ qty: z.number().optional(), is_in_stock: z.boolean().optional() }),
  }),
});

/** Their quantity is that of their parts. */
const NO_STOCK_OF_ITS_OWN = ['configurable', 'bundle', 'grouped'];

interface Source {
  readonly code: string;
  readonly quantity: number;
  readonly status: number;
}

/** The sources a SKU is in, or undefined where the store has no inventory sources. */
async function sourcesOf(call: StoreCall, sku: string): Promise<Source[] | undefined> {
  try {
    const got = rowsIn(
      await call.run(sourceItems, {
        storeView: 'all',
        fields: ['sku', 'source_code', 'quantity', 'status'],
        filters: [{ field: 'sku', condition: 'eq', value: sku }],
        limit: 100,
      }),
    );
    return got.rows.map((r) => ({
      code: String(r['source_code']),
      quantity: num(r['quantity']),
      status: num(r['status']),
    }));
  } catch (error) {
    // Only this says that there are none: a refusal must not lead to the other endpoint.
    if (isSabError(error) && error.code === ErrorCode.NotSupported) return undefined;
    throw error;
  }
}

const legacyItem = async (call: StoreCall, sku: string): Promise<Row> =>
  recordIn(
    await call.run(stockItem, {
      storeView: 'all',
      params: { sku },
      fields: ['item_id', 'qty', 'is_in_stock', 'manage_stock', 'backorders', 'min_qty'],
    }),
  );

const updateStock = defineStoreWriteTool({
  name: 'update_stock',
  title: 'Update stock',
  description:
    'Set the stock quantity of one SKU, or mark it in stock or out of stock. With several inventory sources name source_code. Sets the value, it does not add to it. To read quantities use get_stock. Not paged.',
  pack: 'catalog-writes',
  storeScope: 'hidden',
  planCost: 3,
  alternatives: true,
  needs: [product, products, saveSourceItems, saveStockItem],
  input: {
    sku: SKU,
    quantity: z.number().min(0).max(99_999_999).optional().describe('The new quantity'),
    in_stock: z.boolean().optional().describe('Whether it can be bought'),
    source_code: z
      .string()
      .regex(/^[\w-]{1,64}$/, 'must be a source code')
      .optional()
      .describe('Inventory source, when the store has several'),
  },
  async plan(args, call) {
    if (args.quantity === undefined && args.in_stock === undefined)
      throw invalid('Give quantity, in_stock or both.');
    const found = await readProduct(call, args.sku, ['sku', 'type_id'], 'all');
    const sku = String(found['sku']);
    if (NO_STOCK_OF_ITS_OWN.includes(String(found['type_id'])))
      throw invalid(
        'This type of product has no quantity of its own: change the stock of its variants or parts.',
      );
    const zero: WriteConfirmation[] =
      args.quantity === 0 ? [{ key: 'no_stock', title: 'The quantity becomes 0' }] : [];
    const common = {
      scope: 'all',
      summary: `Change the stock of ${skuName(sku)} on "${call.connection.name}"`,
      confirmations: zero,
      targets: [sku],
    };
    const sources = await sourcesOf(call, sku);

    if (sources === undefined) {
      if (args.source_code !== undefined) throw invalid('This store has no inventory sources.');
      const item = await legacyItem(call, sku);
      const before = { quantity: num(item['qty']), inStock: yes(item['is_in_stock']) };
      const quantity = args.quantity ?? before.quantity;
      // The store marks a product out of stock by itself when nothing is left, unless it may be sold without any.
      const least = Math.max(0, num(item['min_qty'] ?? 0));
      const soldOut = quantity <= least && yes(item['manage_stock']) && num(item['backorders'] ?? 0) === 0;
      if (soldOut && args.in_stock === true)
        throw invalid(
          `With a quantity of ${least} or less and without backorders the store does not keep this product in stock.`,
        );
      const inStock = soldOut ? false : (args.in_stock ?? before.inStock);
      if (quantity === before.quantity && inStock === before.inStock)
        throw invalid('The product already has these values.');
      return {
        ...common,
        operation: saveStockItem,
        params: { sku, itemId: num(item['item_id']) },
        body: {
          stockItem: {
            ...(args.quantity === undefined ? {} : { qty: args.quantity }),
            ...(args.in_stock === undefined ? {} : { is_in_stock: args.in_stock }),
          },
        },
        changes: [
          { label: 'SKU', after: sku },
          { label: 'Quantity', before: before.quantity, after: quantity },
          { label: 'In stock', before: yesNo(before.inStock), after: yesNo(inStock) },
        ],
        notes: [
          ...(yes(item['manage_stock'])
            ? []
            : ['Stock is not managed for this product: it can be sold without any.']),
          ...(quantity > 0 && !inStock
            ? ['The product stays marked out of stock: set in_stock too if it should be sold.']
            : []),
        ],
      };
    }

    const codes = sources.map((s) => s.code);
    const code = args.source_code ?? (codes.length === 1 ? codes[0] : undefined);
    if (code === undefined)
      throw invalid(
        codes.length === 0
          ? 'The product is in no inventory source yet: name one with source_code.'
          : 'The product is in several inventory sources: name one with source_code.',
        codes.length === 0
          ? undefined
          : `Its sources: ${codes.filter((c) => /^[\w-]{1,64}$/.test(c)).join(', ')}.`,
      );
    const present = sources.find((s) => s.code === code);
    if (present === undefined && args.quantity === undefined)
      throw invalid('The product is not in this source yet: give its quantity too.');
    const quantity = args.quantity ?? present?.quantity ?? 0;
    const status = args.in_stock === undefined ? (present?.status ?? 1) : Number(args.in_stock);
    if (present !== undefined && quantity === present.quantity && status === present.status)
      throw invalid('The product already has these values in this source.');
    return {
      ...common,
      operation: saveSourceItems,
      body: { sourceItems: [{ sku, source_code: code, quantity, status }] },
      changes: [
        { label: 'SKU', after: sku },
        { label: 'Inventory source', after: code },
        { label: 'Quantity in this source', before: present?.quantity ?? null, after: quantity },
        {
          label: 'In stock in this source',
          before: present === undefined ? null : yesNo(present.status),
          after: yesNo(status),
        },
      ],
      notes: [
        'Open orders are taken off what can be sold, so it can be less than the quantity.',
        ...(present === undefined ? ['The product is added to this source.'] : []),
        ...(quantity > 0 && status === 0
          ? ['The product stays out of stock in this source: set in_stock too if it should be sold.']
          : []),
      ],
    };
  },
  async readBack(_args, call, plan) {
    if (plan.operation === saveStockItem) {
      const item = await legacyItem(call, String(plan.params?.['sku']));
      return [
        { label: 'Quantity', after: num(item['qty']) },
        { label: 'In stock', after: yesNo(item['is_in_stock']) },
      ];
    }
    const [sent] = (plan.body as { sourceItems: [{ sku: string; source_code: string }] }).sourceItems;
    const now = (await sourcesOf(call, sent.sku))?.find((s) => s.code === sent.source_code);
    return [
      { label: 'Quantity in this source', after: now?.quantity ?? null },
      { label: 'In stock in this source', after: now === undefined ? null : yesNo(now.status) },
    ];
  },
});

// ---- price ----

/** These answer 200 with a list of what they refused. */
const priceRefusal = (answer: unknown): string | undefined => {
  if (!Array.isArray(answer) || answer.length === 0) return undefined;
  return answer
    .slice(0, 3)
    .map((e) => {
      const { message, parameters } = (e ?? {}) as { message?: unknown; parameters?: unknown };
      const values = Array.isArray(parameters) ? [...parameters] : [];
      return String(message).replace(/%[a-z]\w*/gi, () => String(values.shift() ?? '?'));
    })
    .join(' ');
};

const priceFields = { price: z.number(), store_id: z.number(), sku: z.string() };
export const saveBasePrice: WriteOperation = defineWriteOperation({
  id: 'catalog.save_base_price',
  write: 'POST /V1/products/base-prices',
  body: z.strictObject({ prices: z.array(z.strictObject(priceFields)) }),
  refusal: priceRefusal,
});
export const saveSpecialPrice: WriteOperation = defineWriteOperation({
  id: 'catalog.save_special_price',
  write: 'POST /V1/products/special-price',
  body: z.strictObject({
    prices: z.array(
      z.strictObject({ ...priceFields, price_from: z.string().optional(), price_to: z.string().optional() }),
    ),
  }),
  refusal: priceRefusal,
});

const custom = (p: Row, code: string): string | undefined => {
  const v = list(p['custom_attributes']).find((a) => a['attribute_code'] === code)?.['value'];
  return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined;
};
const amount = (v: unknown): number | undefined =>
  v === undefined || v === null || v === '' ? undefined : num(v);
/** `2027-01-31 00:00:00` as the day. */
const day = (v: string | undefined): string | undefined => /^\d{4}-\d{2}-\d{2}/.exec(v ?? '')?.[0];

const DAY = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a day, such as 2027-01-31')
  .refine((d) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d), 'is not a day')
  .optional();
const PRICE = z.number().min(0).max(99_999_999).optional();

const readPrices = async (call: StoreCall, sku: string, view: string) => {
  const p = await readProduct(call, sku, ['sku', 'type_id', 'price', 'custom_attributes'], view);
  return {
    sku: String(p['sku']),
    type: String(p['type_id']),
    base: amount(p['price']),
    special: amount(custom(p, 'special_price')),
    from: day(custom(p, 'special_from_date')),
    to: day(custom(p, 'special_to_date')),
  };
};

const updatePrice = defineStoreWriteTool({
  name: 'update_price',
  title: 'Update a price',
  description:
    'Set the base price (price) or the special price (special_price, with days from and to) of one SKU: one of the two per call. Price rules are not changed. To read a price use get_product. Not paged. Up to 6 store requests.',
  pack: 'catalog-writes',
  storeScope: 'hidden',
  storeView: 'Code of one store view. Default: all. Only where prices differ by website',
  planCost: 4,
  alternatives: true,
  needs: [product, products, saveBasePrice, saveSpecialPrice],
  input: {
    sku: SKU,
    price: PRICE.describe('The new base price'),
    special_price: PRICE.describe('The new special price'),
    special_from: DAY.describe('First day of the special price. Default: as it is'),
    special_to: DAY.describe('Last day of the special price. Default: as it is'),
  },
  async plan(args, call) {
    const special = args.special_price !== undefined;
    if (special === (args.price !== undefined))
      throw invalid('Give either price or special_price.', 'Change the other one with a second call.');
    if (!special && (args.special_from !== undefined || args.special_to !== undefined))
      throw invalid('special_from and special_to go with special_price.');
    const view = call.storeView ?? 'all';
    if (view === 'admin') throw invalid('For all store views leave out store_view.');
    // Whether prices differ by website: with one price, the store takes a price for one view and sets it everywhere.
    const scope = await attempt(
      call.run(attribute, { storeView: 'all', params: { code: 'price' }, fields: ['scope'] }).then(recordIn),
    );
    const byWebsite = 'value' in scope && scope.value['scope'] === 'website';
    if (view !== 'all' && !byWebsite)
      throw invalid(
        'value' in scope
          ? 'Prices are the same for the whole store here: leave out store_view.'
          : 'It could not be read whether prices differ by website, so only all store views can be changed.',
      );
    const now = await readPrices(call, args.sku, view);
    if (now.type === 'configurable' || now.type === 'grouped')
      throw invalid(
        'This type of product has no price of its own: change the price of its variants or parts.',
      );
    if (special && now.type === 'bundle')
      throw invalid(
        'The special price of a bundle is a percentage of its price, which this tool does not change.',
      );
    const views = rowsIn(
      await call.run(storeViews, { storeView: 'all', fields: ['id', 'code', 'website_id'], limit: 100 }),
    ).rows;
    const target = views.find((v) => v['code'] === view);
    if (view !== 'all' && target === undefined) throw invalid('There is no store view with this code.');
    const storeId = view === 'all' ? 0 : num(target?.['id']);

    const got = await attempt(
      call
        .run(configs, { storeView: 'all', fields: ['code', 'base_currency_code'], limit: 100 })
        .then(rowsIn),
    );
    const codes = new Set(
      'failed' in got
        ? []
        : got.value.rows
            .filter((c) => view === 'all' || c['code'] === view)
            .map((c) => c['base_currency_code']),
    );
    const only = codes.size === 1 ? String([...codes][0]) : '';
    const money = /^[A-Z]{3}$/.test(only) ? ` in ${only}` : '';

    const before = special ? now.special : now.base;
    const after = (special ? args.special_price : args.price) as number;
    const from = args.special_from ?? now.from;
    const to = args.special_to ?? now.to;
    if (special && from !== undefined && to !== undefined && from > to)
      throw invalid(`The special price would end (${to}) before it starts (${from}).`);
    if (before === after && (!special || (from === now.from && to === now.to)))
      throw invalid('The product already has this price.');

    const pct = call.ctx.writes?.priceChangePct ?? DEFAULT_PRICE_CHANGE_PCT;
    const far = (reference: number | undefined) =>
      reference === undefined || reference === 0 || (Math.abs(after - reference) / reference) * 100 > pct;
    // A first special price, or one with other days, is measured against what people pay without it: the present one
    // may be over or not have begun, and a plan does not ask which day it is.
    const otherDays = from !== now.from || to !== now.to;
    const large =
      special && (before === undefined || otherDays)
        ? far(now.base) || (before !== undefined && far(before))
        : before !== after && far(before);
    const confirmations: WriteConfirmation[] = [
      ...(after === 0 ? [{ key: 'price_zero', title: 'The price becomes 0' }] : []),
      ...(after !== 0 && large
        ? [{ key: 'large_change', title: `What people pay may change by more than ${pct}%` }]
        : []),
    ];
    const siblings = views
      .filter(
        (v) => num(v['website_id']) === num(target?.['website_id']) && v !== target && num(v['id']) !== 0,
      )
      .map((v) => String(v['code']))
      .filter((c) => /^[a-zA-Z]\w{0,31}$/.test(c));
    const notes = [
      ...(view !== 'all' && !special && siblings.length > 0
        ? [
            `The base price can be one for the website: then it also changes in the store view(s) ${siblings.join(', ')}.`,
          ]
        : []),
      ...(view !== 'all' && special && siblings.length > 0
        ? [`The special price of this store view only: the store view(s) ${siblings.join(', ')} keep theirs.`]
        : []),
      ...(view === 'all' && byWebsite ? ['Websites with a price of their own keep it.'] : []),
      ...(special && now.base !== undefined && after >= now.base
        ? ['It is not below the base price, so it has no effect on what people pay.']
        : []),
      ...(args.special_from !== undefined || args.special_to !== undefined
        ? [
            'Adobe Commerce with Content Staging makes a scheduled update of a price with new days: the first day must be in the future, and the product shows the price only from then on.',
          ]
        : []),
      'On Adobe Commerce, an update of this product that is already scheduled keeps its own prices.',
    ];
    const at = (d: string | undefined) => (d === undefined ? undefined : `${d} 00:00:00`);
    const row = { price: after, store_id: storeId, sku: now.sku };
    return {
      operation: special ? saveSpecialPrice : saveBasePrice,
      body: {
        prices: [
          special
            ? {
                ...row,
                ...(args.special_from === undefined ? {} : { price_from: at(args.special_from) }),
                ...(args.special_to === undefined ? {} : { price_to: at(args.special_to) }),
              }
            : row,
        ],
      },
      scope: view,
      summary: `Change the ${special ? 'special price' : 'base price'} of ${skuName(now.sku)} on "${call.connection.name}"`,
      changes: [
        { label: 'SKU', after: now.sku },
        { label: `${special ? 'Special price' : 'Base price'}${money}`, before: before ?? null, after },
        ...(special
          ? [
              { label: 'Base price stays', after: now.base ?? null },
              { label: 'First day', before: now.from ?? null, after: from ?? null },
              { label: 'Last day', before: now.to ?? null, after: to ?? null },
            ]
          : []),
      ],
      confirmations,
      notes,
      targets: [now.sku],
    };
  },
  async readBack(args, call, plan) {
    const now = await readPrices(call, args.sku, plan.scope);
    return plan.operation === saveSpecialPrice
      ? [
          { label: 'Special price', after: now.special ?? null },
          { label: 'First day', after: now.from ?? null },
          { label: 'Last day', after: now.to ?? null },
        ]
      : [{ label: 'Base price', after: now.base ?? null }];
  },
});

// ---- texts and status ----

export const saveProduct: WriteOperation = defineWriteOperation({
  id: 'catalog.save_product',
  write: 'PUT /V1/products/{sku}',
  params: { sku: { type: 'string' } },
  // Only what changes: anything more would be saved as a value of its own in the store view.
  body: z.strictObject({
    product: z.strictObject({
      sku: z.string(),
      name: z.string().optional(),
      status: z.union([z.literal(1), z.literal(2)]).optional(),
      custom_attributes: z
        .array(z.strictObject({ attribute_code: z.string(), value: z.string() }))
        .optional(),
    }),
  }),
});

const TEXTS = [
  ['name', 'Name', 255],
  ['short_description', 'Short description', 8000],
  ['description', 'Description', 15000],
  ['meta_title', 'Meta title', 255],
  ['meta_keyword', 'Meta keywords', 1000],
  ['meta_description', 'Meta description', 1000],
] as const;
const text = (max: number) => z.string().trim().min(1).max(max).optional();

const readTexts = async (call: StoreCall, sku: string, view: string) => {
  const p = await readProduct(call, sku, ['sku', 'name', 'status', 'custom_attributes'], view);
  return {
    sku: String(p['sku']),
    status: statusName(p['status']),
    value: (field: string): string | undefined =>
      field === 'name' ? String(p['name'] ?? '') : custom(p, field),
    special: custom(p, 'special_price') !== undefined,
    specialFrom: custom(p, 'special_from_date') !== undefined,
  };
};

const updateProduct = defineStoreWriteTool({
  name: 'update_product',
  title: 'Update a product',
  description:
    'Enable or disable one SKU, or change its name, descriptions or meta texts, in all store views or one. A text replaces the whole old one. For prices use update_price, for quantities update_stock. Not paged.',
  pack: 'catalog-writes',
  storeScope: 'hidden',
  storeView: 'Code of the one store view to change. Default: the values for all store views',
  planCost: 1,
  needs: [product, products, saveProduct],
  input: {
    sku: SKU,
    status: z.enum(['enabled', 'disabled']).optional(),
    name: text(255),
    short_description: text(8000),
    description: text(15000).describe('HTML, as the store keeps it'),
    meta_title: text(255),
    meta_keyword: text(1000),
    meta_description: text(1000),
  },
  async plan(args, call) {
    const view = call.storeView ?? 'all';
    if (view === 'admin') throw invalid('For all store views leave out store_view.');
    const now = await readTexts(call, args.sku, view);
    const changes: PreviewChange[] = [{ label: 'SKU', after: now.sku }];
    const sent: { name?: string; status?: 1 | 2 } = {};
    const attributes: Array<{ attribute_code: string; value: string }> = [];
    const risky = new Set<string>();
    const status = args.status === now.status ? undefined : args.status;
    if (status !== undefined) {
      sent.status = status === 'enabled' ? 1 : 2;
      changes.push({ label: 'Status', before: now.status, after: status });
    }
    for (const [field, label] of TEXTS) {
      const value = args[field];
      const before = now.value(field);
      if (value === undefined || value === before) continue;
      for (const what of riskyContent(before ?? '', value)) risky.add(what);
      changes.push({ label, before: before ?? null, after: value });
      if (field === 'name') sent.name = value;
      else attributes.push({ attribute_code: field, value });
    }
    if (changes.length === 1) throw invalid('Nothing would change: the product already has these values.');
    const confirmations: WriteConfirmation[] = [
      ...(status === 'disabled'
        ? [{ key: 'switch_off', title: 'The product is switched off: shoppers no longer see it' }]
        : []),
      ...(risky.size === 0
        ? []
        : [{ key: 'active_content', title: `The new text adds ${[...risky].join(', ')}` }]),
    ];
    const notes = [
      view === 'all'
        ? 'A store view that has a value of its own keeps it.'
        : 'The store view keeps this value from now on, also when the value for all views changes.',
      ...(status !== undefined && view !== 'all'
        ? ['The status is one per website: it changes in every store view of the website of this one.']
        : []),
      // The store saves the start date of a special price together with the product.
      ...(now.special && (view !== 'all' || !now.specialFrom)
        ? [
            view === 'all'
              ? 'The store also sets today as the first day of the special price of this product.'
              : 'The store also saves the first day of the special price for this website, which from then on no longer follows the value for all.',
          ]
        : []),
      'The web address (URL key) of the product stays.',
      'On Adobe Commerce, an update of this product that is already scheduled keeps its own values.',
    ];
    return {
      operation: saveProduct,
      params: { sku: now.sku },
      body: {
        product: {
          sku: now.sku,
          ...sent,
          ...(attributes.length === 0 ? {} : { custom_attributes: attributes }),
        },
      },
      scope: view,
      summary: `Change ${skuName(now.sku)} on "${call.connection.name}"`,
      changes,
      confirmations,
      notes,
      targets: [now.sku],
    };
  },
  async readBack(args, call, plan) {
    const now = await readTexts(call, args.sku, plan.scope);
    return [
      ...(args.status === undefined ? [] : [{ label: 'Status', after: now.status }]),
      ...TEXTS.flatMap(([field, label]) =>
        args[field] === undefined ? [] : [{ label, after: now.value(field) ?? null }],
      ),
    ];
  },
});

const tools: readonly ToolDefinition[] = [updateStock, updatePrice, updateProduct];
export const catalogWritesPack: Pack = {
  id: 'catalog-writes',
  title: 'Changes: stock, prices, product texts',
  byDefault: false,
  tools,
};
