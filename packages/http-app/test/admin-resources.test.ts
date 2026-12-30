// SPDX-License-Identifier: Apache-2.0
// People, workspaces, grants, tokens and the audit trail.
import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapOwner } from '../src/index.ts';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { listTools, testApp } from './helpers.ts';

let t: AdminApp;
afterEach(() => t?.close());

describe('people', () => {
  it('keeps one enabled owner', async () => {
    t = await adminApp();
    const me = `/users/${t.owner.userId}`;
    for (const res of [
      await t.api(t.owner, 'PATCH', me, { role: 'admin' }),
      await t.api(t.owner, 'PATCH', me, { disabled: true }),
      await t.api(t.owner, 'POST', `${me}/erase`),
    ]) {
      expect(res.status, res.text).toBe(409);
    }
  });

  it('lets an admin rename itself and nothing more', async () => {
    t = await adminApp();
    const me = `/users/${t.admin.userId}`;
    expect((await t.api(t.admin, 'PATCH', me, { name: 'Ada' })).status).toBe(200);
    for (const patch of [{ role: 'owner' }, { role: 'member' }, { disabled: true }])
      expect((await t.api(t.admin, 'PATCH', me, patch)).status).toBe(403);
  });

  it('erases a person with their tokens and grants', async () => {
    t = await adminApp();
    const p = await t.person();
    expect((await t.api(t.owner, 'POST', `/users/${p.userId}/erase`)).body).toMatchObject({
      name: '(erased)',
    });
    expect((await t.post('harbor', p.token, listTools)).status).toBe(401);
    expect((await t.storage.grants.list({ userId: p.userId })).items).toEqual([]);
  });
});

describe('workspaces and grants', () => {
  it('makes a workspace of a credential and grants what it has', async () => {
    t = await adminApp();
    const storeId = await t.addStore();
    const credentialId = await t.addCredential(storeId);
    const made = await t.api(t.owner, 'POST', '/workspaces', {
      slug: 'harbor',
      name: 'Harbor',
      credentialId,
    });
    expect(made.body).toMatchObject({
      storeId,
      packs: expect.arrayContaining(['catalog']),
      customerData: false,
    });
    const ws = made.body.id;
    await t.api(t.admin, 'PATCH', `/workspaces/${ws}`, { packs: ['catalog'], storeView: 'fr' });
    expect(
      (await t.api(t.admin, 'PATCH', `/workspaces/${ws}`, { storeView: null })).body.storeView,
    ).toBeUndefined();
    expect((await t.api(t.admin, 'PATCH', `/workspaces/${ws}`, { packs: ['core'] })).status).toBe(400);
    const other = await t.addCredential(await t.addStore('other'));
    expect((await t.api(t.owner, 'PATCH', `/workspaces/${ws}`, { credentialId: other })).status).toBe(422);

    const userId = await t.addUser();
    const grant = (body: object) => t.api(t.admin, 'POST', '/grants', { workspaceId: ws, userId, ...body });
    expect((await grant({ packs: ['orders'] })).status).toBe(422);
    expect((await grant({ extensions: ['acme-warranty'] })).status).toBe(422);
    for (const storeLimit of [{}, { websites: ['no code'] }, { storeViews: ['a', 'a'] }, { ids: [1] }])
      expect((await grant({ storeLimit })).status).toBe(400);
    const given = await grant({ storeLimit: { storeViews: ['fr', 'de'] } });
    expect(given.body).toMatchObject({
      packs: ['catalog'],
      storeLimit: { websites: [], storeViews: ['de', 'fr'] },
    });
    expect((await grant({})).status).toBe(409);
    const cleared = await t.api(t.admin, 'PATCH', `/grants/${given.body.id}`, { storeLimit: null });
    expect(cleared.body.storeLimit).toBeUndefined();
    expect((await t.api(t.admin, 'GET', `/grants?workspaceId=${ws}`)).body.items).toHaveLength(1);
  });
});

