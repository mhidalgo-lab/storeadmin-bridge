// SPDX-License-Identifier: Apache-2.0
// A signed-in store: adds the credential to each request and explains a refusal (ADR-0004). One per connection, kept
// by the host for the life of the process, because it remembers a refused login so that it is never repeated.

import type { Limiter, ToolContext } from '../context.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { UNQUEUED_LIMITERS } from '../http/limiter.ts';
import { discard, readCapped, throwIfStopped } from '../http/read.ts';
import type { FetchLike } from '../outbound.ts';
import type { QueryCache } from '../query-cache.ts';
import type { Secret } from '../secret.ts';
import { recordedFetch } from '../telemetry/record.ts';
import type { RequestKind } from '../telemetry/types.ts';
import type { WriteTicket } from '../writes/ticket.ts';
import { type SignInResult, signInAdmin, statusError, tokenExpiry } from './admin-login.ts';
import {
  type Connection,
  type Credential,
  connectionKey,
  fitsPlatform,
  platformOf,
  STORE_VIEW_RE,
} from './connection.ts';
import { signInIms } from './ims.ts';
import { encodeQuery, oauthHeader, type Query } from './oauth.ts';
import { graphqlUrl, restHeaders, restUrl, send } from './send.ts';

/** Tokens of admin users who signed in by hand. The host decides where they are kept. */
export interface SavedLogins {
  read(connection: Connection): Promise<Secret | undefined>;
}

export interface StoreRequest {
  /** `/V1/...`, percent-encoded. Always a GET: changes go through `write`. */
  readonly path: string;
  readonly query?: Query;
  /** Code of a store view; the connection's own when absent. */
  readonly storeView?: string;
}

/** A change (ADR-0023). */
export interface StoreWrite {
  readonly method: 'POST' | 'PUT';
  /** `/V1/...`, percent-encoded. */
  readonly path: string;
  readonly body: unknown;
  /** Code of a store view, or `all`. Always said: the default of the connection is never written in by accident. */
  readonly scope: string;
}

export interface GraphqlRequest {
  /** A fixed document from an operation, never text of a caller. */
  readonly query: string;
  readonly variables: Readonly<Record<string, string | number>>;
  readonly storeView?: string;
}

/**
 * What is remembered about signing in with one credential: the token, a refused one, why it may not be tried again and
 * a sign-in in progress. A host that makes a session for each request shares one of these for each credential, so that
 * a refused password is never repeated.
 */
export class SignInState {
  token: Secret | undefined;
  /** When it ends, in seconds since 1970, where the token does not hold it. */
  until: number | undefined;
  /** Tokens the store refused: a saved login that holds one is not used again. */
  dead: string | undefined;
  blocked: Blocked | undefined;
  /** What Adobe or the store would only say again: not asked until then, so that no call signs in for nothing. */
  pause: { readonly until: number; readonly error: SabError } | undefined;
  signingIn: Promise<Secret> | undefined;
}

/**
 * Lets one password be sent at a time, and never a refused one again, across the processes of a host: a store locks a
 * user after a few wrong ones. Without turns, a session remembers a refusal in its `SignInState` alone.
 */
export interface LoginTurns {
  /** `busy`: another sign-in with this credential did not end in time. */
  begin(connection: Connection): Promise<LoginTurn | 'refused' | 'busy'>;
}
export interface LoginTurn {
  /** `refused`: remember it. When that fails the turn is not given back, so nobody sends the password meanwhile. */
  end(refused: boolean): Promise<void>;
}

export interface SessionOptions {
  readonly connection: Connection;
  readonly fetch: FetchLike;
  readonly savedLogins?: SavedLogins;
  /** Holds back requests over the limit of this connection. Default: none. */
  readonly limiter?: Limiter;
  /** Told of a refused credential, so that nothing it was answered before is served again (ADR-0025). */
  readonly queryCache?: QueryCache;
  /** Shared by the sessions of one credential. Default: one of this session's own. */
  readonly signIn?: SignInState;
  readonly loginTurns?: LoginTurns;
  /**
   * False: this session never waits for a sign-in that another one started, for hosts where a request cannot wait for a
   * promise of another. Default true.
   */
  readonly awaitsOthers?: boolean;
  /** What a person does to sign in, such as a command. Ours, never upstream text. */
  readonly loginHint: string;
  /** What to do about a refused user name or password. Default: for a configuration file. */
  readonly refusedHint?: string;
}

