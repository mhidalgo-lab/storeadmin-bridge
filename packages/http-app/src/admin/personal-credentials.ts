// SPDX-License-Identifier: Apache-2.0
// The store logins that people added to personal workspaces, for those who manage the server: that there is one, and
// taking it away. Only its person can add, replace or use it (own.ts).
import type { PersonalCredentialRecord } from '@storeadmin-bridge/storage';
import { notFound } from './errors.ts';
import { listBody, pageRequest, type Route } from './frame.ts';
import { GrantQuery } from './schemas.ts';
import { managedUser } from './users.ts';

/** Without what it is: the user name and the last characters are the person's own business. */
const view = (c: PersonalCredentialRecord): object => ({
  id: c.id,
  workspaceId: c.workspaceId,
  userId: c.userId,
  storeId: c.storeId,
  authKind: c.authKind,
  ...(c.expiresAt === undefined ? {} : { expiresAt: c.expiresAt }),
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

export function personalCredentialRoutes(route: Route): void {
  route('GET', '/personal-credentials', {}, async (q) => {
    const f = q.query(GrantQuery);
    const page = await q.deps.storage.personalCredentials.list({
      ...pageRequest(f),
      ...(f.workspaceId === undefined ? {} : { workspaceId: f.workspaceId }),
      ...(f.userId === undefined ? {} : { userId: f.userId }),
    });
    return { body: listBody(page, view) };
  });

  route('DELETE', '/personal-credentials/:id', { action: 'personal-credential.delete' }, async (q) => {
    const id = q.id('personal login');
    q.note({ targetId: id });
    const found = await q.deps.storage.personalCredentials.byId(id);
    if (found === undefined) throw notFound('personal login');
    q.note({ workspaceId: found.workspaceId });
    await managedUser(q, found.userId, true);
    if (!(await q.deps.storage.personalCredentials.delete(id, { audit: q.audit() })))
      throw notFound('personal login');
    return { body: { userId: found.userId, workspaceId: found.workspaceId } };
  });
}
