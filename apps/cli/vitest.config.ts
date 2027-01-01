// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

export default defineProject({
  resolve: {
    alias: {
      // Before the package itself, which would also match it.
      '@storeadmin-bridge/admin-ui/snippets': fileURLToPath(
        new URL('../../packages/admin-ui/src/snippets.ts', import.meta.url),
      ),
      ...Object.fromEntries(
        ['core', 'storage', 'storage-sqlite', 'auth', 'admin-ui', 'http-app'].map((name) => [
          `@storeadmin-bridge/${name}`,
          fileURLToPath(new URL(`../../packages/${name}/src/index.ts`, import.meta.url)),
        ]),
      ),
    },
  },
  test: { name: 'cli', testTimeout: 30_000 },
});
