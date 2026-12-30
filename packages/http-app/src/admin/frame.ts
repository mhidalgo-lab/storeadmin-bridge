// SPDX-License-Identifier: Apache-2.0
// The frame every operation of the server runs in, asked by an admin token (`router.ts`) or by the panel. Operations are
// written against `Req` and return a `Reply`.
import { isRecentAuth } from '@storeadmin-bridge/auth';
import { ErrorCode } from '@storeadmin-bridge/core';
import type {
  CredentialRecord,
  NewAuditRecord,
  PageRequest,
  SessionRecord,
  TokenRecord,
  UserRecord,
} from '@storeadmin-bridge/storage';
import type { z } from 'zod';
import { appendAudit } from '../audit.ts';
import { HttpCode } from '../codes.ts';
import type { AppDeps } from '../deps.ts';
import type { AppServices } from '../services.ts';
import { ApiError, forbidden, fromStorage, fromZod, isStorageError, notFound } from './errors.ts';
import { RecordId } from './schemas.ts';

export interface Actor {
  readonly user: UserRecord;
  /** How they came: exactly one of the two. */
  readonly token?: TokenRecord;
  readonly session?: SessionRecord;
}

export interface Reply {
  readonly status?: number;
  /** Absent: an empty body (204). */
  readonly body?: unknown;
}

/** What a route adds to the audit row of its change, and to the row of a refusal of it. */
export type AuditNote = Partial<
  Pick<
    NewAuditRecord,
    | 'action'
    | 'targetId'
    | 'workspaceId'
    | 'extensionId'
    | 'extensionVersion'
    | 'extensionDigest'
    | 'previousDigest'
  >
>;

export interface Req {
  readonly deps: AppDeps;
  readonly services: AppServices;
  readonly actor: Actor;
  readonly now: number;
  readonly isOwner: boolean;
  readonly requestId: string;
  /** A record id of the path, checked for shape; a malformed one is a 404 like an unknown one. */
  id(resource: string): string;
  param(name: string): string;
  body<S extends z.ZodType>(schema: S): Promise<z.output<S>>;
  query<S extends z.ZodType>(schema: S): z.output<S>;
  note(extra: AuditNote): void;
  /** The audit row of this change, to pass to the storage call that makes it. */
  audit(extra?: AuditNote): NewAuditRecord;
  requireOwner(what: string): void;
  /** From the panel: only with a sign-in of the last minutes. An admin token is always enough. */
  requireRecent(): void;
  /** Reads the person and the role again: for a change that comes after a long wait. */
  confirm(): Promise<void>;
}

