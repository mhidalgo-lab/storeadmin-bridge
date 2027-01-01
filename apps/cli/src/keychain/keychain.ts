// SPDX-License-Identifier: Apache-2.0
// Stored sign-ins (ADR-0027). An item holds the secrets of one sign-in together with where they may be sent: the store,
// the kind and, for an admin user or an Adobe credential, who it is. They are released only to a configuration that
// names exactly those, so editing a configuration file cannot send a stored secret to another address.
import {
  fitsPlatform,
  KEYCHAIN_PREFIX,
  normaliseStoreUrl,
  platformOf,
  Secret,
} from '@storeadmin-bridge/core';
import { type Backend, type BackendOptions, backendFor } from './backends.ts';
import { KeychainError } from './errors.ts';
import { spawnRunner } from './runner.ts';

export { KeychainError } from './errors.ts';

export const KINDS = ['oauth', 'bearer', 'admin', 'ims'] as const;
export type SecretKind = (typeof KINDS)[number];

/** The secrets of each kind, in the order in which they are asked for. */
export const FIELDS = {
  oauth: ['consumerKey', 'consumerSecret', 'accessToken', 'accessTokenSecret'],
  bearer: ['token'],
  admin: ['password'],
  ims: ['clientSecret'],
} as const satisfies Record<SecretKind, readonly string[]>;

const ITEM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Windows Credential Manager holds 2560 bytes; the same limit on every system. */
export const MAX_ITEM_BYTES = 2560;

export interface Binding {
  readonly kind: SecretKind;
  /** The store address in its stored form. */
  readonly url: string;
  /** The user name of an admin user, or the client id of an Adobe credential. */
  readonly who?: string;
}

export interface StoredSignIn extends Binding {
  readonly secrets: Readonly<Record<string, Secret>>;
}

export function itemName(name: string): string {
  // The name is not repeated: a secret may have been typed in its place.
  if (!ITEM_NAME.test(name))
    throw new KeychainError(
      'A stored sign-in has a name of 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or digit.',
    );
  return name;
}

const needsWho = (kind: SecretKind): boolean => kind === 'admin' || kind === 'ims';

/** The binding as it is stored and compared; refuses what a connection could not use. */
export function bindingFor(kind: SecretKind, url: string, who?: string): Binding {
  const address = normaliseStoreUrl(url);
  if ('problem' in address) throw new KeychainError(`The store address ${address.problem}.`);
  if (!fitsPlatform(kind, platformOf(address.url)))
    throw new KeychainError(
      kind === 'ims'
        ? 'An Adobe credential is only for Adobe Commerce as a Cloud Service.'
        : 'Adobe Commerce as a Cloud Service only takes an Adobe credential (--kind ims).',
    );
  const name = who?.trim() ?? '';
  if (needsWho(kind) !== (name !== ''))
    throw new KeychainError(
      needsWho(kind)
        ? `A stored sign-in of the kind ${kind} needs ${kind === 'admin' ? 'the user name' : 'the client id'}.`
        : `A stored sign-in of the kind ${kind} takes no user name and no client id.`,
    );
  return { kind, url: address.url, ...(name === '' ? {} : { who: name }) };
}

function encode(binding: Binding, secrets: Readonly<Record<string, string>>): string {
  return Buffer.from(JSON.stringify({ v: 1, ...binding, secrets }), 'utf8').toString('base64url');
}

function decode(name: string, value: string): StoredSignIn {
  const damaged = new KeychainError(
    `The keychain item "${name}" was not stored by storeadmin-bridge, or it is damaged. Store it again with "storeadmin-bridge keychain store".`,
  );
  let item: Record<string, unknown>;
  try {
    item = JSON.parse(Buffer.from(value.trim(), 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    // The parse error would quote the content: it is dropped.
    throw damaged;
  }
  const { v, kind, url, who, secrets } = item ?? {};
  if (v !== 1 || !(KINDS as readonly unknown[]).includes(kind) || typeof url !== 'string') throw damaged;
  const known = kind as SecretKind;
  if (needsWho(known) !== (typeof who === 'string') || secrets === null || typeof secrets !== 'object')
    throw damaged;
  const held = secrets as Record<string, unknown>;
  const out: Record<string, Secret> = {};
  for (const field of FIELDS[known]) {
    const secret = held[field];
    if (typeof secret !== 'string' || secret === '') throw damaged;
    out[field] = new Secret(secret);
  }
  return { kind: known, url, ...(typeof who === 'string' ? { who } : {}), secrets: out };
}

export type KeychainOptions = Partial<BackendOptions>;

export class Keychain {
  readonly #options: KeychainOptions;
  #backend: Backend | undefined;

  constructor(options: KeychainOptions = {}) {
    this.#options = options;
  }

  /** Made on first use, so a configuration without references never looks for a keychain. */
  #store(): Backend {
    this.#backend ??= backendFor({
      platform: process.platform,
      env: process.env,
      run: spawnRunner,
      uid: process.getuid?.(),
      ...this.#options,
    });
    return this.#backend;
  }

  get label(): string {
    return this.#store().label;
  }

  read(name: string): StoredSignIn | undefined {
    const value = this.#store().get(itemName(name));
    return value === undefined ? undefined : decode(name, value);
  }

  write(name: string, binding: Binding, secrets: Readonly<Record<string, string>>): void {
    itemName(name);
    const kept: Record<string, string> = {};
    for (const field of FIELDS[binding.kind]) {
      const secret = secrets[field] ?? '';
      // A password may have spaces; a key or a token never has one, so one there is a pasting mistake.
      const wrong = binding.kind === 'admin' ? /\p{Cc}/u : /[\s\p{Cc}]/u;
      if (secret === '' || wrong.test(secret))
        throw new KeychainError('A secret is empty or contains spaces or control characters.');
      if (secret.startsWith(KEYCHAIN_PREFIX))
        throw new KeychainError('A secret is a keychain reference itself: give the secret.');
      kept[field] = secret;
    }
    const value = encode(binding, kept);
    if (value.length > MAX_ITEM_BYTES)
      throw new KeychainError('The sign-in is too long to be stored in the keychain.');
    const store = this.#store();
    store.set(name, value);
    // Read back: not every tool reports a failed write.
    if (store.get(name)?.trim() !== value)
      throw new KeychainError(
        `The ${store.label} did not keep the item. It may be locked, or access may have been denied.`,
      );
  }

  delete(name: string): boolean {
    return this.#store().remove(itemName(name));
  }
}

/** Says why a stored sign-in may not be used for this one, or hands out its secrets. */
export function releaseFor(
  name: string,
  label: string,
  item: StoredSignIn | undefined,
  expected: Binding,
): Readonly<Record<string, Secret>> {
  if (item === undefined)
    throw new KeychainError(
      `There is no sign-in "${name}" in the ${label}. Store it with "storeadmin-bridge keychain store ${name} --url <store>".`,
    );
  const differs =
    item.url !== expected.url
      ? 'store address'
      : item.kind !== expected.kind
        ? 'kind of credential'
        : item.who !== expected.who
          ? expected.kind === 'admin'
            ? 'user name'
            : 'client id'
          : undefined;
  if (differs !== undefined)
    throw new KeychainError(
      `The sign-in "${name}" was stored for another ${differs}, so it is not used. Run "storeadmin-bridge keychain check ${name}" to see what it was stored for, and store it again if the change is intended.`,
    );
  return item.secrets;
}
