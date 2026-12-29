// SPDX-License-Identifier: Apache-2.0
// Parts of this repository were imported from another bridge server (ADR-0001). Refuses its names in anything that
// ships or runs; only docs/ may mention where the code came from.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, repoFiles } from './files.ts';

const LEFTOVER_RE = /mirakl|\bMB_[A-Z]|\bMbError\b|\bmb[dacors]_/i;
/** An ADR this repository does not have. */
const ADR_RE = /ADR-(\d{4}|GONE)/g;

export function leftovers(path: string, text: string, adrs: ReadonlySet<string>): string[] {
  const out: string[] = [];
  text.split('\n').forEach((line, i) => {
    if (!path.startsWith('docs/') && LEFTOVER_RE.test(line))
      out.push(`${path}:${i + 1}: name of the source project`);
    if (/inherited from/.test(line)) return;
    for (const m of line.matchAll(ADR_RE))
      if (!adrs.has(m[1] as string)) out.push(`${path}:${i + 1}: ${m[0]} does not exist here`);
  });
  return out;
}

function main(): number {
  const self = 'scripts/check-leftovers.ts';
  const files = repoFiles().filter((f) => f !== self && f !== 'scripts/test/leftovers.test.ts');
  const adrs = new Set(files.map((f) => /^docs\/adr\/(\d{4})-/.exec(f)?.[1]).filter((n) => n !== undefined));
  const found = files
    .filter((f) => !/pnpm-lock\.yaml$|package-lock\.json$/.test(f))
    .flatMap((f) => leftovers(f, readFileSync(join(ROOT, f), 'utf8'), adrs));
  for (const f of found) console.error(f);
  return found.length === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main();
