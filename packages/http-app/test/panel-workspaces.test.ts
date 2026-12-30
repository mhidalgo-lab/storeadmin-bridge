// SPDX-License-Identifier: Apache-2.0
// Workspaces in the panel: created, set up, their packs and size, deleted, and nothing widened by an admin's save.
import { afterEach, describe, expect, it } from 'vitest';
import { expectSafe, HOSTILE } from '../../admin-ui/test/helpers.ts';
import { countStorage, PAGE_CALLS } from './panel-count.ts';
import { type Panel, panelApp } from './panel-harness.ts';

let t: Panel;
afterEach(() => t.close());

async function setup() {
  t = await panelApp();
  return { owner: await t.session('owner'), admin: await t.session('admin') };
}

const settings = (name: string, was?: 'on' | 'off', checked = false) => ({
  name,
  storeView: '',
  ...(was === undefined ? {} : { customerDataWas: was }),
  ...(checked ? { customerData: 'true' } : {}),
});

describe('a workspace', () => {
  it('is created shared or personal, changed and deleted', async () => {
    const { owner } = await setup();
    const storeId = await t.addStore('harbor-store');
    const credentialId = await t.addCredential(storeId);
    const form = await owner.get('/admin/workspaces/new');
    expect(form.text).toContain('(harbor-store)');

    const made = await owner.submit('/admin/workspaces', {
      slug: 'harbor',
      name: 'Harbor',
      storeView: '',
      credentialId,
      packs: ['catalog', 'orders'],
    });
    expect(made.status, made.text).toBe(303);
    const shared = await t.storage.workspaces.bySlug('harbor');
    expect(shared).toMatchObject({ mode: 'shared', packs: ['catalog', 'orders'], customerData: false });
    expect(made.location).toBe(`/admin/workspaces/${shared?.id}?flash=created`);

    await owner.submit('/admin/workspaces', { mode: 'personal', storeId, slug: 'quay', name: 'Quay' });
    expect(await t.storage.workspaces.bySlug('quay')).toMatchObject({ mode: 'personal', packs: [] });
    const list = await owner.get('/admin/workspaces');
    expect(list.text).toContain('each person');
    expect(list.text).toContain('harbor-store');

    const base = `/admin/workspaces/${shared?.id}`;
    const saved = await owner.submit(base, {
      ...settings('Harbor Lane', 'off', true),
      storeView: 'default',
      credentialId,
    });
    expect(saved.location).toBe(`${base}?flash=saved`);
    expect(await t.storage.workspaces.get(shared?.id ?? '')).toMatchObject({
      name: 'Harbor Lane',
      storeView: 'default',
      customerData: true,
    });
    await owner.submit(base, { ...settings('Harbor Lane', 'on'), credentialId });
    expect(await t.storage.workspaces.get(shared?.id ?? '')).toMatchObject({ customerData: false });
    expect((await t.storage.workspaces.get(shared?.id ?? ''))?.storeView).toBeUndefined();

    const before = (await owner.get(base)).text;
    await owner.submit(`${base}/packs`, { packs: ['catalog'] });
    const after = (await owner.get(base)).text;
    const size = (page: string) => Number(/(\d+) of \d+ characters/.exec(page)?.[1]);
    expect(size(after)).toBeLessThan(size(before));

    expect((await owner.submit(`${base}/delete`)).status).toBe(400);
    const gone = await owner.submit(`${base}/delete`, { confirm: 'yes' });
    expect(gone.location).toBe('/admin/workspaces?flash=deleted');
    expect(await t.storage.workspaces.get(shared?.id ?? '')).toBeUndefined();
  });

  it('keeps what was typed after a refusal', async () => {
    const { owner } = await setup();
    const credentialId = await t.addCredential(await t.addStore());
    const res = await owner.submit('/admin/workspaces', {
      slug: 'Not A Slug',
      name: 'Typed name',
      credentialId,
      packs: ['orders'],
    });
    expect(res.status).toBe(400);
    expect(res.text).toContain('value="Not A Slug"');
    expect(res.text).toContain('value="Typed name"');
    const workspace = await t.addWorkspace('harbor');
    const bad = await owner.submit(`/admin/workspaces/${workspace.id}`, {
      ...settings('Another name'),
      storeView: '1 bad',
    });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain('value="1 bad"');
    expect(bad.text).toContain('value="Another name"');
  });

  it('lets an admin save settings without touching what only an owner may', async () => {
    const { admin } = await setup();
    const workspace = await t.addWorkspace('harbor');
    const base = `/admin/workspaces/${workspace.id}`;
    const page = await admin.get(base);
    expect(page.text).not.toContain('customerDataWas');

    // An owner switches customer data on after the admin loaded the page.
    await t.storage.workspaces.update(workspace.id, { customerData: true });
    await admin.submit(base, settings('Renamed'));
    expect(await t.storage.workspaces.get(workspace.id)).toMatchObject({
      name: 'Renamed',
      customerData: true,
      credentialId: workspace.credentialId,
    });
    await t.storage.workspaces.update(workspace.id, { customerData: false });

    const forced = await admin.submit(base, settings('Renamed', 'off', true));
    expect(forced.status).toBe(403);
    const other = await t.addCredential(workspace.storeId);
    const swapped = await admin.submit(base, { ...settings('Renamed'), credentialId: other });
    expect(swapped.status).toBe(403);
    expect(await t.storage.workspaces.get(workspace.id)).toMatchObject({
      customerData: false,
      credentialId: workspace.credentialId,
    });
    const create = await admin.submit('/admin/workspaces', {
      slug: 'quay',
      name: 'Quay',
      credentialId: other,
    });
    expect(create.status).toBe(403);
  });

  it('asks an owner for a new sign-in before customer data goes on', async () => {
    await setup();
    const workspace = await t.addWorkspace('harbor');
    const base = `/admin/workspaces/${workspace.id}`;
    const stale = await t.session('owner', { authenticatedAt: 0 });
    const res = await stale.submit(base, settings('harbor', 'off', true), { referer: `${t.base}${base}` });
    expect(res.location).toBe(`/auth/reauth?return=${encodeURIComponent(base)}`);
    expect(await t.storage.workspaces.get(workspace.id)).toMatchObject({ customerData: false });
  });

  it('keeps stored hostile text harmless', async () => {
    const { owner } = await setup();
    const storeId = await t.addStore('harbor');
    const workspace = await t.addWorkspace('harbor', { storeId, name: HOSTILE });
    const userId = await t.addUser(HOSTILE);
    await t.addGrant(workspace.id, userId);
    await t.addUser(HOSTILE);
    for (const path of ['/admin/workspaces', `/admin/workspaces/${workspace.id}`, '/admin/workspaces/new'])
      expectSafe((await owner.get(path)).text);
  });

  it('shows a full one with few calls', async () => {
    const { owner } = await setup();
    let first = '';
    for (let i = 0; i < 20; i++) first ||= (await t.addWorkspace(`harbor-${i}`)).id;
    for (let i = 0; i < 30; i++) await t.addGrant(first, await t.addUser());
    const calls = countStorage(t);
    for (const path of ['/admin/workspaces', '/admin/workspaces/new', `/admin/workspaces/${first}`]) {
      expect((await owner.get(path)).status).toBe(200);
      expect(calls(), path).toBeLessThanOrEqual(PAGE_CALLS);
    }
  });

  it('offers access to everybody, or says that some are missing', async () => {
    const { owner } = await setup();
    const { id } = await t.addWorkspace('harbor');
    for (let i = 0; i < 130; i++) await t.addUser(`Person ${i}.`);
    const page = await owner.get(`/admin/workspaces/${id}`);
    expect(page.text).toContain('Person 129.');
    expect(page.text).not.toContain('Not everybody is listed here');
  });
});
