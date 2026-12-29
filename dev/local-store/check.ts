// SPDX-License-Identifier: Apache-2.0
// Checks the local store with GET requests only. Prints statuses, sizes and names, never a credential.
import { readFileSync } from 'node:fs';

const env = Object.fromEntries(
  ['.env', '.env.credentials'].flatMap((f) =>
    readFileSync(new URL(f, import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  ),
) as Record<string, string>;
const need = (name: string): string => {
  const v = env[name];
  if (!v) throw new Error(`${name} is missing: run ./setup.sh`);
  return v;
};
const base = `http://localhost:${need('STORE_PORT')}`;

/** RFC 3986 encoding, as OAuth 1.0a requires. */
const enc = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

async function oauthHeader(url: URL): Promise<string> {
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
  const text = `GET&${enc(url.origin + url.pathname)}&${enc(params)}`;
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

type Auth = 'oauth' | 'bearer' | 'none';
async function get(path: string, auth: Auth) {
  const url = new URL(path, base);
  const authorization =
    auth === 'oauth'
      ? await oauthHeader(url)
      : auth === 'bearer'
        ? `Bearer ${need('LOCAL_ACCESS_TOKEN')}`
        : undefined;
  const started = Date.now();
  const res = await fetch(url, {
    redirect: 'manual',
    headers: { accept: 'application/json', ...(authorization === undefined ? {} : { authorization }) },
  });
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  console.log(
    `${res.status} ${auth.padEnd(6)} ${String(Date.now() - started).padStart(6)} ms ${String(text.length).padStart(9)} B  ${url.pathname}`,
  );
  return { status: res.status, body };
}

const page = 'searchCriteria[pageSize]=1&searchCriteria[currentPage]=1';
await get('/rest/V1/store/storeViews', 'oauth');
await get('/rest/V1/store/storeViews', 'bearer');
await get('/rest/V1/store/storeViews', 'none');
await get(`/rest/V1/orders?${page}`, 'oauth');

interface Schema {
  info?: { version?: string };
  paths?: Record<string, Record<string, { parameters?: Array<{ in: string }>; description?: string }>>;
  definitions?: Record<string, unknown>;
}
for (const auth of ['oauth', 'none'] as const) {
  const { body } = await get('/rest/all/schema?services=all', auth);
  const schema = (body ?? {}) as Schema;
  const paths = Object.entries(schema.paths ?? {});
  console.log(`  schema: ${paths.length} paths, ${Object.keys(schema.definitions ?? {}).length} definitions`);
  if (auth === 'none') continue;
  for (const [module, re] of [
    ['Cron Job Manager', /cron/i],
    ['Magefan Blog', /blog/i],
    ['Mage-OS RMA', /\/rma\b/i],
  ] as const) {
    const found = paths.filter(([p]) => re.test(p));
    console.log(`  ${module}: ${found.length} paths`);
    for (const [p, methods] of found) console.log(`    ${Object.keys(methods).join(',').toUpperCase()} ${p}`);
  }
}
