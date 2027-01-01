// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod';
import { type AdminRecord, adminLinks } from '../commerce/admin-links.ts';
import type { Row } from '../commerce/answer.ts';
import type { Filter } from '../commerce/request.ts';
import { outsideLimit } from '../commerce/store-limit.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { shapeResult } from '../output/result.ts';
import type { Pack } from '../registry.ts';
import { defineStoreTool, type StoreCall } from '../store-tool.ts';
import { together } from '../together.ts';
import type { ToolDefinition } from '../tool.ts';
import { facts } from './catalog.ts';
import {
  attempt,
  DATE,
  filtersFrom,
  list,
  num,
  oneOf,
  PAGE,
  pageResult,
  rowsIn,
  storeViewId,
} from './shared.ts';

export const orders: Operation = defineOperation('sales.orders', {
  rest: 'GET /V1/orders',
  search: {
    entity_id: ['eq'],
    increment_id: ['eq'],
    status: ['eq'],
    state: ['eq'],
    store_id: ['eq', 'in'],
    grand_total: ['gteq', 'lteq'],
    customer_email: ['eq'],
    created_at: ['gteq', 'lteq'],
    updated_at: ['gteq', 'lteq'],
  },
  sort: ['created_at', 'updated_at', 'entity_id'],
});
const ofOrder = (id: string, path: string): Operation =>
  defineOperation(id, { rest: `GET ${path}`, search: { order_id: ['eq'] }, sort: ['created_at'] });
export const invoices: Operation = ofOrder('sales.invoices', '/V1/invoices');
export const shipments: Operation = ofOrder('sales.shipments', '/V1/shipments');
export const creditMemos: Operation = ofOrder('sales.creditmemos', '/V1/creditmemos');

export const HIDDEN_NOTE =
  'Customer data is hidden on this connection. Its owner can allow it: see docs/reference/configuration.md.';

/** A code of the store, such as an order status: also custom ones. */
const CODE = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, 'must be a code, such as pending');

const searchOrders = defineStoreTool({
  name: 'search_orders',
  title: 'Search orders',
  description:
    'Find orders by status, state, date created or changed, total above or below an amount, or store view, newest first. Shows number, status, totals and dates, without customer data. For the lines and payment of one order use get_order; for why it does not move on use diagnose_order. Paged: pass nextCursor back as cursor.',
  pack: 'orders',
  storeScope: 'filter',
  views: 'filter',
  cost: 2,
  needs: [orders],
  input: {
    status: CODE.optional().describe('Status code, custom ones too, such as pending or processing'),
    state: z
      .enum([
        'new',
        'pending_payment',
        'payment_review',
        'processing',
        'holded',
        'complete',
        'closed',
        'canceled',
      ])
      .optional()
      .describe('Stage of the order, which every status belongs to'),
    created_from: DATE.describe('Time in UTC, or a day'),
    created_to: DATE,
    updated_from: DATE,
    updated_to: DATE,
    total_from: z.number().min(0).optional(),
    total_to: z.number().min(0).optional(),
    customer_email: z.email().max(200).optional().describe('Only where the connection allows customer data'),
    ...PAGE,
  },
  async handler(args, call) {
    if (args.customer_email !== undefined && !call.connection.customerData)
      throw new SabError(
        ErrorCode.InputInvalid,
        'This connection does not allow customer data, so it cannot search by it.',
        {
          hint: 'Search by order number, status or date.',
        },
      );
    const view = await storeViewId(call);
    const { visible } = call;
    const ids = visible === undefined ? undefined : view === undefined ? visible.viewIds : [view];
    return pageResult(call, {
      tool: 'search_orders',
      noun: 'orders',
      op: orders,
      args,
      input: {
        fields: [
          'entity_id',
          'increment_id',
          'status',
          'state',
          'store_id',
          'grand_total',
          'total_due',
          'order_currency_code',
          'total_item_count',
          'created_at',
          'updated_at',
        ],
        filters: filtersFrom({ ...args, store_id: view, store_ids: view === undefined ? ids : undefined }, [
          ['status', 'status', 'eq'],
          ['state', 'state', 'eq'],
          ['store_id', 'store_id', 'eq'],
          ['store_ids', 'store_id', 'in'],
          ['total_from', 'grand_total', 'gteq'],
          ['total_to', 'grand_total', 'lteq'],
          ['customer_email', 'customer_email', 'eq'],
          ['created_from', 'created_at', 'gteq'],
          ['created_to', 'created_at', 'lteq'],
          ['updated_from', 'updated_at', 'gteq'],
          ['updated_to', 'updated_at', 'lteq'],
        ]),
        sort: { field: 'created_at', tieBy: 'entity_id' },
      },
      ...(ids === undefined
        ? {}
        : { inside: { row: (r: Row) => oneOf(ids, r['store_id']), error: outsideLimit } }),
      columns: [
        'order_number',
        'status',
        'state',
        'total',
        'due',
        'currency',
        'items',
        'store_view_id',
        'created_at',
        'updated_at',
      ],
      row: (r) => ({
        order_number: r['increment_id'],
        order_id: r['entity_id'],
        status: r['status'],
        state: r['state'],
        total: r['grand_total'],
        due: r['total_due'],
        currency: r['order_currency_code'],
        items: r['total_item_count'],
        store_view_id: r['store_id'],
        created_at: r['created_at'],
        updated_at: r['updated_at'],
      }),
    });
  },
});

