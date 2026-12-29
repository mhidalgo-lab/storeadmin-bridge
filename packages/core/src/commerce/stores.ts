// SPDX-License-Identifier: Apache-2.0
// The connections a caller may use. The host builds one; tools reach a store only through it.
import type { LimiterSource } from '../context.ts';
import { ErrorCode, SabError } from '../errors.ts';
import type { Connection } from './connection.ts';
import { type SessionOptions, StoreSession } from './session.ts';

export interface Stores {
  readonly connections: readonly Connection[];
  readonly defaultName: string | undefined;
  /** The session of a connection, or of the default one. */
  session(name?: string): StoreSession;
}

export function createStores(
  connections: readonly Connection[],
  defaultName: string | undefined,
  options: Omit<SessionOptions, 'connection' | 'loginHint' | 'limiter'> & {
    readonly limiters?: LimiterSource;
    readonly loginHint: (connection: Connection) => string;
  },
): Stores {
  const sessions = new Map(
    connections.map((c) => [
      c.name,
      new StoreSession({
        ...options,
        connection: c,
        loginHint: options.loginHint(c),
        ...(options.limiters === undefined ? {} : { limiter: options.limiters.for(c.name) }),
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
