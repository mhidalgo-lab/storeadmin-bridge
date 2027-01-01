// SPDX-License-Identifier: Apache-2.0
// What one app keeps for the life of the process, shared by its routes: caches of definitions and completed values,
// and the helpers of the limits. No request data.
import { TtlCache } from '@storeadmin-bridge/core';
import type { WindowHit } from '@storeadmin-bridge/storage';
import type { AppDeps } from './deps.ts';
import { rateLimited, retryAfterSeconds } from './http.ts';
import { createRegistries, type Registries } from './registries.ts';
import { failureBucket } from './security.ts';
import { createSecurityLog, type SecurityLog } from './security-log.ts';
import { createStoreAccess, type StoreAccess } from './stores.ts';
import { createWorkspaces, type Workspaces } from './workspaces.ts';

export const WINDOW_MS = 60_000;

/** The failed sign-ins of client addresses, counted the same way on every route. */
export interface FailedSignIns {
  /** The 429 for an address that failed too often: asked before any token lookup, so guessing gets nothing. */
  blocked(address: string | undefined): Promise<Response | undefined>;
  /** Counts a failure. True when the caller should write its audit row: at most one per address and minute. */
  failed(address: string | undefined): Promise<boolean>;
  /**
   * Counts a request that anybody can send. A full window is remembered, so a refusal writes nothing. Where writes are
   * counted (`failureWrites`) this process goes on by itself once its share is used: the limit then holds for each
   * process and no longer over all of them. `exact`: every one that is let through is counted for all.
   */
  hit(key: string, limit: number, windowMs: number, exact?: boolean): Promise<WindowHit>;
  /** True at most once a minute for `key`, within what may be written: for the row of a refusal that is not counted. */
  once(key: string): Promise<boolean>;
}

export interface AppServices {
  readonly failures: FailedSignIns;
  readonly security: SecurityLog;
  readonly registries: Registries;
  readonly access: StoreAccess;
  readonly workspaces: Workspaces;
}

function failedSignIns(deps: AppDeps): FailedSignIns {
  const { storage, clock, config } = deps;
  const budget = deps.failureWrites;
  /** Whether this may be written down, from a budget of its own. */
  const writes = (): ((now: number) => boolean) => {
    if (budget === undefined) return () => true;
    let left = budget.burst;
    let filledAt = clock.now();
    return (now) => {
      left = Math.min(budget.burst, left + (Math.max(0, now - filledAt) / WINDOW_MS) * budget.perMinute);
      filledAt = now;
      if (left < 1) return false;
      left -= 1;
      return true;
    };
  };
  const mayWrite = writes();
  // Apart, so that refusals which count nothing never use up what counting guesses needs.
  const mayNote = writes();
  const mayCount = writes();
  const counted = new TtlCache<WindowHit>({ max: 5_000, ttlMs: 60 * WINDOW_MS, clock });
  const noted = new TtlCache<true>({ max: 5_000, ttlMs: WINDOW_MS, clock });
  return {
    async hit(key, limit, windowMs, exact = false) {
      const now = clock.now();
      const seen = counted.get(key);
      if (seen !== undefined && !seen.allowed) return seen;
      const stored = exact || mayCount(now) ? await storage.limits.hit(key, limit, windowMs, now) : undefined;
      let next = stored;
      // What only this process counted is not in the store: the higher count holds until the window known here ends.
      if (next === undefined || (next.allowed && seen !== undefined)) {
        const count = Math.max(stored?.count ?? 0, (seen?.count ?? 0) + 1);
        next = {
          allowed: count <= limit,
          count: Math.min(count, limit),
          resetAt: seen?.resetAt ?? now + windowMs,
        };
      }
      counted.set(key, next, next.resetAt - now);
      return next;
    },
    async once(key) {
      const now = clock.now();
      // Known here already: a repeat must not use up what the first row of another key needs.
      if (noted.get(key) !== undefined || !mayNote(now)) return false;
      noted.set(key, true);
      return (await storage.limits.hit(key, 1, WINDOW_MS, now)).allowed;
    },
    async blocked(address) {
      const bucket = failureBucket(address);
      if (bucket === undefined) return undefined;
      const now = clock.now();
      const until = await storage.limits.backoffUntil(`af:${bucket}`, now);
      if (until === undefined || until <= now) return undefined;
      return rateLimited(
        'Too many failed attempts from this address.',
        'authentication',
        retryAfterSeconds(until, now),
      );
    },
    async failed(address) {
      const bucket = failureBucket(address);
      const now = clock.now();
      if (!mayWrite(now)) return false;
      if (bucket !== undefined) {
        const key = `af:${bucket}`;
        const hit = await storage.limits.hit(key, config.rateLimits.authFailuresPerMinute, WINDOW_MS, now);
        if (!hit.allowed) await storage.limits.setBackoff(key, hit.resetAt);
        return hit.allowed && hit.count === 1;
      }
      // One shared key when there is no address; never a value of the request.
      return (await storage.limits.hit('ar:route', 1, WINDOW_MS, now)).allowed;
    },
  };
}

export function createAppServices(deps: AppDeps): AppServices {
  const access = createStoreAccess(deps);
  return {
    failures: failedSignIns(deps),
    security: createSecurityLog(deps),
    registries: createRegistries(deps),
    access,
    workspaces: createWorkspaces(deps, access),
  };
}
