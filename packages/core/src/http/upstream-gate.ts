// SPDX-License-Identifier: Apache-2.0
// The shared limits of one credential (ADR-0016). On a team server they cannot live in one process, so every process
// keeps them in a shared store under four rules:
//   cc:<connectionKey>           at most N requests in flight (a lease with an expiry, so a crashed holder frees it);
//   cu:<connectionKey>:<caller>  one person holds at most all but one of them, when there are several;
//   cw:<connectionKey>           who waits now: a newcomer lets them try first, or busy people would keep them out;
//   bo:<connectionKey>           everybody waits after the store asked for a pause.
// Core does not depend on the storage package: `GateStore` repeats part of the shape of its `LimitStore`.
import type { Clock, UpstreamGate } from '../context.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY } from './limiter.ts';
import { throwIfStopped, waitUnlessStopped } from './read.ts';

export interface GateLease {
  readonly acquired: boolean;
  readonly leaseId?: string;
  readonly held: number;
}

/** Structurally a part of the storage package's `LimitStore`. */
export interface GateStore {
  acquire(key: string, max: number, ttlMs: number, now: number): Promise<GateLease>;
  release(key: string, leaseId: string): Promise<void>;
  setBackoff(key: string, until: number): Promise<void>;
  backoffUntil(key: string, now: number): Promise<number | undefined>;
}

