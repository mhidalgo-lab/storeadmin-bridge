// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

const src = (pkg: string) => fileURLToPath(new URL(`../${pkg}/src/index.ts`, import.meta.url));

export default defineProject({
  resolve: {
    alias: {
      '@storeadmin-bridge/core': src('core'),
      '@storeadmin-bridge/storage': src('storage'),
      '@storeadmin-bridge/admin-ui': src('admin-ui'),
      '@storeadmin-bridge/auth': src('auth'),
      '@storeadmin-bridge/storage-sqlite': src('storage-sqlite'),
    },
  },
  test: { name: 'http-app', testTimeout: 30_000 },
});