describe('tokens', () => {
  it('returns a new token once, stores its hash, and revokes it', async () => {
    t = await adminApp();
    const p = await t.person();
    const made = await t.api(t.admin, 'POST', '/tokens', {
      userId: p.userId,
      workspaceId: p.workspace.id,
      name: 'laptop',
    });
    expect(made.status, made.text).toBe(201);
    const { token, id } = made.body;
    expect(token).toMatch(/^sabd_/);
    expect(made.body.hash).toBeUndefined();
    expect(made.body.expiresAt - made.body.createdAt).toBe(90 * 86_400_000);
    expect((await t.post('harbor', token, listTools)).status).toBe(200);
    const later = [
      (await t.api(t.admin, 'GET', `/tokens/${id}`)).text,
      (await t.api(t.admin, 'GET', `/tokens?userId=${p.userId}&kind=device`)).text,
      t.logs.join(),
      JSON.stringify(await t.audit()),
    ].join();
    expect(later).not.toContain(token);
    expect(later).not.toContain('"hash"');
    expect((await t.api(t.admin, 'POST', `/tokens/${id}/revoke`)).body.revokedAt).toBeDefined();
    expect((await t.post('harbor', token, listTools)).status).toBe(401);
  });

  it('refuses what does not make sense, and more than ten live ones', async () => {
    t = await adminApp();
    const p = await t.person();
    const make = (body: object) =>
      t.api(t.owner, 'POST', '/tokens', { userId: p.userId, name: 'x', ...body });
    expect((await make({})).status).toBe(422);
    expect((await make({ kind: 'admin' })).status).toBe(422);
    expect((await make({ workspaceId: (await t.addWorkspace('lake')).id })).status).toBe(422);
    expect((await make({ workspaceId: p.workspace.id, name: 'a\u202eb' })).status).toBe(400);
    expect((await make({ workspaceId: p.workspace.id, expiresInDays: 366 })).status).toBe(400);
    for (let i = 0; i < 9; i++) expect((await make({ workspaceId: p.workspace.id })).status).toBe(201);
    expect((await make({ workspaceId: p.workspace.id })).status).toBe(409);
  });
});

describe('the audit trail', () => {
  it('lists newest first, with filters', async () => {
    t = await adminApp();
    const p = await t.person();
    await t.api(t.admin, 'PATCH', `/workspaces/${p.workspace.id}`, { name: 'Other' });
    t.advance(1_000);
    const since = t.deps.clock.now();
    await t.api(t.owner, 'POST', '/users', { name: 'Bo', email: 'bo@example.com' });
    const list = async (q: string) => (await t.api(t.admin, 'GET', `/audit${q}`)).body.items;
    expect((await list('')).map((r: { action: string }) => r.action)).toEqual([
      'user.create',
      'workspace.update',
    ]);
    expect(await list(`?workspace=${p.workspace.id}`)).toHaveLength(1);
    expect(await list(`?user=${t.owner.userId}`)).toHaveLength(1);
    expect(await list(`?since=${since}`)).toHaveLength(1);
    expect(await list('?extension=acme-warranty')).toHaveLength(0);
    expect((await t.api(t.admin, 'GET', `/audit?limit=1`)).body.next).toBeDefined();
  });

  it('writes no change that cannot be audited', async () => {
    t = await adminApp();
    const create = t.storage.users.create;
    Object.assign(t.storage.users, {
      create: (input: never, now: number, opts: { audit: object }) =>
        create(input, now, { audit: { ...opts.audit, kind: 'invented' } as never }),
    });
    const res = await t.api(t.owner, 'POST', '/users', { name: 'Bo', email: 'bo@example.com' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await t.storage.users.list()).items).toHaveLength(2);
  });
});

describe('the first owner', () => {
  it('is made once, with a token that opens the admin API', async () => {
    const app = await testApp();
    const now = app.deps.clock.now();
    const first = await bootstrapOwner(app.storage, { name: 'Ada', email: 'ADA@example.com' }, now);
    expect(first.user).toMatchObject({ role: 'owner', email: 'ada@example.com' });
    await expect(bootstrapOwner(app.storage, { name: 'Bo', email: 'bo@example.com' }, now)).rejects.toThrow(
      /already set up/,
    );
    await expect(bootstrapOwner(app.storage, { name: 'x', email: 'no' }, now)).rejects.toThrow(/email/);
    expect((await app.audit()).map((r) => r.action)).toEqual(['token.create', 'owner.bootstrap']);
    expect(JSON.stringify(await app.audit())).not.toContain(first.token);
    await app.close();
  });
});
