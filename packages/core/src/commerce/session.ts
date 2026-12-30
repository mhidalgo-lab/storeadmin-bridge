// SPDX-License-Identifier: Apache-2.0
// A signed-in store: adds the credential to each request and explains a refusal (ADR-0004). One per connection, kept
// by the host for the life of the process, because it remembers a refused login so that it is never repeated.
import type { Limiter, ToolContext } from '../context.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { UNQUEUED_LIMITERS } from '../http/limiter.ts';
import { discard, readCapped } from '../http/read.ts';
import type { FetchLike } from '../outbound.ts';
import type { Secret } from '../secret.ts';
import { type SignInResult, signInAdmin, statusError, tokenExpiry } from './admin-login.ts';
import { type Connection, connectionKey, STORE_VIEW_RE } from './connection.ts';
import { encodeQuery, oauthHeader, type Query } from './oauth.ts';
import { graphqlUrl, restUrl, send } from './send.ts';

/** Tokens of admin users who signed in by hand. The host decides where they are kept. */
export interface SavedLogins {
  read(connection: Connection): Promise<Secret | undefined>;
}

export interface StoreRequest {
  /** `/V1/...`, percent-encoded. GET only (ADR-0011). */
  readonly path: string;
  readonly query?: Query;
  /** Code of a store view; the connection's own when absent. */
  readonly storeView?: string;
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
  /** Tokens the store refused: a saved login that holds one is not used again. */
  dead: string | undefined;
  blocked: Blocked | undefined;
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

const REFUSED_HINT =
  'Check both in the admin of the store, correct the configuration and restart this server.';

type CallContext = Pick<ToolContext, 'budget' | 'clock' | 'random' | 'limits' | 'signal'>;
type Blocked = Exclude<SignInResult['kind'], 'token'>;

/** A token is not used in its last moments: it could expire on the way. */
const MARGIN_S = 30;
const PROBE: StoreRequest = { path: '/V1/modules', query: [['searchCriteria[pageSize]', '1']] };
/**
 * Adobe Commerce checks a signature twice, so a request that fails for any reason, a wrong key or a fault of the store,
 * can come back as this message (RESEARCH.md). It never proves that the credential is wrong.
 */
const NONCE_RE = /^The nonce is already being used/;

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
    if (this.connection.credential?.kind !== 'admin') return this.#explain(ctx);

