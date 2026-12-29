// SPDX-License-Identifier: Apache-2.0
// pnpm smoke:docker: the container image over stdio, with no network, a read-only root and no capabilities.
//   pnpm smoke:docker                 builds docker/Dockerfile as storeadmin-bridge:smoke first
//   pnpm smoke:docker --image TAG     tests an image that already exists (bridge-release does this)
// Without Docker it says so and passes, except in CI, where a missing Docker is a failure.
import { execFileSync, spawnSync } from 'node:child_process';
import { ROOT } from './files.ts';
import { smoke } from './smoke.ts';

if (spawnSync('docker', ['info']).status !== 0) {
  console.error('smoke:docker: Docker is not available here.');
  process.exit(process.env['CI'] === 'true' ? 1 : 0);
}
const flag = process.argv.indexOf('--image');
const given = flag >= 0 ? process.argv[flag + 1] : undefined;
if (flag >= 0 && given === undefined) throw new Error('--image needs a tag');
const image = given ?? 'storeadmin-bridge:smoke';
if (given === undefined)
  execFileSync('docker', ['build', '-q', '-f', 'docker/Dockerfile', '-t', image, '.'], {
    cwd: ROOT,
    stdio: 'inherit',
  });

const user = execFileSync('docker', ['image', 'inspect', '--format', '{{.Config.User}}', image], {
  encoding: 'utf8',
}).trim();
if (user !== '65532:65532') throw new Error(`the image runs as "${user}", not as the nonroot user`);
await smoke('docker', [
  ...['run', '--rm', '-i', '--network', 'none', '--read-only', '--cap-drop', 'ALL'],
  ...['--security-opt', 'no-new-privileges', image],
]);
console.log(`smoke:docker: OK (${image})`);
