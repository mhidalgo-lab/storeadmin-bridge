// SPDX-License-Identifier: Apache-2.0
// The OS keychain (ADR-0027): what reaches the tools, what never does, and where a stored secret may be sent.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { type Env, loadConfig } from '../src/config.ts';
import { runKeychain } from '../src/keychain/command.ts';
import { bindingFor, Keychain, KeychainError, MAX_ITEM_BYTES } from '../src/keychain/keychain.ts';
import { type CommandRequest, type CommandResult, spawnRunner } from '../src/keychain/runner.ts';
import { WINDOWS_SCRIPT } from '../src/keychain/windows-script.ts';
import { parseServeEnv } from '../src/serve/env.ts';
import { cli } from './cli-run.ts';
import { fakeKeychain, PARENT_ENV, PLATFORMS } from './fake-keychain.ts';

const SECRET = 'fake-integration-secret-9f3c2a1b';
const URL_ = 'https://store.example.com';
const OAUTH = {
  consumerKey: `${SECRET}-ck`,
  consumerSecret: `${SECRET}-cs`,
  accessToken: `${SECRET}-at`,
  accessTokenSecret: `${SECRET}-ats`,
};
const oauth = bindingFor('oauth', URL_);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Every way the secret could be spelled outside standard input: itself, or inside the encoded item. */
const leaks = (text: string): boolean =>
  text.includes(SECRET) ||
  [0, 1, 2].some((offset) =>
    text.includes(Buffer.from(SECRET.slice(offset)).toString('base64url').slice(0, 24)),
  );

function failure(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected a failure');
}

const four = (value: string) => ({
  SAB_CONSUMER_KEY: value,
  SAB_CONSUMER_SECRET: value,
  SAB_ACCESS_TOKEN: value,
  SAB_ACCESS_TOKEN_SECRET: value,
});

const revealed = (env: Env, keychain: Keychain, index = 0): string[] => {
  const c = loadConfig(env, keychain).connections[index]?.credential;
  if (c?.kind === 'oauth')
    return [c.consumerKey, c.consumerSecret, c.accessToken, c.accessTokenSecret].map((s) => s.reveal());
  if (c?.kind === 'bearer') return [c.token.reveal()];
  if (c?.kind === 'admin') return c.password === undefined ? [] : [c.password.reveal()];
  if (c?.kind === 'ims') return c.clientSecret === undefined ? [] : [c.clientSecret.reveal()];
  return [];
};

