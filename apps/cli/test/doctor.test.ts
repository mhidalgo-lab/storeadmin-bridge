// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { doctor } from '../src/doctor.ts';
import { main } from '../src/main.ts';
import { CLIENTS } from '../src/snippets.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sab-doctor-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OAUTH = {
  SAB_CONSUMER_KEY: 'fake-consumer-key',
  SAB_CONSUMER_SECRET: 'fake-consumer-secret',
  SAB_ACCESS_TOKEN: 'fake-access-token',
  SAB_ACCESS_TOKEN_SECRET: 'fake-token-secret',
};
type Reply = readonly [status: number, body: unknown, headers?: Record<string, string>];

const healthy = (path: string): Reply => {
  if (path === '/magento_version') return [200, 'Magento/2.4 (Community)'];
  if (path === '/graphql') return [200, { data: { __typename: 'Query' } }];
  if (path.endsWith('/schema')) return [200, { paths: { '/V1/orders': { get: {} } } }];
  if (path.endsWith('/V1/modules')) return [200, ['Magento_Store']];
  if (path.endsWith('/storeViews')) return [200, [{ code: 'default' }]];
  if (/storeadmin-bridge-check/.test(path)) return [404, { message: 'There is no such product.' }];
  if (/attributes\/sku$/.test(path)) return [200, { attribute_code: 'sku' }];
  return [200, { items: [], total_count: 0 }];
};

async function run(
  answer: (path: string) => Reply | undefined,
  env: Record<string, string> = OAUTH,
  name?: string,
) {
  const lines: string[] = [];
  const io = { out: (t: string) => lines.push(t), err: (t: string) => lines.push(t) };
  const code = await doctor(name, {
    env: { SAB_URL: 'https://store.example.com', SAB_STATE_DIR: dir, ...env },
    io,
    fetch: async (url) => {
      const path = new URL(url).pathname;
      const [status, body, headers] = answer(path) ?? healthy(path);
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: headers ?? {},
      });
    },
  });
  return { code, text: lines.join('\n') };
}

it('says that everything works, and keeps what it learned for this user only', async () => {
  const r = await run(() => undefined);
  expect(r.code, r.text).toBe(0);
  expect(r.text).toContain('Magento Open Source 2.4, 1 modules');
  expect(r.text).toContain('Everything works.');
  const [file] = readdirSync(dir);
  const path = join(dir, file as string);
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(path, 'utf8') + file).not.toMatch(/fake-|store\.example\.com/);
});

it('names a missing permission and the tools it affects', async () => {
  const r = await run((p) =>
    p.endsWith('/V1/invoices')
      ? [401, { message: 'The consumer is not authorized to access %resources.' }]
      : undefined,
  );
  expect(r.code).toBe(1);
  expect(r.text).toContain('Sales > Operations > Invoices: no permission. Affects list_order_documents.');
  expect(r.text).toContain('1 problem(s) found.');
});

it('does not call it a problem when a store has no inventory sources or no GraphQL', async () => {
  const r = await run((p) =>
    p.includes('/inventory/')
      ? [404, { message: 'Request does not match any route.' }]
      : p === '/graphql'
        ? [403, {}]
        : undefined,
  );
  expect(r.code, r.text).toBe(0);
  expect(r.text).toContain('note    Stores > Inventory > Sources: this store does not have it.');
  expect(r.text).toContain('GraphQL is not open');
});

it.each<[string, (path: string) => Reply | undefined, Record<string, string>, RegExp]>([
  [
    'bearer tokens that are off',
    () => [401, { message: 'The consumer is not authorized to access %resources.' }],
    { SAB_BEARER_TOKEN: 'fake-bearer-token' },
    /use the four OAuth values instead/,
  ],
  [
    'a token that is cut',
    () => [400, { message: 'The token length is invalid. Check the length and try again.' }],
    OAUTH,
    /Copy the four values/,
  ],
  [
    'a firewall page',
    () => [200, '<html>Checking your browser</html>'],
    OAUTH,
    /a firewall or a maintenance page/,
  ],
  [
    'a blocked address',
    () => [403, '<html>Forbidden</html>'],
    OAUTH,
    /firewall, an address filter or bot protection/,
  ],
  [
    'a password in front of the website',
    () => [401, '', { 'www-authenticate': 'Basic realm="x"' }],
    OAUTH,
    /asks for its own password/,
  ],
  [
    'a wrong store view',
    (p) =>
      p.startsWith('/rest/nope/')
        ? [400, { message: 'Specified request cannot be processed.' }]
        : p === '/graphql'
          ? [200, { errors: [{ message: 'Requested store is not found (nope)' }] }]
          : undefined,
    { ...OAUTH, SAB_STORE_VIEW: 'nope' },
    /no store view with this code/,
  ],
])('explains %s', async (_what, answer, env, words) => {
  const r = await run(answer, env);
  expect(r.code).toBe(1);
  expect(r.text).toMatch(words);
  expect(r.text).not.toMatch(/fake-|<html>/);
});

