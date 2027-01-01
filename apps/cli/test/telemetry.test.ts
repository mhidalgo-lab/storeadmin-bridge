// SPDX-License-Identifier: Apache-2.0
// Self-monitoring of the CLI (ADR-0029): stdio and `serve` against a collector on loopback.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { generateMasterKey } from '@storeadmin-bridge/auth';
import { createLogger, parseTelemetrySettings, type TelemetrySettings } from '@storeadmin-bridge/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { shopData, shopHandler } from '../../../packages/core/test/harness/shop.ts';
import { ConfigError, loadConfig } from '../src/config.ts';
import { main } from '../src/main.ts';
import { parseServeEnv } from '../src/serve/env.ts';
import { startServe } from '../src/serve/index.ts';
import { startProcessTelemetry } from '../src/telemetry.ts';

const dir = mkdtempSync(join(tmpdir(), 'sab-otel-'));
let shop: Server;
let shopUrl = '';
let collectorUrl = '';
const received: Array<{ path: string; key: string | undefined; body: string }> = [];
const collector = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  received.push({
    path: req.url ?? '',
    key: req.headers['x-api-key'] as string | undefined,
    body: Buffer.concat(chunks).toString('utf8'),
  });
  res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
});

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  const read = shopHandler(shopData());
  shop = createServer(async (req, res) => {
    let sent = '';
    for await (const chunk of req) sent += chunk;
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const [status, answer] = read({
      url: u.href,
      method: req.method ?? 'GET',
      path: u.pathname,
      query: u.searchParams,
      headers: new Headers(),
      body: sent === '' ? undefined : JSON.parse(sent),
    }) ?? [404, { message: 'Request does not match any route.' }];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
  shopUrl = await listen(shop);
  collectorUrl = await listen(collector);
});
afterAll(() => {
  shop.close();
  collector.closeAllConnections();
  collector.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  received.length = 0;
});

