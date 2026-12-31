// SPDX-License-Identifier: Apache-2.0
// pnpm smoke:stdio: the built CLI as an MCP client would run it. Run after `pnpm build`.
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { smoke } from './smoke.ts';

const cli = fileURLToPath(new URL('../apps/cli/dist/index.mjs', import.meta.url));

/** With a store that is never asked: its prompts and our texts are there. */
async function guides(): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli],
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: process.env['HOME'] ?? '',
      SAB_URL: 'https://store.invalid',
      SAB_CONSUMER_KEY: 'x',
      SAB_CONSUMER_SECRET: 'x',
      SAB_ACCESS_TOKEN: 'x',
      SAB_ACCESS_TOKEN_SECRET: 'x',
      SAB_PACKS: 'orders,diagnostics',
    },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'smoke', version: '0.0.0' });
  try {
    await client.connect(transport);
    const names = (await client.listPrompts()).prompts.map((p) => p.name).join(', ');
    if (names !== 'investigate-order, why-not-visible, daily-check')
      throw new Error(`unexpected prompts: ${names}`);
    const got = await client.getPrompt({ name: 'investigate-order', arguments: { order_number: '1' } });
    if (!JSON.stringify(got).includes('get_order')) throw new Error('the prompt does not name its tools');
    const { resources } = await client.listResources();
    if (resources.length === 0) throw new Error('no resources');
  } finally {
    await client.close().catch(() => undefined);
  }
}

await smoke(process.execPath, [cli]);
await guides();
console.log('smoke:stdio: OK');
