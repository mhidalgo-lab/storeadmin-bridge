// SPDX-License-Identifier: Apache-2.0
// Why some requests failed: node spikes/staging/follow-up.ts
import { type Answer, any, get, page, sent, show } from './client.ts';

/** A message without the values in it. */
const masked = (r: Answer): string => {
  const m = any(r)?.message;
  if (typeof m !== 'string') return '';
  const names = any(r)?.parameters ? Object.keys(any(r).parameters).join(',') : 'none';
  return `"${m
    .replace(/"[^"]*"/g, '"…"')
    .replace(/\S+@\S+/g, '…')
    .replace(/\d+/g, '#')
    .slice(0, 160)}" (parameters: ${names})`;
};
const html = (r: Answer): string =>
  r.body !== undefined || r.text === ''
    ? ''
    : [
        'maintenance',
        'Service Temporarily Unavailable',
        'first byte timeout',
        'backend',
        'captcha',
        'Fastly',
        'Varnish',
        'Error 503',
        'technical',
        'Guru',
      ]
        .filter((w) => r.text.toLowerCase().includes(w.toLowerCase()))
        .join(', ');
const cdn = (r: Answer): string =>
  `x-cache: ${r.headers.get('x-cache') ?? '-'}, cache-control: ${r.headers.get('cache-control') ?? '-'}`;

for (const auth of ['none', 'invented', 'bearer'] as const) {
  const r = await get('/rest/V1/modules', page(1), auth);
  show(`modules, ${auth}`, r, masked(r));
}
const again = await get('/rest/V1/store/storeViews', [], 'invented');
show('store views, invented token', again, cdn(again));
const own = await get('/rest/V1/orders', [...page(1), ['fields', 'total_count']], 'invented');
show('orders, invented token', own, masked(own));

for (const [what, path, fields] of [
  ['orders', '/rest/V1/orders', 'items[entity_id],total_count'],
  ['customers', '/rest/V1/customers/search', 'items[id],total_count'],
] as const) {
  for (const p of [1, 2, 3, 4, 5]) {
    const r = await get(path, [...page(20), ['searchCriteria[currentPage]', String(p)], ['fields', fields]]);
    show(`${what}, 20 on page ${p}`, r, masked(r));
  }
  const r = await get(path, [
    ...page(100),
    ['searchCriteria[sortOrders][0][field]', 'created_at'],
    ['searchCriteria[sortOrders][0][direction]', 'DESC'],
    ['fields', fields],
  ]);
  show(`${what}, newest 100`, r, masked(r));
}
for (const [what, path, query, auth] of [
  ['schema, all, default store', '/rest/schema', [['services', 'all']], 'oauth'],
  ['schema, all again', '/rest/all/schema', [['services', 'all']], 'oauth'],
  ['schema, one service', '/rest/all/schema', [['services', 'storeStoreRepositoryV1']], 'oauth'],
  ['schema, orders', '/rest/all/schema', [['services', 'salesOrderRepositoryV1']], 'oauth'],
  ['service list', '/rest/all/schema', [], 'oauth'],
  ['GraphQL again', '/graphql', [['query', '{storeConfig{store_code}}']], 'none'],
  ['GraphQL, schema name only', '/graphql', [['query', '{__typename}']], 'none'],
] as const) {
  const r = await get(
    path,
    query.map((q) => [...q] as [string, string]),
    auth,
  );
  show(
    what,
    r,
    `${Object.keys(any(r)?.paths ?? {}).length} path(s) ${html(r) && `words: ${html(r)};`} ${r.status === 503 ? `${cdn(r)}; retry-after: ${r.headers.get('retry-after') ?? '-'}` : masked(r)}`,
  );
}
console.log(`${sent} requests sent`);
