// SPDX-License-Identifier: Apache-2.0
import {
  createBudget,
  DEFAULT_LIMITS,
  NO_STORES,
  silentLogger,
  systemClock,
  type ToolContext,
  webCryptoRandom,
} from '../../src/index.ts';

/** A context like the stdio host builds. */
export function testContext(over: Partial<ToolContext> = {}): ToolContext {
  return {
    requestId: '0123456789abcdef',
    clock: systemClock,
    random: webCryptoRandom,
    logger: silentLogger,
    budget: createBudget(DEFAULT_LIMITS.callBudget),
    limits: DEFAULT_LIMITS,
    stores: NO_STORES,
    grantedTools: [],
    ...over,
  };
}