export interface RouteSpec {
  /** `<resource>.<verb>`: present on every change; it is the audit action. */
  readonly action?: string;
  readonly ownerOnly?: boolean;
  /** `Req.requireRecent` before anything else. */
  readonly recent?: boolean;
  /** Something of the person's own, in the panel: members may, and the admin API does not serve it. */
  readonly own?: boolean;
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type Handler = (req: Req) => Promise<Reply>;
export type Route = (method: Method, path: string, spec: RouteSpec, handler: Handler) => void;

/** A route by its method and path: what the admin API serves, and what a form of the panel runs. */
export interface Operation {
  readonly method: Method;
  readonly path: string;
  readonly spec: RouteSpec;
  readonly handler: Handler;
}

/** Where an operation is asked from: a request with an admin token, or a form or page of the panel. */
export interface Caller {
  readonly actor: Actor;
  readonly now: number;
  readonly requestId: string;
  /** A part of the path. */
  param(name: string): string | undefined;
  /** What was sent, not checked yet. Throws an `ApiError` when it cannot be read. */
  sent(): unknown;
  readonly query: Iterable<readonly [string, string]>;
  /** The person and the role once more. Throws when they may not go on. */
  again(): Promise<Actor>;
  /** The client has its answer already: nothing may happen after that. */
  stopIfLate(): void;
}

/** A change that needs a sign-in of the last minutes. Not a refusal: the person signs in again and repeats it. */
export class SignInAgain extends ApiError {
  constructor() {
    super(403, HttpCode.Forbidden, 'This change needs a recent sign-in.', { hint: 'Sign in again.' });
  }
}

/**
 * Runs one operation for whoever asks: role, recent sign-in, strict parsing, and the `refused` audit row of a refused
 * change. Every way in goes through here, so a rule exists once. Throws an `ApiError`.
 */
export async function runOperation(
  deps: AppDeps,
  services: AppServices,
  { method, path, spec, handler }: Operation,
  caller: Caller,
): Promise<Reply> {
  const { actor, now, requestId } = caller;
  const isOwner = actor.user.role === 'owner';
  let note: AuditNote = {};
  const row = (extra: AuditNote = {}): NewAuditRecord => ({
    at: now,
    kind: 'admin',
    action: spec.action ?? 'admin.unknown',
    outcome: 'ok',
    userId: actor.user.id,
    ...(actor.token === undefined ? {} : { tokenId: actor.token.id }),
    requestId,
    ...note,
    ...extra,
  });
  const line = () => ({
    requestId,
    userId: actor.user.id,
    // Not `tokenId`: the logger hides any field named like a token.
    ...(actor.token === undefined ? { panel: true } : { authId: actor.token.id }),
    action: note.action ?? spec.action ?? `${method} ${path}`,
  });
  const requireRecent = (): void => {
    if (actor.session !== undefined && !isRecentAuth(actor.session.authenticatedAt, deps.clock.now()))
      throw new SignInAgain();
  };
  const q: Req = {
    deps,
    services,
    actor,
    now,
    isOwner,
    requestId,
    id(resource) {
      const parsed = RecordId.safeParse(caller.param('id'));
      if (!parsed.success) throw notFound(resource);
      return parsed.data;
    },
    param: (name) => caller.param(name) ?? '',
    async body(schema) {
      const parsed = schema.safeParse(caller.sent());
      if (!parsed.success) throw fromZod(parsed.error, 'body');
      return parsed.data;
    },
    query(schema) {
      const seen = new Map<string, string>();
      for (const [k, v] of caller.query) {
        if (seen.has(k))
          throw new ApiError(400, ErrorCode.InputInvalid, 'A query parameter is repeated.', {
            hint: 'Send each query parameter once.',
          });
        seen.set(k, v);
      }
      const parsed = schema.safeParse(Object.fromEntries(seen));
      if (!parsed.success) throw fromZod(parsed.error, 'query');
      return parsed.data;
    },
    note(extra) {
      note = { ...note, ...extra };
    },
    audit: row,
    requireOwner(what) {
      if (!isOwner) throw forbidden(`Only an owner can ${what}.`);
    },
    requireRecent,
    async confirm() {
      caller.stopIfLate();
      const still = await caller.again();
      if (still.user.role !== actor.user.role) throw forbidden('Your role changed meanwhile.');
    },
  };
  try {
    if (spec.own !== true && actor.user.role === 'member')
      throw forbidden('Only an owner or an admin can do this.');
    if (spec.ownerOnly === true) q.requireOwner('do this');
    if (spec.recent === true) requireRecent();
    const reply = await handler(q);
    deps.logger.info('admin request', { ...line(), status: reply.status ?? 200 });
    return reply;
  } catch (e) {
    const err = toApiError(e, deps, requestId);
    if (err instanceof SignInAgain) throw err;
    if (spec.action !== undefined && err.status < 500 && err.status !== 429) {
      const target = RecordId.safeParse(caller.param('id'));
      // The refusal is answered the same whether or not it could be recorded.
      await appendAudit(deps.storage, deps.logger, {
        ...(target.success ? { targetId: target.data } : {}),
        ...row(),
        outcome: 'refused',
        errorCode: err.code,
      });
    }
    deps.logger.info('admin request refused', { ...line(), status: err.status, code: err.code });
    throw err;
  }
}

export function toApiError(e: unknown, deps: Pick<AppDeps, 'logger'>, requestId: string): ApiError {
  if (e instanceof ApiError) return e;
  if (isStorageError(e)) return fromStorage(e);
  // Ours to fix. Only the kind of the error: a message of a driver may hold a value.
  deps.logger.error('admin request failed', { requestId, error: e instanceof Error ? e.name : 'unknown' });
  return new ApiError(500, 'SAB_INTERNAL', `Internal error. Reference: ${requestId}.`);
}

export function pageRequest(q: { limit?: number | undefined; after?: string | undefined }): PageRequest {
  return {
    ...(q.limit === undefined ? {} : { limit: q.limit }),
    ...(q.after === undefined ? {} : { after: q.after }),
  };
}

export function listBody<T, V = T>(
  page: { readonly items: readonly T[]; readonly next?: string },
  view: (item: T) => V = (x) => x as unknown as V,
): { items: V[]; next?: string } {
  return { items: page.items.map(view), ...(page.next === undefined ? {} : { next: page.next }) };
}

/** The object without its undefined members: storage patches take no explicit undefined. */
export function defined<T extends object>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

/** A credential without its sealed secret. */
export function credentialView({ sealed: _sealed, ...rest }: CredentialRecord): object {
  return rest;
}

/** A token without its hash. */
export function tokenView({ hash: _hash, ...rest }: TokenRecord): Omit<TokenRecord, 'hash'> {
  return rest;
}
