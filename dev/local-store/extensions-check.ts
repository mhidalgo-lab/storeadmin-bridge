// SPDX-License-Identifier: Apache-2.0
// The built server with the three reference extensions against a local store, as a client uses it. Run after
// `pnpm build`: node dev/local-store/extensions-check.ts [commerce] [--show]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { base, edition, need } from './client.ts';

type Args = Record<string, unknown>;
/** On Adobe Commerce none of the modules is installed: every tool is missing there, and nothing else breaks. */
const here = edition === 'mageos';
const CALLS: ReadonlyArray<readonly [string, Args, string]> = [
  ['mage_os_rma_search_returns', {}, 'ok'],
  ['mage_os_rma_search_returns', { store_view: 'default', created_at_from: '2026-01-01' }, 'ok'],
  ['mage_os_rma_search_returns', { status_id: ['1', '2'], limit: 1 }, 'ok'],
  ['mage_os_rma_search_returns', { customer_email: 'ada@example.com' }, 'SAB_INPUT_INVALID'],
  ['mage_os_rma_get_return', { return_number: 'no-such-return' }, 'SAB_NOT_FOUND'],
  ['mage_os_rma_get_return', { return_number: '../../orders/1' }, 'SAB_INPUT_INVALID'],
  ['mage_os_rma_list_return_items', { return_id: 1 }, 'ok'],
  ['mage_os_rma_list_return_comments', { return_id: 1 }, 'ok'],
  ['cronjob_manager_search_schedules', { status: ['success', 'error'], limit: 3 }, 'ok'],
  ['cronjob_manager_search_schedules', { job_code_contains: 'index', scheduled_at_from: '2026-01-01' }, 'ok'],
  ['cronjob_manager_list_jobs', { limit: 5 }, 'ok'],
  ['magefan_blog_find_posts', { find_by: 'search', value: 'care' }, 'ok'],
  ['magefan_blog_find_posts', { find_by: 'search', value: 'care', store_view: 'default' }, 'ok'],
  ['magefan_blog_get_post', { post_id: 1 }, 'ok'],
  ['magefan_blog_get_post', { post_id: 999999 }, 'SAB_UPSTREAM_REJECTED'],
  ['magefan_blog_list_categories', {}, 'ok'],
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
      SAB_EXTENSIONS: 'mage-os-rma,cronjob-manager,magefan-blog',
    },
  }),
);
const call = async (name: string, args: Args) => {
  const r = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
    structuredContent?: { nextCursor?: string };
  };
  return { ...r, text: r.content[0]?.text ?? '' };
};
let wrong = 0;
const say = (good: boolean, what: string, text: string) => {
  if (!good) wrong++;
  console.log(`${good ? 'ok   ' : 'WRONG'} ${edition} ${what}`);
  if (process.argv.includes('--show') || !good) console.log(text);
};
const me = await call('whoami', { refresh: true });
say(/has extensions: mage-os-rma/.test(me.text), 'whoami', me.text);
const listed = (await client.listTools()).tools.filter((t) => CALLS.some(([name]) => name === t.name));
say(listed.length === (here ? 9 : 0), `${listed.length} tools of extensions offered`, me.text);
if (here)
  for (const [name, args, expected] of CALLS) {
    const from = Date.now();
    const r = await call(name, args);
    const got = r.isError === true ? (/SAB_\w+/.exec(r.text)?.[0] ?? 'error') : 'ok';
    say(got === expected, `${name} ${JSON.stringify(args)}: ${got}, ${Date.now() - from} ms`, r.text);
  }
await client.close();
rmSync(state, { recursive: true, force: true });
process.exitCode = wrong === 0 ? 0 : 1;
