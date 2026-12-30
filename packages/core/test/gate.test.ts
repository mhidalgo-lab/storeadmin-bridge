// SPDX-License-Identifier: Apache-2.0
// The shared limits of a credential, and what sessions of one share (ADR-0016).
import { describe, expect, it } from 'vitest';
import {
  type Clock,
  type Connection,
  createStores,
  createUpstreamGate,
  defineOperation,
  type GatePolicy,
  type GateStore,
  isSabError,
  LimiterPool,
  memoryGateStore,
  runOperation,
  Secret,
  SignInState,
  systemClock,
  type ToolContext,
  type UpstreamGate,
} from '../src/index.ts';
import { fakeStore, type Handler } from './harness/fake-store.ts';
import { testContext } from './harness/index.ts';

const orders = defineOperation('orders.search', { rest: 'GET /V1/orders', search: {} });

function world() {
  let t = 1_000_000;
  const clock: Clock = { now: () => t };
  const sleep = async (ms: number) => {
    t += ms;
  };
  const store = memoryGateStore();
  const gate = (policy: GatePolicy = {}) => createUpstreamGate(store, { sleep, ...policy }, clock);
  return { clock, store, gate };
}
const refused = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  return isSabError(e) ? { code: e.code, limit: e.details?.['limit'] } : e;
};

describe('the shared gate', () => {
  it('keeps to the requests in flight across processes, for each credential', async () => {
    const w = world();
    const [a, b] = [w.gate({ concurrency: 2, maxWaitMs: 200 }), w.gate({ concurrency: 2, maxWaitMs: 200 })];
    const first = await a.enter('k1');
    const second = await b.enter('k1');
    expect(await refused(a.enter('k1'))).toEqual({ code: 'SAB_RATE_LIMITED', limit: 'concurrency' });
    await (await a.enter('k2'))();
    await first();
    await first();
    await (await b.enter('k1'))();
    await second();
  });

  it('leaves one slot to others', async () => {
    const w = world();
    const g = w.gate({ concurrency: 3, maxWaitMs: 200 });
    const mine = [await g.enter('k1', 'ada'), await g.enter('k1', 'ada')];
    expect(await refused(g.enter('k1', 'ada'))).toEqual({ code: 'SAB_RATE_LIMITED', limit: 'share' });
    await (await g.enter('k1', 'bob'))();
    for (const release of mine) await release();
    // One slot only: there is nothing to share.
    const single = w.gate({ concurrency: 1 });
    await (await single.enter('k3', 'ada'))();
  });

  it('holds nothing after a refusal or a failing store', async () => {
    const w = world();
    let broken = false;
    const store: GateStore = {
      ...w.store,
      take: async (request, now) => {
        if (broken) throw new Error('database gone');
        return w.store.take(request, now);
      },
    };
    const g = createUpstreamGate(store, { concurrency: 2, maxWaitMs: 100 }, w.clock);
    broken = true;
    await expect(g.enter('k1', 'ada')).rejects.toThrow('database gone');
    broken = false;
    await (await g.enter('k1', 'ada'))();
  });

  it('pauses everybody after the store asked, or refuses when the pause is long', async () => {
    const w = world();
    const g = w.gate();
    await (await g.enter('k1'))(1_000);
    const before = w.clock.now();
    await (await g.enter('k1'))();
    expect(w.clock.now() - before).toBeGreaterThanOrEqual(1_000);
    await (await g.enter('k1'))(600_000);
    const error = await g.enter('k1').catch((e: unknown) => e);
    expect(isSabError(error) && error.details).toEqual({ limit: 'backoff', retryAfterMs: 120_000 });
  });

  it('asks the store twice for a request that finds a slot', async () => {
    const w = world();
    let asked = 0;
    const count =
      <A extends unknown[], R>(f: (...args: A) => R) =>
      (...args: A): R => {
        asked++;
        return f(...args);
      };
    const { take, release } = w.store;
    const g = createUpstreamGate({ take: count(take), release: count(release) }, {}, w.clock);
    await (await g.enter('k1', 'ada'))();
    expect(asked).toBe(2);
  });

  it('gives up after the refusals it may have, all requests of the gate together', async () => {
    const w = world();
    const release = await w.gate({ concurrency: 1 }).enter('k1');
    const g = w.gate({ concurrency: 1, maxRefusals: 3 });
    const before = w.clock.now();
    expect(await refused(g.enter('k1'))).toEqual({ code: 'SAB_RATE_LIMITED', limit: 'concurrency' });
    expect(w.clock.now() - before).toBe(300);
    expect(await refused(g.enter('k1'))).toEqual({ code: 'SAB_RATE_LIMITED', limit: 'concurrency' });
    expect(w.clock.now() - before).toBe(300);
    await release();
    await (await g.enter('k1'))();
  });

  it('does not count letting others go first, and does it once', async () => {
    const w = world();
    // Left by a request that was cancelled while it waited.
    await w.store.take(
      {
        slots: [{ key: 'other', max: 1 }],
        ttlMs: 1,
        pauseKey: 'p',
        waitKey: 'cw:k1',
        ticketTtlMs: 1,
      },
      w.clock.now(),
    );
    await w.store.release([], { key: 'p', until: w.clock.now() + 60_000 });
    await w.store.take(
      {
        slots: [{ key: 'other', max: 1 }],
        ttlMs: 60_000,
        pauseKey: 'p',
        waitKey: 'cw:k1',
        ticketTtlMs: 60_000,
      },
      w.clock.now(),
    );
    const before = w.clock.now();
    const g = w.gate({ maxRefusals: 1 });
    for (let i = 0; i < 6; i++) await (await g.enter('k1'))();
    expect(w.clock.now() - before).toBe(100);
  });

  it('stores a pause in whole milliseconds, whatever the store sent', async () => {
    const w = world();
    const pauses: number[] = [];
    const g = createUpstreamGate(
      {
        take: w.store.take,
        release: async (ids, pause) => {
          if (pause !== undefined) pauses.push(pause.until);
          await w.store.release(ids, pause);
        },
      },
      {},
      w.clock,
    );
    await (await g.enter('k1'))(1000.5);
    expect(pauses).toHaveLength(1);
    expect(Number.isInteger(pauses[0])).toBe(true);
  });

  it('stops waiting at the time limit without keeping a slot', async () => {
    const w = world();
    const g = createUpstreamGate(
      w.store,
      { concurrency: 1, sleep: () => new Promise<void>(() => undefined) },
      w.clock,
    );
    const release = await g.enter('k1');
    const stop = new AbortController();
    const waiting = g.enter('k1', undefined, stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 5));
    stop.abort();
    await expect(waiting).rejects.toThrow(/time/i);
    await release();
    await (await g.enter('k1'))();
  });
});

