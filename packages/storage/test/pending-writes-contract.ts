// SPDX-License-Identifier: Apache-2.0
// The contract of the pending writes (ADR-0023), run on every adapter: who sees one, what each switch stops, one claim
// and one only, the daily allowances, the audit rows, and what deleting a record takes with it. Data is invented.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type NewAuditRecord, type NewPendingWrite, newId, type Storage } from '../src/index.ts';
import type { StorageHandle } from './contract.ts';

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const hex = (n: number, length = 64): string => n.toString(16).padStart(length, '0');
const DIGEST = `sha256:${hex(1)}`;
const FINGERPRINT = hex(7);

const audit = (action: string): NewAuditRecord => ({ at: T0, kind: 'tool', action, outcome: 'ok' });

export function describePendingWritesContract(name: string, make: () => Promise<StorageHandle>): void {
  describe(`pending writes: ${name}`, () => {
    let s: Storage;
    let cleanup: (() => Promise<void>) | undefined;
    let n = 0;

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

    /** A person who may propose changes: every switch on, with a device token. */
    async function world() {
      n += 1;
      const user = await s.users.create(
        { name: `Person ${n}`, email: `p${n}@example.com`, role: 'member' },
        T0,
      );
      const store = await s.stores.create({ name: `shop${n}`, url: `https://s${n}.example.com/` }, T0);
      const credential = await s.credentials.create(
        {
          id: newId('crd'),
          storeId: store.id,
          name: 'main',
          authKind: 'bearer',
          sealed: { v: 1, kv: 1, dk: 'ZGs', iv: 'aXY', ct: 'Y3Q' },
          hint: 'abcd',
        },
        T0,
      );
      const workspace = await s.workspaces.create(
        {
          slug: `ws${n}`,
          name: 'Shop',
          storeId: store.id,
          mode: 'shared',
          credentialId: credential.id,
          packs: ['order-writes'],
          customerData: false,
          writes: true,
        },
        T0,
      );
      const grant = await s.grants.create(
        {
          workspaceId: workspace.id,
          userId: user.id,
          packs: ['order-writes'],
          extensions: [],
          customerData: false,
          writes: true,
        },
        T0,
      );
      const token = await s.tokens.create(
        {
          kind: 'device',
          userId: user.id,
          workspaceId: workspace.id,
          name: 'laptop',
          hash: hex(1000 + n),
          writes: true,
        },
        T0,
      );
      return { user, store, workspace, grant, token };
    }
    type World = Awaited<ReturnType<typeof world>>;

    let ids = 0;
    const input = (w: World, over: Partial<NewPendingWrite> = {}): NewPendingWrite => ({
      id: hex(++ids, 32),
      userId: w.user.id,
      tokenId: w.token.id,
      workspaceId: w.workspace.id,
      grantId: w.grant.id,
      tool: 'add_order_comment',
      pack: 'order-writes',
      experimental: false,
      connection: w.workspace.slug,
      operation: 'add-order-comment',
      fingerprint: FINGERPRINT,
      summary: 'Add a comment',
      changes: [{ label: 'Comment', after: 'Sent today' }],
      confirmations: [],
      notes: [],
      targets: ['42'],
      expiresAt: T0 + 10 * MIN,
      ...over,
    });
    const scopeOf = (w: World) => ({ userId: w.user.id, tokenId: w.token.id, workspaceId: w.workspace.id });
    const limitsOf = (w: World, perGrant = 20, perServer = 200) => ({
      grantId: w.grant.id,
      perGrant,
      perServer,
    });
    const propose = (w: World, over: Partial<NewPendingWrite> = {}, now = T0) =>
      s.pendingWrites.create(input(w, over), now, { maxPending: 5, audit: audit('write.proposed') });
    const decide = (w: World, id: string, via: 'panel' | 'client' = 'panel', limits = limitsOf(w)) =>
      s.pendingWrites.decide(id, scopeOf(w), 'approve', via, T0 + 1, limits, {
        audit: audit('write.approved'),
      });
    const claim = (w: World, id: string, fingerprint = FINGERPRINT, now = T0 + 2) =>
      s.pendingWrites.claim(id, scopeOf(w), fingerprint, now, { audit: audit('write.intent') });
    const actions = async () => (await s.audit.list({ limit: 100 })).items.map((r) => r.action).reverse();
    async function approved(w: World, over: Partial<NewPendingWrite> = {}) {
      const p = await propose(w, over);
      expect(await decide(w, p.id)).toBe('ok');
      return p;
    }

    it('keeps the switches of new and old records off', async () => {
      const w = await world();
      expect(w.workspace).toMatchObject({ writesExperimental: false, writeApproval: 'panel' });
      const other = await s.users.create({ name: 'Bo', email: 'bo@example.com', role: 'member' }, T0);
      const grant = await s.grants.create(
        { workspaceId: w.workspace.id, userId: other.id, packs: [], extensions: [], customerData: false },
        T0,
      );
      expect(grant.writes).toBe(false);
      const token = await s.tokens.create(
        { kind: 'device', userId: other.id, workspaceId: w.workspace.id, name: 'x', hash: hex(5) },
        T0,
      );
      expect(token.writes).toBeUndefined();
    });

    it('goes from proposal to outcome once, with its audit rows, and forgets the text', async () => {
      const w = await world();
      const p = await propose(w);
      expect(p).toMatchObject({ status: 'pending', targets: ['42'], experimental: false });
      expect(await claim(w, p.id)).toBe('not_approved');
      expect(await decide(w, p.id)).toBe('ok');
      expect(await decide(w, p.id)).toBe('not_pending');
      expect(await claim(w, p.id, hex(8))).toBe('mismatch');
      expect(await claim(w, p.id, FINGERPRINT, T0 + DAY)).toBe('expired');
      expect(await claim(w, p.id)).toBe('claimed');
      expect(await claim(w, p.id)).toBe('not_approved');
      expect((await s.pendingWrites.get(p.id, scopeOf(w)))?.summary).toBe('Add a comment');
      const done = () =>
        s.pendingWrites.finish(p.id, scopeOf(w), 'ok', null, T0 + 3, { audit: audit('write.outcome') });
      expect(await done()).toBe(true);
      expect(await done()).toBe(false);
      expect(await s.pendingWrites.get(p.id, scopeOf(w))).toMatchObject({
        status: 'done',
        outcome: 'ok',
        summary: '',
        changes: [],
        confirmations: [],
        notes: [],
        targets: ['42'],
      });
      expect(await actions()).toEqual(['write.proposed', 'write.approved', 'write.intent', 'write.outcome']);
    });

    it('gives a claim to one of two that ask at once', async () => {
      const w = await world();
      const p = await approved(w);
      const both = await Promise.all([claim(w, p.id), claim(w, p.id)]);
      expect(both.sort()).toEqual(['claimed', 'not_approved']);
      expect((await actions()).filter((a) => a === 'write.intent')).toHaveLength(1);
    });

    it('does not claim when the audit row cannot be written', async () => {
      const w = await world();
      const p = await approved(w);
      const broken = { ...audit('write.intent'), kind: 'nope' as never };
      await expect(
        s.pendingWrites.claim(p.id, scopeOf(w), FINGERPRINT, T0 + 2, { audit: broken }),
      ).rejects.toThrow();
      expect((await s.pendingWrites.get(p.id, scopeOf(w)))?.status).toBe('approved');
    });

    it('shows a pending write to its person, token and workspace only', async () => {
      const a = await world();
      const b = await world();
      const p = await propose(a);
      const wrong = [
        scopeOf(b),
        { ...scopeOf(a), userId: b.user.id },
        { ...scopeOf(a), tokenId: b.token.id },
        { ...scopeOf(a), workspaceId: b.workspace.id },
      ];
      for (const scope of wrong) {
        expect(await s.pendingWrites.get(p.id, scope)).toBeUndefined();
        expect(await s.pendingWrites.decide(p.id, scope, 'approve', 'panel', T0 + 1, limitsOf(a))).toBe(
          'not_pending',
        );
        expect(await s.pendingWrites.decide(p.id, scope, 'decline', 'panel', T0 + 1, limitsOf(a))).toBe(
          'not_pending',
        );
      }
      expect(await decide(a, p.id)).toBe('ok');
      for (const scope of wrong) {
        expect(
          await s.pendingWrites.claim(p.id, scope, FINGERPRINT, T0 + 2, { audit: audit('write.intent') }),
        ).toBe('not_approved');
        expect(await s.pendingWrites.finish(p.id, scope, 'ok', null, T0 + 3)).toBe(false);
      }
      expect(await s.pendingWrites.listPending(b.user.id, T0)).toEqual([]);
    });

    it('lists what waits for a person, and declining empties it', async () => {
      const w = await world();
      const p = await propose(w);
      expect((await s.pendingWrites.listPending(w.user.id, T0)).map((x) => x.id)).toEqual([p.id]);
      expect(await s.pendingWrites.listPending(w.user.id, T0 + DAY)).toEqual([]);
      expect(
        await s.pendingWrites.decide(p.id, scopeOf(w), 'decline', 'panel', T0 + 1, limitsOf(w), {
          audit: audit('write.declined'),
        }),
      ).toBe('ok');
      expect(await s.pendingWrites.get(p.id, scopeOf(w))).toMatchObject({ status: 'declined', summary: '' });
      expect(await decide(w, p.id)).toBe('not_pending');
    });

    it('lets a person have only so many waiting', async () => {
      const w = await world();
      for (let i = 0; i < 5; i++) await propose(w);
      await expect(propose(w)).rejects.toMatchObject({ message: 'pending-cap' });
      expect(await s.pendingWrites.listPending(w.user.id, T0)).toHaveLength(5);
      expect((await actions()).filter((a) => a === 'write.proposed')).toHaveLength(5);
    });

    const switches: Array<[string, (w: World) => Promise<unknown>]> = [
      ['the workspace switch', (w) => s.workspaces.update(w.workspace.id, { writes: false })],
      ['the pack of the workspace', (w) => s.workspaces.update(w.workspace.id, { packs: [] })],
      ['the grant switch', (w) => s.grants.update(w.grant.id, { writes: false })],
      ['the pack of the grant', (w) => s.grants.update(w.grant.id, { packs: [] })],
    ];
    it.each(switches)('stops at %s: no proposal, no approval, no claim', async (_name, off) => {
      const waiting = await world();
      const p = await propose(waiting);
      await off(waiting);
      expect(await decide(waiting, p.id)).toBe('writes_off');
      await expect(propose(waiting)).rejects.toMatchObject({ message: 'writes-off' });

      const ready = await world();
      const q = await approved(ready);
      await off(ready);
      expect(await claim(ready, q.id)).toBe('writes_off');
      // Nothing was counted for what was refused.
      expect((await s.pendingWrites.remaining(limitsOf(waiting), T0 + 2)).grant).toBe(20);
    });

    it('sends nothing for a disabled person', async () => {
      const w = await world();
      const p = await approved(w);
      await s.users.update(w.user.id, { disabledAt: T0 });
      expect(await claim(w, p.id)).toBe('not_approved');
      await expect(propose(w)).rejects.toMatchObject({ message: 'writes-off' });
    });

    it('takes no proposal from a token that may not write', async () => {
      const w = await world();
      const token = await s.tokens.create(
        { kind: 'device', userId: w.user.id, workspaceId: w.workspace.id, name: 'x', hash: hex(9) },
        T0,
      );
      await expect(propose(w, { tokenId: token.id })).rejects.toMatchObject({ message: 'writes-off' });
    });

    it('needs the switch of the Cloud Service for a store there', async () => {
      const w = await world();
      await expect(propose(w, { experimental: true })).rejects.toMatchObject({ message: 'writes-off' });
      await s.workspaces.update(w.workspace.id, { writesExperimental: true });
      const p = await approved(w, { experimental: true });
      await s.workspaces.update(w.workspace.id, { writesExperimental: false });
      expect(await claim(w, p.id)).toBe('writes_off');
    });

    it('lets the client approve only while the workspace says so', async () => {
      const w = await world();
      const p = await propose(w);
      expect(await decide(w, p.id, 'client')).toBe('policy');
      await s.workspaces.update(w.workspace.id, { writeApproval: 'client' });
      expect(await decide(w, p.id, 'client')).toBe('ok');
      await s.workspaces.update(w.workspace.id, { writeApproval: 'panel' });
      expect(await claim(w, p.id)).toBe('writes_off');
    });

    it('allows the writes of an extension only for the version an owner allowed', async () => {
      const w = await world();
      const manifest = { extensionId: 'tickets', title: 'Tickets', manifest: '{}' };
      await s.extensions.install({ ...manifest, digest: DIGEST, version: '1.0.0' }, T0);
      await s.extensions.install({ ...manifest, digest: `sha256:${hex(2)}`, version: '1.1.0' }, T0);
      const on = await s.workspaceExtensions.set(
        { workspaceId: w.workspace.id, digest: DIGEST, expect: null },
        T0,
      );
      expect(on.writes).toBe(false);
      await s.grants.update(w.grant.id, { extensions: ['tickets'] });
      const over = { pack: 'tickets', extension: { id: 'tickets', digest: DIGEST } };
      await expect(propose(w, over)).rejects.toMatchObject({ message: 'writes-off' });
      const set = { workspaceId: w.workspace.id, extensionId: 'tickets', writes: true };
      await expect(
        s.workspaceExtensions.setWrites({ ...set, digest: `sha256:${hex(2)}` }),
      ).rejects.toMatchObject({ code: 'conflict' });
      expect((await s.workspaceExtensions.setWrites({ ...set, digest: DIGEST })).writes).toBe(true);
      const p = await approved(w, over);
      expect((await s.access(w.token.hash, w.workspace.slug, T0))?.extensions[0]?.writes).toBe(true);
      // Another version is not allowed, and neither is the one before after going back.
      const next = await s.workspaceExtensions.set(
        { workspaceId: w.workspace.id, digest: `sha256:${hex(2)}`, expect: DIGEST },
        T0,
      );
      expect(next.writes).toBe(false);
      expect(await claim(w, p.id)).toBe('writes_off');
      const back = await s.workspaceExtensions.set(
        { workspaceId: w.workspace.id, digest: DIGEST, expect: `sha256:${hex(2)}` },
        T0,
      );
      expect(back.writes).toBe(false);
    });

    it('counts approvals against the grant and the server, in one step', async () => {
      const a = await world();
      const b = await world();
      const first = await propose(a);
      const second = await propose(a);
      expect(await decide(a, first.id, 'panel', limitsOf(a, 1, 2))).toBe('ok');
      expect(await decide(a, second.id, 'panel', limitsOf(a, 1, 2))).toBe('limit');
      const other = await propose(b);
      expect(await decide(b, other.id, 'panel', limitsOf(b, 1, 2))).toBe('ok');
      expect(await s.pendingWrites.remaining(limitsOf(b, 5, 2), T0 + 2)).toEqual({ grant: 4, server: 0 });
      expect((await s.pendingWrites.remaining(limitsOf(a, 1, 2), T0 + 2 * DAY)).grant).toBe(1);
      expect((await actions()).filter((x) => x === 'write.approved')).toHaveLength(2);
    });

    const ends: Array<[string, (w: World) => Promise<unknown>]> = [
      ['the person is erased', (w) => s.users.erase(w.user.id, T0 + 5)],
      ['the workspace is deleted', (w) => s.workspaces.delete(w.workspace.id, T0 + 5)],
      ['the grant is deleted', (w) => s.grants.delete(w.grant.id, T0 + 5)],
      ['the token is revoked', (w) => s.tokens.revoke(w.token.id, T0 + 5)],
      ['the person is disabled', (w) => s.users.update(w.user.id, { disabledAt: T0 + 5 })],
    ];
    it.each(ends)('takes the pending writes with it when %s', async (_name, end) => {
      const w = await world();
      const waiting = await propose(w);
      const ready = await approved(w);
      const sending = await approved(w);
      expect(await claim(w, sending.id)).toBe('claimed');
      const kept = await world();
      const other = await propose(kept);
      await end(w);
      expect(await s.pendingWrites.get(waiting.id, scopeOf(w))).toBeUndefined();
      expect(await s.pendingWrites.get(ready.id, scopeOf(w))).toBeUndefined();
      // What is being sent keeps no text, and its outcome is still recorded.
      expect(await s.pendingWrites.get(sending.id, scopeOf(w))).toMatchObject({ summary: '', changes: [] });
      expect(await s.pendingWrites.finish(sending.id, scopeOf(w), 'unknown', 'SAB_X', T0 + 6)).toBe(true);
      expect((await s.pendingWrites.get(other.id, scopeOf(kept)))?.summary).toBe('Add a comment');
    });

    it('empties what expired and deletes what ended more than a day ago', async () => {
      const w = await world();
      const p = await propose(w);
      const d = await propose(w);
      await s.pendingWrites.decide(d.id, scopeOf(w), 'decline', 'panel', T0 + 1, limitsOf(w));
      expect(await s.pendingWrites.purge(T0 + 11 * MIN, 100)).toBe(0);
      expect(await s.pendingWrites.get(p.id, scopeOf(w))).toMatchObject({ status: 'pending', summary: '' });
      expect(await s.pendingWrites.purge(T0 + 2 * DAY, 1)).toBe(1);
      expect(await s.pendingWrites.purge(T0 + 2 * DAY, 100)).toBe(1);
      expect(await s.pendingWrites.get(p.id, scopeOf(w))).toBeUndefined();
    });
  });
}
