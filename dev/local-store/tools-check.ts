// SPDX-License-Identifier: Apache-2.0
// The built server against a local store, as a client uses it: every tool once. Run after `pnpm build`:
// node dev/local-store/tools-check.ts [commerce] [--show]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { BUILT_IN_PACKS } from '../../packages/core/src/index.ts';
import { base, edition, need } from './client.ts';

const SKU = 'SAMPLE-MUG';
/** Adobe Commerce has no product yet, so what reads one says that it is missing. */
const PRODUCT = edition === 'mageos' ? 'ok' : 'SAB_NOT_FOUND';
const CALLS: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
  ['whoami', {}, 'ok'],
  ['list_stores', {}, 'ok'],
  ['search_products', { name: 'mug', status: 'enabled', price_from: 1 }, 'ok'],
  ['search_products', { sku: '100%_', type: 'simple', updated_from: '2026-01-01' }, 'ok'],
  ['get_product', { sku: SKU }, PRODUCT],
  ['get_product', { sku: 'no/such sku' }, 'SAB_NOT_FOUND'],
  ['list_categories', { parent_id: 1 }, 'ok'],
  ['get_attribute', { code: 'color' }, 'ok'],
  ['search_orders', { created_from: '2026-01-01', store_view: 'default' }, 'ok'],
  ['search_orders', { store_view: 'nope' }, 'SAB_INPUT_INVALID'],
  ['get_order', { order_id: 1 }, 'ok'],
  ['list_order_documents', { order_id: 1 }, 'ok'],
  ['get_stock', { sku: SKU }, PRODUCT],
  ['diagnose_product', { sku: SKU, store_view: 'default' }, PRODUCT],
  ['diagnose_order', { order_id: 1 }, 'ok'],
  // The optional packs, after the seed-*.ts scripts.
  ['list_sources', {}, 'ok'],
  ['list_low_stock', { source: 'sample_east', quantity_to: 2.5, in_stock: true }, 'ok'],
  ['search_content', { kind: 'page', text: 'Mugs', active: true }, 'ok'],
  ['get_content', { kind: 'page', identifier: 'sample-landing' }, 'ok'],
  ['get_content', { kind: 'block', identifier: 'sample-banner', format: 'html' }, 'ok'],
  ['get_content', { kind: 'page', id: 9999 }, 'SAB_NOT_FOUND'],
  ['search_price_rules', { needs_coupon: true, active: true, limit: 1 }, 'ok'],
  ['get_price_rule', { rule_id: 4 }, 'ok'],
  ['get_price_rule', { rule_id: 9999 }, 'SAB_NOT_FOUND'],
  ['search_coupons', { code: 'sample-ended' }, 'ok'],
  ['search_coupons', { rule_id: 6, limit: 2 }, 'ok'],
  ['search_coupons', {}, 'SAB_INPUT_INVALID'],
  ['search_customers', { group_id: 1, store_view: 'default' }, 'ok'],
  ['search_customers', { email: 'ada@example.com' }, 'SAB_INPUT_INVALID'],
  ['get_customer', { customer_id: 2 }, 'ok'],
  ['get_customer', { customer_id: 9999 }, 'SAB_NOT_FOUND'],
  ['list_customer_groups', { name: 'e' }, 'ok'],
  ['report_catalog_quality', {}, 'ok'],
  ['report_orders_at_risk', { days: 1 }, 'ok'],
  ['report_promotion_conflicts', {}, 'ok'],
  ['compare_store_views', { sku: 'SAMPLE-FULL' }, 'ok'],
  ...(edition === 'commerce'
    ? ([
        ['search_companies', { name: 'work', status: 'active' }, 'ok'],
        ['get_company', { company_id: 1 }, 'ok'],
        ['get_company', { company_id: 99 }, 'SAB_NOT_FOUND'],
        ['list_shared_catalogs', { type: 'public' }, 'ok'],
        ['search_quotes', { status: 'created', company_id: 1, store_view: 'default' }, 'ok'],
        ['search_returns', { status: 'pending' }, 'ok'],
        ['get_return', { return_number: '000000001' }, 'ok'],
        ['get_return', { return_id: 77 }, 'SAB_NOT_FOUND'],
      ] as const)
    : []),
];

const state = mkdtempSync(join(tmpdir(), 'sab-check-'));
const client = new Client({ name: 'check', version: '0.0.0' });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../../apps/cli/dist/index.mjs', import.meta.url))],
    stderr: 'ignore',
    env: {
      XDG_STATE_HOME: state,
      SAB_PACKS: BUILT_IN_PACKS.map((p) => p.id)
        .filter((id) => id !== 'core')
        .join(','),
      SAB_URL: base,
      SAB_CONSUMER_KEY: need('LOCAL_CONSUMER_KEY'),
      SAB_CONSUMER_SECRET: need('LOCAL_CONSUMER_SECRET'),
      SAB_ACCESS_TOKEN: need('LOCAL_ACCESS_TOKEN'),
      SAB_ACCESS_TOKEN_SECRET: need('LOCAL_ACCESS_TOKEN_SECRET'),
    },
  }),
);
let wrong = 0;
await client.callTool({ name: 'whoami', arguments: { refresh: true } });
const listed = (await client.listTools()).tools;
console.log(`${edition}: ${listed.length} tools, ${JSON.stringify(listed).length} bytes`);
for (const [name, args, expected] of CALLS) {
  const from = Date.now();
  const r = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  const text = r.content[0]?.text ?? '';
  const got = r.isError === true ? (/SAB_\w+/.exec(text)?.[0] ?? 'error') : 'ok';
  if (got !== expected) wrong++;
  console.log(
    `${got === expected ? 'ok   ' : 'WRONG'} ${edition} ${name} ${JSON.stringify(args)}: ${got}, ${Date.now() - from} ms`,
  );
  if (process.argv.includes('--show') || got !== expected) console.log(text);
}
await client.close();
rmSync(state, { recursive: true, force: true });
process.exitCode = wrong === 0 ? 0 : 1;
