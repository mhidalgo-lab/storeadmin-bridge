// SPDX-License-Identifier: Apache-2.0
// The state between the redirect to a provider and its callback, in a sealed cookie (ADR-0019, sealed-text.ts), so a
// visitor causes no storage write. It expires in ten minutes and the
// callback clears it; a copy replayed within them meets the provider's one-time code.
import type { Keyring } from '../keyring.ts';
import { openText, sealText } from '../sealed-text.ts';
import { hashToken, timingSafeEqualHex } from '../tokens.ts';
import type { IdentityProviderId } from './types.ts';

export const SIGNIN_STATE_INFO: string = 'storeadmin-bridge signin-state v1';
/** How long a started sign-in may take. */
export const SIGNIN_STATE_TTL_MS: number = 10 * 60_000;
export const SIGNIN_COOKIE = '__Host-sab_signin';
export const INSECURE_SIGNIN_COOKIE = 'sab_signin';
export const signinCookieNameFor = (secure: boolean): string =>
  secure ? SIGNIN_COOKIE : INSECURE_SIGNIN_COOKIE;

export interface SigninState {
  readonly provider: IdentityProviderId;
  readonly state: string;
  readonly nonce: string;
  /** PKCE verifier. */
  readonly verifier: string;
  /** Our own path to go on to. The route checks that it is one. */
  readonly returnTo: string;
  readonly reauth: boolean;
}

/** Seals the state of a started sign-in; it opens until `now + SIGNIN_STATE_TTL_MS`. */
export function sealSigninState(keyring: Keyring, state: SigninState, now: number): Promise<string> {
  return sealText(keyring, SIGNIN_STATE_INFO, 'signin', state, now + SIGNIN_STATE_TTL_MS);
}

/**
 * The state a callback belongs to: the cookie is live, it was made for the provider of the callback path and it holds
 * the `state` the provider sent back. Undefined otherwise.
 */
export async function openSigninState(
  keyring: Keyring,
  cookie: string | undefined,
  callback: { readonly provider: string; readonly state: string | null },
  now: number,
): Promise<SigninState | undefined> {
  if (cookie === undefined || callback.state === null) return undefined;
  const held = (await openText(keyring, SIGNIN_STATE_INFO, 'signin', cookie, now, 4096)) as
    | SigninState
    | undefined;
  if (held === undefined || held.provider !== callback.provider) return undefined;
  return timingSafeEqualHex(await hashToken(callback.state), await hashToken(held.state)) ? held : undefined;
}
