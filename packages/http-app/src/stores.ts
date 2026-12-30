// SPDX-License-Identifier: Apache-2.0
// The one place where a connection becomes sessions of its store, and what a tool call gets for it.
import {
  type Connection,
  connectionKey,
  createStores,
  createUpstreamGate,
  DEFAULT_LEASE_TTL_MS,
  LimiterPool,
  MAX_GATE_WAIT_MS,
  noRedirects,
  SignInState,
  STRUCTURE_TTL_MS,
  type StoreStructure,
  type Stores,
  type ToolContext,
  TtlCache,
} from '@storeadmin-bridge/core';
import type { AppDeps } from './deps.ts';

export interface StoreAccess {
  /** The sessions of one connection, made for one request or for looking at the store. `caller`: who waits in line. */
  storesFor(connection: Connection, caller?: string): Stores;
  /** What every tool call gets besides its stores: the same for everybody. */
  readonly callExtras: Partial<ToolContext>;
}

/** More credentials than this at a time, and the oldest sign-in is forgotten. */
const MAX_CREDENTIALS = 5_000;
/** One request with an ended token: refused, checked, signed in again, repeated. */
const SENDS_PER_REQUEST = 5;

const loginHint = () => 'Tell the administrator of this server: its credential must be entered again.';

export function createStoreAccess(deps: AppDeps): StoreAccess {
  const { clock, config } = deps;
  const fetch = noRedirects(deps.fetch);
  // Each person queues for themselves, for as many slots as the gate gives one person. In one queue for all, those who
  // wait at the gate would keep the others from reaching it.
  const queues = new LimiterPool(Math.max(1, config.concurrency - 1));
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
  return {
    storesFor: (connection, caller = '') =>
      createStores([connection], connection.name, {
        fetch,
        limiters: { for: (key) => queues.for(JSON.stringify([key, caller])) },
        signIn,
        loginHint,
        refusedHint: loginHint(),
      }),
    callExtras: Object.freeze({
      gate: createUpstreamGate(
        deps.storage.limits,
        {
          concurrency: config.concurrency,
          // A slot that ends early would let one request too many through.
          leaseTtlMs: Math.max(DEFAULT_LEASE_TTL_MS, SENDS_PER_REQUEST * config.limits.requestTimeoutMs),
          maxWaitMs: MAX_GATE_WAIT_MS,
        },
        clock,
      ),
      structures: new TtlCache<StoreStructure>({ max: 500, ttlMs: STRUCTURE_TTL_MS, clock }),
    }),
  };
}
