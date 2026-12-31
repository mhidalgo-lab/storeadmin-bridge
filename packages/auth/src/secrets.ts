// SPDX-License-Identifier: Apache-2.0
// What is sealed for a credential: one JSON text with the secret values of its kind. Anything else is refused when it
// is opened, and no message ever repeats a value.
import {
  type Credential,
  imsProblem,
  MAX_IMS_TOKEN_CHARS,
  type Random,
  Secret,
  webCryptoRandom,
} from '@storeadmin-bridge/core';
import type {
  AuthKind,
  CredentialRecord,
  PersonalAuthKind,
  PersonalCredentialRecord,
  SealedSecret,
} from '@storeadmin-bridge/storage';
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
  | { readonly kind: 'admin'; readonly password: string }
  | {
      readonly kind: 'ims' | 'ims-app';
      readonly clientId: string;
      readonly clientSecret: string;
      readonly orgId: string;
    };

/** Those of a person's own store login. Never a password: `login` and `ims-login` are the token a sign-in gave. */
export type PersonalSecrets =
  | Extract<CredentialSecrets, { readonly kind: 'oauth' | 'bearer' }>
  | { readonly kind: 'login'; readonly token: string }
  | {
      readonly kind: 'ims-login';
      readonly clientId: string;
      readonly orgId: string;
      readonly token: string;
    };

export const MAX_SECRET_CHARS = 4_096;

const FIELDS: Readonly<Record<AuthKind | PersonalAuthKind, readonly string[]>> = {
  oauth: ['consumerKey', 'consumerSecret', 'accessToken', 'accessTokenSecret'],
  bearer: ['token'],
  admin: ['password'],
  login: ['token'],
  ims: ['clientId', 'clientSecret', 'orgId'],
  'ims-app': ['clientId', 'clientSecret', 'orgId'],
  'ims-login': ['clientId', 'orgId', 'token'],
};
const longest = (kind: string, field: string): number =>
  kind === 'ims-login' && field === 'token' ? MAX_IMS_TOKEN_CHARS : MAX_SECRET_CHARS;

const malformed = (): KeyError =>
  new KeyError(
    'malformed',
    'A stored credential does not hold what its kind needs.',
    'Enter the secret of the credential again.',
  );

