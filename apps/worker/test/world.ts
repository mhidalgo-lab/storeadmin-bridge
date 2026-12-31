// SPDX-License-Identifier: Apache-2.0
// The Worker as it starts, on an emptied D1 database, with the invented shop behind it and what an owner and an admin
// would have set up. No network.
import { env } from 'cloudflare:workers';
import { type CredentialSecrets, hashToken, newToken, sealCredential } from '@storeadmin-bridge/auth';
import { createLogger, parseExtension, webCryptoRandom } from '@storeadmin-bridge/core';
import { newId } from '@storeadmin-bridge/storage';
import { shopData, shopHandler } from '../../../packages/core/test/harness/shop.ts';
import { type BootOptions, bootRuntime, type WorkerRuntime } from '../src/boot.ts';
import type { WorkerEnv } from '../src/env.ts';
import { emptyD1 } from './d1-shim.ts';

export const PUBLIC_URL = 'https://bridge.example.com';
const SECRETS: CredentialSecrets = {
  kind: 'oauth',
  consumerKey: 'consumer-key-of-the-test',
  consumerSecret: 'consumer-secret-of-the-test',
  accessToken: 'access-token-of-the-test',
  accessTokenSecret: 'token-secret-of-the-test',
};
const PACKS = ['catalog', 'orders', 'stock', 'diagnostics'];

export const testEnv = async (over: Record<string, unknown> = {}): Promise<WorkerEnv> => ({
  DB: await emptyD1(),
  SAB_MASTER_KEY: env['SAB_MASTER_KEY'],
  SAB_PUBLIC_URL: PUBLIC_URL,
  SAB_PLAN: 'paid',
  ...over,
});

export interface World {
  readonly runtime: WorkerRuntime;
  readonly env: WorkerEnv;
  /** Calls to D1 the start itself made. */
  readonly started: number;
  /** Calls to D1 and requests to the store since the last `reset()`. */
  readonly count: { d1: number; store: number; reset(): void };
  readonly logs: string[];
  /** A user with a grant and a device token on the workspace `harbor`. */
  person(extensions?: string[]): Promise<string>;
  /** Installs a manifest and switches it on in `harbor`. */
  addExtension(yaml: string): Promise<string>;
  /** One `tools/call` as the client of the token, with everything it left running done. */
  call(token: string, name: string, args?: Record<string, unknown>): Promise<string>;
  /** One `tools/list`, in the same way. */
  list(token: string): Promise<string>;
  /** Another isolate on the same database: nothing parsed or remembered yet. */
  restart(): Promise<World>;
}

export async function world(over: Record<string, unknown> = {}, boot: BootOptions = {}): Promise<World> {
  const workerEnv = await testEnv(over);
  return start(workerEnv, true, boot);
}

async function start(workerEnv: WorkerEnv, seed: boolean, boot: BootOptions): Promise<World> {
  const count = {
    d1: 0,
    store: 0,
    reset() {
      count.d1 = 0;
      count.store = 0;
    },
  };
  const logs: string[] = [];
  const answer = shopHandler(shopData());
  const runtime = await bootRuntime(workerEnv, {
    ...boot,
    logger: createLogger({ sink: (line) => logs.push(line) }),
    onUsage: (u) => {
      count.d1 += u.calls;
    },
    fetch: async (url, init) => {
      count.store += 1;
      const u = new URL(url);
      const [status, body, headers] = answer({
        url,
        method: init.method ?? 'GET',
        path: u.pathname,
        query: u.searchParams,
        headers: new Headers(init.headers),
        body: undefined,
      }) ??
        (u.pathname.endsWith('/integration/admin/token') ? [200, 'invented-admin-token'] : undefined) ??
        (u.pathname === '/rest/V1/acme/tags' ? [200, [{ id: 'blue' }]] : undefined) ?? [
          404,
          { message: 'Request does not match any route.' },
        ];
      return new Response(JSON.stringify(body), { status, headers: headers ?? {} });
    },
  });
  const { storage, keyring, clock } = runtime.deps;
  const started = count.d1;
  let workspaceId = (await storage.workspaces.bySlug('harbor'))?.id ?? '';
  if (seed) {
    const store = await storage.stores.create(
      { name: 'shop', url: 'https://store.example.com' },
      clock.now(),
    );
    const id = newId('crd', webCryptoRandom.bytes);
    await storage.credentials.create(
      {
        id,
        storeId: store.id,
        name: 'main',
        ...(await sealCredential(keyring, { id, storeId: store.id, storeUrl: store.url }, SECRETS)),
      },
      clock.now(),
    );
    const workspace = await storage.workspaces.create(
      {
        slug: 'harbor',
        name: 'harbor',
        storeId: store.id,
        mode: 'shared',
        credentialId: id,
        packs: PACKS,
        customerData: false,
      },
      clock.now(),
    );
    workspaceId = workspace.id;
  }
  let people = (await storage.users.count()) + 1;
  const send = async (request: Request): Promise<string> => {
    const running: Promise<unknown>[] = [];
    const res = await runtime.app.fetch(request, undefined, {
      waitUntil: (p: Promise<unknown>) => running.push(p),
      passThroughOnException() {},
      props: {},
    });
    const text = await res.text();
    await Promise.all(running);
    return text;
  };
  return {
    runtime,
    env: workerEnv,
    started,
    count,
    logs,
    async person(extensions = []) {
      const n = people++;
      const user = await storage.users.create(
        { name: `Person ${n}`, email: `person${n}@example.com`, role: 'member' },
        clock.now(),
      );
      await storage.grants.create(
        { workspaceId, userId: user.id, packs: PACKS, extensions, customerData: false },
        clock.now(),
      );
      const token = newToken('device');
      await storage.tokens.create(
        {
          kind: 'device',
          userId: user.id,
          workspaceId,
          name: 'test',
          hash: await hashToken(token),
          expiresAt: clock.now() + 86_400_000,
        },
        clock.now(),
      );
      return token;
    },
    async addExtension(yaml) {
      const { extension, errors } = await parseExtension(yaml);
      if (extension === undefined) throw new Error(errors.join('; '));
      const { manifest: m, digest } = extension;
      await storage.extensions.install(
        { extensionId: m.id, digest, version: m.version, title: m.title, manifest: yaml },
        clock.now(),
      );
      await storage.workspaceExtensions.set({ workspaceId, digest, expect: null }, clock.now());
      return digest;
    },
    call: (token, name, args) => send(mcpRequest(token, name, args)),
    list: (token) => send(message(token, 'tools/list', {})),
    restart: () => start(workerEnv, false, boot),
  };
}

const message = (token: string, method: string, params: Record<string, unknown>): Request =>
  new Request(`${PUBLIC_URL}/w/harbor/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      // As on Cloudflare: with an address, its failed sign-ins are asked for.
      'cf-connecting-ip': '192.0.2.1',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });

export const mcpRequest = (token: string, name: string, args: Record<string, unknown> = {}): Request =>
  message(token, 'tools/call', { name, arguments: args });
