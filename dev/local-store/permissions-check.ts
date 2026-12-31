// SPDX-License-Identifier: Apache-2.0
// Is what the guide says about permissions true? For each pack a throwaway integration with only the permissions that
// `doctor` names for it, then the built server with that pack: every tool must be offered and work. Run after
// `pnpm build` and the seeds: node dev/local-store/permissions-check.ts [commerce] [--pack=<id>] [--show]
// Writes only that integration, into the local container, and deletes it at the end.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { BUILT_IN_PACKS } from '../../packages/core/src/index.ts';
import { ACCESS } from '../../packages/core/src/tools/access.ts';
import { CALLS } from './calls.ts';
import { base, edition } from './client.ts';

const CONTAINER = edition === 'commerce' ? 'storeadmin-commerce-php-1' : 'storeadmin-local-php-1';
const SCRIPT = readFileSync(new URL('container/permissions.php', import.meta.url));
const php = (...args: string[]): string =>
  execFileSync('docker', ['exec', '-i', CONTAINER, 'php', '/dev/stdin', ...args], {
    input: SCRIPT,
    encoding: 'utf8',
  });
/** The other reports read what these packs read. */
const ALSO: Readonly<Record<string, readonly string[]>> = { reports: ['catalog', 'orders'] };
const ALL = BUILT_IN_PACKS.map((p) => p.id)
  .filter((id) => id !== 'core')
  .join(',');
const only = process.argv.find((a) => a.startsWith('--pack='))?.slice(7);
/** Said by a tool when a part of its answer was refused. */
const PARTLY = /SAB_UPSTREAM_\w+|SAB_NOT_SUPPORTED/;

let wrong = 0;
const say = (good: boolean, what: string) => {
  if (!good) wrong++;
  console.log(`${good ? 'ok   ' : 'WRONG'} ${edition} ${what}`);
};
try {
  for (const pack of BUILT_IN_PACKS) {
    if (only !== undefined && pack.id !== only) continue;
    const packs = ['core', pack.id, ...(ALSO[pack.id] ?? [])];
    const wanted = [
      ...new Set(
        ACCESS.filter((a) => packs.includes(a.pack) || pack.tools.some((t) => a.tools.includes(t.name))).map(
          (a) => a.permission,
        ),
      ),
    ];
    const made = JSON.parse(php(JSON.stringify(wanted))) as {
      unknown: string[];
      env: Record<string, string>;
    };
    if (made.unknown.length > 0)
      console.log(`      ${edition} ${pack.id}: not in this store: ${made.unknown.join('; ')}`);
    const state = mkdtempSync(join(tmpdir(), 'sab-permissions-'));
    const client = new Client({ name: 'check', version: '0.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL('../../apps/cli/dist/index.mjs', import.meta.url))],
        stderr: 'ignore',
        env: {
          ...made.env,
          SAB_URL: base,
          XDG_STATE_HOME: state,
          SAB_PACKS: pack.id === 'core' ? ALL : pack.id,
        },
      }),
    );
    await client.callTool({ name: 'whoami', arguments: { refresh: true } });
    const offered = new Set((await client.listTools()).tools.map((t) => t.name));
    // The other way round: without the permissions of the others, nothing of theirs is offered.
    const more = [...offered].filter((n) => pack.id === 'core' && !pack.tools.some((t) => t.name === n));
    if (pack.id === 'core')
      say(
        more.length === 0,
        `core: nothing else is offered${more.length === 0 ? '' : `, but ${more.join(', ')}`}`,
      );
    for (const [name, args, expected] of CALLS) {
      if (!pack.tools.some((t) => t.name === name)) continue;
      const what = `${pack.id}: ${name} ${JSON.stringify(args)}`;
      if (!offered.has(name)) {
        say(false, `${what}: not offered`);
        continue;
      }
      const r = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      const text = r.content[0]?.text ?? '';
      const got = r.isError === true ? (/SAB_\w+/.exec(text)?.[0] ?? 'error') : 'ok';
      const part = got === 'ok' ? PARTLY.exec(text)?.[0] : undefined;
      say(got === expected, `${what}: ${got}${part === undefined ? '' : `, a part is missing (${part})`}`);
      if (process.argv.includes('--show') && (got !== expected || part !== undefined)) console.log(text);
    }
    await client.close();
    rmSync(state, { recursive: true, force: true });
  }
} finally {
  php();
}
process.exitCode = wrong === 0 ? 0 : 1;
