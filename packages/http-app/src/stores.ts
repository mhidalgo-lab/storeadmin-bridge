// SPDX-License-Identifier: Apache-2.0
// The one place where a connection becomes sessions of its store, and what a tool call gets for it.
import {
  type Connection,
  connectionKey,
  createStores,
  createUpstreamGate,
  DEFAULT_LEASE_TTL_MS,
  exchangeImsCode,
  type GatePolicy,
  type ImsClient,
  LimiterPool,
  type LoginTurns,
  MAX_GATE_WAIT_MS,
  noRedirects,
  QueryCache,
  type Secret,
  type SignInResult,
  SignInState,
  STRUCTURE_TTL_MS,
  type StoreStructure,
  type Stores,
  signInAdmin,
  type ToolContext,
  TtlCache,
} from '@storeadmin-bridge/core';
import type { AppDeps } from './deps.ts';

export interface StoreAccess {
  /** The sessions of one connection, made for one request or for looking at the store. `caller`: who waits in line. */
  storesFor(connection: Connection, caller?: string): Stores;
  /** For trying a secret: it is sent once, whatever is remembered, and nothing is remembered of it. */
  probe(connection: Connection): Stores;
  /** Signs an admin user in, once, and keeps nothing of it: for a person who gives their own login. */
  signIn(
    connection: Connection,
    login: { readonly username: string; readonly password: Secret; readonly code?: string },
  ): Promise<SignInResult>;
  /** The token of a person who comes back from Adobe, once. Nothing of it is kept. */
  exchangeAdobeCode(client: ImsClient, code: string): Promise<SignInResult>;
  /** The password of this revision may be sent again: a try has worked, or the revision is gone. */
  forgetRefusal(credential: { readonly id: string; readonly revision: number }): Promise<void>;
  /** What a tool call gets besides its stores. Made for each call, because its gate may count what the call spends. */
  callExtras(): Pick<ToolContext, 'gate' | 'structures' | 'queryCache'>;
}

/** More credentials than this at a time, and the oldest sign-in is forgotten. */
const MAX_CREDENTIALS = 5_000;
/** One request with an ended token: refused, checked, signed in again, repeated. */
const SENDS_PER_REQUEST = 5;
const TEN_YEARS_MS = 10 * 365 * 86_400_000;
/** How long a request waits while another one signs in, and how often it looks. */
const LOGIN_WAIT_MS = 5_000;
const LOGIN_POLL_MS = 250;

/** Where a person adds or renews their own store login (ADR-0019). */
export const personalLoginPath = (slug: string): string => `/account/workspaces/${slug}/login`;
const REFUSED_HINT =
  'Tell the administrator of this server: enter the credential again, or test it once the store accepts it.';

