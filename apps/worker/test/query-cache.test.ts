// SPDX-License-Identifier: Apache-2.0
// The query cache on the Worker (ADR-0025): the Cache API tier and the calls a plan leaves for it.
import { createCacheUse, QueryCache, systemClock } from '@storeadmin-bridge/core';
import { describe, expect, it } from 'vitest';
import { CACHE_NAME, cacheApiTier } from '../src/cache.ts';
import { heaviestCall, PLANS, SUBREQUESTS, sharedCacheCalls } from '../src/plans.ts';
import { PUBLIC_URL, world } from './world.ts';

const key = { connection: 'c', operation: 'o', digest: 'a'.repeat(64) };
const policy = { ttlMs: 60_000 };

describe('the calls to the Cache API', () => {
  it('fit beside the heaviest invocation of each plan', () => {
    for (const plan of Object.values(PLANS)) {
      const calls = sharedCacheCalls(plan);
      expect(heaviestCall(plan.name, plan.maxCallBudget, plan.gate) + calls, plan.name).toBeLessThan(
        SUBREQUESTS[plan.name],
      );
    }
    expect([sharedCacheCalls(PLANS.free), sharedCacheCalls(PLANS.paid)]).toEqual([2, 20]);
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