describe('a request through the gate', () => {
  const run = (gate: UpstreamGate, answer?: Handler, over: Partial<ToolContext> = {}) => {
    const t = fakeStore(answer, { key: 'k1' });
    const ctx = testContext({ gate, callerKey: 'ada', ...over });
    const done = runOperation(ctx, t.session, orders, { fields: ['entity_id'] }, { sleep: async () => {} });
    return { ...t, ctx, done };
  };
  const recorder = (log: string[]): UpstreamGate => ({
    enter: async (key, caller) => {
      log.push(`enter ${key} ${caller}`);
      return async (pause) => void log.push(pause === undefined ? 'release' : `release, pause ${pause}`);
    },
  });

  it('takes a slot for each attempt and gives it back, after reporting a pause', async () => {
    const log: string[] = [];
    let n = 0;
    const t = run(recorder(log), () => (n++ === 0 ? [429, {}, { 'retry-after': '2' }] : undefined));
    await t.done;
    expect(log).toEqual(['enter k1 ada', 'release, pause 2000', 'enter k1 ada', 'release']);
  });

  it('gives the slot back after a failure, and after the time limit', async () => {
    for (const reply of [
      [500, {}],
      [401, {}],
    ] as const) {
      const log: string[] = [];
      await run(recorder(log), () => reply).done.catch(() => undefined);
      expect(log.filter((l) => l === 'release')).toHaveLength(
        log.filter((l) => l.startsWith('enter')).length,
      );
    }
    const log: string[] = [];
    const stop = new AbortController();
    const gate = recorder(log);
    const t = run(
      gate,
      () => {
        stop.abort();
        return [503, {}];
      },
      { signal: stop.signal },
    );
    await expect(t.done).rejects.toThrow();
    expect(log).toEqual(['enter k1 ada', 'release']);
  });

  it('refuses when the gate fails, and sends nothing', async () => {
    const broken: UpstreamGate = {
      enter: async () => {
        throw new TypeError('database gone');
      },
    };
    const t = run(broken);
    await expect(t.done).rejects.toMatchObject({ code: 'SAB_RATE_LIMITED' });
    expect(t.requests).toHaveLength(0);
    expect(t.ctx.budget.used).toBe(0);
  });
});