    // Admin user: the token may have ended early. A probe tells that from a missing permission. When another call has
    // renewed the token meanwhile, the refusal was about the old one.
    if (this.#state.token === used) {
      if (await this.#probe(ctx)) throw missingPermission();
      if (this.#state.token === used) this.#forget();
    }
    const second = await this.#attempt(request, ctx);
    if (second.status !== 401) return second;
    discard(second);
    throw missingPermission();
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
      { fetch: this.#o.fetch, timeoutMs: ctx.limits.requestTimeoutMs, signal: ctx.signal },
    );
  }

  /** The page that names the product and its version. It needs no credential, so none is sent. */
  async version(ctx: CallContext): Promise<Response> {
    this.#checkReady();
    ctx.budget.spend(1);
    return send(
      `${this.connection.url}/magento_version`,
      { method: 'GET', headers: { accept: 'text/plain, */*' } },
      { fetch: this.#o.fetch, timeoutMs: ctx.limits.requestTimeoutMs, signal: ctx.signal },
    );
  }

  async #attempt(
    request: StoreRequest | 'schema',
    ctx: CallContext,
    onToken?: (token: Secret | undefined) => void,
  ): Promise<Response> {
    let url: string;
    let query: Query;
    if (request === 'schema') {
      url = `${this.connection.url}/rest/all/schema`;
      query = [['services', 'all']];
    } else {
      if (request.storeView !== undefined && !STORE_VIEW_RE.test(request.storeView)) throw badStoreView();
      url = restUrl(this.connection, request.path, request.storeView);
      query = request.query ?? [];
    }
    const authorization = await this.#authorization(url, query, ctx);
    onToken?.(this.#state.token);
    ctx.budget.spend(1);
    return send(
      query.length === 0 ? url : `${url}?${encodeQuery(query)}`,
      { method: 'GET', headers: { authorization } },
      { fetch: this.#o.fetch, timeoutMs: ctx.limits.requestTimeoutMs, signal: ctx.signal },
    );
  }

  async #authorization(url: string, query: Query, ctx: CallContext): Promise<string> {
    this.#checkReady();
    const c = this.connection.credential;
    if (c === undefined)
      throw new SabError(ErrorCode.ConfigMissing, 'This connection has no credential.', {
        hint: 'Add an integration or an admin user to it.',
      });
    if (c.kind === 'oauth')
      return oauthHeader({ method: 'GET', url, query, credential: c, clock: ctx.clock, random: ctx.random });
    if (c.kind === 'bearer') return `Bearer ${c.token.reveal()}`;
    return `Bearer ${(await this.#adminToken(c.username, c.password, ctx)).reveal()}`;
  }

  /** Whether anything may be sent for this connection. */
  #checkReady(): void {
    if (this.connection.platform === 'saas')
      throw new SabError(ErrorCode.NotSupported, 'Adobe Commerce as a Cloud Service is not supported yet.', {
        hint: 'Use a store that runs on premises or on Commerce Cloud.',
      });
    // Also for what a guest may see: nothing is sent for a person who has not signed in.
    if (this.connection.personal === true && this.connection.credential === undefined)
      throw new SabError(ErrorCode.SignInRequired, 'You have not signed in to this store yet.', {
        hint: this.#o.loginHint,
      });
  }

  #usable(token: Secret | undefined, ctx: CallContext): token is Secret {
    if (token === undefined || token.reveal() === this.#state.dead) return false;
    const exp = tokenExpiry(token.reveal());
    return exp === undefined || exp - MARGIN_S > ctx.clock.now() / 1000;
  }

  async #adminToken(username: string, password: Secret | undefined, ctx: CallContext): Promise<Secret> {
    if (this.#usable(this.#state.token, ctx)) return this.#state.token;
    const c = this.connection.credential;
    const saved =
      (c?.kind === 'admin' ? c.token : undefined) ?? (await this.#o.savedLogins?.read(this.connection));
    if (this.#usable(saved, ctx)) {
      this.#state.blocked = undefined;
      this.#state.token = saved;
      return saved;
    }
    if (this.#state.blocked !== undefined) throw this.#blockedError(this.#state.blocked);
    if (password === undefined) throw this.#blockedError('code-needed');
    // One sign-in at a time: calls that arrive meanwhile wait for the same one.
    this.#progress.signingIn ??= this.#signIn(username, password, ctx).finally(() => {
      this.#progress.signingIn = undefined;
    });
    return this.#progress.signingIn;
  }

  async #signIn(username: string, password: Secret, ctx: CallContext): Promise<Secret> {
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
      if (this.#usable(this.#state.token, ctx)) return this.#state.token;
      ctx.budget.spend(1, 'signing in');
      // Not tied to this call's own time limit: other calls may be waiting for it.
      const r = await signInAdmin(
        this.connection,
        { username, password },
        { fetch: this.#o.fetch, timeoutMs: ctx.limits.requestTimeoutMs },
      );
      if (r.kind === 'token') {
        this.#state.token = r.token;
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
        'The store refused the user name or password. It is not tried again, so the account is not locked.',
        { hint: this.#o.refusedHint ?? REFUSED_HINT },
      );
    return new SabError(ErrorCode.UpstreamAuth, 'The store did not let this admin user sign in.', {
      hint: 'If the store uses two-factor sign-in, the user must first set it up by opening the admin once.',
    });
  }

  #forget(): void {
    this.#state.dead = this.#state.token?.reveal();
    this.#state.token = undefined;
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

const missingPermission = (): SabError =>
  new SabError(ErrorCode.UpstreamForbidden, 'The credential has no permission for this in the store.', {
    hint: 'Add the permission to the integration, or to the role of the admin user, in the store.',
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
