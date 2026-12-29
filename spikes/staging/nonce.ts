// SPDX-License-Identifier: Apache-2.0
// How often a new signature is refused as a used nonce: node spikes/staging/nonce.ts
import { type Answer, any, get, page, sent, show } from './client.ts';

const used = (r: Answer): boolean => String(any(r)?.message ?? '').startsWith('The nonce is already');
const trail = (r: Answer): string => `x-cache: ${r.headers.get('x-cache') ?? '-'}`;
for (const [what, path, query, times] of [
  ['modules', '/rest/V1/modules', page(1), 15],
  ['orders count', '/rest/V1/orders', [...page(1), ['fields', 'total_count']], 15],
  ['schema, one service', '/rest/all/schema', [['services', 'storeStoreRepositoryV1']], 3],
] as Array<[string, string, Array<[string, string]>, number]>) {
  const seen = new Map<string, number>();
  let recovered = 0;
  let failed = 0;
  for (let i = 0; i < times; i++) {
    const r = await get(path, query);
    const key = `${r.status}${used(r) ? ' used nonce' : ''} (${trail(r)})`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (!used(r)) continue;
    failed++;
    show(`${what}, refused`, r);
    if ((await get(path, query)).status === 200) recovered++;
  }
  console.log(what, Object.fromEntries(seen), `refused ${failed}, the next try worked ${recovered}`);
}
console.log(`${sent} requests sent`);
