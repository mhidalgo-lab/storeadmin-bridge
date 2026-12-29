// SPDX-License-Identifier: Apache-2.0
// Where `storeadmin-bridge login` keeps the token of an admin user: a file only this user can read. It holds no
// password and no code, and its tokens end by themselves (one hour by default in the store).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Connection, type SavedLogins, Secret, tokenExpiry } from '@storeadmin-bridge/core';
import type { Env } from './config.ts';
import { writePrivate } from './private-file.ts';

const FILE = 'logins.json';

export function stateDir(env: Env, platform: NodeJS.Platform = process.platform): string {
  if (env['SAB_STATE_DIR']) return env['SAB_STATE_DIR'];
  if (platform === 'win32' && env['LOCALAPPDATA']) return join(env['LOCALAPPDATA'], 'storeadmin-bridge');
  return join(env['XDG_STATE_HOME'] || join(homedir(), '.local', 'state'), 'storeadmin-bridge');
}

/** A token belongs to one address and one user: changing either in the configuration stops its use. */
const keyOf = (c: Connection): string =>
  JSON.stringify([c.name, c.url, c.credential?.kind === 'admin' ? c.credential.username : '']);

export class LoginFile implements SavedLogins {
  readonly #dir: string;
  readonly #file: string;

  constructor(dir: string) {
    this.#dir = dir;
    this.#file = join(dir, FILE);
  }

  #load(): Record<string, string> {
    try {
      const v: unknown = JSON.parse(readFileSync(this.#file, 'utf8'));
      if (v === null || typeof v !== 'object' || Array.isArray(v)) return {};
      return Object.fromEntries(
        Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'),
      );
    } catch {
      return {};
    }
  }

  async read(connection: Connection): Promise<Secret | undefined> {
    const token = this.#load()[keyOf(connection)];
    return token === undefined ? undefined : new Secret(token);
  }

  save(connection: Connection, token: Secret, now: number = Date.now()): void {
    const live = Object.entries(this.#load()).filter(
      ([, t]) => (tokenExpiry(t) ?? Number.POSITIVE_INFINITY) * 1000 > now,
    );
    const all = { ...Object.fromEntries(live), [keyOf(connection)]: token.reveal() };
    writePrivate(this.#dir, FILE, JSON.stringify(all));
  }
}
