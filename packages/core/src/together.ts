// SPDX-License-Identifier: Apache-2.0
/**
 * `Promise.all` that fails only when all have ended. A request to a store that goes on after the answer of its call may be
 * cut off by the host (Workers), and then never gives its slot back.
 */
export async function together<T extends readonly unknown[] | []>(
  tasks: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  await Promise.allSettled(tasks);
  return Promise.all(tasks);
}
