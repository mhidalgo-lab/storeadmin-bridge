// SPDX-License-Identifier: Apache-2.0
// Self-monitoring (ADR-0029): off means no record; nothing but the allow-list leaves; a collector that fails, stalls
// or cannot keep up never changes a tool result.
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BUILT_IN_PACKS,
  buildMcpServer,
  createLogger,
  createOtlpExporter,
  defineTool,
  ErrorCode,
  type FetchLike,
  newTelemetryTally,
  type OtlpExporter,
  parseTelemetrySettings,
  SabError,
  type TelemetryObserver,
  type ToolContext,
  type ToolDefinition,
  type ToolRecord,
  VERSION,
  webCryptoRandom,
} from '../src/index.ts';
import { BATCH_ITEMS, MAX_EXPORT_BYTES, MAX_QUEUED_SPANS, MAX_SERIES } from '../src/telemetry/exporter.ts';
import { whoami } from '../src/tools/whoami.ts';
import { CALLS } from './harness/calls.ts';
import { testContext } from './harness/index.ts';
import { connectShop, shopData } from './harness/shop.ts';

const HEADER_SECRET = 'sab-test-otlp-header';
const ENV = {
  SAB_OTEL: 'true',
  SAB_OTEL_ENDPOINT: 'https://collector.example.test/otlp/',
  SAB_OTEL_HEADERS: `x-api-key=${HEADER_SECRET}`,
};

interface Export {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  // biome-ignore lint/suspicious/noExplicitAny: OTLP/JSON, shaped by each test
  readonly json: any;
  readonly redirect: string | undefined;
}

function collector(answer: (n: number) => Promise<Response> | Response = () => new Response('{}')) {
  const exports: Export[] = [];
  const fetch: FetchLike = async (url, init) => {
    const body = String(init.body);
    exports.push({
      url,
      headers: init.headers as Record<string, string>,
      body,
      json: JSON.parse(body),
      redirect: init.redirect,
    });
    return answer(exports.length);
  };
  return { exports, fetch };
}

function exporterFor(
  fetch: FetchLike,
  overrides: { env?: Record<string, string>; temporality?: 'delta' | 'cumulative' } = {},
): OtlpExporter {
  const settings = parseTelemetrySettings({ ...ENV, ...overrides.env });
  if (settings === undefined) throw new Error('telemetry is off');
  return createOtlpExporter({
    settings,
    fetch,
    clock: { now: () => Date.now() },
    random: webCryptoRandom,
    host: 'stdio',
    temporality: overrides.temporality ?? 'cumulative',
  });
}

async function server(telemetry: TelemetryObserver | undefined, tools: readonly ToolDefinition[] = [whoami]) {
  const contexts: ToolContext[] = [];
  const mcp = buildMcpServer({
    tools,
    contextFor: () => {
      const ctx = testContext();
      contexts.push(ctx);
      return ctx;
    },
    ...(telemetry === undefined ? {} : { telemetry }),
  });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await mcp.connect(s);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(c);
  return {
    contexts,
    call: async (name: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ text?: string }>;
      },
  };
}

const spansOf = (exports: Export[]) =>
  exports
    .filter((e) => e.url.endsWith('/v1/traces'))
    .flatMap((e) => e.json.resourceSpans[0].scopeSpans[0].spans);
const metricsOf = (exports: Export[]) =>
  exports
    .filter((e) => e.url.endsWith('/v1/metrics'))
    .flatMap((e) => e.json.resourceMetrics[0].scopeMetrics[0].metrics);
const logsOf = (exports: Export[]) =>
  exports
    .filter((e) => e.url.endsWith('/v1/logs'))
    .flatMap((e) => e.json.resourceLogs[0].scopeLogs[0].logRecords);
const attributesOf = (item: { attributes: Array<{ key: string; value: Record<string, unknown> }> }) =>
  Object.fromEntries(item.attributes.map((a) => [a.key, Object.values(a.value)[0]]));