const REFUSED_HINT = 'Check both where they were made, correct the configuration and restart this server.';

type CallContext = Pick<ToolContext, 'budget' | 'clock' | 'random' | 'limits' | 'signal' | 'telemetry'>;
type Blocked = Exclude<SignInResult['kind'], 'token'>;
/** The kinds that get a token by signing in. */
type Renewed = Extract<Credential, { kind: 'admin' | 'ims' }>;

/** How long a problem of the Adobe project is not tried again: short, because it is corrected elsewhere. */
const PAUSE_MS = 60_000;
const PAUSED: ReadonlySet<string> = new Set([
  ErrorCode.UpstreamRejected,
  ErrorCode.UpstreamForbidden,
  ErrorCode.UpstreamRateLimited,
]);

/** A token is not used in its last moments: it could expire on the way. */
const MARGIN_S = 30;
const PROBE: StoreRequest = { path: '/V1/modules', query: [['searchCriteria[pageSize]', '1']] };
/**
 * Adobe Commerce checks a signature twice, so a request that fails for any reason, a wrong key or a fault of the store,
 * can come back as this message (RESEARCH.md). It never proves that the credential is wrong.
 */
export const NONCE_RE: RegExp = /^The nonce is already being used/;

const REFUSALS: ReadonlySet<string> = new Set([ErrorCode.UpstreamAuth, ErrorCode.SignInRequired]);

export class StoreSession {
  readonly connection: Connection;
  readonly limiter: Limiter;
  readonly #o: SessionOptions;
  readonly #state: SignInState;
  /** Where a sign-in in progress is kept: with the credential, or with this session alone. */
  readonly #progress: Pick<SignInState, 'signingIn'>;

  constructor(options: SessionOptions) {
    this.connection = options.connection;
    this.limiter = options.limiter ?? UNQUEUED_LIMITERS.for(connectionKey(options.connection));
    this.#state = options.signIn ?? new SignInState();
    this.#progress = options.awaitsOthers === false ? { signingIn: undefined } : this.#state;
    this.#o = options;
  }

  /**
   * Sends one GET. Any answer except a refused credential, a redirect or a blocked request is the caller's to read,
   * errors of the store included.
   */
  async get(request: StoreRequest | 'schema', ctx: CallContext): Promise<Response> {
    return this.#refusals(() => this.#get(request, ctx));
  }

