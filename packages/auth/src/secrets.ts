// SPDX-License-Identifier: Apache-2.0
// What is sealed for a credential: one JSON text with the secret values of its kind. Anything else is refused when it
// is opened, and no message ever repeats a value.
import { type Credential, type Random, Secret, webCryptoRandom } from '@storeadmin-bridge/core';
import type { AuthKind, CredentialRecord, SealedSecret } from '@storeadmin-bridge/storage';
import { KeyError, type Keyring } from './keyring.ts';
import { seal, unseal } from './seal.ts';

/** The secret values of a credential, as an admin gives them. The user name of an admin user is not one. */
export type CredentialSecrets =
  | {
      readonly kind: 'oauth';
      readonly consumerKey: string;
      readonly consumerSecret: string;
      readonly accessToken: string;
      readonly accessTokenSecret: string;
    }
  | { readonly kind: 'bearer'; readonly token: string }
  | { readonly kind: 'admin'; readonly password: string };

export const MAX_SECRET_CHARS = 4_096;

const FIELDS: Readonly<Record<AuthKind, readonly string[]>> = {
  oauth: ['consumerKey', 'consumerSecret', 'accessToken', 'accessTokenSecret'],
  bearer: ['token'],
  admin: ['password'],
};

const malformed = (): KeyError =>
  new KeyError(
    'malformed',
    'A stored credential does not hold what its kind needs.',
    'Enter the secret of the credential again.',
  );

/** Exactly the fields of the kind, each a text of 1 to 4096 characters. */
function checked(value: unknown, kind: AuthKind): Record<string, string> {
  const fields = Object.hasOwn(FIELDS, kind) ? FIELDS[kind] : undefined;
  if (fields === undefined || value === null || typeof value !== 'object') throw malformed();
  const o = value as Record<string, unknown>;
  if (Object.keys(o).length !== fields.length + 1 || o['kind'] !== kind) throw malformed();
  for (const f of fields) {
    const v = o[f];
    if (typeof v !== 'string' || v.length === 0 || v.length > MAX_SECRET_CHARS) throw malformed();
  }
  return o as Record<string, string>;
}

/** Everything a sealed secret belongs to. `id` is the credential's, chosen before it is stored. */
export interface CredentialBinding {
  readonly id: string;
  readonly storeId: string;
  /** The address of the store, as it is stored. */
  readonly storeUrl: string;
  readonly authKind: AuthKind;
  /** `admin` only. */
  readonly username?: string;
}

/**
 * The associated data of a sealed secret. All of it is bound, so that somebody who can only write to the database cannot
 * send a stored secret to another address or sign in as another user with it. A JSON array, so that no value can run into
 * the next one; the tag names the version of this list.
 */
export function credentialAad(b: CredentialBinding): string {
  return JSON.stringify(['sab-credential:v1', b.id, b.storeId, b.storeUrl, b.authKind, b.username ?? null]);
}

/** Seals a new secret, and says what the record keeps beside it. */
export async function sealCredential(
  keyring: Keyring,
  binding: Omit<CredentialBinding, 'authKind'>,
  secrets: CredentialSecrets,
  random: Random = webCryptoRandom,
): Promise<{ readonly authKind: AuthKind; readonly sealed: SealedSecret; readonly hint: string }> {
  const s = checked(secrets, secrets.kind);
  const shown = secrets.kind === 'oauth' ? s['accessToken'] : secrets.kind === 'bearer' ? s['token'] : '';
  return {
    authKind: secrets.kind,
    sealed: await seal(
      keyring,
      JSON.stringify(s),
      credentialAad({ ...binding, authKind: secrets.kind }),
      random,
    ),
    hint: new Secret(shown ?? '').hint(),
  };
}

/** Opens the secret of a record into what a core connection signs in with. Fails with a KeyError. */
export async function openCredential(
  keyring: Keyring,
  record: Pick<CredentialRecord, 'id' | 'storeId' | 'authKind' | 'sealed' | 'username'>,
  storeUrl: string,
): Promise<Credential> {
  const opened = await unseal(keyring, record.sealed, credentialAad({ ...record, storeUrl }));
  let value: unknown;
  try {
    value = JSON.parse(opened.reveal());
  } catch {
    throw malformed();
  }
  const s = checked(value, record.authKind);
  const secret = (k: string) => new Secret(s[k] as string);
  switch (record.authKind) {
    case 'oauth':
      return {
        kind: 'oauth',
        consumerKey: secret('consumerKey'),
        consumerSecret: secret('consumerSecret'),
        accessToken: secret('accessToken'),
        accessTokenSecret: secret('accessTokenSecret'),
      };
    case 'bearer':
      return { kind: 'bearer', token: secret('token') };
    case 'admin':
      if (record.username === undefined || record.username === '') throw malformed();
      return { kind: 'admin', username: record.username, password: secret('password') };
  }
}