export const WHICH_ORDER: { order_number: z.ZodOptional<z.ZodString>; order_id: z.ZodOptional<z.ZodNumber> } =
  {
    order_number: z
      .string()
      .regex(/^[\w-]{1,50}$/, 'must be an order number')
      .optional()
      .describe('The number people see, such as 000000012. Give this or order_id'),
    order_id: z.number().int().positive().optional().describe('The internal id'),
  };

/** Reads the one order the arguments name, with these fields. */
export async function oneOrder(
  args: { order_number?: string | undefined; order_id?: number | undefined },
  call: StoreCall,
  fields: readonly string[],
): Promise<Row> {
  if ((args.order_number === undefined) === (args.order_id === undefined))
    throw new SabError(ErrorCode.InputInvalid, 'Give either order_number or order_id.');
  const filters: Filter[] = [
    args.order_number === undefined
      ? { field: 'entity_id', condition: 'eq', value: args.order_id as number }
      : { field: 'increment_id', condition: 'eq', value: args.order_number },
  ];
  const view = await storeViewId(call);
  const { visible } = call;
  if (view !== undefined) filters.push({ field: 'store_id', condition: 'eq', value: view });
  else if (visible !== undefined)
    filters.push({ field: 'store_id', condition: 'in', value: visible.viewIds });
  // Each row is checked by its store view and by what was asked for, so both are read.
  const asked =
    visible === undefined ? fields : [...new Set([...fields, 'entity_id', 'increment_id', 'store_id'])];
  let { rows } = rowsIn(await call.run(orders, { fields: asked, filters, limit: 2 }));
  // An order outside the limit is no order at all, also when the store sends it in spite of the filter.
  if (visible !== undefined) {
    const ids = view === undefined ? visible.viewIds : [view];
    rows = rows.filter(
      (r) =>
        oneOf(ids, r['store_id']) &&
        (args.order_number === undefined
          ? String(r['entity_id']) === String(args.order_id)
          : String(r['increment_id']).toLowerCase() === args.order_number.toLowerCase()),
    );
  }
  if (rows.length === 0)
    throw new SabError(ErrorCode.NotFound, 'There is no such order.', {
      hint: 'order_number is the number people see; order_id is the internal id. search_orders finds both.',
    });
  if (rows.length > 1)
    throw new SabError(ErrorCode.InputInvalid, 'Several store views have an order with this number.', {
      hint: 'Add store_view, or use order_id from search_orders.',
    });
  return rows[0] as Row;
}

const ADDRESS = [
  'firstname',
  'lastname',
  'company',
  'street',
  'city',
  'region',
  'postcode',
  'country_id',
  'telephone',
];
const PERSONAL = [
  'customer_email',
  'customer_firstname',
  'customer_lastname',
  'customer_id',
  ...ADDRESS.map((f) => `billing_address.${f}`),
  ...ADDRESS.map((f) => `extension_attributes.shipping_assignments.shipping.address.${f}`),
  'status_histories.comment',
];

const oneLine = (address: unknown): string | undefined => {
  if (address === null || typeof address !== 'object') return undefined;
  const parts = ADDRESS.flatMap((k) => (address as Row)[k] ?? []).filter((v) => v !== '');
  return parts.length === 0 ? undefined : parts.join(', ');
};

