// SPDX-License-Identifier: Apache-2.0
// Keeps what is known about each store between sessions, so that a new session does not read it all again. One file
// per address and credential: another credential may see other endpoints. The credential itself is not in it.
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Connection, ProfileCache, StoreProfile } from '@storeadmin-bridge/core';
import { writePrivate } from './private-file.ts';

const MAX_BYTES = 8_388_608;

function fileName(c: Connection): string {
  const who =
    c.credential?.kind === 'admin'
      ? c.credential.username
      : c.credential?.kind === 'oauth'
        ? c.credential.accessToken.reveal()
        : c.credential?.kind === 'ims'
          ? `${c.credential.clientId} ${c.credential.orgId}`
          : (c.credential?.token.reveal() ?? '');
  const id = createHash('sha256')
    .update(JSON.stringify(['store-profile', c.url, c.credential?.kind ?? '', who]))
    .digest('hex');
  return `store-${id.slice(0, 32)}.json`;
}

export class ProfileFile implements ProfileCache {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
  }

  async read(connection: Connection): Promise<unknown> {
    // Opened once: the file that is measured is the one that is read.
    const file = openSync(join(this.#dir, fileName(connection)), 'r');
    try {
      if (fstatSync(file).size > MAX_BYTES) return undefined;
      return JSON.parse(readFileSync(file, 'utf8'));
    } finally {
      closeSync(file);
    }
  }

  async write(connection: Connection, profile: StoreProfile): Promise<void> {
    writePrivate(this.#dir, fileName(connection), JSON.stringify(profile));
  }
}
