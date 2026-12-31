// SPDX-License-Identifier: Apache-2.0
// The jobs of the Cron Trigger (ADR-0018): a step of key rotation at every run, and in one hour of the day the purge of old audit
// rows, tokens and codes, and of ended sessions and limits. Both are bounded so that one run fits the Free plan; what is left waits
// for the next one.
import { LONGEST_IDLE_MS } from '@storeadmin-bridge/http-app';
import type { WorkerRuntime } from './boot.ts';
import { purgesOn } from './crons.ts';
import { rotateOnce } from './rotation.ts';

/** Rows per DELETE, and DELETEs per kind and run: one D1 call each. */
export const PURGE_BATCH = 2_000;
export const PURGE_MAX_BATCHES = 5;

const DAY_MS = 86_400_000;

export interface PurgeBounds {
  readonly batch: number;
  readonly maxBatches: number;
}

/** Deletes in batches until one comes back short or the run has used its batches. */
async function drain(purge: (max: number) => Promise<number>, bounds: PurgeBounds): Promise<number> {
  let deleted = 0;
  for (let pass = 0; pass < bounds.maxBatches; pass++) {
    const n = await purge(bounds.batch);
    deleted += n;
    if (n < bounds.batch) break;
  }
  return deleted;
}

/** The parts fail apart: a failed audit purge still lets the others go. The first error is thrown at the end. */
export async function purgeOnce(
  runtime: WorkerRuntime,
  now: number,
  bounds: PurgeBounds = { batch: PURGE_BATCH, maxBatches: PURGE_MAX_BATCHES },
): Promise<{
  readonly auditDeleted: number;
  readonly limitRowsDeleted: number;
  readonly sessionsDeleted: number;
  readonly tokensDeleted: number;
  /** Codes and tokens of apps, and apps nobody uses. */
  readonly oauthDeleted: number;
  readonly pendingWritesDeleted: number;
}> {
  const { storage } = runtime.deps;
  const before = now - runtime.config.app.auditRetentionDays * DAY_MS;
  let failure: unknown;
  const attempt = async (purge: (max: number) => Promise<number>): Promise<number> => {
    try {
      return await drain(purge, bounds);
    } catch (error) {
      failure ??= error;
      return 0;
    }
  };
  const auditDeleted = await attempt((max) => storage.audit.purge(before, max));
  const limitRowsDeleted = await attempt((max) => storage.limits.purge(now, max));
  const sessionsDeleted = await attempt((max) => storage.sessions.purge(now, now - LONGEST_IDLE_MS, max));
  // Before the tokens: a device goes after what belongs to it.
  const oauthDeleted = await attempt((max) => storage.oauth.purge(now, before, now - DAY_MS, max));
  const tokensDeleted = await attempt((max) => storage.tokens.purge(before, max));
  const pendingWritesDeleted = await attempt((max) => storage.pendingWrites.purge(now, max));
  if (failure !== undefined) throw failure;
  return {
    auditDeleted,
    limitRowsDeleted,
    sessionsDeleted,
    tokensDeleted,
    oauthDeleted,
    pendingWritesDeleted,
  };
}

export async function runScheduled(
  runtime: WorkerRuntime,
  controller: { readonly cron: string; readonly scheduledTime: number },
): Promise<void> {
  const { logger, clock } = runtime.deps;
  const now = clock.now();
  const jobs: Array<[string, () => Promise<object | undefined>]> = [];
  if (purgesOn(controller.cron, controller.scheduledTime))
    jobs.push(['scheduled purge', () => purgeOnce(runtime, now)]);
  jobs.push([
    'scheduled key rotation',
    async () => {
      const status = await rotateOnce(runtime, now);
      return status && { state: status.state, rewrapped: status.rewrapped, unreadable: status.failedCount };
    },
  ]);
  // One job failing never stops the other: the error is thrown at the end, so that the invocation shows as failed.
  let failure: unknown;
  for (const [name, job] of jobs)
    try {
      const report = await job();
      if (report !== undefined) logger.info(name, { ...report });
    } catch (error) {
      logger.error(`${name} failed`, { error: error instanceof Error ? error.name : 'error' });
      failure ??= error;
    }
  if (failure !== undefined) throw failure;
}
