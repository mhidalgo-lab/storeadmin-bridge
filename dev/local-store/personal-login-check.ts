// SPDX-License-Identifier: Apache-2.0
// A person's own store login, through the real panel form and the real MCP route, against a local store with two-factor
// sign-in. Gives the local admin user a new Google secret. Run after `pnpm build`:
// node dev/local-store/personal-login-check.ts [commerce]
import {
  generateMasterKey,
  hashToken,
  issueSession,
  loadKeyring,
  parseIdentityConfig,
} from '../../packages/auth/dist/index.mjs';
import {
  createLogger,
  DEFAULT_LIMITS,
  outboundFetch,
  systemClock,
  webCryptoRandom,
} from '../../packages/core/dist/index.mjs';
import { createApp, DEFAULT_RATE_LIMITS } from '../../packages/http-app/dist/index.mjs';
import { openSqliteStorage } from '../../packages/storage-sqlite/dist/index.mjs';
import { base, edition, need } from './client.ts';
import { oneTimeCode, setAdminSecret } from './one-time-code.ts';

const ORIGIN = 'https://bridge.example.com';
const storage = openSqliteStorage(':memory:');
await storage.migrate();
const logs: string[] = [];
const identity = parseIdentityConfig(
  { SAB_GITHUB_CLIENT_ID: 'local-check', SAB_GITHUB_CLIENT_SECRET: 'local-check' },
  { testMode: true },
);
const app = createApp({
  storage,
  keyring: await loadKeyring({ current: generateMasterKey(1) }),
  fetch: outboundFetch,
  clock: systemClock,
  random: webCryptoRandom,
  logger: createLogger({ sink: (line: string) => logs.push(line) }),
  bundledExtensions: [],
  config: {
    publicUrl: ORIGIN,
    testMode: true,
    allowedDomains: [],
    allowPrivateAddresses: true,
    limits: DEFAULT_LIMITS,
    concurrency: 3,
    maxRequestBytes: 1_048_576,
    requestTimeoutMs: 60_000,
    rateLimits: DEFAULT_RATE_LIMITS,
    auditRetentionDays: 90,
    identity,
  },
});

const now = Date.now();
const user = await storage.users.create({ name: 'Ada', email: 'ada@example.com', role: 'member' }, now);
const store = await storage.stores.create({ name: edition, url: base }, now);
const packs = ['catalog', 'orders'];
const workspace = await storage.workspaces.create(
  { slug: 'own', name: 'Own', storeId: store.id, mode: 'personal', packs, customerData: false },
  now,
);
await storage.grants.create(
  { workspaceId: workspace.id, userId: user.id, packs, extensions: [], customerData: false },
  now,
);
const bound = await storage.identities.bind(
  { userId: user.id, provider: 'github', subject: '1', email: user.email },
  now,
);
const issued = await issueSession(storage, {
  user,
  identity: bound,
  authenticatedAt: now,
  now,
  limits: { idleMs: identity.sessionIdleMs, maxMs: identity.sessionMaxMs },
  random: webCryptoRandom,
});
if (issued === undefined) throw new Error('no session');

const answers: string[] = [];
const cookie = `__Host-sab_session=${issued.cookieValue}`;
const page = '/account/workspaces/own';
async function get(path: string): Promise<string> {
  const text = await (await app.request(ORIGIN + path, { headers: { cookie } })).text();
  answers.push(text);
  return text;
}
async function submit(
  path: string,
  fields: Record<string, string>,
): Promise<{ status: number; text: string }> {
  const _csrf = /name="_csrf" value="([^"]+)"/.exec(await get(page))?.[1] ?? '';
  const res = await app.request(ORIGIN + path, {
    method: 'POST',
    headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf, ...fields }).toString(),
  });
  const text = await res.text();
  // The answer with the new token is the one place it may be in.
  if (!path.endsWith('/tokens')) answers.push(text);
  return { status: res.status, text };
}

let wrong = 0;
function check(what: string, ok: boolean, got: unknown): void {
  if (!ok) wrong++;
  console.log(`${ok ? 'ok   ' : 'WRONG'} ${edition}, ${what}: ${String(got)}`);
}

const made = await submit(`${page}/tokens`, { workspaceId: workspace.id, name: 'laptop' });
const token = /sab[a-z]?_[A-Za-z0-9_-]{43}/.exec(made.text)?.[0] ?? '';
check('makes a device token', token !== '', made.status);
async function call(): Promise<string> {
  const res = await app.request(`${ORIGIN}/w/own/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'search_products', arguments: { limit: 1 } },
    }),
  });
  return res.text();
}

setAdminSecret();
const password = need('ADMIN_PASSWORD');
const login = { authKind: 'login', username: 'admin', password };
check('a call before the login', (await call()).includes('SAB_SIGN_IN_REQUIRED'), 'asks to sign in');
const first = await submit(`${page}/login`, login);
check('without a code', first.status === 422 && first.text.includes('one-time code'), first.status);
const code = await oneTimeCode();
const second = await submit(`${page}/login`, { ...login, code });
check('with the code', second.status === 303, second.status);
const row = await storage.personalCredentials.get(workspace.id, user.id);
const hours = row?.expiresAt === undefined ? undefined : (row.expiresAt - Date.now()) / 3_600_000;
check('knows when the store ends it', hours !== undefined && hours > 0, `${hours?.toFixed(1)} h`);
const answer = await call();
check('a call after the login', !/"isError":true|"error":/.test(answer), answer.length);
const everything = [
  ...answers,
  ...logs,
  answer,
  JSON.stringify(row),
  JSON.stringify(await storage.audit.list()),
].join();
check(
  'password and token are nowhere',
  !everything.includes(password) && !everything.includes(token),
  'searched',
);
check(
  'only the hash of the token is stored',
  (await storage.access(await hashToken(token), 'own', Date.now())) !== undefined,
  'found by hash',
);
await storage.close();
process.exitCode = wrong === 0 ? 0 : 1;
