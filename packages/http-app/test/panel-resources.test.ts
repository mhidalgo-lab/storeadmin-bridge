// SPDX-License-Identifier: Apache-2.0
// Stores and credentials in the panel: what an owner can do, what an admin cannot, and that a secret stays where it was
// typed.
import { afterEach, describe, expect, it } from 'vitest';
import { expectSafe, HOSTILE } from '../../admin-ui/test/helpers.ts';
import { STORE_URL } from './helpers.ts';
import { countStorage, PAGE_CALLS } from './panel-count.ts';
import { type Panel, type PanelOptions, panelApp } from './panel-harness.ts';

let t: Panel;
afterEach(() => t.close());

const SECRET = {
  consumerKey: 'typed-consumer-key-1',
  consumerSecret: 'typed-consumer-secret-2',
  accessToken: 'typed-access-token-3',
  accessTokenSecret: 'typed-token-secret-4',
};

async function setup(options: PanelOptions = {}) {
  t = await panelApp(options);
  return { owner: await t.session('owner'), admin: await t.session('admin') };
}

const noSecrets = async (): Promise<void> => {
  const all = await t.seen();
  for (const value of Object.values(SECRET)) expect(all).not.toContain(value);
};

describe('stores', () => {
  it('are added and deleted by an owner', async () => {
    const { owner } = await setup();
    expect((await owner.get('/admin/stores')).text).toContain('No store yet');
    const made = await owner.submit('/admin/stores', { name: 'harbor', url: STORE_URL });
    expect([made.status, made.location]).toEqual([303, '/admin/stores?flash=created']);
    const list = await owner.get('/admin/stores?flash=created');
    expect(list.text).toContain('Created.');
    expect(list.text).toContain(STORE_URL);

    const id = (await t.storage.stores.byName('harbor'))?.id ?? '';
    const unticked = await owner.submit(`/admin/stores/${id}/delete`);
    expect(unticked.status).toBe(400);
    expect(unticked.text).toContain('the confirmation was not ticked');
    expect(await t.storage.stores.get(id)).toBeDefined();
    const gone = await owner.submit(`/admin/stores/${id}/delete`, { confirm: 'yes' });
    expect(gone.location).toBe('/admin/stores?flash=deleted');
    expect(await t.storage.stores.get(id)).toBeUndefined();
  });

  it('shows a refusal with what was typed, and refuses an admin', async () => {
    const { owner, admin } = await setup();
    const bad = await owner.submit('/admin/stores', { name: 'harbor', url: 'ftp://typed.example.com' });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain('value="ftp://typed.example.com"');
    expect(bad.text).toContain('value="harbor"');

    expect((await admin.get('/admin/stores')).text).not.toContain('Add a store</h2>');
    const no = await admin.submit('/admin/stores', { name: 'quay', url: STORE_URL });
    expect(no.status).toBe(403);
    expect(no.text).toContain('Only an owner');
    expect(await t.storage.stores.byName('quay')).toBeUndefined();
  });

  it('asks for a new sign-in and comes back', async () => {
    await setup();
    const stale = await t.session('owner', { authenticatedAt: t.deps.clock.now() - 11 * 60_000 });
    const res = await stale.submit(
      '/admin/stores',
      { name: 'harbor', url: STORE_URL },
      { referer: `${t.base}/admin/stores` },
    );
    expect([res.status, res.location]).toEqual([303, '/auth/reauth?return=%2Fadmin%2Fstores']);
    expect(await t.storage.stores.byName('harbor')).toBeUndefined();
  });

  it('keeps stored hostile text harmless', async () => {
    const { owner } = await setup();
    await t.storage.stores.create({ name: 'harbor', url: `${STORE_URL}/"><img src=x>` }, 0);
    const page = await owner.get('/admin/stores');
    expectSafe(page.text);
  });
});

