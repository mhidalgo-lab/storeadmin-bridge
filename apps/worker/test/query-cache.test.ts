// SPDX-License-Identifier: Apache-2.0
// The query cache on the Worker (ADR-0025): the Cache API tier and the calls a plan leaves for it.
import { createCacheUse, QueryCache, systemClock } from '@storeadmin-bridge/core';
import { describe, expect, it } from 'vitest';
import { CACHE_NAME, cacheApiTier } from '../src/cache.ts';
import { heaviestCall, optionalShares, PLANS, SUBREQUESTS, sharedCacheCalls } from '../src/plans.ts';
import { PUBLIC_URL, world } from './world.ts';

const key = { connection: 'c', operation: 'o', digest: 'a'.repeat(64) };
const policy = { ttlMs: 60_000 };

describe('the calls to the Cache API', () => {
  // `heaviestCall` counts the quota of a grant (ADR-0028); telemetry takes its exports first (ADR-0029).
  it('fit beside a call with a quota and the exports of telemetry, on each plan', () => {
    for (const plan of Object.values(PLANS))
      for (const signals of [[], ['logs'], ['traces', 'metrics'], ['traces', 'metrics', 'logs']] as const) {
        const { telemetrySignals } = optionalShares(plan, signals);
        const most = heaviestCall(plan.name, plan.maxCallBudget, plan.gate);
        const all = most + telemetrySignals.length + sharedCacheCalls(plan, signals);
        expect(all, `${plan.name} ${signals.join()}`).toBeLessThanOrEqual(SUBREQUESTS[plan.name]);
      }
  });

  it('are the spare ones that telemetry leaves, and none where that is less than a read and its store', () => {
    expect(sharedCacheCalls(PLANS.free)).toBe(2);
    expect(sharedCacheCalls(PLANS.free, ['logs'])).toBe(0);
    expect(sharedCacheCalls(PLANS.free, ['traces', 'metrics', 'logs'])).toBe(0);
    expect(sharedCacheCalls(PLANS.paid, ['traces', 'metrics', 'logs'])).toBe(20);
  });

  it('are not made by a Free Worker that sends telemetry, which says so', async () => {
    const telemetry = { SAB_OTEL: 'true', SAB_OTEL_ENDPOINT: 'https://collector.example.test' };
    const free = { SAB_CACHE: 'true', SAB_PLAN: 'free' };
    expect((await world(free)).runtime.deps.sharedCache?.maxCallsPerToolCall).toBe(2);
    const w = await world({ ...free, ...telemetry });
    expect(w.runtime.deps.sharedCache).toBeUndefined();
    expect(w.logs.join('\n')).toContain('no room for the Cache API');
    const paid = await world({ SAB_CACHE: 'true', SAB_PLAN: 'paid', ...telemetry });
    expect(paid.runtime.deps.sharedCache?.maxCallsPerToolCall).toBe(20);
  });
});

describe('the Cache API tier', () => {
  it('carries an answer from one isolate to another, out of the cache that serves visitors', async () => {
    const tier = cacheApiTier(PUBLIC_URL, 2);
    if (tier === undefined) throw new Error('no Cache API under workerd');
    await new QueryCache({ clock: systemClock, shared: tier }).set(
      key,
      '{"a":1}',
      policy,
      createCacheUse(),
      true,
    );
    const reader = new QueryCache({ clock: systemClock, shared: tier });
    expect((await reader.get(key, policy, createCacheUse(), true))?.json).toBe('{"a":1}');
    const url = `${PUBLIC_URL}/_sab/query-cache/${key.digest}`;
    const storage = (globalThis as unknown as { caches: { default: Cache; open(n: string): Promise<Cache> } })
      .caches;
    expect(await storage.default.match(url)).toBeUndefined();
    const kept = await (await storage.open(CACHE_NAME)).match(url);
    expect(kept?.headers.get('cache-control')).toBe('max-age=60');
  });

  it('is not made where a plan leaves no call', () => {
    expect(cacheApiTier(PUBLIC_URL, 0)).toBeUndefined();
  });

  it('is used by a Worker with SAB_CACHE, across isolates', async () => {
    const w = await world({ SAB_CACHE: 'true' });
    const token = await w.person();
    await w.call(token, 'list_categories');
    const other = await w.restart();
    other.count.reset();
    expect(await other.call(token, 'list_categories')).toContain('kept since');
    expect(other.count.store).toBeLessThanOrEqual(0);
  });
});
