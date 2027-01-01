// SPDX-License-Identifier: Apache-2.0
// A configuration of some size moves through the Worker within what one invocation may do on the Free plan (ADR-0018,
// ADR-0031): few calls to D1, and no statement over its 100 parameters, which D1 itself refuses.
import { hashToken, newToken } from '@storeadmin-bridge/auth';
import { describe, expect, it } from 'vitest';
import { SUBREQUESTS } from '../src/plans.ts';
import { PUBLIC_URL, type World, world } from './world.ts';

async function owner(w: World): Promise<(path: string, body: unknown) => Promise<Response>> {
  const { storage, clock } = w.runtime.deps;
  const user = await storage.users.create(
    { name: 'Owner', email: 'owner@example.com', role: 'owner' },
    clock.now(),
  );
  const token = newToken('admin');
  await storage.tokens.create(
    { kind: 'admin', userId: user.id, name: 'test', hash: await hashToken(token) },
    clock.now(),
  );
  return async (path, body) =>
    w.runtime.app.fetch(
      new Request(`${PUBLIC_URL}/admin/api/v1${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'cf-connecting-ip': '192.0.2.1',
        },
        body: JSON.stringify(body),
      }),
      undefined,
      { waitUntil() {}, passThroughOnException() {}, props: {} },
    );
}

describe('a configuration on D1', () => {
  it('is exported and applied in few calls', async () => {
    const source = await world();
    await source.person();
    const ask = await owner(source);
    const exported = (await (await ask('/config/export', {})).json()) as { file: string };
    const doc = JSON.parse(exported.file);
    for (let n = 0; n < 150; n++) {
      const email = `moved${n}@example.com`;
      doc.people.push({ email, name: `Moved ${n}`, role: 'member', disabled: false });
      doc.grants.push({ ...doc.grants[0], email });
    }
    const file = JSON.stringify(doc);

    const counted = async (path: string, body: unknown) => {
      source.count.reset();
      const res = await ask(path, body);
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(source.count.d1).toBeGreaterThan(5);
      expect(source.count.d1).toBeLessThan(SUBREQUESTS.free - 5);
      return JSON.parse(text) as { plan: string; applied: boolean };
    };
    const shown = await counted('/config/import', { file });
    const done = await counted('/config/import', {
      file,
      apply: true,
      plan: shown.plan,
      allowWiderAccess: true,
    });
    expect(done.applied).toBe(true);
    expect((await source.runtime.deps.storage.grants.list({ limit: 100 })).next).toBeDefined();
    await counted('/config/export', {});
  });
});
