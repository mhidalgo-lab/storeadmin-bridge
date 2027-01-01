// SPDX-License-Identifier: Apache-2.0
// Loads the code extensions that a deployment is to hold, in a process of its own (`--conditions=source`), and prints
// what each declares as one JSON line. Loading runs them: they are about to run in the Worker.
import { resolve } from 'node:path';
import { isCodePath } from '../../apps/cli/src/config.ts';
import { openCode } from '../../apps/cli/src/extension/code.ts';
import { checkCodeExtensions } from '../../packages/http-app/src/code.ts';
import type { CheckedCode } from './code.ts';

const [base = '.', ...refs] = process.argv.slice(2);
const loaded = [];

for (const ref of refs) {
  // A file is looked up from where the person typed it, a package from where the bundle is made.
  const opened = await openCode(isCodePath(ref) ? resolve(ref) : ref, base);
  let checked: CheckedCode =
    'kind' in opened
      ? { ref, problem: `cannot be loaded (${opened.kind}). ${opened.hint ?? opened.detail}` }
      : opened.extension === undefined
        ? { ref, problem: opened.errors.join('; ') }
        : {
            ref,
            id: opened.extension.declaration.id,
            version: opened.extension.declaration.version,
            digest: opened.extension.digest,
            file: opened.file,
          };
  // With those before it, as the Worker checks them at its start: ids and tool names, built-in packs included.
  if (!('kind' in opened) && opened.extension !== undefined) {
    loaded.push(opened.extension);
    try {
      checkCodeExtensions(loaded);
    } catch (error) {
      loaded.pop();
      checked = { ref, problem: `is refused. ${(error as Error).message}` };
    }
  }
  process.stdout.write(`${JSON.stringify(checked)}\n`);
}
process.exit(0);
