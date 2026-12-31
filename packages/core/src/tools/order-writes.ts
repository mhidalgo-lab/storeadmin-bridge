// SPDX-License-Identifier: Apache-2.0
// Changes to orders (ADR-0023). Each reads the order first, refuses what the store would refuse, and shows no data of the
// customer. Behaviour of the platform: docs/RESEARCH.md.
import { z } from 'zod';
import type { Row } from '../commerce/answer.ts';
import type { Filter } from '../commerce/request.ts';
import { outsideLimit } from '../commerce/store-limit.ts';
import { defineWriteOperation, type WriteOperation } from '../commerce/write-operation.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import type { Pack } from '../registry.ts';
import { defineStoreWriteTool, type StoreCall } from '../store-tool.ts';
import type { ToolDefinition } from '../tool.ts';
import type { PreviewChange, WriteConfirmation } from '../writes/types.ts';
import { oneOrder, orders, shipments, WHICH_ORDER } from './orders.ts';
import { riskyContent } from './risky-content.ts';
import { list, num, oneOf, rowsIn, yes } from './shared.ts';

const ORDER_ID = { type: 'integer' } as const;

export const addComment: WriteOperation = defineWriteOperation({
  id: 'sales.add_comment',
  write: 'POST /V1/orders/{id}/comments',
  params: { id: ORDER_ID },
  body: z.strictObject({
    statusHistory: z.strictObject({
      comment: z.string(),
      status: z.string(),
      is_customer_notified: z.union([z.literal(0), z.literal(1)]),
      is_visible_on_front: z.union([z.literal(0), z.literal(1)]),
    }),
  }),
});

const trackFields = { track_number: z.string(), title: z.string(), carrier_code: z.string() };

export const shipOrder: WriteOperation = defineWriteOperation({
  id: 'sales.ship',
  write: 'POST /V1/order/{orderId}/ship',
  params: { orderId: ORDER_ID },
  body: z.strictObject({
    items: z.array(z.strictObject({ order_item_id: z.number(), qty: z.number() })).optional(),
    notify: z.boolean().optional(),
    tracks: z.array(z.strictObject(trackFields)).optional(),
    arguments: z
      .strictObject({ extension_attributes: z.strictObject({ source_code: z.string() }) })
      .optional(),
  }),
});

export const addTrack: WriteOperation = defineWriteOperation({
  id: 'sales.add_tracking',
  write: 'POST /V1/shipment/track',
  body: z.strictObject({
    entity: z.strictObject({ order_id: z.number(), parent_id: z.number(), ...trackFields }),
  }),
});

export const shipmentSearch: Operation = defineOperation('sales.shipment_search', {
  rest: 'GET /V1/shipments',
  search: { entity_id: ['eq'], increment_id: ['eq'], store_id: ['in'] },
});

/** A number of the store is shown in our own words only when it looks like one. */
const orderName = (order: Row): string => {
  const n = String(order['increment_id']);
  return /^[\w-]{1,50}$/.test(n) ? n : `with id ${num(order['entity_id'])}`;
};

const invalid = (message: string, hint?: string): SabError =>
  new SabError(ErrorCode.InputInvalid, message, hint === undefined ? {} : { hint });

const EMAIL_BOX: WriteConfirmation = { key: 'email_customer', title: 'Send an e-mail to the customer' };
const NOTIFY = z.boolean().optional();

/** The status as the order holds it now. */
async function statusNow(call: StoreCall, orderId: number): Promise<PreviewChange[]> {
  const got = rowsIn(
    await call.run(orders, {
      fields: ['entity_id', 'status'],
      filters: [{ field: 'entity_id', condition: 'eq', value: orderId }],
      limit: 1,
    }),
  );
  return [{ label: 'Status', after: String(got.rows[0]?.['status'] ?? '') }];
}