describe('sessions of one credential', () => {
  const admin: Connection = {
    name: 'shop',
    key: 'k1',
    url: 'https://store.example.com',
    platform: 'self-managed',
    customerData: false,
    credential: { kind: 'admin', username: 'jane', password: new Secret('wrong') },
  };

  it('share a refused sign-in, so it is tried once', async () => {
    let logins = 0;
    const state = new SignInState();
    const stores = () =>
      createStores([admin], 'shop', {
        fetch: async () => {
          logins++;
          return new Response(JSON.stringify({ message: 'no' }), { status: 401 });
        },
        loginHint: () => '',
        signIn: () => state,
      });
    for (let request = 0; request < 3; request++)
      await expect(stores().session().get({ path: '/V1/orders' }, testContext())).rejects.toMatchObject({
        code: 'SAB_UPSTREAM_AUTH',
      });
    expect(logins).toBe(1);
  });

  it('ask what other processes know before a password is sent, and tell them of a refusal', async () => {
    const known = new Set<string>();
    let logins = 0;
    const session = (key = 'k1') =>
      createStores([{ ...admin, key }], 'shop', {
        fetch: async () => {
          logins++;
          return new Response(JSON.stringify({ message: 'no' }), { status: 401 });
        },
        loginHint: () => '',
        loginTurns: {
          begin: async (c) =>
            known.has(c.key as string)
              ? 'refused'
              : { end: async (refused) => void (refused && known.add(c.key as string)) },
        },
      }).session();
    // Each session has a memory of its own, like another isolate.
    for (let isolate = 0; isolate < 3; isolate++)
      await expect(session().get({ path: '/V1/orders' }, testContext())).rejects.toMatchObject({
        code: 'SAB_UPSTREAM_AUTH',
      });
    expect(logins).toBe(1);
    // A new secret has another key.
    await expect(session('k1:2').get({ path: '/V1/orders' }, testContext())).rejects.toThrow();
    expect(logins).toBe(2);
  });

  it('say what the store answered when the refusal cannot be kept, and do not send it again', async () => {
    let logins = 0;
    const session = createStores([admin], 'shop', {
      fetch: async () => {
        logins++;
        return new Response(JSON.stringify({ message: 'no' }), { status: 401 });
      },
      loginHint: () => '',
      loginTurns: {
        begin: async () => ({
          end: async () => {
            throw new TypeError('database gone');
          },
        }),
      },
    }).session();
    for (let i = 0; i < 2; i++)
      await expect(session.get({ path: '/V1/orders' }, testContext())).rejects.toMatchObject({
        code: 'SAB_UPSTREAM_AUTH',
      });
    expect(logins).toBe(1);
  });

  it('do not wait for the sign-in of another one where the host forbids it', async () => {
    const state = new SignInState();
    // The sign-in of a request that was cancelled: it never ends.
    state.signingIn = new Promise(() => undefined);
    const session = createStores([admin], 'shop', {
      fetch: async (url) =>
        new Response(url.includes('/token') ? '"a-token-of-the-test"' : '{"items":[]}', { status: 200 }),
      loginHint: () => '',
      signIn: () => state,
      awaitsOthers: false,
    }).session();
    expect((await session.get({ path: '/V1/orders' }, testContext())).status).toBe(200);
    expect(state.token?.reveal()).toBe('a-token-of-the-test');
  });

  it('are limited by the key, not the name', () => {
    const limiters = new LimiterPool();
    const make = (key: string) =>
      createStores([{ ...admin, key }], 'shop', { fetch: fetch, loginHint: () => '', limiters }).session();
    expect(make('k1').limiter).toBe(make('k1').limiter);
    expect(make('k2').limiter).not.toBe(make('k1').limiter);
  });
});

it('lets a third person in while two busy ones keep every slot', async () => {
  const gate = createUpstreamGate(
    memoryGateStore(),
    { concurrency: 3, pollMs: 5, maxWaitMs: 400 },
    systemClock,
  );
  let busy = true;
  const work = async (who: string) => {
    while (busy) {
      const release = await gate.enter('store', who).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 15));
      await release?.();
    }
  };
  const all = ['a', 'a', 'b', 'b'].map(work);
  await new Promise((r) => setTimeout(r, 30));
  try {
    for (let i = 0; i < 10; i++) await (await gate.enter('store', 'c'))();
  } finally {
    busy = false;
    await Promise.all(all);
  }
});
