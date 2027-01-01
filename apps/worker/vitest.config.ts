// SPDX-License-Identifier: Apache-2.0
// Tests under workerd: the Worker's own tests, the storage contract suite on D1, and the HTTP app's suites, unchanged,
// on D1. Those build their app through `openSqliteStorage(':memory:')`, which this project aliases to a D1 shim that
// starts every harness on an empty database (test/d1-shim.ts).
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { buildSync } from 'esbuild';
import { defineProject } from 'vitest/config';
import { shopData, shopHandler } from '../../packages/core/test/harness/shop.ts';
import { entrySource } from '../../scripts/cf/code.ts';

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** A throwaway master key for this run only. */
const TEST_MASTER_KEY = `v1:${randomBytes(32).toString('base64url')}`;

// Two more isolates, for what must hold across them: the real entry, bundled, as two Workers on the same D1 database.
// Their store answers slowly, so that requests overlap.
const bundled = (entry: string, out: string): string => {
  const outfile = at(`./.wrangler/${out}/index.js`);
  buildSync({
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2023',
    conditions: ['source', 'workerd', 'worker', 'browser'],
    mainFields: ['module', 'main'],
    // As wrangler.deploy.jsonc has it when code extensions are compiled in.
    alias: { 'storeadmin-bridge/sdk': at('../../packages/core/src/extensions/code/sdk.ts') },
    logLevel: 'error',
  });
  return outfile;
};
const bundle = bundled(at('./src/index.ts'), 'test-bundle');
// A third isolate with a code extension, from the entry that `pnpm cf:setup --code-extensions` writes.
const codeDir = at('./.wrangler/test-code-entry');
const fixture = at('./test/fixtures/code-extension.ts');
mkdirSync(codeDir, { recursive: true });
writeFileSync(
  `${codeDir}/entry.ts`,
  entrySource(codeDir, [
    { ref: fixture, file: fixture, id: 'acme-bundled', version: '1.0.0', digest: 'unused' },
  ]),
);
const codeBundle = bundled(`${codeDir}/entry.ts`, 'test-code-bundle');
const answer = shopHandler(shopData());
const isolate = (name: string, path = bundle) => ({
  name,
  compatibilityDate: '2026-12-01',
  modules: [{ type: 'ESModule' as const, path }],
  d1Databases: { DB: '00000000-0000-0000-0000-000000000000' },
  bindings: {
    SAB_MASTER_KEY: TEST_MASTER_KEY,
    SAB_PUBLIC_URL: 'https://bridge.example.com',
    SAB_PLAN: 'paid',
    SAB_CONCURRENCY: '2',
  },
  outboundService: async (request: Request): Promise<Response> => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    const url = new URL(request.url);
    if (url.pathname === '/rest/V1/acme/tags')
      return new Response(JSON.stringify({ items: [{ id: 'blue' }], total_count: 1 }));
    const [status, body] = answer({
      url: request.url,
      method: request.method,
      path: url.pathname,
      query: url.searchParams,
      headers: new Headers(request.headers),
      body: undefined,
    }) ?? [404, { message: 'Request does not match any route.' }];
    return new Response(JSON.stringify(body), { status });
  },
});

export default defineProject({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: at('./wrangler.jsonc') },
      miniflare: {
        bindings: { SAB_MASTER_KEY: TEST_MASTER_KEY },
        serviceBindings: { ISOLATE_A: 'isolate-a', ISOLATE_B: 'isolate-b', ISOLATE_CODE: 'isolate-code' },
        workers: [isolate('isolate-a'), isolate('isolate-b'), isolate('isolate-code', codeBundle)],
      },
    }),
  ],
  resolve: {
    alias: {
      ...Object.fromEntries(
        ['core', 'storage', 'storage-d1', 'auth', 'admin-ui', 'http-app'].map((name) => [
          `@storeadmin-bridge/${name}`,
          at(`../../packages/${name}/src/index.ts`),
        ]),
      ),
      '@storeadmin-bridge/storage-sqlite': at('./test/d1-shim.ts'),
      'storeadmin-bridge/sdk': at('../../packages/core/src/extensions/code/sdk.ts'),
    },
  },
  test: {
    name: 'worker',
    dir: at('../..'),
    include: ['apps/worker/test/**/*.test.ts', 'packages/http-app/test/**/*.test.ts'],
    testTimeout: 60_000,
    env: { SAB_TEST_ALONE: 'true' },
  },
});
