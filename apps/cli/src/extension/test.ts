// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge extension test <file or id> [tests file]`: runs the cases of a tests file, without a store.
import { basename, dirname, join } from 'node:path';
import { type CodeExtension, type Extension, forTerminal, runFixtures } from '@storeadmin-bridge/core';
import type { ExtensionDeps } from './check.ts';
import { BUNDLED, bundledFile, readExtension, readText } from './load.ts';
import { openTarget } from './target.ts';

const USAGE =
  'Usage: storeadmin-bridge extension test <file or id> [tests file]\n' +
  '       storeadmin-bridge extension test <module or package> [tests file] --run-code';

export async function test(args: readonly string[], { io }: ExtensionDeps, runCode = false): Promise<number> {
  const [target, given] = args;
  if (target === undefined || args.length > 2) {
    io.err(USAGE);
    return 2;
  }
  const opened = await openTarget(target, runCode);
  if (opened !== undefined) {
    for (const e of opened.errors) io.err(forTerminal(`error    ${e}`));
    if (opened.extension === undefined) return 1;
    return run(opened.extension, given ?? join(dirname(opened.file), 'tests.yaml'), io);
  }
  const bundled = (BUNDLED as readonly string[]).includes(target);
  const manifest = bundled ? bundledFile(target) : target;
  const { extension, errors } = await readExtension(manifest);
  for (const e of errors) io.err(`error    ${e}`);
  if (extension === undefined) return 1;
  // The package holds the manifests as <id>.yaml, without their tests.
  const missing =
    given === undefined && bundled && basename(manifest) !== 'extension.yaml'
      ? `The tests of ${target} are not in the installed package. They are in its repository, in extensions/${target}/tests.yaml.`
      : undefined;
  return run(extension, given ?? join(dirname(manifest), 'tests.yaml'), io, missing);
}

async function run(
  extension: Extension | CodeExtension,
  file: string,
  io: ExtensionDeps['io'],
  missing?: string,
): Promise<number> {
  const read = readText(file);
  if ('problem' in read) {
    io.err(missing ?? `The tests file ${file}: ${read.problem}.`);
    return 1;
  }
  const report = await runFixtures(extension, read.text);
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
