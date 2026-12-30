// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Connection, StoreProfile } from '@storeadmin-bridge/core';
import { afterAll, expect, it } from 'vitest';
import { ProfileFile } from '../src/profile-file.ts';

const dir = mkdtempSync(join(tmpdir(), 'sab-profile-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('gives back what it kept, and ignores a file that is too large', async () => {
  const connection = { name: 'main', url: 'https://store.example.com' } as Connection;
  const profile: StoreProfile = { v: 1, checkedAt: 1, problems: {} };
  const files = new ProfileFile(dir);
  await expect(files.read(connection)).rejects.toThrow('ENOENT');
  await files.write(connection, profile);
  expect(await files.read(connection)).toEqual(profile);
  const [name] = readdirSync(dir);
  writeFileSync(join(dir, name as string), `"${'x'.repeat(8_388_608)}"`);
  expect(await files.read(connection)).toBeUndefined();
});
