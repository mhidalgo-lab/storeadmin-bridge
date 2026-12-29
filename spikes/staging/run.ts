// SPDX-License-Identifier: Apache-2.0
// What a hosted store answers, and how fast: node spikes/staging/run.ts
import { type Answer, any, base, get, given, page, sent, show } from './client.ts';

const KNOWN = [
  "The consumer isn't authorized",
  'Request does not match any route',
  'consumer has expired',
  'signature is invalid',
  'nonce',
  "doesn't exist",
];
const known = (r: Answer): string => {
  const m = String(any(r)?.message ?? '');
  return m === ''
    ? ''
    : `message: ${KNOWN.find((k) => m.toLowerCase().includes(k.toLowerCase())) ?? 'another one'}`;
};

console.log('first byte / total');
const first = await get('/rest/V1/store/storeViews');
show('store views', first, first.status === 200 ? `${any(first)?.length} view(s)` : known(first));
console.log('    header names:', [...first.headers.keys()].join(', '));
if (first.status >= 300 && first.status < 400) {
  const to = first.headers.get('location');
  const target = to ? new URL(to, base) : undefined;
  console.log(
    `    redirect: other host ${target?.host !== given.host}, other protocol ${target?.protocol !== given.protocol}`,
  );
}
if (first.status !== 200) {
  console.log('Stopping: the first request was not accepted.');
  process.exit(1);
}
show('same, bearer token', await get('/rest/V1/store/storeViews', [], 'bearer'));
const none = await get('/rest/V1/store/storeViews', [], 'none');
show('same, no credential', none, known(none));
const invented = await get('/rest/V1/store/storeViews', [], 'invented');
show('same, invented token', invented, known(invented));
const route = await get('/rest/V1/storeadmin-bridge/no-such-path');
show('path that does not exist', route, known(route));
const missing = await get('/rest/V1/products/storeadmin-bridge-no-such-sku');
show('product that does not exist', missing, known(missing));

const version = await get('/magento_version', [], 'none');
show('magento_version', version, version.status === 200 && version.bytes < 80 ? version.text : '');
const modules = await get('/rest/V1/modules', page(1000));
show('modules', modules, Array.isArray(any(modules)) ? `${any(modules).length} module(s)` : known(modules));
const schema = await get('/rest/all/schema', [['services', 'all']]);
show('schema, all services', schema, `${Object.keys(any(schema)?.paths ?? {}).length} path(s)`);

for (const [what, path, id, fields] of [
  [
    'orders',
    '/rest/V1/orders',
    'entity_id',
    'items[entity_id,increment_id,status,created_at,grand_total],total_count',
  ],
  ['products', '/rest/V1/products', 'id', 'items[id,sku,name,status,price],total_count'],
  ['customers', '/rest/V1/customers/search', 'id', 'items[id,group_id],total_count'],
] as const) {
  const one = await get(path, [...page(1), ['fields', 'total_count']]);
  const total = Number(any(one)?.total_count ?? 0);
  const size =
    total >= 10 ** 6
      ? 'over 1M'
      : total >= 10 ** 5
        ? '100k-1M'
        : total >= 10 ** 4
          ? '10k-100k'
          : total >= 1000
            ? '1k-10k'
            : 'under 1k';
  show(`${what}, count`, one, one.status === 200 ? `total: ${size}` : known(one));
  if (one.status !== 200) continue;
  for (const n of [20, 100])
    show(`${what}, ${n} with fields`, await get(path, [...page(n), ['fields', fields]]));
  const newest: Array<[string, string]> = [
    ['searchCriteria[sortOrders][0][field]', id === 'id' && what === 'products' ? 'entity_id' : 'created_at'],
    ['searchCriteria[sortOrders][0][direction]', 'DESC'],
  ];
  show(`${what}, newest 20 with fields`, await get(path, [...page(20), ...newest, ['fields', fields]]));
  if (what !== 'customers') show(`${what}, 20 without fields`, await get(path, page(20)));
}
const gql = await get('/graphql', [['query', '{storeConfig{store_code}}']], 'none');
show('GraphQL over GET', gql, any(gql)?.errors ? 'errors' : '');
console.log(`${sent} requests sent`);
