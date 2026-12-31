// SPDX-License-Identifier: Apache-2.0
// `/tokens`. The text of a token is returned once, in the answer that creates it; only its hash is stored.
import {
  DEFAULT_ADMIN_TOKEN_TTL_MS,
  DEFAULT_DEVICE_TOKEN_TTL_MS,
  hashToken,
  isRecentAuth,
  MAX_LIVE_TOKENS_PER_USER,
  newToken,
} from '@storeadmin-bridge/auth';
import type { TokenRecord } from '@storeadmin-bridge/storage';
import type { z } from 'zod';
import { conflict, forbidden, invalid, isStorageError, notFound } from './errors.ts';
import { listBody, pageRequest, type Req, type Route, tokenView } from './frame.ts';
import { TokenCreate, TokenQuery } from './schemas.ts';
import { managedUser } from './users.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A device token is the person: whoever holds it sees what they see. So one for somebody else whose grant shows
 * customer data needs an owner, who alone may give that out.
 */
async function deviceWorkspace(q: Req, userId: string, workspaceId: string): Promise<void> {
  const { storage } = q.deps;
  const workspace = await storage.workspaces.get(workspaceId);
  if (workspace === undefined) throw invalid('workspaceId', 'no workspace has that id');
  const grant = (await storage.grants.list({ workspaceId, userId, limit: 1 })).items[0];
  if (grant === undefined)
    throw invalid('userId', 'the user has no grant on that workspace', 'Create a grant first.');
  // It would act as that person in the store, with their own login. Only a browser session proves who asks: an owner can
  // make an admin token for somebody else, and would be that person with it.
  if (workspace.mode === 'personal' && (userId !== q.actor.user.id || q.actor.session === undefined))
    throw forbidden(
      'Only the person can make a token for a personal workspace, in the panel.',
      'They open it under My workspaces.',
    );
  if (!q.isOwner && userId !== q.actor.user.id && workspace.customerData && grant.customerData)
    throw forbidden('Only an owner can make a token for someone else that shows customer data.');
  // It may change the store as soon as every switch allows it, and where the client approves, by itself. So a session that
  // somebody left open must not be enough, whatever the switches say today.
  if (q.deps.config.writes !== undefined) q.requireRecent();
}

export async function createToken(
  q: Req,
  body: z.output<typeof TokenCreate>,
): Promise<Omit<TokenRecord, 'hash'> & { token: string }> {
  const { storage, random } = q.deps;
  if (body.workspaceId !== undefined) q.note({ workspaceId: body.workspaceId });
  if ((await storage.users.get(body.userId)) === undefined) throw invalid('userId', 'no user has that id');
  const user = await managedUser(q, body.userId, true);
  // Whoever has it can act as somebody else, or manage the server.
  if (body.kind === 'admin' || user.id !== q.actor.user.id) q.requireRecent();
  if (user.disabledAt !== undefined) throw invalid('userId', 'the user is disabled');

  if (body.kind === 'admin') {
    if (body.workspaceId !== undefined) throw invalid('workspaceId', 'an admin token is not for a workspace');
    if (user.role === 'member') throw invalid('userId', 'only an owner or an admin can hold an admin token');
  } else {
    if (body.workspaceId === undefined) throw invalid('workspaceId', 'is required for a device token');
    await deviceWorkspace(q, user.id, body.workspaceId);
  }

  const ttl =
    body.expiresInDays !== undefined
      ? body.expiresInDays * DAY_MS
      : body.kind === 'admin'
        ? DEFAULT_ADMIN_TOKEN_TTL_MS
        : DEFAULT_DEVICE_TOKEN_TTL_MS;
  const text = newToken(body.kind, random);
  // Asked for above where changes are on. Where they are not, a session that somebody left open makes a token that will not
  // write when they are switched on later either.
  const { session } = q.actor;
  const fresh = session === undefined || isRecentAuth(session.authenticatedAt, q.now);
  try {
    const record = await storage.tokens.create(
      {
        kind: body.kind,
        userId: user.id,
        ...(body.workspaceId === undefined ? {} : { workspaceId: body.workspaceId }),
        name: body.name,
        hash: await hashToken(text),
        issuedBy: q.actor.user.id,
        // An admin could keep a copy, and customer data or changes may be switched on for this person later.
        customerData: body.kind === 'device' && (q.isOwner || user.id === q.actor.user.id),
        writes: body.kind === 'device' && (q.isOwner || user.id === q.actor.user.id) && fresh,
        expiresAt: q.now + ttl,
      },
      q.now,
      // Counted in the insert itself, per kind.
      { audit: q.audit(), maxLive: MAX_LIVE_TOKENS_PER_USER, entitled: true },
    );
    return { ...tokenView(record), token: text };
  } catch (e) {
    if (isStorageError(e) && e.code === 'conflict' && /live tokens/.test(e.message))
      throw conflict(
        `This person already has ${MAX_LIVE_TOKENS_PER_USER} live ${body.kind} tokens.`,
        'Revoke one that is no longer used and try again.',
      );
    throw e;
  }
}

export function tokenRoutes(route: Route): void {
  route('GET', '/tokens', {}, async (q) => {
    const f = q.query(TokenQuery);
    const page = await q.deps.storage.tokens.list({
      ...pageRequest(f),
      ...(f.userId === undefined ? {} : { userId: f.userId }),
      ...(f.workspaceId === undefined ? {} : { workspaceId: f.workspaceId }),
      ...(f.kind === undefined ? {} : { kind: f.kind }),
    });
    return { body: listBody(page, tokenView) };
  });

  route('GET', '/tokens/:id', {}, async (q) => {
    const token = await q.deps.storage.tokens.get(q.id('token'));
    if (token === undefined) throw notFound('token');
    return { body: tokenView(token) };
  });

  route('POST', '/tokens', { action: 'token.create' }, async (q) => ({
    status: 201,
    body: await createToken(q, await q.body(TokenCreate)),
  }));

  route('POST', '/tokens/:id/revoke', { action: 'token.revoke' }, async (q) => {
    const id = q.id('token');
    q.note({ targetId: id });
    const { storage } = q.deps;
    const token = await storage.tokens.get(id);
    if (token === undefined) throw notFound('token');
    if (token.workspaceId !== undefined) q.note({ workspaceId: token.workspaceId });
    await managedUser(q, token.userId, true);
    await storage.tokens.revoke(id, q.now, { audit: q.audit() });
    return { body: tokenView((await storage.tokens.get(id)) ?? token) };
  });
}
