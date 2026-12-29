// SPDX-License-Identifier: Apache-2.0
// Spike P0-04, read-only: `fields`, page sizes and GraphQL with an integration login. node rest.ts [commerce]
import { call, edition, get } from '../../dev/local-store/client.ts';

const show = (what: string, r: { status: number; bytes: number; body: unknown }) =>
  console.log(
    `  ${what.padEnd(44)} ${r.status} ${String(r.bytes).padStart(6)} B ${JSON.stringify(r.body).slice(0, 210)}`,
  );
const q = '/rest/V1/orders?searchCriteria[pageSize]=1';

console.log(`# ${edition}`);
show('orders, everything', await get(q));
show('fields: list and total', await get(`${q}&fields=items[increment_id,status],total_count`));
show(
  'fields: nested',
  await get(`${q}&fields=items[increment_id,items[sku,qty_ordered],billing_address[city]]`),
);
show(
  'fields: extension attributes',
  await get(`${q}&fields=items[increment_id,extension_attributes[shipping_assignments]]`),
);
show('fields: unknown name', await get(`${q}&fields=items[increment_id,nope]`));
for (const size of [0, 300, 301, 100000]) {
  const r = await get(`/rest/V1/modules?searchCriteria[pageSize]=${size}`);
  const o = await get(
    `/rest/V1/orders?searchCriteria[pageSize]=${size}&fields=total_count,search_criteria[page_size]`,
  );
  console.log(
    `  page size ${size}: orders ${o.status} ${JSON.stringify(o.body).slice(0, 120)}; modules ${(r.body as unknown[]).length}`,
  );
}
show('no search criteria', await get('/rest/V1/orders?fields=total_count'));
show(
  'page past the end',
  await get(
    '/rest/V1/orders?searchCriteria[pageSize]=1&searchCriteria[currentPage]=9&fields=items[increment_id],total_count',
  ),
);
show(
  'unknown search field',
  await get(
    `${q}&searchCriteria[filterGroups][0][filters][0][field]=nope&searchCriteria[filterGroups][0][filters][0][value]=1`,
  ),
);
for (const [what, query] of [
  ['GraphQL store', '{ storeConfig { store_code } }'],
  ['GraphQL customer', '{ customer { email } }'],
  ['GraphQL syntax error', '{ nope }'],
] as const)
  for (const auth of ['oauth', 'none'] as const)
    show(`${what}, ${auth}`, await call('POST', '/graphql', auth, { query }));
