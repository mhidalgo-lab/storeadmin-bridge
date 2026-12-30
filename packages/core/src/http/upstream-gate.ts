// SPDX-License-Identifier: Apache-2.0
// The shared limits of one credential (ADR-0016). On a team server they cannot live in one process, so every process
// keeps them in a shared store under four rules:
//   cc:<connectionKey>           at most N requests in flight (a lease with an expiry, so a crashed holder frees it);
//   cu:<connectionKey>:<caller>  one person holds at most all but one of them, when there are several;
//   cw:<connectionKey>           who waits now: a newcomer lets them try first, or busy people would keep them out;
//   bo:<connectionKey>           everybody waits after the store asked for a pause.
// All four are decided in one step of the store, because on some hosts each question to the database is counted.
// Core does not depend on the storage package: `GateStore` repeats part of the shape of its `LimitStore`.
import type { Clock, UpstreamGate } from '../context.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY } from './limiter.ts';
import { throwIfStopped, waitUnlessStopped } from './read.ts';

export interface GateRequest {
  readonly slots: ReadonlyArray<{ readonly key: string; readonly max: number }>;
  readonly ttlMs: number;
  readonly pauseKey: string;
  readonly waitKey: string;
  readonly ticket?: string;
  readonly waited?: boolean;
  readonly ticketTtlMs: number;
}

export type GateAnswer =
  | { readonly taken: true; readonly leaseIds: readonly string[] }
  | {
      readonly taken: false;
      readonly ticket: string;
      readonly full?: string;
      readonly pausedUntil?: number;
    };

/** Structurally a part of the storage package's `LimitStore`. */
export interface GateStore {
  take(request: GateRequest, now: number): Promise<GateAnswer>;
  release(ids: readonly string[]): Promise<void>;
  setBackoff(key: string, until: number): Promise<void>;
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
  /**
   * How often this gate may find no slot, all its requests together, before it refuses. For hosts where each question
   * to the database is counted: such a host makes a gate for each call. Letting others go first is not counted, and
   * such a gate does it once. Default: no such limit.
   */
  readonly maxRefusals?: number;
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
/** A ticket outlives the wait by this much. One left by a cancelled request holds newcomers back until it ends. */
const TICKET_MARGIN_MS = 2_000;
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

  let refusalsLeft = policy.maxRefusals ?? Number.POSITIVE_INFINITY;
  /** Only a gate that counts stops letting others go first. */
  let waited = false;

  /** What could not be given back expires by itself. */
  const giveBack = async (ids: readonly string[]) => {
    try {
      await store.release(ids);
    } catch {
      // Best effort.
    }
  };

  return {
    async enter(connectionKey, callerKey, signal) {
      const pause = (ms: number) => waitUnlessStopped(sleep, ms, signal);
      const deadline = clock.now() + maxWaitMs;
      const share = `cu:${connectionKey}:${callerKey}`;
      const request: GateRequest = {
        slots: [
          ...(callerKey === undefined ? [] : [{ key: share, max: perCaller }]),
          { key: `cc:${connectionKey}`, max: concurrency },
        ],
        ttlMs: leaseTtlMs,
        pauseKey: `bo:${connectionKey}`,
        waitKey: `cw:${connectionKey}`,
        ticketTtlMs: maxWaitMs + TICKET_MARGIN_MS,
      };
      let ticket: string | undefined;
      try {
        // Each pass either returns, refuses, or sleeps a positive time; the pass cap protects against a still clock.
        for (let pass = 0; pass < 10_000; pass++) {
          throwIfStopped(signal);
          const got = await store.take(
            { ...request, waited, ...(ticket === undefined ? {} : { ticket }) },
            clock.now(),
          );
          if (got.taken) {
            ticket = undefined;
            let held: readonly string[] = got.leaseIds;
            const release = async () => {
              const ids = held;
              held = [];
              if (ids.length > 0) await giveBack(ids);
            };
            // The time limit may have passed while the store was asked.
            if (signal?.aborted) await release();
            throwIfStopped(signal);
            return release;
          }
          ticket = got.ticket;
          const now = clock.now();
          const behind = got.full === undefined && got.pausedUntil === undefined;
          const spent = (!behind || waited) && --refusalsLeft < 0;
          if (behind && policy.maxRefusals !== undefined) waited = true;
          if (got.pausedUntil !== undefined && got.pausedUntil > now) {
            if (spent || got.pausedUntil > deadline)
              throw refusal(
                'the store recently asked for a pause and it has not ended',
                'backoff',
                got.pausedUntil - now,
              );
            await pause(got.pausedUntil - now);
            continue;
          }
          if (spent || now + pollMs > deadline)
            throw refusal(
              got.full === share
                ? `you already have ${perCaller} requests in flight on this store`
                : got.full === undefined
                  ? 'others are waiting for this store'
                  : `the shared limit of ${concurrency} simultaneous requests on this store is reached`,
              got.full === share ? 'share' : 'concurrency',
              LEASE_RETRY_HINT_MS,
            );
          await pause(pollMs);
        }
        throw refusal('the shared limits did not free up in time', 'concurrency', LEASE_RETRY_HINT_MS);
      } finally {
        if (ticket !== undefined) await giveBack([ticket]);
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
  const leases = new Map<string, { key: string; expires: number }>();
  const pauses = new Map<string, number>();
  let counter = 0;
  const add = (key: string, expires: number): string => {
    const id = `lease-${++counter}`;
    leases.set(id, { key, expires });
    return id;
  };
  return {
    async take({ slots, ttlMs, pauseKey, waitKey, ticket, waited, ticketTtlMs }, now) {
      for (const [id, lease] of leases) if (lease.expires <= now) leases.delete(id);
      const held = (key: string) => [...leases.values()].filter((l) => l.key === key).length;
      const until = pauses.get(pauseKey) ?? 0;
      const full = slots.find((s) => held(s.key) >= s.max)?.key;
      if (until > now || full !== undefined || (ticket === undefined && !waited && held(waitKey) > 0))
        return {
          taken: false,
          ticket: ticket ?? add(waitKey, now + ticketTtlMs),
          ...(full === undefined ? {} : { full }),
          ...(until > now ? { pausedUntil: until } : {}),
        };
      if (ticket !== undefined) leases.delete(ticket);
      return { taken: true, leaseIds: slots.map((s) => add(s.key, now + ttlMs)) };
    },
    async release(ids) {
      for (const id of ids) leases.delete(id);
    },
    async setBackoff(key, until) {
      if (until > (pauses.get(key) ?? 0)) pauses.set(key, until);
    },
  };
}
