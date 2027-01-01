// SPDX-License-Identifier: Apache-2.0
// Loads the code extensions that a deployment is to hold, in a process of its own (`--conditions=source`), and prints
// what each declares as one JSON line. Loading runs them: they are about to run in the Worker.
import { resolve } from 'node:path';
import { isCodePath } from '../../apps/cli/src/config.ts';
import { openCode } from '../../apps/cli/src/extension/code.ts';
import type { CheckedCode } from './code.ts';

const [base = '.', ...refs] = process.argv.slice(2);

for (const ref of refs) {
  // A file is looked up from where the person typed it, a package from where the bundle is made.
  const opened = await openCode(isCodePath(ref) ? resolve(ref) : ref, base);
  const checked: CheckedCode =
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
  process.stdout.write(`${JSON.stringify(checked)}\n`);
}
process.exit(0);