describe('credentials', () => {
  it('are created, tested, replaced and deleted, and no secret comes back', async () => {
    const { owner } = await setup();
    const storeId = await t.addStore('harbor');
    expect((await owner.get('/admin/credentials')).text).toContain('No credential yet');
    expect((await owner.get('/admin/credentials/new')).text).toContain('harbor');

    const made = await owner.submit('/admin/credentials', {
      storeId,
      name: 'shared',
      authKind: 'oauth',
      ...SECRET,
    });
    expect(made.status, made.text).toBe(303);
    const id = /\/admin\/credentials\/(crd_[a-z2-7]+)\?flash=created/.exec(made.location ?? '')?.[1] ?? '';
    const page = await owner.get(`/admin/credentials/${id}`);
    expect(page.text).toContain('harbor');
    expect(page.text).toContain('accepted');
    expect((await owner.get('/admin/credentials')).text).toContain('<td>harbor</td>');

    const tested = await owner.submit(`/admin/credentials/${id}/test`);
    expect(tested.location).toBe(`/admin/credentials/${id}?flash=tested`);
    const replaced = await owner.submit(`/admin/credentials/${id}/secret`, { authKind: 'oauth', ...SECRET });
    expect(replaced.location).toBe(`/admin/credentials/${id}?flash=saved`);
    expect((await t.storage.credentials.get(id))?.revision).toBeGreaterThan(1);

    expect((await owner.submit(`/admin/credentials/${id}/delete`)).status).toBe(400);
    const gone = await owner.submit(`/admin/credentials/${id}/delete`, { confirm: 'yes' });
    expect(gone.location).toBe('/admin/credentials?flash=deleted');
    expect(await t.storage.credentials.get(id)).toBeUndefined();
    await noSecrets();
  });

  it('keeps what was typed but never a secret after a refusal', async () => {
    const { owner } = await setup({ handler: () => [401, { message: 'no' }] });
    const storeId = await t.addStore('harbor');
    const res = await owner.submit('/admin/credentials', {
      storeId,
      name: 'typed-name',
      authKind: 'admin',
      username: 'typed-user',
      password: SECRET.consumerSecret,
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain('did not accept');
    expect(res.text).toContain('value="typed-name"');
    expect(res.text).toContain('value="typed-user"');
    const spaced = await owner.submit('/admin/credentials', {
      storeId,
      name: 'typed-name',
      authKind: 'bearer',
      token: `${SECRET.accessToken} `,
    });
    expect(spaced.status).toBe(400);
    await noSecrets();
  });

  it('shows an admin no way to change them, and refuses one who tries', async () => {
    const { admin } = await setup();
    const id = await t.addCredential(await t.addStore('harbor'));
    const page = await admin.get(`/admin/credentials/${id}`);
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('Replace the secret');
    for (const [path, fields] of [
      ['secret', { authKind: 'oauth', ...SECRET }],
      ['test', {}],
      ['delete', { confirm: 'yes' }],
    ] as const) {
      const res = await admin.submit(`/admin/credentials/${id}/${path}`, fields);
      expect(res.status, path).toBe(403);
      expect(res.text).toContain('Only an owner');
    }
    expect((await t.storage.credentials.get(id))?.revision).toBe(1);
    await noSecrets();
  });

  it('asks for a new sign-in before a secret is replaced', async () => {
    await setup();
    const id = await t.addCredential(await t.addStore('harbor'));
    const stale = await t.session('owner', { authenticatedAt: 0 });
    const res = await stale.submit(
      `/admin/credentials/${id}/secret`,
      { authKind: 'oauth', ...SECRET },
      { referer: `${t.base}/admin/credentials/${id}` },
    );
    expect(res.location).toBe(`/auth/reauth?return=${encodeURIComponent(`/admin/credentials/${id}`)}`);
    await noSecrets();
  });

  it('keeps stored hostile text harmless', async () => {
    const { owner } = await setup();
    const storeId = await t.addStore('harbor');
    const id = await t.addCredential(storeId, { kind: 'admin', password: 'x' }, HOSTILE);
    for (const path of ['/admin/credentials', `/admin/credentials/${id}`])
      expectSafe((await owner.get(path)).text);
  });

  it('names the stores of a full page with few calls', async () => {
    const { owner } = await setup();
    for (let i = 0; i < 30; i++) await t.addCredential(await t.addStore(`store-${i}a`));
    const calls = countStorage(t);
    const id = (await t.storage.credentials.list()).items[0]?.id;
    calls();
    for (const path of [
      '/admin/stores',
      '/admin/credentials',
      '/admin/credentials/new',
      `/admin/credentials/${id}`,
    ]) {
      expect((await owner.get(path)).status).toBe(200);
      expect(calls(), path).toBeLessThanOrEqual(PAGE_CALLS);
    }
  });
});
