// SPDX-License-Identifier: Apache-2.0
// The team server for tests: sqlite in memory, the invented shop behind an injected fetch, and functions that add what
// an owner and an admin would. Used by these tests, the isolation suite and the admin API tests. No network.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  type CredentialSecrets,
  generateMasterKey,
  hashToken,
  type Keyring,
  loadKeyring,
  newToken,
  parseIdentityConfig,
  sealCredential,
} from '@storeadmin-bridge/auth';
import {
  createLogger,
  DEFAULT_LIMITS,
  type FetchLike,
  parseExtension,
  webCryptoRandom,
} from '@storeadmin-bridge/core';
import {
  type AccessRow,
  type GrantRecord,
  newId,
  type Storage,
  type TokenKind,
  type UserRole,
  type WorkspaceRecord,
} from '@storeadmin-bridge/storage';
import { openSqliteStorage } from '@storeadmin-bridge/storage-sqlite';
import type { FakeRequest, Handler } from '../../core/test/harness/fake-store.ts';
import { type Shop, shopData, shopHandler } from '../../core/test/harness/shop.ts';
import {
  type AppConfig,
  type AppDeps,
  type AppServices,
  createApp,
  createAppServices,
  DEFAULT_RATE_LIMITS,
} from '../src/index.ts';

export const PUBLIC_URL = 'https://bridge.example.com';
export const STORE_URL = 'https://store.example.com';

export const SECRETS: CredentialSecrets = {
  kind: 'oauth',
  consumerKey: 'consumer-key-of-the-test',
  consumerSecret: 'consumer-secret-of-the-test',
  accessToken: 'access-token-of-the-test',
  accessTokenSecret: 'token-secret-of-the-test',
};

export interface TestOptions {
  readonly config?: Partial<AppConfig>;
  readonly shop?: Shop;
  /** Answers before the shop does. */
  readonly handler?: Handler;
  readonly deps?: Partial<AppDeps>;
  /** The `SAB_*` variables of a sign-in: the app then has the panel. */
  readonly identity?: Readonly<Record<string, string>>;
  /** The clock stands still until `advance`, so that limits can be tested to the millisecond. */
  readonly frozen?: boolean;
  /** In place of the registries of the app: how the tests add a write tool of their own. */
  readonly registries?: AppServices['registries'];
  /** A database file and its key, for two apps on one database. Default: memory, and a new key. */
  readonly database?: { readonly path: string; readonly keyring: Keyring };
}

export interface Person {
  readonly userId: string;
  readonly workspace: WorkspaceRecord;
  readonly grant: GrantRecord;
  readonly token: string;
  readonly tokenId: string;
}

export interface TestApp {
  readonly app: ReturnType<typeof createApp>;
  readonly deps: AppDeps;
  readonly services: AppServices;
  readonly storage: Storage;
  readonly keyring: Keyring;
  /** Requests that reached a store. */
  readonly requests: FakeRequest[];
  /** JSON lines of the log. */
  readonly logs: string[];
  /** Moves the clock of the app. */
  advance(ms: number): void;
  addUser(name?: string, role?: UserRole): Promise<string>;
  addStore(name?: string, url?: string): Promise<string>;
  addCredential(storeId: string, secrets?: CredentialSecrets, username?: string): Promise<string>;
  addWorkspace(slug: string, over?: Partial<WorkspaceRecord>): Promise<WorkspaceRecord>;
  /** Installs a manifest and returns its digest. */
  addExtension(yaml: string): Promise<string>;
  enableExtension(workspaceId: string, digest: string): Promise<void>;
  addGrant(workspaceId: string, userId: string, over?: Partial<GrantRecord>): Promise<GrantRecord>;
  addToken(
    userId: string,
    workspaceId?: string,
    kind?: TokenKind,
  ): Promise<{ token: string; tokenId: string }>;
  /** A user with a grant and a device token on a new workspace (or on the one given). */
  person(slugOrWorkspace?: string | WorkspaceRecord, grant?: Partial<GrantRecord>): Promise<Person>;
  /** One HTTP request to the MCP route. A text body is sent as it is. */
  post(slug: string, token: string | undefined, body: unknown, init?: RequestInit): Promise<Response>;
  /** The MCP SDK client over `app.fetch`. */
  connect(slug: string, token: string): Promise<Client>;
  audit(): Promise<Awaited<ReturnType<Storage['audit']['list']>>['items']>;
  close(): Promise<void>;
}

const PACKS = ['catalog', 'orders', 'stock', 'diagnostics'];

