// SPDX-License-Identifier: Apache-2.0
// `storeadmin-bridge login [connection]`: signs an admin user in, asking for the two-factor code when the store wants
// one, and saves the token for the server. One attempt per step: nothing is repeated, so the account is not locked.
import {
  type FetchLike,
  isSabError,
  outboundFetch,
  Secret,
  signInAdmin,
  tokenExpiry,
} from '@storeadmin-bridge/core';
import { ConfigError, type Env, loadConfig } from './config.ts';
import { LoginFile, stateDir } from './logins.ts';
import type { Io } from './main.ts';
import { type Ask, askTerminal } from './prompt.ts';

export interface LoginDeps {
  readonly env: Env;
  readonly io: Io;
  readonly fetch?: FetchLike;
  readonly ask?: Ask;
  readonly interactive?: boolean;
}

export async function login(name: string | undefined, deps: LoginDeps): Promise<number> {
  const { io } = deps;
  const ask = deps.ask ?? askTerminal;
  const fail = (text: string, code = 1): number => {
    io.err(text);
    return code;
  };
  try {
    const config = loadConfig(deps.env);
    const names = config.connections.map((c) => c.name).join(', ');
    if (names === '') return fail('No store is configured: see docs/reference/configuration.md.', 2);
    const wanted = name ?? config.defaultConnection;
    if (wanted === undefined) return fail(`Name the connection: ${names}.`, 2);
    const connection = config.connections.find((c) => c.name === wanted);
    if (connection === undefined) return fail(`There is no such connection. Connections: ${names}.`, 2);
    const credential = connection.credential;
    if (credential?.kind !== 'admin')
      return fail(
        credential?.kind === 'ims'
          ? 'This connection uses an Adobe credential: it needs no login.'
          : 'This connection uses an integration: it needs no login.',
        2,
      );
    if (!(deps.interactive ?? process.stdin.isTTY))
      return fail('Run this in a terminal: it asks questions.', 2);

    io.err(`Signing in to ${connection.url} as ${credential.username}.`);
    const password = credential.password ?? new Secret(await ask('Password: ', { hidden: true }));
    if (password.reveal() === '') return fail('No password given.');
    const options = { fetch: deps.fetch ?? outboundFetch, timeoutMs: config.limits.requestTimeoutMs };
    const user = { username: credential.username, password };

    let result = await signInAdmin(connection, user, options);
    if (result.kind === 'token' && credential.password !== undefined) {
      io.err('Signed in. This store asks for no code, so the server signs in by itself: nothing was saved.');
      return 0;
    }
    if (result.kind === 'code-needed') {
      if (!result.providers.includes('google'))
        return fail(
          'This user has no Google Authenticator set up in the store, the only second factor supported. Set it up in the admin, or use an integration.',
        );
      const code = (await ask('Google Authenticator code: ')).replace(/\s/g, '');
      if (!/^\d{6,8}$/.test(code)) return fail('The code must have 6 digits. Run the command again.');
      result = await signInAdmin(connection, { ...user, code }, options);
      if (result.kind === 'refused')
        return fail('The store refused the code. Wait for a new one and run the command again.');
    }
    if (result.kind === 'refused')
      return fail(
        'The store refused the user name or password. Check both before trying again: a few wrong attempts lock the account.',
      );
    if (result.kind !== 'token')
      return fail(
        'The store did not let this user sign in. If it uses two-factor sign-in, open the admin once to set it up.',
      );
    new LoginFile(stateDir(deps.env)).save(connection, result.token);
    const exp = tokenExpiry(result.token.reveal());
    io.err(
      `Signed in${exp === undefined ? '' : ` until ${new Date(exp * 1000).toLocaleTimeString()}`}. A running server uses it from its next request.`,
    );
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) return fail(error.message, 2);
    if (isSabError(error)) return fail(`${error.message}${error.hint ? ` ${error.hint}` : ''}`);
    return fail(error instanceof Error && error.message === 'cancelled' ? 'Cancelled.' : 'The login failed.');
  }
}