it('stops at a wrong setting or connection', async () => {
  expect((await run(() => undefined, { SAB_PACKS: 'nope' })).code).toBe(2);
  expect((await run(() => undefined, OAUTH, 'other')).text).toContain('Connections: default.');
});

it.each(CLIENTS)('config %s prints placeholders and the package', async (client) => {
  const out: string[] = [];
  expect(await main(['config', client], { out: (t) => out.push(t), err: () => undefined }, {})).toBe(0);
  const text = out.join('\n');
  expect(text).toContain('storeadmin-bridge');
  expect(text).toContain('SAB_ACCESS_TOKEN_SECRET');
  if (text.startsWith('{')) JSON.parse(text);
});

it('config names the clients it knows', async () => {
  const err: string[] = [];
  expect(await main(['config', 'nope'], { out: () => undefined, err: (t) => err.push(t) }, {})).toBe(2);
  expect(err.join()).toContain('claude-code');
});

it('says that changes are on, and names the permissions for them that are missing', async () => {
  const paths = {
    '/V1/orders': { get: {} },
    '/V1/orders/{id}/comments': { post: {} },
    '/V1/shipments': { get: {} },
  };
  const r = await run((p) => (p.endsWith('/schema') ? [200, { paths }] : undefined), {
    ...OAUTH,
    SAB_WRITES: 'true',
    SAB_PACKS: 'order-writes',
  });
  expect(r.text).toContain('note    Changes are on: a person approves each one before it is sent.');
  expect(r.text).toContain('ok      Sales > Operations > Orders > Actions > Comment (changes)');
  expect(r.text).toContain(
    'Sales > Operations > Orders > Actions > Ship: no permission to change. Affects create_shipment.',
  );
  // What these tools read is checked too, although the pack of orders is off.
  expect(r.text).toContain('Sales > Operations > Orders > Actions > View');
  expect(r.code).toBe(1);
});

it('says nothing about changes when they are off', async () => {
  const r = await run(() => undefined);
  expect(r.text).not.toContain('Changes are on');
});

it('says why tools are not offered: settings without effect, an old Node, a small call budget, changes off', async () => {
  const lines: string[] = [];
  const io = { out: (t: string) => lines.push(t), err: (t: string) => lines.push(t) };
  await doctor(undefined, {
    env: {
      SAB_URL: 'https://store.example.com',
      SAB_STATE_DIR: dir,
      ...OAUTH,
      SAB_STORE_VIEW: '',
      SAB_WRITE_LIMIT: '5',
      SAB_CALL_BUDGET: '1',
    },
    io,
    node: '22.1.0',
    fetch: async (url) => {
      const [status, body] = healthy(new URL(url).pathname);
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    },
  });
  const text = lines.join('\n');
  expect(text).toContain('This is Node 22.1.0, and the package needs 24 or newer.');
  expect(text).toContain('Set but empty, so they count as not set: SAB_STORE_VIEW.');
  expect(text).toContain('Without effect while changes are off: SAB_WRITE_LIMIT.');
  expect(text).toContain('more than SAB_CALL_BUDGET (1) requests: ');
  expect(text).toContain('diagnose_order');
  expect(text).toContain('Changes are off, so no tool that changes something is offered.');
});

it('config prints the form for a team server, and refuses another address without repeating it', async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (t: string) => out.push(t), err: (t: string) => err.push(t) };
  const url = 'https://team.example.com/w/harbor/mcp';
  for (const client of CLIENTS) {
    out.length = 0;
    expect(await main(['config', client, '--remote', url], io, {}), client).toBe(0);
    expect(out.join()).toContain(url);
    expect(out.join()).toContain('<your-device-token>');
  }
  expect(await main(['config', 'cursor', '--remote'], io, {})).toBe(0);
  for (const bad of [
    'http://team.example.com/w/harbor/mcp',
    'https://team.example.com/w/harbor/mcp?token=sabd_pasted',
    'https://team.example.com/w/$(id)/mcp',
    'https://$(id).example.com/w/harbor/mcp',
  ]) {
    err.length = 0;
    expect(await main(['config', 'claude-code', '--remote', bad], io, {}), bad).toBe(2);
    expect(err.join()).not.toMatch(/sabd_pasted|\$\(id\)/);
  }
});

it('says which extensions no connection turns on', async () => {
  const file = join(dir, 'c.yaml');
  writeFileSync(
    file,
    `extensions: [mage-os-rma]\nconnections:\n  a:\n    url: https://store.example.com\n    integration:\n      bearer_token: $\{T}\n`,
  );
  const lines: string[] = [];
  const io = { out: (t: string) => lines.push(t), err: (t: string) => lines.push(t) };
  await doctor(undefined, {
    env: { SAB_CONFIG: file, T: 'fake', SAB_STATE_DIR: dir },
    io,
    fetch: async () => new Response('{}', { status: 401 }),
  });
  expect(lines.join('\n')).toContain(
    'Extensions that no connection turns on, so their tools are not offered: mage-os-rma.',
  );
});
