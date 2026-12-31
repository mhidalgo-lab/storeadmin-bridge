// SPDX-License-Identifier: Apache-2.0
// Personal workspaces and the logins people add to them (ADR-0019), on every adapter. Data is invented.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type NewAuditRecord,
  newId,
  type PersonalCredentialRecord,
  type SealedSecret,
  type Storage,
  StorageError,
  type StoreRecord,
  type UserRecord,
  type WorkspaceRecord,
} from '../src/index.ts';
import type { StorageHandle } from './contract.ts';

const T0 = 1_700_000_000_000;
const sealed = (kv = 1, dk = 'ZGs'): SealedSecret => ({ v: 1, kv, dk, iv: 'aXY', ct: 'Y3Q' });
const hex = (n: number): string => n.toString(16).padStart(64, '0');
const audit = (action = 'personal-credential.set'): NewAuditRecord => ({
  at: T0,
  kind: 'admin',
  action,
  outcome: 'ok',
});
const badAudit: NewAuditRecord = { ...audit(), kind: 'bogus' as 'admin' };

async function rejects(p: Promise<unknown>, code: StorageError['code']): Promise<void> {
  const e = await p.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(e).toBeInstanceOf(StorageError);
  expect((e as StorageError).code).toBe(code);
}

export function describePersonalContract(name: string, make: () => Promise<StorageHandle>): void {
  describe(`personal workspaces: ${name}`, () => {
    let s: Storage;
    let cleanup: (() => Promise<void>) | undefined;
    let store: StoreRecord;
    let ws: WorkspaceRecord;
    let ada: UserRecord;
    let bo: UserRecord;
    let adaGrant: string;

    const person = (email: string): Promise<UserRecord> =>
      s.users.create({ name: email, email, role: 'member' }, T0);
    const personalWorkspace = (slug: string, storeId: string): Promise<WorkspaceRecord> =>
      s.workspaces.create(
        { slug, name: slug, storeId, mode: 'personal', packs: [], customerData: false },
        T0,
      );
    const grant = (workspaceId: string, userId: string) =>
      s.grants.create({ workspaceId, userId, packs: [], extensions: [], customerData: false }, T0);
    const input = (u: UserRecord, w: WorkspaceRecord = ws) => ({
      id: newId('pcr'),
      workspaceId: w.id,
      userId: u.id,
      storeId: w.storeId,
      authKind: 'bearer' as const,
      sealed: sealed(),
      hint: 'abcd',
    });
    const add = (u: UserRecord, w: WorkspaceRecord = ws): Promise<PersonalCredentialRecord> =>
      s.personalCredentials.set(input(u, w), null, T0);
    const token = (userId: string, n: number, workspaceId = ws.id) =>
      s.tokens.create({ kind: 'device', userId, workspaceId, name: `t${n}`, hash: hex(n) }, T0);
    const actions = async (): Promise<string[]> =>
      (await s.audit.list({ limit: 100 })).items.map((a) => a.action).reverse();

    beforeEach(async () => {
      const h = await make();
      s = h.storage;
      cleanup = h.cleanup;
      await s.migrate();
      store = await s.stores.create({ name: 'demo', url: 'https://demo.example.com/' }, T0);
      ws = await personalWorkspace('mine', store.id);
      ada = await person('ada@example.com');
      bo = await person('bo@example.com');
      adaGrant = (await grant(ws.id, ada.id)).id;
      await grant(ws.id, bo.id);
    });
    afterEach(async () => {
      await s.close();
      await cleanup?.();
    });

    const shared = async (slug: string): Promise<WorkspaceRecord> => {
      const cred = await s.credentials.create(
        {
          id: newId('crd'),
          storeId: store.id,
          name: slug,
          authKind: 'bearer',
          sealed: sealed(),
          hint: 'abcd',
        },
        T0,
      );
      return s.workspaces.create(
        {
          slug,
          name: slug,
          storeId: store.id,
          mode: 'shared',
          credentialId: cred.id,
          packs: [],
          customerData: false,
        },
        T0,
      );
    };

    describe('the workspace', () => {
      it('has no credential and never gets one', async () => {
        expect(ws.mode).toBe('personal');
        expect('credentialId' in ws).toBe(false);
        const team = await shared('team');
        const cid = team.credentialId as string;
        const base = { name: 'x', storeId: store.id, packs: [], customerData: false };
        await rejects(
          s.workspaces.create({ ...base, slug: 'a', mode: 'personal', credentialId: cid }, T0),
          'conflict',
        );
        await rejects(s.workspaces.create({ ...base, slug: 'b', mode: 'shared' }, T0), 'conflict');
        await rejects(s.workspaces.create({ ...base, slug: 'c', mode: 'other' as 'shared' }, T0), 'invalid');
        await rejects(s.workspaces.update(ws.id, { credentialId: cid }), 'conflict');
        expect((await s.workspaces.update(ws.id, { name: 'Renamed' })).mode).toBe('personal');
        await rejects(s.stores.delete(store.id), 'conflict');
      });
    });

    describe('set', () => {
      it('adds and replaces under the same id, comparing what was read', async () => {
        const first = input(ada);
        const made = await s.personalCredentials.set(first, null, T0, { audit: audit() });
        expect(made).toEqual({ ...first, revision: 1, createdAt: T0, updatedAt: T0 });
        expect(await s.personalCredentials.get(ws.id, ada.id)).toEqual(made);
        expect(await s.personalCredentials.byId(made.id)).toEqual(made);
        const login = {
          ...first,
          authKind: 'login' as const,
          username: 'robot',
          expiresAt: T0 + 9,
          validation: { checkedAt: T0, status: 'ok' as const },
        };
        const next = await s.personalCredentials.set(login, { id: made.id, revision: 1 }, T0 + 1, {
          audit: audit(),
        });
        expect(next).toEqual({ ...login, revision: 2, createdAt: T0, updatedAt: T0 + 1 });
        await rejects(
          s.personalCredentials.set(first, { id: made.id, revision: 1 }, T0, { audit: audit() }),
          'conflict',
        );
        await rejects(s.personalCredentials.set(input(ada), null, T0, { audit: audit() }), 'conflict');
        await rejects(s.personalCredentials.set(input(bo), { id: made.id, revision: 2 }, T0), 'invalid');
        expect(await actions()).toEqual(['personal-credential.set', 'personal-credential.set']);
        expect((await s.audit.list()).items[0]).toMatchObject({ targetId: made.id, workspaceId: ws.id });
      });

      it('keeps the user name for a sign-in and only for it', async () => {
        const set = (over: object) => s.personalCredentials.set({ ...input(ada), ...over }, null, T0);
        await rejects(set({ authKind: 'login' }), 'invalid');
        await rejects(set({ username: 'robot' }), 'invalid');
        await rejects(set({ expiresAt: T0 }), 'invalid');
        await rejects(set({ authKind: 'admin', username: 'robot' }), 'invalid');
      });

      it('keeps the token of an Adobe ID with its end and without a user name', async () => {
        const made = await s.personalCredentials.set(
          { ...input(ada), authKind: 'ims-login', expiresAt: T0 + 9 },
          null,
          T0,
        );
        expect(await s.personalCredentials.get(ws.id, ada.id)).toEqual(made);
        expect(made).toMatchObject({ authKind: 'ims-login', expiresAt: T0 + 9 });
        const set = (over: object) => s.personalCredentials.set({ ...input(bo), ...over }, null, T0);
        await rejects(set({ authKind: 'ims-login', username: 'robot' }), 'invalid');
        await rejects(set({ authKind: 'ims' }), 'invalid');
        await rejects(set({ authKind: 'ims-app' }), 'invalid');
      });

      it('lets only one of two at once win', async () => {
        const res = await Promise.allSettled([add(ada), add(ada)]);
        expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const made = (await s.personalCredentials.get(ws.id, ada.id)) as PersonalCredentialRecord;
        const { revision, createdAt, updatedAt, ...same } = made;
        const replace = () => s.personalCredentials.set(same, { id: made.id, revision }, T0);
        const again = await Promise.allSettled([replace(), replace()]);
        expect(again.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      });

      it('writes nothing without a grant, for a disabled person or for another kind or store', async () => {
        const o = { audit: audit() };
        const nobody = await person('c@example.com');
        await rejects(s.personalCredentials.set(input(nobody), null, T0, o), 'conflict');
        const other = await s.stores.create({ name: 'other', url: 'https://other.example.com/' }, T0);
        await rejects(
          s.personalCredentials.set({ ...input(ada), storeId: other.id }, null, T0, o),
          'conflict',
        );
        const team = await shared('team');
        await grant(team.id, ada.id);
        await rejects(s.personalCredentials.set(input(ada, team), null, T0, o), 'conflict');
        await s.users.update(bo.id, { disabledAt: T0 });
        await rejects(s.personalCredentials.set(input(bo), null, T0, o), 'conflict');
        await expect(
          s.personalCredentials.set(input(ada), null, T0, { audit: badAudit }),
        ).rejects.toBeInstanceOf(StorageError);
        expect((await s.personalCredentials.list()).items).toEqual([]);
        expect(await actions()).toEqual([]);
      });

      it('leaves nothing behind a grant that is deleted at the same time', async () => {
        for (const first of [true, false]) {
          const u = await person(`${first}@example.com`);
          const g = await grant(ws.id, u.id);
          const set = () => add(u);
          const remove = () => s.grants.delete(g.id, T0);
          const [x, y] = first ? [set, remove] : [remove, set];
          await Promise.allSettled([x(), y()]);
          expect(await s.grants.get(g.id)).toBeUndefined();
          expect(await s.personalCredentials.get(ws.id, u.id)).toBeUndefined();
        }
      });
    });

    describe('the rest of the repository', () => {
      it('lists with filters and pages, and deletes with a row only when there was one', async () => {
        const mine = await add(ada);
        await add(bo);
        const first = await s.personalCredentials.list({ limit: 1 });
        const rest = await s.personalCredentials.list({ limit: 1, after: first.next as string });
        expect(new Set([...first.items, ...rest.items].map((p) => p.userId))).toEqual(
          new Set([ada.id, bo.id]),
        );
        expect((await s.personalCredentials.list({ userId: ada.id })).items).toEqual([mine]);
        expect((await s.personalCredentials.list({ workspaceId: 'wsp_none' })).items).toEqual([]);
        const o = { audit: audit('personal-credential.delete') };
        await s.profiles.put({ workspaceId: ws.id, credentialId: mine.id, revision: 1, profile: 'p' }, T0);
        expect(await s.personalCredentials.delete(mine.id, o)).toBe(true);
        expect(await s.personalCredentials.delete(mine.id, o)).toBe(false);
        expect(await s.profiles.get(ws.id, mine.id, 1)).toBeUndefined();
        expect(await actions()).toEqual(['personal-credential.delete']);
      });

      it('rewraps for a new master key without a new revision', async () => {
        const c = await add(ada);
        expect((await s.personalCredentials.listNotWrappedWith(2)).items).toEqual([c]);
        const newer = sealed(2, 'bmV3');
        expect(await s.personalCredentials.rewrap(c.id, newer, c.sealed)).toBe(true);
        expect(await s.personalCredentials.rewrap(c.id, sealed(3), c.sealed)).toBe(false);
        expect(await s.personalCredentials.byId(c.id)).toMatchObject({ sealed: newer, revision: 1 });
        expect((await s.personalCredentials.listNotWrappedWith(2)).items).toEqual([]);
        await rejects(s.personalCredentials.rewrap('pcr_missing', newer, c.sealed), 'not-found');
        // It is not a shared credential.
        expect(await s.credentials.get(c.id)).toBeUndefined();
        expect((await s.credentials.list()).items).toEqual([]);
      });
    });

    describe('access()', () => {
      it('returns the login of this person and nobody else', async () => {
        await token(ada.id, 1);
        await token(bo.id, 2);
        const none = await s.access(hex(1), 'mine', T0);
        expect(none?.workspace).toEqual(ws);
        expect('personal' in (none ?? {})).toBe(false);
        expect('credential' in (none ?? {})).toBe(false);
        const theirs = await add(bo);
        expect('personal' in ((await s.access(hex(1), 'mine', T0)) ?? {})).toBe(false);
        const mine = await add(ada);
        expect((await s.access(hex(1), 'mine', T0))?.personal).toEqual(mine);
        expect((await s.access(hex(2), 'mine', T0))?.personal).toEqual(theirs);
      });

      it('does not carry a login to another workspace of the same person', async () => {
        await add(ada);
        const second = await personalWorkspace('second', store.id);
        await grant(second.id, ada.id);
        await token(ada.id, 3, second.id);
        const row = await s.access(hex(3), 'second', T0);
        expect(row?.grant.workspaceId).toBe(second.id);
        expect('personal' in (row ?? {})).toBe(false);
      });
    });

    describe('profiles', () => {
      it('keeps one per workspace and login', async () => {
        const mine = await add(ada);
        const theirs = await add(bo);
        const put = (credentialId: string, profile: string, workspaceId = ws.id) =>
          s.profiles.put({ workspaceId, credentialId, revision: 1, profile }, T0);
        await put(mine.id, 'ada');
        await put(theirs.id, 'bo');
        expect(await s.profiles.get(ws.id, mine.id, 1)).toBe('ada');
        expect(await s.profiles.get(ws.id, theirs.id, 1)).toBe('bo');
        const second = await personalWorkspace('second', store.id);
        await put(mine.id, 'elsewhere', second.id);
        expect(await s.profiles.get(second.id, mine.id, 1)).toBeUndefined();
        await put('pcr_missing', 'x');
        expect(await s.profiles.get(ws.id, 'pcr_missing', 1)).toBeUndefined();
      });
    });

    describe('what removes a login', () => {
      const profiled = async (u: UserRecord): Promise<PersonalCredentialRecord> => {
        const c = await add(u);
        await s.profiles.put({ workspaceId: ws.id, credentialId: c.id, revision: 1, profile: 'p' }, T0);
        return c;
      };
      const gone = async (c: PersonalCredentialRecord): Promise<void> => {
        expect(await s.personalCredentials.byId(c.id)).toBeUndefined();
        expect(await s.profiles.get(c.workspaceId, c.id, 1)).toBeUndefined();
      };

      it('the grant', async () => {
        const mine = await profiled(ada);
        const theirs = await profiled(bo);
        await expect(s.grants.delete(adaGrant, T0, { audit: badAudit })).rejects.toBeInstanceOf(StorageError);
        expect(await s.personalCredentials.byId(mine.id)).toBeDefined();
        await s.grants.delete(adaGrant, T0);
        await gone(mine);
        expect(await s.personalCredentials.byId(theirs.id)).toEqual(theirs);
        expect(await s.profiles.get(ws.id, theirs.id, 1)).toBe('p');
      });

      it('the workspace', async () => {
        const mine = await profiled(ada);
        const theirs = await profiled(bo);
        await s.workspaces.delete(ws.id, T0);
        await gone(mine);
        await gone(theirs);
        await s.stores.delete(store.id);
      });

      it('erasing the person, with everything else of theirs', async () => {
        await s.users.create({ name: 'O', email: 'o@example.com', role: 'owner' }, T0);
        const mine = await profiled(ada);
        const theirs = await profiled(bo);
        await s.identities.bind({ userId: ada.id, provider: 'google', subject: 'ada', email: ada.email }, T0);
        const identity = await s.identities.byUser(ada.id);
        await s.sessions.create(
          {
            userId: ada.id,
            identityId: identity?.id ?? '',
            provider: 'google',
            secretHash: hex(9),
            authenticatedAt: T0,
            expiresAt: T0 + 9,
          },
          T0,
        );
        const t = await token(ada.id, 1);
        await s.users.erase(ada.id, T0 + 1, { audit: audit('user.erase') });
        await gone(mine);
        expect(await s.identities.byUser(ada.id)).toBeUndefined();
        expect((await s.sessions.listForUser(ada.id)).items).toEqual([]);
        expect((await s.grants.list({ userId: ada.id })).items).toEqual([]);
        expect((await s.tokens.get(t.id))?.revokedAt).toBe(T0 + 1);
        expect(await s.personalCredentials.byId(theirs.id)).toEqual(theirs);
      });
    });

    describe('tokens.purge', () => {
      it('deletes what was revoked or ended before the time, at most max', async () => {
        const live = await token(ada.id, 1);
        const revoked = await token(ada.id, 2);
        const late = await token(ada.id, 3);
        const expired = await s.tokens.create(
          {
            kind: 'device',
            userId: ada.id,
            workspaceId: ws.id,
            name: 'e',
            hash: hex(4),
            expiresAt: T0 + 5,
          },
          T0,
        );
        await s.tokens.revoke(revoked.id, T0 + 5);
        await s.tokens.revoke(late.id, T0 + 100);
        expect(await s.tokens.purge(T0 + 5, 10)).toBe(0);
        expect(await s.tokens.purge(T0 + 50, 1)).toBe(1);
        expect(await s.tokens.purge(T0 + 50, 10)).toBe(1);
        expect(await s.tokens.get(revoked.id)).toBeUndefined();
        expect(await s.tokens.get(expired.id)).toBeUndefined();
        expect(await s.tokens.get(late.id)).toBeDefined();
        expect(await s.tokens.get(live.id)).toBeDefined();
        await rejects(s.tokens.purge(T0, 0), 'invalid');
      });
    });
  });
}
