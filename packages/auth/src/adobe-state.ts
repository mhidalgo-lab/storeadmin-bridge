// SPDX-License-Identifier: Apache-2.0
// The state between the way to Adobe and the way back, when a person signs in to a store with their Adobe ID (ADR-0022).
// In a sealed cookie, as for the sign-in to this server (identity/signin-state.ts), and bound to the session that began.
import type { Keyring } from './keyring.ts';
import { openText, sealText } from './sealed-text.ts';
import { hashToken, timingSafeEqualHex } from './tokens.ts';

const INFO = 'storeadmin-bridge adobe-state v1';
export const ADOBE_STATE_TTL_MS: number = 10 * 60_000;

export interface AdobeState {
  readonly state: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly slug: string;
  /** The Adobe app they were sent to, as `<id>:<revision>`: a code is only good for that one. */
  readonly app: string;
}

export const sealAdobeState = (keyring: Keyring, held: AdobeState, now: number): Promise<string> =>
  sealText(keyring, INFO, 'adobe', held, now + ADOBE_STATE_TTL_MS);

/** What a person who comes back began with, or undefined: another state, session or person, or too late. */
export async function openAdobeState(
  keyring: Keyring,
  cookie: string | undefined,
  back: { readonly state: string | null; readonly userId: string; readonly sessionId: string },
  now: number,
): Promise<AdobeState | undefined> {
  if (cookie === undefined || back.state === null) return undefined;
  const held = (await openText(keyring, INFO, 'adobe', cookie, now, 4096)) as AdobeState | undefined;
  if (held === undefined || held.userId !== back.userId || held.sessionId !== back.sessionId)
    return undefined;
  return timingSafeEqualHex(await hashToken(back.state), await hashToken(held.state)) ? held : undefined;
}
