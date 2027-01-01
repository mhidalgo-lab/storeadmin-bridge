// SPDX-License-Identifier: Apache-2.0
// The storage contract suite: every adapter runs it (`describeStorageContract`). It covers each method of `Storage`,
// uniqueness, cascades, paging, audit atomicity, compare-and-set, `access()` refusals and the shared limits. Data is invented
// (a team with stores on example.com).

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type AccessRow,
  type CredentialRecord,
  type NewAuditRecord,
  newId,
  type SealedSecret,
  type SlotRequest,
  type Storage,
  StorageError,
  type StoreRecord,
  type UserRecord,
  type WorkspaceRecord,
} from '../src/index.ts';

export interface StorageHandle {
  readonly storage: Storage;
  readonly cleanup?: () => Promise<void>;
}

const T0 = 1_700_000_000_000;
const sealed = (kv = 1): SealedSecret => ({
  v: 1,
  kv,
  dk: 'ZGF0YWtleQ',
  iv: 'aXZpdml2',
  ct: 'Y2lwaGVydGV4dA',
});
const hex = (n: number): string => n.toString(16).padStart(64, '0');
const audit = (over: Partial<NewAuditRecord> = {}): NewAuditRecord => ({
  at: T0,
  kind: 'admin',
  action: 'test.action',
  outcome: 'ok',
  ...over,
});
const plain = { customerData: false } as const;
const digest = (n: number): string => `sha256:${hex(n)}`;
const manifest = (extensionId: string, n: number, version = `1.0.${n}`) => ({
  extensionId,
  digest: digest(n),
  version,
  title: `Extension ${extensionId}`,
  manifest: `{"id":"${extensionId}","version":"${version}"}`,
});

async function rejects(p: Promise<unknown>, code: StorageError['code']): Promise<StorageError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(StorageError);
    expect((e as StorageError).code).toBe(code);
    return e as StorageError;
  }
  throw new Error(`expected StorageError(${code}), but the call succeeded`);
}

const slot = (key: string, max: number): SlotRequest => ({
  slots: [{ key, max }],
  ttlMs: 1000,
  pauseKey: `bo:${key}`,
  waitKey: `cw:${key}`,
  ticketTtlMs: 5000,
});

