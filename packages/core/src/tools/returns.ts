// SPDX-License-Identifier: Apache-2.0
// Returns of Adobe Commerce (ADR-0021). The returns module of Mage-OS has other endpoints and an extension of its own.

import { z } from 'zod';
import { adminLinks } from '../commerce/admin-links.ts';
import type { Row } from '../commerce/answer.ts';
import type { Filter } from '../commerce/request.ts';
import { outsideLimit } from '../commerce/store-limit.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { shapeResult } from '../output/result.ts';
import { CACHE_LABELS } from '../query-cache.ts';
import type { Pack } from '../registry.ts';
import { defineStoreTool } from '../store-tool.ts';
import { together } from '../together.ts';
import type { Access } from './access.ts';
import { facts } from './catalog.ts';
import { HIDDEN_NOTE, orders } from './orders.ts';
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
  yes,
} from './shared.ts';

export const returns: Operation = defineOperation('returns.returns', {
  rest: 'GET /V1/returns',
  search: {
    entity_id: ['eq'],
    increment_id: ['eq'],
    order_increment_id: ['eq'],
    status: ['eq'],
    store_id: ['in'],
    date_requested: ['gteq', 'lteq'],
  },
  sort: ['date_requested', 'entity_id'],
});
export const returnAttributes: Operation = defineOperation(
  'returns.attributes',
  { rest: 'GET /V1/returnsAttributeMetadata' },
  undefined,
  CACHE_LABELS,
);

const STATES = [
  'pending',
  'unconfirmed',
  'authorized',
  'partially_authorized',
  'received',
  'received_on_item',
  'approved',
  'approved_on_item',
  'rejected',
  'rejected_on_item',
  'denied',
  'closed',
  'processed_closed',
] as const;
const NUMBER = z.string().regex(/^[\w-]{1,50}$/, 'must be a number such as 000000012');

const searchReturns = defineStoreTool({
  name: 'search_returns',
  title: 'Search returns',
  description:
    'Find returns (RMA) by status, order number, store view or the day they were requested, newest first. For the products, reasons and tracking of one return use get_return; money that was paid back is in list_order_documents. Paged: pass nextCursor back as cursor.',
  pack: 'returns',
  storeScope: 'filter',
  views: 'filter',
  cost: 2,
  needs: [returns],
  input: {
    status: z.enum(STATES).optional(),
    order_number: NUMBER.optional().describe('Returns of this order'),
    requested_from: DATE.describe('Time in UTC, or a day'),
    requested_to: DATE,
    ...PAGE,
  },
  async handler(args, call) {
    const view = await storeViewId(call);
    const ids = view !== undefined ? [view] : call.visible?.viewIds;
    return pageResult(call, {
      tool: 'search_returns',
      noun: 'returns',
      op: returns,
      args,
      input: {
        fields: [
          'entity_id',
          'increment_id',
          'status',
          'order_increment_id',
          'store_id',
          'date_requested',
          'items.qty_requested',
        ],
        filters: filtersFrom({ ...args, store_ids: ids }, [
          ['status', 'status', 'eq'],
          ['order_number', 'order_increment_id', 'eq'],
          ['store_ids', 'store_id', 'in'],
          ['requested_from', 'date_requested', 'gteq'],
          ['requested_to', 'date_requested', 'lteq'],
        ]),
        sort: { field: 'date_requested', tieBy: 'entity_id' },
      },
      ...(call.visible === undefined || ids === undefined
        ? {}
        : { inside: { row: (r: Row) => oneOf(ids, r['store_id']), error: outsideLimit } }),
      columns: ['return_number', 'status', 'order_number', 'units', 'store_view_id', 'requested_at'],
      row: (r) => ({
        return_number: r['increment_id'],
        return_id: r['entity_id'],
        status: r['status'],
        order_number: r['order_increment_id'],
        units: Array.isArray(r['items'])
          ? list(r['items']).reduce((n, i) => n + num(i['qty_requested']), 0)
          : undefined,
        store_view_id: r['store_id'],
        requested_at: r['date_requested'],
      }),
    });
  },
});

