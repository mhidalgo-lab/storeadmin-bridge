// SPDX-License-Identifier: Apache-2.0
// Every browser is signed out at once, that of the owner who asks included: after an incident theirs may be the stolen
// one. Tokens go on (ADR-0019).
import type { Route } from './frame.ts';

export function sessionRoutes(route: Route): void {
  route(
    'POST',
    '/sessions/end-all',
    { action: 'session.end-all', ownerOnly: true, recent: true },
    async (q) => ({ body: { ended: await q.deps.storage.sessions.deleteAll({ audit: q.audit() }) } }),
  );
}
