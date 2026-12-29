// SPDX-License-Identifier: Apache-2.0
// A signed-in store: adds the credential to each request and explains a refusal (ADR-0004). One per connection, kept
// by the host for the life of the process, because it remembers a refused login so that it is never repeated.
import type { ToolContext } from '../context.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { discard, readCapped } from '../http/read.ts';
import type { FetchLike } from '../outbound.ts';
import type { Secret } from '../secret.ts';
import { type SignInResult, signInAdmin, statusError, tokenExpiry } from './admin-login.ts';
import type { Connection } from './connection.ts';
import { encodeQuery, oauthHeader, type Query } from './oauth.ts';
import { restUrl, send } from './send.ts';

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

export interface SessionOptions {
  readonly connection: Connection;
  readonly fetch: FetchLike;
  readonly savedLogins?: SavedLogins;
  /** What a person does to sign in, such as a command. Ours, never upstream text. */
  readonly loginHint: string;
}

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
  readonly #o: SessionOptions;
  #token: Secret | undefined;
  /** Tokens the store refused: a saved login that holds one is not used again. */
  #dead: string | undefined;
  #blocked: Blocked | undefined;
  #signingIn: Promise<Secret> | undefined;

  constructor(options: SessionOptions) {
    this.connection = options.connection;
    this.#o = options;
  }

  /**
   * Sends one GET. Any answer except a refused credential, a redirect or a blocked request is the caller's to read,
   * errors of the store included.
   */
  async get(request: StoreRequest, ctx: CallContext): Promise<Response> {
    let used: Secret | undefined;
    const first = await this.#attempt(request, ctx, (token) => {
      used = token;
    });
    if (first.status !== 401) return first;
    if (first.headers.get('www-authenticate')?.toLowerCase().startsWith('basic'))
      throw await statusError(first);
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
    if (this.#token === used) {
      if (await this.#probe(ctx)) throw missingPermission();
      if (this.#token === used) this.#forget();
    }
    const second = await this.#attempt(request, ctx);
    if (second.status !== 401) return second;
    discard(second);
    throw missingPermission();
  }

  async #attempt(
    request: StoreRequest,
    ctx: CallContext,
    onToken?: (token: Secret | undefined) => void,
  ): Promise<Response> {
    const url = restUrl(this.connection, request.path, request.storeView);
    const query = request.query ?? [];
    const authorization = await this.#authorization(url, query, ctx);
    onToken?.(this.#token);
    ctx.budget.spend(1);
    return send(
      query.length === 0 ? url : `${url}?${encodeQuery(query)}`,
      { method: 'GET', headers: { authorization } },
      { fetch: this.#o.fetch, timeoutMs: ctx.limits.requestTimeoutMs, signal: ctx.signal },
    );
  }

  async #authorization(url: string, query: Query, ctx: CallContext): Promise<string> {
    const c = this.connection.credential;
    if (this.connection.platform === 'saas')
      throw new SabError(ErrorCode.NotSupported, 'Adobe Commerce as a Cloud Service is not supported yet.', {
        hint: 'Use a store that runs on premises or on Commerce Cloud.',
      });
    if (c === undefined)
      throw new SabError(ErrorCode.ConfigMissing, 'This connection has no credential.', {
        hint: 'Add an integration or an admin user to it.',
      });
    if (c.kind === 'oauth')
      return oauthHeader({ method: 'GET', url, query, credential: c, clock: ctx.clock, random: ctx.random });
    if (c.kind === 'bearer') return `Bearer ${c.token.reveal()}`;
    return `Bearer ${(await this.#adminToken(c.username, c.password, ctx)).reveal()}`;
  }

  #usable(token: Secret | undefined, ctx: CallContext): token is Secret {
    if (token === undefined || token.reveal() === this.#dead) return false;
    const exp = tokenExpiry(token.reveal());
    return exp === undefined || exp - MARGIN_S > ctx.clock.now() / 1000;
  }

  async #adminToken(username: string, password: Secret | undefined, ctx: CallContext): Promise<Secret> {
    if (this.#usable(this.#token, ctx)) return this.#token;
    const saved = await this.#o.savedLogins?.read(this.connection);
    if (this.#usable(saved, ctx)) {
      this.#blocked = undefined;
      this.#token = saved;
      return saved;
    }
    if (this.#blocked !== undefined) throw this.#blockedError(this.#blocked);
    if (password === undefined) throw this.#blockedError('code-needed');
    // One sign-in at a time: calls that arrive meanwhile wait for the same one.
    this.#signingIn ??= this.#signIn(username, password, ctx).finally(() => {
      this.#signingIn = undefined;
    });
    return this.#signingIn;
  }

  async #signIn(username: string, password: Secret, ctx: CallContext): Promise<Secret> {
    ctx.budget.spend(1, 'signing in');
    // Not tied to this call's own time limit: other calls may be waiting for it.
    const r = await signInAdmin(
      this.connection,
      { username, password },
      { fetch: this.#o.fetch, timeoutMs: ctx.limits.requestTimeoutMs },
    );
    if (r.kind !== 'token') {
      this.#blocked = r.kind;
      throw this.#blockedError(r.kind);
    }
    this.#token = r.token;
    return r.token;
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
        { hint: 'Check both in the admin of the store, correct the configuration and restart this server.' },
      );
    return new SabError(ErrorCode.UpstreamAuth, 'The store did not let this admin user sign in.', {
      hint: 'If the store uses two-factor sign-in, the user must first set it up by opening the admin once.',
    });
  }

  #forget(): void {
    this.#dead = this.#token?.reveal();
    this.#token = undefined;
  }

  /** Whether the store accepts the credential at all: every permission allows the list of modules. */
  async #probe(ctx: CallContext): Promise<boolean> {
    const res = await this.#attempt(PROBE, ctx);
    const status = res.status;
    if (status !== 200 && status !== 401) throw await statusError(res);
    discard(res);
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
