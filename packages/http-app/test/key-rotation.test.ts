// SPDX-License-Identifier: Apache-2.0
import {
  generateMasterKey,
  loadKeyring,
  openPersonal,
  rotateCredentials,
  sealCredential,
  sealPersonal,
} from '@storeadmin-bridge/auth';
import { newId } from '@storeadmin-bridge/storage';
import { afterEach, describe, expect, it } from 'vitest';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { STORE_URL } from './helpers.ts';

let t: AdminApp;
afterEach(() => t.close());

const OLD = generateMasterKey(1);
const NEW = generateMasterKey(2);

async function credential(key: string, name: string): Promise<void> {
  const ring = await loadKeyring({ current: key });
  const [known] = (await t.storage.stores.list()).items;
  const store = known ?? (await t.storage.stores.get(await t.addStore('shop')));
  if (store === undefined) throw new Error('no store');
  const id = newId('crd');
  await t.storage.credentials.create(
    {
      id,
      storeId: store.id,
      name,
      ...(await sealCredential(
        ring,
        { id, storeId: store.id, storeUrl: store.url },
        { kind: 'bearer', token: 'invented-token-1234' },
      )),
    },
    Date.now(),
  );
}

describe('the state of a key rotation', () => {
  it('says what is left until the previous key can be removed', async () => {
    const keyring = await loadKeyring({ current: NEW, previous: OLD });
    t = await adminApp({ deps: { keyring } });
    await credential(OLD, 'main');
    const before = await t.api(t.admin, 'GET', '/key-rotation');
    expect(before.body).toEqual({
      currentVersion: 2,
      previousVersions: [1],
      state: 'pending',
      remaining: 1,
      more: false,
      rewrapped: 0,
      failed: [],
      canRemovePreviousKeys: false,
    });
    await rotateCredentials(t.storage, keyring);
    expect((await t.api(t.owner, 'GET', '/key-rotation')).body).toMatchObject({
      state: 'complete',
      remaining: 0,
      canRemovePreviousKeys: true,
    });
  });

  it('names a credential under a key this server does not have, and nothing secret', async () => {
    const keyring = await loadKeyring({ current: NEW });
    t = await adminApp({ deps: { keyring } });
    await credential(OLD, 'main');
    const reply = await t.api(t.admin, 'GET', '/key-rotation');
    expect(reply.body).toMatchObject({
      state: 'attention',
      failed: [{ name: 'main', code: 'unknown-version' }],
      canRemovePreviousKeys: false,
    });
    expect(reply.text).not.toContain(OLD.slice(3));
    expect(reply.text).not.toContain('invented-token');
  });

  it('counts and re-wraps the store logins of people too', async () => {
    const keyring = await loadKeyring({ current: NEW, previous: OLD });
    t = await adminApp({ deps: { keyring } });
    const workspace = await t.addWorkspace('own', { mode: 'personal' });
    const userId = await t.addUser();
    await t.addGrant(workspace.id, userId);
    const owner = { id: newId('pcr'), workspaceId: workspace.id, userId, storeId: workspace.storeId };
    const sealed = await sealPersonal(
      await loadKeyring({ current: OLD }),
      { ...owner, storeUrl: STORE_URL },
      { kind: 'bearer', token: 'invented-token-5678' },
    );
    await t.storage.personalCredentials.set({ ...owner, ...sealed }, null, Date.now());
    expect((await t.api(t.owner, 'GET', '/key-rotation')).body).toMatchObject({
      state: 'pending',
      remaining: 1,
      canRemovePreviousKeys: false,
    });
    expect(await rotateCredentials(t.storage, keyring)).toEqual({ rewrapped: 1, failed: [] });
    expect((await t.api(t.owner, 'GET', '/key-rotation')).body).toMatchObject({
      state: 'complete',
      canRemovePreviousKeys: true,
    });
    const row = await t.storage.personalCredentials.byId(owner.id);
    if (row === undefined) throw new Error('gone');
    const opened = await openPersonal(await loadKeyring({ current: NEW }), row, STORE_URL);
    expect(opened.kind === 'bearer' ? opened.token.reveal() : undefined).toBe('invented-token-5678');
  });

  it('is for admins and owners', async () => {
    t = await adminApp();
    const member = await t.signedIn('member');
    expect((await t.api(member, 'GET', '/key-rotation')).status).toBe(401);
    expect((await t.api(null, 'GET', '/key-rotation')).status).toBe(401);
  });
});
