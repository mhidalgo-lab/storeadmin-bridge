// SPDX-License-Identifier: Apache-2.0
// Calls every operation of the three extensions on the local Mage-OS store (P0-06). Prints statuses, row counts and
// field names only: node spikes/extension-format/live.ts
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { call, get } from '../../dev/local-store/client.ts';
import { parseManifest } from '../../packages/core/src/index.ts';

const SAMPLE: Record<string, string> = {
  rmaId: '1',
  id: '1',
  type: 'search',
  term: 'care',
  store_id: '0',
  page: '1',
  limit: '5',
};
// biome-ignore lint/suspicious/noExplicitAny: answers have no known type here.
const at = (o: any, path: string): any => path.split('.').reduce((a, k) => a?.[k], o);

const returns = await get('/rest/V1/rma/search?searchCriteria[pageSize]=1');
SAMPLE['incrementId'] = at(returns.body, 'items.0.increment_id') ?? '';

for (const id of ['mage-os-rma', 'cronjob-manager', 'magefan-blog']) {
  const { manifest, errors } = parseManifest(
    parse(readFileSync(new URL(`../../extensions/${id}/extension.yaml`, import.meta.url), 'utf8')),
  );
  if (manifest === undefined) throw new Error(`${id}: ${errors.join('; ')}`);
  const shown = new Map<string, string[]>();
  for (const t of Object.values(manifest.tools)) shown.set(t.operation, t.fields);
  for (const l of Object.values(manifest.lookups ?? {})) shown.set(l.operation, [l.key, l.label]);
  for (const [name, op] of Object.entries(manifest.operations)) {
    const search = 'rest' in op ? Object.entries(op.search ?? {}) : [];
    const path =
      'rest' in op
        ? `/rest${op.rest.slice(4).replace(/\{(\w+)\}/g, (_, k: string) => encodeURIComponent(SAMPLE[k] ?? ''))}`
        : '/graphql';
    const r =
      'rest' in op
        ? await get(op.search === undefined ? path : `${path}?searchCriteria[pageSize]=5`)
        : await call('POST', path, 'none', { query: op.graphql, variables: { store: 1 } });
    const body = op.answer?.format === 'json-string' ? JSON.parse(String(r.body)) : r.body;
    const found = op.answer?.rows
      ? at(body, op.answer.rows)
      : search.length || at(body, 'items')
        ? at(body, 'items')
        : [body];
    const rows: unknown[] = Object.values(found ?? {});
    const absent = (shown.get(name) ?? []).filter((f) => rows.every((x) => at(x, f) === undefined));
    console.log(
      `${r.status} ${id}/${name}: ${rows.length} row(s), never seen: ${absent.join(', ') || 'none'}`,
    );
    const refused = await Promise.all(
      search.map(async ([field, conditions]) => {
        const f = 'searchCriteria[filterGroups][0][filters][0]';
        const value = conditions.includes('gteq') ? '2026-12-01 00:00:00' : '1';
        const s = await get(
          `${path}?searchCriteria[pageSize]=1&${f}[field]=${field}&${f}[value]=${value}&${f}[conditionType]=${conditions[0]}`,
        );
        return s.status === 200 ? [] : [`${field} ${s.status}`];
      }),
    );
    if (refused.flat().length > 0) console.log(`    search refused: ${refused.flat().join(', ')}`);
  }
}