export function describeStorageContract(name: string, make: () => Promise<StorageHandle>): void {
  describe(`storage contract: ${name}`, () => {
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

    // ------------------------------------------------------------------------------------------------ builders
    const mkUser = (email: string, role: UserRecord['role'] = 'member', at = T0): Promise<UserRecord> =>
      s.users.create({ name: `Person ${email}`, email, role }, at);
    const mkStore = (n = 'demo', at = T0): Promise<StoreRecord> =>
      s.stores.create({ name: n, url: `https://${n}.example.com/` }, at);
    const mkCred = (storeId: string, n = 'ops', kv = 1): Promise<CredentialRecord> =>
      s.credentials.create(
        { id: newId('crd'), storeId, name: n, authKind: 'oauth', sealed: sealed(kv), hint: 'abcd' },
        T0,
      );
    const mkWorkspace = (
      storeId: string,
      slug: string,
      credentialId: string,
      over: Partial<Omit<WorkspaceRecord, 'id' | 'createdAt'>> = {},
    ): Promise<WorkspaceRecord> =>
      s.workspaces.create(
        {
          slug,
          name: `Workspace ${slug}`,
          storeId,
          mode: 'shared',
          credentialId,
          packs: ['sales'],
          ...plain,
          ...over,
        },
        T0,
      );
    const mkGrant = (
      workspaceId: string,
      userId: string,
      over: { packs?: string[]; extensions?: string[] } = {},
    ) => s.grants.create({ workspaceId, userId, packs: [], extensions: [], ...plain, ...over }, T0);
    const install = (extensionId: string, n: number, version?: string) =>
      s.extensions.install(manifest(extensionId, n, version), T0 + n);
    const switchOn = (workspaceId: string, n: number, expect: number | null = null) =>
      s.workspaceExtensions.set(
        { workspaceId, digest: digest(n), expect: expect === null ? null : digest(expect) },
        T0 + n,
      );
    /** A full chain: user, store, credential, workspace, grant and a device token of hash `hex(1)`. */
    async function chain(): Promise<{
      user: UserRecord;
      store: StoreRecord;
      cred: CredentialRecord;
      ws: WorkspaceRecord;
      grantId: string;
      tokenId: string;
    }> {
      const user = await mkUser('ada@example.com');
      const store = await mkStore();
      const cred = await mkCred(store.id);
      const ws = await mkWorkspace(store.id, 'demo-ops', cred.id);
      const grant = await s.grants.create(
        { workspaceId: ws.id, userId: user.id, packs: ['sales'], extensions: [], customerData: true },
        T0,
      );
      const tok = await s.tokens.create(
        { kind: 'device', userId: user.id, workspaceId: ws.id, name: 'laptop', hash: hex(1) },
        T0,
      );
      return { user, store, cred, ws, grantId: grant.id, tokenId: tok.id };
    }

    // ------------------------------------------------------------------------------------------------ migrations
    describe('schema', () => {
      it('is migrated, idempotent and reports its version', async () => {
        const v = await s.schemaVersion();
        expect(v).toBeGreaterThanOrEqual(1);
        expect(await s.migrate()).toEqual({ from: v, to: v });
      });
    });

    // ------------------------------------------------------------------------------------------------ users
    describe('users', () => {
      it('creates, reads, lower-cases the email and counts', async () => {
        const u = await s.users.create({ name: 'Ada Demo', email: 'Ada@Example.Com', role: 'owner' }, T0);
        expect(u).toMatchObject({
          name: 'Ada Demo',
          email: 'ada@example.com',
          role: 'owner',
          createdAt: T0,
        });
        expect(u.id).toMatch(/^usr_[a-z2-7]{26}$/);
        expect('disabledAt' in u).toBe(false);
        expect(await s.users.get(u.id)).toEqual(u);
        expect(await s.users.byEmail('ADA@EXAMPLE.com')).toEqual(u);
        expect(await s.users.get('usr_nope')).toBeUndefined();
        expect(await s.users.byEmail('nobody@example.com')).toBeUndefined();
        await mkUser('bo@example.com');
        expect(await s.users.count()).toBe(2);
        expect(await s.users.count('owner')).toBe(1);
        expect(await s.users.count('admin')).toBe(0);
      });

      it('refuses a duplicate email, case-insensitively, without echoing it', async () => {
        await mkUser('ada@example.com');
        const e = await rejects(mkUser('ADA@EXAMPLE.com'), 'conflict');
        expect(e.message).toContain('users.email');
        expect(e.message).not.toContain('ada@example.com');
      });

      it('validates input', async () => {
        await rejects(s.users.create({ name: '', email: 'a@b.test', role: 'member' }, T0), 'invalid');
        await rejects(s.users.create({ name: 'A', email: 'not-an-email', role: 'member' }, T0), 'invalid');
        await rejects(
          s.users.create({ name: 'A', email: 'a@b.test', role: 'root' as 'owner' }, T0),
          'invalid',
        );
      });

      it('updates name, role and disabledAt (null clears it)', async () => {
        const u = await mkUser('ada@example.com');
        const a = await s.users.update(u.id, { name: 'Ada B', role: 'admin', disabledAt: T0 + 5 });
        expect(a).toMatchObject({ name: 'Ada B', role: 'admin', disabledAt: T0 + 5 });
        const b = await s.users.update(u.id, { disabledAt: null });
        expect('disabledAt' in b).toBe(false);
        expect(await s.users.update(u.id, {})).toEqual(b);
        await rejects(s.users.update('usr_nope', { name: 'X' }), 'not-found');
      });
    });

    // ------------------------------------------------------------------------------------------------ stores
    describe('stores', () => {
      it('creates, reads, enforces unique names and validates the label', async () => {
        const st = await mkStore('demo');
        expect(st).toMatchObject({ name: 'demo', url: 'https://demo.example.com/', createdAt: T0 });
        expect(st.id).toMatch(/^sto_/);
        expect(await s.stores.byName('demo')).toEqual(st);
        expect(await s.stores.get(st.id)).toEqual(st);
        expect(await s.stores.byName('other')).toBeUndefined();
        await rejects(mkStore('demo'), 'conflict');
        await rejects(s.stores.create({ name: 'Bad Name', url: 'https://x.example.com/' }, T0), 'invalid');
        await rejects(s.stores.create({ name: 'empty', url: '' }, T0), 'invalid');
      });

      it('refuses to delete while a credential or a workspace uses it', async () => {
        const { store, cred, ws } = await chain();
        const o = { audit: audit({ action: 'store.delete' }) };
        await rejects(s.stores.delete(store.id, o), 'conflict');
        await s.workspaces.delete(ws.id, T0);
        await rejects(s.stores.delete(store.id, o), 'conflict');
        expect((await s.audit.list()).items).toHaveLength(0);
        await s.credentials.delete(cred.id);
        await s.stores.delete(store.id, o);
        expect(await s.stores.get(store.id)).toBeUndefined();
        expect((await s.audit.list()).items).toHaveLength(1);
        await rejects(s.stores.delete(store.id), 'not-found');
      });
    });

    // ------------------------------------------------------------------------------------------------ credentials
    describe('credentials', () => {
      it('stores the sealed secret as given and keeps one name per store', async () => {
        const st = await mkStore();
        const c = await s.credentials.create(
          {
            id: newId('crd'),
            storeId: st.id,
            name: 'staging',
            authKind: 'admin',
            username: 'robot',
            sealed: sealed(),
            hint: '…',
            validation: { checkedAt: T0, status: 'ok' },
          },
          T0,
        );
        expect(c).toMatchObject({ authKind: 'admin', username: 'robot', revision: 1, hint: '…' });
        expect(c.sealed).toEqual(sealed());
        expect(await s.credentials.get(c.id)).toEqual(c);
        await rejects(mkCred(st.id, 'staging'), 'conflict');
        const other = await mkStore('second');
        await mkCred(other.id, 'staging'); // the same label on another store is fine
        await rejects(mkCred('sto_missing', 'x'), 'not-found');
        // A user name goes with `admin` and only with it.
        const base = { storeId: st.id, sealed: sealed(), hint: 'abcd' };
        await rejects(
          s.credentials.create({ ...base, id: newId('crd'), name: 'a', authKind: 'admin' }, T0),
          'invalid',
        );
        await rejects(
          s.credentials.create(
            { ...base, id: newId('crd'), name: 'b', authKind: 'bearer', username: 'x' },
            T0,
          ),
          'invalid',
        );
      });

      it('keeps the Adobe kinds, which have no user name, and one ims-app per store', async () => {
        const st = await mkStore();
        const add = (name: string, authKind: 'ims' | 'ims-app', storeId = st.id, username?: string) =>
          s.credentials.create(
            {
              id: newId('crd'),
              storeId,
              name,
              authKind,
              sealed: sealed(),
              hint: 'abcd',
              ...(username === undefined ? {} : { username }),
            },
            T0,
          );
        const server = await add('server', 'ims');
        const app = await add('app', 'ims-app');
        expect((await s.credentials.get(server.id))?.authKind).toBe('ims');
        expect((await s.credentials.get(app.id))?.authKind).toBe('ims-app');
        await add('server-2', 'ims');
        const e = await rejects(add('app-2', 'ims-app'), 'conflict');
        expect(e.message).toBe('the store already has an ims-app credential');
        await add('app', 'ims-app', (await mkStore('second')).id);
        await rejects(add('x', 'ims', st.id, 'robot'), 'invalid');
        await rejects(add('y', 'ims-login' as 'ims'), 'invalid');
        await s.credentials.delete(app.id);
        await add('app-2', 'ims-app');
      });

      it('replaces the secret with a new revision and validates only that revision', async () => {
        const st = await mkStore();
        const c = await mkCred(st.id);
        const next = await s.credentials.replace(
          c.id,
          {
            sealed: sealed(2),
            hint: 'new1',
            validation: { checkedAt: T0 + 1, status: 'failed', errorCode: 'SAB_AUTH' },
          },
          { audit: audit({ action: 'credential.replace' }) },
        );
        expect(next).toMatchObject({ revision: 2, hint: 'new1', validation: { status: 'failed' } });
        expect(next.sealed.kv).toBe(2);
        const late = { checkedAt: T0 + 2, status: 'ok' as const };
        const o = { audit: audit({ action: 'credential.check' }) };
        expect(await s.credentials.setValidation(c.id, 1, late, o)).toBe(false);
        expect((await s.audit.list()).items.map((r) => r.action)).toEqual(['credential.replace']);
        expect(await s.credentials.setValidation(c.id, 2, late, o)).toBe(true);
        expect((await s.credentials.get(c.id))?.validation).toEqual(late);
        expect((await s.audit.list()).items).toHaveLength(2);
        await rejects(s.credentials.replace('crd_missing', { sealed: sealed(), hint: 'x' }, o), 'not-found');
        await rejects(s.credentials.setValidation('crd_missing', 1, late, o), 'not-found');
        expect((await s.audit.list()).items).toHaveLength(2);
      });

      it('rewraps only while the stored value is the expected one, without a new revision', async () => {
        const st = await mkStore();
        const c = await mkCred(st.id);
        const newer = { ...sealed(2), dk: 'bmV3' };
        expect(await s.credentials.rewrap(c.id, newer, c.sealed)).toBe(true);
        expect(await s.credentials.rewrap(c.id, sealed(3), c.sealed)).toBe(false);
        expect(await s.credentials.get(c.id)).toMatchObject({ sealed: newer, revision: 1 });
        await rejects(s.credentials.rewrap('crd_missing', newer, c.sealed), 'not-found');
      });

      it('lists by store and pages credentials not wrapped with a key version', async () => {
        const a = await mkStore('a-store');
        const b = await mkStore('b-store');
        const c1 = await mkCred(a.id, 'one', 1);
        await mkCred(a.id, 'two', 2);
        const c3 = await mkCred(b.id, 'three', 1);
        expect((await s.credentials.list({ storeId: a.id })).items).toHaveLength(2);
        expect((await s.credentials.list()).items).toHaveLength(3);
        const old: string[] = [];
        let after: string | undefined;
        do {
          const p = await s.credentials.listNotWrappedWith(2, { limit: 1, ...(after ? { after } : {}) });
          old.push(...p.items.map((c) => c.id));
          after = p.next;
        } while (after);
        expect(old.sort()).toEqual([c1.id, c3.id].sort());
        expect((await s.credentials.listNotWrappedWith(7)).items).toHaveLength(3);
      });

      it('refuses to delete while a workspace uses it', async () => {
        const { cred, ws } = await chain();
        await rejects(s.credentials.delete(cred.id), 'conflict');
        await s.workspaces.delete(ws.id, T0);
        await s.credentials.delete(cred.id);
        expect(await s.credentials.get(cred.id)).toBeUndefined();
        await rejects(s.credentials.delete(cred.id), 'not-found');
      });
    });

    // ------------------------------------------------------------------------------------------------ workspaces
    describe('workspaces', () => {
      it('creates with unique slugs and validates its parents', async () => {
        const st = await mkStore();
        const c = await mkCred(st.id);
        const w = await mkWorkspace(st.id, 'one', c.id, { storeView: 'en', customerData: true });
        expect(w).toMatchObject({ storeView: 'en', customerData: true, packs: ['sales'] });
        expect(await s.workspaces.bySlug('one')).toEqual(w);
        expect(await s.workspaces.get(w.id)).toEqual(w);
        expect('storeView' in (await mkWorkspace(st.id, 'two', c.id))).toBe(false);
        const e = await rejects(mkWorkspace(st.id, 'one', c.id), 'conflict');
        expect(e.message).toContain('workspaces.slug');
        await rejects(mkWorkspace(st.id, 'Bad_Slug', c.id), 'invalid');
        await rejects(mkWorkspace(st.id, '-x', c.id), 'invalid');
        await rejects(mkWorkspace('sto_missing', 'ok-slug', c.id), 'not-found');
        await rejects(mkWorkspace(st.id, 'ok-slug', 'crd_missing'), 'not-found');
      });

      it('refuses a credential of another store, on create and on update', async () => {
        const { ws, cred } = await chain();
        const other = await mkStore('other');
        const foreign = await mkCred(other.id);
        await rejects(mkWorkspace(other.id, 'ok-slug', cred.id), 'conflict');
        const o = { audit: audit({ action: 'workspace.update' }) };
        await rejects(s.workspaces.update(ws.id, { credentialId: foreign.id, name: 'x' }, o), 'conflict');
        await rejects(s.workspaces.update(ws.id, { credentialId: 'crd_missing' }, o), 'not-found');
        expect(await s.workspaces.get(ws.id)).toEqual(ws);
        expect((await s.audit.list()).items).toHaveLength(0);
      });

      it('never takes an ims-app as its credential, on create and on update', async () => {
        const { ws, store } = await chain();
        const app = await s.credentials.create(
          {
            id: newId('crd'),
            storeId: store.id,
            name: 'app',
            authKind: 'ims-app',
            sealed: sealed(),
            hint: 'a',
          },
          T0,
        );
        const e = await rejects(mkWorkspace(store.id, 'ok-slug', app.id), 'conflict');
        expect(e.message).toContain('ims-app');
        await rejects(s.workspaces.update(ws.id, { credentialId: app.id, name: 'x' }), 'conflict');
        expect(await s.workspaces.get(ws.id)).toEqual(ws);
        expect(await s.workspaces.bySlug('ok-slug')).toBeUndefined();
      });

      it('updates its switches, and another credential drops the profile', async () => {
        const { ws, cred, store } = await chain();
        await s.profiles.put(
          { workspaceId: ws.id, credentialId: cred.id, revision: 1, profile: '{"a":1}' },
          T0,
        );
        const u = await s.workspaces.update(ws.id, {
          name: 'Renamed',
          packs: ['catalog'],
          storeView: 'fr',
          credentialId: cred.id,
        });
        expect(u).toMatchObject({ name: 'Renamed', packs: ['catalog'], storeView: 'fr' });
        expect(await s.profiles.get(ws.id, cred.id, 1)).toBe('{"a":1}'); // the same credential keeps it
        expect('storeView' in (await s.workspaces.update(ws.id, { storeView: null }))).toBe(false);
        const address = 'https://admin.example.com/backend';
        expect(await s.workspaces.update(ws.id, { storeAdminUrl: address })).toMatchObject({
          storeAdminUrl: address,
        });
        expect((await s.workspaces.get(ws.id))?.storeAdminUrl).toBe(address);
        expect('storeAdminUrl' in (await s.workspaces.update(ws.id, { storeAdminUrl: null }))).toBe(false);
        const second = await mkCred(store.id, 'second');
        await s.workspaces.update(ws.id, { credentialId: second.id });
        expect(await s.profiles.get(ws.id, cred.id, 1)).toBeUndefined();
        await s.workspaces.update(ws.id, { credentialId: cred.id });
        expect(await s.profiles.get(ws.id, cred.id, 1)).toBeUndefined(); // dropped, not hidden
        await rejects(s.workspaces.update('wsp_missing', { name: 'x' }), 'not-found');
      });

      it('deletes with grants, extensions and profile and revokes its device tokens in one go', async () => {
        const { user, ws, cred, grantId, tokenId } = await chain();
        await install('wishlist', 1);
        await switchOn(ws.id, 1);
        await s.grants.update(grantId, { extensions: ['wishlist'] });
        await s.profiles.put({ workspaceId: ws.id, credentialId: cred.id, revision: 1, profile: '{}' }, T0);
        const admin = await s.tokens.create({ kind: 'admin', userId: user.id, name: 'ci', hash: hex(2) }, T0);
        await s.workspaces.delete(ws.id, T0 + 10, {
          audit: audit({ action: 'workspace.delete', targetId: ws.id }),
        });
        expect(await s.workspaces.get(ws.id)).toBeUndefined();
        expect(await s.grants.get(grantId)).toBeUndefined();
        expect(await s.workspaceExtensions.list(ws.id)).toEqual([]);
        expect((await s.tokens.get(tokenId))?.revokedAt).toBe(T0 + 10);
        expect((await s.tokens.get(admin.id))?.revokedAt).toBeUndefined();
        expect((await s.audit.list()).items.map((a) => a.action)).toEqual(['workspace.delete']);
        await s.extensions.uninstall(digest(1)); // nothing holds it any more
        await rejects(s.workspaces.delete(ws.id, T0), 'not-found');
      });
    });

    // ------------------------------------------------------------------------------------------------ extensions
    describe('extensions', () => {
      it('installs immutable versions and refuses the same version with another digest', async () => {
        const v = await s.extensions.install({ ...manifest('wishlist', 1), installedBy: 'usr_owner' }, T0);
        expect(v).toEqual({
          ...manifest('wishlist', 1),
          kind: 'manifest',
          installedBy: 'usr_owner',
          installedAt: T0,
        });
        expect(await s.extensions.byDigest(digest(1))).toEqual(v);
        expect(await s.extensions.byDigest(digest(9))).toBeUndefined();
        const o = { audit: audit({ action: 'extension.install' }) };
        await rejects(s.extensions.install(manifest('wishlist', 1, '2.0.0'), T0, o), 'conflict');
        await rejects(s.extensions.install(manifest('wishlist', 2, '1.0.1'), T0, o), 'conflict');
        await rejects(
          s.extensions.install({ ...manifest('wishlist', 3), digest: 'sha256:x' }, T0),
          'invalid',
        );
        await rejects(s.extensions.install(manifest('Bad_Id', 3), T0), 'invalid');
        expect((await s.audit.list()).items).toHaveLength(0);
        await s.extensions.install(manifest('reviews', 4, '1.0.1'), T0 + 1, o);
        expect((await s.audit.list()).items[0]?.action).toBe('extension.install');
      });

      it('records a deployed code extension once, and holds each version number to one declaration', async () => {
        const code = (n: number, version: string) => [manifest('stock-gap', n, version)];
        const changed = { extensionId: 'stock-gap', problem: 'version-changed' };
        expect(await s.extensions.recordCode(code(1, '1.0.0'), T0)).toBe('recorded');
        expect(await s.extensions.recordCode(code(1, '1.0.0'), T0 + 1)).toBe('known');
        // The same declaration under another number: the record shows the last one, and it is taken all the same.
        expect(await s.extensions.recordCode(code(1, '1.1.0'), T0 + 2)).toBe('recorded');
        expect(await s.extensions.recordCode(code(2, '1.1.0'), T0 + 3)).toMatchObject(changed);
        expect(await s.extensions.recordCode(code(2, '1.0.0'), T0 + 3)).toMatchObject(changed);
        expect(await s.extensions.byDigest(digest(2))).toBeUndefined();
        expect(await s.extensions.recordCode(code(2, '2.0.0'), T0 + 4)).toBe('recorded');
        expect(await s.extensions.byDigest(digest(1))).toMatchObject({
          kind: 'code',
          version: '1.1.0',
          installedAt: T0,
        });
        expect((await s.audit.list()).items.map((a) => a.action)).toEqual([
          'extension.deploy',
          'extension.deploy',
        ]);
      });

      it('records all of a deployment or none of it', async () => {
        await s.extensions.recordCode([manifest('stock-gap', 1, '1.0.0')], T0);
        await install('wishlist', 2);
        const fresh = manifest('reviews', 3);
        for (const wrong of [manifest('stock-gap', 4, '1.0.0'), manifest('wishlist', 5, '2.0.0')])
          expect(await s.extensions.recordCode([fresh, wrong], T0)).toMatchObject({
            extensionId: wrong.extensionId,
          });
        expect(await s.extensions.byDigest(digest(3))).toBeUndefined();
        // Nor is its number taken.
        expect(await s.extensions.recordCode([manifest('reviews', 6)], T0)).toBe('recorded');
      });

      it('keeps an id either of manifests or of code, also when both arrive at once', async () => {
        await s.extensions.recordCode([manifest('stock-gap', 1)], T0);
        const o = { audit: audit({ action: 'extension.install' }) };
        await rejects(s.extensions.install(manifest('stock-gap', 2, '9.0.0'), T0, o), 'conflict');
        expect((await s.audit.list()).items.map((a) => a.action)).toEqual(['extension.deploy']);
        // Also without the record: a deployment may bring the code again.
        await s.extensions.uninstall(digest(1));
        await rejects(s.extensions.install(manifest('stock-gap', 2, '9.0.0'), T0, o), 'conflict');
        await install('wishlist', 3);
        expect(await s.extensions.recordCode([manifest('wishlist', 4, '2.0.0')], T0)).toMatchObject({
          problem: 'manifest-installed',
        });
        expect(await s.extensions.byDigest(digest(4))).toBeUndefined();

        await Promise.allSettled([
          s.extensions.recordCode([manifest('reviews', 5)], T0),
          s.extensions.install(manifest('reviews', 6, '2.0.0'), T0),
        ]);
        expect((await s.extensions.list({ extensionId: 'reviews' })).items).toHaveLength(1);
        const twice = await Promise.all([
          s.extensions.recordCode([manifest('bulk-edit', 7, '1.0.0')], T0),
          s.extensions.recordCode([manifest('bulk-edit', 8, '1.0.0')], T0),
        ]);
        expect(twice.map((r) => (typeof r === 'string' ? r : r.problem)).sort()).toEqual([
          'recorded',
          'version-changed',
        ]);
      });

      it('lists without manifests, filtered and paged', async () => {
        for (let n = 1; n <= 3; n++) await install('wishlist', n);
        await install('reviews', 4);
        const first = await s.extensions.list({ limit: 3 });
        const rest = await s.extensions.list({ limit: 3, after: first.next as string });
        expect([...first.items, ...rest.items].map((v) => v.digest)).toEqual([1, 2, 3, 4].map(digest));
        expect(first.items.every((v) => !('manifest' in v))).toBe(true);
        expect((await s.extensions.list({ extensionId: 'reviews' })).items).toHaveLength(1);
      });

      it('refuses to uninstall a version in use, now or to go back to', async () => {
        const { ws } = await chain();
        await install('wishlist', 1);
        await install('wishlist', 2);
        await install('wishlist', 3);
        await switchOn(ws.id, 1);
        await switchOn(ws.id, 2, 1);
        const o = { audit: audit({ action: 'extension.uninstall' }) };
        await rejects(s.extensions.uninstall(digest(2), o), 'conflict');
        await rejects(s.extensions.uninstall(digest(1), o), 'conflict');
        expect((await s.audit.list()).items).toHaveLength(0);
        await s.extensions.uninstall(digest(3), o);
        expect((await s.audit.list()).items).toHaveLength(1);
        await rejects(s.extensions.uninstall(digest(3), o), 'not-found');
        await switchOn(ws.id, 2, 2); // setting what is there keeps the version to go back to
        await rejects(s.extensions.uninstall(digest(1)), 'conflict');
        await s.workspaceExtensions.remove(ws.id, 'wishlist');
        await s.extensions.uninstall(digest(1));
        await s.extensions.uninstall(digest(2));
        expect((await s.extensions.list()).items).toEqual([]);
      });
    });

    // ------------------------------------------------------------------------------------------------ switches
    describe('extensions of a workspace', () => {
      it('switches on, moves and goes back, only from what the caller saw', async () => {
        const { ws } = await chain();
        await install('wishlist', 1);
        await install('wishlist', 2);
        await install('reviews', 3);
        const on = await switchOn(ws.id, 1);
        expect(on).toEqual({
          workspaceId: ws.id,
          writes: false,
          extensionId: 'wishlist',
          digest: digest(1),
          version: '1.0.1',
          updatedAt: T0 + 1,
        });
        const o = { audit: audit({ action: 'extension.set' }) };
        const set = (n: number, expect: number | null) =>
          s.workspaceExtensions.set(
            { workspaceId: ws.id, digest: digest(n), expect: expect === null ? null : digest(expect) },
            T0 + 10,
            o,
          );
        await rejects(set(2, null), 'conflict');
        await rejects(set(2, 2), 'conflict');
        await rejects(set(3, 1), 'conflict'); // the extension of the new digest is off
        expect((await s.audit.list()).items).toHaveLength(0);
        expect(await s.workspaceExtensions.list(ws.id)).toEqual([on]);
        expect(await s.workspaceExtensions.byDigest(on.digest)).toEqual([{ id: ws.id, name: ws.name }]);
        expect(await s.workspaceExtensions.byDigest(`sha256:${'f'.repeat(64)}`)).toEqual([]);
        expect(await set(2, 1)).toMatchObject({ digest: digest(2), previousDigest: digest(1) });
        expect(await set(1, 2)).toMatchObject({ digest: digest(1), previousDigest: digest(2) });
        await switchOn(ws.id, 3);
        expect((await s.workspaceExtensions.list(ws.id)).map((e) => e.extensionId)).toEqual([
          'reviews',
          'wishlist',
        ]);
        expect((await s.audit.list()).items).toHaveLength(2);
        await rejects(set(9, null), 'not-found');
        await rejects(switchOn('wsp_missing', 1), 'not-found');
      });

      it('lets only one of two changes from the same state win', async () => {
        const { ws } = await chain();
        for (let n = 1; n <= 3; n++) await install('wishlist', n);
        const race = async (from: number | null, targets: number[]) => {
          const res = await Promise.allSettled(
            targets.map((n) =>
              s.workspaceExtensions.set(
                { workspaceId: ws.id, digest: digest(n), expect: from === null ? null : digest(from) },
                T0,
                { audit: audit({ action: 'extension.set' }) },
              ),
            ),
          );
          expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
          const lost = res.find((r) => r.status === 'rejected') as PromiseRejectedResult;
          expect((lost.reason as StorageError).code).toBe('conflict');
        };
        await race(null, [1, 2]);
        const now = (await s.workspaceExtensions.list(ws.id))[0]?.digest === digest(1) ? 1 : 2;
        await race(now, [3, 3]);
        expect((await s.audit.list()).items).toHaveLength(2);
        expect((await s.workspaceExtensions.list(ws.id))[0]?.previousDigest).toBe(digest(now));
      });

      it('holds at most 50', async () => {
        const { ws } = await chain();
        for (let n = 1; n <= 51; n++) await install(`ext-${n}`, n);
        for (let n = 1; n <= 50; n++) await switchOn(ws.id, n);
        await rejects(switchOn(ws.id, 51), 'conflict');
        await switchOn(ws.id, 1, 1);
      });

      it('switching off takes it from every grant, and switching on again gives it to nobody', async () => {
        const { ws, store, cred, grantId, user } = await chain();
        await install('wishlist', 1);
        await install('reviews', 2);
        await switchOn(ws.id, 1);
        await switchOn(ws.id, 2);
        const second = await mkWorkspace(store.id, 'second', cred.id);
        await switchOn(second.id, 1);
        const bo = await mkUser('bo@example.com');
        await s.grants.update(grantId, { extensions: ['wishlist', 'reviews', 'wishlist'] });
        const g2 = await mkGrant(ws.id, bo.id, { extensions: ['wishlist'] });
        const elsewhere = await mkGrant(second.id, user.id, { extensions: ['wishlist'] });
        const o = { audit: audit({ action: 'extension.remove' }) };
        await s.workspaceExtensions.remove(ws.id, 'wishlist', o);
        const state = async () => [
          (await s.grants.get(grantId))?.extensions,
          (await s.grants.get(g2.id))?.extensions,
          (await s.grants.get(elsewhere.id))?.extensions,
        ];
        expect(await state()).toEqual([['reviews'], [], ['wishlist']]);
        await switchOn(ws.id, 1);
        expect(await state()).toEqual([['reviews'], [], ['wishlist']]);
        await s.workspaceExtensions.remove(ws.id, 'wishlist');
        await rejects(s.workspaceExtensions.remove(ws.id, 'wishlist', o), 'not-found');
        expect((await s.audit.list()).items).toHaveLength(1);
      });
    });

    // ------------------------------------------------------------------------------------------------ profiles
    describe('store profiles', () => {
      it('is read only with the credential and revision that wrote it', async () => {
        const { ws, cred, store } = await chain();
        const put = (credentialId: string, revision: number, profile: string) =>
          s.profiles.put({ workspaceId: ws.id, credentialId, revision, profile }, T0);
        await put(cred.id, 1, 'first');
        await put(cred.id, 1, 'again');
        expect(await s.profiles.get(ws.id, cred.id, 1)).toBe('again');
        expect(await s.profiles.get(ws.id, cred.id, 2)).toBeUndefined();
        // A write that arrives after the workspace moved on changes nothing.
        const other = await mkCred(store.id, 'other');
        await put(other.id, 1, 'stale');
        expect(await s.profiles.get(ws.id, cred.id, 1)).toBe('again');
        await s.profiles.put(
          { workspaceId: 'wsp_missing', credentialId: cred.id, revision: 1, profile: 'x' },
          T0,
        );
      });
    });

    // ------------------------------------------------------------------------------------------------ grants
    describe('grants', () => {
      it('creates once per user and workspace and keeps the store limit', async () => {
        const { user, ws } = await chain();
        const other = await mkUser('bo@example.com');
        const g = await s.grants.create(
          {
            workspaceId: ws.id,
            userId: other.id,
            packs: ['sales'],
            extensions: [],
            customerData: false,
            storeLimit: { websites: ['base'], storeViews: [] },
          },
          T0,
        );
        expect(g.storeLimit).toEqual({ websites: ['base'], storeViews: [] });
        expect(await s.grants.get(g.id)).toEqual(g);
        const e = await rejects(mkGrant(ws.id, user.id), 'conflict');
        expect(e.message).toContain('grants.');
        await rejects(
          s.grants.create(
            {
              workspaceId: ws.id,
              userId: other.id,
              packs: [],
              extensions: [],
              ...plain,
              storeLimit: { websites: [], storeViews: [] },
            },
            T0,
          ),
          'invalid',
        );
        await rejects(mkGrant('wsp_missing', other.id), 'not-found');
        await rejects(mkGrant(ws.id, 'usr_missing'), 'not-found');
      });

      it('names only extensions that are on', async () => {
        const { ws, grantId, tokenId } = await chain();
        await install('wishlist', 1);
        await install('reviews', 2);
        await switchOn(ws.id, 1);
        const bo = await mkUser('bo@example.com');
        const o = { audit: audit({ action: 'grant.update' }) };
        await rejects(
          s.grants.create(
            { workspaceId: ws.id, userId: bo.id, packs: [], extensions: ['wishlist', 'reviews'], ...plain },
            T0,
            o,
          ),
          'conflict',
        );
        await rejects(
          s.grants.update(grantId, { extensions: ['reviews'], packs: ['catalog'] }, o),
          'conflict',
        );
        expect(await s.grants.get(grantId)).toMatchObject({ packs: ['sales'], extensions: [] });
        expect((await s.grants.list()).items).toHaveLength(1);
        expect((await s.audit.list()).items).toHaveLength(0);
        expect((await s.tokens.get(tokenId))?.revokedAt).toBeUndefined();
      });

      it('leaves no grant of an extension that was switched off at the same time', async () => {
        const { ws, grantId } = await chain();
        await install('wishlist', 1);
        await switchOn(ws.id, 1);
        const res = await Promise.allSettled([
          s.workspaceExtensions.remove(ws.id, 'wishlist'),
          s.grants.update(grantId, { extensions: ['wishlist'] }, { audit: audit() }),
        ]);
        expect(res[0]?.status).toBe('fulfilled');
        expect((await s.grants.get(grantId))?.extensions).toEqual([]);
        const updated = res[1]?.status === 'fulfilled';
        expect((await s.audit.list()).items).toHaveLength(updated ? 1 : 0);
      });

      it('lists by workspace and by user', async () => {
        const { user, ws, store, cred } = await chain();
        const ws2 = await mkWorkspace(store.id, 'second', cred.id);
        await mkGrant(ws2.id, user.id);
        expect((await s.grants.list({ userId: user.id })).items).toHaveLength(2);
        expect((await s.grants.list({ workspaceId: ws.id })).items).toHaveLength(1);
        expect((await s.grants.list({ workspaceId: ws.id, userId: 'usr_other' })).items).toHaveLength(0);
      });

      it('updates, and clears the store limit with null', async () => {
        const { grantId } = await chain();
        const a = await s.grants.update(grantId, {
          packs: ['sales', 'catalog'],
          customerData: false,
          storeLimit: { websites: [], storeViews: ['en'] },
        });
        expect(a).toMatchObject({
          packs: ['sales', 'catalog'],
          customerData: false,
          storeLimit: { storeViews: ['en'] },
        });
        const b = await s.grants.update(grantId, { storeLimit: null });
        expect('storeLimit' in b).toBe(false);
        expect(await s.grants.update(grantId, {})).toEqual(b);
        await rejects(s.grants.update(grantId, { storeLimit: { websites: [], storeViews: [] } }), 'invalid');
        await rejects(s.grants.update('grt_missing', {}), 'not-found');
      });

      it("deleting a grant revokes that user's device tokens for the workspace only", async () => {
        const { user, ws, store, cred, grantId, tokenId } = await chain();
        const ws2 = await mkWorkspace(store.id, 'second', cred.id);
        await mkGrant(ws2.id, user.id);
        const t2 = await s.tokens.create(
          { kind: 'device', userId: user.id, workspaceId: ws2.id, name: 'x', hash: hex(3) },
          T0,
        );
        const bo = await mkUser('bo@example.com');
        await mkGrant(ws.id, bo.id);
        const t3 = await s.tokens.create(
          { kind: 'device', userId: bo.id, workspaceId: ws.id, name: 'y', hash: hex(4) },
          T0,
        );
        await install('wishlist', 1);
        await switchOn(ws.id, 1);
        await s.grants.update(grantId, { extensions: ['wishlist'] });
        await s.grants.delete(grantId, T0 + 9);
        expect(await s.grants.get(grantId)).toBeUndefined();
        expect((await s.tokens.get(tokenId))?.revokedAt).toBe(T0 + 9);
        expect((await s.tokens.get(t2.id))?.revokedAt).toBeUndefined();
        expect((await s.tokens.get(t3.id))?.revokedAt).toBeUndefined();
        await rejects(s.grants.delete(grantId, T0), 'not-found');
      });
    });

    // ------------------------------------------------------------------------------------------------ tokens
    describe('tokens', () => {
      it('creates, finds by hash (unique), counts live, revokes and touches', async () => {
        const { user, ws, tokenId } = await chain();
        const t = await s.tokens.get(tokenId);
        expect(t).toMatchObject({ kind: 'device', name: 'laptop', hash: hex(1), workspaceId: ws.id });
        expect(await s.tokens.byHash(hex(1))).toEqual(t);
        expect(await s.tokens.byHash(hex(99))).toBeUndefined();
        await rejects(
          s.tokens.create(
            { kind: 'device', userId: user.id, workspaceId: ws.id, name: 'dup', hash: hex(1) },
            T0,
          ),
          'conflict',
        );
        await s.tokens.create(
          {
            kind: 'device',
            userId: user.id,
            workspaceId: ws.id,
            name: 'old',
            hash: hex(5),
            expiresAt: T0 + 100,
          },
          T0,
        );
        expect(await s.tokens.countLive(user.id, 'device', T0 + 50)).toBe(2);
        expect(await s.tokens.countLive(user.id, 'device', T0 + 100)).toBe(1); // expiry is exclusive
        expect(await s.tokens.countLive(user.id, 'admin', T0)).toBe(0);
        await s.tokens.revoke(tokenId, T0 + 20);
        expect(await s.tokens.countLive(user.id, 'device', T0 + 50)).toBe(1);
        await s.tokens.revoke(tokenId, T0 + 30); // idempotent: keeps the first time
        expect((await s.tokens.get(tokenId))?.revokedAt).toBe(T0 + 20);
        await rejects(s.tokens.revoke('tkn_missing', T0), 'not-found');
        await s.tokens.touch(tokenId, T0 + 60_000);
        await s.tokens.touch(tokenId, T0 + 1_000); // never moves backwards
        expect((await s.tokens.get(tokenId))?.lastUsedAt).toBe(T0 + 60_000);
        await s.tokens.touch('tkn_missing', T0); // never throws
      });

      it('requires a workspace for device tokens and none for admin tokens', async () => {
        const { user, ws } = await chain();
        await rejects(
          s.tokens.create({ kind: 'device', userId: user.id, name: 'a', hash: hex(6) }, T0),
          'invalid',
        );
        await rejects(
          s.tokens.create(
            { kind: 'admin', userId: user.id, workspaceId: ws.id, name: 'a', hash: hex(6) },
            T0,
          ),
          'invalid',
        );
        await rejects(
          s.tokens.create(
            { kind: 'device', userId: user.id, workspaceId: 'wsp_missing', name: 'a', hash: hex(6) },
            T0,
          ),
          'not-found',
        );
        await rejects(
          s.tokens.create({ kind: 'admin', userId: 'usr_missing', name: 'a', hash: hex(6) }, T0),
          'not-found',
        );
        await rejects(
          s.tokens.create({ kind: 'admin', userId: user.id, name: 'a', hash: 'not-a-hash' }, T0),
          'invalid',
        );
      });

      it('lists with filters', async () => {
        const { user, ws } = await chain();
        await s.tokens.create({ kind: 'admin', userId: user.id, name: 'ci', hash: hex(7) }, T0);
        expect((await s.tokens.list()).items).toHaveLength(2);
        expect((await s.tokens.list({ kind: 'admin' })).items).toHaveLength(1);
        expect((await s.tokens.list({ workspaceId: ws.id })).items).toHaveLength(1);
        expect((await s.tokens.list({ userId: user.id, kind: 'device' })).items).toHaveLength(1);
      });
    });

    // ------------------------------------------------------------------------------------------------ settings
    describe('settings', () => {
      it('gets, sets and overwrites', async () => {
        expect(await s.settings.get('audit.retentionDays')).toBeUndefined();
        await s.settings.set('audit.retentionDays', '90');
        await s.settings.set('audit.retentionDays', '30', {
          audit: audit({ action: 'settings.set', targetId: 'audit.retentionDays' }),
        });
        expect(await s.settings.get('audit.retentionDays')).toBe('30');
        expect((await s.audit.list()).items).toHaveLength(1);
      });
    });

    // ------------------------------------------------------------------------------------------------ audit
    describe('audit', () => {
      it('appends with a rising seq and lists newest first with filters', async () => {
        const { user, ws } = await chain();
        const a = await s.audit.append(
          audit({
            kind: 'tool',
            action: 'search_orders',
            extensionId: 'wishlist',
            extensionVersion: '1.0.0',
            extensionDigest: digest(1),
            previousDigest: digest(2),
            userId: user.id,
            workspaceId: ws.id,
            argNames: ['limit', 'status'],
            upstreamRequests: 2,
            durationMs: 31,
            requestId: 'req-1',
            at: T0 + 1,
          }),
        );
        const b = await s.audit.append(
          audit({
            kind: 'auth',
            action: 'token.refused',
            outcome: 'refused',
            errorCode: 'SAB_UNAUTHENTICATED',
            at: T0 + 2,
          }),
        );
        expect(b.seq).toBeGreaterThan(a.seq);
        const all = await s.audit.list();
        expect(all.items.map((r) => r.seq)).toEqual([b.seq, a.seq]);
        expect(all.items[1]).toEqual(a);
        expect(all.items[0]).toEqual(b);
        expect('userId' in (all.items[0] ?? {})).toBe(false);
        expect((await s.audit.list({ workspaceId: ws.id })).items.map((r) => r.seq)).toEqual([a.seq]);
        expect((await s.audit.list({ userId: user.id })).items).toHaveLength(1);
        expect((await s.audit.list({ extensionId: 'wishlist' })).items).toEqual([a]);
        expect((await s.audit.list({ extensionId: 'reviews' })).items).toEqual([]);
        expect((await s.audit.list({ since: T0 + 2 })).items.map((r) => r.seq)).toEqual([b.seq]);
      });

      it('purges old rows, at most max per call', async () => {
        for (let i = 0; i < 5; i++) await s.audit.append(audit({ at: T0 + i }));
        expect(await s.audit.purge(T0 + 3, 2)).toBe(2);
        expect(await s.audit.purge(T0 + 3, 10)).toBe(1);
        expect(await s.audit.purge(T0 + 3, 10)).toBe(0);
        expect((await s.audit.list()).items.map((r) => r.at)).toEqual([T0 + 4, T0 + 3]);
        await rejects(s.audit.purge(T0, 0), 'invalid');
      });

      it('refuses a malformed row', async () => {
        await rejects(s.audit.append(audit({ kind: 'bogus' as 'tool' })), 'invalid');
      });
    });

    // ------------------------------------------------------------------------------------------------ audit atomicity
    describe('mutation audit', () => {
      it('writes the audit row with the mutation and fills targetId for creates', async () => {
        const u = await s.users.create({ name: 'Ada', email: 'ada@example.com', role: 'owner' }, T0, {
          audit: audit({ action: 'user.create', userId: 'usr_actor' }),
        });
        const rows = (await s.audit.list()).items;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ action: 'user.create', targetId: u.id, userId: 'usr_actor' });
        const kept = await s.users.create({ name: 'Bo', email: 'bo@example.com', role: 'member' }, T0, {
          audit: audit({ action: 'user.create', targetId: 'explicit' }),
        });
        expect((await s.audit.list()).items[0]?.targetId).toBe('explicit');
        expect(kept.id).not.toBe('explicit');
      });

      it('writes nothing, audit row included, when the mutation fails', async () => {
        await mkUser('ada@example.com');
        await rejects(
          s.users.create({ name: 'Dup', email: 'ada@example.com', role: 'member' }, T0, {
            audit: audit({ action: 'user.create' }),
          }),
          'conflict',
        );
        expect((await s.audit.list()).items).toHaveLength(0);
        expect(await s.users.count()).toBe(1);
        const st = await mkStore();
        await mkCred(st.id);
        await rejects(s.stores.delete(st.id, { audit: audit({ action: 'store.delete' }) }), 'conflict');
        expect((await s.audit.list()).items).toHaveLength(0);
      });

      it('writes no mutation when the audit row cannot be written', async () => {
        const bad = audit({ kind: 'bogus' as 'tool' });
        await rejects(
          s.users.create({ name: 'Ada', email: 'ada@example.com', role: 'member' }, T0, { audit: bad }),
          'invalid',
        );
        expect(await s.users.count()).toBe(0);
        const u = await mkUser('bo@example.com');
        await rejects(s.users.update(u.id, { name: 'Changed' }, { audit: bad }), 'invalid');
        expect((await s.users.get(u.id))?.name).toBe('Person bo@example.com');
        const { ws, grantId, tokenId } = await chain();
        await rejects(s.grants.delete(grantId, T0 + 1, { audit: bad }), 'invalid');
        expect(await s.grants.get(grantId)).toBeDefined();
        expect((await s.tokens.get(tokenId))?.revokedAt).toBeUndefined();
        await rejects(s.workspaces.delete(ws.id, T0 + 1, { audit: bad }), 'invalid');
        expect(await s.workspaces.get(ws.id)).toBeDefined();
        expect((await s.tokens.get(tokenId))?.revokedAt).toBeUndefined();
        await rejects(s.settings.set('k', 'v', { audit: bad }), 'invalid');
        expect(await s.settings.get('k')).toBeUndefined();
        await rejects(s.tokens.revoke(tokenId, T0 + 1, { audit: bad }), 'invalid');
        expect((await s.tokens.get(tokenId))?.revokedAt).toBeUndefined();
      });

      it('changes nothing of extensions and credentials when the audit row cannot be written', async () => {
        const o = { audit: audit({ kind: 'bogus' as 'tool' }) };
        const { ws, cred, grantId } = await chain();
        await install('wishlist', 1);
        await install('wishlist', 2);
        await install('reviews', 3);
        await switchOn(ws.id, 1);
        await s.grants.update(grantId, { extensions: ['wishlist'] });
        const before = await s.workspaceExtensions.list(ws.id);
        await rejects(s.extensions.install(manifest('other', 4), T0, o), 'invalid');
        expect(await s.extensions.byDigest(digest(4))).toBeUndefined();
        await rejects(s.extensions.uninstall(digest(3), o), 'invalid');
        expect(await s.extensions.byDigest(digest(3))).toBeDefined();
        await rejects(
          s.workspaceExtensions.set({ workspaceId: ws.id, digest: digest(2), expect: digest(1) }, T0, o),
          'invalid',
        );
        await rejects(s.workspaceExtensions.remove(ws.id, 'wishlist', o), 'invalid');
        expect(await s.workspaceExtensions.list(ws.id)).toEqual(before);
        await rejects(s.grants.update(grantId, { extensions: [] }, o), 'invalid');
        expect((await s.grants.get(grantId))?.extensions).toEqual(['wishlist']);
        await rejects(s.credentials.replace(cred.id, { sealed: sealed(2), hint: 'x' }, o), 'invalid');
        await rejects(s.credentials.setValidation(cred.id, 1, { checkedAt: T0, status: 'ok' }, o), 'invalid');
        expect(await s.credentials.get(cred.id)).toEqual(cred);
      });

      it('audits every kind of mutation', async () => {
        const o = (action: string): { audit: NewAuditRecord } => ({ audit: audit({ action }) });
        const u = await s.users.create(
          { name: 'A', email: 'a@example.com', role: 'member' },
          T0,
          o('user.create'),
        );
        await s.users.update(u.id, { name: 'B' }, o('user.update'));
        const st = await s.stores.create(
          { name: 'demo', url: 'https://demo.example.com/' },
          T0,
          o('store.create'),
        );
        const cid = newId('crd');
        await s.credentials.create(
          { id: cid, storeId: st.id, name: 'ops', authKind: 'bearer', sealed: sealed(), hint: 'abcd' },
          T0,
          o('credential.create'),
        );
        await s.credentials.replace(cid, { sealed: sealed(2), hint: 'efgh' }, o('credential.replace'));
        const w = await s.workspaces.create(
          { slug: 'w1', name: 'W', storeId: st.id, mode: 'shared', credentialId: cid, packs: [], ...plain },
          T0,
          o('workspace.create'),
        );
        await s.workspaces.update(w.id, { name: 'W2' }, o('workspace.update'));
        await s.extensions.install(manifest('wishlist', 1), T0, o('extension.install'));
        await s.workspaceExtensions.set(
          { workspaceId: w.id, digest: digest(1), expect: null },
          T0,
          o('extension.set'),
        );
        const g = await s.grants.create(
          { workspaceId: w.id, userId: u.id, packs: [], extensions: ['wishlist'], ...plain },
          T0,
          o('grant.create'),
        );
        await s.grants.update(g.id, { extensions: [] }, o('grant.update'));
        const t = await s.tokens.create(
          { kind: 'device', userId: u.id, workspaceId: w.id, name: 't', hash: hex(1) },
          T0,
          o('token.create'),
        );
        await s.tokens.revoke(t.id, T0, o('token.revoke'));
        await s.grants.delete(g.id, T0, o('grant.delete'));
        await s.workspaceExtensions.remove(w.id, 'wishlist', o('extension.remove'));
        await s.extensions.uninstall(digest(1), o('extension.uninstall'));
        await s.workspaces.delete(w.id, T0, o('workspace.delete'));
        await s.credentials.delete(cid, o('credential.delete'));
        await s.stores.delete(st.id, o('store.delete'));
        const rows = (await s.audit.list({ limit: 100 })).items.toReversed();
        expect(rows.map((r) => r.action)).toEqual([
          'user.create',
          'user.update',
          'store.create',
          'credential.create',
          'credential.replace',
          'workspace.create',
          'workspace.update',
          'extension.install',
          'extension.set',
          'grant.create',
          'grant.update',
          'token.create',
          'token.revoke',
          'grant.delete',
          'extension.remove',
          'extension.uninstall',
          'workspace.delete',
          'credential.delete',
          'store.delete',
        ]);
        expect(rows[0]?.targetId).toBe(u.id);
        expect(rows[2]?.targetId).toBe(st.id);
        expect(rows[3]?.targetId).toBe(cid);
        expect(rows[1]?.targetId).toBeUndefined(); // only creates are filled in
      });
    });

    // ------------------------------------------------------------------------------------------------ paging
    describe('paging', () => {
      it('walks lists in stable, gap-free, duplicate-free keyset pages', async () => {
        // Equal timestamps exercise the id tie-break.
        const made: string[] = [];
        for (let n = 0; n < 7; n++)
          made.push((await mkUser(`u${n}@example.com`, 'member', T0 + (n < 4 ? 0 : n))).id);
        for (const limit of [1, 2, 3, 7, 50]) {
          const seen: string[] = [];
          let after: string | undefined;
          let pages = 0;
          do {
            const p = await s.users.list({ limit, ...(after ? { after } : {}) });
            expect(p.items.length).toBeLessThanOrEqual(limit);
            seen.push(...p.items.map((u) => u.id));
            after = p.next;
            pages++;
          } while (after);
          expect(new Set(seen).size).toBe(7);
          expect(seen.slice().sort()).toEqual(made.slice().sort());
          expect(pages).toBe(Math.ceil(7 / limit));
        }
        const first = await s.users.list({ limit: 3 });
        expect(await s.users.list({ limit: 3 })).toEqual(first);
        expect((await s.users.list({ limit: 7 })).next).toBeUndefined();
        expect((await s.users.list()).items).toHaveLength(7); // default limit
      });

      it('is not disturbed by inserts behind the cursor', async () => {
        for (let n = 0; n < 4; n++) await mkUser(`u${n}@example.com`, 'member', T0 + 10 + n);
        const p1 = await s.users.list({ limit: 2 });
        await mkUser('early@example.com', 'member', T0); // sorts before the cursor
        const p2 = await s.users.list({ limit: 2, ...(p1.next ? { after: p1.next } : {}) });
        expect(p2.items.map((u) => u.email)).toEqual(['u2@example.com', 'u3@example.com']);
      });

      it('pages audit rows newest first by seq', async () => {
        const seqs: number[] = [];
        for (let n = 0; n < 5; n++) seqs.push((await s.audit.append(audit({ at: T0 }))).seq);
        const seen: number[] = [];
        let after: string | undefined;
        do {
          const p = await s.audit.list({ limit: 2, ...(after ? { after } : {}) });
          seen.push(...p.items.map((r) => r.seq));
          after = p.next;
        } while (after);
        expect(seen).toEqual(seqs.slice().reverse());
      });

      it('pages every other list too', async () => {
        const st = await mkStore('s0');
        await mkStore('s1');
        await mkStore('s2');
        expect((await s.stores.list({ limit: 2 })).next).toBeDefined();
        const c = await mkCred(st.id, 'c0');
        await mkCred(st.id, 'c1');
        expect((await s.credentials.list({ limit: 1 })).next).toBeDefined();
        const w0 = await mkWorkspace(st.id, 'w0', c.id);
        await mkWorkspace(st.id, 'w1', c.id);
        expect((await s.workspaces.list({ limit: 1 })).next).toBeDefined();
        const u0 = await mkUser('a@example.com');
        const u1 = await mkUser('b@example.com');
        await mkGrant(w0.id, u0.id);
        await mkGrant(w0.id, u1.id);
        expect((await s.grants.list({ limit: 1 })).next).toBeDefined();
        await s.tokens.create({ kind: 'admin', userId: u0.id, name: 'a', hash: hex(1) }, T0);
        await s.tokens.create({ kind: 'admin', userId: u0.id, name: 'b', hash: hex(2) }, T0);
        expect((await s.tokens.list({ limit: 1 })).next).toBeDefined();
      });

      it('refuses bad cursors and limits with a message that does not echo them', async () => {
        await mkUser('a@example.com');
        const garbage = [
          'garbage!!',
          '',
          'e30', // {}
          'WyJ1c3IiXQ', // ["usr"]
          'WyJ1c3IiLCJ4IiwxXQ', // ["usr","x",1]: wrong types
          btoa(JSON.stringify(['sto', 1, 'x'])).replaceAll('=', ''), // another list's tag
          'A'.repeat(600),
        ];
        for (const after of garbage) {
          const e = await rejects(s.users.list({ after }), 'invalid');
          if (after) expect(e.message).not.toContain(after);
        }
        await rejects(s.audit.list({ after: 'nope' }), 'invalid');
        await rejects(s.credentials.listNotWrappedWith(1, { after: 'nope' }), 'invalid');
        await mkUser('b@example.com');
        const real = (await s.users.list({ limit: 1 })).next as string;
        await rejects(s.stores.list({ after: real }), 'invalid'); // a user cursor on the store list
        for (const limit of [0, -1, 101, 1.5, Number.NaN]) await rejects(s.users.list({ limit }), 'invalid');
        expect((await s.users.list({ limit: 100 })).items).toHaveLength(2);
      });
    });

    // ------------------------------------------------------------------------------------------------ access
    describe('access()', () => {
      const get = (hash = hex(1), slug = 'demo-ops', now = T0 + 1): Promise<AccessRow | undefined> =>
        s.access(hash, slug, now);

      it('returns the whole effective-permission row in one call', async () => {
        const { user, store, cred, ws, grantId, tokenId } = await chain();
        const row = await get();
        expect(row?.token.id).toBe(tokenId);
        expect(row?.user).toEqual(user);
        expect(row?.workspace).toEqual(ws);
        expect(row?.store).toEqual(store);
        expect(row?.credential).toEqual(cred);
        expect(row?.grant).toEqual(await s.grants.get(grantId));
        expect(row?.extensions).toEqual([]);
      });

      it('carries the extensions that are on and granted, at the pinned version', async () => {
        const { ws, grantId } = await chain();
        await install('wishlist', 1);
        await install('wishlist', 2);
        await install('reviews', 3);
        await install('ungranted', 4);
        await switchOn(ws.id, 1);
        await switchOn(ws.id, 2, 1);
        await switchOn(ws.id, 3);
        await switchOn(ws.id, 4);
        await s.grants.update(grantId, { extensions: ['wishlist', 'reviews'] });
        const on = await s.workspaceExtensions.list(ws.id);
        const row = await get();
        expect(row?.extensions).toEqual(on.filter((e) => e.extensionId !== 'ungranted'));
        expect(row?.extensions[1]).toMatchObject({ version: '1.0.2', previousDigest: digest(1) });
        expect(row?.grant.extensions).toEqual(['reviews', 'wishlist']);
        await s.workspaceExtensions.remove(ws.id, 'reviews');
        expect((await get())?.extensions.map((e) => e.extensionId)).toEqual(['wishlist']);
      });

      it('refuses an unknown token, an unknown slug and a token for another workspace', async () => {
        const { user, store, cred } = await chain();
        expect(await get(hex(404))).toBeUndefined();
        expect(await get(hex(1), 'no-such')).toBeUndefined();
        const other = await mkWorkspace(store.id, 'other-ws', cred.id);
        await mkGrant(other.id, user.id);
        expect(await get(hex(1), 'other-ws')).toBeUndefined(); // the token is bound to demo-ops
      });

      it('refuses revoked, expired and admin tokens', async () => {
        const { user, ws, tokenId } = await chain();
        await s.tokens.create(
          {
            kind: 'device',
            userId: user.id,
            workspaceId: ws.id,
            name: 'e',
            hash: hex(9),
            expiresAt: T0 + 100,
          },
          T0,
        );
        expect(await get(hex(9), 'demo-ops', T0 + 99)).toBeDefined();
        expect(await get(hex(9), 'demo-ops', T0 + 100)).toBeUndefined();
        await s.tokens.create({ kind: 'admin', userId: user.id, name: 'a', hash: hex(10) }, T0);
        expect(await get(hex(10))).toBeUndefined();
        await s.tokens.revoke(tokenId, T0 + 5);
        expect(await get()).toBeUndefined();
      });

      it('refuses a disabled user and a user without a grant', async () => {
        const { user, ws, grantId } = await chain();
        await s.users.update(user.id, { disabledAt: T0 });
        expect(await get()).toBeUndefined();
        await s.users.update(user.id, { disabledAt: null });
        // Revoked for good: a person who is enabled again makes a new one.
        expect(await get()).toBeUndefined();
        await s.tokens.create(
          { kind: 'device', userId: user.id, workspaceId: ws.id, name: 'new', hash: hex(12) },
          T0,
        );
        expect(await get(hex(12))).toBeDefined();
        // Enabling who is enabled changes nothing; who was disabled by an older version loses what was left.
        await s.users.update(user.id, { disabledAt: null });
        expect(await get(hex(12))).toBeDefined();
        await s.users.update(user.id, { disabledAt: T0 });
        await s.tokens.create(
          { kind: 'device', userId: user.id, workspaceId: ws.id, name: 'old', hash: hex(13) },
          T0,
        );
        await s.users.update(user.id, { disabledAt: null });
        expect(await get(hex(13))).toBeUndefined();
        await s.tokens.create(
          { kind: 'device', userId: user.id, workspaceId: ws.id, name: 'newer', hash: hex(14) },
          T0,
        );
        expect(await get(hex(14))).toBeDefined();
        await s.grants.delete(grantId, T0 + 2);
        expect(await get(hex(14))).toBeUndefined();
        const bo = await mkUser('bo@example.com');
        await s.tokens.create(
          { kind: 'device', userId: bo.id, workspaceId: ws.id, name: 'x', hash: hex(11) },
          T0,
        );
        expect(await get(hex(11))).toBeUndefined(); // no grant for bo
      });
    });

    // ------------------------------------------------------------------------------------------------ limits
    describe('limits', () => {
      it('counts hits in a fixed window and resets when it ends', async () => {
        const r = [];
        for (let n = 0; n < 4; n++) r.push(await s.limits.hit('k', 3, 1000, T0 + n));
        expect(r.map((x) => x.allowed)).toEqual([true, true, true, false]);
        expect(r.map((x) => x.count)).toEqual([1, 2, 3, 3]);
        expect(r.every((x) => x.resetAt === T0 + 1000)).toBe(true);
        expect((await s.limits.hit('other', 3, 1000, T0)).count).toBe(1); // keys are independent
        expect(await s.limits.hit('k', 3, 1000, T0 + 1000)).toEqual({
          allowed: true,
          count: 1,
          resetAt: T0 + 2000,
        });
        await rejects(s.limits.hit('k', 0, 1000, T0), 'invalid');
        await rejects(s.limits.hit('k', 1, 0, T0), 'invalid');
      });

      it('is atomic under concurrent hits', async () => {
        const res = await Promise.all(Array.from({ length: 20 }, () => s.limits.hit('burst', 5, 60_000, T0)));
        expect(res.filter((x) => x.allowed)).toHaveLength(5);
      });

      it('takes at most max slots, frees them on release and ends those of crashed holders', async () => {
        const a = await s.limits.take(slot('c', 2), T0);
        const b = await s.limits.take(slot('c', 2), T0 + 1);
        if (!a.taken || !b.taken) throw new Error('both fit');
        expect(a.leaseIds).not.toEqual(b.leaseIds);
        const refused = await s.limits.take(slot('c', 2), T0 + 2);
        expect(refused).toEqual({ taken: false, ticket: expect.any(String), full: 'c' });
        expect(await s.limits.take(slot('d', 2), T0 + 2)).toMatchObject({ taken: true }); // other key
        await s.limits.release([...a.leaseIds, 'lse_unknown']);
        await s.limits.release([]);
        if (refused.taken) throw new Error('was full');
        expect(await s.limits.take({ ...slot('c', 2), ticket: refused.ticket }, T0 + 3)).toMatchObject({
          taken: true,
        });
        // b (from T0+1) ends at T0+1001; the slot from T0+3 lives until T0+1003.
        expect(await s.limits.take(slot('c', 2), T0 + 1000)).toMatchObject({ taken: false });
        // The tickets of those who gave up without a word end too.
        expect(await s.limits.take(slot('c', 2), T0 + 9000)).toMatchObject({ taken: true });
        for (const bad of [slot('c', 0), { ...slot('c', 1), ttlMs: 0 }, { ...slot('c', 1), slots: [] }])
          await rejects(s.limits.take(bad, T0), 'invalid');
      });

      it('takes every slot of a request or none, and names the first that is full', async () => {
        const mine = { key: 'mine', max: 1 };
        const all = { key: 'all', max: 2 };
        const both = { ...slot('x', 1), slots: [mine, all] };
        const first = await s.limits.take(both, T0);
        if (!first.taken) throw new Error('free');
        expect(first.leaseIds).toHaveLength(2);
        const again = await s.limits.take({ ...both, waitKey: 'w1' }, T0);
        expect(again).toMatchObject({ taken: false, full: 'mine' });
        // Nothing of the refused one stays: "all" has room for one more, and only for one.
        const rest = { ...slot('all', 2), waitKey: 'w2' };
        expect(await s.limits.take(rest, T0)).toMatchObject({ taken: true });
        expect(await s.limits.take(rest, T0)).toMatchObject({ taken: false, full: 'all' });
        expect(await s.limits.take({ ...both, waitKey: 'w3' }, T0)).toMatchObject({ full: 'mine' });
      });

      it('lets those who wait go first', async () => {
        const held = await s.limits.take(slot('q', 1), T0);
        const waiting = await s.limits.take(slot('q', 1), T0);
        if (!held.taken || waiting.taken) throw new Error('one slot');
        await s.limits.release(held.leaseIds);
        const newcomer = await s.limits.take(slot('q', 1), T0);
        expect(newcomer).toEqual({ taken: false, ticket: expect.any(String) });
        const again = await s.limits.take({ ...slot('q', 1), waited: true }, T0);
        if (!again.taken) throw new Error('one who let others go first before does not do so again');
        await s.limits.release(again.leaseIds);
        const got = await s.limits.take({ ...slot('q', 1), ticket: waiting.ticket }, T0);
        if (!got.taken || newcomer.taken) throw new Error('the one who waited has it');
        await s.limits.release([...got.leaseIds, newcomer.ticket]);
        expect(await s.limits.take(slot('q', 1), T0)).toMatchObject({ taken: true }); // no ticket is left
      });

      it('takes nothing while a back-off lasts', async () => {
        await s.limits.setBackoff('bo:p', T0 + 500);
        expect(await s.limits.take(slot('p', 1), T0)).toEqual({
          taken: false,
          ticket: expect.any(String),
          pausedUntil: T0 + 500,
        });
        expect(await s.limits.take({ ...slot('p', 1), waitKey: 'other' }, T0 + 500)).toMatchObject({
          taken: true,
        });
      });

      it('never gives out too many slots at the same time', async () => {
        const res = await Promise.all(
          Array.from({ length: 12 }, () => s.limits.take({ ...slot('race', 3), ticket: 'lsw_none' }, T0)),
        );
        expect(res.filter((x) => x.taken)).toHaveLength(3);
      });

      it('moves the back-off only later', async () => {
        expect(await s.limits.backoffUntil('b', T0)).toBeUndefined();
        await s.limits.setBackoff('b', T0 + 500);
        await s.limits.setBackoff('b', T0 + 200); // earlier: ignored
        expect(await s.limits.backoffUntil('b', T0)).toBe(T0 + 500);
        await s.limits.setBackoff('b', T0 + 900);
        expect(await s.limits.backoffUntil('b', T0)).toBe(T0 + 900);
        expect(await s.limits.backoffUntil('b', T0 + 900)).toBeUndefined(); // over
        expect(await s.limits.backoffUntil('other', T0)).toBeUndefined();
        await s.limits.clearBackoff('b');
        expect(await s.limits.backoffUntil('b', T0)).toBeUndefined();
      });
    });

    // ------------------------------------------------------------------------------------------------ atomic guards
    describe('configuration (ADR-0031)', () => {
      const none = {
        audit: [],
        users: [],
        stores: [],
        versions: [],
        workspaces: [],
        workspaceUpdates: [],
        pins: [],
        grants: [],
        grantUpdates: [],
        remade: [],
      };
      const rid = (prefix: string): string => newId(prefix, (n) => crypto.getRandomValues(new Uint8Array(n)));

      it('reads every table without any secret', async () => {
        const { ws, grantId } = await chain();
        const grant = await s.grants.get(grantId);
        const state = await s.config.read();
        expect(state.full).toEqual([]);
        expect(state.workspaces).toEqual([ws]);
        expect(state.grants).toEqual([grant]);
        expect(Object.keys(state.credentials[0] ?? {}).sort()).toEqual(['authKind', 'id', 'name', 'storeId']);
        expect(JSON.stringify(state.marks)).not.toContain(sealed().ct);
      });

      it('leaves erased accounts out, so that they fill no room', async () => {
        const gone = await s.users.create({ name: 'Gone', email: 'gone@example.com', role: 'member' }, 1);
        const here = await s.users.create({ name: 'Here', email: 'here@example.com', role: 'member' }, 1);
        await s.users.erase(gone.id, 2);
        expect((await s.config.read()).users.map((u) => u.id)).toEqual([here.id]);
      });

      it('tells what is code, and which ids ever were', async () => {
        const code = { extensionId: 'acme-code', version: '1.0.0', title: 'Code', manifest: '{}' };
        const digest = `sha256:${'c'.repeat(64)}`;
        await s.extensions.recordCode([{ ...code, digest }], 1);
        const state = await s.config.read();
        expect(state.versions).toMatchObject([{ extensionId: 'acme-code', kind: 'code' }]);
        expect(state.codeIds).toEqual(['acme-code']);
        await s.extensions.uninstall(digest);
        expect((await s.config.read()).codeIds).toEqual(['acme-code']);
      });

      it('makes a grant again as the server does, and only while what was read still holds', async () => {
        const { ws, grantId } = await chain();
        const userId = (await s.grants.get(grantId))?.userId as string;
        await s.grants.update(grantId, { quotas: { callsPerDay: 5 } });
        await s.grants.delete(grantId, 2);
        const pair = { workspaceId: ws.id, userId };
        const [left] = await s.config.removedGrants([pair]);
        expect(left).toMatchObject({ grantId, quotas: { callsPerDay: 5 } });
        const state = await s.config.read();
        const made = rid('grt');
        const grant = {
          id: made,
          ...pair,
          packs: [],
          extensions: [],
          customerData: false,
          quotas: { callsPerDay: 5 },
        };
        const remade = { ...pair, grantId: made, replaces: grantId, seen: left?.seen as string };
        const changes = { ...none, grants: [grant] };
        // Something else was there when the plan was made.
        for (const stale of [
          { ...remade, seen: '{}' },
          { ...pair, grantId: made },
        ])
          await expect(s.config.apply({ ...changes, remade: [stale] }, state.marks, 3)).rejects.toMatchObject(
            { code: 'conflict' },
          );
        await s.config.apply({ ...changes, remade: [remade] }, state.marks, 3);
        expect(await s.grants.removedQuotas(ws.id, userId)).toBeUndefined();
        expect((await s.grants.get(made))?.quotas).toEqual({ callsPerDay: 5 });
      });

      it('writes a whole import, with its audit rows, in one step', async () => {
        const state = await s.config.read();
        const [user, store, workspace, made] = [rid('usr'), rid('sto'), rid('wsp'), rid('grt')];
        const version = manifest('acme-claims', 1);
        const grant = {
          id: made,
          workspaceId: workspace,
          userId: user,
          packs: ['orders'],
          extensions: ['acme-claims'],
          customerData: true,
          writes: true,
          storeLimit: { websites: ['base'], storeViews: [] },
          quotas: { callsPerDay: 'unlimited' as const },
        };
        const record = {
          id: workspace,
          slug: 'moved',
          name: 'Moved',
          storeId: store,
          mode: 'personal' as const,
          packs: ['orders'],
          customerData: true,
          writes: true,
          writesExperimental: false,
          writeApproval: 'client' as const,
          quotas: { callsPerDay: 5 },
          storeAdminUrl: 'https://example.com/admin',
        };
        await s.config.apply(
          {
            ...none,
            audit: [audit({ action: 'config.import' })],
            users: [{ id: user, name: 'Bo', email: 'bo@example.com', role: 'member' }],
            stores: [{ id: store, name: 'moved', url: 'https://example.com' }],
            versions: [version],
            workspaces: [record],
            pins: [
              { workspaceId: workspace, extensionId: 'acme-claims', digest: version.digest, writes: true },
            ],
            grants: [grant],
          },
          state.marks,
          T0,
        );
        expect(await s.workspaces.get(workspace)).toEqual({ ...record, createdAt: T0 });
        expect(await s.grants.get(made)).toEqual({ ...grant, createdAt: T0 });
        expect((await s.workspaceExtensions.list(workspace))[0]).toMatchObject({ writes: true });
        expect((await s.audit.list()).items.map((r) => r.action)).toContain('config.import');

        // Then changes of what exists: another version remembers the one before.
        const next = manifest('acme-claims', 2);
        const { createdAt: _at, ...now } = (await s.workspaces.get(workspace)) as WorkspaceRecord;
        await s.config.apply(
          {
            ...none,
            versions: [next],
            workspaceUpdates: [{ ...now, name: 'Renamed', customerData: false }],
            pins: [
              { workspaceId: workspace, extensionId: 'acme-claims', digest: next.digest, writes: false },
            ],
            grantUpdates: [{ ...grant, extensions: [], writes: false }],
          },
          (await s.config.read()).marks,
          T0 + 1,
        );
        expect(await s.workspaces.get(workspace)).toMatchObject({ name: 'Renamed', customerData: false });
        expect((await s.workspaceExtensions.list(workspace))[0]).toMatchObject({
          digest: next.digest,
          previousDigest: version.digest,
          writes: false,
        });
        expect(await s.grants.get(made)).toMatchObject({ extensions: [], writes: false });
      });

      it('writes nothing when anything changed since the read, or when one statement fails', async () => {
        const { ws, grantId, user } = await chain();
        const add = {
          ...none,
          audit: [audit({ action: 'config.import' })],
          stores: [{ id: rid('sto'), name: 'moved', url: 'https://example.com' }],
        };
        const changesMadeMeanwhile: Array<() => Promise<unknown>> = [
          () => s.users.update(user.id, { name: 'Other' }),
          () => s.workspaces.update(ws.id, { customerData: true }),
          () => s.grants.update(grantId, { writes: true }),
          () => s.stores.create({ name: 'meanwhile', url: 'https://example.com' }, T0),
        ];
        for (const meanwhile of changesMadeMeanwhile) {
          const { marks } = await s.config.read();
          await meanwhile();
          await rejects(s.config.apply(add, marks, T0), 'conflict');
        }
        const { marks } = await s.config.read();
        const twice = { ...add, stores: [...add.stores, ...add.stores] };
        await rejects(s.config.apply(twice, marks, T0), 'conflict');
        expect(await s.stores.byName('moved')).toBeUndefined();
        expect((await s.audit.list()).items.filter((r) => r.action === 'config.import')).toEqual([]);
        await s.config.apply(add, marks, T0);
        expect(await s.stores.byName('moved')).toBeDefined();
      });
    });

    describe('compare-and-set, caps and erase', () => {
      it('caps live tokens in the insert itself', async () => {
        const { user, ws } = await chain(); // one live device token already
        const mk = (n: number, maxLive?: number) =>
          s.tokens.create(
            { kind: 'device', userId: user.id, workspaceId: ws.id, name: `t${n}`, hash: hex(100 + n) },
            T0,
            { audit: audit({ action: 'token.create' }), ...(maxLive === undefined ? {} : { maxLive }) },
          );
        await mk(1, 3);
        await mk(2, 3);
        await rejects(mk(3, 3), 'conflict');
        expect(await s.tokens.countLive(user.id, 'device', T0)).toBe(3);
        expect((await s.audit.list()).items.filter((r) => r.action === 'token.create')).toHaveLength(2);
        const burst = await Promise.allSettled(Array.from({ length: 8 }, (_, n) => mk(10 + n, 5)));
        expect(burst.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
        expect(await s.tokens.countLive(user.id, 'device', T0)).toBe(5);
        // Another kind has its own count.
        await s.users.update(user.id, { role: 'admin' });
        await s.tokens.create({ kind: 'admin', userId: user.id, name: 'a', hash: hex(200) }, T0, {
          maxLive: 1,
        });
        const none = { userId: user.id, kind: 'device' as const, name: 'n', hash: hex(201) };
        await rejects(
          s.tokens.create({ ...none, workspaceId: 'wsp_missing' }, T0, { maxLive: 50 }),
          'not-found',
        );
      });

      it('keeps one enabled owner when asked, in the same statement', async () => {
        const a = await mkUser('a@example.com', 'owner');
        const b = await mkUser('b@example.com', 'owner');
        const keep = { keepOneOwner: true };
        const demote = (id: string) => s.users.update(id, { role: 'admin' }, keep);
        const results = await Promise.allSettled([demote(a.id), demote(b.id)]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        expect((rejected.reason as StorageError).code).toBe('conflict');
        expect(await s.users.count('owner')).toBe(1);
        const last = (await s.users.list()).items.find((u) => u.role === 'owner') as UserRecord;
        await rejects(s.users.update(last.id, { disabledAt: T0 }, keep), 'conflict');
        await rejects(
          s.users.update(last.id, { role: 'member' }, { ...keep, audit: audit({ action: 'user.update' }) }),
          'conflict',
        );
        expect((await s.audit.list()).items.filter((r) => r.action === 'user.update')).toHaveLength(0);
        // Renaming the last owner is fine; so is the same change without the option.
        await s.users.update(last.id, { name: 'Renamed' }, keep);
        await s.users.update(last.id, { disabledAt: T0 });
      });

      it('revokes the admin tokens of a person who becomes a member', async () => {
        const { user, tokenId } = await chain();
        await s.users.update(user.id, { role: 'admin' });
        const t = await s.tokens.create({ kind: 'admin', userId: user.id, name: 'a', hash: hex(2) }, T0);
        await s.users.update(user.id, { role: 'member' }, { audit: audit({ at: T0 + 3 }) });
        expect((await s.tokens.get(t.id))?.revokedAt).toBe(T0 + 3);
        expect((await s.tokens.get(tokenId))?.revokedAt).toBeUndefined();
      });

      it('erases a user: tokens revoked, grants gone, name and email blanked, owner guard held', async () => {
        const { user, ws, tokenId, grantId } = await chain();
        await install('wishlist', 1);
        await switchOn(ws.id, 1);
        await s.grants.update(grantId, { extensions: ['wishlist'] });
        const other = await mkUser('other@example.com');
        await mkGrant(ws.id, other.id);
        const erased = await s.users.erase(user.id, T0 + 5, { audit: audit({ action: 'user.erase' }) });
        expect(erased).toMatchObject({
          id: user.id,
          name: '(erased)',
          email: `erased-${user.id}@invalid`,
          disabledAt: T0 + 5,
        });
        expect((await s.tokens.get(tokenId))?.revokedAt).toBe(T0 + 5);
        expect((await s.grants.list({ userId: user.id })).items).toHaveLength(0);
        expect((await s.grants.list({ userId: other.id })).items).toHaveLength(1);
        expect(await s.users.byEmail('ada@example.com')).toBeUndefined();
        expect((await s.audit.list()).items.some((r) => r.action === 'user.erase')).toBe(true);
        await rejects(s.users.erase('usr_missing', T0), 'not-found');

        const only = await mkUser('boss@example.com', 'owner');
        const tok = await s.tokens.create({ kind: 'admin', userId: only.id, name: 'a', hash: hex(77) }, T0);
        await rejects(s.users.erase(only.id, T0 + 6), 'conflict');
        expect((await s.users.get(only.id))?.name).not.toBe('(erased)');
        expect((await s.tokens.get(tok.id))?.revokedAt).toBeUndefined();
        const second = await mkUser('second@example.com', 'owner');
        await s.users.erase(only.id, T0 + 7);
        await rejects(s.users.erase(second.id, T0 + 8), 'conflict');
      });

      it('puts the workspace id on the audit row of a workspace create', async () => {
        const st = await mkStore();
        const c = await mkCred(st.id);
        const w = await s.workspaces.create(
          {
            slug: 'audited',
            name: 'Audited',
            storeId: st.id,
            mode: 'shared',
            credentialId: c.id,
            packs: [],
            ...plain,
          },
          T0,
          { audit: audit({ action: 'workspace.create' }) },
        );
        const row = (await s.audit.list({ workspaceId: w.id })).items[0];
        expect(row).toMatchObject({ action: 'workspace.create', targetId: w.id, workspaceId: w.id });
      });

      it('purges only expired windows, leases and back-offs, in bounded batches', async () => {
        await s.limits.hit('w-old', 5, 1000, T0);
        await s.limits.hit('w-live', 5, 60_000, T0);
        await s.limits.take(slot('l', 5), T0);
        await s.limits.take({ ...slot('l', 5), ttlMs: 100_000 }, T0);
        await s.limits.setBackoff('b-old', T0 + 500);
        await s.limits.setBackoff('b-live', T0 + 90_000);
        const now = T0 + 2000;
        expect(await s.limits.purge(now, 1)).toBe(3); // one of each kind per call
        expect(await s.limits.purge(now, 10)).toBe(0);
        expect(await s.limits.hit('w-live', 5, 60_000, now)).toMatchObject({ count: 2 });
        expect(await s.limits.backoffUntil('b-live', now)).toBe(T0 + 90_000);
        expect(await s.limits.take(slot('l', 1), now)).toMatchObject({ taken: false, full: 'l' }); // the live one stayed
        await rejects(s.limits.purge(now, 0), 'invalid');
      });
    });
  });
}
