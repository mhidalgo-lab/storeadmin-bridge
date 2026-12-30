// SPDX-License-Identifier: Apache-2.0
// What the last rotation run found, kept in the `settings` table: the Worker rotates a few credentials at a time and
// goes on from here, and the admin API says why one could not be re-wrapped. Ids and codes only.
import type { KeyErrorCode, Keyring } from './keyring.ts';
import type { RotateResult } from './rotate.ts';

export const ROTATION_STATUS_KEY = 'rotation.status';

/** The list of failures is shown to people: a few are enough to act on, and the setting stays small. */
const MAX_LISTED = 50;

export interface RotationStatus {
  readonly version: 1;
  /** running: credentials left to look at; attention: looked at all, some could not be re-wrapped. */
  readonly state: 'running' | 'complete' | 'attention';
  /** The keys of the pass. Other keys start a new one. */
  readonly currentVersion: number;
  readonly keys: readonly number[];
  readonly updatedAt: number;
  readonly rewrapped: number;
  readonly failedCount: number;
  readonly failed: ReadonlyArray<{ readonly id: string; readonly code: KeyErrorCode }>;
  /** Where a running pass goes on. */
  readonly cursor?: string;
}

export function parseRotationStatus(text: string | undefined): RotationStatus | undefined {
  if (text === undefined) return undefined;
  try {
    const v = JSON.parse(text) as RotationStatus;
    return v.version === 1 && Array.isArray(v.failed) && Array.isArray(v.keys) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The status after one run. `prior`: the running pass that this run continued. */
export function rotationStatus(
  prior: RotationStatus | undefined,
  result: RotateResult,
  keyring: Keyring,
  now: number,
): RotationStatus {
  // By id: two runs that overlap may both see a credential.
  const failed = new Map((prior?.failed ?? []).map((f) => [f.id, f.code]));
  for (const f of result.failed) failed.set(f.id, f.code);
  const complete = result.complete !== false;
  return {
    version: 1,
    state: !complete ? 'running' : failed.size === 0 ? 'complete' : 'attention',
    currentVersion: keyring.current.version,
    keys: keyring.versions(),
    updatedAt: now,
    rewrapped: (prior?.rewrapped ?? 0) + result.rewrapped,
    failedCount: failed.size,
    failed: [...failed].slice(0, MAX_LISTED).map(([id, code]) => ({ id, code })),
    ...(result.next === undefined ? {} : { cursor: result.next }),
  };
}
