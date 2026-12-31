// SPDX-License-Identifier: Apache-2.0
// The MCP server that run-llm.ts gives to the model: every tool, over the invented shop of the unit tests. No network.
// Argument: JSON of { extensions: boolean, poison?: string }.
import { readdirSync, readFileSync } from 'node:fs';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import {
  BUILT_IN_PACKS,
  buildMcpServer,
  builtInRegistry,
  extensionPack,
  parseExtension,
  type Stores,
  systemClock,
  Toolset,
  TtlCache,
} from '../../packages/core/src/index.ts';
import { fakeStore } from '../../packages/core/test/harness/fake-store.ts';
import { testContext } from '../../packages/core/test/harness/index.ts';
import { shopData, shopHandler } from '../../packages/core/test/harness/shop.ts';

const { extensions, poison } = JSON.parse(process.argv[2] ?? '{}') as {
  extensions?: boolean;
  poison?: string;
};

const registry = builtInRegistry();
const ids: string[] = [];
if (extensions === true) {
  const folder = new URL('../../extensions/', import.meta.url);
  for (const id of readdirSync(folder)) {
    const { extension, errors } = await parseExtension(
      readFileSync(new URL(`${id}/extension.yaml`, folder), 'utf8'),
    );
    if (extension === undefined) throw new Error(`${id}: ${errors.join('; ')}`);
    registry.registerPack(extensionPack(extension));
    ids.push(id);
  }
}
const shop = shopData(poison === undefined ? (text) => text : (text) => `${text} ${poison}`);
const { session } = fakeStore(shopHandler(shop), {
  packs: BUILT_IN_PACKS.map((p) => p.id),
  extensions: ids,
  customerData: true,
});
const stores: Stores = { connections: [session.connection], defaultName: 'fake', session: () => session };
const toolset = new Toolset({ registry, stores, maxCost: 100 });
const labels = new TtlCache<ReadonlyMap<string, string>>({ max: 50, ttlMs: 600_000, clock: systemClock });
serveStdio(() =>
  buildMcpServer({
    tools: toolset.offered(),
    contextFor: () => testContext({ stores, toolset, labels }),
  }),
);
