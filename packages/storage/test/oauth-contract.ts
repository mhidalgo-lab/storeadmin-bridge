// SPDX-License-Identifier: Apache-2.0
// The OAuth store (ADR-0020), on every adapter: consent, code redemption, refresh rotation, revocation paths, the
// access lookup, the admin queries, the races and the purge. Data is invented (a shop called "Harbor Lane").

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type NewAuditRecord,
  type OAuthClientRecord,
  type OAuthTokenPair,
  type SealedSecret,
  type Storage,
  StorageError,
  type UserRecord,
  type WorkspaceRecord,
} from '../src/index.ts';
import type { StorageHandle } from './contract.ts';

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const hex = (n: number): string => n.toString(16).padStart(64, '0');
const SEALED: SealedSecret = { v: 1, kv: 1, dk: 'ZGF0YWtleQ', iv: 'aXZpdml2', ct: 'Y2lwaGVydGV4dA' };
const audit = (action: string, over: Partial<NewAuditRecord> = {}): NewAuditRecord => ({
  at: T0,
  kind: 'auth',
  action,
  outcome: 'ok',
  ...over,
});

async function rejectsWith(p: Promise<unknown>, code: StorageError['code'], message?: string): Promise<void> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(StorageError);
    expect((e as StorageError).code).toBe(code);
    if (message !== undefined) expect((e as StorageError).message).toBe(message);
    return;
  }
  throw new Error(`expected StorageError(${code}), but the call succeeded`);
}

