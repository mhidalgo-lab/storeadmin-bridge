// SPDX-License-Identifier: Apache-2.0
// Runs every tool that changes something against a local store and reads the result back over the plain API.
// node dev/local-store/writes-check.ts [commerce]
// It works on products of its own (SABW-CHECK*) and restores them. Orders, shipments and comments stay: the platform
// cannot take them back.

import { call as api, edition } from './client.ts';
import { writer } from './write.ts';

type Row = Record<string, unknown>;

const tool = await writer(true);
let failed = 0;
const check = (what: string, ok: boolean, detail: unknown = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
};
/** A request of the script itself, which must work. */
async function must<T = Row>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await api(method, path, 'oauth', body);
  if (r.status >= 300)
    throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify((r.body as Row)['message'] ?? r.body)}`);
  return r.body as T;
}
/** A call of a tool that must end done. */
async function change(name: string, args: object): Promise<Row> {
  const out = await tool(name, args);
  const done = out.structured['status'] === 'done';
  check(`${name} ${JSON.stringify(args)}`, done, out.text.slice(0, 600));
  return out.structured;
}
const refused = async (name: string, args: object, words: string) => {
  const out = await tool(name, args);
  check(`${name} refuses: ${words}`, out.isError && out.text.includes(words), out.text.slice(0, 600));
};

const SKU = 'SABW-CHECK';
const BUNDLE = 'SABW-CHECK-BUNDLE';
const base = { attribute_set_id: 4, status: 1, visibility: 4, weight: 1 };
const stockRow = (quantity: number) => ({ sku: SKU, source_code: 'default', quantity, status: 1 });

await must('POST', '/rest/all/V1/products', {
  product: { ...base, sku: SKU, name: 'Check product', type_id: 'simple', price: 10 },
});
await must('POST', '/rest/all/V1/inventory/source-items', { sourceItems: [stockRow(100)] });
const view = (await must<Row[]>('GET', '/rest/V1/store/storeViews')).find(
  (v) => v['code'] !== 'admin' && v['code'] !== 'default',
)?.['code'] as string | undefined;

const read = (scope = 'all', sku = SKU) => must('GET', `/rest/${scope}/V1/products/${sku}`);
const attribute = (p: Row, code: string) =>
  (p['custom_attributes'] as Row[]).find((a) => a['attribute_code'] === code)?.['value'];
const quantity = async () =>
  (
    await must<{ items: Row[] }>(
      'GET',
      `/rest/all/V1/inventory/source-items?searchCriteria[filterGroups][0][filters][0][field]=sku&searchCriteria[filterGroups][0][filters][0][value]=${SKU}`,
    )
  ).items.find((i) => i['source_code'] === 'default');

/** As the store lists it: Adobe Commerce wants the very dates of the row to delete it. */
async function removeSpecialPrice(): Promise<void> {
  const prices = await must<Row[]>('POST', '/rest/all/V1/products/special-price-information', {
    skus: [SKU],
  });
  if (prices.length > 0) await must('POST', '/rest/all/V1/products/special-price-delete', { prices });
}
// What an interrupted run may have left.
await removeSpecialPrice();

// Stock
await change('update_stock', { sku: SKU, source_code: 'default', quantity: 7 });
check('the source holds 7', (await quantity())?.['quantity'] === 7, await quantity());
await change('update_stock', { sku: SKU, source_code: 'default', in_stock: false });
check('it is out of stock', (await quantity())?.['status'] === 0, await quantity());
await change('update_stock', { sku: SKU, source_code: 'default', quantity: 100, in_stock: true });
await refused('update_stock', { sku: 'SABW-NONE', quantity: 1 }, 'SAB_NOT_FOUND');

// Price
await change('update_price', { sku: SKU, price: 11.5 });
check('the base price is 11.5', (await read())['price'] === 11.5, (await read())['price']);
await change('update_price', { sku: SKU, price: 10 });
await change('update_price', { sku: SKU, special_price: 8 });
const special = attribute(await read(), 'special_price');
check('the special price is 8', Number(special) === 8, special);
await refused('update_price', { sku: SKU, special_price: 8 }, 'already has this price');
if (edition === 'commerce')
  // A new first day in the past: the store answers 200 with a list of errors.
  await refused(
    'update_price',
    { sku: SKU, special_price: 7, special_from: '2020-01-01' },
    'SAB_UPSTREAM_REJECTED',
  );
await removeSpecialPrice();
check('the special price is gone again', attribute(await read(), 'special_price') === undefined);

// Texts and status
const before = await read();
await change('update_product', { sku: SKU, name: 'Check product, renamed', description: '<p>New text</p>' });
const after = await read();
check('the name changed for all views', after['name'] === 'Check product, renamed', after['name']);
check('the description changed', attribute(after, 'description') === '<p>New text</p>', after);
check(
  'the price and URL key stayed',
  after['price'] === before['price'] && attribute(after, 'url_key') === attribute(before, 'url_key'),
);
if (view !== undefined) {
  const own = `Name in ${view}, ${Date.now()}`;
  await change('update_product', { sku: SKU, name: own, store_view: view });
  check('that view has its name', (await read(view))['name'] === own, (await read(view))['name']);
  check(
    'the value for all views stayed',
    (await read())['name'] === 'Check product, renamed',
    (await read())['name'],
  );
}
await change('update_product', { sku: SKU, status: 'disabled' });
check('it is disabled', (await read())['status'] === 2, (await read())['status']);
await change('update_product', { sku: SKU, status: 'enabled', name: 'Check product' });

// Orders: a simple product and a bundle of it.
// One that ships as one, and one that ships by its parts.
async function bundle(sku: string, shipment: '0' | '1') {
  await must('POST', '/rest/all/V1/products', {
    product: {
      ...base,
      sku,
      name: shipment === '0' ? 'Check bundle' : 'Check bundle by parts',
      type_id: 'bundle',
      price: 0,
      custom_attributes: Object.entries({
        price_type: '1',
        price_view: '0',
        shipment_type: shipment,
        sku_type: '1',
        weight_type: '1',
      }).map(([attribute_code, value]) => ({ attribute_code, value })),
      extension_attributes: {
        stock_item: { is_in_stock: true },
        bundle_product_options:
          (await api('GET', `/rest/all/V1/bundle-products/${sku}/options/all`)).status === 200
            ? undefined
            : [
                {
                  title: 'Parts',
                  type: 'checkbox',
                  required: true,
                  sku,
                  product_links: [{ sku: SKU, qty: 2 }],
                },
              ],
      },
    },
  });
  const [option] = await must<Array<{ option_id: number; product_links: Array<{ id: string }> }>>(
    'GET',
    `/rest/all/V1/bundle-products/${sku}/options/all`,
  );
  return {
    extension_attributes: {
      bundle_options: [
        {
          option_id: option?.option_id,
          option_qty: 1,
          option_selections: option?.product_links.map((l) => Number(l.id)),
        },
      ],
    },
  };
}

async function order(sku: string, qty: number, productOption?: object): Promise<number> {
  const cart = await must<string>('POST', '/rest/default/V1/guest-carts');
  await must('POST', `/rest/default/V1/guest-carts/${cart}/items`, {
    cartItem: { quote_id: cart, sku, qty, ...(productOption ? { product_option: productOption } : {}) },
  });
  const address = {
    firstname: 'Ada',
    lastname: 'Example',
    street: ['Example Street 1'],
    city: 'Example City',
    postcode: '10001',
    country_id: 'US',
    region_id: 43,
    telephone: '5550100',
    email: 'ada@example.com',
  };
  await must('POST', `/rest/default/V1/guest-carts/${cart}/shipping-information`, {
    addressInformation: {
      shipping_address: address,
      billing_address: address,
      shipping_carrier_code: 'flatrate',
      shipping_method_code: 'flatrate',
    },
  });
  return Number(
    await must('POST', `/rest/default/V1/guest-carts/${cart}/payment-information`, {
      email: 'ada@example.com',
      paymentMethod: { method: 'checkmo' },
      billingAddress: address,
    }),
  );
}
const orderOf = (id: number) => must('GET', `/rest/all/V1/orders/${id}`);
const items = async (id: number) => (await orderOf(id))['items'] as Row[];

const simple = await order(SKU, 3);
const [line] = await items(simple);
const status = (await orderOf(simple))['status'];
await change('add_order_comment', { order_id: simple, comment: 'Checked by the script' });
const commented = await orderOf(simple);
const note = (commented['status_histories'] as Row[]).find((h) => h['comment'] === 'Checked by the script');
check(
  'the comment is there, hidden',
  note?.['is_visible_on_front'] === 0 && note['is_customer_notified'] === 0,
  note,
);
check('the status stayed', commented['status'] === status, commented['status']);

await refused(
  'create_shipment',
  { order_id: simple, items: [{ order_item_id: line?.['item_id'], qty: 4 }] },
  'left to ship',
);
const shipped = await change('create_shipment', {
  order_id: simple,
  items: [{ order_item_id: line?.['item_id'], qty: 1 }],
  tracking: [{ number: 'CHECK-1' }],
});
check('one of three is shipped', (await items(simple))[0]?.['qty_shipped'] === 1, await items(simple));
const shipmentId = Number(shipped['shipmentId']);
await change('add_shipment_tracking', {
  shipment_id: shipmentId,
  number: 'CHECK-2',
  carrier_code: 'ups',
  title: 'UPS',
});
const tracks = (await must('GET', `/rest/all/V1/shipment/${shipmentId}`))['tracks'] as Row[];
check(
  'the shipment has both numbers',
  tracks.map((t) => t['track_number']).join() === 'CHECK-1,CHECK-2',
  tracks,
);
await change('create_shipment', { order_id: simple });
check('all is shipped', (await items(simple))[0]?.['qty_shipped'] === 3, await items(simple));
await refused('create_shipment', { order_id: simple }, 'Nothing is left');

const bundleOption = await bundle(BUNDLE, '0');
for (const [how, pick] of [
  ['named', true],
  ['all', false],
] as const) {
  const id = await order(BUNDLE, 1, bundleOption);
  const head = (await items(id)).find((i) => i['product_type'] === 'bundle');
  await change('create_shipment', {
    order_id: id,
    ...(pick ? { items: [{ order_item_id: head?.['item_id'], qty: 1 }] } : {}),
  });
  const now = await items(id);
  check(
    `a bundle (${how}) ships with its parts`,
    now.every((i) => i['qty_shipped'] === i['qty_ordered']),
    now,
  );
}

const PARTS = `${BUNDLE}-PARTS`;
const byParts = await order(PARTS, 1, await bundle(PARTS, '1'));
const [whole, part] = await items(byParts);
await refused(
  'create_shipment',
  { order_id: byParts, items: [whole, part].map((i) => ({ order_item_id: i?.['item_id'], qty: 1 })) },
  'name the bundle or its parts',
);
await change('create_shipment', { order_id: byParts, items: [{ order_item_id: part?.['item_id'], qty: 1 }] });
check(
  'one of two parts of a bundle is shipped',
  (await items(byParts))[1]?.['qty_shipped'] === 1,
  await items(byParts),
);
await refused('update_price', { sku: PARTS, special_price: 80 }, 'is a percentage');

console.log(failed === 0 ? 'writes-check: OK' : `writes-check: ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
