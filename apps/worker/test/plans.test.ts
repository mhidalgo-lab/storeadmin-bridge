// SPDX-License-Identifier: Apache-2.0
// The D1 calls the plan presets are derived from, measured on the real hot path under workerd.
//
// !! MEASURED NUMBERS. When this test fails, a change made a tool call cost more (or less) calls to D1: put what it
// !! measured into `D1_COST` in src/plans.ts, and look at what the Free plan then allows.
import { sealCredential } from '@storeadmin-bridge/auth';
import { builtInRegistry, createUpstreamGate, type ToolContext } from '@storeadmin-bridge/core';
import { describe, expect, it } from 'vitest';
import { CLAIMS } from '../../../packages/core/test/harness/extension.ts';
import { storageWriteApprovals } from '../../../packages/http-app/src/writes.ts';
import { bootRuntime } from '../src/boot.ts';
import {
  D1_COST,
  derivedCallBudget,
  heaviestCall,
  optionalShares,
  PLANS,
  SUBREQUESTS,
  sharedCacheCalls,
} from '../src/plans.ts';
import bundled from './fixtures/code-extension.ts';
import { type World, world } from './world.ts';

/** A call in an isolate that has nothing in memory, on a store that was looked at before. */
async function cold(w: World, token: string, tool: string) {
  const fresh = await w.restart();
  fresh.count.reset();
  const answer = await fresh.call(token, tool);
  expect(answer).not.toContain('"isError":true');
  return { d1: fresh.count.d1, store: fresh.count.store };
}

async function measured(over: Record<string, unknown> = {}) {
  const w = await world(over);
  await w.addExtension(CLAIMS);
  const token = await w.person(['acme-warranty']);
  await w.call(token, 'whoami');
  return { w, token };
}

/** The credential of the workspace becomes an admin user, which has to sign in. */
async function useAdmin(w: World): Promise<void> {
  const { storage, keyring } = w.runtime.deps;
  const [credential] = (await storage.credentials.list()).items;
  const [store] = (await storage.stores.list()).items;
  if (credential === undefined || store === undefined) throw new Error('not set up');
  const binding = { id: credential.id, storeId: store.id, storeUrl: store.url, username: 'admin' };
  const next = await sealCredential(keyring, binding, { kind: 'admin', password: 'invented-password' });
  // The kind cannot be changed by the storage's own methods: a test writes the row.
  await w.env.DB?.prepare(
    "UPDATE credentials SET auth_kind = 'admin', username = 'admin', sealed = ?, hint = ?, revision = revision + 1",
  )
    .bind(JSON.stringify(next.sealed), next.hint)
    .run();
}

