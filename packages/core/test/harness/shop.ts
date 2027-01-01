// SPDX-License-Identifier: Apache-2.0
// A small invented shop behind every endpoint the built-in tools read. `mark` changes every free text of the store,
// so a test can put hostile text everywhere at once.

import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { Stores, TelemetryObserver, ToolContext } from '../../src/index.ts';
import {
  BUILT_IN_PACKS,
  buildMcpServer,
  builtInRegistry,
  type Connection,
  Profiles,
  Toolset,
} from '../../src/index.ts';
import { fakeSaas } from './fake-saas.ts';
import { type FakeReply, type FakeRequest, fakeStore, type Handler, search } from './fake-store.ts';
import { testContext } from './index.ts';
import { PACK_FIXTURES } from './packs/index.ts';

type Row = Record<string, unknown>;
type Mark = (text: string) => string;

const time = '2026-05-20 10:00:00';

export interface Shop {
  products: Row[];
  orders: Row[];
  categories: Row[];
  invoices: Row[];
  shipments: Row[];
  creditMemos: Row[];
  attribute: Row;
  views: Row[];
  websites: Row[];
  groups: Row[];
  configs: Row[];
  stockItem: Row;
  sources: Row[];
  stocks: Row[];
  storefront: Row[];
  /** Of the optional packs, by path (harness/packs). */
  lists: Record<string, Row[]>;
  plain: Record<string, unknown>;
  mark: Mark;
}