/** One search over stdio by a server of its own, which ends when the client leaves. */
async function stdioSearch(extra: Record<string, string>): Promise<{ text: string; stderr: string }> {
  let stderr = '';
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--conditions=source', fileURLToPath(new URL('stdio-entry.ts', import.meta.url))],
    env: {
      PATH: process.env['PATH'] ?? '',
      SAB_STATE_DIR: dir,
      SAB_URL: shopUrl,
      SAB_BEARER_TOKEN: 'fake-token-for-the-test',
      ...extra,
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (d: Buffer) => {
    stderr += d.toString();
  });
  const client = new Client({ name: 'e2e', version: '0.0.0' });
  // A line on stdout that is not an MCP frame surfaces as a transport error.
  const errors: unknown[] = [];
  client.onerror = (e) => errors.push(e);
  await client.connect(transport);
  const r = (await client.callTool({ name: 'search_products', arguments: { name: 'm' } })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  await client.close();
  expect(errors).toEqual([]);
  expect(r.isError, r.content[0]?.text).not.toBe(true);
  return { text: r.content[0]?.text ?? '', stderr };
}

const base = { SAB_URL: 'https://store.example.com', SAB_BEARER_TOKEN: 'fake-token-for-the-test' };
const serveBase = { SAB_DATABASE: '/tmp/x.db', SAB_PUBLIC_URL: 'https://mcp.example.test' };

describe('telemetry settings of the CLI', () => {
  it('are known to stdio and serve, and a bad one stops the start without its value', () => {
    const on = { SAB_OTEL: 'true', SAB_OTEL_ENDPOINT: 'https://collector.example.test' };
    expect(loadConfig({ ...base, ...on })).toHaveProperty('telemetry.endpoint', on.SAB_OTEL_ENDPOINT);
    expect(loadConfig(base)).not.toHaveProperty('telemetry');
    expect(parseServeEnv({ ...serveBase, ...on })).toHaveProperty('telemetry.signals');
    expect(parseServeEnv(serveBase)).not.toHaveProperty('telemetry');
    for (const bad of [{ SAB_OTEL: 'true' }, { ...on, SAB_OTEL_HEADERS: 'SENTINEL' }])
      for (const start of [
        () => loadConfig({ ...base, ...bad }),
        () => parseServeEnv({ ...serveBase, ...bad }),
      ]) {
        expect(start).toThrow(ConfigError);
        expect(start).not.toThrow(/SENTINEL/);
      }
  });

  it('refuse headers that a proxy of the environment would read', () => {
    const on = { SAB_OTEL: 'true', SAB_OTEL_ENDPOINT: 'http://127.0.0.1:4318' };
    const keyed = { ...on, SAB_OTEL_HEADERS: 'x-api-key=SENTINEL' };
    const proxy = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://proxy.example.test:3128' };
    for (const start of [
      () => loadConfig({ ...base, ...keyed, ...proxy }),
      () => parseServeEnv({ ...serveBase, ...keyed, ...proxy }),
    ]) {
      expect(start).toThrow(/NO_PROXY/);
      expect(start).toThrow(ConfigError);
      expect(start).not.toThrow(/SENTINEL/);
    }
    for (const fine of [
      { ...on, ...proxy },
      { ...keyed, ...proxy, NO_PROXY: '127.0.0.1' },
      { ...keyed, HTTP_PROXY: proxy.HTTP_PROXY },
      { ...keyed, ...proxy, SAB_OTEL_ENDPOINT: 'https://collector.example.test' },
    ])
      expect(loadConfig({ ...base, ...fine })).toHaveProperty('telemetry');
  });

  it('a store on this computer is refused where such a proxy would read its credential', () => {
    const proxy = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://proxy.example.test:3128' };
    const local = { SAB_URL: 'http://localhost:8080', SAB_BEARER_TOKEN: 'SENTINEL' };
    const start = () => loadConfig({ ...local, ...proxy });
    expect(start).toThrow(ConfigError);
    expect(start).toThrow(/SAB_URL in NO_PROXY/);
    expect(start).not.toThrow(/SENTINEL/);
    for (const fine of [
      local,
      { ...local, HTTP_PROXY: proxy.HTTP_PROXY },
      { ...local, ...proxy, NO_PROXY: 'localhost' },
      { ...local, ...proxy, SAB_URL: 'https://store.example.test' },
      { ...proxy, SAB_URL: local.SAB_URL },
    ])
      expect(loadConfig(fine).connections).toHaveLength(1);
  });

  it('gives up on a hung collector for good when the process stops', async () => {
    const settings = parseTelemetrySettings({
      SAB_OTEL: 'true',
      SAB_OTEL_ENDPOINT: 'https://collector.example.test',
      SAB_OTEL_SIGNALS: 'traces',
      SAB_OTEL_TIMEOUT_MS: '100',
    });
    let sent = 0;
    let aborted = 0;
    // Answers nothing, until the request is given up.
    const hung = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        sent++;
        init.signal?.addEventListener('abort', () => {
          aborted++;
          reject(new Error('aborted'));
        });
      });
    const telemetry = startProcessTelemetry(settings as TelemetrySettings, {
      host: 'serve',
      logger: createLogger({ sink: () => {} }),
      fetch: hung,
    });
    // Five batches.
    for (let i = 0; i < 1000; i++)
      telemetry.observer.toolCall({
        tool: 'whoami',
        pack: 'core',
        outcome: 'ok',
        errorCode: null,
        startedAt: 0,
        endedAt: 1,
        budgetUsed: 0,
        budgetLimit: 1,
        upstream: [],
      });
    await telemetry.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect([sent, aborted]).toEqual([1, 1]);
  });

  it('waits no longer for it than the process has left', async () => {
    const settings = parseTelemetrySettings({
      SAB_OTEL: 'true',
      SAB_OTEL_ENDPOINT: 'https://collector.example.test',
      SAB_OTEL_TIMEOUT_MS: '10000',
    });
    let aborted = 0;
    const telemetry = startProcessTelemetry(settings as TelemetrySettings, {
      host: 'serve',
      logger: createLogger({ sink: () => {} }),
      fetch: (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            aborted++;
            reject(new Error('aborted'));
          });
        }),
    });
    const before = performance.now();
    await telemetry.shutdown(100);
    expect(performance.now() - before).toBeLessThan(5_000);
    expect(aborted).toBeGreaterThan(0);
  });

  it('are never printed by doctor', async () => {
    const printed: string[] = [];
    await main(
      ['doctor'],
      { out: (t) => printed.push(t), err: (t) => printed.push(t) },
      {
        ...base,
        SAB_URL: shopUrl,
        SAB_STATE_DIR: dir,
        SAB_OTEL: 'true',
        SAB_OTEL_ENDPOINT: 'https://collector-SENTINEL.example.test',
        SAB_OTEL_HEADERS: 'x-api-key=otlp-SECRET',
      },
    );
    expect(printed.length).toBeGreaterThan(0);
    expect(printed.join('\n')).not.toMatch(/otlp-SECRET|SENTINEL/);
  });
});

