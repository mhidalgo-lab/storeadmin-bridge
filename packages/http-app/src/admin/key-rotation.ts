// SPDX-License-Identifier: Apache-2.0
// `/key-rotation`: whether the previous master key can be removed. What is left is read from the credentials
// themselves, so the answer holds however they were re-wrapped (a scheduled run, or `admin key rotate`); the stored
// status only adds why one failed. Versions, counts, ids and names: never a key or a secret.
import { parseRotationStatus, ROTATION_STATUS_KEY } from '@storeadmin-bridge/auth';
import type { Route } from './frame.ts';

export function keyRotationRoutes(route: Route): void {
  route('GET', '/key-rotation', {}, async (q) => {
    const { storage, keyring } = q.deps;
    const current = keyring.current.version;
    const previous = keyring.versions().filter((v) => v !== current);
    // One page is enough to say that work is left; `more` says the count is not all of it.
    const [shared, personal] = await Promise.all([
      storage.credentials.listNotWrappedWith(current, { limit: 100 }),
      storage.personalCredentials.listNotWrappedWith(current, { limit: 100 }),
    ]);
    const items = [...shared.items, ...personal.items.map((c) => ({ ...c, name: 'personal login' }))];
    const stored = parseRotationStatus(await storage.settings.get(ROTATION_STATUS_KEY));
    const status = stored?.currentVersion === current ? stored : undefined;
    const why = new Map((status?.failed ?? []).map((f) => [f.id, f.code]));
    const failed = items.flatMap((c) => {
      const code = keyring.has(c.sealed.kv) ? why.get(c.id) : 'unknown-version';
      return code === undefined ? [] : [{ id: c.id, name: c.name, code }];
    });
    const remaining = items.length;
    return {
      body: {
        currentVersion: current,
        previousVersions: previous,
        state:
          remaining === 0
            ? 'complete'
            : // Without an older key nothing can re-wrap them.
              previous.length === 0 || status?.state === 'attention'
              ? 'attention'
              : status?.state === 'running'
                ? 'running'
                : 'pending',
        remaining,
        more: shared.next !== undefined || personal.next !== undefined,
        rewrapped: status?.rewrapped ?? 0,
        failed,
        canRemovePreviousKeys: remaining === 0 && previous.length > 0,
        ...(status === undefined ? {} : { updatedAt: status.updatedAt }),
      },
    };
  });
}