describe('telemetry settings', () => {
  it('is off unless SAB_OTEL is true, and standard OTEL_* variables never switch it on', () => {
    expect(parseTelemetrySettings({})).toBeUndefined();
    expect(parseTelemetrySettings({ SAB_OTEL: 'false', SAB_OTEL_ENDPOINT: 'nonsense' })).toBeUndefined();
    expect(parseTelemetrySettings({ SAB_OTEL_ENDPOINT: 'https://collector.example.test' })).toBeUndefined();
    expect(
      parseTelemetrySettings({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example.test',
        OTEL_EXPORTER_OTLP_HEADERS: 'authorization=x',
      }),
    ).toBeUndefined();
  });

  it('has defaults, trims the endpoint and keeps header values as secrets', () => {
    const s = parseTelemetrySettings({
      ...ENV,
      SAB_OTEL_HEADERS: 'authorization=Bearer%20abc, x-team=a%2Cb',
    });
    expect(s).toMatchObject({
      endpoint: 'https://collector.example.test/otlp',
      signals: ['traces', 'metrics', 'logs'],
      timeoutMs: 5000,
      intervalMs: 10_000,
      serviceName: 'storeadmin-bridge',
    });
    expect(s?.headers.map(([n, v]) => [n, v.reveal()])).toEqual([
      ['authorization', 'Bearer abc'],
      ['x-team', 'a,b'],
    ]);
    expect(JSON.stringify(s)).not.toContain('abc');
  });

  it('accepts plain http only on loopback', () => {
    for (const endpoint of ['http://127.0.0.1:4318', 'http://localhost:4318', 'http://[::1]:4318'])
      expect(parseTelemetrySettings({ ...ENV, SAB_OTEL_ENDPOINT: endpoint })?.endpoint).toBe(endpoint);
  });

  it('refuses unsafe or unusable settings without echoing them', () => {
    const bad: Array<Record<string, string>> = [
      { SAB_OTEL: 'maybe' },
      { SAB_OTEL_ENDPOINT: '' },
      { SAB_OTEL_ENDPOINT: 'SENTINEL' },
      { SAB_OTEL_ENDPOINT: 'http://SENTINEL.example.test' },
      { SAB_OTEL_ENDPOINT: 'http://127.0.0.1.SENTINEL.example.test' },
      { SAB_OTEL_ENDPOINT: 'https://user:SENTINEL@collector.example.test' },
      { SAB_OTEL_ENDPOINT: 'https://collector.example.test?key=SENTINEL' },
      { SAB_OTEL_HEADERS: 'SENTINEL' },
      { SAB_OTEL_HEADERS: 'host=SENTINEL' },
      { SAB_OTEL_HEADERS: 'x=SENTINEL%0d%0a' },
      { SAB_OTEL_SIGNALS: 'traces,SENTINEL' },
      { SAB_OTEL_TIMEOUT_MS: '60000' },
      { SAB_OTEL_INTERVAL_MS: '1' },
      { SAB_OTEL_SERVICE_NAME: 'SENTINEL value' },
    ];
    for (const env of bad) {
      let message = '';
      try {
        parseTelemetrySettings({ ...ENV, ...env });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, JSON.stringify(env)).toMatch(/^SAB_OTEL/);
      expect(message).not.toContain('SENTINEL');
    }
  });
});

