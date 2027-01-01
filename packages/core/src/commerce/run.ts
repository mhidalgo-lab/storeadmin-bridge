// SPDX-License-Identifier: Apache-2.0
// Runs one operation on one store, built in or from an extension: request, retries, limits, and an answer reduced to
// its declared fields (ADR-0004, ADR-0010). The only way for a tool to read a store.
import type { GiveBack, ToolContext } from '../context.ts';
import { ErrorCode, isSabError, SabError } from '../errors.ts';
import { isPaged, type Operation } from '../extensions/manifest.ts';
import { readCapped, retryAfterMs, throwIfStopped, waitUnlessStopped } from '../http/read.ts';
import { cacheKey, noteCacheHit } from '../query-cache.ts';
import { redact } from '../redact.ts';
import { statusError } from './admin-login.ts';
import { at, pickFields, type Row, rowsOf } from './answer.ts';
import { connectionKey } from './connection.ts';
import { onPlatform } from './platform.ts';
import { type OperationInput, type Paging, paramValues, restRequest } from './request.ts';
import { transportError } from './send.ts';
import type { StoreSession } from './session.ts';

export interface RunOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  /** From 0 to 1. */
  readonly jitter?: () => number;
}

export type OperationResult =
  | {
      readonly kind: 'list';
      readonly rows: readonly Row[];
      /** As the store reports it; absent when it does not. */
      readonly total?: number;
      readonly page: number;
      readonly limit: number;
      readonly hasMore: boolean;
    }
  | { readonly kind: 'record'; readonly record: Row };

const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 250;
const BACKOFF_CAP_MS = 4_000;
/** A store that asks us to wait longer than this ends the call instead. */
const MAX_RETRY_AFTER_MS = 10_000;
const RETRY_STATUS: ReadonlySet<number> = new Set([429, 502, 503, 504]);
export const NO_ROUTE_RE: RegExp = /^Request does not match any route/;
/** Some stores put the failed database query in the message. */
const DATABASE_RE = /SQLSTATE|\bquery was:|\bSELECT\b[\s\S]*\bFROM\b/i;

/** `String` of an object of the store can throw: only text is read as text. */
const textAt = (body: unknown, path: string): string => {
  const v = at(body, path);
  return typeof v === 'string' ? v : '';
};

/** A message of the store, made safe to show inside the envelope. */
export function storeMessage(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  if (DATABASE_RE.test(value)) return '(a database error; its text is not shown)';
  return redact(value.slice(0, 500));
}

export interface Received {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
  /** Whether the body was JSON at all. */
  readonly json: boolean;
}

export async function receive(res: Response, ctx: ToolContext): Promise<Received> {
  let bytes: Uint8Array;
  try {
    bytes = await readCapped(res, ctx.limits.maxResponseBytes);
  } catch (error) {
    if (isSabError(error)) throw error;
    throw transportError(error, ctx.signal);
  }
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return { status: res.status, headers: res.headers, body, json: true };
  } catch {
    return { status: res.status, headers: res.headers, body: undefined, json: false };
  }
}

/** The shared limits of the credential, or a refusal: what cannot be checked is not let through (ADR-0016). */
export async function throughGate(
  ctx: ToolContext,
  session: StoreSession,
  send: () => Promise<Received>,
): Promise<Received> {
  const gate = ctx.gate;
  if (gate === undefined) return send();
  const key = connectionKey(session.connection);
  let release: GiveBack;
  let pause: number | undefined;
  try {
    release = await gate.enter(key, ctx.callerKey, ctx.signal);
  } catch (error) {
    if (isSabError(error)) throw error;
    ctx.logger.error('the shared limits could not be checked', { error });
    throw new SabError(
      ErrorCode.RateLimited,
      'This server could not check its limits, so nothing was sent.',
      {
        hint: 'Try again in a moment. If it stays, tell the person who manages this server.',
        cause: error,
      },
    );
  }
  try {
    const got = await send();
    const asked = got.status === 429 || got.status === 503 ? got.headers.get('retry-after') : null;
    pause = retryAfterMs(asked, ctx.clock.now());
    return got;
  } finally {
    await release(pause).catch(() => undefined);
  }
}

