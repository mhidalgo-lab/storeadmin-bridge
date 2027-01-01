// SPDX-License-Identifier: Apache-2.0
// Release helper; the release itself is the shared workflow of mhidalgo-lab/bridge-release.
//   sync-version [--check]  write (or check) the published version everywhere it is repeated
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');
const { version } = JSON.parse(read('apps/cli/package.json')) as { version: string };
/** The MCP Registry refuses longer descriptions (HTTP 422). */
const REGISTRY_DESCRIPTION_MAX = 100;

function expectedFiles(): Map<string, string> {
  const server = JSON.parse(read('server.json')) as {
    name: string;
    description: string;
    version: string;
    packages: Array<{ version: string }>;
  };
  if (server.name !== 'io.github.mhidalgo-lab/storeadmin-bridge')
    throw new Error('server.json has another name.');
  if (server.description.length > REGISTRY_DESCRIPTION_MAX)
    throw new Error(`server.json description is over ${REGISTRY_DESCRIPTION_MAX} characters.`);
  server.version = version;
  for (const p of server.packages) p.version = version;
  const plugin = 'plugins/storeadmin-bridge/';
  const manifest = `${plugin}.claude-plugin/plugin.json`;
  const launcher = `${plugin}launch.mjs`;
  const versionFile = 'packages/core/src/version.ts';
  return new Map([
    ['server.json', `${JSON.stringify(server, null, 2)}\n`],
    [manifest, read(manifest).replace(/"version": "[^"]*"/, `"version": "${version}"`)],
    [launcher, read(launcher).replace(/storeadmin-bridge@[^']*/, `storeadmin-bridge@${version}`)],
    [versionFile, read(versionFile).replace(/VERSION = '[^']*'/, `VERSION = '${version}'`)],
  ]);
}

const [command, flag] = process.argv.slice(2);
if (command !== 'sync-version') {
  console.error('Usage: node scripts/release.ts sync-version [--check]');
  process.exitCode = 2;
} else {
  const stale = [...expectedFiles()].filter(([path, content]) => read(path) !== content);
  if (flag === '--check') {
    if (stale.length > 0) {
      console.error(`Version ${version} is not synced in: ${stale.map(([p]) => p).join(', ')}.`);
      process.exitCode = 1;
    }
  } else for (const [path, content] of stale) writeFileSync(new URL(path, root), content);
}