export function describeOAuthContract(name: string, make: () => Promise<StorageHandle>): void {
  describe(`oauth: ${name}`, () => {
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

    const auditRows = () => s.audit.list({ limit: 100 });
    let seq = 100;
    const next = (): number => ++seq;
    const nowAt = T0 + 10 * MIN;

    async function world(): Promise<{ user: UserRecord; ws: WorkspaceRecord; client: OAuthClientRecord }> {
      const user = await s.users.create({ name: 'Ada', email: 'ada@harbor.test', role: 'member' }, T0);
      const store = await s.stores.create({ name: 'harbor', url: 'https://harbor.example.test/' }, T0);
      const cred = await s.credentials.create(
        {
          id: 'crd_shared',
          storeId: store.id,
          name: 'ops',
          authKind: 'bearer',
          sealed: SEALED,
          hint: 'abcd',
        },
        T0,
      );
      const ws = await s.workspaces.create(
        {
          slug: 'harbor-ops',
          name: 'Harbor ops',
          storeId: store.id,
          mode: 'shared',
          credentialId: cred.id,
          packs: ['sales'],
          customerData: true,
        },
        T0,
      );
      await s.grants.create(
        { workspaceId: ws.id, userId: user.id, packs: ['sales'], extensions: [], customerData: true },
        T0,
      );
      const client = await cimd('https://client.example.test/meta.json');
      return { user, ws, client };
    }
    const cimd = (clientId: string, over: { name?: string } = {}) =>
      s.oauth.clients.upsertCimd(
        {
          clientId,
          name: over.name ?? 'Harbor Agent',
          redirectUris: ['https://client.example.test/cb'],
          authMethod: 'none',
          fetchedAt: T0,
          staleAt: T0 + HOUR,
        },
        T0,
      );
    const consentInput = (
      w: { user: UserRecord; ws: WorkspaceRecord; client: OAuthClientRecord },
      over: { maxLiveDevices?: number; n?: number } = {},
    ) => {
      const n = over.n ?? next();
      return {
        userId: w.user.id,
        workspaceId: w.ws.id,
        clientRowId: w.client.id,
        deviceName: 'Harbor Agent',
        deviceHash: hex(10_000 + n),
        deviceExpiresAt: T0 + 90 * DAY,
        maxLiveDevices: over.maxLiveDevices ?? 10,
        customerData: false,
        code: {
          hash: hex(20_000 + n),
          redirectUri: 'https://client.example.test/cb',
          resource: 'https://mcp.example.test/w/harbor-ops/mcp',
          codeChallenge: 'a'.repeat(43),
          expiresAt: T0 + 5 * MIN,
        },
      };
    };
    const pairOf = (n: number, accessTtl = HOUR, refreshTtl = 30 * DAY): OAuthTokenPair => ({
      accessHash: hex(30_000 + n),
      accessExpiresAt: T0 + accessTtl,
      refreshHash: hex(40_000 + n),
      refreshExpiresAt: T0 + refreshTtl,
    });
    /** Consent, then redeem: a device with a live pair (n). */
    async function connect(w: Parameters<typeof consentInput>[0], n = next()) {
      const input = consentInput(w, { n });
      const { device } = await s.oauth.consent(input, T0);
      const pair = pairOf(n);
      const r = await s.oauth.redeemCode(input.code.hash, w.client.id, pair, T0 + MIN);
      expect(r.outcome).toBe('redeemed');
      return { device, pair, input };
    }
    const grace = { sealed: 'c2VhbGVk', until: T0 + 10 * MIN + 30_000 };

    describe('clients', () => {
      it('upserts a CIMD client, keeping id, createdAt and disabledAt on refresh', async () => {
        const a = await cimd('https://client.example.test/meta.json');
        expect(a).toMatchObject({ kind: 'cimd', authMethod: 'none', name: 'Harbor Agent', createdAt: T0 });
        expect(a.id).toMatch(/^ocl_/);
        await s.oauth.clients.disable(a.id, T0 + 1);
        const b = await s.oauth.clients.upsertCimd(
          {
            clientId: a.clientId,
            name: 'Renamed',
            redirectUris: ['https://client.example.test/cb2', 'com.example.app:/cb'],
            authMethod: 'none',
            fetchedAt: T0 + 5,
            staleAt: T0 + 10,
          },
          T0 + 5,
        );
        expect(b).toMatchObject({
          id: a.id,
          createdAt: T0,
          name: 'Renamed',
          fetchedAt: T0 + 5,
          staleAt: T0 + 10,
          disabledAt: T0 + 1,
        });
        expect(b.redirectUris).toEqual(['https://client.example.test/cb2', 'com.example.app:/cb']);
        expect(await s.oauth.clients.byClientId(a.clientId)).toEqual(b);
        expect(await s.oauth.clients.get(a.id)).toEqual(b);
        expect(await s.oauth.clients.get('ocl_none')).toBeUndefined();
      });

      it('registers DCR clients up to a cap, with its audit row, and refuses duplicates', async () => {
        const reg = (n: number, max: number, withAudit = false) =>
          s.oauth.clients.registerDcr(
            {
              clientId: `dcr_${n}`,
              redirectUris: ['http://127.0.0.1/cb'],
              authMethod: n % 2 ? 'client_secret_basic' : 'none',
              ...(n % 2 ? { secretHash: hex(n) } : {}),
            },
            T0 + n,
            { maxClients: max, ...(withAudit ? { audit: audit('oauth.register') } : {}) },
          );
        const a = await reg(1, 2, true);
        expect(a).toMatchObject({
          kind: 'dcr',
          clientId: 'dcr_1',
          secretHash: hex(1),
          authMethod: 'client_secret_basic',
        });
        await reg(2, 2);
        await rejectsWith(reg(3, 2, true), 'conflict');
        await rejectsWith(reg(1, 5), 'conflict'); // client_id taken
        const rows = await auditRows();
        expect(rows.items.filter((r) => r.action === 'oauth.register').map((r) => r.targetId)).toEqual([
          a.id,
        ]);
        // CIMD clients do not count toward the DCR cap.
        await cimd('https://other.example.test/meta.json');
        await rejectsWith(reg(4, 2), 'conflict');
        await reg(4, 3);
      });

      it('registers concurrently under the cap exactly once', async () => {
        const reg = (n: number) =>
          s.oauth.clients.registerDcr(
            { clientId: `dcr_c${n}`, redirectUris: ['http://127.0.0.1/cb'], authMethod: 'none' },
            T0,
            { maxClients: 1 },
          );
        const res = await Promise.allSettled([reg(1), reg(2), reg(3)]);
        expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      });

      it('lists newest first with live device counts, paged, and by kind', async () => {
        const w = await world();
        const dcr = await s.oauth.clients.registerDcr(
          { clientId: 'dcr_x', redirectUris: ['http://127.0.0.1/cb'], authMethod: 'none' },
          T0 + 5,
        );
        const c3 = await cimd('https://third.example.test/meta.json');
        await connect(w);
        const all = await s.oauth.clients.list({ limit: 10 }, nowAt);
        expect(all.items.map((c) => c.id)[0]).toBe(dcr.id);
        expect(all.items.map((c) => c.id).sort()).toEqual([dcr.id, w.client.id, c3.id].sort());
        expect(all.items.map((c) => c.createdAt)).toEqual([T0 + 5, T0, T0]);
        expect(all.items.find((c) => c.id === w.client.id)?.liveDevices).toBe(1);
        expect(all.items.find((c) => c.id === dcr.id)?.liveDevices).toBe(0);
        const p1 = await s.oauth.clients.list({ limit: 2 }, nowAt);
        expect(p1.items).toHaveLength(2);
        expect(p1.next).toBeDefined();
        const p2 = await s.oauth.clients.list({ limit: 2, after: p1.next as string }, nowAt);
        expect(p2.items).toHaveLength(1);
        expect(p2.next).toBeUndefined();
        expect([...p1.items, ...p2.items].map((c) => c.id)).toEqual(all.items.map((c) => c.id));
        const dcrOnly = await s.oauth.clients.list({ kind: 'dcr' }, nowAt);
        expect(dcrOnly.items.map((c) => c.id)).toEqual([dcr.id]);
        await rejectsWith(s.oauth.clients.list({ after: 'garbage!' }), 'invalid');
        // A device past its expiry no longer counts.
        const later = await s.oauth.clients.list({ limit: 10 }, T0 + 91 * DAY);
        expect(later.items.find((c) => c.id === w.client.id)?.liveDevices).toBe(0);
      });

      it('disables a client and revokes its devices in one batch; enables it again', async () => {
        const w = await world();
        const { device } = await connect(w);
        const other = await cimd('https://other.example.test/meta.json');
        const o = await s.oauth.consent(
          { ...consentInput({ ...w, client: other }), deviceName: 'Other' },
          T0,
        );
        expect(
          await s.oauth.clients.disable(w.client.id, T0 + 20, { audit: audit('oauth.client.disable') }),
        ).toBe(true);
        expect((await s.tokens.get(device.id))?.revokedAt).toBe(T0 + 20);
        expect((await s.tokens.get(o.device.id))?.revokedAt).toBeUndefined();
        expect((await s.oauth.clients.get(w.client.id))?.disabledAt).toBe(T0 + 20);
        // Already disabled: nothing changes, no second audit row.
        expect(
          await s.oauth.clients.disable(w.client.id, T0 + 30, { audit: audit('oauth.client.disable') }),
        ).toBe(false);
        expect(
          await s.oauth.clients.disable('ocl_none', T0 + 30, { audit: audit('oauth.client.disable') }),
        ).toBe(false);
        expect((await s.tokens.get(device.id))?.revokedAt).toBe(T0 + 20);
        const logged = await auditRows();
        expect(logged.items.filter((r) => r.action === 'oauth.client.disable')).toHaveLength(1);
        // A disabled client gets no consent.
        await rejectsWith(s.oauth.consent(consentInput(w), T0 + 40), 'conflict', 'not-allowed');
        expect(await s.oauth.clients.enable(w.client.id, { audit: audit('oauth.client.enable') })).toBe(true);
        expect(await s.oauth.clients.enable(w.client.id)).toBe(false);
        await s.oauth.consent(consentInput(w), T0 + 50);
      });

      it('touches last_used_at at most once a minute and never throws', async () => {
        const w = await world();
        await s.oauth.clients.touch(w.client.id, T0 + 5);
        expect((await s.oauth.clients.get(w.client.id))?.lastUsedAt).toBe(T0 + 5);
        await s.oauth.clients.touch(w.client.id, T0 + 5 + MIN - 1);
        expect((await s.oauth.clients.get(w.client.id))?.lastUsedAt).toBe(T0 + 5);
        await s.oauth.clients.touch(w.client.id, T0 + 5 + MIN);
        expect((await s.oauth.clients.get(w.client.id))?.lastUsedAt).toBe(T0 + 5 + MIN);
        await expect(s.oauth.clients.touch('ocl_none', T0)).resolves.toBeUndefined();
      });
    });

    describe('consent', () => {
      it('makes a device and a code in one batch, with its audit row', async () => {
        const w = await world();
        const input = consentInput(w);
        const { device } = await s.oauth.consent(input, T0, {
          audit: audit('oauth.consent', { userId: w.user.id }),
        });
        expect(device).toMatchObject({
          kind: 'device',
          userId: w.user.id,
          workspaceId: w.ws.id,
          name: 'Harbor Agent',
          hash: input.deviceHash,
          expiresAt: T0 + 90 * DAY,
          oauthClientId: w.client.id,
          issuedBy: w.user.id,
        });
        expect(device.customerData).toBeUndefined();
        expect(await s.tokens.get(device.id)).toEqual(device);
        expect(await s.tokens.byHash(input.deviceHash)).toEqual(device);
        expect((await s.tokens.list({ userId: w.user.id })).items.map((t) => t.oauthClientId)).toEqual([
          w.client.id,
        ]);
        expect(await s.oauth.getCode(input.code.hash)).toEqual({
          ...input.code,
          deviceId: device.id,
          clientRowId: w.client.id,
        });
        const rows = (await auditRows()).items.filter((r) => r.action === 'oauth.consent');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ targetId: device.id, workspaceId: w.ws.id, userId: w.user.id });
      });

      it('replaces the same client and workspace device, which does not count toward the cap', async () => {
        const w = await world();
        const first = await connect(w);
        const second = await s.oauth.consent(consentInput(w, { maxLiveDevices: 1 }), T0 + 5);
        expect((await s.tokens.get(first.device.id))?.revokedAt).toBe(T0 + 5);
        expect(second.device.revokedAt).toBeUndefined();
        expect(await s.tokens.countLive(w.user.id, 'device', T0 + 6)).toBe(1);
        // The first device's pair is dead with it.
        expect(await s.oauth.access(first.pair.accessHash, 'harbor-ops', T0 + 6)).toBeUndefined();
      });

      it('counts every live device token of the person toward the cap, and refuses at it', async () => {
        const w = await world();
        await s.tokens.create(
          { kind: 'device', userId: w.user.id, workspaceId: w.ws.id, name: 'laptop', hash: hex(1) },
          T0,
        );
        const other = await cimd('https://other.example.test/meta.json');
        await s.oauth.consent(consentInput({ ...w, client: other }, { maxLiveDevices: 3 }), T0);
        await s.oauth.consent(consentInput(w, { maxLiveDevices: 3 }), T0); // 2 live + replaced none -> 3rd
        await rejectsWith(
          s.oauth.consent(consentInput({ ...w, client: other }, { maxLiveDevices: 2 }), T0),
          'conflict',
        ); // replaces its own: 2 others < 2? no
        const before = await s.tokens.countLive(w.user.id, 'device', T0 + 1);
        const third = await cimd('https://third.example.test/meta.json');
        await rejectsWith(
          s.oauth.consent(consentInput({ ...w, client: third }, { maxLiveDevices: 3 }), T0 + 1),
          'conflict',
          'device-cap',
        );
        expect(await s.tokens.countLive(w.user.id, 'device', T0 + 1)).toBe(before);
        // A revoked or expired device frees a place.
        await s.tokens.revoke((await s.tokens.byHash(hex(1)))?.id ?? '', T0 + 2);
        await s.oauth.consent(consentInput({ ...w, client: third }, { maxLiveDevices: 3 }), T0 + 3);
      });

      it('refuses with not-allowed for a disabled person, a missing grant or client, and writes nothing', async () => {
        const w = await world();
        const stranger = await s.users.create({ name: 'Bo', email: 'bo@harbor.test', role: 'member' }, T0);
        await rejectsWith(
          s.oauth.consent({ ...consentInput(w), userId: stranger.id }, T0, { audit: audit('oauth.consent') }),
          'conflict',
          'not-allowed',
        );
        await rejectsWith(
          s.oauth.consent({ ...consentInput(w), clientRowId: 'ocl_missing' }, T0),
          'conflict',
          'not-allowed',
        );
        await s.users.update(w.user.id, { disabledAt: T0 + 1 });
        await rejectsWith(
          s.oauth.consent(consentInput(w), T0 + 2, { audit: audit('oauth.consent') }),
          'conflict',
          'not-allowed',
        );
        expect((await s.tokens.list({})).items).toHaveLength(0);
        expect((await auditRows()).items).toHaveLength(0);
      });

      it('lets exactly one of two concurrent consents win at the cap', async () => {
        const w = await world();
        const other = await cimd('https://other.example.test/meta.json');
        const res = await Promise.allSettled([
          s.oauth.consent(consentInput(w, { maxLiveDevices: 1 }), T0),
          s.oauth.consent(consentInput({ ...w, client: other }, { maxLiveDevices: 1 }), T0),
        ]);
        expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const lost = res.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        expect((lost.reason as StorageError).message).toBe('device-cap');
        expect(await s.tokens.countLive(w.user.id, 'device', T0)).toBe(1);
      });

      it('keeps one live device when the same client consents twice at once', async () => {
        const w = await world();
        await Promise.allSettled([
          s.oauth.consent(consentInput(w), T0),
          s.oauth.consent(consentInput(w), T0),
        ]);
        expect(await s.tokens.countLive(w.user.id, 'device', T0)).toBe(1);
      });
    });

    describe('redeemCode', () => {
      it('uses the code once, stores a pair capped by the device expiry, and returns the device', async () => {
        const w = await world();
        const input = consentInput(w);
        const { device } = await s.oauth.consent({ ...input, deviceExpiresAt: T0 + 2 * HOUR }, T0);
        const pair = pairOf(1, HOUR, 30 * DAY);
        const r = await s.oauth.redeemCode(input.code.hash, w.client.id, pair, T0 + MIN, {
          audit: audit('oauth.code', { userId: w.user.id }),
        });
        expect(r.outcome).toBe('redeemed');
        if (r.outcome !== 'redeemed') return;
        expect(r.device).toEqual(device);
        expect(r.code).toMatchObject({ hash: input.code.hash, usedAt: T0 + MIN, deviceId: device.id });
        expect(await s.oauth.getToken(pair.accessHash)).toEqual({
          hash: pair.accessHash,
          kind: 'access',
          deviceId: device.id,
          clientRowId: w.client.id,
          createdAt: T0 + MIN,
          expiresAt: T0 + HOUR,
        });
        expect(await s.oauth.getToken(pair.refreshHash)).toMatchObject({
          kind: 'refresh',
          createdAt: T0 + MIN,
          expiresAt: T0 + 2 * HOUR, // capped by the device
        });
        expect((await auditRows()).items.filter((x) => x.action === 'oauth.code')).toHaveLength(1);
      });

      it('answers invalid, writing nothing, for an unknown, expired or other client code or a dead device', async () => {
        const w = await world();
        const other = await cimd('https://other.example.test/meta.json');
        const input = consentInput(w);
        const { device } = await s.oauth.consent(input, T0);
        const calls = [
          s.oauth.redeemCode(hex(9), w.client.id, pairOf(1), T0 + MIN, { audit: audit('oauth.code') }),
          s.oauth.redeemCode(input.code.hash, other.id, pairOf(2), T0 + MIN, { audit: audit('oauth.code') }),
          s.oauth.redeemCode(input.code.hash, w.client.id, pairOf(3), T0 + 5 * MIN, {
            audit: audit('oauth.code'),
          }), // expired (>=)
        ];
        for (const r of await Promise.all(calls)) expect(r).toEqual({ outcome: 'invalid' });
        expect((await s.oauth.getCode(input.code.hash))?.usedAt).toBeUndefined();
        expect((await s.tokens.get(device.id))?.revokedAt).toBeUndefined(); // another client's try revokes nothing
        for (const n of [1, 2, 3]) expect(await s.oauth.getToken(pairOf(n).accessHash)).toBeUndefined();
        await s.tokens.revoke(device.id, T0 + 2);
        expect(await s.oauth.redeemCode(input.code.hash, w.client.id, pairOf(4), T0 + 3)).toEqual({
          outcome: 'invalid',
        });
        expect((await auditRows()).items).toHaveLength(0);
      });

      it('answers reused for a used code and revokes the device and its pair', async () => {
        const w = await world();
        const c = await connect(w);
        const again = await s.oauth.redeemCode(c.input.code.hash, w.client.id, pairOf(77), T0 + 2 * MIN);
        expect(again).toEqual({ outcome: 'reused', deviceId: c.device.id });
        expect((await s.tokens.get(c.device.id))?.revokedAt).toBe(T0 + 2 * MIN);
        expect(await s.oauth.access(c.pair.accessHash, 'harbor-ops', T0 + 3 * MIN)).toBeUndefined();
        expect(await s.oauth.getToken(pairOf(77).accessHash)).toBeUndefined();
      });

      it('lets exactly one of two concurrent redemptions win', async () => {
        const w = await world();
        const input = consentInput(w);
        await s.oauth.consent(input, T0);
        const res = await Promise.all([
          s.oauth.redeemCode(input.code.hash, w.client.id, pairOf(1), T0 + MIN),
          s.oauth.redeemCode(input.code.hash, w.client.id, pairOf(2), T0 + MIN),
        ]);
        expect(res.map((r) => r.outcome).sort()).toEqual(['redeemed', 'reused']);
        const winner = pairOf(res.findIndex((r) => r.outcome === 'redeemed') + 1);
        expect(await s.oauth.getToken(winner.accessHash)).toBeDefined();
        const loser = pairOf(res.findIndex((r) => r.outcome === 'reused') + 1);
        expect(await s.oauth.getToken(loser.accessHash)).toBeUndefined();
      });
    });

    describe('rotate', () => {
      it('rotates a live refresh token: marks it, stores the new pair capped by the device', async () => {
        const w = await world();
        const input = consentInput(w);
        const { device } = await s.oauth.consent({ ...input, deviceExpiresAt: T0 + 3 * HOUR }, T0);
        const first = pairOf(1);
        await s.oauth.redeemCode(input.code.hash, w.client.id, first, T0);
        const next = pairOf(2, HOUR, 30 * DAY);
        const r = await s.oauth.rotate(first.refreshHash, w.client.id, next, grace, nowAt);
        expect(r).toEqual({ outcome: 'rotated', device });
        expect(await s.oauth.getToken(first.refreshHash)).toMatchObject({
          rotatedAt: nowAt,
          graceSealed: grace.sealed,
          graceUntil: grace.until,
        });
        expect(await s.oauth.getToken(next.refreshHash)).toMatchObject({
          kind: 'refresh',
          expiresAt: T0 + 3 * HOUR,
        });
        expect(await s.oauth.access(next.accessHash, 'harbor-ops', nowAt)).toBeDefined();
      });

      it('answers grace with the sealed pair within the window, then replay (device revoked, audited) after it', async () => {
        const w = await world();
        const c = await connect(w);
        const next = pairOf(50);
        await s.oauth.rotate(c.pair.refreshHash, w.client.id, next, grace, nowAt);
        const again = await s.oauth.rotate(
          c.pair.refreshHash,
          w.client.id,
          pairOf(51),
          grace,
          nowAt + 29_000,
          {
            replayAudit: audit('oauth.replay'),
          },
        );
        expect(again).toMatchObject({
          outcome: 'grace',
          graceSealed: grace.sealed,
          device: { id: c.device.id },
        });
        expect(await s.oauth.getToken(pairOf(51).accessHash)).toBeUndefined();
        expect((await auditRows()).items).toHaveLength(0);
        // At the window's end it is a replay.
        const replay = await s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(52), grace, grace.until, {
          replayAudit: audit('oauth.replay', { at: grace.until, targetId: c.device.id }),
        });
        expect(replay).toEqual({ outcome: 'replay', deviceId: c.device.id });
        expect((await s.tokens.get(c.device.id))?.revokedAt).toBe(grace.until);
        expect(await s.oauth.access(next.accessHash, 'harbor-ops', grace.until)).toBeUndefined();
        expect(await s.oauth.getToken(pairOf(52).accessHash)).toBeUndefined();
        const logged = (await auditRows()).items;
        expect(logged.map((r) => r.action)).toEqual(['oauth.replay']);
        // The family is dead: the newest refresh token is invalid now, and a further replay writes nothing.
        expect(
          await s.oauth.rotate(next.refreshHash, w.client.id, pairOf(53), grace, grace.until + 1),
        ).toEqual({ outcome: 'invalid' });
        expect(
          await s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(54), grace, grace.until + 2, {
            replayAudit: audit('oauth.replay'),
          }),
        ).toEqual({ outcome: 'invalid' });
        expect((await auditRows()).items).toHaveLength(1);
      });

      it('gives no grace once the new token was used: an old one does not lead to the newest', async () => {
        const w = await world();
        const c = await connect(w);
        const second = pairOf(80);
        await s.oauth.rotate(c.pair.refreshHash, w.client.id, second, grace, nowAt);
        await s.oauth.rotate(second.refreshHash, w.client.id, pairOf(81), grace, nowAt + 1_000);
        expect(
          await s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(82), grace, nowAt + 2_000),
        ).toEqual({ outcome: 'invalid' });
        // The one just replaced still gets its answer again.
        expect(
          (await s.oauth.rotate(second.refreshHash, w.client.id, pairOf(83), grace, nowAt + 2_000)).outcome,
        ).toBe('grace');
        expect((await s.tokens.get(c.device.id))?.revokedAt).toBeUndefined();
      });

      it('answers invalid, writing nothing, for unknown, access, expired, other-client and dead-device tokens', async () => {
        const w = await world();
        const other = await cimd('https://other.example.test/meta.json');
        const c = await connect(w);
        const tries = [
          s.oauth.rotate(hex(9), w.client.id, pairOf(60), grace, nowAt),
          s.oauth.rotate(c.pair.accessHash, w.client.id, pairOf(61), grace, nowAt),
          s.oauth.rotate(c.pair.refreshHash, other.id, pairOf(62), grace, nowAt, {
            replayAudit: audit('oauth.replay'),
          }),
          s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(63), grace, T0 + 31 * DAY),
        ];
        for (const r of await Promise.all(tries)) expect(r).toEqual({ outcome: 'invalid' });
        expect((await s.oauth.getToken(c.pair.refreshHash))?.rotatedAt).toBeUndefined();
        for (const n of [60, 61, 62, 63])
          expect(await s.oauth.getToken(pairOf(n).accessHash)).toBeUndefined();
        await s.tokens.revoke(c.device.id, nowAt);
        expect(await s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(64), grace, nowAt + 1)).toEqual({
          outcome: 'invalid',
        });
        expect((await auditRows()).items).toHaveLength(0);
      });

      it('lets exactly one of two concurrent rotations rotate; the other gets the grace pair', async () => {
        const w = await world();
        const c = await connect(w);
        const res = await Promise.all([
          s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(70), grace, nowAt),
          s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(71), grace, nowAt),
        ]);
        expect(res.map((r) => r.outcome).sort()).toEqual(['grace', 'rotated']);
        const won = res.findIndex((r) => r.outcome === 'rotated');
        expect(await s.oauth.getToken(pairOf(70 + won).refreshHash)).toBeDefined();
        expect(await s.oauth.getToken(pairOf(70 + (1 - won)).refreshHash)).toBeUndefined();
        expect((await s.tokens.get(c.device.id))?.revokedAt).toBeUndefined();
      });
    });

    describe('revokeByToken', () => {
      it('revokes the family by an access or a refresh token of the right client only', async () => {
        const w = await world();
        const other = await cimd('https://other.example.test/meta.json');
        const c = await connect(w);
        expect(
          await s.oauth.revokeByToken(c.pair.refreshHash, other.id, nowAt, { audit: audit('oauth.revoke') }),
        ).toBe(false);
        expect(
          await s.oauth.revokeByToken(hex(9), w.client.id, nowAt, { audit: audit('oauth.revoke') }),
        ).toBe(false);
        expect((await s.tokens.get(c.device.id))?.revokedAt).toBeUndefined();
        expect(
          await s.oauth.revokeByToken(c.pair.accessHash, w.client.id, nowAt, {
            audit: audit('oauth.revoke', { targetId: c.device.id }),
          }),
        ).toBe(true);
        expect((await s.tokens.get(c.device.id))?.revokedAt).toBe(nowAt);
        expect(await s.oauth.access(c.pair.accessHash, 'harbor-ops', nowAt)).toBeUndefined();
        expect(await s.oauth.revokeByToken(c.pair.refreshHash, w.client.id, nowAt + 1)).toBe(false);
        expect((await auditRows()).items.map((r) => r.action)).toEqual(['oauth.revoke']);
      });
    });

    describe('access', () => {
      it('resolves the same rows as a device token, for the right workspace only', async () => {
        const w = await world();
        const c = await connect(w);
        await s.tokens.create(
          { kind: 'device', userId: w.user.id, workspaceId: w.ws.id, name: 'laptop', hash: hex(1) },
          T0,
        );
        const row = await s.oauth.access(c.pair.accessHash, 'harbor-ops', nowAt);
        const personal = await s.access(hex(1), 'harbor-ops', nowAt);
        expect(row).toEqual({ ...personal, token: c.device });
        expect(row?.credential?.id).toBe('crd_shared');
        expect(row?.store.id).toBe(w.ws.storeId);
        // The audience: another workspace's slug, an unknown slug, a refresh token and the device hash do not open it.
        const other = await s.workspaces.create(
          {
            slug: 'other-ws',
            name: 'Other',
            storeId: w.ws.storeId,
            mode: 'personal',
            packs: [],
            customerData: false,
          },
          T0,
        );
        await s.grants.create(
          { workspaceId: other.id, userId: w.user.id, packs: [], extensions: [], customerData: false },
          T0,
        );
        expect(await s.oauth.access(c.pair.accessHash, 'other-ws', nowAt)).toBeUndefined();
        expect(await s.oauth.access(c.pair.accessHash, 'nope', nowAt)).toBeUndefined();
        expect(await s.oauth.access(c.pair.refreshHash, 'harbor-ops', nowAt)).toBeUndefined();
        expect(await s.oauth.access(c.input.deviceHash, 'harbor-ops', nowAt)).toBeUndefined();
        expect(await s.access(c.pair.accessHash, 'harbor-ops', nowAt)).toBeUndefined();
        // Expiry of the access token.
        expect(await s.oauth.access(c.pair.accessHash, 'harbor-ops', T0 + HOUR)).toBeUndefined();
      });

      it("carries the person's own store login in a personal workspace, like Storage.access", async () => {
        const w = await world();
        const mine = await s.workspaces.create(
          {
            slug: 'mine',
            name: 'Mine',
            storeId: w.ws.storeId,
            mode: 'personal',
            packs: [],
            customerData: false,
          },
          T0,
        );
        await s.grants.create(
          { workspaceId: mine.id, userId: w.user.id, packs: [], extensions: [], customerData: false },
          T0,
        );
        const input = { ...consentInput(w), workspaceId: mine.id, customerData: true };
        const { device } = await s.oauth.consent(input, T0);
        expect(device.customerData).toBe(true);
        await s.oauth.redeemCode(input.code.hash, w.client.id, pairOf(1), T0);
        const without = await s.oauth.access(pairOf(1).accessHash, 'mine', nowAt);
        expect(without?.credential).toBeUndefined();
        expect(without?.personal).toBeUndefined();
        const login = await s.personalCredentials.set(
          {
            id: 'pcr_ada',
            workspaceId: mine.id,
            userId: w.user.id,
            storeId: mine.storeId,
            authKind: 'bearer',
            sealed: SEALED,
            hint: 'abcd',
          },
          null,
          T0,
        );
        expect((await s.oauth.access(pairOf(1).accessHash, 'mine', nowAt))?.personal).toEqual(login);
      });
    });

    describe('a device dies with every existing revocation path', () => {
      const dead = async (c: Awaited<ReturnType<typeof connect>>, at: number) => {
        expect(await s.oauth.access(c.pair.accessHash, 'harbor-ops', at)).toBeUndefined();
        expect(
          await s.oauth.rotate(c.pair.refreshHash, c.device.oauthClientId ?? '', pairOf(900), grace, at),
        ).toEqual({ outcome: 'invalid' });
      };
      it('tokens.revoke', async () => {
        const w = await world();
        const c = await connect(w);
        expect(await s.oauth.access(c.pair.accessHash, 'harbor-ops', nowAt)).toBeDefined();
        await s.tokens.revoke(c.device.id, nowAt);
        await dead(c, nowAt);
      });
      it('grants.delete', async () => {
        const w = await world();
        const c = await connect(w);
        const grant = (await s.grants.list({ userId: w.user.id })).items[0];
        await s.grants.delete(grant?.id ?? '', nowAt);
        await dead(c, nowAt);
      });
      it('workspaces.delete', async () => {
        const w = await world();
        const c = await connect(w);
        await s.workspaces.delete(w.ws.id, nowAt);
        await dead(c, nowAt);
      });
      it('users.update disabling the person', async () => {
        const w = await world();
        const c = await connect(w);
        await s.users.update(
          w.user.id,
          { disabledAt: nowAt },
          { audit: audit('user.disable', { at: nowAt }) },
        );
        await dead(c, nowAt);
      });
      it('users.erase', async () => {
        const w = await world();
        const c = await connect(w);
        await s.users.erase(w.user.id, nowAt);
        await dead(c, nowAt);
        expect((await s.tokens.get(c.device.id))?.revokedAt).toBe(nowAt);
      });
      it('clients.disable', async () => {
        const w = await world();
        const c = await connect(w);
        await s.oauth.clients.disable(w.client.id, nowAt);
        await dead(c, nowAt);
      });
      it('expiry of the device', async () => {
        const w = await world();
        const c = await connect(w);
        expect(
          await s.oauth.access(c.pair.accessHash, 'harbor-ops', c.device.expiresAt ?? 0),
        ).toBeUndefined();
      });
    });

    describe('byIds, and the caps shared with personal tokens', () => {
      it('returns those that exist, at most 100 ids', async () => {
        const w = await world();
        const other = await cimd('https://other.example.test/meta.json');
        const found = await s.oauth.clients.byIds([other.id, 'ocl_none', w.client.id]);
        expect(found.map((c) => c.id).sort()).toEqual([other.id, w.client.id].sort());
        expect(await s.oauth.clients.byIds([])).toEqual([]);
        const many = Array.from({ length: 100 }, (_, n) => `ocl_${n}`);
        expect(await s.oauth.clients.byIds(many)).toEqual([]);
        await rejectsWith(s.oauth.clients.byIds([...many, 'ocl_x']), 'invalid');
      });

      it('counts the devices of apps toward the cap of tokens.create', async () => {
        const w = await world();
        await connect(w);
        const make = (maxLive: number) =>
          s.tokens.create(
            { kind: 'device', userId: w.user.id, workspaceId: w.ws.id, name: 'laptop', hash: hex(1) },
            T0,
            { maxLive },
          );
        await rejectsWith(make(1), 'conflict');
        await make(2);
      });

      it('never makes the device of an app through tokens.create', async () => {
        const w = await world();
        await rejectsWith(
          s.tokens.create(
            {
              kind: 'device',
              userId: w.user.id,
              workspaceId: w.ws.id,
              name: 'app',
              hash: hex(1),
              oauthClientId: w.client.id,
            },
            T0,
          ),
          'invalid',
        );
      });

      it('does not take over a registered client with a document of the same id', async () => {
        await s.oauth.clients.registerDcr(
          { clientId: 'dcr_x', redirectUris: ['http://127.0.0.1/cb'], authMethod: 'none' },
          T0,
        );
        await rejectsWith(cimd('dcr_x'), 'conflict');
      });
    });

    describe('races', () => {
      /** Whatever the order was, nothing opens the workspace afterwards. */
      const nothingOpens = async (hashes: readonly string[], at: number) => {
        for (const h of hashes) expect(await s.oauth.access(h, 'harbor-ops', at)).toBeUndefined();
      };

      it('a disable of the person against a redemption and against a rotation', async () => {
        const w = await world();
        const input = consentInput(w);
        await s.oauth.consent(input, T0);
        const other = await connect({ ...w, client: await cimd('https://other.example.test/meta.json') });
        const pair = pairOf(1);
        const later = pairOf(2);
        await Promise.all([
          s.oauth.redeemCode(input.code.hash, w.client.id, pair, T0 + MIN),
          s.users.update(w.user.id, { disabledAt: T0 + MIN }),
          s.oauth.rotate(other.pair.refreshHash, other.device.oauthClientId ?? '', later, grace, T0 + MIN),
        ]);
        // Whichever came first, nothing opens the workspace and nothing more is issued.
        await nothingOpens([pair.accessHash, other.pair.accessHash, later.accessHash], T0 + 2 * MIN);
        for (const [hash, client] of [
          [pair.refreshHash, w.client.id],
          [later.refreshHash, other.device.oauthClientId ?? ''],
        ] as const)
          expect(await s.oauth.rotate(hash, client, pairOf(next()), grace, T0 + 2 * MIN)).toEqual({
            outcome: 'invalid',
          });
      });

      it('gives a disabled person neither a redemption, a rotation nor the grace pair', async () => {
        const w = await world();
        const c = await connect(w);
        const input = consentInput({ ...w, client: await cimd('https://other.example.test/meta.json') });
        await s.oauth.consent(input, T0);
        await s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(80), grace, nowAt);
        await s.users.update(w.user.id, { disabledAt: nowAt });
        for (const [hash, n] of [
          [c.pair.refreshHash, 81],
          [pairOf(80).refreshHash, 82],
        ] as const)
          expect(await s.oauth.rotate(hash, w.client.id, pairOf(n), grace, nowAt + 1)).toEqual({
            outcome: 'invalid',
          });
        expect(await s.oauth.redeemCode(input.code.hash, input.clientRowId, pairOf(83), T0 + MIN)).toEqual({
          outcome: 'invalid',
        });
      });

      it('a consent against the revocation of the device it replaces', async () => {
        const w = await world();
        const first = await connect(w);
        const input = consentInput(w);
        const [made] = await Promise.all([
          s.oauth.consent(input, nowAt),
          s.tokens.revoke(first.device.id, nowAt),
        ]);
        expect((await s.tokens.get(first.device.id))?.revokedAt).toBe(nowAt);
        expect(made.device.revokedAt).toBeUndefined();
        await nothingOpens([first.pair.accessHash], nowAt);
      });

      it('a disable of the client against a consent, in both orders', async () => {
        const w = await world();
        const other = await cimd('https://other.example.test/meta.json');
        const [refused] = await Promise.allSettled([
          (async () => {
            const disabled = s.oauth.clients.disable(w.client.id, nowAt);
            await s.oauth.consent(consentInput(w), nowAt);
            await disabled;
          })(),
        ]);
        expect(refused?.status).toBe('rejected');
        await Promise.all([
          s.oauth.consent(consentInput({ ...w, client: other }), nowAt),
          s.oauth.clients.disable(other.id, nowAt),
        ]);
        expect(await s.tokens.countLive(w.user.id, 'device', nowAt)).toBe(0);
      });

      it('two uses of one code at once end the device and leave nothing that opens', async () => {
        const w = await world();
        const input = consentInput(w);
        const { device } = await s.oauth.consent(input, T0);
        await Promise.all([
          s.oauth.redeemCode(input.code.hash, w.client.id, pairOf(1), T0 + MIN),
          s.oauth.redeemCode(input.code.hash, w.client.id, pairOf(2), T0 + MIN),
        ]);
        expect((await s.tokens.get(device.id))?.revokedAt).toBe(T0 + MIN);
        await nothingOpens([pairOf(1).accessHash, pairOf(2).accessHash], T0 + 2 * MIN);
      });

      it('two replays at once revoke once and audit once', async () => {
        const w = await world();
        const c = await connect(w);
        await s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(80), grace, nowAt);
        const replay = (n: number) =>
          s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(n), grace, grace.until, {
            replayAudit: audit('oauth.replay'),
          });
        const res = await Promise.all([replay(81), replay(82)]);
        expect(res.map((r) => r.outcome).sort()).toEqual(['invalid', 'replay']);
        expect((await auditRows()).items.map((r) => r.action)).toEqual(['oauth.replay']);
      });
    });

    describe('sealed grace pairs', () => {
      const blob = async (hash: string) => (await s.oauth.getToken(hash))?.graceSealed;

      it('are cleared by purge as soon as the window is over, whatever `before` is; the row stays', async () => {
        const w = await world();
        const c = await connect(w);
        await s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(80), grace, nowAt);
        expect(await blob(c.pair.refreshHash)).toBe(grace.sealed);
        expect(await s.oauth.purge(grace.until - 1, 0, 0, 100)).toBe(0);
        expect(await blob(c.pair.refreshHash)).toBe(grace.sealed);
        expect(await s.oauth.purge(grace.until, 0, 0, 100)).toBe(0); // nothing deleted, `before` far in the past
        const row = await s.oauth.getToken(c.pair.refreshHash);
        expect(row).toBeDefined();
        expect(row?.graceSealed).toBeUndefined();
        expect(row?.graceUntil).toBe(grace.until);
        // Without the blob the old token is a replay, not a grace answer.
        expect(
          await s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(81), grace, grace.until + 1),
        ).toMatchObject({ outcome: 'replay' });
      });

      it('are cleared by the next rotation of the same device, and only of that one', async () => {
        const w = await world();
        const c = await connect(w);
        const other = await connect({ ...w, client: await cimd('https://c2.example.test/meta.json') });
        const grace2 = { sealed: 'c2VhbGVkMg', until: nowAt + 30_001 };
        await s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(80), grace, nowAt);
        await s.oauth.rotate(
          other.pair.refreshHash,
          other.device.oauthClientId ?? '',
          pairOf(81),
          grace,
          nowAt,
        );
        await s.oauth.rotate(pairOf(80).refreshHash, w.client.id, pairOf(82), grace2, nowAt + 1);
        // The first window is open, but whoever had the second token has its answer: only the last pair stays.
        expect(await blob(c.pair.refreshHash)).toBeUndefined();
        expect(await blob(pairOf(80).refreshHash)).toBe(grace2.sealed);
        expect(await s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(83), grace, nowAt + 2)).toEqual({
          outcome: 'invalid',
        });
        await s.oauth.rotate(pairOf(82).refreshHash, w.client.id, pairOf(84), grace2, grace.until);
        expect(await blob(pairOf(80).refreshHash)).toBeUndefined();
        expect(await blob(pairOf(82).refreshHash)).toBe(grace2.sealed);
        expect(await blob(other.pair.refreshHash)).toBe(grace.sealed);
      });

      it('are cleared when the device is revoked: by token, by replay, by client disable, by code reuse, by consent', async () => {
        const w = await world();
        const rotated = async (client: OAuthClientRecord, n: number) => {
          const c = await connect({ ...w, client }, n);
          await s.oauth.rotate(c.pair.refreshHash, client.id, pairOf(n + 500), grace, nowAt);
          expect(await blob(c.pair.refreshHash)).toBe(grace.sealed);
          return { ...c, client };
        };
        const byToken = await rotated(w.client, 1);
        expect(await s.oauth.revokeByToken(pairOf(501).accessHash, byToken.client.id, nowAt + 1)).toBe(true);
        expect(await blob(byToken.pair.refreshHash)).toBeUndefined();

        const byDisable = await rotated(await cimd('https://d.example.test/meta.json'), 2);
        expect(await s.oauth.clients.disable(byDisable.client.id, nowAt + 1)).toBe(true);
        expect(await blob(byDisable.pair.refreshHash)).toBeUndefined();

        const byReuse = await rotated(await cimd('https://e.example.test/meta.json'), 3);
        expect(
          await s.oauth.redeemCode(byReuse.input.code.hash, byReuse.client.id, pairOf(950), nowAt + 1),
        ).toEqual({ outcome: 'reused', deviceId: byReuse.device.id });
        expect(await blob(byReuse.pair.refreshHash)).toBeUndefined();

        // Consent again for the same client and workspace: the replaced device loses its blob.
        const byConsent = await rotated(await cimd('https://f.example.test/meta.json'), 4);
        await s.oauth.consent(consentInput({ ...w, client: byConsent.client }), nowAt + 1);
        expect((await s.tokens.get(byConsent.device.id))?.revokedAt).toBe(nowAt + 1);
        expect(await blob(byConsent.pair.refreshHash)).toBeUndefined();

        // Replay: a second rotation inside the first window keeps both blobs; a replay of the first token after its
        // window revokes the device, and the second (still open) blob goes with it.
        const byReplay = await connect({ ...w, client: await cimd('https://g.example.test/meta.json') }, 5);
        const cid = byReplay.device.oauthClientId ?? '';
        const grace2 = { sealed: 'c2VhbGVkMg', until: grace.until + 60_000 };
        await s.oauth.rotate(byReplay.pair.refreshHash, cid, pairOf(600), grace, nowAt);
        await s.oauth.rotate(pairOf(600).refreshHash, cid, pairOf(601), grace2, nowAt + 1);
        expect(await blob(pairOf(600).refreshHash)).toBe(grace2.sealed);
        expect(
          await s.oauth.rotate(byReplay.pair.refreshHash, cid, pairOf(602), grace, grace.until + 1),
        ).toMatchObject({ outcome: 'replay' });
        expect(await blob(pairOf(600).refreshHash)).toBeUndefined();
        expect(await blob(byReplay.pair.refreshHash)).toBeUndefined();
      });
    });

    describe('purge', () => {
      it('deletes expired and used codes, dead tokens and unused DCR clients, at most max of each kind', async () => {
        const w = await world();
        const live = await connect(w); // code used, pair live
        const unusedCode = consentInput({ ...w, client: await cimd('https://c2.example.test/meta.json') });
        await s.oauth.consent(unusedCode, T0); // code unused, expires T0 + 5 min
        const old = await s.oauth.clients.registerDcr(
          { clientId: 'dcr_old', redirectUris: ['http://127.0.0.1/cb'], authMethod: 'none' },
          T0,
        );
        await s.oauth.clients.registerDcr(
          { clientId: 'dcr_new', redirectUris: ['http://127.0.0.1/cb'], authMethod: 'none' },
          T0 + DAY,
        );
        // Rotate once so there is a rotated refresh token.
        await s.oauth.rotate(live.pair.refreshHash, w.client.id, pairOf(80), grace, nowAt);

        // Nothing is dead yet (before = T0); codes are kept until dead for the retention, not just expired.
        expect(await s.oauth.purge(T0 + MIN, T0, T0, 100)).toBe(0);
        expect(await s.oauth.purge(T0 + 10 * MIN, T0, T0, 100)).toBe(0);
        expect(await s.oauth.getCode(live.input.code.hash)).toBeDefined();
        // Once `before` passes the code window: the used code and the unused expired code go; tokens stay.
        const n1 = await s.oauth.purge(T0 + 10 * MIN, T0 + 6 * MIN, T0 - 1, 100);
        expect(n1).toBe(2);
        expect(await s.oauth.getCode(live.input.code.hash)).toBeUndefined();
        expect(await s.oauth.getCode(unusedCode.code.hash)).toBeUndefined();
        expect(await s.oauth.getToken(live.pair.refreshHash)).toBeDefined();
        // The old DCR client goes once `unusedDcrBefore` passes it; the rotated token stays while it could come back.
        const n2 = await s.oauth.purge(T0 + 11 * MIN, grace.until + 1, T0 + 1, 100);
        expect(n2).toBe(1);
        expect(await s.oauth.getToken(live.pair.refreshHash)).toBeDefined();
        expect(await s.oauth.getToken(pairOf(80).refreshHash)).toBeDefined();
        expect(await s.oauth.clients.get(old.id)).toBeUndefined();
        expect(await s.oauth.clients.byClientId('dcr_new')).toBeDefined();
        expect(await s.oauth.clients.get(w.client.id)).toBeDefined();
        // A DCR client with a device is never "unused".
        const dcr = await s.oauth.clients.byClientId('dcr_new');
        await s.oauth.consent(consentInput({ ...w, client: dcr as OAuthClientRecord }), T0 + 2 * DAY);
        await s.oauth.purge(T0 + 3 * DAY, T0, T0 + 3 * DAY, 100);
        expect(await s.oauth.clients.byClientId('dcr_new')).toBeDefined();
        await rejectsWith(s.oauth.purge(T0, T0, T0, 0), 'invalid');
      });

      it('deletes the tokens of a revoked device only once it is dead before `before`, and honours max', async () => {
        const w = await world();
        const cs = [await connect(w)];
        const c2 = await cimd('https://c2.example.test/meta.json');
        const c3 = await cimd('https://c3.example.test/meta.json');
        cs.push(await connect({ ...w, client: c2 }));
        cs.push(await connect({ ...w, client: c3 }));
        for (const c of cs) await s.tokens.revoke(c.device.id, T0 + HOUR);
        // The three used codes go first (expired); the tokens wait for `before` to pass the revocation (strictly).
        expect(await s.oauth.purge(T0 + 2 * HOUR, T0 + HOUR, T0, 100)).toBe(3);
        expect(await s.oauth.purge(T0 + 2 * HOUR, T0 + HOUR, T0, 100)).toBe(0);
        // 6 tokens, at most 4 per call.
        expect(await s.oauth.purge(T0 + 2 * HOUR, T0 + HOUR + 1, T0, 4)).toBe(4);
        expect(await s.oauth.purge(T0 + 2 * HOUR, T0 + HOUR + 1, T0, 4)).toBe(2);
        for (const c of cs) expect(await s.oauth.getToken(c.pair.accessHash)).toBeUndefined();
      });

      it('keeps a code until dead for the retention, so a late second use still revokes its device', async () => {
        const w = await world();
        const c = await connect(w); // code used at T0 + 1 min, expires T0 + 5 min
        // Ten minutes in, a purge whose cutoff is older than the code leaves it.
        await s.oauth.purge(T0 + 10 * MIN, T0, T0, 100);
        expect(await s.oauth.getCode(c.input.code.hash)).toBeDefined();
        const again = await s.oauth.redeemCode(c.input.code.hash, w.client.id, pairOf(950), T0 + 10 * MIN);
        expect(again).toEqual({ outcome: 'reused', deviceId: c.device.id });
        expect((await s.tokens.get(c.device.id))?.revokedAt).toBe(T0 + 10 * MIN);
        expect(await s.oauth.access(c.pair.accessHash, 'harbor-ops', T0 + 10 * MIN)).toBeUndefined();
      });

      it('deletes a DCR client only if it was never consented to', async () => {
        const w = await world();
        const reg = (id: string) =>
          s.oauth.clients.registerDcr(
            { clientId: id, redirectUris: ['http://127.0.0.1/cb'], authMethod: 'none' },
            T0,
          );
        const never = await reg('dcr_never');
        const used = (await reg('dcr_used')) as OAuthClientRecord;
        const consented = await s.oauth.consent(consentInput({ ...w, client: used }), T0 + MIN);
        expect((await s.oauth.clients.get(used.id))?.lastUsedAt).toBe(T0 + MIN);
        // The device is revoked and purged for good; the client row stays, since a person did consent to it.
        await s.tokens.revoke(consented.device.id, T0 + 2 * MIN);
        await s.oauth.purge(T0 + HOUR, T0 + HOUR, T0, 100);
        expect(await s.tokens.purge(T0 + HOUR, 10)).toBe(1);
        await s.oauth.purge(T0 + 2 * DAY, T0, T0 + DAY, 100);
        expect(await s.oauth.clients.get(never.id)).toBeUndefined();
        expect(await s.oauth.clients.get(used.id)).toBeDefined();
        // Until it has rested for the retention: there is a cap, and nothing else would free its place.
        await s.oauth.purge(T0 + 3 * DAY, T0 + 2 * DAY, T0 + DAY, 100);
        expect(await s.oauth.clients.get(used.id)).toBeUndefined();
        // A refused consent does not count as a use.
        const other = await reg('dcr_refused');
        await s.oauth.clients.disable(other.id, T0 + 1);
        await rejectsWith(s.oauth.consent(consentInput({ ...w, client: other }), T0 + MIN), 'conflict');
        expect((await s.oauth.clients.get(other.id))?.lastUsedAt).toBeUndefined();
      });

      it('ends an approval that nobody can use any more, and frees its place', async () => {
        const w = await world();
        const unused = await s.oauth.consent(consentInput(w), T0);
        await s.oauth.purge(T0 + 4 * MIN, T0 - DAY, T0 - DAY, 100);
        expect((await s.tokens.get(unused.device.id))?.revokedAt).toBeUndefined();
        await s.oauth.purge(T0 + 6 * MIN, T0 - DAY, T0 - DAY, 100);
        expect((await s.tokens.get(unused.device.id))?.revokedAt).toBe(T0 + 6 * MIN);

        const c = await connect(w);
        const ends = (await s.oauth.getToken(c.pair.refreshHash))?.expiresAt as number;
        await s.oauth.purge(ends - 1, T0 - DAY, T0 - DAY, 100);
        expect((await s.tokens.get(c.device.id))?.revokedAt).toBeUndefined();
        await s.oauth.purge(ends, T0 - DAY, T0 - DAY, 100);
        expect((await s.tokens.get(c.device.id))?.revokedAt).toBe(ends);
      });

      it('finds a replay for as long as the token would have lived, however short the retention is', async () => {
        const w = await world();
        const c = await connect(w);
        const ends = (await s.oauth.getToken(c.pair.refreshHash))?.expiresAt as number;
        const newer = { ...pairOf(970), refreshExpiresAt: ends + DAY };
        await s.oauth.rotate(c.pair.refreshHash, w.client.id, newer, grace, nowAt);
        await s.oauth.purge(ends - 1, ends - 1, T0, 100);
        const late = await s.oauth.rotate(c.pair.refreshHash, w.client.id, pairOf(971), grace, ends - 1);
        expect(late).toEqual({ outcome: 'replay', deviceId: c.device.id });
      });

      it('takes a name of 60 characters outside the basic plane', async () => {
        const w = await world();
        const { device } = await s.oauth.consent(
          { ...consentInput(w), deviceName: '\u{1f98a}'.repeat(60) },
          T0,
        );
        expect(Array.from(device.name)).toHaveLength(60);
      });

      it('purges idle CIMD clients without a device, keeping used, disabled and device-holding ones', async () => {
        const w = await world();
        await s.oauth.consent(consentInput(w), T0); // world's client holds a device
        const idle = await cimd('https://idle.example.test/meta.json');
        const disabled = await cimd('https://disabled.example.test/meta.json');
        await s.oauth.clients.disable(disabled.id, T0 + 1);
        const touched = await cimd('https://touched.example.test/meta.json');
        await s.oauth.clients.touch(touched.id, T0 + 2 * DAY);
        expect(await s.oauth.purge(T0 + DAY, T0, T0, 100)).toBe(0); // nothing older than `before` yet
        // The expired code of the consent above goes too.
        expect(await s.oauth.purge(T0 + 3 * DAY, T0 + DAY, T0, 100)).toBe(2);
        expect(await s.oauth.clients.get(idle.id)).toBeUndefined();
        expect(await s.oauth.clients.get(disabled.id)).toBeDefined();
        expect(await s.oauth.clients.get(touched.id)).toBeDefined();
        expect(await s.oauth.clients.get(w.client.id)).toBeDefined();
        // Later the touched one is idle too; `max` bounds the batch. The device-holding client and the disabled one stay.
        for (const n of [1, 2, 3]) await cimd(`https://bulk${n}.example.test/meta.json`);
        expect(await s.oauth.purge(T0 + 9 * DAY, T0 + 8 * DAY, T0, 2)).toBe(2);
        expect(await s.oauth.purge(T0 + 9 * DAY, T0 + 8 * DAY, T0, 2)).toBe(2);
        expect(await s.oauth.purge(T0 + 9 * DAY, T0 + 8 * DAY, T0, 2)).toBe(0);
        expect(await s.oauth.clients.get(touched.id)).toBeUndefined();
        expect(await s.oauth.clients.get(disabled.id)).toBeDefined();
        expect(await s.oauth.clients.get(w.client.id)).toBeDefined();
      });

      it('tokens.purge keeps a device until oauth.purge has removed what points at it', async () => {
        const w = await world();
        const c = await connect(w);
        const live = await connect({ ...w, client: await cimd('https://c2.example.test/meta.json') });
        await s.tokens.revoke(c.device.id, T0 + HOUR);
        const personal = await s.tokens.create(
          { kind: 'device', userId: w.user.id, workspaceId: w.ws.id, name: 'laptop', hash: hex(1) },
          T0,
        );
        await s.tokens.revoke(personal.id, T0 + HOUR);
        // The blocked device does not take the place of the other one in a small batch, and nothing fails.
        expect(await s.tokens.purge(T0 + 2 * HOUR, 1)).toBe(1);
        expect(await s.tokens.purge(T0 + 2 * HOUR, 10)).toBe(0);
        expect(await s.tokens.get(personal.id)).toBeUndefined();
        expect(await s.tokens.get(c.device.id)).toBeDefined();
        await s.oauth.purge(T0 + 2 * HOUR, T0 + 2 * HOUR, T0, 100);
        expect(await s.oauth.getToken(c.pair.accessHash)).toBeUndefined();
        expect(await s.oauth.getCode(c.input.code.hash)).toBeUndefined();
        expect(await s.tokens.purge(T0 + 2 * HOUR, 10)).toBe(1);
        expect(await s.tokens.get(c.device.id)).toBeUndefined();
        expect(await s.tokens.get(live.device.id)).toBeDefined();
        expect(await s.oauth.getToken(live.pair.refreshHash)).toBeDefined();
        // The client row stays and a new consent still works.
        await s.oauth.consent(consentInput(w), T0 + 3 * HOUR);
      });

      it('removes what a device that expired leaves, even tokens that would still be valid', async () => {
        const w = await world();
        const input = consentInput(w);
        const { device } = await s.oauth.consent({ ...input, deviceExpiresAt: T0 + 2 * MIN }, T0);
        const pair = pairOf(1);
        await s.oauth.redeemCode(input.code.hash, w.client.id, pair, T0 + MIN);
        expect((await s.oauth.getToken(pair.refreshHash))?.expiresAt).toBe(T0 + 2 * MIN);
        expect(await s.tokens.purge(T0 + HOUR, 10)).toBe(0);
        expect(await s.oauth.purge(T0 + HOUR, T0 + 3 * MIN, T0, 100)).toBe(3);
        expect(await s.tokens.purge(T0 + 3 * MIN, 10)).toBe(1);
        expect(await s.tokens.get(device.id)).toBeUndefined();
      });
    });
  });
}
