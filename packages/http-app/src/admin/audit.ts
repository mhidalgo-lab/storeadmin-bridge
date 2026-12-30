// SPDX-License-Identifier: Apache-2.0
// `/audit`: newest first, by workspace, person, extension and time. Rows hold names, ids and numbers only.
import { listBody, pageRequest, type Route } from './frame.ts';
import { AuditQuery } from './schemas.ts';

export function auditRoutes(route: Route): void {
  route('GET', '/audit', {}, async (q) => {
    const f = q.query(AuditQuery);
    const page = await q.deps.storage.audit.list({
      ...pageRequest(f),
      ...(f.workspace === undefined ? {} : { workspaceId: f.workspace }),
      ...(f.user === undefined ? {} : { userId: f.user }),
      ...(f.extension === undefined ? {} : { extensionId: f.extension }),
      ...(f.since === undefined ? {} : { since: f.since }),
    });
    return { body: listBody(page) };
  });
}