  /** Every way a credential is found to be refused ends in one of these two errors, thrown from here. */
  async #refusals<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof SabError && REFUSALS.has(error.code)) this.#revoke();
      throw error;
    }
  }

  #revoke(): void {
    this.#o.queryCache?.revoke(connectionKey(this.connection));
  }

  async #get(request: StoreRequest | 'schema', ctx: CallContext): Promise<Response> {
    let used: Secret | undefined;
    const first = await this.#attempt(request, ctx, (token) => {
      used = token;
    });
    if (first.status !== 401) return first;
    if (first.headers.get('www-authenticate')?.toLowerCase().startsWith('basic')) throw statusError(401);
    const hidden = NONCE_RE.test(await message(first, ctx));
    if (this.connection.credential?.kind === 'oauth') {
      if (!hidden) return this.#explain(ctx);
      // Often a passing fault of the store: worth one more try, with a new signature.
      const second = await this.#attempt(request, ctx);
      if (second.status !== 401) return second;
      const again = NONCE_RE.test(await message(second, ctx));
      return this.#explain(ctx, again);
    }
    const kind = this.connection.credential?.kind;
    if (kind !== 'admin' && kind !== 'ims') return this.#explain(ctx);

    // The token may have ended early. A probe tells that from a missing permission. When another call has
    // renewed the token meanwhile, the refusal was about the old one.
    if (this.#state.token === used) {
      if (await this.#probe(ctx)) throw missingPermission();
      if (this.#state.token === used) this.#forget();
    }
    const second = await this.#attempt(request, ctx);
    if (second.status !== 401) return second;
    discard(second);
    // Adobe gives a token to any application; whether the store knows it is another question.
    if (kind === 'ims' && !(await this.#probe(ctx))) throw this.#paused(unknownToStore(), ctx);
    throw missingPermission();
  }

  /**
   * Sends one change, once, whatever the answer is: a refused token is not renewed here, because nothing may be sent
   * twice. `onSend`: called right before it leaves, so what fails earlier has surely changed nothing.
   */
  async write(
    request: StoreWrite,
    ticket: WriteTicket,
    ctx: CallContext,
    onSend: () => void,
  ): Promise<Response> {
    const res = await this.#refusals(() => this.#write(request, ticket, ctx, onSend));
    if (res.status === 401) this.#revoke();
    return res;
  }

  async #write(
    request: StoreWrite,
    ticket: WriteTicket,
    ctx: CallContext,
    onSend: () => void,
  ): Promise<Response> {
    if (!STORE_VIEW_RE.test(request.scope)) throw badStoreView();
    const url = restUrl(this.connection, request.path, request.scope);
    const body = JSON.stringify(request.body);
    const authorization = await this.#authorization(url, [], ctx, request.method);
    throwIfStopped(ctx.signal);
    ctx.budget.spend(1, 'the change was sent');
    ticket.spend();
    onSend();
    const res = await send(
      url,
      {
        method: request.method,
        headers: {
          ...restHeaders(this.connection, request.scope),
          'content-type': 'application/json',
          authorization,
        },
        body,
      },
      { fetch: this.#recorded(ctx, 'write'), timeoutMs: ctx.limits.requestTimeoutMs, signal: ctx.signal },
    );
    if (this.connection.platform === 'saas' && res.status === 403) {
      discard(res);
      throw refusedByAdobe();
    }
    return res;
  }

  /**
   * Sends one fixed query as a guest, to see what a shopper sees. Without the credential on purpose: a store treats an
   * integration as a guest there anyway (RESEARCH.md), so it is not given a chance to leak or to change the answer.
   */
  async graphql(request: GraphqlRequest, ctx: CallContext): Promise<Response> {
    this.#checkReady();
    const view = request.storeView ?? this.connection.storeView;
    if (view !== undefined && !STORE_VIEW_RE.test(view)) throw badStoreView();
    ctx.budget.spend(1);
    return send(
      graphqlUrl(this.connection),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(view === undefined ? {} : { store: view }) },
        body: JSON.stringify({ query: request.query, variables: request.variables }),
      },
      { fetch: this.#recorded(ctx, 'graphql'), timeoutMs: ctx.limits.requestTimeoutMs, signal: ctx.signal },
    );
  }

  /** The page that names the product and its version. It needs no credential, so none is sent. */
  async version(ctx: CallContext): Promise<Response> {
    this.#checkReady();
    ctx.budget.spend(1);
    return send(
      `${this.connection.url}/magento_version`,
      { method: 'GET', headers: { accept: 'text/plain, */*' } },
      { fetch: this.#recorded(ctx, 'version'), timeoutMs: ctx.limits.requestTimeoutMs, signal: ctx.signal },
    );
  }

  #recorded(ctx: CallContext, kind: RequestKind): FetchLike {
    return recordedFetch(this.#o.fetch, ctx, kind);
  }

  async #attempt(
    request: StoreRequest | 'schema',
    ctx: CallContext,
    onToken?: (token: Secret | undefined) => void,
  ): Promise<Response> {
    let url: string;
    let query: Query;
    let headers: Record<string, string> = {};
    if (request === 'schema') {
      if (this.connection.platform === 'saas')
        throw new SabError(
          ErrorCode.NotSupported,
          'Adobe Commerce as a Cloud Service does not publish the endpoints of a store.',
          { hint: 'See the REST reference of Adobe for them.' },
        );
      url = `${this.connection.url}/rest/all/schema`;
      query = [['services', 'all']];
    } else {
      if (request.storeView !== undefined && !STORE_VIEW_RE.test(request.storeView)) throw badStoreView();
      url = restUrl(this.connection, request.path, request.storeView);
      query = request.query ?? [];
      headers = restHeaders(this.connection, request.storeView);
    }
    const authorization = await this.#authorization(url, query, ctx);
    onToken?.(this.#state.token);
    ctx.budget.spend(1);
    const res = await send(
      query.length === 0 ? url : `${url}?${encodeQuery(query)}`,
      { method: 'GET', headers: { ...headers, authorization } },
      {
        fetch: this.#recorded(ctx, request === 'schema' ? 'schema' : 'rest'),
        timeoutMs: ctx.limits.requestTimeoutMs,
        signal: ctx.signal,
      },
    );
    // On the Cloud Service this is about the organization or the role, not about a firewall.
    if (this.connection.platform === 'saas' && res.status === 403) {
      discard(res);
      throw refusedByAdobe();
    }
    return res;
  }

  async #authorization(
    url: string,
    query: Query,
    ctx: CallContext,
    method: 'GET' | StoreWrite['method'] = 'GET',
  ): Promise<string> {
    this.#checkReady();
    const c = this.connection.credential;
    if (c === undefined)
      throw new SabError(ErrorCode.ConfigMissing, 'This connection has no credential.', {
        hint:
          this.connection.platform === 'saas'
            ? 'Add the client id, client secret and organization id of an Adobe credential to it.'
            : 'Add an integration or an admin user to it.',
      });
    if (c.kind === 'oauth')
      return oauthHeader({ method, url, query, credential: c, clock: ctx.clock, random: ctx.random });
    if (c.kind === 'bearer') return `Bearer ${c.token.reveal()}`;
    return `Bearer ${(await this.#token(c, ctx)).reveal()}`;
  }

  /** Whether anything may be sent for this connection. */
  #checkReady(): void {
    const { credential, platform, url } = this.connection;
    if (
      platformOf(url) !== platform ||
      (credential !== undefined && !fitsPlatform(credential.kind, platform))
    )
      throw new SabError(
        ErrorCode.ConfigMissing,
        'This kind of sign-in does not fit the address of the store.',
        {
          hint: 'Adobe Commerce as a Cloud Service takes an Adobe credential, and any other store does not.',
        },
      );
    // Also for what a guest may see: nothing is sent for a person who has not signed in.
    if (this.connection.personal === true && this.connection.credential === undefined)
      throw new SabError(ErrorCode.SignInRequired, 'You have not signed in to this store yet.', {
        hint: this.#o.loginHint,
      });
  }

  #usable(token: Secret | undefined, ctx: CallContext, until?: number): token is Secret {
    if (token === undefined || token.reveal() === this.#state.dead) return false;
    const exp = until ?? tokenExpiry(token.reveal());
    return exp === undefined || exp - MARGIN_S > ctx.clock.now() / 1000;
  }

  #paused(error: SabError, ctx: CallContext): SabError {
    this.#state.pause = { until: ctx.clock.now() + PAUSE_MS, error };
    return error;
  }

  async #token(c: Renewed, ctx: CallContext): Promise<Secret> {
    const { pause } = this.#state;
    if (pause !== undefined && pause.until > ctx.clock.now()) throw pause.error;
    if (this.#usable(this.#state.token, ctx, this.#state.until)) return this.#state.token;
    const until = c.kind === 'ims' ? c.until : undefined;
    const saved =
      c.token ?? (c.kind === 'admin' ? await this.#o.savedLogins?.read(this.connection) : undefined);
    if (this.#usable(saved, ctx, until)) {
      this.#state.blocked = undefined;
      this.#state.token = saved;
      this.#state.until = until;
      return saved;
    }
    if (this.#state.blocked !== undefined) throw this.#blockedError(this.#state.blocked);
    const send = this.#sender(c, ctx);
    if (send === undefined) throw this.#blockedError('code-needed');
    // One sign-in at a time: calls that arrive meanwhile wait for the same one.
    this.#progress.signingIn ??= this.#signIn(send, ctx).finally(() => {
      this.#progress.signingIn = undefined;
    });
    return this.#progress.signingIn;
  }

  /** What signs in without a person, or undefined when only a person can. */
  #sender(c: Renewed, ctx: CallContext): (() => Promise<SignInResult>) | undefined {
    // Not tied to this call's own time limit: other calls may be waiting for it.
    const o = { fetch: this.#recorded(ctx, 'sign-in'), timeoutMs: ctx.limits.requestTimeoutMs };
    if (c.kind === 'admin') {
      const { username, password } = c;
      return password === undefined
        ? undefined
        : () => signInAdmin(this.connection, { username, password }, o);
    }
    const { clientId, clientSecret } = c;
    return clientSecret === undefined
      ? undefined
      : () => signInIms({ clientId, clientSecret }, { ...o, now: ctx.clock.now() });
  }

  async #signIn(send: () => Promise<SignInResult>, ctx: CallContext): Promise<Secret> {
    // When there is no answer, the call fails: a password is not sent on a guess.
    const turn = await this.#o.loginTurns?.begin(this.connection);
    if (turn === 'refused') throw this.#blockedError('refused');
    if (turn === 'busy')
      throw new SabError(ErrorCode.RateLimited, 'Another request is signing in to this store.', {
        hint: 'Try again in a few seconds.',
      });
    let refused = false;
    try {
      // Another request may have signed in while this one waited for its turn.
      if (this.#usable(this.#state.token, ctx, this.#state.until)) return this.#state.token;
      ctx.budget.spend(1, 'signing in');
      const r = await send().catch((e: unknown): never => {
        const known = this.connection.platform === 'saas' && e instanceof SabError && PAUSED.has(e.code);
        throw known ? this.#paused(e, ctx) : e;
      });
      if (r.kind === 'token') {
        this.#state.token = r.token;
        this.#state.until = r.until;
        return r.token;
      }
      refused = r.kind === 'refused';
      // With turns, a refusal is asked for each time, because another process can lift it.
      if (!refused || turn === undefined) this.#state.blocked = r.kind;
      throw this.#blockedError(r.kind);
    } finally {
      try {
        await turn?.end(refused);
      } catch {
        // The answer of the store still counts, and this process at least remembers a refusal.
        if (refused) this.#state.blocked = 'refused';
      }
    }
  }

  #blockedError(kind: Blocked): SabError {
    if (kind === 'code-needed')
      return new SabError(ErrorCode.SignInRequired, 'A person must sign in to this store again.', {
        hint: this.#o.loginHint,
      });
    if (kind === 'refused')
      return new SabError(
        ErrorCode.UpstreamAuth,
        this.connection.platform === 'saas'
          ? 'Adobe refused the client id or the client secret. It is not tried again until it is replaced.'
          : 'The store refused the user name or password. It is not tried again, so the account is not locked.',
        { hint: this.#o.refusedHint ?? REFUSED_HINT },
      );
    return new SabError(ErrorCode.UpstreamAuth, 'The store did not let this admin user sign in.', {
      hint: 'If the store uses two-factor sign-in, the user must first set it up by opening the admin once.',
    });
  }

  #forget(): void {
    this.#state.dead = this.#state.token?.reveal();
    this.#state.token = undefined;
    this.#state.until = undefined;
  }

  /** Whether the store accepts the credential at all: every permission allows the list of modules. */
  async #probe(ctx: CallContext): Promise<boolean> {
    const res = await this.#attempt(PROBE, ctx);
    const status = res.status;
    discard(res);
    if (status !== 200 && status !== 401) throw statusError(status);
    return status === 200;
  }

  /** Always throws: why an integration got a 401. `hidden`: the store did not give the reason, twice. */
  async #explain(ctx: CallContext, hidden = false): Promise<never> {
    if (await this.#probe(ctx)) {
      if (!hidden) throw missingPermission();
      throw new SabError(
        ErrorCode.UpstreamUnavailable,
        'The store failed on this request and hid the reason.',
        {
          hint: 'The credential works for other requests. The logs of the store say what failed.',
          final: true,
        },
      );
    }
    throw new SabError(
      ErrorCode.UpstreamAuth,
      'The store does not accept the credential of this integration.',
      {
        hint:
          this.connection.credential?.kind === 'bearer'
            ? 'Stores refuse integration tokens as bearer tokens by default: use the four OAuth values instead.'
            : 'Check that the integration is active, that its four values are right, and the address and clock.',
      },
    );
  }
}