/** Labels of the options of an attribute, by `code:value`. */
function labelsOf(attributes: readonly Row[]): Map<string, unknown> {
  return new Map(
    attributes.flatMap((a) =>
      list(a['options']).map((o) => [`${a['attribute_code']}:${o['value']}`, o['label']] as const),
    ),
  );
}

const getReturn = defineStoreTool({
  name: 'get_return',
  title: 'Get a return',
  description:
    'Read one return (RMA) by its number: why the customer sent back each product (reason, condition, wanted resolution), units requested, received and approved, and tracking numbers. Comments and e-mail only where the connection allows customer data. search_returns finds the number. Not paged.',
  pack: 'returns',
  storeScope: 'check',
  views: 'filter',
  cost: 4,
  needs: [returns],
  input: {
    return_number: NUMBER.optional().describe('The number people see. Give this or return_id'),
    return_id: z.number().int().positive().optional().describe('The internal id'),
  },
  async handler(args, call) {
    if ((args.return_number === undefined) === (args.return_id === undefined))
      throw new SabError(ErrorCode.InputInvalid, 'Give either return_number or return_id.');
    const personal = call.connection.customerData;
    const { visible } = call;
    const view = await storeViewId(call);
    const ids = view !== undefined ? [view] : visible?.viewIds;
    // Searched, not read by its id: the store answers with an empty return where there is none.
    const filters: Filter[] = [
      args.return_number === undefined
        ? { field: 'entity_id', condition: 'eq', value: args.return_id as number }
        : { field: 'increment_id', condition: 'eq', value: args.return_number },
      ...(ids === undefined ? [] : [{ field: 'store_id', condition: 'in', value: ids } as const]),
    ];
    const { rows } = rowsIn(
      await call.run(returns, {
        fields: [
          'entity_id',
          'increment_id',
          'status',
          'order_id',
          'order_increment_id',
          'store_id',
          'date_requested',
          ...[
            'entity_id',
            'order_item_id',
            'status',
            'reason',
            'condition',
            'resolution',
            'qty_requested',
            'qty_authorized',
            'qty_returned',
            'qty_approved',
          ].map((f) => `items.${f}`),
          'tracks.carrier_title',
          'tracks.track_number',
          ...(personal
            ? [
                'customer_id',
                'customer_custom_email',
                'comments.created_at',
                'comments.admin',
                'comments.status',
                'comments.comment',
              ]
            : []),
        ],
        filters,
        limit: 2,
      }),
    );
    // One outside the limit, or another than the one asked for, is no return at all.
    const found = rows.filter(
      (r) =>
        (ids === undefined || oneOf(ids, r['store_id'])) &&
        (args.return_number === undefined
          ? String(r['entity_id']) === String(args.return_id)
          : String(r['increment_id']).toLowerCase() === args.return_number.toLowerCase()),
    );
    const r = found[0];
    if (r === undefined)
      throw new SabError(ErrorCode.NotFound, 'There is no such return.', {
        hint: 'return_number is the number people see; return_id is the internal id. search_returns finds both.',
      });
    if (found.length > 1)
      throw new SabError(ErrorCode.InputInvalid, 'Several store views have a return with this number.', {
        hint: 'Add store_view, or use return_id from search_returns.',
      });

    const orderId = num(r['order_id']);
    const [attributes, order] = await together([
      attempt(
        call
          .run(returnAttributes, {
            fields: ['attribute_code', 'options.label', 'options.value'],
            all: true,
          })
          .then(rowsIn),
      ),
      orderId === 0
        ? undefined
        : attempt(
            call
              .run(orders, {
                fields: ['entity_id', 'store_id', 'items.item_id', 'items.sku', 'items.name'],
                filters: [
                  { field: 'entity_id', condition: 'eq', value: orderId },
                  ...(visible === undefined
                    ? []
                    : [{ field: 'store_id', condition: 'in', value: visible.viewIds } as const]),
                ],
                limit: 1,
              })
              .then(rowsIn),
          ),
    ]);
    const notes = personal ? [] : [HIDDEN_NOTE];
    const labels = 'failed' in attributes ? new Map<string, unknown>() : labelsOf(attributes.value.rows);
    if ('failed' in attributes)
      notes.push(
        `The labels of reasons, conditions and resolutions could not be read (${attributes.failed}): their ids are shown.`,
      );
    const theOrder =
      order === undefined || 'failed' in order
        ? undefined
        : order.value.rows.find(
            (o) =>
              num(o['entity_id']) === orderId &&
              (visible === undefined || oneOf(visible.viewIds, o['store_id'])),
          );
    if (theOrder === undefined)
      notes.push('The order could not be read, so its products are only shown by the id of their line.');
    const products = new Map(list(theOrder?.['items']).map((i) => [String(i['item_id']), i]));
    const label = (code: string, v: unknown): unknown =>
      v === undefined || v === null || v === '' ? undefined : (labels.get(`${code}:${v}`) ?? v);

    const record = {
      return_number: r['increment_id'],
      return_id: r['entity_id'],
      status: r['status'],
      order_number: r['order_increment_id'],
      order_id: r['order_id'],
      store_view_id: r['store_id'],
      requested_at: r['date_requested'],
      ...(personal ? { customer_id: r['customer_id'], customer_email: r['customer_custom_email'] } : {}),
    };
    const lines = list(r['items']).map((i) => {
      const p = products.get(String(i['order_item_id']));
      return {
        order_item_id: i['order_item_id'],
        sku: p?.['sku'],
        name: p?.['name'],
        status: i['status'],
        reason: label('reason', i['reason']),
        condition: label('condition', i['condition']),
        resolution: label('resolution', i['resolution']),
        // The store leaves out what nobody filled in yet: that is not zero.
        requested: i['qty_requested'],
        authorized: i['qty_authorized'],
        received: i['qty_returned'],
        approved: i['qty_approved'],
      };
    });
    const tracking = list(r['tracks']).map((t) => ({
      carrier: t['carrier_title'],
      number: t['track_number'],
    }));
    const comments = list(r['comments']).map((c) => ({
      created_at: c['created_at'],
      by: yes(c['admin']) ? 'store' : 'customer',
      status: c['status'],
      comment: c['comment'],
    }));
    return shapeResult(call.ctx, {
      summary: `One return with ${lines.length} line(s), ${call.where}.`,
      notes,
      blocks: [
        { source: 'return', rows: facts(record), columns: ['field', 'value'] },
        {
          source: 'lines',
          rows: lines,
          columns: [
            'order_item_id',
            'sku',
            'name',
            'status',
            'reason',
            'condition',
            'resolution',
            'requested',
            'authorized',
            'received',
            'approved',
          ],
        },
        { source: 'tracking', rows: tracking, columns: ['carrier', 'number'] },
        ...(personal
          ? [{ source: 'comments', rows: comments, columns: ['created_at', 'by', 'status', 'comment'] }]
          : []),
      ],
      structured: { return: record, lines, tracking, ...(personal ? { comments } : {}) },
      links: adminLinks(call.connection, [
        ['return', r['entity_id'], r['increment_id']],
        // Only when the order itself was read and found inside the limit.
        ['order', theOrder?.['entity_id'], r['order_increment_id']],
        ['customer', r['customer_id']],
      ]),
    });
  },
});

export const returnsAccess: readonly Access[] = [
  {
    permission: 'Sales > Operations > Returns',
    pack: 'returns',
    tools: ['search_returns', 'get_return'],
    op: returns,
    input: { fields: ['entity_id'], limit: 1 },
    optional: true,
  },
];

export const returnsPack: Pack = {
  id: 'returns',
  title: 'Returns of Adobe Commerce',
  byDefault: false,
  tools: [searchReturns, getReturn],
};
