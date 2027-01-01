// SPDX-License-Identifier: Apache-2.0
// MCP Tasks (ADR-0030) with real processes and ports: stdio and `serve`, with and without `SAB_TASKS`, and what a stop
// does to a task that still runs.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { generateMasterKey, hashToken, loadKeyring, newToken, sealCredential } from '@storeadmin-bridge/auth';
import { createLogger, webCryptoRandom } from '@storeadmin-bridge/core';
import { newId } from '@storeadmin-bridge/storage';
import { openSqliteStorage } from '@storeadmin-bridge/storage-sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shopData, shopHandler } from '../../../packages/core/test/harness/shop.ts';
import { startServe } from '../src/serve/index.ts';

const REPORT = { name: 'report_orders_at_risk', arguments: {} };
const dirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sab-tasks-'));
  dirs.push(dir);
  return dir;
};

/** While `held`, searches of orders get no answer. */
const state = { held: false, waiting: 0 };
let shop: Server;
let shopUrl = '';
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
    if (state.held && u.pathname.endsWith('/orders')) {
      state.waiting++;
      return;
    }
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
afterAll(() => {
  shop.closeAllConnections();
  shop.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const client = () => {
  const tasks = new TasksClientExtension();
  const mcp = new Client(
    { name: 'test', version: '0.0.0' },
    { versionNegotiation: { mode: 'auto' }, extensions: [tasks] },
  );
  const start = async () => {
    const outcome = await tasks.callTool(REPORT);
    if (outcome.kind !== 'task') throw new Error(`expected a task: ${JSON.stringify(outcome)}`);
    return outcome.task.taskId;
  };
  return { mcp, tasks, start };
};
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
};

async function stdio(env: Record<string, string>) {
  let stderr = '';
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--conditions=source', fileURLToPath(new URL('stdio-entry.ts', import.meta.url))],
    env: {
      PATH: process.env['PATH'] ?? '',
      SAB_STATE_DIR: scratch(),
      SAB_URL: shopUrl,
      SAB_BEARER_TOKEN: 'fake-token-for-the-test',
      SAB_PACKS: 'reports',
      ...env,
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (d: Buffer) => {
    stderr += d.toString();
  });
  const c = client();
  await c.mcp.connect(transport);
  return { ...c, stderr: () => stderr };
}

describe('tasks over stdio', () => {
  it('runs a report as a task, cancels one, and ends with the client while one runs', async () => {
    const s = await stdio({ SAB_TASKS: 'true' });
    const done = await s.tasks.waitFor(await s.start(), { pollIntervalMs: 20 });
    expect(done).toMatchObject({ status: 'completed' });

    state.held = true;
    const cancelled = await s.start();
    await until(() => state.waiting > 0);
    await s.tasks.cancel(cancelled);
    expect((await s.tasks.get(cancelled)).status).toBe('cancelled');
    await s.start();
    await s.mcp.close();
    state.held = false;
    // The one that ran was stopped and logged before the process ended.
    await until(() => s.stderr().split('task ended').length === 4);
    expect(s.stderr()).toContain('SAB_TASKS is on');
    expect(s.stderr()).not.toContain('fake-token-for-the-test');
  });

  it('tells a client of 2025 nothing of tasks', async () => {
    const mcp = new Client({ name: 'test', version: '0.0.0' });
    await mcp.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['--conditions=source', fileURLToPath(new URL('stdio-entry.ts', import.meta.url))],
        env: {
          PATH: process.env['PATH'] ?? '',
          SAB_STATE_DIR: scratch(),
          SAB_URL: shopUrl,
          SAB_BEARER_TOKEN: 'fake-token-for-the-test',
          SAB_PACKS: 'reports',
          SAB_TASKS: 'true',
        },
        stderr: 'ignore',
      }),
    );
    expect(mcp.getServerCapabilities()?.extensions).toBeUndefined();
    await mcp.close();
  });

  it('answers as before without SAB_TASKS', async () => {
    const s = await stdio({});
    expect(s.mcp.getServerCapabilities()?.extensions).toBeUndefined();
    expect((await s.tasks.callTool(REPORT)).kind).toBe('result');
    await s.mcp.close();
    expect(s.stderr()).not.toContain('SAB_TASKS');
  });
});

async function seed() {
  const database = join(scratch(), 'bridge.db');
  const key = generateMasterKey(1);
  const keyring = await loadKeyring({ current: key });
  const storage = openSqliteStorage(database);
  await storage.migrate();
  const now = Date.now();
  const user = await storage.users.create({ name: 'Ada', email: 'ada@example.com', role: 'member' }, now);
  const store = await storage.stores.create({ name: 'shop', url: shopUrl }, now);
  const id = newId('crd', webCryptoRandom.bytes);
  const secret = { kind: 'bearer', token: 'x'.repeat(32) } as const;
  await storage.credentials.create(
    {
      id,
      storeId: store.id,
      name: 'main',
      ...(await sealCredential(keyring, { id, storeId: store.id, storeUrl: store.url }, secret)),
    },
    now,
  );
  const access = { packs: ['reports'], customerData: false };
  const workspace = await storage.workspaces.create(
    { slug: 'harbor', name: 'Harbor', storeId: store.id, mode: 'shared', credentialId: id, ...access },
    now,
  );
  await storage.grants.create({ workspaceId: workspace.id, userId: user.id, extensions: [], ...access }, now);
  const token = newToken('device');
  const hash = await hashToken(token);
  await storage.tokens.create(
    { kind: 'device', userId: user.id, workspaceId: workspace.id, name: 'laptop', hash },
    now,
  );
  await storage.close();
  return { database, key, token };
}

