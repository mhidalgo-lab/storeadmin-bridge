// SPDX-License-Identifier: Apache-2.0
// Tests under workerd: the Worker's own tests, the storage contract suite on D1, and the HTTP app's suites, unchanged,
// on D1. Those build their app through `openSqliteStorage(':memory:')`, which this project aliases to a D1 shim that
// starts every harness on an empty database (test/d1-shim.ts).
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { buildSync } from 'esbuild';
import { defineProject } from 'vitest/config';
import { shopData, shopHandler } from '../../packages/core/test/harness/shop.ts';

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** A throwaway master key for this run only. */
const TEST_MASTER_KEY = `v1:${randomBytes(32).toString('base64url')}`;

// Two more isolates, for what must hold across them: the real entry, bundled, as two Workers on the same D1 database.
// Their store answers slowly, so that requests overlap.
const bundle = at('./.wrangler/test-bundle/index.js');
buildSync({
  entryPoints: [at('./src/index.ts')],
  outfile: bundle,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2023',
  conditions: ['source', 'workerd', 'worker', 'browser'],
  mainFields: ['module', 'main'],
  logLevel: 'error',
});
const answer = shopHandler(shopData());
const isolate = (name: string) => ({
  name,
  compatibilityDate: '2026-12-01',
  modules: [{ type: 'ESModule' as const, path: bundle }],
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
        serviceBindings: { ISOLATE_A: 'isolate-a', ISOLATE_B: 'isolate-b' },
        workers: [isolate('isolate-a'), isolate('isolate-b')],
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
