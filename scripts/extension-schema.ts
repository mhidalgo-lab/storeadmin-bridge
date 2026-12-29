// SPDX-License-Identifier: Apache-2.0
// Writes the JSON Schema of extension manifests for editors; --check fails when it is out of date.
import { readFileSync, writeFileSync } from 'node:fs';
import { manifestJsonSchema } from '../packages/core/src/index.ts';

const file = new URL('../docs/reference/extension.schema.json', import.meta.url);
const text = `${JSON.stringify(manifestJsonSchema(), null, 2)}\n`;
if (!process.argv.includes('--check')) writeFileSync(file, text);
else if (readFileSync(file, 'utf8') !== text) {
  console.error('docs/reference/extension.schema.json is out of date: run node scripts/extension-schema.ts');
  process.exitCode = 1;
}
