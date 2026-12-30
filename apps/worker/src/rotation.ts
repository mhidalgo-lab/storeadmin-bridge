// SPDX-License-Identifier: Apache-2.0
// Master-key rotation on the Cron Trigger (ADR-0018). While `SAB_MASTER_KEY_PREVIOUS` is set, each run re-wraps a few
// credentials still on an older key and records where it stopped. The run is small on purpose: Free allows 10 ms of CPU
// and 50 subrequests, and a run makes `ROTATE_CALLS` calls to D1 at most.
import {
  parseRotationStatus,
  ROTATION_STATUS_KEY,
  type RotationStatus,
  rotateCredentials,
  rotationStatus,
} from '@storeadmin-bridge/auth';
import type { WorkerRuntime } from './boot.ts';

export const ROTATE_PER_RUN = 8;
/** Measured by its test. */
export const ROTATE_CALLS = 2 * ROTATE_PER_RUN + 5;
/** After a pass that left credentials behind, the next one waits this long, unless the keys change. */
export const RETRY_AFTER_ATTENTION_MS = 60 * 60 * 1000;

/** The status after this run, or undefined when there was nothing to do. */
export async function rotateOnce(runtime: WorkerRuntime, now: number): Promise<RotationStatus | undefined> {
  const { config, deps } = runtime;
  const { storage, keyring, logger } = deps;
  if (config.masterKeyPrevious === undefined) return undefined;
  const stored = parseRotationStatus(await storage.settings.get(ROTATION_STATUS_KEY));
  const same =
    stored?.currentVersion === keyring.current.version && stored.keys.join() === keyring.versions().join();
  if (same && stored.state === 'attention' && now - stored.updatedAt < RETRY_AFTER_ATTENTION_MS)
    return undefined;
  const prior = same && stored.state === 'running' ? stored : undefined;
  const result = await rotateCredentials(storage, keyring, {
    maxRows: ROTATE_PER_RUN,
    ...(prior?.cursor === undefined ? {} : { after: prior.cursor }),
  });
  const status = rotationStatus(prior, result, keyring, now);
  // A finished rotation is looked at again each run (a credential may still arrive under an old key), and says nothing.
  if (same && stored.state === 'complete' && status.state === 'complete' && result.rewrapped === 0)
    return undefined;
  for (const f of result.failed)
    logger.warn('key rotation: a credential could not be re-wrapped', { credentialId: f.id, code: f.code });
  await storage.settings.set(ROTATION_STATUS_KEY, JSON.stringify(status));
  // One audit row for what a pass ended with, not one for every retry that ends the same.
  const repeated =
    same && stored.state === 'attention' && status.state === 'attention' && result.rewrapped === 0;
  if (status.state !== 'running' && !repeated)
    await storage.audit.append({
      at: now,
      kind: 'admin',
      action: 'key.rotate',
      outcome: status.state === 'complete' ? 'ok' : 'error',
    });
  return status;
}
