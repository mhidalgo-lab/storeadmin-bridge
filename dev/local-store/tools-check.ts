// SPDX-License-Identifier: Apache-2.0
// The built server against a local store, as a client uses it: every tool once. Run after `pnpm build`:
// node dev/local-store/tools-check.ts [commerce] [--show]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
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
