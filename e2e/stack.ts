// SPDX-License-Identifier: Apache-2.0
// What the browser suite runs against: the BUILT CLI (`serve`) with a temporary database and a throwaway key, a fake
// identity provider and a fake store, all on loopback. Nothing is built here: run `pnpm build` first.
//   pnpm e2e              both projects (JavaScript on and off), each against its own stack, at the same time
//   pnpm e2e --serve      only a stack, until interrupted; prints its addresses
// Other arguments go to `playwright test`.
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET } from '../packages/auth/test/harness/fake-idp.ts';
import { serveFakeApp } from './fake-app-server.ts';
import { serveFakeIdp } from './fake-idp-server.ts';
import { serveFakeStore } from './fake-store-server.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = join(ROOT, 'apps/cli/dist/index.mjs');

if (!existsSync(BIN)) {
  console.error('e2e: apps/cli/dist/index.mjs is missing. Run pnpm build first.');
  process.exit(1);
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Only what this process made: its folders and its children. Run on any way out. */
const folders = new Set<string>();
const children = new Set<ChildProcess>();
process.on('exit', () => {
  for (const child of children) child.kill('SIGKILL');
  for (const dir of folders) rmSync(dir, { recursive: true, force: true });
});
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
] as const)
  process.on(signal, () => process.exit(code));

function track(child: ChildProcess): ChildProcess {
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

interface Stack {
  readonly env: Record<string, string>;
  stop(): Promise<void>;
}

async function startStack(): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'sab-e2e-'));
  folders.add(dir);
  const closers: Array<() => Promise<unknown>> = [];
  const stop = async (): Promise<void> => {
    for (const close of closers.reverse()) await close();
    rmSync(dir, { recursive: true, force: true });
    folders.delete(dir);
  };
  try {
    const store = await serveFakeStore();
    closers.push(store.close);
    const idp = await serveFakeIdp();
    closers.push(idp.close);
    const app = await serveFakeApp();
    closers.push(app.close);
    const port = await freePort();
    const publicUrl = `http://127.0.0.1:${port}`;
    // Every place a user's configuration or data could be is this folder, and no SAB_* of the caller gets through.
    const home = Object.fromEntries(
      [
        'HOME',
        'USERPROFILE',
        'APPDATA',
        'LOCALAPPDATA',
        'XDG_CONFIG_HOME',
        'XDG_DATA_HOME',
        'XDG_STATE_HOME',
        'XDG_CACHE_HOME',
      ].map((name) => [name, dir]),
    );
    const base = { PATH: process.env['PATH'] ?? '', ...home };
    const run = async (args: string[], env: Record<string, string>): Promise<string> =>
      (await promisify(execFile)(process.execPath, [BIN, ...args], { env, cwd: dir })).stdout.trim();
    const env = {
      ...base,
      SAB_MASTER_KEY: await run(['admin', 'key', 'generate'], base),
      SAB_DATABASE: join(dir, 'bridge.db'),
      SAB_PUBLIC_URL: publicUrl,
      SAB_LISTEN: `127.0.0.1:${port}`,
      SAB_TEST_MODE: 'true',
      SAB_OIDC_ISSUER: idp.issuer,
      SAB_OIDC_CLIENT_ID: FAKE_CLIENT_ID,
      SAB_OIDC_CLIENT_SECRET: FAKE_CLIENT_SECRET,
      SAB_OIDC_LABEL: 'Example sign-in',
      SAB_OAUTH: 'true',
      SAB_WRITES: 'true',
      // A code extension of this deployment, so that the panel has one to show.
      SAB_CODE_EXTENSIONS: join(ROOT, 'examples/out-of-stock/extension.ts'),
    };
    // The first owner, who signs in with this address.
    await run(['admin', 'init', '--name', 'Ada Example', '--email', 'ada@example.com', '--token-only'], env);

    const server = track(spawn(process.execPath, [BIN, 'serve'], { env, cwd: dir, stdio: 'pipe' }));
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          if (server.exitCode !== null || server.signalCode !== null) return resolve();
          const late = setTimeout(() => server.kill('SIGKILL'), 5_000);
          server.once('exit', () => {
            clearTimeout(late);
            resolve();
          });
          server.kill('SIGTERM');
        }),
    );
    let log = '';
    await new Promise<void>((resolve, reject) => {
      const late = setTimeout(() => reject(new Error(`serve did not start within 20 s: ${log}`)), 20_000);
      server.stderr?.on('data', (d: Buffer) => {
        log = (log + d.toString()).slice(-4_000);
        if (!log.includes('"msg":"serving"')) return;
        clearTimeout(late);
        resolve();
      });
      server.once('exit', (c) => reject(new Error(`serve exited early (${c}): ${log}`)));
    });
    return {
      env: {
        E2E_BASE_URL: publicUrl,
        E2E_IDP_URL: idp.issuer,
        E2E_STORE_URL: store.url,
        E2E_APP_URL: app.url,
        E2E_DATABASE: env.SAB_DATABASE,
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** One project against its own stack. The output is printed whole, so that two runs do not mix. */
async function runProject(project: 'js' | 'nojs', passthrough: string[]): Promise<number> {
  const stack = await startStack();
  try {
    const child = track(
      spawn(
        process.execPath,
        [
          join(ROOT, 'node_modules/@playwright/test/cli.js'),
          'test',
          '--config',
          'e2e/playwright.config.ts',
          '--project',
          project,
          '--output',
          `node_modules/.cache/e2e-results/${project}`,
          ...passthrough,
        ],
        { cwd: ROOT, env: { ...process.env, ...stack.env }, stdio: 'pipe' },
      ),
    );
    let out = '';
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (d: Buffer) => (out += d));
    const code = await new Promise<number>((resolve) => child.on('close', (c) => resolve(c ?? 1)));
    process.stdout.write(out);
    return code;
  } finally {
    await stack.stop();
  }
}

const args = process.argv.slice(2).filter((a) => a !== '--');
if (args.includes('--serve')) {
  const stack = await startStack();
  console.log(JSON.stringify(stack.env));
  // Runs until a signal; the handlers above remove everything.
} else {
  const codes = await Promise.all((['js', 'nojs'] as const).map((p) => runProject(p, args)));
  process.exitCode = codes.every((c) => c === 0) ? 0 : 1;
}
