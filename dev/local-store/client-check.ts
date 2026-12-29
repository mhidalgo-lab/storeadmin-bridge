// SPDX-License-Identifier: Apache-2.0
// The real client against a local store: core lists and records, GraphQL, and on Mage-OS every tool of the three
// extensions. Prints counts and field names. Run after `pnpm build`: node dev/local-store/client-check.ts [commerce]
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import {
  createBudget,
  DEFAULT_LIMITS,
  defineOperation,
  isSabError,
  NO_STORES,
  newRequestId,
  type Operation,
  type OperationInput,
  outboundFetch,
  parseManifest,
  runOperation,
  Secret,
  StoreSession,
  silentLogger,
  systemClock,
  webCryptoRandom,
} from '../../packages/core/src/index.ts';
import { base, edition, need } from './client.ts';

const session = new StoreSession({
  connection: {
    name: edition,
    url: base,
    platform: 'self-managed',
    customerData: false,
    credential: {
      kind: 'oauth',
      consumerKey: new Secret(need('LOCAL_CONSUMER_KEY')),
      consumerSecret: new Secret(need('LOCAL_CONSUMER_SECRET')),
      accessToken: new Secret(need('LOCAL_ACCESS_TOKEN')),
      accessTokenSecret: new Secret(need('LOCAL_ACCESS_TOKEN_SECRET')),
    },
  },
  fetch: outboundFetch,
  loginHint: '',
});

let wrong = 0;
async function check(op: Operation, input: OperationInput, expected: string): Promise<void> {
  const budget = createBudget(20);
  let got: string;
  let more = '';
  try {
    const r = await runOperation(
      {
        requestId: newRequestId(webCryptoRandom),
        clock: systemClock,
        random: webCryptoRandom,
        logger: silentLogger,
        budget,
        limits: DEFAULT_LIMITS,
        stores: NO_STORES,
        grantedTools: [],
      },
      session,
      op,
      input,
    );
    got = r.kind;
    const first = r.kind === 'list' ? r.rows[0] : r.record;
    more = `${r.kind === 'list' ? `${r.rows.length} of ${r.total ?? '?'}` : ''} ${Object.keys(first ?? {}).join(' ')}`;
  } catch (e) {
    if (!isSabError(e)) throw e;
    got = e.code;
  }
  const ok = got === expected;
  if (!ok) wrong++;
  console.log(`${ok ? 'ok   ' : 'WRONG'} ${edition} ${op.id}: ${got}, ${budget.used} request(s) ${more}`);
}

const products = defineOperation('products.search', {
  rest: 'GET /V1/products',
  search: { sku: ['eq', 'like'], created_at: ['gteq', 'lteq'], no_such_field: ['eq'] },
  sort: ['created_at'],
});
const product = defineOperation('products.get', {
  rest: 'GET /V1/products/{sku}',
  params: { sku: { type: 'string' } },
});
const views = defineOperation('store.views', { rest: 'GET /V1/store/storeViews' });
const shown = defineOperation('products.shown', {
  graphql:
    'query ($sku: String!) { products(filter: {sku: {eq: $sku}}) { total_count items { sku name price_range { minimum_price { final_price { value currency } } } } } }',
  params: { sku: { type: 'string' } },
  answer: { rows: 'data.products.items', total: 'data.products.total_count' },
});
const fields = ['sku', 'name', 'price'];

await check(views, { fields: ['id', 'code'] }, 'list');
await check(
  products,
  {
    fields,
    limit: 2,
    filters: [
      { field: 'created_at', condition: 'gteq', value: '2020-01-01' },
      { field: 'created_at', condition: 'lteq', value: '2099-01-01T00:00:00Z' },
    ],
  },
  'list',
);
await check(products, { fields, filters: [{ field: 'sku', condition: 'like', value: '100%_x' }] }, 'list');
await check(products, { fields, page: 500 }, 'list');
await check(
  products,
  { fields, filters: [{ field: 'no_such_field', condition: 'eq', value: 1 }] },
  'SAB_UPSTREAM_REJECTED',
);
await check(product, { fields, params: { sku: 'no such & sku?' } }, 'SAB_NOT_FOUND');
await check(defineOperation('no.such', { rest: 'GET /V1/no/such' }), { fields: ['a'] }, 'SAB_NOT_SUPPORTED');
await check(
  shown,
  { fields: ['sku', 'price_range.minimum_price.final_price.value'], params: { sku: 'SAMPLE-MUG' } },
  'list',
);
await check(
  shown,
  { fields: ['sku'], params: { sku: 'SAMPLE-MUG' }, storeView: 'no_such_view' },
  'SAB_UPSTREAM_REJECTED',
);

if (edition === 'mageos') {
  const params: Record<string, Record<string, string | number>> = {
    'mage-os-rma/list_items': { rmaId: 1 },
    'mage-os-rma/list_comments': { rmaId: 1 },
    'magefan-blog/posts': { type: 'search', term: 'care' },
    'magefan-blog/post': { id: 1 },
  };
  for (const id of ['mage-os-rma', 'cronjob-manager', 'magefan-blog']) {
    const path = new URL(`../../extensions/${id}/extension.yaml`, import.meta.url);
    const { manifest } = parseManifest(parse(readFileSync(path, 'utf8')));
    if (manifest === undefined) throw new Error(`${id} is not valid`);
    for (const tool of Object.values(manifest.tools)) {
      const op = manifest.operations[tool.operation];
      if (op === undefined || tool.operation === 'get_return') continue;
      const name = `${id}/${tool.operation}`;
      const single = tool.operation === 'post';
      await check(
        { ...op, id: name },
        { fields: tool.fields, limit: 5, ...(params[name] ? { params: params[name] } : {}) },
        single ? 'record' : 'list',
      );
    }
  }
}
process.exitCode = wrong === 0 ? 0 : 1;