export function shopData(mark: Mark = (t) => t): Shop {
  const item = (over: Row): Row => ({
    item_id: 1,
    sku: 'MUG-1',
    name: mark('Mug'),
    product_type: 'simple',
    price: 10,
    row_total: 20,
    qty_ordered: 2,
    qty_invoiced: 0,
    qty_shipped: 0,
    qty_refunded: 0,
    qty_canceled: 0,
    ...over,
  });
  const order = (id: number, state: string, over: Row = {}): Row => ({
    entity_id: id,
    increment_id: `00000000${id}`,
    status: state,
    state,
    store_id: 1,
    created_at: time,
    updated_at: '2026-05-31 12:00:00',
    order_currency_code: 'EUR',
    grand_total: 25,
    total_due: 25,
    coupon_code: mark('SPRING'),
    shipping_description: mark('Flat rate'),
    payment: { method: 'checkmo', cc_last4: '4242', additional_information: ['payment-secret'] },
    customer_email: 'ada@example.com',
    customer_firstname: mark('Ada'),
    customer_lastname: 'Example',
    billing_address: {
      firstname: 'Ada',
      city: mark('Vienna'),
      street: ['1 Sample Street'],
      telephone: '5550100',
    },
    extension_attributes: {
      shipping_assignments: [{ shipping: { address: { city: 'Graz', postcode: '8010' } } }],
    },
    status_histories: [{ created_at: time, status: state, comment: mark('Ada called from 5550100') }],
    items: [item({})],
    ...over,
  });
  const done = { qty_invoiced: 2, qty_shipped: 2 };
  const products: Row[] = [
    {
      id: 1,
      sku: 'MUG-1',
      name: mark('Mug'),
      type_id: 'simple',
      attribute_set_id: 4,
      status: 1,
      visibility: 4,
      price: 10,
      updated_at: time,
      extension_attributes: { website_ids: [1], category_links: [{ category_id: '3' }] },
      custom_attributes: [
        { attribute_code: 'description', value: mark('A mug') },
        { attribute_code: 'color', value: '7' },
        { attribute_code: 'category_ids', value: ['3'] },
      ],
    },
    {
      id: 2,
      sku: 'OFF-1',
      name: 'Off',
      type_id: 'simple',
      status: 2,
      visibility: 1,
      price: 0,
      updated_at: time,
      extension_attributes: { website_ids: [2] },
      custom_attributes: [],
    },
    {
      id: 3,
      sku: 'A/B 1',
      name: 'Slash',
      type_id: 'simple',
      status: 1,
      visibility: 4,
      price: 5,
      updated_at: time,
      extension_attributes: { website_ids: [1] },
      custom_attributes: [{ attribute_code: 'category_ids', value: ['3', '4'] }],
    },
    {
      id: 4,
      sku: 'GONE-1',
      name: 'Not indexed',
      type_id: 'configurable',
      status: 1,
      visibility: 4,
      updated_at: time,
      extension_attributes: { website_ids: [1], category_links: [{ category_id: '3' }] },
      custom_attributes: [],
    },
  ];
  return {
    products,
    orders: [
      order(1, 'new'),
      order(2, 'complete', { total_due: 0, items: [item(done)] }),
      order(3, 'holded', { store_id: 2, hold_before_state: 'processing' }),
      order(4, 'processing', {
        total_due: 0,
        updated_at: '2026-05-01 12:00:00',
        items: [
          // A variant repeats its line; a download has nothing to ship; a bundle ships in parts.
          item({ product_type: 'configurable', qty_invoiced: 2, qty_shipped: 1 }),
          item({ item_id: 2, parent_item_id: 1, price: 0 }),
          item({ item_id: 3, product_type: 'downloadable', is_virtual: 1, qty_invoiced: 2 }),
          item({ item_id: 4, product_type: 'bundle', qty_invoiced: 2 }),
          item({ item_id: 5, parent_item_id: 4, ...done }),
        ],
      }),
      order(5, 'payment_review'),
      order(6, 'canceled', { items: [item({ qty_canceled: 2 })] }),
    ],
    categories: [
      {
        id: 2,
        parent_id: 1,
        name: 'Root',
        is_active: true,
        include_in_menu: true,
        level: 1,
        position: 1,
        path: '1/2',
      },
      {
        id: 3,
        parent_id: 2,
        name: mark('Kitchen'),
        is_active: true,
        include_in_menu: false,
        level: 2,
        position: 1,
        path: '1/2/3',
      },
    ],
    invoices: [
      { order_id: 2, store_id: 1, increment_id: '900000001', created_at: time, state: 2, grand_total: 25 },
    ],
    shipments: [
      {
        order_id: 2,
        store_id: 1,
        increment_id: '800000001',
        created_at: time,
        total_qty: 2,
        tracks: [{ title: mark('Post'), track_number: mark('TRACK-1') }],
      },
    ],
    creditMemos: [{ order_id: 0 }],
    attribute: {
      attribute_id: 93,
      attribute_code: 'color',
      default_frontend_label: mark('Color'),
      frontend_input: 'select',
      scope: 'global',
      is_filterable: '2',
      is_searchable: '1',
      options: [
        { label: ' ', value: '' },
        { label: mark('Red'), value: '7' },
      ],
    },
    views: [
      { id: 0, code: 'admin', name: 'Admin', website_id: 0, store_group_id: 0, is_active: 1 },
      { id: 1, code: 'default', name: mark('English'), website_id: 1, store_group_id: 1, is_active: 1 },
      { id: 2, code: 'fr', name: 'French', website_id: 2, store_group_id: 2, is_active: 0 },
    ],
    websites: [
      { id: 0, code: 'admin' },
      { id: 1, code: 'base' },
      { id: 2, code: 'second' },
    ],
    groups: [
      { id: 1, name: mark('Main'), root_category_id: 2 },
      { id: 2, name: 'Second', root_category_id: 2 },
    ],
    configs: [
      {
        id: 1,
        locale: 'en_US',
        default_display_currency_code: 'EUR',
        timezone: 'Europe/Vienna',
        base_url: 'https://store.example.com/',
      },
    ],
    stockItem: {
      qty: 0,
      is_in_stock: true,
      manage_stock: true,
      backorders: 0,
      min_qty: 0,
      min_sale_qty: 1,
    },
    sources: [
      { sku: 'MUG-1', source_code: 'east', quantity: 12, status: 1 },
      { sku: 'MUG-1', source_code: 'default', quantity: 0, status: 0 },
    ],
    stocks: [
      {
        stock_id: 1,
        name: mark('Default Stock'),
        extension_attributes: { sales_channels: [{ code: 'base' }] },
      },
    ],
    storefront: [
      { sku: 'MUG-1', stock_status: 'IN_STOCK' },
      { sku: 'A/B 1', stock_status: 'OUT_OF_STOCK' },
    ],
    lists: Object.assign({}, ...PACK_FIXTURES.map((p) => p.lists(mark))),
    plain: Object.assign({}, ...PACK_FIXTURES.map((p) => p.plain?.(mark))),
    mark,
  };
}

/** Everything of the website a limited person may not see carries this, or one of these ids. */
export const OUTSIDE: RegExp =
  /qxz|\b(?:9077|9088|9099|2090|2091|9701|9702|9703|9601|9602|9055|9555|9999)\b|9000096/i;

/**
 * The shop with a second website of its own: a store view, group, root category, products, orders, documents, sources and
 * stocks. The product MUG-1 is in both websites. `base` keeps the store view `default`.
 */