describe('what is exported', () => {
  it('sends one server span per call with a client span per request, metrics and no log on success', async () => {
    const c = collector();
    const exporter = exporterFor(c.fetch);
    const shop = await connectShop({ telemetry: exporter.observer });
    const r = await shop.call('search_products', { name: 'm' });
    await exporter.flush();
    expect(c.exports.map((e) => e.url).sort()).toEqual([
      'https://collector.example.test/otlp/v1/metrics',
      'https://collector.example.test/otlp/v1/traces',
    ]);
    expect(c.exports[0]?.headers).toMatchObject({
      'x-api-key': HEADER_SECRET,
      'Content-Type': 'application/json',
    });
    expect(c.exports[0]?.redirect).toBe('manual');
    const [tool, ...upstream] = spansOf(c.exports);
    expect(tool).toMatchObject({ name: 'tools/call search_products', kind: 2, status: {} });
    expect(tool.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(attributesOf(tool)).toMatchObject({
      'mcp.method.name': 'tools/call',
      'gen_ai.tool.name': 'search_products',
      'storeadmin_bridge.tool.pack': 'catalog',
      'storeadmin_bridge.outcome': 'ok',
      'storeadmin_bridge.budget.used': String(r.requests.length),
    });
    expect(upstream).toHaveLength(r.requests.length);
    expect(upstream[0]).toMatchObject({ kind: 3, parentSpanId: tool.spanId, traceId: tool.traceId });
    expect(attributesOf(upstream[0])).toEqual({
      'storeadmin_bridge.request.kind': 'rest',
      'http.request.method': 'GET',
      'storeadmin_bridge.http.status_class': '2xx',
    });
    expect(metricsOf(c.exports).map((m) => m.name)).toEqual([
      'mcp.server.operation.duration',
      'storeadmin_bridge.upstream.request.duration',
      'storeadmin_bridge.budget.utilization',
      'storeadmin_bridge.telemetry.dropped',
    ]);
    const resource = attributesOf(
      c.exports.find((e) => e.url.endsWith('/v1/traces'))?.json.resourceSpans[0].resource,
    );
    expect(resource).toMatchObject({
      'service.name': 'storeadmin-bridge',
      'service.version': VERSION,
      'storeadmin_bridge.host': 'stdio',
    });
  });

  it('names a tool of an extension and its pack only `extension`', async () => {
    const c = collector();
    const exporter = exporterFor(c.fetch);
    const installed = defineTool({
      name: 'acme_secretproject_get',
      title: 'Get',
      description: 'A tool an owner installed.',
      kind: 'read',
      pack: 'secretproject',
      storeScope: 'global',
      cost: 0,
      inputSchema: z.object({}),
      handler: async () => {
        throw new SabError(ErrorCode.NotFound, 'nothing');
      },
    });
    const s = await server(exporter.observer, [installed]);
    await s.call(installed.name);
    await exporter.flush();
    expect(attributesOf(spansOf(c.exports)[0])).toMatchObject({
      'gen_ai.tool.name': 'extension',
      'storeadmin_bridge.tool.pack': 'extension',
    });
    for (const e of c.exports) expect(e.body).not.toContain('secretproject');
    // The exporter checks again, whoever reports to it.
    exporter.observer.toolCall({
      tool: 'secretproject',
      pack: 'secretproject',
      outcome: 'ok',
      errorCode: 'secretproject',
      startedAt: 0,
      endedAt: 1,
      budgetUsed: 1,
      budgetLimit: 2,
      upstream: [{ kind: 'secretproject' as never, method: 'secretproject', startedAt: 0, endedAt: 1 }],
    });
    await exporter.flush();
    for (const e of c.exports) expect(e.body).not.toContain('secretproject');
  });

  it('cumulative metrics keep counting; delta metrics start again and send nothing when idle', async () => {
    for (const temporality of ['cumulative', 'delta'] as const) {
      const c = collector();
      const exporter = exporterFor(c.fetch, { env: { SAB_OTEL_SIGNALS: 'metrics' }, temporality });
      const s = await server(exporter.observer);
      await s.call('whoami');
      await exporter.flush();
      await s.call('whoami');
      await exporter.flush();
      await exporter.flush();
      const counts = metricsOf(c.exports)
        .filter((m) => m.name === 'mcp.server.operation.duration')
        .map((m) => [m.histogram.aggregationTemporality, m.histogram.dataPoints[0].count]);
      expect(counts).toEqual(
        temporality === 'delta'
          ? [
              [1, '1'],
              [1, '1'],
            ]
          : [
              [2, '1'],
              [2, '2'],
              [2, '2'],
            ],
      );
    }
  });
});

describe('nothing sensitive leaves (every read tool, hostile store)', () => {
  const KEYS = new Set([
    'service.name',
    'service.version',
    'service.instance.id',
    'storeadmin_bridge.host',
    'mcp.method.name',
    'gen_ai.tool.name',
    'gen_ai.operation.name',
    'storeadmin_bridge.tool.pack',
    'storeadmin_bridge.outcome',
    'storeadmin_bridge.request.kind',
    'storeadmin_bridge.http.status_class',
    'storeadmin_bridge.budget.used',
    'storeadmin_bridge.budget.limit',
    'storeadmin_bridge.upstream.requests',
    'storeadmin_bridge.error.fault',
    'http.request.method',
    'error.type',
  ]);
  const OURS = new Set([
    ...BUILT_IN_PACKS.flatMap((p) => p.tools.map((t) => t.name)),
    ...BUILT_IN_PACKS.map((p) => p.id),
  ]);
  const VALUES: RegExp[] = [
    /^tools\/call$|^execute_tool$|^storeadmin-bridge$|^(stdio|serve|worker)$/,
    /^(ok|error|input_required|none|[1-5]xx|GET|PUT|POST|caller|upstream|server)$/,
    /^(rest|graphql|schema|version|write|sign-in)$/,
    /^SAB_[A-Z_]+$|^[0-9a-f]{32}$|^\d+$|^\d+\.\d+\.\d+$/,
  ];

  /** Every attribute of an export is a key of the list with a name of ours or a value of a fixed shape. */
  function checkAllowList(exports: Export[]): void {
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node !== null && typeof node === 'object') {
        const o = node as Record<string, unknown>;
        if (typeof o['key'] === 'string') {
          expect(KEYS, o['key']).toContain(o['key']);
          const value = String(Object.values(o['value'] as object)[0]);
          expect(OURS.has(value) || VALUES.some((re) => re.test(value)), `${o['key']}=${value}`).toBe(true);
          return;
        }
        Object.values(o).forEach(walk);
      }
    };
    for (const e of exports) walk(e.json);
  }

  it('sends no argument, no data of the store and no address', async () => {
    const c = collector();
    const exporter = exporterFor(c.fetch);
    const shop = await connectShop({
      shop: shopData(() => 'CANARY-7311'),
      connection: { customerData: true },
      telemetry: exporter.observer,
    });
    for (const [tool, args] of CALLS) await shop.call(tool, args);
    // Refusals: values that must not travel with the error.
    await shop.call('get_order', { order_id: 987654321, store_view: 'SENTINEL' });
    await shop.call('get_product', { sku: 'SENTINEL', SENTINEL: 'SENTINEL' });
    await shop.call('get_attribute', { code: 'SENTINEL' });
    await exporter.flush();
    expect(c.exports.length).toBeGreaterThan(0);
    expect(logsOf(c.exports).length).toBeGreaterThanOrEqual(2);
    expect(spansOf(c.exports).filter((s) => s.kind === 2)).toHaveLength(CALLS.length + 3);
    // Without the times: their digits are ours, and long enough to hold any number by chance.
    for (const e of c.exports)
      for (const text of [
        'CANARY',
        'SENTINEL',
        'MUG-1',
        '"000000002',
        '987654321',
        'color',
        '@',
        'example.com',
      ])
        expect(e.body.replace(/UnixNano":"\d+"/g, ''), text).not.toContain(text);
    expect(c.exports.map((e) => e.body).join('')).not.toContain(HEADER_SECRET);
    checkAllowList(c.exports);
  });
});

describe('a collector that misbehaves changes nothing', () => {
  const run = async (telemetry: TelemetryObserver | undefined) => {
    const shop = await connectShop(telemetry === undefined ? {} : { telemetry });
    const out = [];
    for (const [tool, args] of [
      ['search_products', { name: 'm' }],
      ['get_product', { sku: 'NOPE' }],
    ] as const) {
      const r = await shop.call(tool, args);
      // Envelope ids and request ids are random.
      out.push([r.isError, r.text.replace(/[0-9a-f]{16}/g, 'X')]);
    }
    return out;
  };

  const broken: Array<[string, FetchLike]> = [
    ['throws', () => Promise.reject(new Error(`no route to ${HEADER_SECRET}`))],
    ['answers 500', async () => new Response('boom', { status: 500 })],
    [
      'redirects',
      async () => new Response(null, { status: 302, headers: { location: 'https://x.example.test' } }),
    ],
    [
      'never answers',
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    ],
  ];
  for (const [what, fetch] of broken) {
    it(`when it ${what}`, async () => {
      const exporter = exporterFor(fetch, { env: { SAB_OTEL_TIMEOUT_MS: '100' } });
      const results = await run(exporter.observer);
      expect(results).toEqual(await run(undefined));
      await expect(exporter.flush()).resolves.toBeUndefined();
    });
  }

  it('does not delay a tool call, and drops what it could not send', async () => {
    let release: () => void = () => undefined;
    const c = collector((n) =>
      n === 1
        ? new Promise((resolve) => (release = () => resolve(new Response('no', { status: 503 }))))
        : new Response('{}'),
    );
    const exporter = exporterFor(c.fetch, { env: { SAB_OTEL_SIGNALS: 'traces' } });
    const s = await server(exporter.observer);
    await s.call('whoami');
    const first = exporter.flush();
    await s.call('whoami'); // returns while the export hangs
    expect(exporter.flush()).toBe(first); // one export at a time
    release();
    await first;
    await exporter.flush();
    expect(c.exports).toHaveLength(2);
    expect(spansOf([c.exports[1] as Export])).toHaveLength(1); // not the lost one again
  });

  it('exports the dropped count as zero from the start when cumulative, and nothing idle when delta', async () => {
    for (const temporality of ['cumulative', 'delta'] as const) {
      const c = collector();
      await exporterFor(c.fetch, { temporality }).flush();
      expect(metricsOf(c.exports).map((m) => [m.name, m.sum.dataPoints[0].asInt])).toEqual(
        temporality === 'delta' ? [] : [['storeadmin_bridge.telemetry.dropped', '0']],
      );
    }
  });

  it('warns once per failing streak of each signal, without the address or the header', async () => {
    const warnings: string[] = [];
    const settings = parseTelemetrySettings({ ...ENV, SAB_OTEL_SIGNALS: 'traces,metrics' });
    if (settings === undefined) throw new Error('off');
    const exporter = createOtlpExporter({
      settings,
      // Traces are refused, metrics are taken.
      fetch: async (url) => new Response('{}', { status: url.endsWith('/v1/traces') ? 500 : 200 }),
      clock: { now: () => 0 },
      random: webCryptoRandom,
      host: 'serve',
      temporality: 'cumulative',
      logger: createLogger({ level: 'warn', sink: (line) => void warnings.push(line) }),
    });
    const s = await server(exporter.observer);
    for (let i = 0; i < 3; i++) {
      await s.call('whoami');
      await exporter.flush();
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain('collector.example');
    expect(warnings[0]).not.toContain(HEADER_SECRET);
  });

  const record: ToolRecord = {
    tool: 'whoami',
    pack: 'core',
    outcome: 'ok',
    errorCode: null,
    startedAt: 0,
    endedAt: 1,
    budgetUsed: 0,
    budgetLimit: 20,
    upstream: [],
  };

  it('splits the metrics so that every request fits the size limit', async () => {
    const c = collector();
    const tally = newTelemetryTally();
    const settings = parseTelemetrySettings({ ...ENV, SAB_OTEL_SIGNALS: 'metrics' });
    if (settings === undefined) throw new Error('off');
    const exporter = createOtlpExporter({
      settings,
      fetch: c.fetch,
      clock: { now: () => Date.now() },
      random: webCryptoRandom,
      host: 'serve',
      temporality: 'cumulative',
      tally,
    });
    // Every built-in tool, every outcome, large numbers: many series.
    const tools = BUILT_IN_PACKS.flatMap((p) => p.tools.map((t) => [t.name, p.id] as const));
    for (const [tool, pack] of tools)
      for (const errorCode of Object.values(ErrorCode))
        exporter.observer.toolCall({
          ...record,
          tool,
          pack,
          outcome: 'error',
          errorCode,
          endedAt: 987_654_321_012,
          budgetUsed: 1,
        });
    await exporter.flush();
    // The cap on series was reached, and what it cut was counted.
    expect(tally.dropped).toBeGreaterThan(0);
    expect(metricsOf(c.exports).flatMap((m) => m.histogram?.dataPoints ?? [])).toHaveLength(MAX_SERIES);
    for (const e of c.exports)
      expect(new TextEncoder().encode(e.body).byteLength).toBeLessThanOrEqual(MAX_EXPORT_BYTES);
    expect(c.exports.length).toBeGreaterThanOrEqual(MAX_SERIES / BATCH_ITEMS);
  });

  it('bounds its queues and each request, and counts the overflow', async () => {
    const tally = newTelemetryTally();
    const c = collector();
    const settings = parseTelemetrySettings({ ...ENV, SAB_OTEL_SIGNALS: 'traces' });
    if (settings === undefined) throw new Error('off');
    let ready = 0;
    const exporter = createOtlpExporter({
      settings,
      fetch: c.fetch,
      clock: { now: () => 0 },
      random: webCryptoRandom,
      host: 'serve',
      temporality: 'cumulative',
      tally,
      onBatchReady: () => ready++,
    });
    for (let i = 0; i < MAX_QUEUED_SPANS + 50; i++) exporter.observer.toolCall(record);
    expect(tally.dropped).toBe(50);
    expect(ready).toBeGreaterThan(0);
    await exporter.flush();
    expect(c.exports).toHaveLength(MAX_QUEUED_SPANS / BATCH_ITEMS);
    expect(spansOf(c.exports)).toHaveLength(MAX_QUEUED_SPANS);
  });
});

describe('off', () => {
  it('records nothing: no recorder on the context', async () => {
    const s = await server(undefined);
    await s.call('whoami');
    expect(s.contexts.at(-1)?.telemetry).toBeUndefined();
  });
});
