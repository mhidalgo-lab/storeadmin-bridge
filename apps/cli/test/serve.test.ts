// SPDX-License-Identifier: Apache-2.0
// `serve` end to end: every fail-closed start, and a running server over a real port with the SDK client, in front of
// the invented shop on a loopback port.
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  generateMasterKey,
  hashToken,
  loadKeyring,
  newToken,
  sealCredential,
  sealPersonal,
} from '@storeadmin-bridge/auth';
import { createLogger, webCryptoRandom } from '@storeadmin-bridge/core';
import { newId } from '@storeadmin-bridge/storage';
import { openSqliteStorage } from '@storeadmin-bridge/storage-sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shopData, shopHandler } from '../../../packages/core/test/harness/shop.ts';
import { ConfigError } from '../src/config.ts';
import { main } from '../src/main.ts';
import { type ServeHandle, startServe } from '../src/serve/index.ts';

let shop: Server;
let shopUrl: string;
const seen: string[] = [];

const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

beforeAll(async () => {
  const answer = shopHandler(shopData());
  shop = createServer(async (req, res) => {
    let sent = '';
    for await (const chunk of req) sent += chunk;
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    seen.push(u.pathname);
    const [status, body] = answer({
      url: u.href,
      method: req.method ?? 'GET',
      path: u.pathname,
      query: u.searchParams,
      headers: new Headers(),
      body: sent === '' ? undefined : JSON.parse(sent),
    }) ?? [404, { message: 'Request does not match any route.' }];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  shopUrl = `http://127.0.0.1:${await listen(shop)}`;
});
afterAll(() => shop.close());

const dirs: string[] = [];
const handles: ServeHandle[] = [];
afterAll(async () => {
  for (const h of handles) await h.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const lines: string[] = [];
const logger = createLogger({ level: 'debug', sink: (l) => lines.push(l) });

async function freePort(): Promise<number> {
  const s = createServer();
  const port = await listen(s);
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

interface Seeded {
  readonly env: Record<string, string>;
  readonly database: string;
  readonly key: string;
  readonly token: string;
}

async function seed(storeUrl = shopUrl): Promise<Seeded> {
  const dir = mkdtempSync(join(tmpdir(), 'sab-serve-'));
  dirs.push(dir);
  const database = join(dir, 'bridge.db');
  const key = generateMasterKey(1);
  const keyring = await loadKeyring({ current: key });
  const storage = openSqliteStorage(database);
  await storage.migrate();
  const now = Date.now();
  const user = await storage.users.create({ name: 'Ada', email: 'ada@example.com', role: 'member' }, now);
  const store = await storage.stores.create({ name: 'shop', url: storeUrl }, now);
  const id = newId('crd', webCryptoRandom.bytes);
  await storage.credentials.create(
    {
      id,
      storeId: store.id,
      name: 'main',
      ...(await sealCredential(
        keyring,
        { id, storeId: store.id, storeUrl: store.url },
        { kind: 'bearer', token: 'x'.repeat(32) },
      )),
    },
    now,
  );
  const workspace = await storage.workspaces.create(
    {
      slug: 'harbor',
      name: 'Harbor',
      storeId: store.id,
      mode: 'shared',
      credentialId: id,
      packs: ['orders'],
      customerData: false,
    },
    now,
  );
  await storage.grants.create(
    { workspaceId: workspace.id, userId: user.id, packs: ['orders'], extensions: [], customerData: false },
    now,
  );
  const token = newToken('device');
  await storage.tokens.create(
    {
      kind: 'device',
      userId: user.id,
      workspaceId: workspace.id,
      name: 'laptop',
      hash: await hashToken(token),
    },
    now,
  );
  await storage.close();
  const port = await freePort();
  const env = {
    SAB_DATABASE: database,
    SAB_MASTER_KEY: key,
    SAB_PUBLIC_URL: `http://127.0.0.1:${port}`,
    SAB_LISTEN: `127.0.0.1:${port}`,
    SAB_TEST_MODE: 'true',
  };
  return { env, database, key, token };
}

async function bootError(env: Record<string, string>, resolve?: (h: string) => Promise<string[]>) {
  try {
    handles.push(await startServe(env, { logger, ...(resolve === undefined ? {} : { resolve }) }));
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as Error).message;
  }
  throw new Error('expected the server to refuse to start');
}

describe('serve: fails closed', () => {
  it('without a master key or with a malformed one', async () => {
    const s = await seed();
    const { SAB_MASTER_KEY: _drop, ...noKey } = s.env;
    expect(await bootError(noKey)).toMatch(/SAB_MASTER_KEY is not set/);
    const message = await bootError({ ...s.env, SAB_MASTER_KEY: 'v1:not-a-real-key-but-private' });
    expect(message).toMatch(/SAB_MASTER_KEY is malformed/);
    expect(message).not.toContain('private');
  });

  it('on a wrong key, found from the stored secrets, with exit code 2', async () => {
    const s = await seed();
    const wrong = generateMasterKey(1);
    const message = await bootError({ ...s.env, SAB_MASTER_KEY: wrong });
    expect(message).toMatch(/1 problem\(s\)[\s\S]*credential "main"/);
    expect(message).not.toContain(wrong.slice(3));
    expect(message).not.toContain(s.key.slice(3));
    expect(await bootError({ ...s.env, SAB_MASTER_KEY: generateMasterKey(2) })).toMatch(/version 1/);
    const err: string[] = [];
    const io = { out: () => undefined, err: (t: string) => err.push(t) };
    expect(await main(['serve'], io, { ...s.env, SAB_MASTER_KEY: wrong })).toBe(2);
    expect(err.join()).toContain('credential "main"');
  });

  it('on a personal login that the key does not open, saying how to remove it', async () => {
    const s = await seed();
    const storage = openSqliteStorage(s.database);
    const now = Date.now();
    const [store] = (await storage.stores.list({ limit: 1 })).items;
    const [user] = (await storage.users.list({ limit: 1 })).items;
    const workspace = await storage.workspaces.create(
      {
        slug: 'own',
        name: 'Own',
        storeId: store?.id as string,
        mode: 'personal',
        packs: ['orders'],
        customerData: false,
      },
      now,
    );
    const owner = { workspaceId: workspace.id, userId: user?.id as string };
    await storage.grants.create({ ...owner, packs: ['orders'], extensions: [], customerData: false }, now);
    const id = newId('pcr', webCryptoRandom.bytes);
    // Sealed for another person: it does not open for this one.
    const sealed = await sealPersonal(
      await loadKeyring({ current: s.key }),
      { id, ...owner, userId: 'usr_somebody_else', storeId: store?.id as string, storeUrl: shopUrl },
      { kind: 'bearer', token: 'y'.repeat(32) },
    );
    await storage.personalCredentials.set(
      { id, ...owner, storeId: store?.id as string, ...sealed },
      null,
      now,
    );
    await storage.close();
    const message = await bootError(s.env);
    expect(message).toContain(`personal login ${id}`);
    expect(message).toContain(`admin personal-login delete ${id}`);
    expect(message).not.toContain('y'.repeat(32));
    // The command works on a database that `serve` refuses.
    const owned = openSqliteStorage(s.database);
    await owned.users.update(owner.userId, { role: 'owner' });
    await owned.close();
    const io = { out: () => undefined, err: () => undefined };
    expect(await main(['admin', 'personal-login', 'delete', id], io, { ...s.env })).toBe(0);
    handles.push(await startServe(s.env, { logger }));
  });

  it('on a database that cannot be opened', async () => {
    const s = await seed();
    expect(await bootError({ ...s.env, SAB_DATABASE: `${s.database}/nowhere/x.db` })).toMatch(
      /SAB_DATABASE cannot be opened/,
    );
  });

  it('on a store that the policy refuses now, listing it without its address', async () => {
    const s = await seed('https://inside.example.com');
    const { SAB_TEST_MODE: _t, ...env } = s.env;
    const private_ = await bootError(env, async () => ['10.0.0.7']);
    expect(private_).toMatch(/store "shop": the store host resolves to a private address/);
    expect(private_).not.toContain('inside.example.com');
    const down = await bootError(env, async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    });
    expect(down).toMatch(/store "shop": the store host could not be resolved/);
    expect(down).not.toContain('ENOTFOUND');
    const limited = await bootError({ ...env, SAB_ALLOWED_STORE_DOMAINS: 'other.example.org' });
    expect(limited).toMatch(/not under an allowed domain/);
  });

  it('on an address in use', async () => {
    const s = await seed();
    const first = await startServe(s.env, { logger });
    handles.push(first);
    expect(await bootError(s.env)).toMatch(/Cannot listen on 127\.0\.0\.1:\d+ \(EADDRINUSE\)/);
  });
});

describe('serve: running', () => {
  it('serves the SDK client over a real port and stops cleanly', async () => {
    const s = await seed();
    chmodSync(s.database, 0o644);
    lines.length = 0;
    const h = await startServe(s.env, { logger });
    const base = s.env['SAB_PUBLIC_URL'] as string;
    try {
      const health = await fetch(`${base}/healthz`);
      expect([health.status, await health.text()]).toEqual([200, 'ok']);
      const client = new Client({ name: 'test', version: '0.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/w/harbor/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${s.token}` } },
        }),
      );
      const listed = (await client.listTools()).tools.map((t) => t.name);
      expect(listed).toContain('search_orders');
      expect(listed).not.toContain('search_products');
      const got = (await client.callTool({ name: 'search_orders', arguments: { limit: 2 } })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      expect(got.isError, got.content[0]?.text).not.toBe(true);
      expect(seen).toContain('/rest/V1/orders');
      await client.close();
      const forged = await new Promise<number>((resolve, reject) => {
        const r = request(
          {
            host: '127.0.0.1',
            port: h.port,
            path: '/w/harbor/mcp',
            method: 'POST',
            headers: { host: 'evil.example.com' },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        r.on('error', reject);
        r.end('{}');
      });
      expect(forged).toBe(421);
    } finally {
      await h.close();
    }
    await expect(fetch(`${base}/healthz`)).rejects.toThrow();
    const all = lines.join('\n');
    expect(all).not.toContain(s.key.slice(3));
    expect(all).not.toContain(s.token);
    expect(all).toContain('SAB_TEST_MODE is on');
    if (process.platform !== 'win32') expect(all).toContain('open to other users');
  });

  it('warns at start about what the sign-in providers cannot do', async () => {
    const s = await seed();
    const said: string[] = [];
    const own = createLogger({ sink: (l) => said.push(l) });
    const env = {
      ...s.env,
      SAB_GITHUB_CLIENT_ID: 'invented-client-id',
      SAB_GITHUB_CLIENT_SECRET: 'invented-client-secret-7',
      SAB_REAUTH_REQUIRE_PROOF: 'true',
    };
    await (await startServe(env, { logger: own })).close();
    expect(said.join()).toContain('no enabled provider can prove a recent sign-in');
    expect(said.join()).not.toContain('invented-client-secret-7');
  });

  it('purges old audit rows and tokens at start', async () => {
    const s = await seed();
    const storage = openSqliteStorage(s.database);
    await storage.audit.append({ at: 1_000, kind: 'tool', action: 'whoami', outcome: 'ok' });
    const [user] = (await storage.users.list({ limit: 1 })).items;
    await storage.tokens.create(
      { kind: 'admin', userId: user?.id as string, name: 'ended', hash: 'a'.repeat(64), expiresAt: 2_000 },
      1_000,
    );
    await storage.close();
    await (await startServe(s.env, { logger })).close();
    const after = openSqliteStorage(s.database);
    expect((await after.audit.list({ limit: 10 })).items).toEqual([]);
    expect((await after.tokens.list({ limit: 10 })).items.map((t) => t.name)).toEqual(['laptop']);
    await after.close();
  });
});

it('writes the audit row and gives the slots back of a call that is cut off at the end', async () => {
  let asked = () => {};
  const reached = new Promise<void>((r) => {
    asked = r;
  });
  const slow = createServer((req, res) => {
    if (req.url?.includes('/V1/orders')) return asked(); // never answered
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
  try {
    const s = await seed(`http://127.0.0.1:${(slow.address() as { port: number }).port}`);
    const h = await startServe(s.env, { logger: createLogger({ sink: () => undefined }) });
    const call = fetch(`${s.env['SAB_PUBLIC_URL']}/w/harbor/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${s.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search_orders', arguments: {} },
      }),
    }).catch(() => undefined);
    await reached;
    const before = Date.now();
    await h.close();
    expect(Date.now() - before).toBeLessThan(10_000);
    await call;
    const storage = openSqliteStorage(s.database);
    expect((await storage.audit.list()).items.map((r) => r.action)).toContain('search_orders');
    await storage.close();
    const db = new DatabaseSync(s.database);
    expect(db.prepare('SELECT key FROM limit_leases').all()).toEqual([]);
    db.close();
  } finally {
    slow.closeAllConnections();
    slow.close();
  }
}, 15_000);

it('gives the slot back of a look that nobody waits for', async () => {
  let asked = () => {};
  const reached = new Promise<void>((r) => {
    asked = r;
  });
  const silent = createServer(() => asked()); // never answers
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  try {
    const s = await seed(`http://127.0.0.1:${(silent.address() as { port: number }).port}`);
    const h = await startServe(s.env, { logger: createLogger({ sink: () => undefined }) });
    const res = await fetch(`${s.env['SAB_PUBLIC_URL']}/w/harbor/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${s.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(200);
    await res.text();
    await reached;
    await h.close();
    const db = new DatabaseSync(s.database);
    expect(db.prepare('SELECT key FROM limit_leases').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM store_profiles').all()).toEqual([]);
    db.close();
  } finally {
    silent.closeAllConnections();
    silent.close();
  }
}, 15_000);
