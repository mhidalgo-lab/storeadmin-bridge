// SPDX-License-Identifier: Apache-2.0
// Every extension in this repository is valid, and lives in a folder named after its id.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseManifest } from '../../packages/core/src/index.ts';
import { ROOT, repoFiles } from '../files.ts';

const files = repoFiles().filter((f) => /^extensions\/[^/]+\/extension\.yaml$/.test(f));

it('finds the extensions', () => expect(files.length).toBeGreaterThanOrEqual(3));

it.each(files)('%s', (file) => {
  const r = parseManifest(parse(readFileSync(join(ROOT, file), 'utf8')));
  expect(r.errors).toEqual([]);
  expect(r.manifest?.id).toBe(file.split('/')[1]);
});
