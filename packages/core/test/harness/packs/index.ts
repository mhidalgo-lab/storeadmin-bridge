// SPDX-License-Identifier: Apache-2.0
import { b2bFixture } from './b2b.ts';
import { contentFixture } from './content.ts';
import { customersFixture } from './customers.ts';
import { inventoryFixture } from './inventory.ts';
import { promotionsFixture } from './promotions.ts';
import { reportsFixture } from './reports.ts';
import { returnsFixture } from './returns.ts';
import type { PackFixture } from './types.ts';

export type { PackFixture } from './types.ts';
/** What the optional packs add to the invented shop and to the tests that hold every tool to the contract. */
export const PACK_FIXTURES: readonly PackFixture[] = [
  inventoryFixture,
  promotionsFixture,
  contentFixture,
  customersFixture,
  b2bFixture,
  returnsFixture,
  reportsFixture,
];