describe('what one invocation costs in calls to D1', () => {
  it('matches the constants of the presets: the start, a tool call, each request to the store', async () => {
    const { w, token } = await measured();
    const none = await cold(w, token, 'whoami');
    const one = await cold(w, token, 'acme_warranty_list_tags');
    const some = await cold(w, token, 'search_orders');
    expect(none.store).toBe(0);
    expect(one.store).toBe(1);
    expect(some.store).toBeGreaterThan(0);
    expect({
      // With nothing of code in the build: the query for what is recorded is not made.
      perStart: (await w.restart()).started + 1,
      perCall: none.d1,
      perStoreRequest: one.d1 - none.d1,
    }).toEqual({
      perStart: D1_COST.perStart,
      perCall: D1_COST.perCall,
      perStoreRequest: D1_COST.perStoreRequest,
    });
    expect(some.d1).toBeLessThanOrEqual(none.d1 + some.store * D1_COST.perStoreRequest);
  });

  it('matches the constant for a start with eight code extensions, and stays in the Free limit', async () => {
    const codeModules = Array.from({ length: 8 }, (_, i) => ({
      name: `acme-${i}`,
      module: { default: { ...bundled, id: `acme-${i}` } },
    }));
    const over = {
      SAB_PLAN: 'free',
      SAB_CACHE: 'true',
      SAB_OTEL: 'true',
      SAB_OTEL_ENDPOINT: 'https://telemetry.example.com',
    };
    const first = await world(over, { codeModules, telemetryFetch: async () => new Response('') });
    const again = await first.restart();
    expect(again.started).toBe(D1_COST.perStart);
    expect((await again.runtime.deps.storage.extensions.list()).items).toHaveLength(8);

    const [workspace] = (await again.runtime.deps.storage.workspaces.list()).items;
    await again.runtime.deps.storage.workspaces.update(workspace?.id ?? '', {
      quotas: { callsPerDay: 1000, upstreamPerDay: 1000 },
    });
    const token = await again.person();
    const fresh = await again.restart();
    fresh.count.reset();
    await fresh.call(token, 'search_orders');
    const { spareSubrequests } = PLANS.free;
    expect(fresh.started + fresh.count.d1 + fresh.count.store + spareSubrequests).toBeLessThanOrEqual(
      SUBREQUESTS.free,
    );
    expect(
      heaviestCall('free', PLANS.free.callBudget, PLANS.free.gate) + spareSubrequests,
    ).toBeLessThanOrEqual(SUBREQUESTS.free);
  });

  it('keeps a first start of a new declaration in the Free limit with the shared cache on', async () => {
    const w = await world({ SAB_PLAN: 'free', SAB_CACHE: 'true' });
    const codeModules = [{ name: 'acme-bundled', module: { default: bundled } }];
    const start = async () => {
      let calls = 0;
      const runtime = await bootRuntime(w.env, {
        codeModules,
        onUsage: (u) => {
          calls += u.calls;
        },
      });
      return { calls, cache: runtime.deps.sharedCache };
    };
    const first = await start();
    const again = await start();
    expect(again.calls).toBe(D1_COST.perStart);
    expect(first.calls - again.calls).toBe(D1_COST.perNewDeclaration);
    expect(first.cache).toBeUndefined();
    expect(again.cache).toBeDefined();
    const { callBudget, gate } = PLANS.free;
    for (const [extra, cache] of [
      [D1_COST.perNewDeclaration, sharedCacheCalls(PLANS.free, [], D1_COST.perNewDeclaration)],
      [0, sharedCacheCalls(PLANS.free)],
    ] as const)
      expect(heaviestCall('free', callBudget, gate) + extra + cache).toBeLessThanOrEqual(SUBREQUESTS.free);
  });

  it('matches the constant for a call on a grant with a quota', async () => {
    const { w, token } = await measured();
    const plain = [await cold(w, token, 'whoami'), await cold(w, token, 'acme_warranty_list_tags')];
    const [workspace] = (await w.runtime.deps.storage.workspaces.list()).items;
    await w.runtime.deps.storage.workspaces.update(workspace?.id ?? '', {
      quotas: { callsPerDay: 1000, upstreamPerDay: 1000 },
    });
    const counted = [await cold(w, token, 'whoami'), await cold(w, token, 'acme_warranty_list_tags')];
    // Nothing to settle, and as much as one request less than declared: the audit row's batch either way.
    expect(counted.map((c, i) => c.d1 - (plain[i]?.d1 ?? 0))).toEqual([D1_COST.perQuota, D1_COST.perQuota]);
    // The same when the call fails before it made what it declared.
    const fresh = await w.restart();
    fresh.count.reset();
    await fresh.call(token, 'get_product', { sku: 'NOPE' });
    expect(fresh.count.d1 - fresh.count.store * D1_COST.perStoreRequest).toBeLessThanOrEqual(
      D1_COST.perCall + D1_COST.perQuota,
    );
  });

  it('matches the constant for a slot that was not free', async () => {
    const { w, token } = await measured();
    const { storage, clock } = w.runtime.deps;
    const pass = async (busy: boolean): Promise<number> => {
      const slot = { slots: [{ key: 'cc:x', max: 1 }], ttlMs: 60_000, pauseKey: 'bo:x', waitKey: 'cw:x' };
      const held = busy
        ? await storage.limits.take({ ...slot, ticketTtlMs: 60_000 }, clock.now())
        : undefined;
      const ids = held?.taken === true ? held.leaseIds : [];
      const gate = createUpstreamGate(
        storage.limits,
        {
          concurrency: 1,
          // The wait is when the other request ends, which is not a call of this one.
          sleep: async () => {
            await storage.limits.release(ids);
            w.count.d1 -= 1;
          },
        },
        clock,
      );
      w.count.reset();
      await (await gate.enter('x', `u:${token.slice(-4)}`))();
      return w.count.d1;
    };
    const free = await pass(false);
    expect((await pass(true)) - free).toBe(D1_COST.perRefusal);
  });

  it('matches the constant for a store that asks to wait', async () => {
    const { w } = await measured();
    const { storage, clock } = w.runtime.deps;
    const gate = createUpstreamGate(storage.limits, { concurrency: 1 }, clock);
    w.count.reset();
    await (await gate.enter('x'))(1_000);
    expect(w.count.d1).toBe(D1_COST.perStoreRequest);
    expect(await storage.limits.backoffUntil('bo:x', clock.now())).toBeDefined();
  });

  it('matches the constant for the sign-in of an admin user', async () => {
    const { w, token } = await measured();
    const oauth = await cold(w, token, 'acme_warranty_list_tags');
    await useAdmin(w);
    // A new revision has no look yet: this one looks, so that the next does not.
    await cold(w, token, 'whoami');
    const admin = await cold(w, token, 'acme_warranty_list_tags');
    expect(admin.store - oauth.store).toBe(1);
    expect(admin.d1 - oauth.d1).toBe(D1_COST.perSignIn);
  });

  it('matches the constant for what a write adds', async () => {
    const { w } = await measured();
    const { storage, clock, random, config } = w.runtime.deps;
    const [workspace] = (await storage.workspaces.list()).items;
    const [grant] = (await storage.grants.list()).items;
    const [token] = (await storage.tokens.list()).items;
    if (workspace === undefined || grant === undefined || token === undefined) throw new Error('not set up');
    await storage.workspaces.update(workspace.id, { writes: true, writeApproval: 'client' });
    await storage.grants.update(grant.id, { writes: true });
    await w.env.DB?.prepare('UPDATE tokens SET writes = 1').run();
    const approvals = () =>
      storageWriteApprovals({
        storage,
        config,
        clock,
        random,
        caller: {
          userId: token.userId,
          tokenId: token.id,
          workspaceId: workspace.id,
          grantId: grant.id,
        },
        policy: 'client',
        experimental: false,
        source: () => ({ pack: 'orders' }),
        page: true,
      });
    const ctx = { requestId: 'r' } as ToolContext;
    const proposal = {
      tool: 'x',
      connection: 'harbor',
      operation: 'x',
      fingerprint: 'f',
      summary: 's',
      changes: [],
      confirmations: [],
      notes: [],
      targets: [],
    };
    const { id } = await approvals().propose(proposal, ctx);
    // The dearest call: the person answers in the client, and the change is sent in the same call.
    const second = approvals();
    w.count.reset();
    await second.get(id);
    expect(await second.decide(id, 'approve', ctx)).toBe('ok');
    await second.get(id);
    expect(await second.claim(id, 'f', ctx)).toBe('claimed');
    await second.finish(id, 'ok', null, ctx);
    expect(w.count.d1).toBe(D1_COST.perWrite);
  });

  it('leaves room on Free for a write of a few requests', () => {
    expect(PLANS.free.writeToolCost).toBeGreaterThanOrEqual(5);
    expect(
      heaviestCall('free', PLANS.free.writeToolCost, PLANS.free.gate) + D1_COST.perWrite,
    ).toBeLessThanOrEqual(SUBREQUESTS.free);
  });

  it('keeps the first call of an admin user on the Free plan within 50', async () => {
    const w = await world({ SAB_PLAN: 'free' });
    await useAdmin(w);
    const token = await w.person();
    w.count.reset();
    expect(await w.call(token, 'search_orders')).not.toContain('"isError":true');
    expect(w.started + w.count.d1 + w.count.store).toBeLessThanOrEqual(
      heaviestCall('free', PLANS.free.callBudget, PLANS.free.gate),
    );
  });

  it('looks at the store on Free with the list of tools, never beside a call', async () => {
    const w = await world({ SAB_PLAN: 'free' });
    const token = await w.person();
    w.count.reset();
    // Not whoami: a tool that uses the store has another place where a look could begin.
    expect(await w.call(token, 'search_products')).not.toContain('"isError":true');
    expect(w.count.store).toBe(1);
    w.count.reset();
    await w.list(token);
    expect(w.count.store).toBe(3);
    expect(w.started + w.count.d1 + w.count.store).toBeLessThanOrEqual(
      heaviestCall('free', 0, PLANS.free.gate),
    );
  });

  it('has room for the sign-in of an admin user in the dearest tool', async () => {
    const w = await world({ SAB_PLAN: 'free' });
    await useAdmin(w);
    const token = await w.person();
    w.count.reset();
    const answer = await w.call(token, 'get_stock', { sku: 'MUG-1' });
    expect(answer).not.toContain('SAB_BUDGET_EXHAUSTED');
    expect(answer).not.toContain('"isError":true');
    expect(w.started + w.count.d1 + w.count.store).toBeLessThanOrEqual(
      heaviestCall('free', PLANS.free.callBudget, PLANS.free.gate),
    );
  });

  it('offers every built-in tool on Free', () => {
    const costs = builtInRegistry()
      .list()
      .map((t) => t.cost);
    expect(Math.max(...costs)).toBeLessThanOrEqual(PLANS.free.callBudget);
  });

  it('keeps what every call and write may reach on Free, quotas included', () => {
    expect(PLANS.free.callBudget).toBe(8);
    expect(PLANS.free.writeToolCost).toBe(6);
  });

  it('leaves spare subrequests for what may be left out, telemetry first', () => {
    expect(PLANS.free.spareSubrequests).toBe(2);
    expect(optionalShares(PLANS.free, ['logs', 'metrics', 'traces'])).toEqual({
      telemetrySignals: ['traces', 'metrics'],
      left: 0,
    });
    expect(optionalShares(PLANS.free, ['logs'])).toEqual({ telemetrySignals: ['logs'], left: 1 });
    expect(optionalShares(PLANS.free)).toEqual({ telemetrySignals: [], left: 2 });
    expect(optionalShares(PLANS.paid, ['logs', 'metrics', 'traces']).telemetrySignals).toHaveLength(3);
    expect(PLANS.paid.spareSubrequests).toBeGreaterThan(100);
  });

  it('keeps the heaviest invocation of each plan within its limit', () => {
    for (const plan of Object.values(PLANS)) {
      expect(heaviestCall(plan.name, plan.maxCallBudget, plan.gate), plan.name).toBeLessThanOrEqual(
        SUBREQUESTS[plan.name],
      );
    }
    expect(PLANS.free.callBudget).toBe(derivedCallBudget('free', PLANS.free.gate));
    expect(PLANS.paid.maxCallBudget).toBe(100);
    // D1 itself takes no more than 1,000 queries from one invocation of the Paid plan.
    expect(heaviestCall('paid', 100, PLANS.paid.gate)).toBeLessThanOrEqual(1_000);
  });
});