export async function testApp(options: TestOptions = {}): Promise<TestApp> {
  const storage = openSqliteStorage(options.database?.path ?? ':memory:');
  await storage.migrate();
  const keyring = options.database?.keyring ?? (await loadKeyring({ current: generateMasterKey(1) }));
  const requests: FakeRequest[] = [];
  const logs: string[] = [];
  let offset = 0;
  const started = Date.now();
  const clock = { now: () => (options.frozen === true ? started : Date.now()) + offset };
  const answer = shopHandler(options.shop ?? shopData());
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const r: FakeRequest = {
      url,
      method: init.method ?? 'GET',
      path: u.pathname,
      query: u.searchParams,
      headers: new Headers(init.headers),
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    requests.push(r);
    const [status, body, headers] =
      options.handler?.(r) ??
      answer(r) ??
      (r.path === '/rest/V1/modules'
        ? [200, ['Magento_Store']]
        : [404, { message: 'Request does not match any route.' }]);
    return new Response(JSON.stringify(body), { status, headers: headers ?? {} });
  };
  const deps: AppDeps = {
    storage,
    keyring,
    fetch,
    clock,
    random: webCryptoRandom,
    logger: createLogger({ sink: (line) => logs.push(line) }),
    bundledExtensions: [],
    // Set by the run on workerd: the suites run as the Worker does.
    ...(process.env['SAB_TEST_ALONE'] === 'true' ? { awaitsAcrossRequests: false } : {}),
    ...options.deps,
    config: {
      publicUrl: PUBLIC_URL,
      testMode: false,
      allowedDomains: [],
      allowPrivateAddresses: false,
      limits: DEFAULT_LIMITS,
      concurrency: 3,
      maxRequestBytes: 1_048_576,
      requestTimeoutMs: 30_000,
      rateLimits: DEFAULT_RATE_LIMITS,
      auditRetentionDays: 90,
      ...(options.identity === undefined
        ? {}
        : { testMode: true, identity: parseIdentityConfig(options.identity, { testMode: true }) }),
      ...options.config,
    },
  };
  const services = {
    ...createAppServices(deps),
    ...(options.registries === undefined ? {} : { registries: options.registries }),
  };
  const app = createApp(deps, services);
  let n = 0;

  const t: TestApp = {
    app,
    deps,
    services,
    storage,
    keyring,
    requests,
    logs,
    advance(ms) {
      offset += ms;
    },
    async addUser(name = 'Ada', role = 'member') {
      n += 1;
      return (await storage.users.create({ name, email: `user${n}@example.com`, role }, clock.now())).id;
    },
    async addStore(name, url = STORE_URL) {
      n += 1;
      return (await storage.stores.create({ name: name ?? `store-${n}`, url }, clock.now())).id;
    },
    async addCredential(storeId, secrets = SECRETS, username) {
      n += 1;
      const id = newId('crd', webCryptoRandom.bytes);
      await storage.credentials.create(
        {
          id,
          storeId,
          name: `credential-${n}`,
          ...(username === undefined ? {} : { username }),
          ...(await sealCredential(
            keyring,
            {
              id,
              storeId,
              storeUrl: (await storage.stores.get(storeId))?.url ?? '',
              ...(username === undefined ? {} : { username }),
            },
            secrets,
          )),
        },
        clock.now(),
      );
      return id;
    },
    async addWorkspace(slug, over = {}) {
      const storeId = over.storeId ?? (await t.addStore());
      const credentialId =
        over.mode === 'personal' ? undefined : (over.credentialId ?? (await t.addCredential(storeId)));
      return storage.workspaces.create(
        {
          slug,
          name: slug,
          mode: 'shared',
          packs: PACKS,
          customerData: false,
          ...over,
          storeId,
          ...(credentialId === undefined ? {} : { credentialId }),
        },
        clock.now(),
      );
    },
    async addExtension(yaml) {
      const { extension, errors } = await parseExtension(yaml);
      if (extension === undefined) throw new Error(errors.join('; '));
      const { manifest: m, digest } = extension;
      await storage.extensions.install(
        { extensionId: m.id, digest, version: m.version, title: m.title, manifest: yaml },
        clock.now(),
      );
      return digest;
    },
    async enableExtension(workspaceId, digest) {
      await storage.workspaceExtensions.set({ workspaceId, digest, expect: null }, clock.now());
    },
    async addGrant(workspaceId, userId, over = {}) {
      return storage.grants.create(
        { workspaceId, userId, packs: PACKS, extensions: [], customerData: false, ...over },
        clock.now(),
      );
    },
    async addToken(userId, workspaceId, kind = 'device') {
      n += 1;
      const token = newToken(kind);
      const record = await storage.tokens.create(
        {
          kind,
          userId,
          ...(workspaceId === undefined ? {} : { workspaceId }),
          name: `token-${n}`,
          hash: await hashToken(token),
          customerData: kind === 'device',
          expiresAt: clock.now() + 86_400_000,
        },
        clock.now(),
      );
      return { token, tokenId: record.id };
    },
    async person(slugOrWorkspace = 'harbor', grant = {}) {
      const workspace =
        typeof slugOrWorkspace === 'string' ? await t.addWorkspace(slugOrWorkspace) : slugOrWorkspace;
      const userId = await t.addUser();
      const made = await t.addGrant(workspace.id, userId, grant);
      return { userId, workspace, grant: made, ...(await t.addToken(userId, workspace.id)) };
    },
    async post(slug, token, body, init = {}) {
      return app.request(`${PUBLIC_URL}/w/${slug}/mcp`, {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        ...init,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...(init.headers as Record<string, string> | undefined),
        },
      });
    },
    async connect(slug, token) {
      const client = new Client({ name: 'test', version: '0.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/w/${slug}/mcp`), {
          fetch: async (url, init) => app.request(String(url), init),
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      return client;
    },
    async audit() {
      return (await storage.audit.list({ limit: 100 })).items;
    },
    async close() {
      await storage.close();
    },
  };
  return t;
}

/** A `tools/call` message of the 2025 protocol, which needs no handshake on a stateless server. */
export const call = (name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});

export const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

export type { AccessRow };
