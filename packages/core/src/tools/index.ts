// SPDX-License-Identifier: Apache-2.0
import { CORE_PACK, type Pack, ToolRegistry } from '../registry.ts';
import { b2bPack } from './b2b.ts';
import { catalogPack } from './catalog.ts';
import { catalogWritesPack } from './catalog-writes.ts';
import { contentPack } from './content.ts';
import { contentWritesPack } from './content-writes.ts';
import { customersPack } from './customers.ts';
import { diagnosticsPack } from './diagnostics.ts';
import { inventoryPack } from './inventory.ts';
import { orderWritesPack } from './order-writes.ts';
import { ordersPack } from './orders.ts';
import { promotionWritesPack } from './promotion-writes.ts';
import { promotionsPack } from './promotions.ts';
import { reportsPack } from './reports.ts';
import { returnsPack } from './returns.ts';
import { stockPack } from './stock.ts';
import { listStores } from './stores.ts';
import { whoami } from './whoami.ts';

/** The packs of this server, in catalogue order. Their ids are reserved: an extension cannot use one. */
export const BUILT_IN_PACKS: readonly Pack[] = Object.freeze([
  { id: CORE_PACK, title: 'Server and stores', byDefault: true, tools: [whoami, listStores] },
  catalogPack,
  ordersPack,
  stockPack,
  diagnosticsPack,
  // Off until they are named (ADR-0021).
  inventoryPack,
  promotionsPack,
  contentPack,
  customersPack,
  b2bPack,
  returnsPack,
  reportsPack,
  // Changes (ADR-0023).
  orderWritesPack,
  catalogWritesPack,
  promotionWritesPack,
  contentWritesPack,
]);

/** A registry with the built-in packs. Extensions are added to it with `registerPack` too. */
export function builtInRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  for (const pack of BUILT_IN_PACKS) registry.registerPack(pack);
  return registry;
}
