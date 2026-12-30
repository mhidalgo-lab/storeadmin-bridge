// SPDX-License-Identifier: Apache-2.0
// The one place where a connection becomes sessions of its store, and what a tool call gets for it.
import {
  type Connection,
  connectionKey,
  createStores,
  createUpstreamGate,
  DEFAULT_LEASE_TTL_MS,
  type GatePolicy,
  LimiterPool,
  MAX_GATE_WAIT_MS,
  noRedirects,
  type RefusedLogins,
  SignInState,
  STRUCTURE_TTL_MS,
  type StoreStructure,
  type Stores,
  type ToolContext,
  TtlCache,
  UNQUEUED_LIMITERS,
} from '@storeadmin-bridge/core';
import type { AppDeps } from './deps.ts';

export interface StoreAccess {
  /** The sessions of one connection, made for one request or for looking at the store. `caller`: who waits in line. */
  storesFor(connection: Connection, caller?: string): Stores;
  /** What a tool call gets besides its stores. Made for each call, because its gate may count what the call spends. */
  callExtras(): Pick<ToolContext, 'gate' | 'structures'>;
}

/** More credentials than this at a time, and the oldest sign-in is forgotten. */
const MAX_CREDENTIALS = 5_000;
/** One request with an ended token: refused, checked, signed in again, repeated. */
const SENDS_PER_REQUEST = 5;
const TEN_YEARS_MS = 10 * 365 * 86_400_000;

const loginHint = () => 'Tell the administrator of this server: its credential must be entered again.';

export function createStoreAccess(deps: AppDeps): StoreAccess {
  const { clock, config } = deps;
  const fetch = noRedirects(deps.fetch);
  // Each person queues for themselves, for as many slots as the gate gives one person. In one queue for all, those who
  // wait at the gate would keep the others from reaching it.
  const alone = deps.awaitsAcrossRequests === false;
  const queues = alone ? undefined : new LimiterPool(Math.max(1, config.concurrency - 1));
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
  const refusedLogins: RefusedLogins = {
    has: async (c) => (await deps.storage.limits.backoffUntil(refusedKey(c), clock.now())) !== undefined,
    add: (c) => deps.storage.limits.setBackoff(refusedKey(c), clock.now() + TEN_YEARS_MS),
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
            ? UNQUEUED_LIMITERS
            : { for: (key) => queues.for(JSON.stringify([key, caller])) },
        awaitsOthers: !alone,
        refusedLogins,
        signIn,
        loginHint,
        refusedHint: loginHint(),
      }),
    callExtras: () => ({ gate: createUpstreamGate(deps.storage.limits, gatePolicy, clock), structures }),
  };
}
