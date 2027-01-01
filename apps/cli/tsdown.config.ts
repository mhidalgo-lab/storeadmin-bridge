// SPDX-License-Identifier: Apache-2.0
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsdown';

/** Read as text, so that the build does not load the sources of the server. */
const BUNDLED = readdirSync(new URL('../../extensions/', import.meta.url));

const server = {
  entry: ['src/index.ts'],
  format: 'esm',
  platform: 'node',
  dts: false,
  clean: true,
  // Extensions that come with the package (src/extension/load.ts).
  copy: BUNDLED.map((id) => ({
    from: `../../extensions/${id}/extension.yaml`,
    to: 'dist/extensions',
    rename: `${id}.yaml`,
  })),
  // The workspace packages are private: bundle them from their sources. Third-party packages stay dependencies.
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
  deps: { alwaysBundle: [/^@storeadmin-bridge\//] },
  outputOptions: { inlineDynamicImports: true },
};

export default defineConfig([
  server,
  // `storeadmin-bridge/sdk`: what an extension imports, with types that need no other package (ADR-0024).
  {
    entry: ['src/sdk.ts'],
    format: 'esm',
    platform: 'neutral',
    fixedExtension: true,
    dts: true,
    clean: false,
  },
]);
