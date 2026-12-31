// SPDX-License-Identifier: Apache-2.0
// Client authentication of the token and revocation endpoints (RFC 6749 section 2.3).
import { type ClientAuthentication, hashToken, timingSafeEqualHex } from '@storeadmin-bridge/auth';
import type { OAuthClientRecord } from '@storeadmin-bridge/storage';
import type { OAuthKit } from './context.ts';

export type ClientCheck =
  | { readonly client: OAuthClientRecord }
  /** The answer is the same for both. `disabled`: it proved who it is, so nothing was guessed. */
  | { readonly refused: 'wrong' | 'disabled' };

/** Self-registered clients keep working while registration is off: it only stops new ones. */
export async function authenticateClient(kit: OAuthKit, auth: ClientAuthentication): Promise<ClientCheck> {
  const row = await kit.deps.storage.oauth.clients.byClientId(auth.clientId);
  // Hashed whether or not the client exists, so that the time does not tell.
  const presented = auth.method === 'none' ? undefined : await hashToken(auth.clientSecret);
  if (row === undefined || row.authMethod !== auth.method) return { refused: 'wrong' };
  if (
    presented !== undefined &&
    (row.secretHash === undefined || !timingSafeEqualHex(presented, row.secretHash))
  )
    return { refused: 'wrong' };
  return row.disabledAt === undefined ? { client: row } : { refused: 'disabled' };
}