const getOrder = defineStoreTool({
  name: 'get_order',
  title: 'Get an order',
  description:
    'Read what is in one order, by its number: totals, payment and shipping method, coupon, the lines with quantities ordered, invoiced, shipped and refunded, and status history. Customer data only where the connection allows it. For dates and tracking numbers of documents use list_order_documents. Not paged.',
  pack: 'orders',
  storeScope: 'check',
  views: 'filter',
  cost: 2,
  needs: [orders],
  input: WHICH_ORDER,
  async handler(args, call) {
    const personal = call.connection.customerData;
    const o = await oneOrder(args, call, [
      'entity_id',
      'increment_id',
      'status',
      'state',
      'store_id',
      'created_at',
      'updated_at',
      'order_currency_code',
      'subtotal',
      'shipping_amount',
      'tax_amount',
      'discount_amount',
      'grand_total',
      'total_paid',
      'total_refunded',
      'total_due',
      'coupon_code',
      'shipping_description',
      'payment.method',
      'customer_is_guest',
      'customer_group_id',
      'items.item_id',
      'items.parent_item_id',
      'items.sku',
      'items.name',
      'items.product_type',
      'items.price',
      'items.row_total',
      'items.qty_ordered',
      'items.qty_invoiced',
      'items.qty_shipped',
      'items.qty_refunded',
      'items.qty_canceled',
      'status_histories.created_at',
      'status_histories.status',
      ...(personal ? PERSONAL : []),
    ]);
    const record = {
      order_number: o['increment_id'],
      order_id: o['entity_id'],
      status: o['status'],
      state: o['state'],
      store_view_id: o['store_id'],
      created_at: o['created_at'],
      updated_at: o['updated_at'],
      currency: o['order_currency_code'],
      subtotal: o['subtotal'],
      shipping: o['shipping_amount'],
      tax: o['tax_amount'],
      discount: o['discount_amount'],
      total: o['grand_total'],
      paid: o['total_paid'],
      refunded: o['total_refunded'],
      due: o['total_due'],
      coupon: o['coupon_code'],
      shipping_method: o['shipping_description'],
      payment_method: (o['payment'] as Row | undefined)?.['method'],
      guest: o['customer_is_guest'],
      customer_group_id: o['customer_group_id'],
    };
    // The variant of a configurable product repeats its line, without a price.
    const lines = list(o['items']).map((i) => ({
      item_id: i['item_id'],
      part_of: i['parent_item_id'],
      sku: i['sku'],
      name: i['name'],
      price: i['price'],
      ordered: num(i['qty_ordered']),
      invoiced: num(i['qty_invoiced']),
      shipped: num(i['qty_shipped']),
      refunded: num(i['qty_refunded']),
      canceled: num(i['qty_canceled']),
      row_total: i['row_total'],
    }));
    const history = list(o['status_histories']).map((h) => ({
      created_at: h['created_at'],
      status: h['status'],
      ...(personal ? { comment: h['comment'] } : {}),
    }));
    const shipping = list((o['extension_attributes'] as Row | undefined)?.['shipping_assignments'])[0];
    const customer = personal
      ? {
          name: [o['customer_firstname'], o['customer_lastname']].filter(Boolean).join(' ') || undefined,
          email: o['customer_email'],
          customer_id: o['customer_id'],
          billing_address: oneLine(o['billing_address']),
          shipping_address: oneLine((shipping?.['shipping'] as Row | undefined)?.['address']),
        }
      : undefined;
    return shapeResult(call.ctx, {
      summary: `One order with ${lines.length} line(s), ${call.where}.`,
      notes: personal ? [] : [HIDDEN_NOTE],
      blocks: [
        { source: 'order', rows: facts(record), columns: ['field', 'value'] },
        {
          source: 'lines',
          rows: lines,
          columns: [
            'item_id',
            'part_of',
            'sku',
            'name',
            'price',
            'ordered',
            'invoiced',
            'shipped',
            'refunded',
            'canceled',
            'row_total',
          ],
        },
        {
          source: 'history',
          rows: history,
          columns: ['created_at', 'status', ...(personal ? ['comment'] : [])],
        },
        ...(customer === undefined
          ? []
          : [{ source: 'customer', rows: facts(customer), columns: ['field', 'value'] }]),
      ],
      structured: { order: record, lines, history, ...(customer === undefined ? {} : { customer }) },
      links: adminLinks(call.connection, [
        ['order', o['entity_id'], o['increment_id']],
        ['customer', o['customer_id']],
      ]),
    });
  },
});

