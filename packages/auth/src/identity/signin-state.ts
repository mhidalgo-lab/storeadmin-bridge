// SPDX-License-Identifier: Apache-2.0
// The state between the redirect to a provider and its callback, in a sealed cookie (ADR-0019): AES-GCM under a key
// derived with HKDF-SHA256 from the master key, so a visitor causes no storage write. It expires in ten minutes and the
// callback clears it; a copy replayed within them meets the provider's one-time code. Text: `v<key version>.<iv>.<ct>`.
import { fromBase64Url, toBase64Url } from '../base64url.ts';
import { deriveKeyFor, type Keyring } from '../keyring.ts';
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

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });
const DERIVED = new WeakMap<Keyring, Map<number, CryptoKey>>();

async function stateKey(keyring: Keyring, version: number): Promise<CryptoKey> {
  let byVersion = DERIVED.get(keyring);
  if (byVersion === undefined) {
    byVersion = new Map();
    DERIVED.set(keyring, byVersion);
  }
  const have = byVersion.get(version);
  if (have !== undefined) return have;
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode(SIGNIN_STATE_INFO) },
    deriveKeyFor(keyring, version),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  byVersion.set(version, key);
  return key;
}

const aad = (): Uint8Array<ArrayBuffer> => enc.encode(`${SIGNIN_STATE_INFO}:signin`);

/** Seals the state of a started sign-in; it opens until `now + SIGNIN_STATE_TTL_MS`. */
export async function sealSigninState(keyring: Keyring, state: SigninState, now: number): Promise<string> {
  const version = keyring.current.version;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = enc.encode(JSON.stringify({ exp: now + SIGNIN_STATE_TTL_MS, p: state }));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad() },
      await stateKey(keyring, version),
      plain,
    ),
  );
  return `v${version}.${toBase64Url(iv)}.${toBase64Url(ct)}`;
}

/** The content of a live, untampered cookie; undefined for anything else. Never throws. */
async function unsealState(keyring: Keyring, text: string, now: number): Promise<SigninState | undefined> {
  if (text.length > 4096) return undefined;
  const m = /^v(\d{1,7})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22,})$/.exec(text);
  if (!m) return undefined;
  const iv = fromBase64Url(m[2] as string);
  const ct = fromBase64Url(m[3] as string);
  if (iv === undefined || ct === undefined || iv.length !== 12) return undefined;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad() },
      await stateKey(keyring, Number(m[1])),
      ct,
    );
    const v = JSON.parse(dec.decode(plain)) as { exp?: unknown; p?: SigninState };
    return typeof v.exp === 'number' && now < v.exp ? v.p : undefined;
  } catch {
    return undefined;
  }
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
  const held = await unsealState(keyring, cookie, now);
  if (held === undefined || held.provider !== callback.provider) return undefined;
  return timingSafeEqualHex(await hashToken(callback.state), await hashToken(held.state)) ? held : undefined;
}
