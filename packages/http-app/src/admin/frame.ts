// SPDX-License-Identifier: Apache-2.0
// The frame every admin route runs in: sign-in, rate limit, strict parsing, the answer, and the `refused` audit row of
// a refused change. Routes are written against `Req` and return a `Reply`. There is no CORS: no web page of another
// origin may call this API.
import { bearerToken, hashToken, isLive, timingSafeEqualHex, tokenKind } from '@storeadmin-bridge/auth';
import { ErrorCode, newRequestId } from '@storeadmin-bridge/core';
import type {
  CredentialRecord,
  NewAuditRecord,
  PageRequest,
  TokenRecord,
  UserRecord,
} from '@storeadmin-bridge/storage';
import type { Context, Hono } from 'hono';
import type { z } from 'zod';
import { appendAudit } from '../audit.ts';
import { HttpCode } from '../codes.ts';
import type { AppDeps } from '../deps.ts';
import { errorResponse, readBody, retryAfterSeconds } from '../http.ts';
import { type AppServices, WINDOW_MS } from '../services.ts';
import {
  ApiError,
  forbidden,
  fromStorage,
  fromZod,
  isStorageError,
  notFound,
  unauthenticated,
} from './errors.ts';
import { RecordId } from './schemas.ts';

export interface Actor {
  readonly user: UserRecord;
  readonly token: TokenRecord;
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
  /** Reads the person and the role again: for a change that comes after a long wait. */
  confirm(): Promise<void>;
}