const INVOICE_STATE: Readonly<Record<number, string>> = { 1: 'open', 2: 'paid', 3: 'canceled' };
const MEMO_STATE: Readonly<Record<number, string>> = { 1: 'open', 2: 'refunded', 3: 'canceled' };

const listOrderDocuments = defineStoreTool({
  name: 'list_order_documents',
  title: 'List documents of an order',
  description:
    'List when an order was billed, shipped or refunded: every invoice, shipment with its tracking number, and credit memo. For products and totals use get_order. Not paged.',
  pack: 'orders',
  storeScope: 'check',
  views: 'filter',
  cost: 5,
  needs: [orders],
  input: WHICH_ORDER,
  async handler(args, call) {
    const order = await oneOrder(args, call, ['entity_id', 'increment_id']);
    const { visible } = call;
    const read = async (op: Operation, fields: string[]) =>
      rowsIn(
        await call.run(op, {
          fields: visible === undefined ? fields : [...fields, 'order_id', 'store_id'],
          filters: [{ field: 'order_id', condition: 'eq', value: num(order['entity_id']) }],
          limit: 100,
        }),
      ).rows;
    // The id of a document is only asked for to link it.
    const linked = call.connection.storeAdminUrl === undefined ? [] : ['entity_id'];
    const common = [...linked, 'increment_id', 'created_at'];
    const [inv, shp, memo] = await together([
      attempt(read(invoices, [...common, 'state', 'grand_total'])),
      attempt(
        read(shipments, [
          ...common,
          'total_qty',
          'tracks.title',
          'tracks.carrier_code',
          'tracks.track_number',
        ]),
      ),
      attempt(read(creditMemos, [...common, 'state', 'grand_total'])),
    ]);
    // Outside `attempt`: a document of another store is not a part that could not be read.
    if (visible !== undefined)
      for (const got of [inv, shp, memo])
        if (
          'value' in got &&
          !got.value.every(
            (r) => oneOf(visible.viewIds, r['store_id']) && num(r['order_id']) === num(order['entity_id']),
          )
        )
          throw outsideLimit();
    const rows: Row[] = [];
    const notes: string[] = [];
    const documents: Array<[AdminRecord, unknown, unknown]> = [
      ['order', order['entity_id'], order['increment_id']],
    ];
    const add = (kind: string, record: AdminRecord, got: typeof inv, row: (r: Row) => Row) => {
      if ('failed' in got)
        notes.push(`The ${kind}s could not be read (${got.failed}): whether there are any is not known.`);
      else
        for (const r of got.value) {
          rows.push({ kind, number: r['increment_id'], created_at: r['created_at'], ...row(r) });
          documents.push([record, r['entity_id'], r['increment_id']]);
        }
    };
    add('invoice', 'invoice', inv, (r) => ({
      state: INVOICE_STATE[num(r['state'])],
      total: r['grand_total'],
    }));
    add('shipment', 'shipment', shp, (r) => ({
      quantity: r['total_qty'],
      tracking: list(r['tracks']).map((t) =>
        `${t['title'] ?? t['carrier_code'] ?? ''} ${t['track_number'] ?? ''}`.trim(),
      ),
    }));
    add('credit memo', 'credit_memo', memo, (r) => ({
      state: MEMO_STATE[num(r['state'])],
      total: r['grand_total'],
    }));
    return shapeResult(call.ctx, {
      summary: `${rows.length} document(s) of this order, ${call.where}.`,
      notes,
      blocks: [
        {
          source: 'documents',
          rows,
          columns: ['kind', 'number', 'created_at', 'state', 'total', 'quantity', 'tracking'],
        },
      ],
      structured: { order_number: order['increment_id'], order_id: order['entity_id'], items: rows },
      links: adminLinks(call.connection, documents),
    });
  },
});

const tools: readonly ToolDefinition[] = [searchOrders, getOrder, listOrderDocuments];
export const ordersPack: Pack = { id: 'orders', title: 'Orders and their documents', byDefault: true, tools };
