// SPDX-License-Identifier: Apache-2.0
// Packs the CLI, installs the tarball into a scratch directory and runs it: proves the published package works on
// its own (bundled core, declared dependencies, bin entry, NOTICE, and the SDK of code extensions).
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from './files.ts';

const work = mkdtempSync(join(tmpdir(), 'sab-package-'));
try {
  execFileSync('pnpm', ['pack', '--pack-destination', work], {
    cwd: join(ROOT, 'apps', 'cli'),
    stdio: 'inherit',
  });
  const tarball = readdirSync(work).find((f) => f.endsWith('.tgz'));
  if (!tarball) throw new Error('pnpm pack produced no tarball');
  const listing = execFileSync('tar', ['-tzf', join(work, tarball)], { encoding: 'utf8' });
  const bundled = readdirSync(join(ROOT, 'extensions')).map((id) => `package/dist/extensions/${id}.yaml`);
  const built = ['index.mjs', 'sdk.mjs', 'sdk.d.mts'].map((file) => `package/dist/${file}`);
  for (const required of [...built, 'package/NOTICE', 'package/LICENSE', ...bundled])
    if (!listing.includes(required)) throw new Error(`tarball is missing ${required}`);
  if (/package\/src\//.test(listing)) throw new Error('tarball contains sources');
  const app = join(work, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), '{"name":"sab-check","private":true}');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', join(work, tarball)], {
    cwd: app,
    stdio: 'inherit',
  });
  const bin = join(app, 'node_modules', '.bin', 'storeadmin-bridge');
  const version = execFileSync(bin, ['version'], { encoding: 'utf8' }).trim();
  if (!execFileSync(bin, ['help'], { encoding: 'utf8' }).includes('not affiliated with Adobe'))
    throw new Error('help text lost the disclaimer');
  for (const id of readdirSync(join(ROOT, 'extensions')))
    if (!execFileSync(bin, ['extension', 'check', id], { encoding: 'utf8' }).includes('sha256:'))
      throw new Error(`the extension ${id} cannot be read from the package`);
  // A code extension of somebody who has only the package: its types, and its cases.
  const example = join(ROOT, 'examples', 'out-of-stock');
  cpSync(example, app, { recursive: true });
  writeFileSync(
    join(app, 'wrong.ts'),
    `import { defineExtension } from 'storeadmin-bridge/sdk';
export default defineExtension({
  apiVersion: 'storeadmin-bridge/code-v1',
  id: 'wrong',
  version: '1.0.0',
  title: 'Wrong on purpose (unofficial)',
  operations: { things: { rest: 'GET /V1/things' } },
  tools: {
    list_things: {
      title: 'List',
      description: 'Each marked line must not type check.',
      input: {
        page: { type: 'integer' },
        // @ts-expect-error: a misspelled bound
        text: { type: 'string', maxLenght: 5 },
      },
      maxRequests: 1,
      storeScope: 'global',
      async run(input, store) {
        // @ts-expect-error: no such operation
        await store.read('others');
        // @ts-expect-error: page is a number
        const text: string = input.page;
        return { summary: text };
      },
    },
  },
});
`,
  );
  const compilerOptions = { module: 'nodenext', target: 'es2023', strict: true, noEmit: true, types: [] };
  writeFileSync(
    join(app, 'tsconfig.json'),
    JSON.stringify({ compilerOptions, files: ['extension.ts', 'wrong.ts'] }),
  );
  writeFileSync(join(app, 'package.json'), '{"name":"sab-check","private":true,"type":"module"}');
  execFileSync(join(ROOT, 'node_modules', '.bin', 'tsc'), ['-p', app], { stdio: 'inherit' });
  // Also from a folder with no node_modules: the server gives the module its own SDK.
  const bare = join(work, 'bare');
  cpSync(example, bare, { recursive: true });
  for (const folder of [app, bare])
    execFileSync(bin, ['extension', 'test', join(folder, 'extension.ts'), '--run-code'], {
      stdio: 'inherit',
    });
  // What `npm init -y` writes: Node reads a .ts file there as CommonJS, and says what to do. A .mts file loads.
  const commonjs = join(work, 'commonjs');
  cpSync(example, commonjs, { recursive: true });
  writeFileSync(join(commonjs, 'package.json'), '{"name":"sab-commonjs","type":"commonjs"}');
  cpSync(join(commonjs, 'extension.ts'), join(commonjs, 'extension.mts'));
  const refused = spawnSync(bin, ['extension', 'test', join(commonjs, 'extension.ts'), '--run-code'], {
    encoding: 'utf8',
  });
  if (refused.status === 0 || !refused.stderr.includes('name it .mts'))
    throw new Error('a CommonJS folder gives no clear message');
  execFileSync(bin, ['extension', 'test', join(commonjs, 'extension.mts'), '--run-code'], {
    stdio: 'inherit',
  });
  console.log(`check-package: OK (storeadmin-bridge ${version})`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
