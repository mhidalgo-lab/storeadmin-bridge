// SPDX-License-Identifier: Apache-2.0
// Self-monitoring on the Worker (ADR-0029), under workerd: off by default, what fits the plan, and never in the way.
import { describe, expect, it } from 'vitest';
import { parseWorkerEnv, WorkerConfigError } from '../src/env.ts';
import { PLANS, SUBREQUESTS } from '../src/plans.ts';
import { testEnv, type World, world } from './world.ts';

const ON = {
  SAB_OTEL: 'true',
  SAB_OTEL_ENDPOINT: 'https://collector.example.test',
  SAB_OTEL_HEADERS: 'x-api-key=otlp-SECRET',
};

function collector(answer: () => Promise<Response> = async () => new Response('{}')) {
  const sent: Array<{ path: string; body: string; key: string | null }> = [];
  return {
    sent,
    telemetryFetch: async (url: string, init: RequestInit) => {
      sent.push({
        path: new URL(url).pathname,
        body: String(init.body),
        key: new Headers(init.headers).get('x-api-key'),
      });
      return answer();
    },
  };
}

/** A search with the store already looked at; what it sent to the collector. */
async function search(over: Record<string, unknown>, c: ReturnType<typeof collector>) {
  const w: World = await world(over, { telemetryFetch: c.telemetryFetch });
  const token = await w.person();
  await w.call(token, 'whoami');
  await w.call(token, 'whoami');
  c.sent.length = 0;
  w.count.reset();
  const answer = await w.call(token, 'search_products', { name: 'SENTINEL' });
  return { w, answer };
}

describe('telemetry on the Worker', () => {
  it('is off without SAB_OTEL', async () => {
    const c = collector();
    await search({ SAB_OTEL_ENDPOINT: ON.SAB_OTEL_ENDPOINT }, c);
    expect(c.sent).toEqual([]);
  });

  it('sends one export for each signal of a call, with the header and without values', async () => {
    const c = collector();
    const { w } = await search(ON, c);
    expect(c.sent.map((x) => x.path).sort()).toEqual(['/v1/metrics', '/v1/traces']);
    expect(c.sent.every((x) => x.key === 'otlp-SECRET')).toBe(true);
    const bodies = c.sent.map((x) => x.body).join('');
    expect(bodies).toContain('tools/call search_products');
    expect(bodies).toContain('"stringValue":"worker"');
    for (const text of ['SENTINEL', 'harbor', 'example.com', 'otlp-SECRET'])
      expect(bodies).not.toContain(text);
    expect(w.logs.join('\n')).not.toContain('otlp-SECRET');
  });

  it('on Free sends only what has room, says so, and stays within 50', async () => {
    const c = collector(async () => new Response('no', { status: 500 }));
    const { w, answer } = await search({ ...ON, SAB_PLAN: 'free' }, c);
    expect(answer).not.toContain('"isError":true');
    expect(w.logs.join('\n')).toContain('logs not sent');
    expect(c.sent.length).toBeLessThanOrEqual(PLANS.free.spareSubrequests);
    expect(w.count.d1 + w.count.store + c.sent.length).toBeLessThanOrEqual(SUBREQUESTS.free);
  });

  it('refuses a bad setting without its value, and the interval of a process', async () => {
    for (const bad of [
      { SAB_OTEL: 'true' },
      { ...ON, SAB_OTEL_HEADERS: 'SENTINEL' },
      { ...ON, SAB_OTEL_INTERVAL_MS: '5000' },
    ]) {
      const env = await testEnv(bad);
      expect(() => parseWorkerEnv(env)).toThrow(WorkerConfigError);
      expect(() => parseWorkerEnv(env)).not.toThrow(/SENTINEL/);
    }
  });
});
