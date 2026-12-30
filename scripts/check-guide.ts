// SPDX-License-Identifier: Apache-2.0
// pnpm check:guide: runs the commands of docs/guide/self-hosting.md with the built CLI against an invented store. Every
// sh block after `<!-- check-guide -->` runs, in order, in one bash session in an empty folder. Fails when a command
// fails or a secret is printed. Run after `pnpm build`.
//
// A few things of the guide cannot be as they are here: `storeadmin-bridge serve` starts in the background and
// `# Stop the server` stops it; the address of the server and of the store become ports of this computer.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shopData, shopHandler } from '../packages/core/test/harness/shop.ts';
import { ROOT } from './files.ts';

const MARK = '<!-- check-guide -->';
const BIN = join(ROOT, 'apps/cli/dist/index.mjs');
const TIMEOUT_MS = 90_000;
const STORE_KEYS = {
  STAGING_CONSUMER_KEY: 'guide-consumer-key-0000000000001',
  STAGING_CONSUMER_SECRET: 'guide-consumer-secret-00000000002',
  STAGING_ACCESS_TOKEN: 'guide-access-token-0000000000003',
  STAGING_ACCESS_TOKEN_SECRET: 'guide-token-secret-0000000000004',
};

const listen = (server: Server): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });

function blocks(markdown: string): string[] {
  const out = markdown.split(MARK).slice(1);
  return out.map((part, n) => {
    const code = /^\s*```sh\n([\s\S]*?)\n```/.exec(part)?.[1];
    if (code === undefined) throw new Error(`mark ${n + 1} is not followed by a sh block`);
    return code;
  });
}

const PRELUDE = `set -euo pipefail
SERVER=
stop_server() { if [ -n "$SERVER" ]; then kill "$SERVER" 2>/dev/null || true; wait "$SERVER" || true; SERVER=; fi; }
start_server() {
  stop_server
  storeadmin-bridge serve 2>>server.log & SERVER=$!
  for _ in $(seq 100); do
    if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then return 0; fi
    kill -0 "$SERVER" 2>/dev/null || break
    sleep 0.1
  done
  echo 'serve did not start' >&2; return 1
}
trap stop_server EXIT
`;

async function main(): Promise<void> {
  if (!existsSync(BIN)) throw new Error('run pnpm build first');
  const found = blocks(readFileSync(join(ROOT, 'docs/guide/self-hosting.md'), 'utf8'));
  if (found.length < 12) throw new Error(`only ${found.length} blocks are marked`);

  const answer = shopHandler(shopData());
  const signedIn: boolean[] = [];
  const store = createServer(async (req, res) => {
    let sent = '';
    for await (const chunk of req) sent += chunk;
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    signedIn.push(req.headers.authorization?.includes(STORE_KEYS.STAGING_ACCESS_TOKEN) === true);
    const [status, body] =
      answer({
        url: u.href,
        method: req.method ?? 'GET',
        path: u.pathname,
        query: u.searchParams,
        headers: new Headers(),
        body: sent === '' ? undefined : JSON.parse(sent),
      }) ?? (u.pathname === '/rest/V1/modules' ? [200, ['Magento_Store']] : [404, { message: 'No route.' }]);
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  const storePort = await listen(store);
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));

  const dir = mkdtempSync(join(tmpdir(), 'sab-guide-'));
  try {
    mkdirSync(join(dir, 'bin'));
    writeFileSync(
      join(dir, 'bin/storeadmin-bridge'),
      `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`,
      {
        mode: 0o755,
      },
    );
    const code = found
      .map((b, n) => `echo '## block ${n + 1}' >&2\n${b}`)
      .join('\n')
      .replaceAll('https://staging.example.com', `http://127.0.0.1:${storePort}`)
      .replaceAll('https://bridge.example.com', `http://127.0.0.1:${port}`)
      .replaceAll('127.0.0.1:8787', `127.0.0.1:${port}`)
      .replaceAll(/^storeadmin-bridge serve$/gm, 'start_server')
      .replaceAll(/^# Stop the server$/gm, 'stop_server');
    const child = spawn('bash', ['-c', PRELUDE + code], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`,
        HOME: dir,
        PORT: String(port),
        SAB_LISTEN: `127.0.0.1:${port}`,
        SAB_TEST_MODE: 'true',
        ...STORE_KEYS,
      },
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    let said = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (d: Buffer) => {
        said += d.toString();
      });
    const status = await new Promise<number | null>((resolve) => child.on('close', resolve));
    clearTimeout(timer);
    const log = join(dir, 'server.log');
    const all = said + (existsSync(log) ? readFileSync(log, 'utf8') : '');
    const leaked =
      Object.values(STORE_KEYS).some((v) => all.includes(v)) ||
      /sab[ad]_[\w-]{43}|\bv\d+:[\w-]{43}/.test(all);
    // First, so that a failure never prints one.
    if (leaked) throw new Error('a key or token was printed');
    if (status !== 0) throw new Error(`the guide failed (${status}):\n${all}`);
    if (!signedIn.includes(true)) throw new Error('the store was never asked with the credential');
    console.log(`check:guide: OK (${found.length} blocks)`);
  } finally {
    store.closeAllConnections();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
