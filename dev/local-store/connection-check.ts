// SPDX-License-Identifier: Apache-2.0
// The real connection code against a local store: an integration, wrong credentials, and an admin user with a
// two-factor code. Gives the local admin user a new Google secret. Run after `pnpm build`:
// node dev/local-store/connection-check.ts [commerce]
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../apps/cli/src/config.ts';
import { login } from '../../apps/cli/src/login.ts';
import { LoginFile, stateDir } from '../../apps/cli/src/logins.ts';
import {
  createBudget,
  isSabError,
  outboundFetch,
  StoreSession,
  systemClock,
  webCryptoRandom,
} from '../../packages/core/src/index.ts';
import { base, edition, file, need } from './client.ts';

const bytes = randomBytes(20);
const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
const secret = (bits.match(/.{5}/g) ?? [])
  .map((b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[Number.parseInt(b, 2)])
  .join('');
async function oneTimeCode(): Promise<string> {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setUint32(4, Math.floor(Date.now() / 30_000));
  const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const mac = new DataView(await crypto.subtle.sign('HMAC', key, counter.buffer));
  return String((mac.getUint32(mac.getUint8(19) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

const state = mkdtempSync(join(tmpdir(), 'sab-check-'));
const common = { SAB_URL: base, SAB_STATE_DIR: state };
const integration = {
  ...common,
  SAB_CONSUMER_KEY: need('LOCAL_CONSUMER_KEY'),
  SAB_CONSUMER_SECRET: need('LOCAL_CONSUMER_SECRET'),
  SAB_ACCESS_TOKEN: need('LOCAL_ACCESS_TOKEN'),
  SAB_ACCESS_TOKEN_SECRET: need('LOCAL_ACCESS_TOKEN_SECRET'),
};
const admin = { ...common, SAB_ADMIN_USERNAME: 'admin', SAB_ADMIN_PASSWORD: need('ADMIN_PASSWORD') };

let wrong = 0;
async function check(what: string, env: Record<string, string>, expected: string, path = '/V1/orders') {
  const connection = loadConfig(env).connections[0];
  if (connection === undefined) throw new Error('no connection');
  const session = new StoreSession({
    connection,
    fetch: outboundFetch,
    savedLogins: new LoginFile(stateDir(env)),
    loginHint: '(login)',
  });
  const budget = createBudget(20);
  const limits = {
    defaultRows: 20,
    maxRows: 100,
    maxOutputRows: 100,
    maxResponseBytes: 4_194_304,
    requestTimeoutMs: 20_000,
    callBudget: 20,
  };
  const query = [
    ['searchCriteria[filterGroups][0][filters][0][field]', 'status'],
    ['searchCriteria[filterGroups][0][filters][0][value]', "it's + 100%"],
    ['searchCriteria[pageSize]', '1'],
    ['fields', 'total_count'],
  ] as const;
  let got: string;
  try {
    const res = await session.get(
      { path, query },
      { budget, limits, clock: systemClock, random: webCryptoRandom },
    );
    got = String(res.status);
    await res.body?.cancel();
  } catch (e) {
    if (!isSabError(e)) throw e;
    got = e.code;
  }
  if (got !== expected) wrong++;
  console.log(
    `${got === expected ? 'ok   ' : 'WRONG'} ${edition}, ${what}: ${got}, ${budget.used} request(s)`,
  );
}

try {
  await check('integration', integration, '200');
  await check('integration, unknown path', integration, '404', '/V1/no-such-path');
  await check('integration, store view "default"', { ...integration, SAB_STORE_VIEW: 'default' }, '200');
  await check('wrong token', { ...integration, SAB_ACCESS_TOKEN: 'x'.repeat(32) }, 'SAB_UPSTREAM_AUTH');
  await check('wrong secret', { ...integration, SAB_CONSUMER_SECRET: 'x'.repeat(32) }, 'SAB_UPSTREAM_AUTH');
  const {
    SAB_CONSUMER_KEY: _k,
    SAB_CONSUMER_SECRET: _s,
    SAB_ACCESS_TOKEN: token,
    SAB_ACCESS_TOKEN_SECRET: _t,
  } = integration;
  await check('integration token as bearer', { ...common, SAB_BEARER_TOKEN: token }, 'SAB_UPSTREAM_AUTH');

  const cwd = fileURLToPath(new URL('.', import.meta.url));
  execFileSync(
    'docker',
    [
      'compose',
      '--env-file',
      file,
      'exec',
      '-T',
      'php',
      'sh',
      '-c',
      'read -r s; php bin/magento security:tfa:google:set-secret admin "$s"',
    ],
    { cwd, input: `${secret}\n`, stdio: ['pipe', 'ignore', 'inherit'] },
  );
  await check('admin user, before the login', admin, 'SAB_SIGN_IN_REQUIRED');
  const lines: string[] = [];
  const code = await login(undefined, {
    env: admin,
    io: { out: () => undefined, err: (t) => lines.push(t) },
    interactive: true,
    ask: oneTimeCode,
  });
  console.log(`${code === 0 ? 'ok   ' : 'WRONG'} ${edition}, login command: exit ${code}`);
  if (code !== 0) {
    wrong++;
    console.log(lines.join('\n'));
  }
  await check('admin user, after the login', admin, '200');
} finally {
  rmSync(state, { recursive: true, force: true });
}
process.exitCode = wrong === 0 ? 0 : 1;
