// SPDX-License-Identifier: Apache-2.0
// `/me` and `/users`. An admin manages members and may rename itself; only an owner touches an owner or an admin, or
// makes one (ADR-0016). The last enabled owner stays.
import type { UserRecord, UserRole } from '@storeadmin-bridge/storage';
import { conflict, forbidden, isStorageError, notFound } from './errors.ts';
import { listBody, pageRequest, type Req, type Route, tokenView } from './frame.ts';
import { PageQuery, UserCreate, UserPatch } from './schemas.ts';

const privileged = (role: UserRole): boolean => role !== 'member';
const OWNERS_ONLY = 'Only an owner can change an admin or an owner, or make someone one.';

/**
 * The person an action is about. An admin acts on members only, and on itself where `self` says so: it can never make
 * itself more.
 */
export async function managedUser(q: Req, id: string, self: boolean): Promise<UserRecord> {
  const target = await q.deps.storage.users.get(id);
  if (target === undefined) throw notFound('user');
  if (!q.isOwner && privileged(target.role) && !(self && target.id === q.actor.user.id))
    throw forbidden('Only an owner can do this to an admin or an owner.');
  return target;
}

export function userRoutes(route: Route): void {
  route('GET', '/me', {}, async (q) => ({
    body: {
      user: q.actor.user,
      ...(q.actor.token === undefined ? {} : { token: tokenView(q.actor.token) }),
    },
  }));

  route('GET', '/users', {}, async (q) => ({
    body: listBody(await q.deps.storage.users.list(pageRequest(q.query(PageQuery)))),
  }));

  route('GET', '/users/:id', {}, async (q) => {
    const user = await q.deps.storage.users.get(q.id('user'));
    if (user === undefined) throw notFound('user');
    return { body: user };
  });

  route('POST', '/users', { action: 'user.create' }, async (q) => {
    const body = await q.body(UserCreate);
    if (!q.isOwner && privileged(body.role)) throw forbidden(OWNERS_ONLY);
    if (privileged(body.role)) q.requireRecent();
    return { status: 201, body: await q.deps.storage.users.create(body, q.now, { audit: q.audit() }) };
  });

  route('PATCH', '/users/:id', { action: 'user.update' }, async (q) => {
    const id = q.id('user');
    q.note({ targetId: id });
    const body = await q.body(UserPatch);
    const target = await managedUser(q, id, body.role === undefined && body.disabled === undefined);
    if (body.role !== undefined || body.disabled !== undefined) q.requireRecent();
    if (!q.isOwner && body.role !== undefined && privileged(body.role)) throw forbidden(OWNERS_ONLY);
    try {
      return {
        body: await q.deps.storage.users.update(
          id,
          {
            ...(body.name === undefined ? {} : { name: body.name }),
            ...(body.role === undefined ? {} : { role: body.role }),
            ...(body.disabled === undefined
              ? {}
              : { disabledAt: body.disabled ? (target.disabledAt ?? q.now) : null }),
          },
          // Decided inside the update, so that two demotions at once cannot both pass.
          { audit: q.audit(), keepOneOwner: true },
        ),
      };
    } catch (e) {
      if (isStorageError(e) && e.code === 'conflict')
        throw conflict(
          'This is the last owner: it cannot be demoted or disabled.',
          'Make another person an owner first.',
        );
      throw e;
    }
  });

  route('GET', '/users/:id/identity', {}, async (q) => {
    const id = q.id('user');
    if ((await q.deps.storage.users.get(id)) === undefined) throw notFound('user');
    const identity = await q.deps.storage.identities.byUser(id);
    if (identity === undefined) return { body: {} };
    // Not the subject: it is of no use to a person.
    const { provider, email, createdAt, lastSignInAt } = identity;
    return {
      body: {
        identity: { provider, email, createdAt, ...(lastSignInAt === undefined ? {} : { lastSignInAt }) },
      },
    };
  });

  // The next sign-in with a verified address binds again. Their sessions end.
  route('POST', '/users/:id/unbind', { action: 'identity.unbind', recent: true }, async (q) => {
    const id = q.id('user');
    q.note({ targetId: id });
    await managedUser(q, id, true);
    // Whoever decides who may sign in as a person decides who approves their changes (ADR-0023).
    if (!q.isOwner && id !== q.actor.user.id) {
      const grants = await q.deps.storage.grants.list({ userId: id, limit: 100 });
      if (grants.next !== undefined || grants.items.some((g) => g.writes === true))
        throw forbidden('Only an owner can unlink the sign-in of a person who may propose changes.');
    }
    if (!(await q.deps.storage.identities.unbind(id, { audit: q.audit() }))) throw notFound('identity');
    return {};
  });

  // Right to erasure: the name and email go, the tokens and grants with them. Audit rows only ever held the id.
  route('POST', '/users/:id/erase', { action: 'user.erase', ownerOnly: true, recent: true }, async (q) => {
    const id = q.id('user');
    if ((await q.deps.storage.users.get(id)) === undefined) throw notFound('user');
    try {
      return { body: await q.deps.storage.users.erase(id, q.now, { audit: q.audit({ targetId: id }) }) };
    } catch (e) {
      if (isStorageError(e) && e.code === 'conflict')
        throw conflict('This is the last owner: it cannot be erased.', 'Make another person an owner first.');
      throw e;
    }
  });
}
