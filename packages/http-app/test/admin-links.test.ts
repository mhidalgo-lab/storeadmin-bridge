// SPDX-License-Identifier: Apache-2.0
// The address of the Admin of a workspace (ADR-0026): only an owner who signed in recently says where links go.
import { afterEach, describe, expect, it } from 'vitest';
import { adminApp } from './admin-harness.ts';
import type { TestApp } from './helpers.ts';
import { panelApp } from './panel-harness.ts';

let t: TestApp;
afterEach(() => t.close());

const ADMIN_URL = 'https://admin.example.com/secret-front';

describe('the admin API', () => {
  it('lets only an owner set, change and clear the address, and keeps it out of the audit', async () => {
    const a = await adminApp();
    t = a;
    const w = await a.addWorkspace('harbor');
    const path = `/workspaces/${w.id}`;
    const stored = async () => (await a.storage.workspaces.get(w.id))?.storeAdminUrl;

    expect((await a.api(a.admin, 'PATCH', path, { storeAdminUrl: ADMIN_URL })).status).toBe(403);
    expect(await stored()).toBeUndefined();
    // Saying "none" where there is none changes nothing and needs nobody special.
    expect((await a.api(a.admin, 'PATCH', path, { storeAdminUrl: null, name: 'Harbor' })).status).toBe(200);

    const set = await a.api(a.owner, 'PATCH', path, { storeAdminUrl: `${ADMIN_URL}/` });
    expect(set.body.storeAdminUrl).toBe(ADMIN_URL);
    expect((await a.api(a.admin, 'PATCH', path, { storeAdminUrl: ADMIN_URL, name: 'B' })).status).toBe(200);
    expect((await a.api(a.admin, 'PATCH', path, { storeAdminUrl: null })).status).toBe(403);
    expect((await a.api(a.admin, 'PATCH', path, { storeAdminUrl: 'https://evil.example.com' })).status).toBe(
      403,
    );
    expect(await stored()).toBe(ADMIN_URL);
    expect((await a.api(a.owner, 'PATCH', path, { storeAdminUrl: null })).status).toBe(200);
    expect(await stored()).toBeUndefined();

    const rows = await a.audit();
    expect(rows.some((r) => r.action === 'workspace.update')).toBe(true);
    expect(JSON.stringify(rows) + a.logs.join('')).not.toContain('secret-front');
  });

  it.each([
    'http://admin.example.com/admin',
    'javascript:alert(1)',
    'https://user:word@admin.example.com/',
    'https://admin.example.com/?next=1',
    'https://admin.example.com/#a',
  ])('refuses %s', async (address) => {
    const a = await adminApp();
    t = a;
    const w = await a.addWorkspace('harbor');
    const got = await a.api(a.owner, 'PATCH', `/workspaces/${w.id}`, { storeAdminUrl: address });
    expect(got.status).toBe(422);
    expect((await a.storage.workspaces.get(w.id))?.storeAdminUrl).toBeUndefined();
  });

  it('puts the links into the answers of the workspace', async () => {
    const a = await adminApp();
    t = a;
    const p = await a.person();
    await a.api(a.owner, 'PATCH', `/workspaces/${p.workspace.id}`, { storeAdminUrl: ADMIN_URL });
    const client = await a.connect('harbor', p.token);
    const got = (await client.callTool({ name: 'get_product', arguments: { sku: 'MUG-1' } })) as {
      content: Array<{ text: string }>;
    };
    expect(got.content[0]?.text).toContain(
      `In the Admin: product (record id 1) ${ADMIN_URL}/catalog/product/edit/id/1/`,
    );
  });
});

describe('the panel', () => {
  const form = (was: string, value: string) => ({
    name: 'Harbor',
    storeView: '',
    storeAdminUrlWas: was,
    storeAdminUrl: value,
  });

  it('asks for a recent sign-in to change the address, not to save the rest', async () => {
    const p = await panelApp();
    t = p;
    const w = await p.addWorkspace('harbor');
    const base = `/admin/workspaces/${w.id}`;
    const owner = await p.session('owner');
    const stored = async () => (await p.storage.workspaces.get(w.id))?.storeAdminUrl;

    await owner.submit(base, { ...form('-', ADMIN_URL), credentialId: w.credentialId ?? '' });
    expect(await stored()).toBe(ADMIN_URL);
    expect((await owner.get(base)).text).toContain(ADMIN_URL);

    p.advance(11 * 60_000);
    await owner.submit(base, {
      ...form(ADMIN_URL, 'https://other.example.com'),
      credentialId: w.credentialId ?? '',
    });
    expect(await stored()).toBe(ADMIN_URL);
    await owner.submit(base, { ...form(ADMIN_URL, ''), credentialId: w.credentialId ?? '' });
    expect(await stored()).toBe(ADMIN_URL);
    const same = await owner.submit(base, {
      ...form(ADMIN_URL, ADMIN_URL),
      credentialId: w.credentialId ?? '',
    });
    expect(same.location).toBe(`${base}?flash=saved`);

    const again = await p.session('owner');
    await again.submit(base, { ...form(ADMIN_URL, ''), credentialId: w.credentialId ?? '' });
    expect(await stored()).toBeUndefined();
  });

  it('shows an admin the address and lets them change nothing of it', async () => {
    const p = await panelApp();
    t = p;
    const w = await p.addWorkspace('harbor');
    await p.storage.workspaces.update(w.id, { storeAdminUrl: ADMIN_URL });
    const admin = await p.session('admin');
    const page = (await admin.get(`/admin/workspaces/${w.id}`)).text;
    expect(page).toContain('Only an owner can change it.');
    const saved = await admin.submit(`/admin/workspaces/${w.id}`, {
      name: 'Renamed',
      storeView: '',
      credentialId: w.credentialId ?? '',
    });
    expect(saved.location).toContain('flash=saved');
    expect(await p.storage.workspaces.get(w.id)).toMatchObject({ name: 'Renamed', storeAdminUrl: ADMIN_URL });
  });
});