export interface RouteSpec {
  /** `<resource>.<verb>`: present on every change; it is the audit action. */
  readonly action?: string;
  readonly ownerOnly?: boolean;
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type Handler = (req: Req) => Promise<Reply>;
export type Route = (method: Method, path: string, spec: RouteSpec, handler: Handler) => void;

const JSON_TYPE = /^application\/json\s*(?:;\s*charset=utf-8)?$/i;
const TOUCH_EVERY_MS = 60_000;

const tooLarge = (max: number): ApiError =>
  new ApiError(413, HttpCode.PayloadTooLarge, 'The request body is too large.', {
    hint: `Send at most ${max} bytes.`,
  });

async function readText(req: Request, max: number): Promise<string> {
  const body = await readBody(req, max);
  if ('text' in body) return body.text;
  if (body.problem === 'size') throw tooLarge(max);
  throw new ApiError(400, ErrorCode.InputInvalid, 'The request body is not valid UTF-8.', {
    hint: 'Send JSON encoded as UTF-8.',
  });
}

/** The person and the role are read at each request: a demotion or a disable applies at once. */
async function authenticate(
  text: string | undefined,
  deps: AppDeps,
  now: number,
  known: (token: TokenRecord) => Promise<void>,
): Promise<Actor> {
  if (text === undefined || tokenKind(text) !== 'admin') throw unauthenticated();
  const hash = await hashToken(text);
  const token = await deps.storage.tokens.byHash(hash);
  if (token === undefined || !timingSafeEqualHex(token.hash, hash)) throw unauthenticated();
  const user =
    token.kind === 'admin' && isLive(token, now) ? await deps.storage.users.get(token.userId) : undefined;
  if (user === undefined || user.disabledAt !== undefined || user.role === 'member') {
    await known(token);
    // The same answer as for an unknown token.
    throw unauthenticated();
  }
  if (token.lastUsedAt === undefined || now - token.lastUsedAt >= TOUCH_EVERY_MS)
    await deps.storage.tokens.touch(token.id, now);
  return { user, token };
}

/** The client already has the answer that its request took too long: nothing may happen after that. */
function stopIfLate(c: Context): void {
  if ((c.get('signal') as AbortSignal | undefined)?.aborted)
    throw new ApiError(504, HttpCode.RequestTimeout, 'The request took longer than this server allows.');
}

export function createRouter(app: Hono, deps: AppDeps, services: AppServices): Route {
  const { storage, config, logger, clock } = deps;

  const limit = async (actor: Actor, now: number): Promise<void> => {
    const max = config.rateLimits.perAdminPerMinute;
    const hit = await storage.limits.hit(`a:${actor.token.id}`, max, WINDOW_MS, now);
    if (hit.allowed) return;
    const wait = retryAfterSeconds(hit.resetAt, now);
    throw new ApiError(429, ErrorCode.RateLimited, 'This admin token made too many requests this minute.', {
      hint: `Wait ${wait} s and try again.`,
      retryAfterSeconds: wait,
    });
  };

  return (method, path, spec, handler) => {
    app.on(method, path, async (c: Context): Promise<Response> => {
      const req = c.req.raw;
      const requestId = newRequestId(deps.random);
      const now = clock.now();
      let actor: Actor | undefined;
      let note: AuditNote = {};
      const row = (who: Actor, extra: AuditNote = {}): NewAuditRecord => ({
        at: now,
        kind: 'admin',
        action: spec.action ?? 'admin.unknown',
        outcome: 'ok',
        userId: who.user.id,
        tokenId: who.token.id,
        requestId,
        ...note,
        ...extra,
      });
      let res: Response;
      try {
        // The same failure count as the MCP route: an address that guesses gets nothing on either.
        const address = deps.clientAddress?.(req, c.env);
        const blocked = await services.failures.blocked(address);
        if (blocked !== undefined) return blocked;
        const token = bearerToken(req.headers.get('authorization'));
        const signIn = async (): Promise<Actor> => {
          try {
            return await authenticate(token, deps, clock.now(), async (token) => {
              await services.security.refused(
                {
                  action: 'role.refused',
                  kind: 'auth',
                  userId: token.userId,
                  tokenId: token.id,
                  errorCode: HttpCode.Unauthenticated,
                  requestId,
                },
                'admin request refused: the token is not live or its person is not an admin',
              );
            });
          } catch (e) {
            if (e instanceof ApiError && e.status === 401 && (await services.failures.failed(address)))
              await appendAudit(storage, logger, {
                at: now,
                kind: 'auth',
                action: 'admin.token.refused',
                outcome: 'refused',
                errorCode: HttpCode.Unauthenticated,
                requestId,
              });
            throw e;
          }
        };
        actor = await signIn();
        let sent = '';
        let unread: unknown;
        if (method !== 'GET') {
          try {
            sent = await readText(req, config.maxRequestBytes);
          } catch (e) {
            unread = e;
          }
          stopIfLate(c);
          // Again: a client that held the body back would keep a role it has lost by now.
          actor = await signIn();
        }
        await limit(actor, now);
        const who = actor;
        const isOwner = who.user.role === 'owner';
        const q: Req = {
          deps,
          services,
          actor: who,
          now,
          isOwner,
          requestId,
          id(resource) {
            const parsed = RecordId.safeParse(c.req.param('id'));
            if (!parsed.success) throw notFound(resource);
            return parsed.data;
          },
          param: (name) => c.req.param(name) ?? '',
          async body(schema) {
            if (unread !== undefined) throw unread;
            if (!JSON_TYPE.test(req.headers.get('content-type') ?? ''))
              throw new ApiError(
                415,
                HttpCode.UnsupportedMediaType,
                'The request body must be JSON with Content-Type: application/json.',
                { hint: 'Send "Content-Type: application/json" and a JSON object.' },
              );
            let json: unknown;
            try {
              json = JSON.parse(sent);
            } catch {
              // Never the parser's own message: it quotes the body.
              throw new ApiError(400, ErrorCode.InputInvalid, 'The request body is not valid JSON.', {
                hint: 'Send one JSON object.',
              });
            }
            const parsed = schema.safeParse(json);
            if (!parsed.success) throw fromZod(parsed.error, 'body');
            return parsed.data;
          },
          query(schema) {
            const seen = new Map<string, string>();
            for (const [k, v] of new URL(req.url).searchParams) {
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
          audit: (extra) => row(who, extra),
          requireOwner(what) {
            if (!isOwner) throw forbidden(`Only an owner can ${what}.`);
          },
          async confirm() {
            stopIfLate(c);
            const still = await authenticate(token, deps, clock.now(), async () => undefined);
            if (still.user.role !== who.user.role) throw forbidden('Your role changed meanwhile.');
          },
        };
        if (spec.ownerOnly === true) q.requireOwner('do this');
        const reply = await handler(q);
        // `authId` and not `tokenId`: the logger hides any field named like a token.
        logger.info('admin request', {
          requestId,
          userId: who.user.id,
          authId: who.token.id,
          action: note.action ?? spec.action ?? `${method} ${path}`,
          status: reply.status ?? 200,
        });
        res =
          reply.body === undefined
            ? new Response(null, { status: reply.status ?? 204 })
            : Response.json(reply.body, { status: reply.status ?? 200 });
      } catch (e) {
        const err = toApiError(e, deps, requestId);
        if (actor !== undefined) {
          if (spec.action !== undefined && err.status < 500 && err.status !== 429) {
            const target = RecordId.safeParse(c.req.param('id'));
            // The refusal is answered the same whether or not it could be recorded.
            await appendAudit(storage, logger, {
              ...(target.success ? { targetId: target.data } : {}),
              ...row(actor),
              outcome: 'refused',
              errorCode: err.code,
            });
          }
          logger.info('admin request refused', {
            requestId,
            userId: actor.user.id,
            authId: actor.token.id,
            action: note.action ?? spec.action ?? `${method} ${path}`,
            status: err.status,
            code: err.code,
          });
        }
        const { hint, retryAfterSeconds: wait, fields } = err.options;
        res = errorResponse(err.status, err.code, err.message, {
          ...(hint === undefined ? {} : { hint }),
          headers: {
            ...(err.status === 401 ? { 'www-authenticate': 'Bearer' } : {}),
            ...(wait === undefined ? {} : { 'retry-after': String(wait) }),
          },
          fields: fields as Record<string, string>,
        });
      }
      res.headers.set('cache-control', 'no-store');
      res.headers.set('x-request-id', requestId);
      return res;
    });
  };
}

function toApiError(e: unknown, deps: AppDeps, requestId: string): ApiError {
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
