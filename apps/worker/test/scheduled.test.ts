// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { CRONS, purgesOn, SCHEDULE_CRON } from '../src/crons.ts';
import { D1_COST, SUBREQUESTS } from '../src/plans.ts';
import { ROTATE_CALLS } from '../src/rotation.ts';
import { PURGE_BATCH, PURGE_MAX_BATCHES, purgeOnce, runScheduled } from '../src/scheduled.ts';
import { world } from './world.ts';

const at = (time: string) => Date.parse(`2026-12-30T${time}Z`);

describe('the Cron Trigger', () => {
  it('is the one of the configuration, and purges from 03:00 to 03:59 UTC', () => {
    expect(CRONS).toEqual([SCHEDULE_CRON]);
    expect(purgesOn(SCHEDULE_CRON, at('03:00:00'))).toBe(true);
    expect(purgesOn(SCHEDULE_CRON, at('03:50:00'))).toBe(true);
    expect(purgesOn(SCHEDULE_CRON, at('04:00:00'))).toBe(false);
    expect(purgesOn('', at('12:00:00'))).toBe(true);
  });

  it('purges old audit rows and ended limits, bounded, and leaves the rest for the next run', async () => {
    const w = await world();
    const { storage } = w.runtime.deps;
    const now = Date.now();
    const old = now - 200 * 86_400_000;
    for (let i = 0; i < 5; i++)
      await storage.audit.append({ at: old, kind: 'auth', action: 'x', outcome: 'ok' });
    await storage.audit.append({ at: now, kind: 'auth', action: 'kept', outcome: 'ok' });
    await storage.limits.hit('k', 1, 1000, old);
    const user = await storage.users.create({ name: 'Bo', email: 'bo@example.com', role: 'admin' }, old);
    const token = (hash: string, expiresAt: number) =>
      storage.tokens.create({ kind: 'admin', userId: user.id, name: hash, hash, expiresAt }, old);
    await token('a'.repeat(64), old + 1);
    await token('b'.repeat(64), now + 60_000);
    // Ended: nobody was there for longer than any idle limit.
    const identity = await storage.identities.bind(
      { userId: user.id, provider: 'google', subject: 'sub-1', email: 'bo@example.com' },
      old,
    );
    await storage.sessions.create(
      {
        userId: user.id,
        identityId: identity.id,
        provider: 'google',
        secretHash: 'c'.repeat(64),
        authenticatedAt: old,
        expiresAt: now + 60_000,
      },
      old,
      { maxPerUser: 20 },
    );
    expect(await purgeOnce(w.runtime, now, { batch: 2, maxBatches: 2 })).toEqual({
      auditDeleted: 4,
      limitRowsDeleted: 1,
      sessionsDeleted: 1,
      tokensDeleted: 1,
      oauthDeleted: 0,
      pendingWritesDeleted: 0,
    });
    expect((await purgeOnce(w.runtime, now)).auditDeleted).toBe(1);
    expect((await storage.audit.list()).items.map((r) => r.action)).toEqual(['kept']);
  });

  it('keeps the heaviest run within what one invocation of the Free plan may do', async () => {
    const w = await world();
    const calls: number[] = [];
    const storage = w.runtime.deps.storage;
    // Every batch comes back full.
    for (const table of [storage.audit, storage.limits, storage.sessions, storage.tokens, storage.oauth])
      Object.assign(table, { purge: async () => calls.push(1) && PURGE_BATCH });
    await purgeOnce(w.runtime, Date.now());
    expect(calls).toHaveLength(5 * PURGE_MAX_BATCHES);
    // The purge, the heaviest rotation step (rotation.test.ts) and the migration check of a start.
    expect(calls.length + ROTATE_CALLS + D1_COST.perStart).toBeLessThan(SUBREQUESTS.free);
  });

  it('runs the other job when one fails, and fails the run', async () => {
    const w = await world();
    let limits = 0;
    Object.assign(w.runtime.deps.storage.audit, { purge: () => Promise.reject(new Error('gone')) });
    Object.assign(w.runtime.deps.storage.limits, {
      purge: async () => {
        limits++;
        return 0;
      },
    });
    await expect(runScheduled(w.runtime, { cron: '', scheduledTime: 0 })).rejects.toThrow('gone');
    expect(limits).toBe(1);
    expect(w.logs.join()).toContain('scheduled purge failed');
  });
});