/** The store has no such record. Also the answer for one outside the limit of a person (ADR-0017). */
export const noSuchRecord = (hint = 'Check the id or number, and the store view.'): SabError =>
  new SabError(ErrorCode.NotFound, 'The store has no such record.', { hint });

/** Sends until there is an answer worth reading. Every attempt spends the call's budget. */
async function withRetries(
  ctx: ToolContext,
  session: StoreSession,
  op: Operation,
  attempt: () => Promise<Response>,
  options: RunOptions,
): Promise<Received> {
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const jitter = options.jitter ?? Math.random;
  const log = ctx.logger.child({ operation: op.id, connection: session.connection.name });
  let last: SabError | undefined;
  let lastAnswer: Received | undefined;
  for (let n = 1; n <= MAX_ATTEMPTS; n++) {
    // When the budget is over, the failure of the store is the news, not the budget.
    if (n > 1 && !ctx.budget.canSpend()) break;
    throwIfStopped(ctx.signal);
    let wait: number | undefined;
    const started = ctx.clock.now();
    try {
      const got = await session.limiter.run(
        () => throughGate(ctx, session, async () => receive(await attempt(), ctx)),
        ctx.signal,
      );
      log.debug('answer', { status: got.status, ms: ctx.clock.now() - started, attempt: n });
      if (!RETRY_STATUS.has(got.status)) return got;
      last = undefined;
      lastAnswer = got;
      wait = retryAfterMs(got.headers.get('retry-after'), ctx.clock.now());
      if (wait !== undefined && wait > MAX_RETRY_AFTER_MS) break;
    } catch (error) {
      // Only a failure to reach the store is worth another try: a timeout or a refusal would repeat.
      if (!isSabError(error) || error.code !== ErrorCode.UpstreamUnavailable || error.final) throw error;
      last = error;
      lastAnswer = undefined;
    }
    if (n === MAX_ATTEMPTS) break;
    const backoff = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** n) * jitter();
    log.info('retry', { attempt: n });
    await waitUnlessStopped(sleep, Math.max(wait ?? 0, backoff), ctx.signal);
  }
  if (lastAnswer !== undefined) return lastAnswer;
  throw last ?? new Error('no attempt was made');
}

export const upstreamDetails = (body: unknown): { details?: Record<string, unknown> } => {
  const message = storeMessage(at(body, 'message'));
  return message === undefined ? {} : { details: { message } };
};

const unexpected = () =>
  new SabError(ErrorCode.UpstreamError, 'The store answered in a form this server does not expect.', {
    hint: 'Another module or a page in front of the store may have changed the answer.',
  });

/** Told apart by the platform's own words, the same in Mage-OS 4.2 and Adobe Commerce 2.4.9 (RESEARCH.md). */
const BAD_TOKEN_RE = /^The token length is invalid/;
const NO_VIEW_REST_RE = /^Specified request cannot be processed/;
export const NO_VIEW_GRAPHQL_RE: RegExp = /^Requested store is not found/;

const noSuchView = () =>
  new SabError(ErrorCode.InputInvalid, 'The store has no store view with this code, or it is not active.', {
    hint: 'list_stores shows the codes. When the question named none, the one in the configuration is wrong.',
  });

function restFailure(op: Operation, got: Received, inView: boolean): SabError {
  const { status, body } = got;
  if (status === 404 && got.json) {
    if (NO_ROUTE_RE.test(textAt(body, 'message')))
      return new SabError(ErrorCode.NotSupported, 'This store does not have the endpoint this tool needs.', {
        hint: 'Its module is not installed or not enabled there, or the version of the store has no such endpoint.',
      });
    // A path with a value of the caller in it names a record, and that one may not exist.
    if (isPaged(op) && !Object.values(op.params ?? {}).some((p) => !('use' in p) && p.in === undefined))
      return new SabError(
        ErrorCode.UpstreamRejected,
        'The store could not build this page: a record in it is broken. This does not mean that there are no results.',
        {
          hint: 'Use a smaller limit, another page or a narrower filter to get around it.',
          ...upstreamDetails(body),
        },
      );
    return noSuchRecord(
      isPaged(op)
        ? 'Check the id or number, and the store view. If it exists, a record in its list may be broken: try a smaller limit.'
        : undefined,
    );
  }
  const said = textAt(body, 'message');
  if (status === 400 && inView && NO_VIEW_REST_RE.test(said)) return noSuchView();
  if (status === 400 && BAD_TOKEN_RE.test(said))
    return new SabError(ErrorCode.UpstreamAuth, 'The access token of this integration is not complete.', {
      hint: 'Copy the four values of the integration again: this one has the wrong length.',
    });
  if (status === 400)
    return new SabError(ErrorCode.UpstreamRejected, 'The store refused the request.', {
      hint: 'Check the values of the arguments.',
      ...upstreamDetails(body),
    });
  return statusError(status);
}