const addOrderComment = defineStoreWriteTool({
  name: 'add_order_comment',
  title: 'Add an order comment',
  description:
    'Add a comment or note to the history of one order, for staff only unless visible_to_customer. The status of the order stays. An e-mail goes out only with notify_customer. To read the history use get_order. Not paged.',
  pack: 'order-writes',
  storeScope: 'check',
  planCost: 1,
  needs: [orders, addComment],
  input: {
    ...WHICH_ORDER,
    comment: z.string().trim().min(1).max(2000).describe('The text of the comment'),
    visible_to_customer: z
      .boolean()
      .optional()
      .describe('The customer sees it in their account. Default false'),
    notify_customer: NOTIFY.describe('E-mail it to the customer, who then also sees it. Default false'),
  },
  async plan(args, call) {
    const order = await oneOrder(args, call, ['entity_id', 'increment_id', 'status']);
    const id = num(order['entity_id']);
    const status = String(order['status'] ?? '');
    if (status === '') throw invalid('The store does not say which status this order has.');
    const notify = args.notify_customer === true;
    const visible = notify || args.visible_to_customer === true;
    const risky = riskyContent('', args.comment);
    return {
      operation: addComment,
      params: { id },
      // The status goes back as it is: some versions of the platform clear it when it is left out.
      body: {
        statusHistory: {
          comment: args.comment,
          status,
          is_customer_notified: notify ? 1 : 0,
          is_visible_on_front: visible ? 1 : 0,
        },
      },
      scope: 'all',
      summary: `Add a comment to order ${orderName(order)} on "${call.connection.name}"`,
      changes: [
        { label: 'Order', after: String(order['increment_id']) },
        { label: 'Comment', after: args.comment },
        { label: 'Visible to the customer', after: visible ? 'yes' : 'no' },
        { label: 'E-mail to the customer', after: notify ? 'yes' : 'no' },
        { label: 'Status', before: status, after: status },
      ],
      confirmations: [
        ...(notify ? [EMAIL_BOX] : []),
        ...(risky.length === 0
          ? []
          : [{ key: 'active_content', title: `The comment holds ${risky.join(', ')}` }]),
      ],
      notes: notify
        ? ['The store sends the e-mail only if e-mails for order comments are switched on in it.']
        : [],
      targets: [String(id)],
    };
  },
  readBack: (_args, call, plan) => statusNow(call, num(plan.params?.['id'])),
});

const ITEM_FIELDS = [
  'item_id',
  'parent_item_id',
  'sku',
  'name',
  'product_type',
  'is_virtual',
  'locked_do_ship',
  'qty_ordered',
  'qty_shipped',
  'qty_refunded',
  'qty_canceled',
].map((f) => `items.${f}`);

/** One line of an order, as far as shipping goes. */
interface Line {
  readonly id: number;
  readonly parent: number | undefined;
  readonly type: string;
  readonly text: string;
  readonly ordered: number;
  readonly left: number;
  readonly virtual: boolean;
}

const round = (n: number): number => Math.round(n * 1e8) / 1e8;

const lineOf = (i: Row): Line => ({
  id: num(i['item_id']),
  parent:
    i['parent_item_id'] === undefined || i['parent_item_id'] === null ? undefined : num(i['parent_item_id']),
  type: String(i['product_type']),
  text: `${String(i['sku'])} (${String(i['name'])})`,
  ordered: num(i['qty_ordered']),
  // As Mage-OS 4.2 and Adobe Commerce 2.4.9 count it.
  left: Math.max(
    0,
    round(num(i['qty_ordered']) - num(i['qty_shipped']) - num(i['qty_refunded']) - num(i['qty_canceled'])),
  ),
  virtual: yes(i['is_virtual']),
});

interface Shipping {
  /** Absent: the store ships all that is left. */
  readonly items?: ReadonlyArray<{ order_item_id: number; qty: number }>;
  readonly changes: PreviewChange[];
  readonly bundles: boolean;
}