const freePort = async () => {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};

describe('tasks on serve', () => {
  it.each([true, false])('with SAB_TASKS %s', async (on) => {
    const s = await seed();
    const port = await freePort();
    const lines: string[] = [];
    const handle = await startServe(
      {
        SAB_DATABASE: s.database,
        SAB_MASTER_KEY: s.key,
        SAB_PUBLIC_URL: `http://127.0.0.1:${port}`,
        SAB_LISTEN: `127.0.0.1:${port}`,
        SAB_TEST_MODE: 'true',
        ...(on ? { SAB_TASKS: 'true' } : {}),
      },
      { logger: createLogger({ level: 'debug', sink: (l) => void lines.push(l) }) },
    );
    const c = client();
    try {
      await c.mcp.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/w/harbor/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${s.token}` } },
        }),
      );
      if (!on) {
        expect(c.mcp.getServerCapabilities()?.extensions).toBeUndefined();
        expect((await c.tasks.callTool(REPORT)).kind).toBe('result');
        return;
      }
      const done = await c.tasks.waitFor(await c.start(), { pollIntervalMs: 20 });
      expect(done).toMatchObject({ status: 'completed' });
      state.held = true;
      state.waiting = 0;
      await c.start();
      await until(() => state.waiting > 0);
    } finally {
      await c.mcp.close();
      const from = Date.now();
      await handle.close();
      // The store never answers: the task is stopped, not waited for.
      expect(Date.now() - from).toBeLessThan(5_000);
      state.held = false;
    }
    const storage = openSqliteStorage(s.database);
    const audit = (await storage.audit.list({ limit: 20 })).items
      .filter((r) => r.kind === 'tool')
      .map((r) => `${r.action}:${r.outcome}`);
    await storage.close();
    expect(audit.sort()).toEqual([
      'report_orders_at_risk:error',
      'report_orders_at_risk:ok',
      'tasks.create.report_orders_at_risk:ok',
      'tasks.create.report_orders_at_risk:ok',
    ]);
    expect(lines.join('\n')).not.toContain(s.token);
  });
});

const NOTES = `
export default {
  apiVersion: 'storeadmin-bridge/code-v1',
  id: 'acme-notes',
  version: '1.0.0',
  title: 'Notes for Acme (unofficial)',
  operations: { notes: { rest: 'GET /V1/acme/notes', search: {} } },
  tools: {
    list_notes: {
      title: 'List notes',
      description: 'Lists every note of the module, for tests.',
      input: {},
      reads: { notes: { fields: ['id'] } },
      maxRequests: 1,
      storeScope: 'global',
      run: async () => ({ summary: 'no notes' }),
    },
  },
};
`;

describe('tasks on serve with a code extension', () => {
  it('runs its reading tool as a task', async () => {
    const s = await seed();
    const port = await freePort();
    const file = join(scratch(), 'notes.mjs');
    writeFileSync(file, NOTES);
    const handle = await startServe(
      {
        SAB_DATABASE: s.database,
        SAB_MASTER_KEY: s.key,
        SAB_PUBLIC_URL: `http://127.0.0.1:${port}`,
        SAB_LISTEN: `127.0.0.1:${port}`,
        SAB_TEST_MODE: 'true',
        SAB_TASKS: 'true',
        SAB_CODE_EXTENSIONS: file,
      },
      { logger: createLogger({ sink: () => {} }) },
    );
    const c = client();
    try {
      // Recorded by the start above; now switched on and granted.
      const storage = openSqliteStorage(s.database);
      const [recorded] = (await storage.extensions.list({ limit: 10 })).items;
      const [workspace] = (await storage.workspaces.list({ limit: 1 })).items;
      const [grant] = (await storage.grants.list({ limit: 1 })).items;
      await storage.workspaceExtensions.set(
        { workspaceId: workspace?.id ?? '', digest: recorded?.digest ?? '', expect: null },
        Date.now(),
      );
      await storage.grants.update(grant?.id ?? '', { extensions: ['acme-notes'] });
      await storage.close();
      await c.mcp.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/w/harbor/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${s.token}` } },
        }),
      );
      const outcome = await c.tasks.callTool({ name: 'acme_notes_list_notes', arguments: {} });
      if (outcome.kind !== 'task') throw new Error(`expected a task: ${JSON.stringify(outcome)}`);
      const done = await c.tasks.waitFor(outcome.task.taskId, { pollIntervalMs: 20 });
      expect(JSON.stringify(done)).toContain('no notes');
    } finally {
      await c.mcp.close();
      await handle.close();
    }
  });
});
