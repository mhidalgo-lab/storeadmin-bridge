// SPDX-License-Identifier: Apache-2.0
// Everything a tool call may use, injected by the host (ADR-0007). Core never reads a global for request data: a
// fresh, frozen context is built for every call, so concurrent calls never see each other's state.
import type { TtlCache } from './cache.ts';
import type { StoreStructure } from './commerce/store-limit.ts';
import type { Stores } from './commerce/stores.ts';
import { ErrorCode, SabError } from './errors.ts';
import type { Logger } from './logger.ts';
import type { UpstreamRecorder } from './telemetry/types.ts';
import type { CacheUse, QueryCache } from './query-cache.ts';
import type { Toolset } from './toolset.ts';
import type { WriteApprovals } from './writes/types.ts';

export interface Clock {
  now(): number;
}

export interface Random {
  bytes(n: number): Uint8Array;
}

export const systemClock: Clock = Object.freeze({ now: () => Date.now() });

export const webCryptoRandom: Random = Object.freeze({
  bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
});

export interface Limiter {
  /** `signal`: a call still waiting for a slot gives it up (with the time-limit error) when this fires. */
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/** Where a call finds the in-process limiter of a credential (`LimiterPool`, or `UNQUEUED_LIMITERS` on Workers). */
export interface LimiterSource {
  for(credentialId: string): Limiter;
}

/** Limits of one credential that hold across the processes of a team server. */
export interface UpstreamGate {
  /**
   * Waits for a free slot of the credential, or refuses with SAB_RATE_LIMITED. `callerKey`: the person, who may not hold
   * every slot.
   */
  enter(connectionKey: string, callerKey?: string, signal?: AbortSignal): Promise<GiveBack>;
}

/**
 * Gives the slot back; never throws. `pauseMs`: the store asked for a pause (429 or 503 with `Retry-After`), and
 * everybody on this credential waits. Both are one step, so that nobody slips in between.
 */
export type GiveBack = (pauseMs?: number) => Promise<void>;

/** Limits, with units in the names. A host may tighten them; nothing raises them past the hard maximums. */
export interface Limits {
  /** Default rows per list call. */
  readonly defaultRows: number;
  /** Most rows a caller may ask for in one call (one upstream page). */
  readonly maxRows: number;
  /** Rows rendered in the text block. */
  readonly maxOutputRows: number;
  /** Upstream response cap, enforced while streaming, before parsing (ADR-0010). */
  readonly maxResponseBytes: number;
  /** Timeout of one upstream request, body included (ADR-0010). */
  readonly requestTimeoutMs: number;
  /** Upstream requests one tool call may make, retries included (ADR-0010). */
  readonly callBudget: number;
}

export const DEFAULT_LIMITS: Limits = Object.freeze({
  defaultRows: 20,
  maxRows: 100,
  maxOutputRows: 100,
  maxResponseBytes: 4 * 1024 * 1024,
  requestTimeoutMs: 20_000,
  callBudget: 20,
});

/** Per-call budget of upstream requests (ADR-0010). Every attempt, retries included, spends from it. */
export interface Budget {
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  canSpend(n?: number): boolean;
  /** Spend `n` requests or throw SAB_BUDGET_EXHAUSTED. */
  spend(n?: number, what?: string): void;
}

export function createBudget(limit: number): Budget {
  let used = 0;
  return {
    limit,
    get used() {
      return used;
    },
    get remaining() {
      return Math.max(0, limit - used);
    },
    canSpend: (n = 1) => used + n <= limit,
    spend(n = 1, what = 'an upstream request') {
      if (used + n > limit) {
        throw new SabError(
          ErrorCode.BudgetExhausted,
          `This call reached its limit of ${limit} upstream requests before ${what}.`,
          {
            hint: 'Ask a narrower question (fewer stores, fewer checks).',
            details: { limitRequests: limit, usedRequests: used },
            localDetails: true,
          },
        );
      }
      used += n;
    },
  };
}

/** What is left of one of the caller's quotas after this call was counted (ADR-0028). Numbers only. */
export interface QuotaStatus {
  readonly metric: 'calls' | 'upstream';
  readonly period: 'day' | 'month';
  readonly limit: number;
  readonly remaining: number;
  /** Epoch milliseconds. */
  readonly resetsAt: number;
}

export interface ToolContext {
  readonly requestId: string;
  readonly clock: Clock;
  readonly random: Random;
  readonly logger: Logger;
  readonly budget: Budget;
  readonly limits: Limits;
  /** The stores this caller may use. */
  readonly stores: Stores;
  /** Which tools may be used where. Absent: all of them (tests). */
  readonly toolset?: Toolset;
  /** Labels that extensions look up (ADR-0014). The host decides who shares it. Absent: read on every call. */
  readonly labels?: TtlCache<ReadonlyMap<string, string>>;
  /** Views, websites and groups of the stores, for limits (ADR-0017). Absent: read on every limited call. */
  readonly structures?: TtlCache<StoreStructure>;
  /** Shared limits. Absent: only those of this process. */
  readonly gate?: UpstreamGate;
  /** Who calls, for a fair share of the shared limits. Never shown. */
  readonly callerKey?: string;
  /** Where a person approves a change (ADR-0023). Absent: nothing can be written. */
  readonly writes?: WriteApprovals;
  /** Hears of each request of this call, when the host observes it (ADR-0029). */
  readonly telemetry?: UpstreamRecorder;
  /** The host's quotas for this caller, for `whoami` (ADR-0028). Absent: none is set. */
  readonly quota?: readonly QuotaStatus[];
  /** The query cache (ADR-0025). Absent: it is off (`SAB_CACHE`). */
  readonly queryCache?: QueryCache;
  /**
   * What this tool call took from the cache. Set by the server for a tool call only, and taken away again for writes:
   * without it every read asks the store.
   */
  readonly cacheUse?: CacheUse;
  /** Names of the tools this caller holds. */
  readonly grantedTools: readonly string[];
  /** Aborted when the host's time limit for this call is over: upstream requests, retries and waits stop. */
  readonly signal?: AbortSignal;
}

export function freezeContext(ctx: ToolContext): ToolContext {
  return Object.freeze({ ...ctx, grantedTools: Object.freeze([...ctx.grantedTools]) });
}

/** A request id: 16 random hex characters. */
export function newRequestId(random: Random): string {
  return Array.from(random.bytes(8), (b) => b.toString(16).padStart(2, '0')).join('');
}
