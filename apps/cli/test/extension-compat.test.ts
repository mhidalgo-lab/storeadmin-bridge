// SPDX-License-Identifier: Apache-2.0
// The promise to the authors of extensions (ADR-0033): what was valid stays valid, keeps its digest, its tool names and
// arguments, and does what its tests file says. The files of compat/ are never edited, and what is recorded of them is
// never written again: UPDATE_CONTRACT=1 only adds the files that have no record yet (run it with
// `--project cli contract.test extension-compat`).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type CodeExtension,
  codeDeclarationJsonSchema,
  codeExtensionPack,
  type Extension,
  extensionPack,
  manifestJsonSchema,
  type Pack,
  parseCodeExtension,
  parseExtension,
  readCodeDeclaration,
  readYaml,
  runFixtures,
} from '../../../packages/core/src/index.ts';
import { toolLines } from './contract-lines.ts';

const folder = new URL('./compat/', import.meta.url);
const recordFile = new URL('recorded.json', folder);
const HOW =
  'An extension that worked before does not any more, or installs of it would be paused. Read ADR-0033: this needs an\n' +
  'ADR and a changeset. The files of compat/ and their records are not edited to make this pass.';

interface Recorded {
  readonly digest: string;
  readonly tools: readonly string[];
}
const records = (): Record<string, Recorded> => {
  try {
    return JSON.parse(readFileSync(recordFile, 'utf8')) as Record<string, Recorded>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
};

const text = (name: string): string => readFileSync(new URL(name, folder), 'utf8');
const files = (dir: string, suffix: string): string[] =>
  readdirSync(new URL(`${dir}/`, folder))
    .filter((f) => f.endsWith(suffix) && !f.includes('.tests.'))
    .sort()
    .map((f) => `${dir}/${f}`);
const manifests = files('v1', '.yaml');
const modules = files('code-v1', '.ts');

async function manifest(name: string): Promise<Extension> {
  const { extension, errors } = await parseExtension(text(name));
  expect(errors, HOW).toEqual([]);
  return extension as Extension;
}
async function module(name: string): Promise<CodeExtension> {
  const loaded = (await import(new URL(name, folder).href)) as { default: unknown };
  const { extension, errors } = await parseCodeExtension(loaded.default);
  expect(errors, HOW).toEqual([]);
  return extension as CodeExtension;
}

function check(name: string, digest: string, pack: Pack): void {
  const now: Recorded = { digest, tools: toolLines('tool', pack.tools).sort() };
  const all = records();
  if (all[name] === undefined && process.env['UPDATE_CONTRACT'] === '1') {
    all[name] = now;
    const sorted = Object.fromEntries(Object.entries(all).sort(([a], [b]) => (a < b ? -1 : 1)));
    writeFileSync(recordFile, `${JSON.stringify(sorted, null, 2)}\n`);
  }
  expect(now, HOW).toEqual(records()[name]);
}

async function behaves(extension: Extension | CodeExtension, name: string): Promise<void> {
  const tests = name.replace(/\.(yaml|ts)$/, '.tests.yaml');
  // The module of every key is there for its declaration and its types.
  if (name.endsWith('every-key.ts')) return;
  const report = await runFixtures(extension, text(tests));
  expect(report.errors, HOW).toEqual([]);
  expect(
    report.cases.filter((c) => c.failures.length > 0),
    HOW,
  ).toEqual([]);
  expect(report.cases.length).toBeGreaterThan(0);
}

/** Every key, and every value of a fixed list, of a JSON Schema, with `*` for the names of a map. */
function possible(schema: unknown, path: string, out: Set<string>): Set<string> {
  const s = (schema ?? {}) as Record<string, unknown>;
  for (const key of ['anyOf', 'oneOf'])
    for (const branch of (s[key] ?? []) as unknown[]) possible(branch, path, out);
  for (const value of [
    ...((s['enum'] ?? []) as unknown[]),
    ...(s['const'] === undefined ? [] : [s['const']]),
  ])
    out.add(`${path}=${String(value)}`);
  for (const [name, child] of Object.entries((s['properties'] ?? {}) as object)) {
    out.add(`${path}.${name}`);
    possible(child, `${path}.${name}`, out);
  }
  if (typeof s['additionalProperties'] === 'object') possible(s['additionalProperties'], `${path}.*`, out);
  if (s['items'] !== undefined) possible(s['items'], `${path}[]`, out);
  return out;
}

/** The same paths, of what a manifest says. A branch of a union that has not the key adds nothing. */
function used(schema: unknown, value: unknown, path: string, out: Set<string>): Set<string> {
  const s = (schema ?? {}) as Record<string, unknown>;
  for (const key of ['anyOf', 'oneOf'])
    for (const branch of (s[key] ?? []) as unknown[]) used(branch, value, path, out);
  if (value === null || typeof value !== 'object') {
    out.add(`${path}=${String(value)}`);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) used(s['items'], item, `${path}[]`, out);
    return out;
  }
  const properties = (s['properties'] ?? {}) as Record<string, unknown>;
  for (const [name, child] of Object.entries(value)) {
    if (Object.hasOwn(properties, name)) {
      out.add(`${path}.${name}`);
      used(properties[name], child, `${path}.${name}`, out);
    } else if (typeof s['additionalProperties'] === 'object') {
      used(s['additionalProperties'], child, `${path}.*`, out);
    }
  }
  return out;
}

const unused = (schema: unknown, values: readonly unknown[]): string[] => {
  const seen = new Set<string>();
  for (const value of values) used(schema, value, '', seen);
  return [...possible(schema, '', new Set())].filter((p) => !seen.has(p)).sort();
};

describe('the frozen files', () => {
  // `contract.txt` lists them too, so a file and its record cannot go together unseen.
  it('are all there, each with its record', () => {
    expect(Object.keys(records()).sort(), HOW).toEqual([...manifests, ...modules].sort());
  });
});

describe('a manifest of storeadmin-bridge/v1', () => {
  it.each(manifests)('%s keeps its digest and its tools, and behaves', async (name) => {
    const extension = await manifest(name);
    check(name, extension.digest, extensionPack(extension));
    await behaves(extension, name);
  });

  it('has a frozen file that uses each key of the format', () => {
    const data = manifests.map((name) => (readYaml(text(name)) as { data: unknown }).data);
    expect(unused(manifestJsonSchema(), data), 'Add a new file to compat/v1 that uses these.').toEqual([]);
  });
});

describe('a code extension of storeadmin-bridge/code-v1', () => {
  it.each(modules)('%s keeps its digest and its tools, and behaves', async (name) => {
    const extension = await module(name);
    check(name, extension.digest, codeExtensionPack(extension));
    // What a team server recorded of it is still accepted.
    expect(await readCodeDeclaration(extension.text, extension.digest), HOW).toBeDefined();
    await behaves(extension, name);
  });

  it('has a frozen file that uses each key of the declaration', async () => {
    const data = await Promise.all(modules.map(async (name) => JSON.parse((await module(name)).text)));
    expect(unused(codeDeclarationJsonSchema(), data), 'Add a new file to compat/code-v1.').toEqual([]);
  });
});