/** What the request ships, and what a person is told about it. */
function shipping(lines: readonly Line[], wanted: ReadonlyMap<number, number> | undefined): Shipping {
  const partsOf = (l: Line) => lines.filter((c) => c.parent === l.id && !c.virtual);
  const changes: PreviewChange[] = [];
  const items = new Map<number, number>();
  let bundles = false;
  const one = (l: Line, qty: number) =>
    changes.push({ label: `Item ${l.id}`, after: `ship ${qty} of ${l.left} left: ${l.text}` });
  const part = (c: Line, of: number, qty: number) =>
    changes.push({ label: `Item ${c.id}, part of item ${of}`, after: `ship ${qty}: ${c.text}` });
  const bundleHead = (l: Line) => {
    bundles = true;
    changes.push({ label: `Item ${l.id}`, after: `bundle with the parts below: ${l.text}` });
  };

  if (wanted === undefined) {
    for (const l of lines.filter((x) => x.parent === undefined)) {
      if (l.type === 'bundle') {
        const parts = partsOf(l).filter((c) => c.left > 0);
        if (l.left === 0 || parts.length === 0) continue;
        bundleHead(l);
        for (const c of parts) part(c, l.id, c.left);
      } else if (!l.virtual && l.left > 0) {
        one(l, l.left);
        items.set(l.id, l.left);
      }
    }
    if (changes.length === 0) throw invalid('Nothing is left to ship on this order.');
  } else
    for (const [id, qty] of wanted) {
      const l = lines.find((x) => x.id === id);
      if (l === undefined) throw invalid(`This order has no item ${id}.`, 'get_order shows the item ids.');
      const head = l.parent === undefined ? undefined : lines.find((x) => x.id === l.parent);
      if (head !== undefined && head.type !== 'bundle')
        throw invalid(`Item ${id} is the variant of item ${head.id}: name item ${head.id} instead.`);
      if (l.virtual) throw invalid(`Item ${id} is virtual: there is nothing to ship.`);
      if (qty > l.left) throw invalid(`Item ${id} has only ${l.left} left to ship.`);
      items.set(id, qty);
      if (l.type === 'bundle') {
        bundleHead(l);
        for (const c of partsOf(l)) part(c, id, Math.min(c.left, round((c.ordered / l.ordered) * qty)));
      } else if (head !== undefined) {
        // Measured: the store takes the bundle or its parts, by how the bundle ships, and never both.
        if (wanted.has(head.id))
          throw invalid(`Item ${id} is a part of item ${head.id}: name the bundle or its parts, not both.`);
        bundles = true;
        part(l, head.id, qty);
      } else one(l, qty);
    }
  // Without a list the store ships a bundle right, whether it ships as one or by its parts.
  if (wanted === undefined && bundles) return { changes, bundles };
  return { items: [...items].map(([order_item_id, qty]) => ({ order_item_id, qty })), changes, bundles };
}

const CARRIER = z
  .string()
  .regex(/^[a-z0-9_]{1,32}$/, 'must be a carrier code, such as custom or ups')
  .optional()
  .describe('Such as ups, usps or dhl. Default: custom');
const TRACK_NUMBER = z.string().trim().min(1).max(100);
const TITLE = z.string().trim().min(1).max(100).optional().describe('Name of the carrier that people read');

const track = (t: { number: string; carrier_code?: string | undefined; title?: string | undefined }) => {
  const carrier_code = t.carrier_code ?? 'custom';
  return { track_number: t.number, title: t.title ?? carrier_code, carrier_code };
};

