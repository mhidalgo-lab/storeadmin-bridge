// SPDX-License-Identifier: Apache-2.0
// The connections a caller may use. The host builds one; tools reach a store only through it.
import type { LimiterSource } from '../context.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { type Connection, connectionKey } from './connection.ts';
import { type SessionOptions, type SignInState, StoreSession } from './session.ts';

export interface Stores {
  readonly connections: readonly Connection[];
  readonly defaultName: string | undefined;
  /** The session of a connection, or of the default one. */
  session(name?: string): StoreSession;
}

export function createStores(
  connections: readonly Connection[],
  defaultName: string | undefined,
  options: Omit<SessionOptions, 'connection' | 'loginHint' | 'limiter' | 'signIn'> & {
    readonly limiters?: LimiterSource;
    /** Where the sign-in state of a credential is kept between requests. Default: with the session. */
    readonly signIn?: (connection: Connection) => SignInState;
    readonly loginHint: (connection: Connection) => string;
  },
): Stores {
  const { limiters, signIn, loginHint, ...shared } = options;
  const sessions = new Map(
    connections.map((c) => [
      c.name,
      new StoreSession({
        ...shared,
        connection: c,
        loginHint: loginHint(c),
        ...(limiters === undefined ? {} : { limiter: limiters.for(connectionKey(c)) }),
        ...(signIn === undefined ? {} : { signIn: signIn(c) }),
      }),
    ]),
  );
  if (defaultName !== undefined && !sessions.has(defaultName)) throw new Error('unknown default connection');
  return Object.freeze({
    connections: Object.freeze([...connections]),
    defaultName,
    session(name: string | undefined = defaultName): StoreSession {
      if (sessions.size === 0)
        throw new SabError(ErrorCode.ConfigMissing, 'No store is configured.', {
          hint: 'Set the address and the credential of a store: see docs/reference/configuration.md.',
        });
      const found = name === undefined ? undefined : sessions.get(name);
      if (found !== undefined) return found;
      throw new SabError(
        ErrorCode.ConnectionUnknown,
        name === undefined
          ? 'Name the connection to use: there is no default one.'
          : 'There is no such connection.',
        { hint: `Connections: ${[...sessions.keys()].join(', ')}.` },
      );
    },
  });
}

export const NO_STORES: Stores = createStores([], undefined, {
  fetch: () => Promise.reject(new Error('no store')),
  loginHint: () => '',
});
