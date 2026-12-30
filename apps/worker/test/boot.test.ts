// SPDX-License-Identifier: Apache-2.0
import { createLogger } from '@storeadmin-bridge/core';
import { describe, expect, it } from 'vitest';
import { BOOT_WAIT_MS, bootRuntime, IsolateBoot, type WorkerRuntime } from '../src/boot.ts';
import worker, { notReady } from '../src/index.ts';
import { PUBLIC_URL, testEnv } from './world.ts';

const RUNTIME = {} as WorkerRuntime;

/** A clock that only moves when somebody sleeps or the test says so. */
function isolate(boot: () => Promise<WorkerRuntime>) {
  const time = { now: 0 };
  const log: string[] = [];
  const it = new IsolateBoot(boot, {
    now: () => time.now,
    sleep: async (ms) => {
      time.now += ms;
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    log: (line) => log.push(line),
  });
  return { boot: it, time, log };
}

describe('the start of an isolate', () => {
  it('starts once and keeps the finished value', async () => {
    let starts = 0;
    const t = isolate(async () => {
      starts++;
      return RUNTIME;
    });
    expect(await t.boot.get({})).toEqual({ ok: true, runtime: RUNTIME });
    await t.boot.get({});
    expect(starts).toBe(1);
  });

  it('lets another request look at the result, and start by itself when none comes', async () => {
    let starts = 0;
    let finish: (r: WorkerRuntime) => void = () => {};
    const t = isolate(() => {
      starts++;
      return starts === 1
        ? new Promise<WorkerRuntime>((resolve) => (finish = resolve))
        : Promise.resolve(RUNTIME);
    });
    const first = t.boot.get({});
    // The first one never ends in time: its request may be gone.
    expect(await t.boot.get({})).toMatchObject({ ok: true });
    expect(t.time.now).toBeGreaterThanOrEqual(BOOT_WAIT_MS);
    expect(starts).toBe(2);
    finish(RUNTIME);
    await first;
  });

  it('keeps a slow start, however many requests arrive meanwhile', async () => {
    let starts = 0;
    const time = { now: 0 };
    const sleep = async (ms: number) => {
      const until = time.now + ms;
      while (time.now < until) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const boot = new IsolateBoot(
      async () => {
        starts++;
        await sleep(2_600);
        return RUNTIME;
      },
      { now: () => time.now, sleep },
    );
    const waited: number[] = [];
    const requests: Promise<void>[] = [];
    for (let tick = 0; tick < 1_200; tick++) {
      if (tick % 50 === 0 && tick < 1_000) {
        const from = time.now;
        requests.push(
          boot.get({}).then((r) => {
            expect(r.ok).toBe(true);
            waited.push(time.now - from);
          }),
        );
      }
      time.now += 10;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await Promise.all(requests);
    expect(Math.max(...waited)).toBeLessThanOrEqual(BOOT_WAIT_MS + 2_700);
    expect(starts).toBeLessThanOrEqual(3);
  });

  it('counts failures side by side as one, and remembers those of a slow start', async () => {
    let fail: Array<() => void> = [];
    const t = isolate(() => new Promise((_, reject) => fail.push(() => reject(new Error('gone')))));
    const all = [t.boot.get({}), t.boot.get({}), t.boot.get({})];
    await expect.poll(() => fail.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < 3; i++) {
      for (const f of fail) f();
      fail = [];
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    for (const r of await Promise.all(all))
      expect(r).toEqual({ ok: false, retryAfterMs: expect.any(Number) });
    const r = await t.boot.get({});
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.retryAfterMs).toBeLessThanOrEqual(1_000);
  });

  it('waits a growing pause after a failed start, up to a minute, and keeps the reason in the log', async () => {
    let starts = 0;
    const t = isolate(async () => {
      starts++;
      throw new Error('D1 is away');
    });
    const pauses: number[] = [];
    for (let i = 0; i < 9; i++) {
      const r = await t.boot.get({});
      if (r.ok) throw new Error('started');
      pauses.push(r.retryAfterMs);
      // Within the pause nothing is tried.
      await t.boot.get({});
      t.time.now += r.retryAfterMs;
    }
    expect(starts).toBe(9);
    expect(pauses).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
    expect(t.log[0]).toContain('D1 is away');
  });

  it('answers 503 without a reason while it cannot serve', async () => {
    const res = notReady(1500);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('2');
    expect(await res.json()).toMatchObject({ error: { code: 'SAB_SERVER_BUSY' } });
  });

  it('names the setting or binding that is missing, never a value', async () => {
    await expect(bootRuntime(await testEnv({ DB: undefined }))).rejects.toThrow('"DB"');
    await expect(bootRuntime(await testEnv({ SAB_MASTER_KEY: undefined }))).rejects.toThrow('SAB_MASTER_KEY');
    await expect(bootRuntime(await testEnv({ SAB_MASTER_KEY: 'v1:secret' }))).rejects.toThrow(
      'SAB_MASTER_KEY is malformed',
    );
  });

  it('migrates an empty database, and refuses one of a newer version', async () => {
    const env = await testEnv();
    const { deps } = await bootRuntime(env);
    expect(await deps.storage.schemaVersion()).toBeGreaterThan(0);
    await env.DB?.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (999, 0)').run();
    await expect(bootRuntime(env)).rejects.toThrow('newer');
  });
});

describe('sign-in on the Worker', () => {
  it('serves the panel with its assets, and warns about what a provider cannot do', async () => {
    const lines: string[] = [];
    const env = await testEnv({
      SAB_GOOGLE_CLIENT_ID: 'invented-client-id',
      SAB_GOOGLE_CLIENT_SECRET: 'invented-client-secret-7',
      SAB_REAUTH_REQUIRE_PROOF: 'true',
    });
    const { app } = await bootRuntime(env, { logger: createLogger({ sink: (line) => lines.push(line) }) });
    const page = await app.request(`${PUBLIC_URL}/auth/sign-in`);
    expect(page.status).toBe(200);
    const html = await page.text();
    const asset = /\/assets\/[\w.-]+\.css/.exec(html)?.[0];
    expect((await app.request(`${PUBLIC_URL}${asset}`)).status).toBe(200);
    expect(lines.join()).toContain('only Google can prove a recent sign-in');
    expect(lines.join() + html).not.toContain('invented-client-secret-7');
  });

  it('has no panel without a provider', async () => {
    const { app } = await bootRuntime(await testEnv());
    expect((await app.request(`${PUBLIC_URL}/auth/sign-in`)).status).toBe(404);
  });
});

describe('the fetch of the Worker', () => {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} };

  it('refuses plain http before it touches anything', async () => {
    const env = {
      SAB_PUBLIC_URL: PUBLIC_URL,
      get DB(): never {
        throw new Error('the database was touched');
      },
    };
    const res = await worker.fetch(new Request('http://bridge.example.com/healthz'), env, ctx);
    expect(res.status).toBe(421);
    expect(res.headers.get('strict-transport-security')).toContain('max-age');
    expect(await res.json()).toMatchObject({ error: { code: 'SAB_HOST_REFUSED' } });
  });

  it('starts and serves, and /healthz answers only once the database is migrated', async () => {
    const env = await testEnv();
    const res = await worker.fetch(new Request(`${PUBLIC_URL}/healthz`), env, ctx);
    expect(await res.text()).toBe('ok');
    // `cf:setup` writes the first owner after this answer.
    const row = await env.DB?.prepare('SELECT COUNT(*) AS n FROM users').all();
    expect(row?.results).toEqual([{ n: 0 }]);
    await worker.scheduled({ cron: '*/10 * * * *', scheduledTime: Date.now() }, env);
  });
});
