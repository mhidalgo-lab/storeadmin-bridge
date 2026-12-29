// SPDX-License-Identifier: Apache-2.0
// Packs the CLI, installs the tarball into a scratch directory and runs it: proves the published package works on
// its own (bundled core, declared dependencies, bin entry, NOTICE).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  for (const required of ['package/dist/index.mjs', 'package/NOTICE', 'package/LICENSE', ...bundled])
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
  console.log(`check-package: OK (storeadmin-bridge ${version})`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
