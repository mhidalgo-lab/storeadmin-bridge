// SPDX-License-Identifier: Apache-2.0
// Spike P0-05, read-only. Drafts manifests for the three modules from the local store's schema, compares the returns
// draft with the hand-written manifest, and runs the hand-written operations. Drafts go to results/ (gitignored).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { get } from '../../dev/local-store/client.ts';
import { draft, type Manifest, type Schema } from './draft.ts';

const results = new URL('results/', import.meta.url);
mkdirSync(results, { recursive: true });
const schema = (await get('/rest/all/schema?services=all')).body as Schema;

let returns: Manifest | undefined;
for (const [id, module, prefix] of [
  ['mage-os-rma', 'MageOS_RMA', '/V1/rma'],
  ['cronjob-manager', 'EthanYehuda_CronjobManager', '/V1/cronmanager'],
  ['magefan-blog', 'Magefan_Blog', '/V1/blog'],
] as const) {
  const m = draft(schema, id, module, prefix);
  if (id === 'mage-os-rma') returns = m;
  writeFileSync(new URL(`${id}.yaml`, results), stringify(m));
  const tools = Object.values(m.tools);
  const empty = tools.filter((t) => t.fields.length === 0).length;
  console.log(`${id}: ${tools.length} read operations, ${empty} without known fields`);
}

const hand = parse(
  readFileSync(new URL('../../extensions/mage-os-rma/extension.yaml', import.meta.url), 'utf8'),
) as Manifest;
const same = (a: unknown, b: unknown) => (JSON.stringify(a) === JSON.stringify(b) ? 'same' : 'DIFFERENT');
console.log('\nHand-written against drafted:');
for (const [name, tool] of Object.entries(hand.tools)) {
  const rest = hand.operations[tool.operation]?.rest;
  const twin = Object.values(returns?.tools ?? {}).find(
    (t) => returns?.operations[t.operation]?.rest === rest,
  );
  if (twin === undefined) {
    console.log(`  ${name}: ${rest} is not in the draft`);
    continue;
  }
  const missing = tool.fields.filter((f) => !twin.fields.includes(f));
  const extra = twin.fields.filter((f) => !tool.fields.includes(f));
  console.log(
    `  ${name}: fields missing [${missing}] extra [${extra}]; personal data ${same(tool.personalData, twin.personalData)}; store scope ${same(tool.storeScope, twin.storeScope)}`,
  );
}

console.log('\nRunning the hand-written operations:');
type Row = Record<string, unknown>;
const fetchOp = async (op: string, path: Record<string, string> = {}, query = '') => {
  const rest = hand.operations[op]?.rest ?? '';
  const url = rest
    .replace(/^GET /, '/rest')
    .replace(/\{(\w+)\}/g, (_m, k: string) => encodeURIComponent(path[k] ?? ''));
  return get(url + query);
};
const page = '?searchCriteria[pageSize]=5&searchCriteria[currentPage]=1';
const first = ((await fetchOp('search_returns', {}, page)).body as { items: Row[] }).items[0];
if (first === undefined) throw new Error('No return in the store: run dev/local-store/seed.ts');
const args = { incrementId: String(first['increment_id']), rmaId: String(first['entity_id']) };
for (const [name, tool] of Object.entries(hand.tools)) {
  const r = await fetchOp(
    tool.operation,
    args,
    hand.operations[tool.operation]?.search === undefined ? '' : page,
  );
  const body = r.body as Row & { items?: Row[] };
  const row = body.items?.[0] ?? body;
  const absent = tool.fields.filter((f) => !(f in row));
  console.log(`  ${name}: ${r.status}, fields absent from the answer [${absent}]`);
}

console.log('\nSearch filters (the matching value must find the return, a wrong one must not):');
for (const [field, conditions] of Object.entries(
  hand.operations['search_returns']?.search as Record<string, string[]>,
)) {
  const value = first[field];
  if (value === undefined || value === null) {
    console.log(`  ${field}: no value to test with`);
    continue;
  }
  const f = 'searchCriteria[filterGroups][0][filters][0]';
  const count = async (v: string, c: string) => {
    const q = `${page}&${f}[field]=${field}&${f}[value]=${encodeURIComponent(v)}&${f}[conditionType]=${c}`;
    const r = await fetchOp('search_returns', {}, q);
    return r.status === 200 ? (r.body as { total_count: number }).total_count : `HTTP ${r.status}`;
  };
  const wrong = (c: string) => (/_at$/.test(field) ? (c === 'gteq' ? '2099-01-01' : '2000-01-01') : '987654');
  const seen = [];
  for (const c of conditions) seen.push(`${c} ${await count(String(value), c)}/${await count(wrong(c), c)}`);
  console.log(`  ${field}: ${seen.join(', ')}`);
}
