// SPDX-License-Identifier: Apache-2.0
// The way in for programs: an admin token, JSON, a rate limit for each token. There is no CORS: no web page of another
// origin may call this API.
import { bearerToken, hashToken, isLive, timingSafeEqualHex, tokenKind } from '@storeadmin-bridge/auth';
import { ErrorCode, newRequestId } from '@storeadmin-bridge/core';
import type { TokenRecord } from '@storeadmin-bridge/storage';
import type { Context, Hono } from 'hono';
import { appendAudit } from '../audit.ts';
import { HttpCode } from '../codes.ts';
import type { AppDeps } from '../deps.ts';
import { errorResponse, readBody, retryAfterSeconds } from '../http.ts';
import { issuedHere } from '../oauth/issued.ts';
import { oauthServed } from '../oauth/settings.ts';
import { type AppServices, WINDOW_MS } from '../services.ts';
import { ApiError, unauthenticated } from './errors.ts';
import { type Actor, type Operation, runOperation, toApiError } from './frame.ts';

type TokenActor = Actor & { readonly token: TokenRecord };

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
): Promise<TokenActor> {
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

export function createRouter(app: Hono, deps: AppDeps, services: AppServices): (op: Operation) => void {
  const { storage, config, logger, clock } = deps;

  const limit = async (tokenId: string, now: number): Promise<void> => {
    const max = config.rateLimits.perAdminPerMinute;
    const hit = await storage.limits.hit(`a:${tokenId}`, max, WINDOW_MS, now);
    if (hit.allowed) return;
    const wait = retryAfterSeconds(hit.resetAt, now);
    throw new ApiError(429, ErrorCode.RateLimited, 'This admin token made too many requests this minute.', {
      hint: `Wait ${wait} s and try again.`,
      retryAfterSeconds: wait,
    });
  };

  return (op) => {
    app.on(op.method, op.path, async (c: Context): Promise<Response> => {
      const req = c.req.raw;
      const requestId = newRequestId(deps.random);
      const now = clock.now();
      let res: Response;
      try {
        // The same failure count as the MCP route: an address that guesses gets nothing on either.
        const address = deps.clientAddress?.(req, c.env);
        const blocked = await services.failures.blocked(address);
        if (blocked !== undefined) return blocked;
        const token = bearerToken(req.headers.get('authorization'));
        const signIn = async (): Promise<TokenActor> => {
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
            // Without credentials nothing was guessed, and any web page can make a browser send that.
            if (
              req.headers.has('authorization') &&
              e instanceof ApiError &&
              e.status === 401 &&
              // A token of ours that no longer works is not a failed sign-in (ADR-0020).
              (oauthServed(deps.config) && token !== undefined && (await issuedHere(storage, token))
                ? await services.failures.once(`ar:a:${await hashToken(token)}`)
                : await services.failures.failed(address))
            )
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
        let actor = await signIn();
        let sent = '';
        let unread: unknown;
        if (op.method !== 'GET') {
          try {
            sent = await readText(req, config.maxRequestBytes);
          } catch (e) {
            unread = e;
          }
          stopIfLate(c);
          // Again: a client that held the body back would keep a role it has lost by now.
          actor = await signIn();
        }
        await limit(actor.token.id, now);
        const reply = await runOperation(deps, services, op, {
          actor,
          now,
          requestId,
          param: (name) => c.req.param(name),
          sent() {
            if (unread !== undefined) throw unread;
            if (!JSON_TYPE.test(req.headers.get('content-type') ?? ''))
              throw new ApiError(
                415,
                HttpCode.UnsupportedMediaType,
                'The request body must be JSON with Content-Type: application/json.',
                { hint: 'Send "Content-Type: application/json" and a JSON object.' },
              );
            try {
              return JSON.parse(sent);
            } catch {
              // Never the parser's own message: it quotes the body.
              throw new ApiError(400, ErrorCode.InputInvalid, 'The request body is not valid JSON.', {
                hint: 'Send one JSON object.',
              });
            }
          },
          query: new URL(req.url).searchParams,
          again: () => authenticate(token, deps, clock.now(), async () => undefined),
          stopIfLate: () => stopIfLate(c),
        });
        res =
          reply.body === undefined
            ? new Response(null, { status: reply.status ?? 204 })
            : Response.json(reply.body, { status: reply.status ?? 200 });
      } catch (e) {
        const err = toApiError(e, deps, requestId);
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