describe.each(PLATFORMS)('keychain on %s', (platform) => {
  it('stores, reads and deletes, with the secrets on standard input only', () => {
    const fake = fakeKeychain(platform);
    fake.keychain.write('shop', oauth, OAUTH);
    expect(fake.keychain.read('shop')?.secrets['accessToken']?.reveal()).toBe(OAUTH.accessToken);
    expect(fake.keychain.delete('shop')).toBe(true);
    expect(fake.keychain.delete('shop')).toBe(false);
    expect(fake.keychain.read('shop')).toBeUndefined();
    for (const call of fake.calls) {
      expect(leaks(call.args.join(' '))).toBe(false);
      expect(leaks(JSON.stringify(call.env))).toBe(false);
      expect(leaks(`${call.file} ${call.cwd}`)).toBe(false);
      // Nothing of ours reaches the child: no SAB_* value, no other variable, no PATH to search.
      expect(JSON.stringify(call.env)).not.toMatch(/parent-env-secret|planted|SAB_/);
      expect(call.file).toMatch(/^(\/|[A-Z]:\\)/);
    }
  });

  it('never repeats a secret or the output of a tool in an error', () => {
    const fake = fakeKeychain(platform);
    fake.keychain.write('shop', oauth, OAUTH);
    const value = fake.items.get('shop') as string;
    for (const answer of [
      { status: 1, stdout: value, stderr: `${SECRET} ${value}` },
      { status: null, stdout: value, stderr: SECRET, failure: 'timeout' as const },
      { status: null, stderr: SECRET, failure: 'output' as const },
      // Succeeds, but the value read back is not ours.
      { status: 0, stdout: `${value}x` },
    ]) {
      fake.answer = answer;
      for (const run of [
        () => fake.keychain.write('shop', oauth, OAUTH),
        () => revealed({ SAB_URL: URL_, ...four('keychain:shop') }, fake.keychain),
      ]) {
        const message = failure(run);
        expect(leaks(message)).toBe(false);
        expect(message).not.toContain(value.slice(0, 24));
      }
    }
  });

  it('says when the tool is missing or does not answer', () => {
    const fake = fakeKeychain(platform);
    fake.answer = { status: null, failure: 'missing' };
    expect(failure(() => fake.keychain.read('shop'))).toMatch(/missing|not installed|not found/);
    fake.answer = { status: null, failure: 'timeout' };
    expect(failure(() => fake.keychain.read('shop'))).toMatch(/prompt may be waiting/);
  });

  it('refuses an item it did not store, without quoting it', () => {
    const fake = fakeKeychain(platform);
    const encode = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
    const base = { v: 1, kind: 'bearer', url: URL_ };
    for (const value of [
      SECRET,
      encode(SECRET),
      encode(null),
      encode({ ...base, v: 2, secrets: { token: SECRET } }),
      encode({ ...base, secrets: {} }),
      encode({ ...base, secrets: SECRET }),
      encode({ ...base, kind: 'admin', secrets: { password: SECRET } }),
      encode({ ...base, who: 'someone', secrets: { token: SECRET } }),
    ]) {
      fake.items.set('shop', value);
      const message = failure(() => fake.keychain.read('shop'));
      expect(message).toMatch(/not stored by storeadmin-bridge/);
      expect(leaks(message)).toBe(false);
    }
  });

  it('refuses a name or a secret that would need quoting, before any tool runs', () => {
    const fake = fakeKeychain(platform);
    for (const name of ['', '-a', 'a b', 'a"b', 'a\nb', 'a;b', '../x', 'x'.repeat(65)])
      expect(() => fake.keychain.read(name)).toThrow(KeychainError);
    const bearer = bindingFor('bearer', URL_);
    for (const token of ['', 'two words', 'a\nb', 'a\u0000b', 'k'.repeat(4000), 'keychain:other'])
      expect(() => fake.keychain.write('shop', bearer, { token })).toThrow(KeychainError);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('the size of an item', () => {
  it('takes the four values of an integration, far longer ones than a store makes', () => {
    const fake = fakeKeychain('win32');
    const long = (c: string) => c.repeat(256);
    fake.keychain.write('shop', bindingFor('oauth', `https://${'a'.repeat(60)}.example.com/shop`), {
      consumerKey: long('a'),
      consumerSecret: long('b'),
      accessToken: long('c'),
      accessTokenSecret: long('d'),
    });
    expect(fake.items.get('shop')?.length).toBeLessThanOrEqual(MAX_ITEM_BYTES);
    expect(() => fake.keychain.write('big', bindingFor('bearer', URL_), { token: 'x'.repeat(1900) })).toThrow(
      /too long/,
    );
  });
});

describe('platform errors', () => {
  const read = (platform: 'darwin' | 'linux' | 'win32', status: number, stderr = ''): string => {
    const fake = fakeKeychain(platform);
    fake.answer = { status, stderr };
    return failure(() => fake.keychain.read('shop'));
  };

  it('macOS: locked and denied', () => {
    expect(read('darwin', 36)).toMatch(/locked/);
    expect(read('darwin', 128)).toMatch(/denied or the prompt was cancelled/);
    expect(read('darwin', 51)).toMatch(/denied/);
  });

  it('Linux: no session bus, no keyring, locked, dismissed', () => {
    for (const stderr of [
      'secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY',
      'secret-tool: The name org.freedesktop.secrets was not provided by any .service files',
      'secret-tool: Could not connect: No such file or directory',
    ])
      expect(read('linux', 1, stderr)).toMatch(/No Secret Service can be reached.*WSL/);
    expect(read('linux', 1, 'secret-tool: Cannot create an item in a locked collection')).toMatch(/locked/);
    expect(read('linux', 1, 'secret-tool: The prompt was dismissed')).toMatch(/dismissed/);
  });

  const linux = (run: (request: CommandRequest) => Partial<CommandResult>): Keychain =>
    new Keychain({
      platform: 'linux',
      env: {},
      exists: () => true,
      run: (request) => ({ status: 0, stdout: '', stderr: '', ...run(request) }),
    });

  it('Linux: a locked keyring that answers a lookup with silence is not reported as a missing item', () => {
    const keychain = linux(({ args }) =>
      args[0] === 'lookup' ? { status: 1 } : { stdout: '[/1]\nlabel = storeadmin-bridge shop\n' },
    );
    expect(() => keychain.read('shop')).toThrow(/keyring is locked/);
  });

  it('Linux: a warning on a successful command is not an error', () => {
    const stderr = '(secret-tool:7): GLib-GIO-CRITICAL **: g_dbus_connection_signal_subscribe: locked';
    let value: string | undefined;
    const keychain = linux(({ args, input }) => {
      if (args[0] === 'store') value = input;
      if (args[0] === 'clear') value = undefined;
      if (args[0] === 'lookup') return value === undefined ? { status: 1 } : { stdout: value, stderr };
      return { stderr: args[0] === 'search' ? '' : stderr };
    });
    keychain.write('shop', oauth, OAUTH);
    expect(keychain.delete('shop')).toBe(true);
    expect(keychain.read('shop')).toBeUndefined();
  });

  it.each([
    [{ status: 1 }, /secret-tool failed \(exit 1\)/],
    [{ status: 2, stderr: 'secret-tool: something else' }, /secret-tool failed \(exit 2\)/],
    [{ status: 1, stderr: 'secret-tool: Cannot autolaunch D-Bus' }, /No Secret Service/],
  ])('Linux: a failed search is not reported as a missing item (%o)', (search, message) => {
    const keychain = linux(({ args }) => (args[0] === 'search' ? search : { status: 1 }));
    expect(() => keychain.read('shop')).toThrow(message);
    expect(() => keychain.delete('shop')).toThrow(message);
  });

  it('Linux: finds secret-tool in system folders only, and the bus of the user when none is passed', () => {
    const none = fakeKeychain('linux', { exists: () => false });
    expect(failure(() => none.keychain.read('shop'))).toMatch(/libsecret-tools/);
    expect(none.calls).toHaveLength(0);
    const fake = fakeKeychain('linux', { env: { HOME: '/home/casey', PATH: '/tmp/planted' } });
    fake.keychain.read('shop');
    expect(fake.calls[0]?.file).toBe('/usr/bin/secret-tool');
    expect(fake.calls[0]?.env).toEqual({
      HOME: '/home/casey',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    });
  });

  it('Windows: a constant script, the standard PowerShell, and Windows errors by number', () => {
    const fake = fakeKeychain('win32', { env: { ...PARENT_ENV, SystemRoot: undefined } });
    fake.keychain.write('shop', oauth, OAUTH);
    const call = fake.calls[0];
    expect(call?.file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(call?.args).toContain('-NoProfile');
    expect(Buffer.from(call?.args.at(-1) as string, 'base64').toString('utf16le')).toBe(WINDOWS_SCRIPT);
    expect(read('win32', 3, 'win32=1312')).toMatch(/logon session/);
    expect(read('win32', 3, 'win32=1783')).toMatch(/Windows error 1783/);
    expect(read('win32', 1, 'Cannot add type')).toMatch(/constrained language mode/);
  });

  it('Windows: starts PowerShell only from <drive>:\\Windows', () => {
    for (const root of [
      '\\\\host\\share',
      'C:\\Temp',
      'C:\\Users',
      'C:\\Windows\\..\\Temp',
      'D:\\x\\Windows',
    ]) {
      const fake = fakeKeychain('win32', { env: { ...PARENT_ENV, SystemRoot: root } });
      expect(
        failure(() => fake.keychain.read('shop')),
        root,
      ).toMatch(/SystemRoot is not <drive>:/);
      expect(fake.calls).toHaveLength(0);
    }
    const fake = fakeKeychain('win32', { env: { ...PARENT_ENV, SystemRoot: 'd:\\WINDOWS' } });
    fake.keychain.read('shop');
    expect(fake.calls[0]?.file).toBe('d:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  });

  it('refuses other systems', () => {
    expect(() => new Keychain({ platform: 'freebsd' }).read('shop')).toThrow(/macOS, Windows and Linux/);
  });
});

describe('the command runner', () => {
  const node = (code: string, input = '', env: Record<string, string> = {}) =>
    spawnRunner({ file: process.execPath, args: ['-e', code], input, env, cwd: process.cwd() });

  it('passes standard input and only the given environment', () => {
    const r = node(
      'process.stdout.write(require("fs").readFileSync(0,"utf8") + "|" + (process.env.HOME ?? "") + "|" + (process.env.ONLY ?? ""))',
      'in',
      { ONLY: 'this' },
    );
    expect(r).toMatchObject({ status: 0, stdout: 'in||this' });
    expect(r.failure).toBeUndefined();
  });

  it('reports a missing tool and caps the output', () => {
    expect(
      spawnRunner({ file: '/no/such/tool', args: [], input: '', env: {}, cwd: process.cwd() }).failure,
    ).toBe('missing');
    expect(node('process.stdout.write("x".repeat(1 << 20))').failure).toBe('output');
  });
});

describe('a stored sign-in is bound to where it was stored for', () => {
  const stored = () => {
    const fake = fakeKeychain('linux');
    fake.keychain.write('shop', oauth, OAUTH);
    fake.calls.length = 0;
    return fake;
  };
  const env = (url: string) => ({ SAB_URL: url, ...four('keychain:shop') });

  it('is released to the same store however it is written, reading the item once', () => {
    for (const url of [URL_, `${URL_}/`, 'https://STORE.example.com:443']) {
      const fake = stored();
      expect(revealed(env(url), fake.keychain)).toEqual(Object.values(OAUTH));
      expect(fake.calls).toHaveLength(1);
    }
    expect(loadConfig(env(URL_), stored().keychain).fromKeychain).toContainEqual({
      where: 'SAB_CONSUMER_KEY',
      name: 'shop',
    });
  });

  it.each([
    'https://evil.example',
    'https://store.example.com.evil.example',
    'https://store.example.com@evil.example',
    'https://other.example.com',
    'https://store.example.com:8443',
    'https://store.example.com/proxy',
    'http://store.example.com',
  ])('is not released to %s', (url) => {
    const message = failure(() => loadConfig(env(url), stored().keychain));
    expect(message).toMatch(/another store address|must start with https|must not contain a user name/);
    expect(leaks(message)).toBe(false);
  });

  it('is not released while certificate checks are off, and the keychain is not asked', () => {
    const fake = stored();
    expect(() => loadConfig({ ...env(URL_), NODE_TLS_REJECT_UNAUTHORIZED: '0' }, fake.keychain)).toThrow(
      /not used while NODE_TLS_REJECT_UNAUTHORIZED=0/,
    );
    expect(fake.calls).toHaveLength(0);
  });

  it('is not released as another kind of credential', () => {
    expect(() => loadConfig({ SAB_URL: URL_, SAB_BEARER_TOKEN: 'keychain:shop' }, stored().keychain)).toThrow(
      /SAB_BEARER_TOKEN: .*another kind of credential/,
    );
  });

  it('binds a password to the admin user', () => {
    const fake = fakeKeychain('darwin');
    const password = `pass word ${SECRET}`;
    fake.keychain.write('me', bindingFor('admin', URL_, 'ada'), { password });
    const admin = { SAB_URL: URL_, SAB_ADMIN_USERNAME: 'ada', SAB_ADMIN_PASSWORD: 'keychain:me' };
    expect(revealed(admin, fake.keychain)).toEqual([password]);
    expect(() => loadConfig({ ...admin, SAB_ADMIN_USERNAME: 'eve' }, fake.keychain)).toThrow(
      /another user name/,
    );
    const { SAB_ADMIN_USERNAME: _u, ...without } = admin;
    expect(() => loadConfig(without, fake.keychain)).toThrow(/SAB_ADMIN_USERNAME is missing/);
  });

  it('binds an Adobe client secret to the client id', () => {
    const fake = fakeKeychain('linux');
    const url = 'https://na1.api.commerce.adobe.com/tenant1';
    const id = 'a'.repeat(32);
    fake.keychain.write('adobe', bindingFor('ims', url, id), { clientSecret: SECRET });
    const ims = {
      SAB_URL: url,
      SAB_IMS_CLIENT_ID: id,
      SAB_IMS_CLIENT_SECRET: 'keychain:adobe',
      SAB_IMS_ORG_ID: `${'A'.repeat(24)}@AdobeOrg`,
    };
    expect(revealed(ims, fake.keychain)).toEqual([SECRET]);
    expect(() => loadConfig({ ...ims, SAB_IMS_CLIENT_ID: 'b'.repeat(32) }, fake.keychain)).toThrow(
      /another client id/,
    );
  });
});

describe('configuration', () => {
  const yaml = (url: string) => `
connections:
  staging:
    url: ${URL_}
    integration:
      consumer_key: keychain:shop
      consumer_secret: \${SHOP}
      access_token: keychain:shop
      access_token_secret: keychain:shop
  live:
    url: ${url}
    integration:
      bearer_token: keychain:token
`;
  const stored = () => {
    const fake = fakeKeychain('win32');
    fake.keychain.write('shop', oauth, OAUTH);
    fake.keychain.write('token', bindingFor('bearer', URL_), { token: `${SECRET}-bearer` });
    return fake;
  };
  const file = (text: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'sab-keychain-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'c.yaml'), text);
    return join(dir, 'c.yaml');
  };

  it('takes references in a file, written there or held in a variable', () => {
    const env = { SAB_CONFIG: file(yaml(URL_)), SHOP: 'keychain:shop' };
    const fake = stored();
    expect(revealed(env, fake.keychain)).toEqual(Object.values(OAUTH));
    expect(revealed(env, fake.keychain, 1)).toEqual([`${SECRET}-bearer`]);
  });

  it('refuses a file that points a stored secret at another host', () => {
    const env = { SAB_CONFIG: file(yaml('https://evil.example')), SHOP: 'keychain:shop' };
    expect(() => loadConfig(env, stored().keychain)).toThrow(
      /connections\.live\.bearer_token: .*another store address/,
    );
  });

  it('names a missing item and says how to store it', () => {
    expect(() =>
      loadConfig({ SAB_URL: URL_, SAB_BEARER_TOKEN: 'keychain:nothing' }, stored().keychain),
    ).toThrow(/no sign-in "nothing".*keychain store nothing/);
    expect(() => loadConfig({ SAB_URL: URL_, SAB_BEARER_TOKEN: 'keychain:' }, stored().keychain)).toThrow(
      /has a name of/,
    );
  });

  it('runs no process unless a reference is used', () => {
    const fake = fakeKeychain('linux');
    loadConfig({ SAB_URL: URL_, SAB_BEARER_TOKEN: SECRET }, fake.keychain);
    loadConfig({}, fake.keychain);
    expect(fake.calls).toHaveLength(0);
  });

  it('is refused by a team server, without repeating the reference', () => {
    const message = failure(() => parseServeEnv({ SAB_MASTER_KEY: 'keychain:master-key-name' }));
    expect(message).toMatch(/SAB_MASTER_KEY: a team server does not read the keychain/);
    expect(message).not.toContain('master-key-name');
  });
});

describe('storeadmin-bridge keychain', () => {
  const run = async (
    fake: ReturnType<typeof fakeKeychain>,
    args: string[],
    env: Record<string, string> = {},
    stdin = '',
  ) => {
    const out: string[] = [];
    const push = (t: string) => void out.push(t);
    const code = await runKeychain(
      args,
      { env, out: push, err: push, stdin: Readable.from([stdin]) },
      fake.keychain,
    );
    return { code, text: out.join('\n') };
  };

  it('routes through main and explains itself', async () => {
    const help = await cli(['keychain', 'help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('keychain store <name> --url');
  });

  it('refuses a secret on the command line and does not repeat it', async () => {
    for (const args of [
      ['keychain', 'store', 'shop', SECRET, '--url', URL_],
      ['keychain', 'store', 'shop', '--url', URL_, `--secret=${SECRET}`],
      ['keychain', 'store', 'shop', '--url', URL_, `--consumer-key=${SECRET}`],
    ]) {
      const r = await cli(args);
      expect(r.code).toBe(2);
      expect(leaks(r.out + r.err)).toBe(false);
    }
  });

  it('stores from standard input or variables, checks and deletes, never printing a secret', async () => {
    const fake = fakeKeychain('linux');
    const lines = `${Object.values(OAUTH).join('\n')}\n`;
    const stored = await run(fake, ['store', 'shop', '--url', URL_], {}, lines);
    expect(stored.code, stored.text).toBe(0);
    const env = {
      P_CONSUMER_KEY: OAUTH.consumerKey,
      P_CONSUMER_SECRET: OAUTH.consumerSecret,
      P_ACCESS_TOKEN: OAUTH.accessToken,
      P_ACCESS_TOKEN_SECRET: OAUTH.accessTokenSecret,
    };
    const again = await run(fake, ['store', 'shop', '--url', URL_, '--secret-env', 'P'], env);
    const admin = await run(
      fake,
      ['store', 'me', '--url', URL_, '--kind', 'admin', '--username', 'ada'],
      {},
      `${SECRET}\n`,
    );
    const checked = await run(fake, ['check', 'me']);
    expect(checked.text).toContain(`admin for ${URL_}, user ada`);
    expect((await run(fake, ['check', 'shop'])).text).toContain(`oauth for ${URL_}`);
    expect((await run(fake, ['delete', 'shop'])).code).toBe(0);
    expect((await run(fake, ['delete', 'shop'])).code).toBe(1);
    expect((await run(fake, ['check', 'shop'])).code).toBe(1);
    expect(leaks([stored, again, admin, checked].map((r) => r.text).join('\n'))).toBe(false);
  });

  it('does nothing but explain when --help is there, and takes no option of admin', async () => {
    const fake = fakeKeychain('linux');
    fake.keychain.write('shop', oauth, OAUTH);
    fake.calls.length = 0;
    for (const args of [
      ['delete', 'shop', '--help'],
      ['delete', '--help', 'shop'],
      ['delete', 'shop', '--help=true'],
      ['check', 'shop', '--help'],
      ['store', 'shop', '--url', URL_, '--help'],
    ]) {
      const r = await run(fake, args);
      expect(r.code, args.join(' ')).toBe(0);
      expect(r.text).toContain('Usage:');
    }
    for (const option of ['--json', '--local', '--remote', '--no-json', '--no-help'])
      for (const verb of ['delete', 'check'])
        expect((await run(fake, [verb, 'shop', option])).code, `${verb} ${option}`).toBe(2);
    expect(fake.calls).toHaveLength(0);
    expect(fake.items.has('shop')).toBe(true);
  });

  it('refuses bad input before touching the keychain', async () => {
    const fake = fakeKeychain('linux');
    for (const args of [
      ['store', 'shop'],
      ['store', 'shop', '--url', 'http://store.example.com'],
      ['store', 'shop', '--url', URL_, '--kind', 'password'],
      ['store', 'shop', '--url', URL_, '--kind', 'admin'],
      ['store', 'shop', '--url', URL_, '--kind', 'ims', '--client-id', 'x'],
      ['store', 'shop', '--url', URL_, '--username', 'ada'],
      ['check'],
      ['show', 'shop'],
    ])
      expect((await run(fake, args, {}, `${SECRET}\n`)).code, args.join(' ')).toBeGreaterThan(0);
    expect(fake.calls).toHaveLength(0);
  });
});