export function twoSites(shop: Shop = shopData()): Shop {
  const [mug, off, ...rest] = shop.products as [Row, Row, ...Row[]];
  const order = shop.orders[0] as Row;
  const theirs = (id: number, increment: string): Row => ({
    ...order,
    entity_id: id,
    increment_id: increment,
    store_id: 9088,
    coupon_code: 'QXZ-COUPON',
    shipping_description: 'QXZ-SHIPPING',
    items: (order['items'] as Row[]).map((i) => ({ ...i, sku: 'QXZ-SKU', name: 'QXZ product' })),
  });
  const hidden = (id: number, sku: string): Row => ({
    ...mug,
    id,
    sku,
    name: 'QXZ product',
    extension_attributes: { website_ids: [9077], category_links: [{ category_id: '2091' }] },
    custom_attributes: [{ attribute_code: 'description', value: 'QXZ description' }],
  });
  const category = (id: number, parent: number, path: string, level: number): Row => ({
    ...(shop.categories[0] as Row),
    id,
    parent_id: parent,
    name: `QXZ category ${level}`,
    level,
    path,
  });
  const stock = (id: number, name: string, codes: string[]): Row => ({
    stock_id: id,
    name,
    extension_attributes: { sales_channels: codes.map((code) => ({ type: 'website', code })) },
  });
  return {
    ...shop,
    products: [
      // Newest first in the searches, so that a store that ignores a filter shows them on the first page.
      { ...hidden(9701, 'QXZ-SKU'), updated_at: '2026-05-25 10:00:00' },
      hidden(9703, 'QXZ/SKU'),
      {
        ...mug,
        extension_attributes: {
          website_ids: [1, 9077],
          category_links: [{ category_id: '3' }, { category_id: '2091' }],
          configurable_product_links: [9702],
        },
      },
      { ...off, extension_attributes: { website_ids: [9077] }, sku: 'QXZ-OFF', name: 'QXZ off' },
      ...rest,
    ],
    orders: [
      { ...theirs(9601, '900009601'), created_at: '2026-05-25 10:00:00' },
      // The same number as an order of the other website.
      theirs(9602, '000000001'),
      ...shop.orders.map((o) => (o['store_id'] === 2 ? { ...o, store_id: 9088 } : o)),
    ],
    categories: [...shop.categories, category(2090, 1, '1/2090', 1), category(2091, 2090, '1/2090/2091', 2)],
    invoices: [
      { ...(shop.invoices[0] as Row), order_id: 9601, store_id: 9088, increment_id: 'QXZ-INVOICE' },
      ...shop.invoices,
    ],
    shipments: [
      { ...(shop.shipments[0] as Row), order_id: 9601, store_id: 9088, increment_id: 'QXZ-SHIPMENT' },
      ...shop.shipments,
    ],
    creditMemos: [{ order_id: 9601, store_id: 9088, increment_id: 'QXZ-MEMO' }],
    views: [
      shop.views[0] as Row,
      shop.views[1] as Row,
      { id: 9088, code: 'qxz_view', name: 'QXZ view', website_id: 9077, store_group_id: 9099, is_active: 1 },
    ],
    websites: [
      { id: 0, code: 'admin' },
      { id: 1, code: 'base' },
      { id: 9077, code: 'qxz_site' },
    ],
    groups: [
      { id: 1, name: 'Main', website_id: 1, root_category_id: 2 },
      { id: 9099, name: 'QXZ group', website_id: 9077, root_category_id: 2090 },
    ],
    configs: [
      shop.configs[0] as Row,
      { id: 9088, locale: 'qxz_QX', timezone: 'QXZ/Zone', base_url: 'https://qxz.example.com/' },
    ],
    sources: [
      { sku: 'MUG-1', source_code: 'qxz_source', quantity: 9555, status: 1 },
      { sku: 'QXZ-SKU', source_code: 'qxz_source', quantity: 9555, status: 1 },
      ...shop.sources,
    ],
    stocks: [
      stock(9055, 'QXZ stock', ['qxz_site']),
      stock(1, 'Default Stock', ['base']),
      stock(2, 'Shared Stock', ['base', 'qxz_site']),
    ],
    storefront: [...shop.storefront, { sku: 'QXZ-SKU', stock_status: 'IN_STOCK' }],
    // Theirs first, so that a store that ignores a filter shows them on the first page.
    lists: PACK_FIXTURES.reduce(
      (all, { others }) => {
        for (const [path, rows] of Object.entries(others?.lists ?? {}))
          all[path] = [...rows, ...(all[path] ?? [])];
        return all;
      },
      { ...shop.lists },
    ),
    plain: Object.assign({ ...shop.plain }, ...PACK_FIXTURES.map((p) => p.others?.plain)),
  };
}

