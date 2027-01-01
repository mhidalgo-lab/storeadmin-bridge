// SPDX-License-Identifier: Apache-2.0
// A change approved end to end: the server as its own process over stdio, a client of the SDK that is asked and answers,
// and the invented shop on a loopback port.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shopData, shopHandler } from '../../../packages/core/test/harness/shop.ts';

let shop: Server;
let url = '';
const changes: Array<{ method: string; path: string; body: unknown }> = [];
const dir = mkdtempSync(join(tmpdir(), 'sab-stdio-'));

beforeAll(async () => {
  const read = shopHandler(shopData());
  shop = createServer(async (req, res) => {
    let sent = '';
    for await (const chunk of req) sent += chunk;
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const body: unknown = sent === '' ? undefined : JSON.parse(sent);
    const change = method !== 'GET' && u.pathname !== '/graphql';
    if (change) changes.push({ method, path: u.pathname, body });
    const [status, answer] = change
      ? [200, true]
      : (read({
          url: u.href,
          method,
          path: u.pathname,
          query: u.searchParams,
          headers: new Headers(),
          body,
        }) ?? [404, { message: 'Request does not match any route.' }]);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
});
afterAll(() => {
  shop.close();
  rmSync(dir, { recursive: true, force: true });
});

async function connect(action: 'accept' | 'decline', env: Record<string, string> = { SAB_WRITES: 'true' }) {
  const asked: string[] = [];
  const log: string[] = [];
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  client.setRequestHandler('elicitation/create', async (request) => {
    const params = request.params as { message: string; requestedSchema: { properties: object } };
    asked.push(params.message);
    const content = Object.fromEntries(Object.keys(params.requestedSchema.properties).map((k) => [k, true]));
    return action === 'accept' ? { action, content } : { action };
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--conditions=source', fileURLToPath(new URL('stdio-entry.ts', import.meta.url))],
    env: {
      PATH: process.env['PATH'] ?? '',
      SAB_STATE_DIR: dir,
      SAB_URL: url,
      SAB_BEARER_TOKEN: 'fake-token-for-the-test',
      SAB_PACKS: 'catalog-writes',
      ...env,
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk) => log.push(String(chunk)));
  await client.connect(transport);
  const names = async () => (await client.listTools()).tools.map((t) => t.name);
  const call = async () => {
    const r = await client.callTool({
      name: 'update_product',
      arguments: { sku: 'MUG-1', status: 'disabled' },
    });
    return (r.content as Array<{ text: string }>).map((c) => c.text).join('\n');
  };
  return { client, asked, log, names, call };
}

describe('a change over stdio', () => {
  it('is sent once, after the person approved it in the client', async () => {
    const c = await connect('accept');
    try {
      expect(await c.names()).toContain('update_product');
      const text = await c.call();
      expect(c.asked).toHaveLength(1);
      expect(c.asked[0]).toContain('- Status: "enabled" -> "disabled"');
      expect(text).toContain('state now');
      expect(changes).toEqual([
        {
          method: 'PUT',
          path: '/rest/all/V1/products/MUG-1',
          body: { product: { sku: 'MUG-1', status: 2 } },
        },
      ]);
    } finally {
      await c.client.close();
    }
  });

  it('leaves its record in the log, whatever the level of the log', async () => {
    const c = await connect('accept', { SAB_WRITES: 'true', SAB_LOG_LEVEL: 'error' });
    try {
      await c.call();
      await expect.poll(() => c.log.join('')).toContain('write.outcome');
      for (const step of ['write.proposed', 'write.approved', 'write.intent'])
        expect(c.log.join('')).toContain(step);
      expect(c.log.join('')).not.toContain('tool call');
    } finally {
      await c.client.close();
    }
  });

  it('is not sent when the person says no, and not offered without the switch', async () => {
    changes.length = 0;
    const no = await connect('decline');
    try {
      await no.call();
      expect(no.asked).toHaveLength(1);
    } finally {
      await no.client.close();
    }
    // A pack that would do nothing stops the start.
    await expect(connect('accept', {})).rejects.toThrow();
    const off = await connect('accept', { SAB_PACKS: 'catalog' });
    try {
      expect(await off.names()).not.toContain('update_product');
    } finally {
      await off.client.close();
    }
    expect(changes).toEqual([]);
  });
});
