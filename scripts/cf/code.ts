// SPDX-License-Identifier: Apache-2.0
// `pnpm cf:setup --code-extensions` (ADR-0024): checks the extensions and writes the entry of the Worker that imports
// them, beside the deployment configuration. Neither file is in git.
import { execFile } from 'node:child_process';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { type Json, SetupError } from './config.ts';

export const CODE_ENTRY = 'code-extensions.generated.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** What checking one of them found. */
export type CheckedCode =
  | { readonly ref: string; readonly problem: string }
  | {
      readonly ref: string;
      readonly id: string;
      readonly version: string;
      readonly digest: string;
      readonly file: string;
    };
export type LoadableCode = Exclude<CheckedCode, { problem: string }>;

export type CheckCode = (workerDir: string, refs: readonly string[]) => Promise<CheckedCode[]>;

export const checkCode: CheckCode = async (workerDir, refs) => {
  const script = fileURLToPath(new URL('./check-code.ts', import.meta.url));
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--conditions=source', script, workerDir, ...refs],
      { timeout: 60_000 },
    );
    return stdout
      .split('\n')
      .filter((line) => line.startsWith('{"ref"'))
      .map((line) => JSON.parse(line) as CheckedCode);
  } catch {
    // The words of the error could hold anything of the environment.
    throw new SetupError(
      'The code extensions could not be loaded. "storeadmin-bridge extension check <file> --run-code" shows why.',
    );
  }
};

/** Refused before anything changes. */
export function loadable(checked: readonly CheckedCode[], refs: readonly string[]): LoadableCode[] {
  if (checked.length !== refs.length) throw new SetupError('Not every code extension could be checked.');
  const seen = new Set<string>();
  return checked.map((c) => {
    if ('problem' in c) throw new SetupError(`The code extension "${c.ref}" ${c.problem}`);
    if (seen.has(c.id)) throw new SetupError(`Two code extensions have the id "${c.id}".`);
    seen.add(c.id);
    return c;
  });
}

const specifier = (from: string, to: string): string => {
  const path = relative(from, to);
  // Another drive on Windows has no relative path.
  if (isAbsolute(path)) return path.split(sep).join('/');
  const slashed = path.split(sep).join('/');
  return slashed.startsWith('.') ? slashed : `./${slashed}`;
};

/** A file is imported by its path; a package by its name, so that the bundler picks what suits the Worker. */
export function entrySource(workerDir: string, extensions: readonly LoadableCode[]): string {
  const from = resolve(workerDir);
  const isFile = (ref: string) => isAbsolute(ref) || /^\.{1,2}[\\/]|\.(?:m?[jt]s)$/.test(ref);
  const imports = extensions.map(
    (e, i) =>
      `import * as extension${i} from ${JSON.stringify(isFile(e.ref) ? specifier(from, e.file) : e.ref)};`,
  );
  const list = extensions.map((e, i) => `  { name: ${JSON.stringify(e.id)}, module: extension${i} },`);
  return [
    '// SPDX-License-Identifier: Apache-2.0',
    '// Written by pnpm cf:setup --code-extensions, and written again by the next run. Not in git.',
    ...imports,
    `import { createWorker } from ${JSON.stringify(specifier(from, resolve(ROOT, 'apps/worker/src/index.ts')))};`,
    '',
    'export default createWorker([',
    ...list,
    ']);',
    '',
  ].join('\n');
}

/** The configuration that bundles the entry. The SDK is not a package of the repository, so it gets its place. */
export const withCode = (config: Json, workerDir: string): Json => ({
  ...config,
  main: CODE_ENTRY,
  alias: {
    'storeadmin-bridge/sdk': specifier(
      resolve(workerDir),
      resolve(ROOT, 'packages/core/src/extensions/code/sdk.ts'),
    ),
  },
});
