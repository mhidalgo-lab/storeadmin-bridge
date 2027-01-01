// SPDX-License-Identifier: Apache-2.0
// Quota settings and counters (ADR-0028), on every adapter. Data is invented ("Harbor Lane Market").

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  effectiveQuotas,
  type GrantRecord,
  quotaPeriods,
  type Storage,
  type WorkspaceRecord,
} from '../src/index.ts';
import type { StorageHandle } from './contract.ts';

/** 2026-12-30T23:00:00Z: an hour from a new day, a day from a new month. */
const T0 = Date.UTC(2026, 11, 30, 23);
const HOUR = 3_600_000;

export function describeQuotaContract(name: string, make: () => Promise<StorageHandle>): void {
  describe(`quotas: ${name}`, () => {
    let s: Storage;
    let cleanup: (() => Promise<void>) | undefined;
    beforeEach(async () => {
      const h = await make();
      s = h.storage;
      cleanup = h.cleanup;
      await s.migrate();
    });
    afterEach(async () => {
      await s.close();
      await cleanup?.();
    });

    async function world(): Promise<{ workspace: WorkspaceRecord; grant: GrantRecord }> {
      const store = await s.stores.create({ name: 'harbor', url: 'https://harbor.example.com/' }, T0);
      const workspace = await s.workspaces.create(
        {
          slug: 'open-one',
          name: 'Open one',
          storeId: store.id,
          mode: 'personal',
          packs: ['catalog'],
          customerData: false,
        },
        T0,
      );
      const user = await s.users.create({ name: 'Ada', email: 'ada@example.com', role: 'member' }, T0);
      const grant = await s.grants.create(
        { workspaceId: workspace.id, userId: user.id, packs: [], extensions: [], customerData: false },
        T0,
      );
      return { workspace, grant };
    }

    it('stores settings field by field, and nothing when none is set', async () => {
      const { workspace, grant } = await world();
      expect(workspace.quotas).toBeUndefined();
      expect(grant.quotas).toBeUndefined();
      const w = await s.workspaces.update(workspace.id, { quotas: { callsPerDay: 10 } });
      expect(w.quotas).toEqual({ callsPerDay: 10 });
      expect((await s.workspaces.update(workspace.id, { quotas: { upstreamPerMonth: 500 } })).quotas).toEqual(
        { callsPerDay: 10, upstreamPerMonth: 500 },
      );
      expect((await s.workspaces.update(workspace.id, { name: 'Renamed' })).quotas).toEqual(
        w.quotas && {
          callsPerDay: 10,
          upstreamPerMonth: 500,
        },
      );
      const g = await s.grants.update(grant.id, {
        quotas: { callsPerDay: 'unlimited', callsPerMonth: 7 },
      });
      expect(g.quotas).toEqual({ callsPerDay: 'unlimited', callsPerMonth: 7 });
      expect(effectiveQuotas({ callsPerDay: 10, upstreamPerDay: 4 }, g.quotas)).toEqual({
        callsPerMonth: 7,
        upstreamPerDay: 4,
      });
      const cleared = await s.grants.update(grant.id, {
        quotas: { callsPerDay: null, callsPerMonth: null },
      });
      expect(cleared.quotas).toBeUndefined();
      await expect(s.workspaces.update(workspace.id, { quotas: { callsPerDay: 0 } })).rejects.toThrow(
        /quotas/,
      );
      await expect(
        s.workspaces.update(workspace.id, { quotas: { callsPerDay: 'unlimited' as never } }),
      ).rejects.toThrow(/quotas/);
      await expect(s.grants.update(grant.id, { quotas: { other: 1 } as never })).rejects.toThrow(/quotas/);
    });

    it('answers the usage of a full page of 100 grants', async () => {
      const ids = Array.from({ length: 100 }, (_, i) => `grt_page${i}`);
      for (const id of [ids[0] as string, ids[99] as string]) await s.quotas.charge(id, {}, 2, T0);
      const usage = await s.quotas.usage(ids, T0);
      expect([...usage.keys()].sort()).toEqual([ids[0], ids[99]]);
      expect(usage.get(ids[99] as string)?.upstreamDay).toBe(2);
    });

    it('appends the row of a call once, however often it is retried', async () => {
      const row = {
        at: T0,
        kind: 'tool',
        action: 'whoami',
        outcome: 'ok',
        requestId: 'r1',
        durationMs: 3,
      } as const;
      await s.quotas.settle('grt_a', 0, 1, row);
      await s.audit.appendOnce(row);
      await s.audit.appendOnce(row);
      expect((await s.audit.list()).items).toHaveLength(1);
      // An event of the same request, and another call, are rows of their own.
      await s.audit.appendOnce({ ...row, durationMs: undefined } as never);
      await s.audit.appendOnce({ ...row, requestId: 'r2' });
      expect((await s.audit.list()).items).toHaveLength(3);
    });

    it('writes a change made on quotas that were read only while they are still there', async () => {
      const { workspace, grant } = await world();
      await s.workspaces.update(workspace.id, { quotas: { callsPerDay: 100 } });
      const read = { workspace: { callsPerDay: 100 }, grant: undefined };
      // An owner lowers between the read and the write.
      await s.workspaces.update(workspace.id, { quotas: { callsPerDay: 10 } });
      const audit = { at: T0, kind: 'admin', action: 'grant.quotas', outcome: 'ok' } as const;
      await expect(
        s.grants.update(
          grant.id,
          { quotas: { callsPerDay: 90 }, packs: ['catalog'], extensions: [] },
          { ifQuotas: read, audit },
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      await expect(
        s.workspaces.update(
          workspace.id,
          { quotas: { callsPerDay: 90 } },
          { ifQuotas: { workspace: read.workspace }, audit },
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      expect((await s.workspaces.get(workspace.id))?.quotas).toEqual({ callsPerDay: 10 });
      expect(await s.grants.get(grant.id)).toMatchObject({ packs: [] });
      expect((await s.grants.get(grant.id))?.quotas).toBeUndefined();
      expect((await s.audit.list()).items).toHaveLength(0);

      // The grant's own value moving counts as well.
      await s.grants.update(grant.id, { quotas: { callsPerDay: 'unlimited' } });
      await expect(
        s.grants.update(
          grant.id,
          { quotas: { callsPerDay: 5 } },
          { ifQuotas: { workspace: { callsPerDay: 10 }, grant: undefined } },
        ),
      ).rejects.toMatchObject({ code: 'conflict' });
      await s.grants.update(
        grant.id,
        { quotas: { callsPerDay: 5 } },
        { ifQuotas: { workspace: { callsPerDay: 10 }, grant: { callsPerDay: 'unlimited' } }, audit },
      );
      expect((await s.grants.get(grant.id))?.quotas).toEqual({ callsPerDay: 5 });
      expect((await s.audit.list()).items).toHaveLength(1);
    });

    it('gives a grant that is made again the quotas and the counts it had', async () => {
      const { workspace, grant } = await world();
      await s.grants.update(grant.id, { quotas: { callsPerDay: 2, upstreamPerDay: 50 } });
      await s.quotas.charge(grant.id, { callsPerDay: 2 }, 3, T0);
      const again = {
        workspaceId: workspace.id,
        userId: grant.userId,
        packs: [],
        extensions: [],
        customerData: false,
      };
      await s.grants.delete(grant.id, T0);
      expect(await s.grants.removedQuotas(workspace.id, grant.userId)).toEqual({
        callsPerDay: 2,
        upstreamPerDay: 50,
      });
      // Read as something else than it is: nothing is made.
      await expect(
        s.grants.create(again, T0, { ifQuotas: { workspace: undefined, removed: undefined } }),
      ).rejects.toMatchObject({ code: 'conflict' });
      const made = await s.grants.create({ ...again, quotas: { callsPerDay: 1 } }, T0);
      expect(made.quotas).toEqual({ callsPerDay: 1, upstreamPerDay: 50 });
      expect((await s.quotas.usage([made.id], T0)).get(made.id)).toMatchObject({
        callsDay: 1,
        upstreamDay: 3,
      });
      expect(await s.grants.removedQuotas(workspace.id, grant.userId)).toBeUndefined();

      // The workspace moving between the read and the insert.
      await s.grants.delete(made.id, T0);
      await s.workspaces.update(workspace.id, { quotas: { callsPerDay: 7 } });
      await expect(
        s.grants.create(again, T0, { ifQuotas: { workspace: undefined, removed: made.quotas } }),
      ).rejects.toMatchObject({ code: 'conflict' });
      expect((await s.grants.list()).items).toHaveLength(0);
    });

    it('forgets what a removed grant left when the person or the workspace goes', async () => {
      const { workspace, grant } = await world();
      await s.grants.update(grant.id, { quotas: { callsPerDay: 2 } });
      await s.grants.delete(grant.id, T0);
      await s.users.erase(grant.userId, T0);
      expect(await s.grants.removedQuotas(workspace.id, grant.userId)).toBeUndefined();

      const other = await s.users.create({ name: 'Bo', email: 'bo@example.com', role: 'member' }, T0);
      const second = await s.grants.create(
        {
          workspaceId: workspace.id,
          userId: other.id,
          packs: [],
          extensions: [],
          customerData: false,
          quotas: { callsPerDay: 4 },
        },
        T0,
      );
      await s.grants.delete(second.id, T0);
      await s.workspaces.delete(workspace.id, T0);
      expect(await s.grants.removedQuotas(workspace.id, other.id)).toBeUndefined();
    });

    it('keeps the quotas of a creation, and refuses hostile values', async () => {
      const { workspace } = await world();
      const user = await s.users.create({ name: 'Bo', email: 'bo@example.com', role: 'member' }, T0);
      const make = (quotas: object) =>
        s.grants.create(
          {
            workspaceId: workspace.id,
            userId: user.id,
            packs: [],
            extensions: [],
            customerData: false,
            quotas: quotas as never,
          },
          T0,
        );
      for (const bad of [
        { callsPerDay: 1.5 },
        { callsPerDay: -1 },
        { callsPerDay: 1_000_000_001 },
        { callsPerDay: '5' },
        { callsPerDay: Number.NaN },
        { "callsPerDay'; DROP TABLE grants; --": 1 },
      ])
        await expect(make(bad)).rejects.toThrow(/quotas/);
      expect((await make({ upstreamPerDay: 'unlimited' })).quotas).toEqual({ upstreamPerDay: 'unlimited' });
      await expect(s.quotas.charge('grt_a', { callsPerDay: 1 }, -1, T0)).rejects.toThrow(/reserve/);
      await expect(s.quotas.settle('grt_a', 0, 0.5)).rejects.toThrow(/delta/);
    });

    it('counts up to the limit exactly, and two callers cannot both take the last unit', async () => {
      const limits = { callsPerDay: 3 };
      for (let i = 1; i <= 2; i++)
        expect(await s.quotas.charge('grt_a', limits, 0, T0)).toMatchObject({
          charged: true,
          usage: { callsDay: i },
        });
      const both = await Promise.all([
        s.quotas.charge('grt_a', limits, 0, T0),
        s.quotas.charge('grt_a', limits, 0, T0),
      ]);
      expect(both.filter((c) => c.charged)).toHaveLength(1);
      expect((await s.quotas.usage(['grt_a'], T0)).get('grt_a')?.callsDay).toBe(3);
      // Another grant has its own count.
      expect((await s.quotas.charge('grt_b', limits, 0, T0)).charged).toBe(true);
    });

    it('reserves upstream requests and settles them to what the call made', async () => {
      const limits = { upstreamPerDay: 5 };
      const first = await s.quotas.charge('grt_a', limits, 3, T0);
      expect(first).toMatchObject({ charged: true, usage: { upstreamDay: 3 } });
      expect((await s.quotas.charge('grt_a', limits, 3, T0)).charged).toBe(false);
      // A tool that reads nothing is not stopped by the upstream quota.
      expect((await s.quotas.charge('grt_a', limits, 0, T0)).charged).toBe(true);
      await s.quotas.settle('grt_a', quotaPeriods(T0).day, -2, {
        at: T0,
        kind: 'tool',
        action: 'search_orders',
        outcome: 'ok',
      });
      expect((await s.audit.list()).items.map((r) => r.action)).toEqual(['search_orders']);
      expect(await s.quotas.charge('grt_a', limits, 4, T0)).toMatchObject({
        charged: true,
        usage: { upstreamDay: 5, callsDay: 3 },
      });
      await s.quotas.settle('grt_a', quotaPeriods(T0).day, -100);
      expect((await s.quotas.usage(['grt_a'], T0)).get('grt_a')?.upstreamDay).toBe(0);
    });

    it('starts again with the UTC day and month, and sums a month over its days', async () => {
      const limits = { callsPerDay: 1, callsPerMonth: 2 };
      expect((await s.quotas.charge('grt_a', limits, 0, T0 - 24 * HOUR)).charged).toBe(true);
      expect((await s.quotas.charge('grt_a', limits, 0, T0 - 24 * HOUR)).charged).toBe(false);
      expect(await s.quotas.charge('grt_a', limits, 0, T0)).toMatchObject({
        charged: true,
        usage: { callsDay: 1, callsMonth: 2 },
      });
      // A new day, the same month: the monthly quota still holds.
      expect((await s.quotas.charge('grt_a', limits, 0, T0 + HOUR)).charged).toBe(false);
      // A new month.
      expect(await s.quotas.charge('grt_a', limits, 0, T0 + 25 * HOUR)).toMatchObject({
        charged: true,
        usage: { callsDay: 1, callsMonth: 1 },
      });
    });

    it('purges the counters of past months only, with the limit rows', async () => {
      const limits = { callsPerDay: 9 };
      await s.quotas.charge('grt_a', limits, 0, T0);
      expect(await s.limits.purge(T0 + HOUR, 100)).toBe(0);
      expect(await s.limits.purge(T0 + 25 * HOUR, 100)).toBe(1);
      expect((await s.quotas.usage(['grt_a'], T0)).size).toBe(0);
    });
  });
}
