// SPDX-License-Identifier: Apache-2.0
// Counts the calls a request makes to storage, limits and sessions included: the Worker's Free plan has 50 subrequests
// for one request, and a page stays well under it.
import type { Panel } from './panel-harness.ts';

export function countStorage(t: Panel): () => number {
  let calls = 0;
  for (const repository of Object.values(t.storage)) {
    if (typeof repository !== 'object' || repository === null) continue;
    const methods = repository as Record<string, unknown>;
    for (const [name, method] of Object.entries(methods)) {
      if (typeof method !== 'function') continue;
      methods[name] = (...args: unknown[]) => {
        calls += 1;
        return method.apply(repository, args);
      };
    }
  }
  return () => {
    const seen = calls;
    calls = 0;
    return seen;
  };
}

/** The most calls one page may make. */
export const PAGE_CALLS = 25;
