// SPDX-License-Identifier: Apache-2.0
// Sealed blobs of the OAuth flow (ADR-0020): the authorization request held in the consent form's hidden field, and the
// token pair kept for a concurrent refresh. Each is bound to its context. Opening never throws.
import type { Keyring } from '../keyring.ts';
import { openText, sealText } from '../sealed-text.ts';
import { OAUTH_REFRESH_GRACE_MS, OAUTH_REQUEST_TTL_MS } from './tokens.ts';

export const OAUTH_REQUEST_INFO = 'storeadmin-bridge oauth-request v1';
export const OAUTH_GRACE_INFO = 'storeadmin-bridge oauth-grace v1';

const MAX_SEALED_LENGTH = 8192;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Seals the parsed authorization request for the consent form; bound to the session, open for 10 minutes. */
export function sealAuthorizationRequest(
  keyring: Keyring,
  payload: Record<string, unknown>,
  sessionId: string,
  now: number,
): Promise<string> {
  return sealText(keyring, OAUTH_REQUEST_INFO, sessionId, payload, now + OAUTH_REQUEST_TTL_MS);
}

export async function openAuthorizationRequest(
  keyring: Keyring,
  text: string | undefined,
  sessionId: string,
  now: number,
): Promise<Record<string, unknown> | undefined> {
  const p = await openText(keyring, OAUTH_REQUEST_INFO, sessionId, text, now, MAX_SEALED_LENGTH);
  return isRecord(p) ? p : undefined;
}

export interface GracePair {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessExpiresAt: number;
  readonly refreshExpiresAt: number;
}

/** Seals the new token pair onto the rotated refresh row; bound to the old token's hash, open for 30 seconds. */
export function sealGrace(
  keyring: Keyring,
  pair: GracePair,
  oldRefreshHash: string,
  now: number,
): Promise<string> {
  const { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt } = pair;
  return sealText(
    keyring,
    OAUTH_GRACE_INFO,
    oldRefreshHash,
    { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt },
    now + OAUTH_REFRESH_GRACE_MS,
  );
}

export async function openGrace(
  keyring: Keyring,
  text: string | undefined,
  oldRefreshHash: string,
  now: number,
): Promise<GracePair | undefined> {
  const p = await openText(keyring, OAUTH_GRACE_INFO, oldRefreshHash, text, now, MAX_SEALED_LENGTH);
  if (!isRecord(p)) return undefined;
  const { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt } = p;
  if (
    typeof accessToken !== 'string' ||
    typeof refreshToken !== 'string' ||
    typeof accessExpiresAt !== 'number' ||
    typeof refreshExpiresAt !== 'number'
  ) {
    return undefined;
  }
  return { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt };
}
