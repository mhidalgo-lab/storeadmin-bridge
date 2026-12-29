// SPDX-License-Identifier: Apache-2.0
import { CORE_PACK, type Pack, ToolRegistry } from '../registry.ts';
import { catalogPack } from './catalog.ts';
import { diagnosticsPack } from './diagnostics.ts';
import { ordersPack } from './orders.ts';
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
]);

/** A registry with the built-in packs. Extensions are added to it with `registerPack` too. */
export function builtInRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  for (const pack of BUILT_IN_PACKS) registry.registerPack(pack);
  return registry;
}
