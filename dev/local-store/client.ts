// SPDX-License-Identifier: Apache-2.0
// A signed client for the local stores: OAuth 1.0a as an integration. Never prints a credential.
import { readFileSync } from 'node:fs';

/** `node <script> commerce` uses the Adobe Commerce store; the default is Mage-OS. */
export const edition: 'mageos' | 'commerce' = process.argv.includes('commerce') ? 'commerce' : 'mageos';
export const file = edition === 'commerce' ? '.env.commerce' : '.env';

const env = Object.fromEntries(
  [file, `${file}.credentials`].flatMap((f) =>
    readFileSync(new URL(f, import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  ),
) as Record<string, string>;
export const need = (name: string): string => {
  const v = env[name];
  if (!v) throw new Error(`${name} is missing: run ./setup.sh`);
  return v;
};
export const base = `http://localhost:${need('STORE_PORT')}`;

/** RFC 3986 encoding, as OAuth 1.0a requires. */
const enc = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

async function oauthHeader(method: string, url: URL): Promise<string> {
  const oauth: Record<string, string> = {
    oauth_consumer_key: need('LOCAL_CONSUMER_KEY'),
    oauth_nonce: crypto.randomUUID().replaceAll('-', ''),
    oauth_signature_method: 'HMAC-SHA256',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: need('LOCAL_ACCESS_TOKEN'),
    oauth_version: '1.0',
  };
  const params = [...url.searchParams, ...Object.entries(oauth)]
    .map(([k, v]) => `${enc(k)}=${enc(v)}`)
    .sort()
    .join('&');
  const text = `${method}&${enc(url.origin + url.pathname)}&${enc(params)}`;
  const secret = `${enc(need('LOCAL_CONSUMER_SECRET'))}&${enc(need('LOCAL_ACCESS_TOKEN_SECRET'))}`;
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    bytes.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes.encode(text)));
  oauth['oauth_signature'] = btoa(String.fromCharCode(...mac));
  return `OAuth ${Object.entries(oauth)
    .map(([k, v]) => `${enc(k)}="${enc(v)}"`)
    .join(', ')}`;
}

export type Auth = 'oauth' | 'bearer' | 'none';
export interface Answer {
  readonly status: number;
  readonly ms: number;
  readonly bytes: number;
  readonly headers: Headers;
  readonly body: unknown;
}

/** Any method: seed.ts fills the throwaway store. Everything else uses `get`. */
export async function call(
  method: string,
  path: string,
  auth: Auth = 'oauth',
  json?: unknown,
): Promise<Answer> {
  const url = new URL(path, base);
  const authorization =
    auth === 'oauth'
      ? await oauthHeader(method, url)
      : auth === 'bearer'
        ? `Bearer ${need('LOCAL_ACCESS_TOKEN')}`
        : undefined;
  const started = Date.now();
  const res = await fetch(url, {
    method,
    redirect: 'manual',
    headers: {
      accept: 'application/json',
      ...(json === undefined ? {} : { 'content-type': 'application/json' }),
      ...(authorization === undefined ? {} : { authorization }),
    },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: keep the text.
  }
  return { status: res.status, ms: Date.now() - started, bytes: text.length, headers: res.headers, body };
}

export const get = (path: string, auth: Auth = 'oauth'): Promise<Answer> => call('GET', path, auth);