const createShipment = defineStoreWriteTool({
  name: 'create_shipment',
  title: 'Create a shipment',
  description:
    'Ship an order: mark its goods as shipped, all that is left or some items, with tracking numbers. Cannot be undone. No invoice is made. For a number on an existing shipment use add_shipment_tracking. Not paged.',
  pack: 'order-writes',
  storeScope: 'check',
  destructive: true,
  planCost: 1,
  readBackCost: 2,
  needs: [orders, shipments, shipOrder],
  input: {
    ...WHICH_ORDER,
    items: z
      .array(z.strictObject({ order_item_id: z.number().int().positive(), qty: z.number().positive() }))
      .min(1)
      .max(50)
      .optional()
      .describe('Item ids and quantities of get_order. Default: all that is left'),
    tracking: z
      .array(z.strictObject({ number: TRACK_NUMBER, carrier_code: CARRIER, title: TITLE }))
      .min(1)
      .max(5)
      .optional(),
    source_code: z
      .string()
      .regex(/^[\w-]{1,64}$/, 'must be a source code')
      .optional()
      .describe('Inventory source the goods leave from. Default: the store chooses'),
    notify_customer: NOTIFY.describe('E-mail the shipment to the customer. Default false'),
  },
  async plan(args, call) {
    const order = await oneOrder(args, call, [
      'entity_id',
      'increment_id',
      'status',
      'state',
      ...ITEM_FIELDS,
    ]);
    const id = num(order['entity_id']);
    const state = String(order['state']);
    const stopped: Readonly<Record<string, string>> = {
      holded: 'This order is on hold: release it first.',
      payment_review: 'The payment of this order is in review.',
      canceled: 'This order is canceled.',
    };
    if (Object.hasOwn(stopped, state)) throw invalid(stopped[state] as string);
    const wanted =
      args.items === undefined ? undefined : new Map(args.items.map((i) => [i.order_item_id, i.qty]));
    if (wanted !== undefined && wanted.size !== args.items?.length)
      throw invalid('An item is named twice in items.');
    const all = list(order['items']);
    const lines = all.filter((i) => !yes(i['locked_do_ship'])).map(lineOf);
    const what = shipping(lines, wanted);
    const tracks = (args.tracking ?? []).map(track);
    const notify = args.notify_customer === true;
    return {
      operation: shipOrder,
      params: { orderId: id },
      body: {
        ...(what.items === undefined ? {} : { items: what.items }),
        ...(notify ? { notify: true } : {}),
        ...(tracks.length === 0 ? {} : { tracks }),
        ...(args.source_code === undefined
          ? {}
          : { arguments: { extension_attributes: { source_code: args.source_code } } }),
      },
      scope: 'all',
      summary: `Ship ${wanted === undefined ? 'all that is left' : 'some items'} of order ${orderName(order)} on "${call.connection.name}"`,
      changes: [
        { label: 'Order', after: String(order['increment_id']) },
        { label: 'Status now', after: String(order['status']) },
        ...what.changes,
        ...tracks.map((t) => ({
          label: 'Tracking number',
          after: `${t.track_number}, carrier ${t.carrier_code} (${t.title})`,
        })),
        { label: 'Stock is taken from', after: args.source_code ?? 'the source that the store chooses' },
        { label: 'E-mail to the customer', after: notify ? 'yes' : 'no' },
      ],
      confirmations: [
        { key: 'cannot_undo', title: 'This cannot be undone: the goods count as shipped' },
        ...(notify ? [EMAIL_BOX] : []),
      ],
      notes: [
        'No invoice is made and no payment is taken.',
        ...(state === 'new' ? ['A new order moves on to processing.'] : []),
        ...(wanted !== undefined && what.bundles
          ? [
              'A bundle ships as one or by its parts, as its product says. The store refuses the other way: then name the bundle item alone, or its parts.',
            ]
          : []),
        ...(notify
          ? ['The store sends the e-mail only if e-mails for shipments are switched on in it.']
          : []),
      ],
      targets: [String(id)],
    };
  },
  async readBack(_args, call, plan, response) {
    const id = num(plan.params?.['orderId']);
    const status = await statusNow(call, id);
    const got = rowsIn(
      await call.run(shipments, {
        fields: ['entity_id', 'increment_id', 'total_qty'],
        filters: [{ field: 'order_id', condition: 'eq', value: id }],
        limit: 100,
      }),
    );
    const made = got.rows.find((r) => String(r['entity_id']) === String(response));
    return [
      ...status,
      { label: 'Shipment number', after: made === undefined ? null : String(made['increment_id']) },
      { label: 'Quantity in this shipment', after: made === undefined ? null : num(made['total_qty']) },
    ];
  },
  result: (response) => ({ data: { shipmentId: num(response) } }),
});