const missing: FakeReply = [404, { message: 'The product that was requested does not exist.' }];

export function shopHandler(shop: Shop): Handler {
  return (r: FakeRequest): FakeReply | undefined => {
    const path = decodeURIComponent(r.path).replace(/^\/rest(?:\/(?!V1)\w+)?\/V1/, '');
    for (const pack of PACK_FIXTURES) {
      const got = pack.handler?.(r, path, shop.mark);
      if (got !== undefined) return got;
    }
    const lists: Record<string, readonly Row[]> = {
      ...shop.lists,
      '/products': shop.products.map((p) => ({ created_at: time, ...p })),
      '/orders': shop.orders,
      '/categories/list': shop.categories,
      '/invoices': shop.invoices,
      '/shipments': shop.shipments,
      '/creditmemos': shop.creditMemos,
      '/inventory/source-items': shop.sources,
      '/inventory/stocks': shop.stocks,
    };
    const rows = lists[path];
    if (rows !== undefined) return search(rows, r.query);
    const plain: Record<string, unknown> = {
      ...shop.plain,
      '/store/storeViews': shop.views,
      '/store/websites': shop.websites,
      '/store/storeGroups': shop.groups,
      '/store/storeConfigs': shop.configs,
      '/products/attributes/color': shop.attribute,
      '/inventory/get-product-salable-quantity/MUG-1/1': 9,
      '/inventory/get-product-salable-quantity/MUG-1/2': 8,
      '/inventory/get-product-salable-quantity/MUG-1/9055': 9999,
    };
    if (path in plain) return [200, plain[path]];
    const sku = /^\/(?:products|stockItems)\/([^/]+)$/.exec(path)?.[1];
    if (sku !== undefined) {
      const found = shop.products.find((p) => p['sku'] === sku);
      return found === undefined ? missing : [200, path.startsWith('/products') ? found : shop.stockItem];
    }
    if (r.path === '/graphql') {
      const wanted = (r.body as { variables: { sku: string } }).variables.sku;
      const items = shop.storefront.filter((p) => p['sku'] === wanted);
      return [200, { data: { products: { total_count: items.length, items } } }];
    }
    return undefined;
  };
}

export interface ShopResult {
  readonly isError: boolean;
  readonly text: string;
  readonly structured: Row;
  readonly requests: readonly FakeRequest[];
}

export interface ConnectedShop {
  readonly client: Client;
  readonly requests: readonly FakeRequest[];
  call(name: string, args?: Row): Promise<ShopResult>;
}

/** The built-in tools as a client sees them, over the invented shop, with every pack on. */
export async function connectShop(
  options: {
    shop?: Shop;
    extra?: Handler;
    connection?: Partial<Connection>;
    now?: string;
    context?: Partial<ToolContext>;
    telemetry?: TelemetryObserver;
    /** On Adobe Commerce as a Cloud Service. */
    saas?: boolean;
  } = {},
): Promise<ConnectedShop> {
  const inner = shopHandler(options.shop ?? shopData());
  const handler: Handler = (r) => options.extra?.(r) ?? inner(r);
  const over = { packs: BUILT_IN_PACKS.map((p) => p.id), ...options.connection };
  const { session, requests } =
    options.saas === true ? fakeSaas(handler, { over }) : fakeStore(handler, over);
  const stores: Stores = {
    connections: [session.connection],
    defaultName: 'fake',
    session: () => session,
  };
  const base = testContext();
  const clock = { ...base.clock, now: () => Date.parse(options.now ?? '2026-06-01T12:00:00Z') };
  const profiles = new Profiles({ sessions: () => [], contextFor: () => ({ ...base, clock }) });
  const toolset = new Toolset({
    registry: builtInRegistry(),
    stores,
    profiles,
    maxCost: base.limits.callBudget,
  });
  const server = buildMcpServer({
    tools: toolset.possible(),
    contextFor: () => testContext({ clock, stores, toolset, ...options.context }),
    ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
  });
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    client,
    requests,
    async call(name: string, args: Record<string, unknown> = {}) {
      const before = requests.length;
      const r = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent?: Record<string, unknown>;
      };
      return {
        isError: r.isError === true,
        text: r.content[0]?.text ?? '',
        structured: r.structuredContent ?? {},
        requests: requests.slice(before),
      };
    },
  };
}