describe('stdio telemetry', () => {
  it('is off without SAB_OTEL, whatever other OTEL_* and SAB_OTEL_* say', async () => {
    await stdioSearch({
      SAB_OTEL_ENDPOINT: collectorUrl,
      OTEL_EXPORTER_OTLP_ENDPOINT: collectorUrl,
      OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=ambient',
    });
    expect(received).toEqual([]);
  });

  it('exports what is waiting when the client leaves, with the header and without secrets in logs', async () => {
    const r = await stdioSearch({
      SAB_OTEL: 'true',
      SAB_OTEL_ENDPOINT: collectorUrl,
      SAB_OTEL_HEADERS: 'x-api-key=otlp-SECRET',
      SAB_OTEL_INTERVAL_MS: '300000',
    });
    // One export of metrics at start (the dropped count at zero) and the last one on the way out.
    expect(received.map((x) => x.path).sort()).toEqual(['/v1/metrics', '/v1/metrics', '/v1/traces']);
    expect(received.every((x) => x.key === 'otlp-SECRET')).toBe(true);
    expect(received.map((x) => x.body).join('')).not.toContain('fake-token-for-the-test');
    expect(r.stderr).not.toContain('otlp-SECRET');
  });

  it('answers with a collector that is not there', async () => {
    const gone = createServer();
    const url = await listen(gone);
    await new Promise<void>((resolve) => gone.close(() => resolve()));
    await stdioSearch({ SAB_OTEL: 'true', SAB_OTEL_ENDPOINT: url, SAB_OTEL_INTERVAL_MS: '1000' });
  });
});

describe('serve telemetry', () => {
  it('exports the calls of the team server, the last ones when it closes', async () => {
    const env = {
      SAB_DATABASE: join(dir, 'team.db'),
      SAB_MASTER_KEY: generateMasterKey(1),
      SAB_TEST_MODE: 'true',
    };
    const admin = async (args: string): Promise<string> => {
      const out: string[] = [];
      const code = await main(
        ['admin', ...args.split(' ')],
        { out: (t) => out.push(t), err: (t) => out.push(t) },
        { ...env, SHOP_TOKEN: 'fake-token-for-the-test' },
      );
      expect(code, `${args}\n${out.join('\n')}`).toBe(0);
      return out.join('\n');
    };
    await admin('init --name Ada --email ada@example.com');
    await admin(`store add --name shop --url ${shopUrl}`);
    await admin('credential add --store shop --name main --kind bearer --secret-env SHOP_TOKEN');
    await admin('workspace add --slug harbor --name Harbor --credential main');
    await admin('user add --name Bo --email bo@example.com');
    await admin('grant add --workspace harbor --user bo@example.com');
    const token = await admin(
      'token create --user bo@example.com --workspace harbor --name laptop --token-only',
    );
    const probe = createServer();
    const url = await listen(probe);
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const handle = await startServe(
      {
        ...env,
        SAB_PUBLIC_URL: url,
        SAB_LISTEN: new URL(url).host,
        SAB_OTEL: 'true',
        SAB_OTEL_ENDPOINT: collectorUrl,
        SAB_OTEL_INTERVAL_MS: '300000',
      },
      { logger: createLogger({ level: 'error', sink: () => undefined }) },
    );
    const client = new Client({ name: 'e2e', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/w/harbor/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token.trim()}` } },
      }),
    );
    await client.callTool({ name: 'search_products', arguments: { name: 'm' } });
    await client.close();
    expect(received.map((x) => x.path)).not.toContain('/v1/traces');
    await handle.close();
    const traces = received.find((x) => x.path === '/v1/traces')?.body ?? '';
    expect(traces).toContain('tools/call search_products');
    expect(traces).toContain('"stringValue":"serve"');
    for (const text of [token.trim(), 'harbor', 'example.com', 'fake-token', url])
      expect(received.map((x) => x.body).join('')).not.toContain(text);
  });
});