export function createStoreAccess(deps: AppDeps): StoreAccess {
  const { clock, config } = deps;
  const fetch = noRedirects(deps.fetch);
  const loginHint = (connection: Connection): string =>
    connection.personal === true
      ? `Open ${new URL(personalLoginPath(connection.name), config.publicUrl).href} in a browser and sign in to the store there.`
      : 'Tell the administrator of this server: its credential must be entered again.';
  // Each person queues for themselves, for as many slots as the gate gives one person. In one queue for all, those who
  // wait at the gate would keep the others from reaching it.
  const alone = deps.awaitsAcrossRequests === false;
  const share = Math.max(1, config.concurrency - 1);
  const queues = alone ? undefined : new LimiterPool(share);
  // One for the app: entries are kept by credential, so nothing of one workspace answers another.
  const queryCache =
    config.cache === true
      ? new QueryCache({
          clock,
          ...(deps.sharedCache === undefined ? {} : { shared: deps.sharedCache }),
        })
      : undefined;
  // Every session is given the cache: whichever learns that a credential is refused empties it.
  const kept = queryCache === undefined ? {} : { queryCache };
  // By credential and revision: a refused password is not sent again until somebody enters a new one.
  const signIns = new TtlCache<SignInState>({
    max: MAX_CREDENTIALS,
    ttlMs: Number.POSITIVE_INFINITY,
    clock,
  });
  const signIn = (connection: Connection): SignInState => {
    const key = connectionKey(connection);
    const state = signIns.get(key) ?? new SignInState();
    signIns.set(key, state);
    return state;
  };
  // A back-off that does not end: a new secret has a new revision, and so another key.
  const refusedKey = (connection: Connection) => `lr:${connectionKey(connection)}`;
  const { limits } = deps.storage;
  const loginPollMs = deps.gate?.pollMs ?? LOGIN_POLL_MS;
  const loginTries = Math.min(
    deps.gate?.maxRefusals ?? Number.POSITIVE_INFINITY,
    Math.ceil(Math.min(LOGIN_WAIT_MS, deps.gate?.maxWaitMs ?? LOGIN_WAIT_MS) / loginPollMs),
  );
  // One slot for each credential, and the remembered refusal as its pause: both are decided in one step.
  const loginTurns: LoginTurns = {
    async begin(connection) {
      const key = connectionKey(connection);
      let ticket: string | undefined;
      try {
        for (let left = loginTries; ; left--) {
          const got = await limits.take(
            {
              slots: [{ key: `ls:${key}`, max: 1 }],
              // Longer than a sign-in can take, or a second one would start beside it.
              ttlMs: config.limits.requestTimeoutMs + 10_000,
              pauseKey: refusedKey(connection),
              waitKey: `lw:${key}`,
              ticketTtlMs: LOGIN_WAIT_MS + 2_000,
              ...(ticket === undefined ? {} : { ticket }),
            },
            clock.now(),
          );
          if (got.taken) {
            ticket = undefined;
            return {
              async end(refused) {
                const pause = { key: refusedKey(connection), until: clock.now() + TEN_YEARS_MS };
                await limits.release(got.leaseIds, refused ? pause : undefined);
              },
            };
          }
          ticket = got.ticket;
          if (got.pausedUntil !== undefined) return 'refused';
          if (left <= 0) return 'busy';
          await new Promise((resolve) => setTimeout(resolve, loginPollMs));
        }
      } finally {
        if (ticket !== undefined) await limits.release([ticket]).catch(() => undefined);
      }
    },
  };
  const gatePolicy: GatePolicy = {
    // A slot that ends early would let one request too many through.
    leaseTtlMs: Math.max(DEFAULT_LEASE_TTL_MS, SENDS_PER_REQUEST * config.limits.requestTimeoutMs),
    maxWaitMs: MAX_GATE_WAIT_MS,
    ...deps.gate,
    concurrency: config.concurrency,
  };
  const structures = new TtlCache<StoreStructure>({ max: 500, ttlMs: STRUCTURE_TTL_MS, clock });
  return {
    storesFor: (connection, caller = '') =>
      createStores([connection], connection.name, {
        fetch,
        limiters:
          queues === undefined
            ? // Its own requests still wait for each other: at the gate they would use up what the call may ask.
              new LimiterPool(share)
            : { for: (key) => queues.for(JSON.stringify([key, caller])) },
        awaitsOthers: !alone,
        loginTurns,
        signIn,
        loginHint,
        refusedHint: REFUSED_HINT,
        ...kept,
      }),
    probe: (connection) =>
      createStores([connection], connection.name, { fetch, awaitsOthers: !alone, loginHint, ...kept }),
    signIn: (connection, login) =>
      signInAdmin(connection, login, { fetch, timeoutMs: config.limits.requestTimeoutMs }),
    exchangeAdobeCode: (client, code) =>
      exchangeImsCode(client, code, {
        fetch,
        timeoutMs: config.limits.requestTimeoutMs,
        now: clock.now(),
      }),
    async forgetRefusal({ id, revision }) {
      const key = `${id}:${revision}`;
      signIns.set(key, new SignInState());
      await limits.clearBackoff(`lr:${key}`);
    },
    callExtras: () => ({
      gate: createUpstreamGate(deps.storage.limits, gatePolicy, clock),
      structures,
      ...kept,
    }),
  };
}
