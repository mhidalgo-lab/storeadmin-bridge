// SPDX-License-Identifier: Apache-2.0
// Presets of `SAB_PLAN` (ADR-0018). One tool call is one invocation, and on the Free plan it may make 50 subrequests,
// requests to a store and calls to D1 counted together. The preset picks a call budget whose heaviest invocation still
// fits.
import { DEFAULT_LIMITS, type Limits, type TelemetrySignal } from '@storeadmin-bridge/core';
import type { AppConfig, AppDeps } from '@storeadmin-bridge/http-app';

export type PlanName = 'free' | 'paid';

/** Published limits of one invocation. A D1 batch is one call. (Paid also allows at most 1,000 calls to D1.) */
export const SUBREQUESTS: Readonly<Record<PlanName, number>> = { free: 50, paid: 10_000 };

/**
 * Calls to D1, the only place these numbers are written. MEASURED by test/plans.test.ts, which fails when one changes:
 * change them there and here together.
 */
export const D1_COST = Object.freeze({
  /**
   * The first request of an isolate: the migrations are checked with one query, and with code extensions one more
   * finds what is recorded, whatever their number.
   */
  perStart: 2,
  /** What the first start of a new declaration adds: one batch and a read of what came of it, out of the reserve. */
  perNewDeclaration: 2,
  /** A tool call that sends nothing to the store, on a token not seen for a minute, with one extension to read. */
  perCall: 9,
  /** A call on a grant with a quota (ADR-0028): the charge. Its settlement goes in the batch of the audit row. */
  perQuota: 1,
  /** Every request to the store: its slots taken and given back, with the pause when the store asks for one. */
  perStoreRequest: 2,
  /** Every time no slot is free, for a store request or for a sign-in. */
  perRefusal: 2,
  /** A sign-in of an admin user: its turn taken and given back. */
  perSignIn: 2,
  /** What a call of a write tool adds at most: the pending write read, approved, claimed and finished. */
  perWrite: 5,
});

/** A request to the store with its calls to D1. */
const PER_REQUEST = 1 + D1_COST.perStoreRequest;
/** The requests of a look at the store: the fourth reads the list of endpoints. */
const LOOK_REQUESTS = { free: 3, paid: 4 } as const;
/** The most `SAB_CALL_BUDGET` takes on any host. */
const MOST_CALL_BUDGET = 100;
/** A sign-in waits at most this long for another one (http-app/src/stores.ts). */
const LOGIN_WAIT_MS = 5_000;

export interface PlanGate {
  readonly pollMs: number;
  readonly maxWaitMs: number;
  /** Over all store requests of one call, not counting that it once lets others go first. */
  readonly maxRefusals: number;
}

/** The slots not found by one gate, once letting others go first, and its place in line given back. A tool call and a look each have a gate. */
const waiting = (gate: PlanGate): number => (gate.maxRefusals + 2) * D1_COST.perRefusal + 1;

/** A look goes on beside a tool call on Paid only: Free looks when a client asks for the list of tools. */
const LOOKS_BESIDE_CALLS = { free: false, paid: true } as const;

/** Signing in an admin user: `turns` of this invocation, waiting for another one, and a refusal to remember. */
function signIn(gate: PlanGate, turns: number): number {
  const polls = Math.min(gate.maxRefusals, Math.ceil(Math.min(LOGIN_WAIT_MS, gate.maxWaitMs) / gate.pollMs));
  return turns * (D1_COST.perSignIn + polls * D1_COST.perRefusal + 1);
}

/** The most subrequests one invocation can make, on a cold isolate: a tool call at its budget, or a look at the store. */
export function heaviestCall(plan: PlanName, callBudget: number, gate: PlanGate): number {
  const start = D1_COST.perStart + D1_COST.perCall + D1_COST.perQuota;
  const call = callBudget * PER_REQUEST + waiting(gate);
  // Its requests, the password it may be the one to send, and the write of what was found.
  const look = LOOK_REQUESTS[plan] * PER_REQUEST + 1 + 1 + waiting(gate);
  return LOOKS_BESIDE_CALLS[plan]
    ? start + call + look + signIn(gate, 2)
    : start + Math.max(call, look) + signIn(gate, 1);
}

/** Kept free, for what nobody has thought of. */
const RESERVE = 2;

/** The largest budget whose heaviest invocation fits the plan. */
export function derivedCallBudget(plan: PlanName, gate: PlanGate): number {
  let budget = 1;
  while (budget < MOST_CALL_BUDGET && heaviestCall(plan, budget + 1, gate) <= SUBREQUESTS[plan] - RESERVE)
    budget++;
  return budget;
}