const graphqlClosed = (got: Received): SabError =>
  new SabError(
    got.status >= 500 ? ErrorCode.UpstreamUnavailable : ErrorCode.UpstreamForbidden,
    `GraphQL is not open to this server on this store (status ${got.status}).`,
    {
      hint: 'A module or a rule in front of the store may ask for its own credential. Tools that use REST still work.',
      ...upstreamDetails(at(got.body, 'errors.0')),
    },
  );

export async function runOperation(
  ctx: ToolContext,
  session: StoreSession,
  op: Operation,
  input: OperationInput,
  options: RunOptions = {},
): Promise<OperationResult> {
  if (input.fields.length === 0) throw new Error(`${op.id}: no fields`);
  if (!onPlatform(op, session.connection.platform))
    throw new SabError(ErrorCode.NotSupported, 'This does not exist on the platform of this store.', {
      hint: 'Adobe Commerce as a Cloud Service and self-managed stores do not have the same endpoints.',
    });
  const paging: Paging = {
    page: Math.max(1, Math.trunc(input.page ?? 1)),
    limit: Math.min(ctx.limits.maxRows, Math.max(1, Math.trunc(input.limit ?? ctx.limits.defaultRows))),
  };
  const view = input.storeView === undefined ? {} : { storeView: input.storeView };
  const rest = 'rest' in op ? restRequest(op, input, paging) : undefined;
  const asked = () => ask(ctx, session, op, input, paging, view, rest, options);
  const { queryCache: queries, cacheUse: use } = ctx;
  const { connection } = session;
  const { credential } = connection;
  const policy = op.cache;
  if (queries === undefined) return asked();
  const name = connectionKey(connection);
  /** A refused credential loses all that was kept for it, and a missing permission what this operation answered. */
  const guarded = async (): Promise<OperationResult> => {
    try {
      return await asked();
    } catch (error) {
      if (isSabError(error)) {
        if (error.code === ErrorCode.UpstreamAuth || error.code === ErrorCode.SignInRequired)
          queries.revoke(name);
        if (error.code === ErrorCode.UpstreamForbidden) queries.revoke(name, op.id);
      }
      throw error;
    }
  };
  if (use === undefined || policy === undefined || rest === undefined || credential === undefined)
    return guarded();

  const key = await cacheKey({ ...connection, credential }, name, op.id, [
    rest.path,
    rest.query ?? [],
    input.storeView ?? connection.storeView ?? '',
    input.fields,
    paging.page,
    paging.limit,
    input.all === true,
  ]);
  // What a person's own login was answered stays in this process. So does what an admin user's password was: the key is a
  // fast hash over it, and a password, unlike the secrets the store makes, can be guessed.
  const share = connection.personal !== true && credential.kind !== 'admin';
  const pending = use.inflight.get(key.digest);
  const work =
    pending ??
    (async () => {
      const hit = await queries.get(key, policy, use, share);
      if (hit !== undefined) {
        noteCacheHit(use, hit.storedAt);
        return hit.json;
      }
      // Before asking: what is revoked while the store answers must not be filled again by this answer.
      const askedAt = queries.now();
      const result = await guarded();
      const json = JSON.stringify(result);
      // Nothing in it may be a store that answered something unexpected, or is not set up yet: ask again.
      const found = result.kind === 'list' ? result.rows.length : Object.keys(result.record).length;
      if (found > 0) await queries.set(key, json, policy, use, share, askedAt);
      return json;
    })();
  use.inflight.set(key.digest, work);
  try {
    return JSON.parse((await work) as string) as OperationResult;
  } finally {
    use.inflight.delete(key.digest);
  }
}

