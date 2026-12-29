// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge extension test <file or id> [tests file]`: runs the cases of a tests file, without a store.
import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { MAX_MANIFEST_CHARS, runFixtures } from '@storeadmin-bridge/core';
import type { ExtensionDeps } from './check.ts';
import { BUNDLED, bundledFile, readExtension } from './load.ts';

const USAGE = 'Usage: storeadmin-bridge extension test <file or id> [tests file]';

function readText(file: string): string | undefined {
  try {
    // A character takes at most four bytes.
    return statSync(file).size > MAX_MANIFEST_CHARS * 4 ? undefined : readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

export async function test(args: readonly string[], { io }: ExtensionDeps): Promise<number> {
  const [target, given] = args;
  if (target === undefined || args.length > 2) {
    io.err(USAGE);
    return 2;
  }
  const bundled = (BUNDLED as readonly string[]).includes(target);
  const manifest = bundled ? bundledFile(target) : target;
  const { extension, errors } = await readExtension(manifest);
  for (const e of errors) io.err(`error    ${e}`);
  if (extension === undefined) return 1;

  const file = given ?? join(dirname(manifest), 'tests.yaml');
  const text = readText(file);
  if (text === undefined) {
    // The package holds the manifests as <id>.yaml, without their tests.
    io.err(
      given === undefined && bundled && basename(manifest) !== 'extension.yaml'
        ? `The tests of ${target} are not in the installed package. They are in its repository, in extensions/${target}/tests.yaml.`
        : `The tests file cannot be read: ${file}`,
    );
    return 1;
  }

  const report = await runFixtures(extension, text);
  for (const e of report.errors) io.err(`error    ${e}`);
  if (report.errors.length > 0) return 1;
  for (const c of report.cases) {
    io.out(`${c.failures.length === 0 ? 'ok      ' : 'fail    '} ${c.name}`);
    for (const f of c.failures) io.out(`           ${f}`);
  }
  for (const w of report.warnings) io.out(`warning  ${w}`);
  const passed = report.cases.filter((c) => c.failures.length === 0).length;
  io.out(`\n${passed} of ${report.cases.length} cases passed.`);
  return passed === report.cases.length ? 0 : 1;
}
