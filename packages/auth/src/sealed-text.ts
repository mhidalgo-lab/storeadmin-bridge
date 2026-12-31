// SPDX-License-Identifier: Apache-2.0
// Short-lived sealed text: AES-GCM under a key derived with HKDF-SHA256 from a master key, one `info` for each purpose,
// the context as additional data and the expiry inside the plaintext. Text: `v<key version>.<iv>.<ciphertext>`.
// Used by the sign-in state and by OAuth. Package-internal.
import { fromBase64Url, toBase64Url } from './base64url.ts';
import { deriveKeyFor, type Keyring } from './keyring.ts';

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });
const CACHE = new WeakMap<Keyring, Map<string, CryptoKey>>();

export async function derivedKey(
  keyring: Keyring,
  version: number,
  info: string,
  kind: 'aes' | 'hmac',
): Promise<CryptoKey> {
  let byInfo = CACHE.get(keyring);
  if (byInfo === undefined) {
    byInfo = new Map();
    CACHE.set(keyring, byInfo);
  }
  const id = `${kind}:${version}:${info}`;
  const have = byInfo.get(id);
  if (have !== undefined) return have;
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode(info) },
    deriveKeyFor(keyring, version),
    kind === 'aes' ? { name: 'AES-GCM', length: 256 } : { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    kind === 'aes' ? ['encrypt', 'decrypt'] : ['sign'],
  );
  byInfo.set(id, key);
  return key;
}

export async function sealText(
  keyring: Keyring,
  info: string,
  context: string,
  payload: unknown,
  expiresAt: number,
): Promise<string> {
  const version = keyring.current.version;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(`${info}:${context}`) },
      await derivedKey(keyring, version, info, 'aes'),
      enc.encode(JSON.stringify({ exp: expiresAt, p: payload })),
    ),
  );
  return `v${version}.${toBase64Url(iv)}.${toBase64Url(ct)}`;
}

/** The payload of a live, untampered text; undefined for anything else. Never throws. */
export async function openText(
  keyring: Keyring,
  info: string,
  context: string,
  text: string | undefined,
  now: number,
  maxLength: number,
): Promise<unknown> {
  if (typeof text !== 'string' || text.length > maxLength) return undefined;
  // One spelling of the version only, so that one sealed blob has one text.
  const m = /^v([1-9]\d{0,6})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22,})$/.exec(text);
  if (!m) return undefined;
  const iv = fromBase64Url(m[2] as string);
  const ct = fromBase64Url(m[3] as string);
  if (iv === undefined || ct === undefined || iv.length !== 12) return undefined;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(`${info}:${context}`) },
      await derivedKey(keyring, Number(m[1]), info, 'aes'),
      ct,
    );
    const v = JSON.parse(dec.decode(plain)) as { exp?: unknown; p?: unknown };
    return typeof v.exp === 'number' && now < v.exp ? v.p : undefined;
  } catch {
    return undefined;
  }
}
