// SPDX-License-Identifier: Apache-2.0
// OAuth secrets (ADR-0020): authorization codes `sabc_`, access tokens `sabo_`, refresh tokens `sabr_` and DCR client
// secrets `sabs_`, each followed by 43 base64url characters (32 random bytes); stored only as their lower-case hex
// SHA-256 (`hashToken` of ../tokens.ts). A DCR client id is `dcr_` and 22 base64url characters (16 bytes).
import { type Random, webCryptoRandom } from '@storeadmin-bridge/core';
import { hex, toBase64Url } from '../base64url.ts';

export type OAuthSecretKind = 'code' | 'access' | 'refresh' | 'client_secret';

export const OAUTH_SECRET_PREFIXES: Readonly<Record<OAuthSecretKind, string>> = Object.freeze({
  code: 'sabc_',
  access: 'sabo_',
  refresh: 'sabr_',
  client_secret: 'sabs_',
});

export const OAUTH_CODE_TTL_MS: number = 5 * 60_000;
export const OAUTH_ACCESS_TTL_MS: number = 60 * 60_000;
export const OAUTH_REFRESH_TTL_MS: number = 30 * 24 * 60 * 60_000;
export const OAUTH_DEVICE_TTL_MS: number = 90 * 24 * 60 * 60_000;
export const OAUTH_REFRESH_GRACE_MS: number = 30_000;
export const OAUTH_REQUEST_TTL_MS: number = 10 * 60_000;
export const MAX_DCR_CLIENTS = 500;
/** The only scope. A requested scope grants nothing; unknown ones are ignored. */
export const OAUTH_SCOPE = 'store:read';
export const OAUTH_SCOPES_SUPPORTED: readonly string[] = [OAUTH_SCOPE];

const SECRET_PATTERN = /^(sabc_|sabo_|sabr_|sabs_)[A-Za-z0-9_-]{43}$/;
const DCR_CLIENT_ID_PATTERN = /^dcr_[A-Za-z0-9_-]{22}$/;
const KIND_OF_PREFIX: Readonly<Record<string, OAuthSecretKind>> = {
  sabc_: 'code',
  sabo_: 'access',
  sabr_: 'refresh',
  sabs_: 'client_secret',
};

export function newOAuthSecret(kind: OAuthSecretKind, random: Random = webCryptoRandom): string {
  return OAUTH_SECRET_PREFIXES[kind] + toBase64Url(random.bytes(32));
}

/** The kind of a well-formed OAuth secret; undefined for anything else (strict pattern, exact length). */
export function oauthSecretKind(text: string): OAuthSecretKind | undefined {
  if (text.length !== 48 || !SECRET_PATTERN.test(text)) return undefined;
  return KIND_OF_PREFIX[text.slice(0, 5)];
}

export function newDcrClientId(random: Random = webCryptoRandom): string {
  return `dcr_${toBase64Url(random.bytes(16))}`;
}

export const isDcrClientId = (text: string): boolean => DCR_CLIENT_ID_PATTERN.test(text);

/** The `hash` of an OAuth device row: the SHA-256 of 32 random bytes nobody keeps, so it can't be presented. */
export async function newDeviceHash(random: Random = webCryptoRandom): Promise<string> {
  const bytes = random.bytes(32) as Uint8Array<ArrayBuffer>;
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}
