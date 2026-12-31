// SPDX-License-Identifier: Apache-2.0
// Calls one tool from the source against a local store, with every pack on and customer data hidden:
// node dev/local-store/try.ts [commerce] <tool> '<json arguments>' [--customer-data] [--website=<code>]

import {
  BUILT_IN_PACKS,
  builtInRegistry,
  createBudget,
  DEFAULT_LIMITS,
  isSabError,
  outboundFetch,
  Secret,
  StoreSession,
  silentLogger,
  systemClock,
  type ToolContext,
  webCryptoRandom,
} from '../../packages/core/src/index.ts';
import { base, need } from './client.ts';

const words = process.argv.slice(2).filter((a) => a !== 'commerce' && !a.startsWith('--'));
const website = process.argv.find((a) => a.startsWith('--website='))?.slice(10);
const session = new StoreSession({
  connection: {
    name: 'local',
    url: base,
    platform: 'self-managed',
    customerData: process.argv.includes('--customer-data'),
    packs: BUILT_IN_PACKS.map((p) => p.id),
    credential: {
      kind: 'oauth',
      consumerKey: new Secret(need('LOCAL_CONSUMER_KEY')),
      consumerSecret: new Secret(need('LOCAL_CONSUMER_SECRET')),
      accessToken: new Secret(need('LOCAL_ACCESS_TOKEN')),
      accessTokenSecret: new Secret(need('LOCAL_ACCESS_TOKEN_SECRET')),
    },
    ...(website === undefined ? {} : { storeLimit: { websites: [website], storeViews: [] } }),
  },
  fetch: outboundFetch,
  loginHint: '',
});
const budget = createBudget(DEFAULT_LIMITS.callBudget);
const ctx: ToolContext = {
  requestId: '0123456789abcdef',
  clock: systemClock,
  random: webCryptoRandom,
  logger: silentLogger,
  budget,
  limits: DEFAULT_LIMITS,
  stores: { connections: [session.connection], defaultName: 'local', session: () => session },
  grantedTools: [],
};
const tool = builtInRegistry()
  .list()
  .find((t) => t.name === words[0]);
if (tool === undefined) throw new Error('There is no such tool.');
const started = Date.now();
try {
  const out = await tool.handler(tool.inputSchema.parse(JSON.parse(words[1] ?? '{}')), ctx);
  console.log(out.text);
} catch (error) {
  if (!isSabError(error)) throw error;
  console.log(error.code, error.message, error.hint ?? '', error.details ?? '');
}
console.log(`(${budget.used} requests, ${Date.now() - started} ms)`);
