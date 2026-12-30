// SPDX-License-Identifier: Apache-2.0
// Identities and sessions (ADR-0019), on every adapter. Data is invented.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type NewAuditRecord, type Storage, StorageError, type UserRecord } from '../src/index.ts';
import type { StorageHandle } from './contract.ts';

const T0 = 1_700_000_000_000;
const hex = (c: string): string => c.repeat(64);
const audit = (action: string, over: Partial<NewAuditRecord> = {}): NewAuditRecord => ({
  at: T0,
  kind: 'admin',
  action,
  outcome: 'ok',
  ...over,
});
const badAudit = audit('x', { kind: 'bogus' as 'admin' });

async function conflict(p: Promise<unknown>): Promise<void> {
  const e = await p.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(e).toBeInstanceOf(StorageError);
  expect((e as StorageError).code).toBe('conflict');
}

export function describeIdentityContract(name: string, make: () => Promise<StorageHandle>): void {
  describe(`identities and sessions: ${name}`, () => {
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

    const user = (email: string, role: UserRecord['role'] = 'member'): Promise<UserRecord> =>
      s.users.create({ name: `Person ${email}`, email, role }, T0);
    const bind = (userId: string, subject: string, provider: 'google' | 'github' = 'google') =>
      s.identities.bind({ userId, provider, subject, email: 'x@example.com' }, T0);
    const sessionInput = async (u: UserRecord, at = T0, secret = '1') => {
      const i = (await s.identities.byUser(u.id)) ?? (await bind(u.id, `sub-${u.id}`));
      return {
        userId: u.id,
        identityId: i.id,
        provider: i.provider,
        secretHash: hex(secret),
        authenticatedAt: at,
        expiresAt: at + 3_600_000,
      };
    };
    const session = async (u: UserRecord, at = T0, secret = '1') => {
      const made = await s.sessions.create(await sessionInput(u, at, secret), at);
      if (!made) throw new Error('no session');
      return made;
    };
    const count = async (u: UserRecord): Promise<number> =>
      (await s.sessions.listForUser(u.id, { limit: 100 })).items.length;
    const actions = async (): Promise<string[]> =>
      (await s.audit.list({ limit: 100 })).items.map((a) => a.action).reverse();

    describe('identities', () => {
      it('binds and finds by (provider, subject) and by person', async () => {
        const u = await user('ada@example.com');
        const i = await s.identities.bind(
          { userId: u.id, provider: 'google', subject: 'sub-1', email: 'Ada@Example.com' },
          T0,
          { audit: audit('identity.bind') },
        );
        expect(i).toMatchObject({ userId: u.id, subject: 'sub-1', email: 'ada@example.com', createdAt: T0 });
        expect(i.id).toMatch(/^idn_[a-z2-7]{26}$/);
        expect(await s.identities.find('google', 'sub-1')).toEqual(i);
        expect(await s.identities.find('github', 'sub-1')).toBeUndefined();
        expect(await s.identities.byUser(u.id)).toEqual(i);
        expect((await s.audit.list()).items[0]?.targetId).toBe(i.id);
      });

      it('keeps one identity per person and one person per identity, with a row only for a bind', async () => {
        const a = await user('a@example.com');
        const b = await user('b@example.com');
        const o = { audit: audit('identity.bind') };
        const take = (userId: string, subject: string) =>
          s.identities.bind({ userId, provider: 'google', subject, email: 'x@example.com' }, T0, o);
        await take(a.id, 'sub-a');
        await conflict(take(a.id, 'other'));
        await conflict(take(b.id, 'sub-a'));
        await conflict(take('usr_missing', 'z'));
        await s.users.update(b.id, { disabledAt: T0 });
        await conflict(take(b.id, 'sub-b'));
        expect(await s.identities.byUser(b.id)).toBeUndefined();
        expect(await actions()).toEqual(['identity.bind']);
      });

      it('binds once when two sign-ins arrive at once', async () => {
        const a = await user('a@example.com');
        const same = await Promise.allSettled(Array.from({ length: 6 }, (_, n) => bind(a.id, `s${n % 2}`)));
        expect(same.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const people = [await user('b@example.com'), await user('c@example.com')];
        const one = await Promise.allSettled(people.map((u) => bind(u.id, 'one')));
        expect(one.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      });

      it('provisions a member with the identity in one batch', async () => {
        const out = await s.identities.provisionMember(
          { name: 'New Person', email: 'New@Example.com', provider: 'github', subject: '42' },
          T0,
          { audit: audit('identity.bind', { kind: 'auth' }) },
        );
        expect(out.user).toEqual(await s.users.get(out.user.id));
        expect(out.user).toMatchObject({ role: 'member', email: 'new@example.com' });
        expect(out.identity).toMatchObject({ userId: out.user.id, provider: 'github', subject: '42' });
        expect((await s.audit.list()).items).toMatchObject([{ targetId: out.user.id, userId: out.user.id }]);
      });

      it('provisions nothing when the address or the identity is taken, also at once', async () => {
        await user('taken@example.com');
        const provision = (email: string, subject: string) =>
          s.identities.provisionMember({ name: 'X', email, provider: 'google', subject }, T0, {
            audit: audit('identity.bind'),
          });
        await conflict(provision('taken@example.com', 'q'));
        const results = await Promise.allSettled(
          ['a', 'b', 'c'].map((n) => provision(`${n}@example.com`, 'same')),
        );
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        await conflict(provision('d@example.com', 'same'));
        expect(await s.users.count()).toBe(2);
        expect(await actions()).toEqual(['identity.bind']);
      });

      it('unbinds with the sessions, with a row only when there was an identity', async () => {
        const a = await user('a@example.com');
        await session(a);
        await session(a, T0 + 1, '2');
        const o = { audit: audit('identity.unbind') };
        await expect(s.identities.unbind(a.id, { audit: badAudit })).rejects.toBeInstanceOf(StorageError);
        expect(await count(a)).toBe(2);
        expect(await s.identities.unbind(a.id, o)).toBe(true);
        expect(await s.identities.byUser(a.id)).toBeUndefined();
        expect(await count(a)).toBe(0);
        expect(await s.identities.unbind(a.id, o)).toBe(false);
        expect(await actions()).toEqual(['identity.unbind']);
        await bind(a.id, 'sub-new');
      });

      it('records a sign-in', async () => {
        const a = await user('a@example.com');
        const i = await bind(a.id, 's');
        await s.identities.touchSignIn(i.id, T0 + 5, 'Changed@Example.com');
        expect(await s.identities.byUser(a.id)).toMatchObject({
          lastSignInAt: T0 + 5,
          email: 'changed@example.com',
        });
      });
    });

    describe('sessions', () => {
      it('creates a session and lists newest first in pages', async () => {
        const a = await user('a@example.com');
        const first = await session(a, T0, 'a');
        const second = await session(a, T0 + 1, 'b');
        expect(first).toMatchObject({
          userId: a.id,
          secretHash: hex('a'),
          createdAt: T0,
          authenticatedAt: T0,
          lastSeenAt: T0,
          expiresAt: T0 + 3_600_000,
        });
        expect(first.id).toMatch(/^ses_[a-z2-7]{26}$/);
        expect(await s.sessions.get(first.id)).toEqual(first);
        expect(await s.sessions.get('ses_nope')).toBeUndefined();
        const one = await s.sessions.listForUser(a.id, { limit: 1 });
        expect(one.items).toEqual([second]);
        const two = await s.sessions.listForUser(a.id, { limit: 1, after: one.next as string });
        expect(two).toEqual({ items: [first] });
      });

      it('refuses a bad hash, a disabled person and an identity of somebody else', async () => {
        const a = await user('a@example.com');
        const b = await user('b@example.com');
        const input = await sessionInput(a);
        await expect(s.sessions.create({ ...input, secretHash: 'zz' }, T0)).rejects.toBeInstanceOf(
          StorageError,
        );
        const o = { audit: audit('signin.ok') };
        expect(await s.sessions.create({ ...input, userId: b.id }, T0, o)).toBeUndefined();
        await s.users.update(a.id, { disabledAt: T0 });
        expect(await s.sessions.create(input, T0, o)).toBeUndefined();
        expect(await actions()).toEqual([]);
        expect(await count(a)).toBe(0);
      });

      it('leaves no session behind an unbind or a disable that arrives at the same time', async () => {
        for (const [n, change] of [
          (u: UserRecord) => s.identities.unbind(u.id),
          (u: UserRecord) => s.users.update(u.id, { disabledAt: T0 }),
        ].entries()) {
          for (const first of [true, false]) {
            const u = await user(`${n}-${first}@example.com`);
            const input = await sessionInput(u);
            const create = () => s.sessions.create(input, T0);
            const end = () => change(u);
            const [x, y] = first ? [create, end] : [end, create];
            const results = await Promise.allSettled([x(), y()]);
            expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
            expect(await count(u)).toBe(0);
          }
        }
      });

      it('keeps at most 20 per person: the oldest end in the same batch', async () => {
        const a = await user('a@example.com');
        const made = [];
        for (let n = 0; n < 23; n++) made.push(await session(a, T0 + n));
        expect(await count(a)).toBe(20);
        for (const gone of made.slice(0, 3)) expect(await s.sessions.get(gone.id)).toBeUndefined();
        const b = await user('b@example.com');
        await session(b);
        expect(await count(b)).toBe(1);
        // The new one stays, also when it looks the oldest.
        const fresh = await s.sessions.create(await sessionInput(a), T0, { maxPerUser: 2 });
        expect(await count(a)).toBe(2);
        expect(await s.sessions.get(fresh?.id ?? '')).toBeDefined();
      });

      it('touches at most once a minute', async () => {
        const ses = await session(await user('a@example.com'));
        const seen = async () => (await s.sessions.get(ses.id))?.lastSeenAt;
        await s.sessions.touch(ses.id, T0 + 59_999);
        expect(await seen()).toBe(T0);
        await s.sessions.touch(ses.id, T0 + 60_000);
        await s.sessions.touch(ses.id, T0 + 90_000);
        expect(await seen()).toBe(T0 + 60_000);
        await s.sessions.touch('ses_none', T0);
      });

      it('deletes only the own one, and everything at once with a row also when there is nothing', async () => {
        const a = await user('a@example.com', 'owner');
        const b = await user('b@example.com');
        const one = await session(a);
        await session(a, T0, '2');
        await session(b, T0, '3');
        const o = { audit: audit('session.end', { kind: 'auth' }) };
        expect(await s.sessions.delete(one.id, b.id, o)).toBe(false);
        expect(await s.sessions.delete(one.id, a.id, o)).toBe(true);
        expect(await s.sessions.delete(one.id, a.id, o)).toBe(false);
        const all = { audit: audit('session.end-all') };
        expect(await s.sessions.deleteAll(all)).toBe(2);
        expect(await s.sessions.deleteAll(all)).toBe(0);
        expect(await actions()).toEqual(['session.end', 'session.end-all', 'session.end-all']);
        await session(b);
      });

      it('purges ended and idle sessions in bounded batches, and nothing live', async () => {
        const a = await user('a@example.com');
        const hour = 3_600_000;
        const expired = await session(a, T0, '1');
        const idle = await session(a, T0 + 2 * hour, '2');
        const live = await session(a, T0 + 3 * hour, '3');
        const now = T0 + 3 * hour + 10;
        expect(await s.sessions.purge(now, now - 30 * 60_000, 1)).toBe(1);
        expect(await s.sessions.purge(now, now - 30 * 60_000, 10)).toBe(1);
        expect(await s.sessions.purge(now, now - 30 * 60_000, 10)).toBe(0);
        expect(await s.sessions.get(expired.id)).toBeUndefined();
        expect(await s.sessions.get(idle.id)).toBeUndefined();
        expect(await s.sessions.get(live.id)).toBeDefined();
        await expect(s.sessions.purge(now, now, 0)).rejects.toBeInstanceOf(StorageError);
      });
    });

    describe('changes to a person', () => {
      it('end their sessions when disabled or given another role, not when renamed', async () => {
        const owner = await user('o@example.com', 'owner');
        await user('o2@example.com', 'owner');
        const adm = await user('a@example.com', 'admin');
        const mem = await user('m@example.com');
        for (const u of [owner, adm, mem]) await session(u);
        await s.users.update(adm.id, { name: 'Renamed', role: 'admin' });
        expect(await count(adm)).toBe(1);
        await s.users.update(mem.id, { role: 'admin' });
        expect(await count(mem)).toBe(0);
        await session(mem);
        await s.users.update(mem.id, { disabledAt: T0 });
        expect(await count(mem)).toBe(0);
        await s.users.update(owner.id, { role: 'admin' }, { keepOneOwner: true });
        expect(await count(owner)).toBe(0);
        expect(await count(adm)).toBe(1);
      });

      it('leave everything when the last owner is kept', async () => {
        const owner = await user('o@example.com', 'owner');
        await session(owner);
        await conflict(s.users.update(owner.id, { role: 'admin' }, { keepOneOwner: true }));
        await conflict(s.users.update(owner.id, { disabledAt: T0 }, { keepOneOwner: true }));
        await conflict(s.users.erase(owner.id, T0));
        expect(await count(owner)).toBe(1);
        expect(await s.identities.byUser(owner.id)).toBeDefined();
      });

      it('erase deletes the identity and the sessions', async () => {
        await user('o@example.com', 'owner');
        const mem = await user('m@example.com');
        await session(mem);
        await s.users.erase(mem.id, T0 + 1);
        expect(await s.identities.byUser(mem.id)).toBeUndefined();
        expect(await s.identities.find('google', `sub-${mem.id}`)).toBeUndefined();
        expect(await count(mem)).toBe(0);
      });
    });
  });
}
