// SPDX-License-Identifier: Apache-2.0
// A client for a hosted store (P0-04): GET requests only, one at a time. Reads .env.staging. Its scripts print statuses,
// sizes, times and header names, never the address, a credential or store data.
import { readFileSync } from 'node:fs';

const env = Object.fromEntries(
  readFileSync(new URL('../../.env.staging', import.meta.url), 'utf8')
    .split('\n')
    .filter((l) => /^STAGING_\w+=/.test(l))
    .map((l) => {
      const v = l.slice(l.indexOf('=') + 1).trim();
      return [l.slice(0, l.indexOf('=')), v.replace(/^(["'])(.*)\1$/, '$2')];
    }),
) as Record<string, string>;
const need = (k: string): string => {
  const v = env[`STAGING_${k}`];
  if (!v) throw new Error(`STAGING_${k} is empty`);
  return v;
};
export const given = new URL(need('URL'));
if (given.protocol !== 'https:') throw new Error('STAGING_URL must start with https://');
export const base = given.origin + given.pathname.replace(/\/+$/, '');

const enc = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const byKey = (a: string[], b: string[]): number =>
  (a[0] as string) < (b[0] as string) ? -1 : (a[0] as string) > (b[0] as string) ? 1 : 0;

async function sign(address: string, query: Array<[string, string]>, token: string): Promise<string> {
  const oauth: Record<string, string> = {
    oauth_consumer_key: need('CONSUMER_KEY'),
    oauth_nonce: crypto.randomUUID().replaceAll('-', ''),
    oauth_signature_method: 'HMAC-SHA256',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: token,
    oauth_version: '1.0',
  };
  const all = [...query, ...Object.entries(oauth)].map(([k, v]) => [enc(k), enc(v)]).sort(byKey);
  const text = `GET&${enc(address)}&${enc(all.map((p) => p.join('=')).join('&'))}`;
  const utf8 = new TextEncoder();
  const secret = `${enc(need('CONSUMER_SECRET'))}&${enc(need('ACCESS_TOKEN_SECRET'))}`;
  const algorithm = { name: 'HMAC', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey('raw', utf8.encode(secret), algorithm, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(text)));
  oauth['oauth_signature'] = btoa(String.fromCharCode(...mac));
  return `OAuth ${Object.entries(oauth)
    .map(([k, v]) => `${enc(k)}="${enc(v)}"`)
    .join(', ')}`;
}

type Auth = 'oauth' | 'bearer' | 'none' | 'invented';
export let sent = 0;
export async function get(path: string, query: Array<[string, string]> = [], auth: Auth = 'oauth') {
  sent++;
  const address = base + path;
  const qs = query.map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');
  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'storeadmin-bridge' };
  if (auth === 'bearer') headers['authorization'] = `Bearer ${need('ACCESS_TOKEN')}`;
  if (auth === 'oauth' || auth === 'invented')
    headers['authorization'] = await sign(
      address,
      query,
      auth === 'oauth' ? need('ACCESS_TOKEN') : 'x'.repeat(32),
    );
  const started = performance.now();
  try {
    const r = await fetch(qs ? `${address}?${qs}` : address, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    const firstByte = performance.now() - started;
    const text = await r.text();
    const ms = performance.now() - started;
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: r.status, headers: r.headers, bytes: text.length, firstByte, ms, body, text };
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause?.code ?? (e as Error).name;
    return {
      status: 0,
      headers: new Headers(),
      bytes: 0,
      firstByte: 0,
      ms: performance.now() - started,
      body: undefined,
      text: '',
      cause,
    };
  }
}
export type Answer = Awaited<ReturnType<typeof get>>;
export const show = (what: string, r: Answer, more = ''): void => {
  const kind =
    r.body !== undefined ? 'json' : /<html/i.test(r.text) ? 'html' : 'cause' in r ? r.cause : 'text';
  console.log(
    `${String(r.status).padStart(3)} ${what.padEnd(40)} ${String(Math.round(r.firstByte)).padStart(6)} / ${String(Math.round(r.ms)).padStart(6)} ms ${String(r.bytes).padStart(9)} B ${kind} ${more}`,
  );
};
// biome-ignore lint/suspicious/noExplicitAny: answers have no known type here.
export const any = (r: Answer): any => r.body;
export const page = (n: number): Array<[string, string]> => [['searchCriteria[pageSize]', String(n)]];