const badStoreView = (): SabError =>
  new SabError(ErrorCode.InputInvalid, 'That is not the code of a store view.', {
    hint: 'Use a code such as "default", not a name or an id.',
  });

export const missingPermission = (): SabError =>
  new SabError(ErrorCode.UpstreamForbidden, 'The credential has no permission for this in the store.', {
    hint: 'Add the permission to the integration, or to the role of the admin user, in the store.',
  });

const unknownToStore = (): SabError =>
  new SabError(ErrorCode.UpstreamAuth, 'The store does not accept the token that Adobe gave.', {
    hint: 'Check that the project in the Adobe Developer Console has the Commerce API and a product profile of this tenant, and that the address names the right tenant.',
  });

const refusedByAdobe = (): SabError =>
  new SabError(ErrorCode.UpstreamForbidden, 'Adobe refused this request for the organization or the role.', {
    hint: 'Check the organization id, and the permissions of the role in the admin of the store.',
  });

/** The message of an error answer, for comparing only: it is never shown. */
async function message(res: Response, ctx: CallContext): Promise<string> {
  try {
    const text = new TextDecoder().decode(
      await readCapped(res, Math.min(65_536, ctx.limits.maxResponseBytes)),
    );
    const m = (JSON.parse(text) as { message?: unknown }).message;
    return typeof m === 'string' ? m : '';
  } catch {
    return '';
  }
}
