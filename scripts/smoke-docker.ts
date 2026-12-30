// SPDX-License-Identifier: Apache-2.0
// pnpm smoke:docker: the container image over stdio with no network, and as the team server on a volume. Both with a
// read-only root and no capabilities.
//   pnpm smoke:docker                 builds docker/Dockerfile as storeadmin-bridge:smoke first
//   pnpm smoke:docker --image TAG     tests an image that already exists (bridge-release does this)
// Without Docker it says so and passes, except in CI, where a missing Docker is a failure.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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
const LOCKED = ['--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
await smoke('docker', ['run', '--rm', '-i', '--network', 'none', ...LOCKED, image]);

const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const key = () => `v1:${randomBytes(32).toString('base64url')}`;

/** `serve` as the guide runs it: a new volume, then again on what the first run left, then with a wrong key. */
async function smokeServe(): Promise<void> {
  const name = `storeadmin-bridge-smoke-${process.pid}`;
  const start = (masterKey: string): void => {
    // Through the environment of this process, so that the key is in no argument.
    process.env['SAB_MASTER_KEY'] = masterKey;
    docker(
      ...['run', '-d', '--name', name, ...LOCKED, '-v', `${name}:/data`, '-p', '127.0.0.1::8787'],
      ...['-e', 'SAB_MASTER_KEY', '-e', 'SAB_DATABASE=/data/bridge.db', '-e', 'SAB_LISTEN=0.0.0.0:8787'],
      ...['-e', 'SAB_PUBLIC_URL=http://localhost:8787', image, 'serve'],
    );
  };
  const logs = () => spawnSync('docker', ['logs', name], { encoding: 'utf8' }).stderr;
  try {
    const right = key();
    for (const run of ['on a new volume', 'on the same volume']) {
      start(right);
      const base = `http://${docker('port', name, '8787/tcp').split('\n')[0]}`;
      let up = false;
      for (let i = 0; i < 50 && !up; i++) {
        up = await fetch(`${base}/healthz`).then(
          (r) => r.ok,
          () => false,
        );
        if (!up) await new Promise((r) => setTimeout(r, 200));
      }
      if (!up) throw new Error(`serve does not answer ${run}: ${logs()}`);
      docker('stop', '-t', '15', name);
      const code = docker('inspect', '--format', '{{.State.ExitCode}}', name);
      if (code !== '0') throw new Error(`serve ended with ${code} ${run}: ${logs()}`);
      docker('rm', name);
    }
    start('v1:too-short');
    if (docker('wait', name) !== '2') throw new Error(`serve started with a wrong key: ${logs()}`);
  } finally {
    spawnSync('docker', ['rm', '-f', name]);
    spawnSync('docker', ['volume', 'rm', '-f', name]);
  }
}
await smokeServe();
console.log(`smoke:docker: OK (${image})`);