/** The most store requests a write tool may declare: what it plans with, the write and what it reads back. */
export function derivedWriteCost(plan: PlanName, gate: PlanGate): number {
  let cost = 0;
  while (
    cost < derivedCallBudget(plan, gate) &&
    heaviestCall(plan, cost + 1, gate) + D1_COST.perWrite <= SUBREQUESTS[plan] - RESERVE
  )
    cost++;
  return cost;
}

/**
 * Subrequests no tool call can reach, on the largest budget and the dearest write: for work that may be left out
 * (ADR-0029). It draws on the reserve: this work comes after everything a call needs, so running out only loses it.
 */
export function spareSubrequests(plan: PlanName, gate: PlanGate): number {
  const call = heaviestCall(plan, plan === 'free' ? derivedCallBudget(plan, gate) : MOST_CALL_BUDGET, gate);
  const write = heaviestCall(plan, derivedWriteCost(plan, gate), gate) + D1_COST.perWrite;
  return SUBREQUESTS[plan] - Math.max(call, write);
}

/** Telemetry is sent in this order while there is room. */
const SIGNAL_PRIORITY: readonly TelemetrySignal[] = ['traces', 'metrics', 'logs'];

/**
 * How the optional work of one invocation shares the spare subrequests. Telemetry is served first, one export per
 * signal; `left` is for what else may be left out, such as a shared cache.
 */
export function optionalShares(
  plan: Pick<PlanPreset, 'spareSubrequests'>,
  signals: readonly TelemetrySignal[] = [],
): { readonly telemetrySignals: readonly TelemetrySignal[]; readonly left: number } {
  const sent = SIGNAL_PRIORITY.filter((s) => signals.includes(s)).slice(0, plan.spareSubrequests);
  return { telemetrySignals: sent, left: plan.spareSubrequests - sent.length };
}

export interface PlanPreset {
  readonly name: PlanName;
  /** Default and most of `SAB_CALL_BUDGET`. Tools that need more requests are not offered. */
  readonly callBudget: number;
  readonly maxCallBudget: number;
  /** The most a write tool may declare and still be offered. */
  readonly writeToolCost: number;
  /** Subrequests of one invocation that no call can reach: shared with `optionalShares`. */
  readonly spareSubrequests: number;
  /** Waiting for a slot. */
  readonly gate: PlanGate;
  /** Most bytes of one answer of a store. Reading JSON costs CPU, and Free has 10 ms. */
  readonly responseBytes: number;
  readonly look?: AppConfig['look'];
}

const FREE_BYTES = 1_048_576;
/** Free cannot afford to ask often. */
const FREE_GATE: PlanGate = { pollMs: 1_500, maxWaitMs: 3_000, maxRefusals: 1 };
const PAID_GATE: PlanGate = { pollMs: 300, maxWaitMs: 5_000, maxRefusals: 100 };

export const PLANS: Readonly<Record<PlanName, PlanPreset>> = Object.freeze({
  free: {
    name: 'free',
    callBudget: derivedCallBudget('free', FREE_GATE),
    maxCallBudget: derivedCallBudget('free', FREE_GATE),
    writeToolCost: derivedWriteCost('free', FREE_GATE),
    spareSubrequests: spareSubrequests('free', FREE_GATE),
    gate: FREE_GATE,
    responseBytes: FREE_BYTES,
    // The list of endpoints is megabytes of JSON.
    look: { endpoints: false, maxResponseBytes: FREE_BYTES, besideCalls: LOOKS_BESIDE_CALLS.free },
  },
  paid: {
    name: 'paid',
    callBudget: DEFAULT_LIMITS.callBudget,
    maxCallBudget: derivedCallBudget('paid', PAID_GATE),
    writeToolCost: derivedWriteCost('paid', PAID_GATE),
    spareSubrequests: spareSubrequests('paid', PAID_GATE),
    gate: PAID_GATE,
    responseBytes: DEFAULT_LIMITS.maxResponseBytes,
  },
});

/** More calls to the Cache API than this in one tool call would save little. */
const MAX_SHARED_CACHE_CALLS = 20;

/**
 * Calls to the Cache API that one tool call may make for the query cache (ADR-0025): each is a subrequest, so they get
 * what telemetry leaves of the spare ones, less what the start of this isolate `used` of them. A read takes two, to
 * look and to store: with fewer the shared tier is off.
 */
export function sharedCacheCalls(
  plan: Pick<PlanPreset, 'spareSubrequests'>,
  signals: readonly TelemetrySignal[] = [],
  used = 0,
): number {
  const left = optionalShares(plan, signals).left - used;
  return left < 2 ? 0 : Math.min(MAX_SHARED_CACHE_CALLS, left);
}

/** A cancelled invocation never gives its slot back, so a slot ends soon after one request could. */
export function gateOptions(plan: PlanPreset, limits: Limits): NonNullable<AppDeps['gate']> {
  return { ...plan.gate, leaseTtlMs: limits.requestTimeoutMs + 15_000 };
}
