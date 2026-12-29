// SPDX-License-Identifier: Apache-2.0
// Spike P0-04: how admin logins behave. Changes login settings of the throwaway local store and puts them back.
//   node run.ts [commerce]
// Prints statuses, messages and claim names only: never a password, code, secret or token.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { base, edition, file, get, need } from '../../dev/local-store/client.ts';

const dir = fileURLToPath(new URL('../../dev/local-store/', import.meta.url));
const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', '--env-file', file, 'exec', '-T', ...args], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
const magento = (...args: string[]) => compose('php', 'php', 'bin/magento', ...args);
const sql = (query: string) =>
  compose('db', 'sh', '-c', `mysql -ustore -p"$MYSQL_PASSWORD" store -e '${query}'`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const secretBytes = randomBytes(20);
const bits = [...secretBytes].map((b) => b.toString(2).padStart(8, '0')).join('');
const secret = (bits.match(/.{5}/g) ?? []).map((b) => B32[Number.parseInt(b, 2)]).join('');

/** A one-time code (RFC 6238), `steps` periods from now. */
async function code(steps = 0): Promise<string> {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setUint32(4, Math.floor(Date.now() / 30_000) + steps);
  const key = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-1' }, false, [
    'sign',
  ]);
  const mac = new DataView(await crypto.subtle.sign('HMAC', key, counter.buffer));
  const at = mac.getUint8(19) & 15;
  return String((mac.getUint32(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
}
async function send(method: string, path: string, json?: unknown, token?: string): Promise<Reply> {
  const res = await fetch(new URL(path, base), {
    method,
    redirect: 'manual',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

const say = (what: string, r: Reply) => {
  const b = r.body as
    | { message?: string; parameters?: unknown; errors?: Array<{ message: string }> }
    | string;
  const detail =
    typeof b === 'string'
      ? '(a token)'
      : (b?.message ?? b?.errors?.[0]?.message ?? 'ok') +
        (b?.parameters === undefined ? '' : ` ${JSON.stringify(b.parameters)}`);
  console.log(`  ${what.padEnd(46)} ${r.status} ${detail.slice(0, 230)}`);
  return r;
};
const username = 'admin';
const password = need('ADMIN_PASSWORD');
const plain = (pw = password) => send('POST', '/rest/V1/integration/admin/token', { username, password: pw });
const google = (otp: string, pw = password) =>
  send('POST', '/rest/V1/tfa/provider/google/authenticate', { username, password: pw, otp });
const orders = (token: string) => send('GET', '/rest/V1/orders?searchCriteria[pageSize]=1', undefined, token);
const clearLocks = () => {
  sql('delete from oauth_token_request_log');
  magento('admin:user:unlock', username);
};
const TFA = [
  'Magento_TwoFactorAuth',
  edition === 'commerce' ? 'Magento_AdminAdobeImsTwoFactorAuth' : 'MageOS_PasskeyAuth',
];

function describe(token: string): void {
  const parts = token.split('.');
  if (parts.length !== 3) {
    console.log(`  token: opaque, ${token.length} characters`);
    return;
  }
  const read = (i: number) => JSON.parse(atob((parts[i] as string).replace(/-/g, '+').replace(/_/g, '/')));
  const claims = read(1) as Record<string, number>;
  console.log(
    `  token: JWT ${read(0).alg}, claims [${Object.keys(claims)}], valid ${((claims['exp'] ?? 0) - (claims['iat'] ?? 0)) / 60} min`,
  );
}

console.log(`# ${edition}: ${(await get('/magento_version', 'none')).body}`);
try {
  magento('config:set', 'twofactorauth/general/force_providers', 'google');
  magento('security:tfa:reset', username, 'google');
  magento('cache:flush');
  clearLocks();

  console.log('Two-factor on, not set up for this user');
  say('password', await plain());
  say('password and a code', await google('123456'));

  magento('security:tfa:google:set-secret', username, secret);
  console.log('Two-factor on, set up');
  say('password only', await plain());
  say('wrong password only', await plain('Wrong-password-1'));
  say('password, wrong code', await google('000000'));
  say('wrong password, right code', await google(await code(), 'Wrong-password-1'));
  if (Date.now() % 30_000 > 20_000) await sleep(30_100 - (Date.now() % 30_000));
  const otp = await code();
  const first = say('password and code', await google(otp));
  const second = say('the same code again', await google(otp));
  say('the code of 30 s ago', await google(await code(-1)));
  say('the code of 90 s ago', await google(await code(-3)));
  const token = String(first.body);
  describe(token);

  console.log('Using the token');
  say('orders', await orders(token));
  if (second.status === 200) {
    say('orders, with the second token', await orders(String(second.body)));
    say('orders, first token after the second login', await orders(token));
  }
  const schema = await send('GET', '/rest/all/schema?services=all', undefined, token);
  const paths = Object.keys((schema.body as { paths?: object }).paths ?? {}).length;
  console.log(
    `  schema: ${schema.status}, ${paths} paths; integration: ${Object.keys(((await get('/rest/all/schema?services=all')).body as { paths: object }).paths).length}`,
  );
  const modules = await send('GET', '/rest/V1/modules', undefined, token);
  console.log(`  modules: ${modules.status}, ${(modules.body as string[]).length}`);
  const query = {
    query: '{ storeConfig { store_code } products(search: "a", pageSize: 1) { total_count } }',
  };
  say('GraphQL as guest', await send('POST', '/graphql', query));
  say('GraphQL as admin', await send('POST', '/graphql', query, token));
  const customer = { query: '{ customer { email } }' };
  say('GraphQL customer data as admin', await send('POST', '/graphql', customer, token));
  say('orders with a made-up token', await orders('not-a-token'));

  console.log('Expiry (set to 1 minute)');
  magento('config:set', 'webapi/jwtauth/admin_expiration', '1');
  magento('cache:flush');
  if (Date.now() % 30_000 > 25_000) await sleep(30_100 - (Date.now() % 30_000));
  const short = await google(await code());
  describe(String(short.body));
  say('orders at once', await orders(String(short.body)));
  await sleep(62_000);
  say('orders after 62 s', await orders(String(short.body)));
  say('orders, older token with a longer life', await orders(token));

  console.log('Two-factor off (module disabled)');
  magento('module:disable', ...TFA);
  magento('cache:flush');
  const off = say('password only', await plain());
  if (off.status === 200) say('orders', await orders(String(off.body)));
  say('google endpoint', await google('123456'));

  console.log('Lockout, two-factor off');
  clearLocks();
  for (let i = 1; i <= 7; i++) {
    const r = await plain('Wrong-password-1');
    if (i === 1 || i >= 5) say(`wrong password ${i}`, r);
  }
  say('right password after that', await plain());
  say('orders, token from before the lock', await orders(token));
} finally {
  clearLocks();
  magento('module:enable', ...TFA);
  execFileSync(
    'docker',
    [
      'compose',
      '--env-file',
      file,
      'exec',
      '-T',
      'php',
      'php',
      'bin/magento',
      'setup:upgrade',
      '--keep-generated',
    ],
    { cwd: dir, stdio: 'ignore' },
  );
  sql('delete from core_config_data where path in ("webapi/jwtauth/admin_expiration")');
  magento('cache:flush');
  console.log(`Restored: ${(await plain()).status === 200 ? 'NO, two-factor is off' : 'two-factor is on'}`);
}
