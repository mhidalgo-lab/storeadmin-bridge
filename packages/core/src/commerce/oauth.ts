// SPDX-License-Identifier: Apache-2.0
// OAuth 1.0a signature of a request (RFC 5849) with HMAC-SHA256, on Web Crypto only.
import type { Clock, Random } from '../context.ts';
import type { Credential } from './connection.ts';

export type Query = ReadonlyArray<readonly [name: string, value: string]>;

/** RFC 3986 encoding, stricter than `encodeURIComponent`. */
export const percentEncode = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export const encodeQuery = (query: Query): string =>
  query.map(([k, v]) => `${percentEncode(k)}=${percentEncode(v)}`).join('&');

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface SignInput {
  readonly method: string;
  /** The address without its query. */
  readonly url: string;
  readonly query: Query;
  readonly credential: Extract<Credential, { kind: 'oauth' }>;
  readonly clock: Clock;
  readonly random: Random;
}

/** The `Authorization` header. Every call makes a new nonce: a signature is never sent twice. */
export async function oauthHeader(i: SignInput): Promise<string> {
  const oauth: Array<[string, string]> = [
    ['oauth_consumer_key', i.credential.consumerKey.reveal()],
    ['oauth_nonce', Array.from(i.random.bytes(16), (b) => b.toString(16).padStart(2, '0')).join('')],
    ['oauth_signature_method', 'HMAC-SHA256'],
    ['oauth_timestamp', String(Math.floor(i.clock.now() / 1000))],
    ['oauth_token', i.credential.accessToken.reveal()],
    ['oauth_version', '1.0'],
  ];
  // Sorted by encoded name, then value. Sorting whole "name=value" texts gives another order when one name starts
  // with another one.
  const params = [...i.query, ...oauth]
    .map(([k, v]) => [percentEncode(k), percentEncode(v)] as const)
    .sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]))
    .map((p) => p.join('='))
    .join('&');
  const text = [i.method, i.url, params].map(percentEncode).join('&');
  const secret = [i.credential.consumerSecret, i.credential.accessTokenSecret]
    .map((s) => percentEncode(s.reveal()))
    .join('&');
  const utf8 = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    utf8.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(text)));
  oauth.push(['oauth_signature', btoa(String.fromCharCode(...mac))]);
  return `OAuth ${oauth.map(([k, v]) => `${percentEncode(k)}="${percentEncode(v)}"`).join(', ')}`;
}
