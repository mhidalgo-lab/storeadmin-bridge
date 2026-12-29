// SPDX-License-Identifier: Apache-2.0
// pnpm eval:router [--update]: scores the router over the questions and compares with baseline.json. A drop below it
// fails; --update records a new one, in the same change that improves the descriptions.
import { readFileSync, writeFileSync } from 'node:fs';
import { corpus, route } from './router.ts';

interface Case {
  readonly q: string;
  readonly tool: string;
  /** Other first calls that are a legitimate step. */
  readonly also?: readonly string[];
}
interface Score {
  readonly top1: number;
  readonly top3: number;
}

const read = (name: string): unknown => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const { cases } = read('dataset.json') as { cases: Case[] };
const docs = corpus();
const known = new Set(docs.map((d) => d.name));
for (const c of cases)
  for (const t of [c.tool, ...(c.also ?? [])])
    if (!known.has(t)) throw new Error(`"${c.q}" names no tool: ${t}`);
for (const name of known)
  if (cases.filter((c) => c.tool === name).length < 2)
    throw new Error(`${name} needs at least two questions`);

let top1 = 0;
let top3 = 0;
for (const c of cases) {
  const ranked = route(c.q, docs);
  const good = [c.tool, ...(c.also ?? [])];
  if (good.includes(ranked[0] ?? '')) top1++;
  else console.log(`  miss: "${c.q}" -> ${ranked[0]} (want ${c.tool})`);
  if (ranked.slice(0, 3).some((t) => good.includes(t))) top3++;
}
const share = (n: number) => Math.round((n / cases.length) * 1000) / 1000;
const result: Score = { top1: share(top1), top3: share(top3) };
console.log(`router: top1 ${result.top1}, top3 ${result.top3} over ${cases.length} questions`);
if (process.argv.includes('--update'))
  writeFileSync(new URL('baseline.json', import.meta.url), `${JSON.stringify(result, null, 2)}\n`);
else {
  const baseline = read('baseline.json') as Score;
  if (result.top1 < baseline.top1 || result.top3 < baseline.top3) {
    console.error(`router: below the baseline (top1 ${baseline.top1}, top3 ${baseline.top3})`);
    process.exitCode = 1;
  }
}
