// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

export default defineProject({
  resolve: {
    alias: {
      '@storeadmin-bridge/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
      '@storeadmin-bridge/storage': fileURLToPath(new URL('../storage/src/index.ts', import.meta.url)),
    },
  },
  test: { name: 'auth', testTimeout: 20_000 },
});