/** Exactly the fields of the kind, each a text of 1 to 4096 characters; the token of an Adobe ID may be longer. */
function checked(value: unknown, kind: AuthKind | PersonalAuthKind): Record<string, string> {
  const fields = Object.hasOwn(FIELDS, kind) ? FIELDS[kind] : undefined;
  if (fields === undefined || value === null || typeof value !== 'object') throw malformed();
  const o = value as Record<string, unknown>;
  if (Object.keys(o).length !== fields.length + 1 || o['kind'] !== kind) throw malformed();
  for (const f of fields) {
    const v = o[f];
    if (typeof v !== 'string' || v.length === 0 || v.length > longest(kind, f)) throw malformed();
  }
  // Both become headers of a request.
  if (kind.startsWith('ims') && imsProblem(String(o['clientId']), String(o['orgId'])) !== undefined)
    throw malformed();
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

/** What a person's own login belongs to: also to the person and the workspace, so that no other row can carry it. */
export interface PersonalBinding {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly storeId: string;
  readonly storeUrl: string;
  readonly authKind: PersonalAuthKind;
  /** `login` only. */
  readonly username?: string;
}

export function personalAad(b: PersonalBinding): string {
  return JSON.stringify([
    'sab-personal:v1',
    b.id,
    b.workspaceId,
    b.userId,
    b.storeId,
    b.storeUrl,
    b.authKind,
    b.username ?? null,
  ]);
}

/** The last characters of what can be shown of a secret. */
const hintOf = (s: Record<string, string>): string =>
  new Secret(s['clientId'] ?? s['accessToken'] ?? s['token'] ?? '').hint();

/** Seals a new secret, and says what the record keeps beside it. */
export async function sealCredential(
  keyring: Keyring,
  binding: Omit<CredentialBinding, 'authKind'>,
  secrets: CredentialSecrets,
  random: Random = webCryptoRandom,
): Promise<{ readonly authKind: AuthKind; readonly sealed: SealedSecret; readonly hint: string }> {
  const s = checked(secrets, secrets.kind);
  return {
    authKind: secrets.kind,
    sealed: await seal(
      keyring,
      JSON.stringify(s),
      credentialAad({ ...binding, authKind: secrets.kind }),
      random,
    ),
    hint: hintOf(s),
  };
}

export async function sealPersonal(
  keyring: Keyring,
  binding: Omit<PersonalBinding, 'authKind'>,
  secrets: PersonalSecrets,
  random: Random = webCryptoRandom,
): Promise<{ readonly authKind: PersonalAuthKind; readonly sealed: SealedSecret; readonly hint: string }> {
  const s = checked(secrets, secrets.kind);
  const aad = personalAad({ ...binding, authKind: secrets.kind });
  return {
    authKind: secrets.kind,
    sealed: await seal(keyring, JSON.stringify(s), aad, random),
    hint: hintOf(s),
  };
}

/** Opens a person's own login. Fails with a KeyError, also when the row was made for somebody else. */
export async function openPersonal(
  keyring: Keyring,
  record: Omit<PersonalBinding, 'storeUrl'> & Pick<PersonalCredentialRecord, 'sealed' | 'expiresAt'>,
  storeUrl: string,
): Promise<Credential> {
  const opened = await unseal(keyring, record.sealed, personalAad({ ...record, storeUrl }));
  return credentialOf(opened, record.authKind, record.username, record.expiresAt);
}

/** The Adobe app of a store, for the sign-in of a person. Fails with a KeyError, also for any other kind. */
export async function openImsApp(
  keyring: Keyring,
  record: Pick<CredentialRecord, 'id' | 'storeId' | 'authKind' | 'sealed' | 'username'>,
  storeUrl: string,
): Promise<{ readonly clientId: string; readonly clientSecret: Secret; readonly orgId: string }> {
  if (record.authKind !== 'ims-app') throw malformed();
  const opened = await unseal(keyring, record.sealed, credentialAad({ ...record, storeUrl }));
  const s = parsed(opened, 'ims-app');
  return {
    clientId: s['clientId'] as string,
    clientSecret: new Secret(s['clientSecret'] as string),
    orgId: s['orgId'] as string,
  };
}

/** Opens the secret of a record into what a core connection signs in with. Fails with a KeyError. */
export async function openCredential(
  keyring: Keyring,
  record: Pick<CredentialRecord, 'id' | 'storeId' | 'authKind' | 'sealed' | 'username'>,
  storeUrl: string,
): Promise<Credential> {
  const opened = await unseal(keyring, record.sealed, credentialAad({ ...record, storeUrl }));
  return credentialOf(opened, record.authKind, record.username);
}

function parsed(opened: Secret, kind: AuthKind | PersonalAuthKind): Record<string, string> {
  let value: unknown;
  try {
    value = JSON.parse(opened.reveal());
  } catch {
    throw malformed();
  }
  return checked(value, kind);
}

function credentialOf(
  opened: Secret,
  kind: AuthKind | PersonalAuthKind,
  username: string | undefined,
  expiresAt?: number,
): Credential {
  const s = parsed(opened, kind);
  const secret = (k: string) => new Secret(s[k] as string);
  switch (kind) {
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
      if (!username) throw malformed();
      return { kind: 'admin', username, password: secret('password') };
    case 'login':
      if (!username) throw malformed();
      return { kind: 'admin', username, token: secret('token') };
    case 'ims':
      return {
        kind: 'ims',
        clientId: s['clientId'] as string,
        orgId: s['orgId'] as string,
        clientSecret: secret('clientSecret'),
      };
    case 'ims-login':
      return {
        kind: 'ims',
        clientId: s['clientId'] as string,
        orgId: s['orgId'] as string,
        token: secret('token'),
        ...(expiresAt === undefined ? {} : { until: Math.floor(expiresAt / 1000) }),
      };
    case 'ims-app':
      // It is for the sign-in of people (openImsApp), never for a connection.
      throw malformed();
  }
}
