// SPDX-License-Identifier: Apache-2.0
// The real keychain of the machine, with a throwaway item that is always removed. It writes to the user's keychain,
// so it only runs when KEYCHAIN_ROUNDTRIP=1 (CI sets up a throwaway keychain first).
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { Keychain } from '../src/keychain/keychain.ts';
import { cli } from './cli-run.ts';

describe.skipIf(process.env['KEYCHAIN_ROUNDTRIP'] !== '1')(`real keychain on ${process.platform}`, () => {
  const keychain = new Keychain();
  const name = `sab-roundtrip-${randomBytes(6).toString('hex')}`;
  const url = 'https://store.example.com';
  const reference = `keychain:${name}`;
  const env = {
    SAB_URL: url,
    SAB_CONSUMER_KEY: reference,
    SAB_CONSUMER_SECRET: reference,
    SAB_ACCESS_TOKEN: reference,
    SAB_ACCESS_TOKEN_SECRET: reference,
  };

  afterAll(() => {
    keychain.delete(name);
  });

  it('stores, updates, releases to its store only, and deletes', { timeout: 240_000 }, async () => {
    expect(keychain.read(name)).toBeUndefined();
    // Four short values, then four long ones: together close to what an item takes.
    for (const length of [32, 300]) {
      const secrets = [0, 1, 2, 3].map((i) => `${i}-"'$\`\\;&|%!-${randomBytes(length / 2).toString('hex')}`);
      const stored = await cli(['keychain', 'store', name, '--url', url], {}, `${secrets.join('\n')}\n`);
      expect(stored.code, stored.err).toBe(0);
      for (const secret of secrets) expect(stored.out + stored.err).not.toContain(secret);
      const credential = loadConfig(env).connections[0]?.credential;
      expect(
        credential?.kind === 'oauth' && [
          credential.consumerKey.reveal(),
          credential.consumerSecret.reveal(),
          credential.accessToken.reveal(),
          credential.accessTokenSecret.reveal(),
        ],
      ).toEqual(secrets);
    }
    expect(() => loadConfig({ ...env, SAB_URL: 'https://other.example.com' })).toThrow(
      /another store address/,
    );
    expect((await cli(['keychain', 'delete', name])).code).toBe(0);
    expect(keychain.read(name)).toBeUndefined();
    expect((await cli(['keychain', 'delete', name])).code).toBe(1);
  });
});
