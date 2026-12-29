// SPDX-License-Identifier: Apache-2.0
// Checks a local store with GET requests only: node check.ts [commerce]
import { type Auth, edition, get } from './client.ts';

async function show(path: string, auth: Auth) {
  const r = await get(path, auth);
  const size = String(r.bytes).padStart(9);
  console.log(
    `${r.status} ${auth.padEnd(6)} ${String(r.ms).padStart(6)} ms ${size} B  ${path.split('?')[0]}`,
  );
  return r;
}

console.log(edition, (await get('/magento_version', 'none')).body);
const page = 'searchCriteria[pageSize]=1&searchCriteria[currentPage]=1';
await show('/rest/V1/store/storeViews', 'oauth');
await show('/rest/V1/store/storeViews', 'bearer');
await show('/rest/V1/store/storeViews', 'none');
await show(`/rest/V1/orders?${page}`, 'oauth');

interface Schema {
  info?: { version?: string };
  paths?: Record<string, Record<string, { parameters?: Array<{ in: string }>; description?: string }>>;
  definitions?: Record<string, unknown>;
}
for (const auth of ['oauth', 'none'] as const) {
  const { body } = await show('/rest/all/schema?services=all', auth);
  const schema = (body ?? {}) as Schema;
  const paths = Object.entries(schema.paths ?? {});
  console.log(`  schema: ${paths.length} paths, ${Object.keys(schema.definitions ?? {}).length} definitions`);
  if (auth === 'none') continue;
  for (const [module, re] of [
    ['Cron Job Manager', /cron/i],
    ['Magefan Blog', /blog/i],
    ['Mage-OS RMA', /\/rma\b/i],
  ] as const) {
    const found = paths.filter(([p]) => re.test(p));
    console.log(`  ${module}: ${found.length} paths`);
    for (const [p, methods] of found) console.log(`    ${Object.keys(methods).join(',').toUpperCase()} ${p}`);
  }
}
