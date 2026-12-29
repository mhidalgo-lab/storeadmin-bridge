// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { leftovers } from '../check-leftovers.ts';

const adrs = new Set(['0001']);

it('finds names of the source project outside docs, and ADRs that do not exist', () => {
  expect(leftovers('packages/core/src/a.ts', 'callMirakl()\nMB_URL\nok', adrs)).toHaveLength(2);
  expect(leftovers('docs/adr/0001-x.md', 'from mirakl-bridge (ADR-0001)', adrs)).toEqual([]);
  expect(leftovers('docs/a.md', 'see ADR-0099', adrs)).toEqual(['docs/a.md:1: ADR-0099 does not exist here']);
  expect(leftovers('README.md', '24 MB_ and SAB_URL', adrs)).toEqual([]);
});
