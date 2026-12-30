// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

export default defineProject({
  // The sources, so that tests need no build.
  resolve: {
    alias: Object.fromEntries(
      ['core', 'storage', 'storage-sqlite', 'auth', 'admin-ui'].map((name) => [
        `@storeadmin-bridge/${name}`,
        fileURLToPath(new URL(`../packages/${name}/src/index.ts`, import.meta.url)),
      ]),
    ),
  },
  test: { name: 'scripts', include: ['test/**/*.test.ts'], testTimeout: 30_000 },
});