/** Asks the store. */
async function ask(
  ctx: ToolContext,
  session: StoreSession,
  op: Operation,
  input: OperationInput,
  paging: Paging,
  view: { readonly storeView?: string },
  rest: ReturnType<typeof restRequest> | undefined,
  options: RunOptions,
): Promise<OperationResult> {
  let body: unknown;
  if ('rest' in op) {
    const request = rest as ReturnType<typeof restRequest>;
    const got = await withRetries(ctx, session, op, () => session.get({ ...request, ...view }, ctx), options);
    if (got.status !== 200)
      throw restFailure(op, got, (input.storeView ?? session.connection.storeView) !== undefined);
    if (!got.json) throw unexpected();
    body = got.body;
  } else {
    if ((input.filters?.length ?? 0) > 0 || input.sort !== undefined)
      throw new Error(`${op.id}: a search is not declared`);
    const variables = Object.fromEntries(paramValues(op, input, paging));
    const request = { query: op.graphql, variables, ...view };
    const got = await withRetries(ctx, session, op, () => session.graphql(request, ctx), options);
    const errors = at(got.body, 'errors');
    if (got.status !== 200) throw graphqlClosed(got);
    if (NO_VIEW_GRAPHQL_RE.test(textAt(errors, '0.message'))) throw noSuchView();
    if (Array.isArray(errors) && errors.length > 0)
      throw new SabError(ErrorCode.UpstreamRejected, 'The store refused the GraphQL query.', {
        hint: 'Check the values of the arguments. The module this needs may be missing or have another version.',
        ...upstreamDetails(errors[0]),
      });
    if (!got.json) throw unexpected();
    body = got.body;
  }
  return readAnswer(op, body, input.fields, paging, input.all === true);
}

function readAnswer(
  op: Operation,
  received: unknown,
  fields: readonly string[],
  paging: Paging,
  whole: boolean,
): OperationResult {
  const answer = op.answer;
  let body = received;
  if (answer?.format === 'json-string') {
    try {
      body = JSON.parse(String(received));
    } catch {
      throw unexpected();
    }
  }
  const failure = answer?.error === undefined ? undefined : at(body, answer.error);
  if (failure !== undefined && failure !== null && failure !== false)
    throw new SabError(ErrorCode.UpstreamRejected, 'The store reports that it could not do this.', {
      hint: 'Check the values of the arguments: the record may not exist.',
      details: { message: storeMessage(at(body, 'message')) ?? storeMessage(failure) ?? '(no message)' },
    });

  const where = answer?.rows ?? ('rest' in op && op.search !== undefined ? 'items' : undefined);
  if (where === undefined && !Array.isArray(body) && answer?.keyed !== true) {
    // Pages were asked for, so it is a list, but not where the operation says.
    if (isPaged(op)) throw unexpected();
    if (body === null || body === undefined) throw unexpected();
    // Some endpoints answer with a bare number, text or true: that is the field `value`.
    return { kind: 'record', record: pickFields(typeof body === 'object' ? body : { value: body }, fields) };
  }
  if (where !== undefined && (body === null || typeof body !== 'object')) throw unexpected();
  const found = rowsOf(where === undefined ? body : at(body, where), answer?.keyed === true);
  if (found === undefined) throw unexpected();
  // An endpoint without pages may return any number: the cap of the call holds for it too.
  const paged = isPaged(op);
  const all = found.map((r) => pickFields(r !== null && typeof r !== 'object' ? { value: r } : r, fields));
  const start = paged ? 0 : (paging.page - 1) * paging.limit;
  const rows = whole && !paged ? all : all.slice(start, start + paging.limit);
  const counted = at(body, answer?.total ?? 'total_count');
  // An empty text is not zero: the rows would be dropped.
  const reported =
    typeof counted === 'number' || (typeof counted === 'string' && counted !== '')
      ? Number(counted)
      : Number.NaN;
  const total = paged ? (Number.isSafeInteger(reported) && reported >= 0 ? reported : undefined) : all.length;
  return {
    kind: 'list',
    // Some stores repeat the last page when asked for one past the end.
    rows: total !== undefined && (paging.page - 1) * paging.limit >= total ? [] : rows,
    ...(total === undefined ? {} : { total }),
    ...paging,
    hasMore: total === undefined ? rows.length === paging.limit : paging.page * paging.limit < total,
  };
}
