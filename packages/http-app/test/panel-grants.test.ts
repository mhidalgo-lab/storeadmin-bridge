// SPDX-License-Identifier: Apache-2.0
// The page of one person in one workspace: only what the workspace has, and an admin's save widens nothing.
import { afterEach, describe, expect, it } from 'vitest';
import { expectSafe, HOSTILE } from '../../admin-ui/test/helpers.ts';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import { countStorage, PAGE_CALLS } from './panel-count.ts';
import { type Panel, panelApp } from './panel-harness.ts';

let t: Panel;
afterEach(() => t.close());

async function setup(customerData = true) {
  t = await panelApp();
  const owner = await t.session('owner');
  const admin = await t.session('admin');
  const workspace = await t.addWorkspace('harbor', { customerData, packs: ['catalog', 'orders'] });
  await t.enableExtension(workspace.id, await t.addExtension(CLAIMS));
  const userId = await t.addUser('Ben Quay');
  const page = `/admin/workspaces/${workspace.id}/grants/${userId}`;
  return { owner, admin, workspace, userId, page };
}

const grantOf = async (userId: string) => (await t.storage.grants.list({ userId })).items[0];

describe('a grant', () => {
  it('is given, changed and removed', async () => {
    const s = await setup();
    const empty = await s.owner.get(s.page);
    expect(empty.text).toContain('This person has no access yet');
    expect(empty.text).toContain('acme_warranty_search_claims.email');

    const made = await s.owner.submit('/admin/grants', {
      workspaceId: s.workspace.id,
      userId: s.userId,
      packs: ['catalog'],
      extensions: ['acme-warranty'],
      storeLimit: 'edit',
      websites: ['base', '', ''],
      storeViews: ['', '', ''],
    });
    expect(made.location, made.text).toBe(`${s.page}?flash=created`);
    const grant = await grantOf(s.userId);
    expect(grant).toMatchObject({
      packs: ['catalog'],
      extensions: ['acme-warranty'],
      customerData: false,
      storeLimit: { websites: ['base'], storeViews: [] },
    });

    const saved = await s.owner.submit(`/admin/grants/${grant?.id}`, {
      packs: ['catalog', 'orders'],
      customerDataWas: 'off',
      customerData: 'true',
      storeLimit: 'edit',
      websites: [''],
    });
    expect(saved.location, saved.text).toBe(`${s.page}?flash=saved`);
    const next = await grantOf(s.userId);
    expect(next).toMatchObject({ extensions: [], customerData: true, packs: ['catalog', 'orders'] });
    expect(next?.storeLimit).toBeUndefined();

    expect((await s.owner.submit(`/admin/grants/${grant?.id}/delete`)).status).toBe(400);
    const gone = await s.owner.submit(`/admin/grants/${grant?.id}/delete`, { confirm: 'yes' });
    expect(gone.location).toBe(`/admin/workspaces/${s.workspace.id}?flash=deleted`);
    expect(await grantOf(s.userId)).toBeUndefined();
  });

  it('keeps what was chosen after a refusal', async () => {
    const s = await setup();
    const res = await s.owner.submit('/admin/grants', {
      workspaceId: s.workspace.id,
      userId: s.userId,
      packs: ['orders'],
      storeLimit: 'edit',
      websites: ['not a code'],
    });
    expect(res.status).toBe(400);
    expect(res.text).toContain('value="not a code"');
    expect(res.text).not.toMatch(/id="pack-catalog"[^>]*checked/);
    expect(res.text).toMatch(/id="pack-orders"[^>]*checked/);
  });

  it('lets an admin widen nothing that only an owner may', async () => {
    const s = await setup();
    const given = await t.addGrant(s.workspace.id, s.userId, {
      packs: ['catalog'],
      customerData: true,
      storeLimit: { websites: ['base'], storeViews: [] },
    });
    const path = `/admin/grants/${given.id}`;
    const page = await s.admin.get(s.page);
    expect(page.text).not.toContain('name="storeLimit"');
    // What their form sends.
    await s.admin.submit(path, { packs: ['catalog', 'orders'], customerDataWas: 'on', customerData: 'true' });
    expect(await grantOf(s.userId)).toMatchObject({
      packs: ['catalog', 'orders'],
      customerData: true,
      storeLimit: { websites: ['base'], storeViews: [] },
    });
    // A form made by hand.
    const wider = await s.admin.submit(path, { packs: ['catalog'], storeLimit: 'edit' });
    expect(wider.status).toBe(403);
    expect((await grantOf(s.userId))?.storeLimit).toBeDefined();

    await t.storage.grants.update(given.id, { customerData: false });
    const data = await s.admin.submit(path, { customerDataWas: 'off', customerData: 'true' });
    expect(data.status).toBe(403);
    expect((await grantOf(s.userId))?.customerData).toBe(false);
  });

  it('does not undo customer data switched since the page was loaded', async () => {
    const s = await setup();
    const given = await t.addGrant(s.workspace.id, s.userId, { packs: ['catalog'] });
    await t.storage.grants.update(given.id, { customerData: true });
    // The admin's box was disabled; the owner's was unticked and stays unsent.
    await s.admin.submit(`/admin/grants/${given.id}`, { packs: ['catalog'] });
    await s.owner.submit(`/admin/grants/${given.id}`, { packs: ['catalog'], customerDataWas: 'off' });
    expect((await grantOf(s.userId))?.customerData).toBe(true);
  });

  it('is not the admin’s to change for an owner or an admin', async () => {
    const s = await setup();
    const given = await t.addGrant(s.workspace.id, s.owner.user.id, { packs: ['catalog'] });
    const page = await s.admin.get(`/admin/workspaces/${s.workspace.id}/grants/${s.owner.user.id}`);
    expect(page.text).toContain('Only an owner can change this person');
    const res = await s.admin.submit(`/admin/grants/${given.id}`, { packs: ['orders'] });
    expect(res.status).toBe(403);
    const del = await s.admin.submit(`/admin/grants/${given.id}/delete`, { confirm: 'yes' });
    expect(del.status).toBe(403);
    expect((await t.storage.grants.get(given.id))?.packs).toEqual(['catalog']);
  });

  it('asks for a new sign-in before customer data goes on', async () => {
    const s = await setup();
    const stale = await t.session('owner', { authenticatedAt: 0 });
    const res = await stale.submit(
      '/admin/grants',
      { workspaceId: s.workspace.id, userId: s.userId, customerData: 'true' },
      { referer: `${t.base}${s.page}` },
    );
    expect(res.location).toBe(`/auth/reauth?return=${encodeURIComponent(s.page)}`);
    expect(await grantOf(s.userId)).toBeUndefined();
  });

  it('keeps stored hostile text harmless, with few calls', async () => {
    const s = await setup();
    const userId = await t.addUser(HOSTILE);
    await t.addGrant(s.workspace.id, userId, { packs: ['catalog'] });
    const calls = countStorage(t);
    const res = await s.owner.get(`/admin/workspaces/${s.workspace.id}/grants/${userId}`);
    expect(res.status).toBe(200);
    expectSafe(res.text);
    expect(calls()).toBeLessThanOrEqual(PAGE_CALLS);
  });

  it('that shows customer data needs a new sign-in for another limit, not for fewer packs', async () => {
    const s = await setup();
    const storeLimit = { websites: ['base', 'outlet'], storeViews: [] };
    const grant = await t.addGrant(s.workspace.id, s.userId, { customerData: true, storeLimit });
    const stale = await t.session('owner', { authenticatedAt: 0 });
    const save = (websites: string[]) =>
      stale.submit(
        `/admin/grants/${grant.id}`,
        { packs: ['catalog'], customerData: 'true', customerDataWas: 'on', storeLimit: 'edit', websites },
        { referer: `${t.base}${s.page}?flash=created` },
      );
    expect((await save(['outlet', 'base', ''])).location).toBe(`${s.page}?flash=saved`);
    expect((await grantOf(s.userId))?.packs).toEqual(['catalog']);
    // Back to the page, without the message of the change before.
    expect((await save(['base'])).location).toBe(`/auth/reauth?return=${encodeURIComponent(s.page)}`);
    expect((await grantOf(s.userId))?.storeLimit).toEqual(storeLimit);
  });
});