/** The one shipment the arguments name, in a store view the caller may see. */
async function oneShipment(
  args: { shipment_id?: number | undefined; shipment_number?: string | undefined },
  call: StoreCall,
): Promise<Row> {
  if ((args.shipment_id === undefined) === (args.shipment_number === undefined))
    throw invalid('Give either shipment_number or shipment_id.');
  const filters: Filter[] = [
    args.shipment_id === undefined
      ? { field: 'increment_id', condition: 'eq', value: args.shipment_number as string }
      : { field: 'entity_id', condition: 'eq', value: args.shipment_id },
  ];
  const { visible } = call;
  if (visible !== undefined) filters.push({ field: 'store_id', condition: 'in', value: visible.viewIds });
  const { rows } = rowsIn(
    await call.run(shipmentSearch, {
      fields: [
        'entity_id',
        'increment_id',
        'order_id',
        'store_id',
        'tracks.track_number',
        'tracks.carrier_code',
      ],
      filters,
      limit: 2,
    }),
  );
  // A store that does not keep to the filter must not lead a change to a record of another store.
  if (visible !== undefined && !rows.every((r) => oneOf(visible.viewIds, r['store_id'])))
    throw outsideLimit();
  const [found, more] = rows;
  if (found === undefined)
    throw new SabError(ErrorCode.NotFound, 'There is no such shipment.', {
      hint: 'list_order_documents shows the shipment numbers of an order.',
    });
  if (more !== undefined) throw invalid('Several shipments have this number: use shipment_id.');
  return found;
}

const addShipmentTracking = defineStoreWriteTool({
  name: 'add_shipment_tracking',
  title: 'Add a tracking number',
  description:
    'Give a parcel already recorded as sent its carrier and tracking code. Nothing is e-mailed. The shipment number comes from list_order_documents; goods still waiting need create_shipment. Not paged.',
  pack: 'order-writes',
  storeScope: 'check',
  planCost: 1,
  needs: [shipmentSearch, addTrack],
  input: {
    shipment_number: z
      .string()
      .regex(/^[\w-]{1,50}$/, 'must be a shipment number')
      .optional()
      .describe('The number people see. Give this or shipment_id'),
    shipment_id: z.number().int().positive().optional().describe('The internal id'),
    number: TRACK_NUMBER.describe('The tracking number'),
    carrier_code: CARRIER,
    title: TITLE,
  },
  async plan(args, call) {
    const found = await oneShipment(args, call);
    const id = num(found['entity_id']);
    const t = track(args);
    const present = list(found['tracks']);
    if (present.some((x) => String(x['track_number']) === t.track_number))
      throw invalid('This shipment already has this tracking number.');
    return {
      operation: addTrack,
      body: { entity: { order_id: num(found['order_id']), parent_id: id, ...t } },
      scope: 'all',
      summary: `Add a tracking number to the shipment with id ${id} on "${call.connection.name}"`,
      changes: [
        { label: 'Shipment number', after: String(found['increment_id']) },
        { label: 'Tracking numbers now', after: present.length },
        { label: 'New tracking number', after: t.track_number },
        { label: 'Carrier code', after: t.carrier_code },
        { label: 'Carrier name', after: t.title },
      ],
      notes: ['The store sends no e-mail for this.'],
      targets: [String(id)],
    };
  },
  async readBack(_args, call, plan) {
    const { entity } = plan.body as { entity: { parent_id: number } };
    const found = await oneShipment({ shipment_id: entity.parent_id }, call);
    return [
      {
        label: 'Tracking numbers',
        after: list(found['tracks'])
          .map((t) => String(t['track_number']))
          .join(', '),
      },
    ];
  },
});

const tools: readonly ToolDefinition[] = [addOrderComment, createShipment, addShipmentTracking];
export const orderWritesPack: Pack = {
  id: 'order-writes',
  title: 'Changes: order comments and shipments',
  byDefault: false,
  tools,
};
