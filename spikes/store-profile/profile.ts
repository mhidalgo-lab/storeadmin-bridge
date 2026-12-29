// SPDX-License-Identifier: Apache-2.0
// Spike for ADR-0013, read-only: what a store says about itself. node profile.ts [commerce] writes results/ (gitignored)
// and, when both stores have been read, lists what Adobe Commerce adds.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { edition, get } from '../../dev/local-store/client.ts';

interface Profile {
  readonly version: string;
  readonly modules: string[];
  /** GET paths, without the login-free ones being marked. */
  readonly reads: string[];
}
const results = new URL('results/', import.meta.url);
mkdirSync(results, { recursive: true });

const [version, modules, schema] = [
  await get('/magento_version', 'none'),
  await get('/rest/V1/modules'),
  await get('/rest/all/schema?services=all'),
];
for (const [name, r] of Object.entries({ version, modules, schema }))
  console.log(`${name.padEnd(8)} ${r.status} ${r.ms} ms ${r.bytes} B`);
const paths = (schema.body as { paths: Record<string, object> }).paths;
const profile: Profile = {
  version: String(version.body),
  modules: (modules.body as string[]).toSorted(),
  reads: Object.keys(paths)
    .filter((p) => 'get' in (paths[p] as object))
    .sort(),
};
writeFileSync(new URL(`${edition}.json`, results), JSON.stringify(profile, null, 2));
console.log(
  `${profile.version}: ${profile.modules.length} modules, ${Object.keys(paths).length} paths, ${profile.reads.length} readable`,
);

const file = (name: string) => new URL(`${name}.json`, results);
if (existsSync(file('mageos')) && existsSync(file('commerce'))) {
  const load = (name: string) => JSON.parse(readFileSync(file(name), 'utf8')) as Profile;
  const [open, paid] = [load('mageos'), load('commerce')];
  const added = paid.reads.filter((p) => !open.reads.includes(p));
  const groups = Map.groupBy(added, (p) => p.split('/')[2] ?? p);
  console.log(`\nReadable only on Adobe Commerce: ${added.length}`);
  for (const [group, list] of [...groups].sort((a, b) => b[1].length - a[1].length))
    console.log(`  ${group} (${list.length}): ${list.join(' ')}`);
}
