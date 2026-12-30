// SPDX-License-Identifier: Apache-2.0
import { env } from 'cloudflare:workers';
import {
  generateMasterKey,
  hashToken,
  loadKeyring,
  newToken,
  parseRotationStatus,
  ROTATION_STATUS_KEY,
  sealCredential,
} from '@storeadmin-bridge/auth';
import { newId } from '@storeadmin-bridge/storage';
import { describe, expect, it } from 'vitest';
import { bootRuntime, type WorkerRuntime } from '../src/boot.ts';
import { RETRY_AFTER_ATTENTION_MS, ROTATE_CALLS, ROTATE_PER_RUN, rotateOnce } from '../src/rotation.ts';
import { PUBLIC_URL, world } from './world.ts';

const NEXT = generateMasterKey(2);

/** `n` credentials under the first key, then the Worker started with a new one. `lost`: under a key nobody has. */
async function rotating(n: number, lost = 0) {
  const w = await world();
  const { storage, keyring } = w.runtime.deps;
  const [store] = (await storage.stores.list()).items;
  if (store === undefined) throw new Error('no store');
  const gone = await loadKeyring({ current: generateMasterKey(9) });
  for (let i = 1; i < n + lost; i++) {
    const id = newId('crd');
    await storage.credentials.create(
      {
        id,
        storeId: store.id,
        name: `extra-${i}`,
        ...(await sealCredential(
          i < n ? keyring : gone,
          { id, storeId: store.id, storeUrl: store.url },
          { kind: 'bearer', token: 'invented-token' },
        )),
      },
      Date.now(),
    );
  }
  let calls = 0;
  const runtime = await bootRuntime(
    { ...w.env, SAB_MASTER_KEY: NEXT, SAB_MASTER_KEY_PREVIOUS: env['SAB_MASTER_KEY'] },
    {
      onUsage: (u) => {
        calls += u.calls;
      },
    },
  );
  const run = async (at = Date.now()) => {
    calls = 0;
    return { status: await rotateOnce(runtime, at), calls };
  };
  return { w, runtime, run };
}

/** `GET /admin/api/v1/key-rotation` as an owner. */
async function report(runtime: WorkerRuntime) {
  const { storage } = runtime.deps;
  const user = await storage.users.create(
    { name: 'Owner', email: `owner${crypto.randomUUID()}@example.com`, role: 'owner' },
    Date.now(),
  );
  const token = newToken('admin');
  await storage.tokens.create(
    { kind: 'admin', userId: user.id, name: 't', hash: await hashToken(token) },
    Date.now(),
  );
  const res = await runtime.app.fetch(
    new Request(`${PUBLIC_URL}/admin/api/v1/key-rotation`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  return res.json();
}

describe('master-key rotation on the Cron Trigger', () => {
  it('does nothing without a previous key', async () => {
    const w = await world();
    w.count.reset();
    expect(await rotateOnce(w.runtime, Date.now())).toBeUndefined();
    expect(w.count.d1).toBe(0);
  });

  it('re-wraps a few each run, goes on where it stopped, and says when the old key can go', async () => {
    const t = await rotating(ROTATE_PER_RUN + 3);
    expect(await report(t.runtime)).toMatchObject({ state: 'pending', remaining: ROTATE_PER_RUN + 3 });
    const first = await t.run();
    expect(first.status).toMatchObject({ state: 'running', rewrapped: ROTATE_PER_RUN });
    expect(first.calls).toBeLessThanOrEqual(ROTATE_CALLS);
    expect(await report(t.runtime)).toMatchObject({ state: 'running', canRemovePreviousKeys: false });
    expect((await t.run()).status).toMatchObject({ state: 'complete', rewrapped: ROTATE_PER_RUN + 3 });
    expect(await report(t.runtime)).toMatchObject({
      state: 'complete',
      remaining: 0,
      currentVersion: 2,
      previousVersions: [1],
      canRemovePreviousKeys: true,
    });
    const idle = await t.run();
    // The status, and a look at both kinds of secret.
    expect(idle).toEqual({ status: undefined, calls: 3 });
    const rows = (await t.runtime.deps.storage.audit.list()).items.filter((r) => r.action === 'key.rotate');
    expect(rows).toHaveLength(1);
  });

  it('names what it cannot re-wrap, and tries again after an hour without a row each time', async () => {
    const t = await rotating(2, 1);
    const now = Date.now();
    expect((await t.run(now)).status).toMatchObject({ state: 'attention', rewrapped: 2, failedCount: 1 });
    expect(await report(t.runtime)).toMatchObject({
      state: 'attention',
      failed: [{ name: 'extra-2', code: 'unknown-version' }],
    });
    expect((await t.run(now + 1)).status).toBeUndefined();
    expect((await t.run(now + RETRY_AFTER_ATTENTION_MS)).status?.state).toBe('attention');
    const { storage } = t.runtime.deps;
    const rows = (await storage.audit.list()).items.filter((r) => r.action === 'key.rotate');
    expect(rows).toHaveLength(1);
    expect(parseRotationStatus(await storage.settings.get(ROTATION_STATUS_KEY))?.failed).toHaveLength(1);
  });
});