export interface GatePolicy {
  /** Requests in flight per credential across all processes. Default 3, at most 25 (as `SAB_CONCURRENCY`). */
  readonly concurrency?: number;
  /** Lease expiry. Must be longer than one request can take, a sign-in included. Default 90 s. */
  readonly leaseTtlMs?: number;
  /** How long `enter` may wait for a lease or a pause before it refuses. Default 3 s, at most 10 s. */
  readonly maxWaitMs?: number;
  /** Pause when `backoff` is given no time. Default 2 s. A real `Retry-After` is kept up to 120 s. */
  readonly defaultBackoffMs?: number;
  /** Time between checks while waiting for a lease. Default 100 ms. */
  readonly pollMs?: number;
  /** Injected for tests; default is a timer. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_LEASE_TTL_MS = 90_000;
export const DEFAULT_GATE_WAIT_MS = 3_000;
export const MAX_GATE_WAIT_MS = 10_000;
export const DEFAULT_GATE_BACKOFF_MS = 2_000;
/** Longest pause stored after the store asked for one; `enter` still never waits past `maxWaitMs`. */
export const MAX_GATE_BACKOFF_MS = 120_000;
const DEFAULT_POLL_MS = 100;
/** Only counted, never a limit. */
const MAX_WAITERS = 100_000;
/** What to tell a caller when a lease is the limit: leases free up as soon as another request ends. */
const LEASE_RETRY_HINT_MS = 1_000;

const sleepTimer = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function positiveInt(name: string, value: number, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new RangeError(`${name} must be a whole number between 1 and ${max}.`);
  return value;
}

const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

function refusal(what: string, limit: 'concurrency' | 'share' | 'backoff', retryAfterMs: number): SabError {
  return new SabError(ErrorCode.RateLimited, `This server is holding back requests: ${what}.`, {
    hint: `Try again in about ${seconds(retryAfterMs)} s. The limit is shared by everyone who uses this store.`,
    details: { limit, retryAfterMs: Math.max(0, Math.round(retryAfterMs)) },
    localDetails: true,
  });
}

export function createUpstreamGate(store: GateStore, policy: GatePolicy, clock: Clock): UpstreamGate {
  const concurrency = positiveInt(
    'Gate concurrency',
    policy.concurrency ?? DEFAULT_CONCURRENCY,
    MAX_CONCURRENCY,
  );
  const perCaller = Math.max(1, concurrency - 1);
  const leaseTtlMs = positiveInt('Gate lease TTL', policy.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS, 3_600_000);
  const maxWaitMs = positiveInt(
    'Gate maximum wait',
    policy.maxWaitMs ?? DEFAULT_GATE_WAIT_MS,
    MAX_GATE_WAIT_MS,
  );
  const defaultBackoffMs = positiveInt(
    'Gate default back-off',
    policy.defaultBackoffMs ?? DEFAULT_GATE_BACKOFF_MS,
    MAX_GATE_WAIT_MS,
  );
  const pollMs = positiveInt('Gate poll interval', policy.pollMs ?? DEFAULT_POLL_MS, MAX_GATE_WAIT_MS);
  const sleep = policy.sleep ?? sleepTimer;

  /** A lease that could not be given back expires by itself. */
  const giveBack = async (key: string, leaseId: string) => {
    try {
      await store.release(key, leaseId);
    } catch {
      // Best effort.
    }
  };

  /** Both leases of one request, or which limit is in the way. Holds nothing when it does not return them. */
  async function take(
    connectionKey: string,
    callerKey: string | undefined,
  ): Promise<{ release: () => Promise<void> } | { full: 'concurrency' | 'share' }> {
    const held: Array<readonly [string, string]> = [];
    const giveAll = async () => {
      for (const [key, id] of held.splice(0)) await giveBack(key, id);
    };
    const wanted: Array<readonly [string, number, 'concurrency' | 'share']> = [
      ...(callerKey === undefined ? [] : [[`cu:${connectionKey}:${callerKey}`, perCaller, 'share'] as const]),
      [`cc:${connectionKey}`, concurrency, 'concurrency'],
    ];
    try {
      for (const [key, max, limit] of wanted) {
        const lease = await store.acquire(key, max, leaseTtlMs, clock.now());
        if (!lease.acquired || lease.leaseId === undefined) {
          await giveAll();
          return { full: limit };
        }
        held.push([key, lease.leaseId]);
      }
    } catch (error) {
      await giveAll();
      throw error;
    }
    return { release: giveAll };
  }

  /** Waits for its turn. `others`: how many were waiting already. */
  async function wait(
    connectionKey: string,
    callerKey: string | undefined,
    signal: AbortSignal | undefined,
    others: boolean,
  ): Promise<() => Promise<void>> {
    const pause = (ms: number) => waitUnlessStopped(sleep, ms, signal);
    const deadline = clock.now() + maxWaitMs;
    // They look every `pollMs`, so each of them comes before this one.
    if (others) await pause(pollMs);
    // Each pass either returns, refuses, or sleeps a positive time; the pass cap protects against a still clock.
    for (let pass = 0; pass < 10_000; pass++) {
      throwIfStopped(signal);
      const now = clock.now();
      const pausedUntil = await store.backoffUntil(`bo:${connectionKey}`, now);
      if (pausedUntil !== undefined && pausedUntil > now) {
        if (pausedUntil > deadline)
          throw refusal(
            'the store recently asked for a pause and it has not ended',
            'backoff',
            pausedUntil - now,
          );
        await pause(pausedUntil - now);
        continue;
      }
      const got = await take(connectionKey, callerKey);
      if ('release' in got) {
        // The time limit may have passed while the store was asked.
        if (signal?.aborted) await got.release();
        throwIfStopped(signal);
        return got.release;
      }
      if (clock.now() + pollMs > deadline)
        throw refusal(
          got.full === 'share'
            ? `you already have ${perCaller} requests in flight on this store`
            : `the shared limit of ${concurrency} simultaneous requests on this store is reached`,
          got.full,
          LEASE_RETRY_HINT_MS,
        );
      await pause(pollMs);
    }
    throw refusal('the shared limits did not free up in time', 'concurrency', LEASE_RETRY_HINT_MS);
  }

  return {
    async enter(connectionKey, callerKey, signal) {
      throwIfStopped(signal);
      const key = `cw:${connectionKey}`;
      const ticket = await store.acquire(key, MAX_WAITERS, maxWaitMs + leaseTtlMs, clock.now());
      try {
        return await wait(connectionKey, callerKey, signal, ticket.held > 1);
      } finally {
        if (ticket.leaseId !== undefined) await giveBack(key, ticket.leaseId);
      }
    },

    async backoff(connectionKey, retryAfterMs) {
      const wait = Math.min(MAX_GATE_BACKOFF_MS, Math.max(0, retryAfterMs ?? defaultBackoffMs));
      if (wait === 0) return;
      try {
        await store.setBackoff(`bo:${connectionKey}`, clock.now() + wait);
      } catch {
        // Best effort: this caller still honours Retry-After itself.
      }
    },
  };
}

/** An in-memory store, for tests and single-process hosts. Same semantics as the SQL store. */
export function memoryGateStore(): GateStore {
  const leases = new Map<string, Map<string, number>>();
  const pauses = new Map<string, number>();
  let counter = 0;
  return {
    async acquire(key, max, ttlMs, now) {
      const held = leases.get(key) ?? new Map<string, number>();
      leases.set(key, held);
      for (const [id, expires] of held) if (expires <= now) held.delete(id);
      if (held.size >= max) return { acquired: false, held: held.size };
      const leaseId = `lease-${++counter}`;
      held.set(leaseId, now + ttlMs);
      return { acquired: true, leaseId, held: held.size };
    },
    async release(key, leaseId) {
      const held = leases.get(key);
      held?.delete(leaseId);
      // Keys of callers would pile up.
      if (held?.size === 0) leases.delete(key);
    },
    async setBackoff(key, until) {
      if (until > (pauses.get(key) ?? 0)) pauses.set(key, until);
    },
    async backoffUntil(key, now) {
      const until = pauses.get(key);
      return until !== undefined && until > now ? until : undefined;
    },
  };
}
