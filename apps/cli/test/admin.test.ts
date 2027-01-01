// SPDX-License-Identifier: Apache-2.0
// `admin` end to end: on a database file, and remotely against a running `serve`, in front of an invented store on a
// loopback port. No secret is in anything that is printed, logged or audited.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { generateMasterKey, loadKeyring, sealCredential } from '@storeadmin-bridge/auth';
import { openSqliteStorage } from '@storeadmin-bridge/storage-sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../../packages/core/test/harness/extension.ts';
import { parseFlags } from '../src/admin/args.ts';
import { COMMANDS } from '../src/admin/commands.ts';
import type { TtyLike } from '../src/admin/secret.ts';
import { openLocal, openRemote, type Transport } from '../src/admin/transport.ts';
import { main } from '../src/main.ts';
import type { Runtime } from '../src/serve/boot.ts';
import { startServe } from '../src/serve/index.ts';

const SECRETS = {
  SHOP_CONSUMER_KEY: 'invented-consumer-key',
  SHOP_CONSUMER_SECRET: 'invented-consumer-secret',
  SHOP_ACCESS_TOKEN: 'invented-access-token-0007',
  SHOP_ACCESS_TOKEN_SECRET: 'invented-token-secret',
};

let shop: Server;
let shopUrl: string;
let dir: string;
const printed: string[] = [];

beforeAll(async () => {
  shop = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url === '/rest/V1/modules' ? '["Acme_Warranty"]' : '[]');
  });
  await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
  shopUrl = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), 'sab-admin-'));
});
afterAll(() => {
  shop.close();
  rmSync(dir, { recursive: true, force: true });
});

const input = (text: string): TtyLike => {
  const stream = new PassThrough();
  stream.end(text);
  return stream;
};

async function run(env: Record<string, string>, args: string, stdin = '') {
  const out: string[] = [];
  const err: string[] = [];
  const argv = ['admin', ...args.split(' ')];
  const code = await main(
    argv,
    { out: (t) => out.push(t), err: (t) => err.push(t), stdin: input(stdin) },
    { ...env },
  );
  printed.push(...out, ...err);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const local = (file: string): Record<string, string> => ({
  SAB_DATABASE: join(dir, file),
  SAB_MASTER_KEY: generateMasterKey(1),
  SAB_TEST_MODE: 'true',
});

async function ok(env: Record<string, string>, args: string, stdin = '') {
  const r = await run(env, args, stdin);
  expect(r.code, `${args}\n${r.err}${r.out}`).toBe(0);
  return r.out;
}
const json = async (env: Record<string, string>, args: string) => JSON.parse(await ok(env, `${args} --json`));

async function setUp(env: Record<string, string>) {
  await ok(env, `store add --name shop --url ${shopUrl}`);
  await ok({ ...env, ...SECRETS }, 'credential add --store shop --name main --kind oauth --secret-env SHOP');
  await ok(env, 'workspace add --slug harbor --name Harbor --credential main');
  await ok(env, 'user add --name Bo --email bo@example.com');
}

describe('admin on the database', () => {
  it('sets a server up from nothing', async () => {
    const env = local('local.db');
    const first = await ok(env, 'init --name Ada --email ada@example.com --token-only');
    expect(first).toMatch(/^saba_/);
    printed.length = 0;
    const again = await run(env, 'init --name Eve --email eve@example.com');
    expect(again.code).toBe(1);
    expect(again.err).toContain('already set up');

    await setUp(env);
    expect(await json(env, 'credential show main')).toMatchObject({
      validation: { status: 'ok' },
      hint: '…0007',
    });
    expect(await ok(env, 'credential test main')).toContain('ok');
    await ok(
      env,
      'grant add --workspace harbor --user bo@example.com --store-view default --website base,other',
    );
    const [grant] = await json(env, 'grant list --user bo@example.com');
    expect(grant.storeLimit).toEqual({ websites: ['base', 'other'], storeViews: ['default'] });
    await ok(env, `grant update ${grant.id} --all-stores`);
    expect((await json(env, `grant show ${grant.id}`)).storeLimit).toBeUndefined();

    const made = await ok(
      env,
      'token create --user bo@example.com --workspace harbor --name laptop --token-only',
    );
    expect(made).toMatch(/^sabd_/);
    printed.splice(printed.indexOf(made), 1);
    const [token] = await json(env, 'token list --user bo@example.com');
    await ok(env, `token revoke ${token.id}`);
    expect(await ok(env, 'audit list --limit 5')).toContain('token.revoke');
    expect(await ok(env, 'user list')).toContain('bo@example.com');

    // Each command revoked the token it signed in with.
    const storage = openSqliteStorage(env['SAB_DATABASE'] as string);
    const own = (await storage.tokens.list({ limit: 100 })).items.filter((t) => t.name === 'local-cli');
    const rows = (await storage.audit.list({ limit: 100 })).items;
    await storage.close();
    expect(own.length).toBeGreaterThan(5);
    expect(own.every((t) => t.revokedAt !== undefined)).toBe(true);
    const seen = [...printed, JSON.stringify(rows)].join('\n');
    for (const secret of Object.values(SECRETS)) expect(seen).not.toContain(secret);
    expect(seen).not.toMatch(/sab[ad]_[\w-]{43}/);
  });

  it('sets, changes and shows quotas', async () => {
    const env = local('quotas.db');
    await ok(env, 'init --name Ada --email ada@example.com');
    await setUp(env);
    await ok(env, 'workspace update harbor --calls-per-day 50 --upstream-per-month 900');
    expect((await json(env, 'workspace show harbor')).quotas).toEqual({
      callsPerDay: 50,
      upstreamPerMonth: 900,
    });
    await ok(env, 'grant add --workspace harbor --user bo@example.com --calls-per-day unlimited');
    const [grant] = await json(env, 'grant list --user bo@example.com');
    expect(grant.quotas).toEqual({ callsPerDay: 'unlimited' });
    await ok(env, `grant update ${grant.id} --calls-per-day inherit --calls-per-month 7`);
    expect((await json(env, `grant show ${grant.id}`)).quotas).toEqual({ callsPerMonth: 7 });
    const usage = await ok(env, 'workspace usage harbor');
    expect(usage).toContain('0/50');
    expect(usage).toContain('0/7');
    await ok(env, 'workspace update harbor --calls-per-day none');
    expect((await json(env, 'workspace show harbor')).quotas).toEqual({ upstreamPerMonth: 900 });
    for (const bad of ['0', 'many', '-1', 'unlimited']) {
      const r = await run(env, `workspace update harbor --calls-per-day ${bad}`);
      expect(r.code, bad).not.toBe(0);
    }
  });

  it('shows what an extension changes and asks before it does', async () => {
    const env = local('extensions.db');
    await ok(env, 'init --name Ada --email ada@example.com');
    await setUp(env);
    const file = join(dir, 'claims.yaml');
    const next = join(dir, 'claims-next.yaml');
    writeFileSync(file, CLAIMS);
    writeFileSync(
      next,
      CLAIMS.replace('version: 1.0.0', 'version: 1.1.0').replace('title: List jobs', 'title: Jobs'),
    );
    await ok(env, `extension install ${file}`);
    await ok(env, `extension install ${next}`);
    await ok(env, 'extension install magefan-blog');
    expect(await ok(env, 'extension show acme-warranty@1.0.0')).toContain('GET /V1/acme/claims');

    const enable = 'workspace extension enable harbor acme-warranty@1.0.0';
    const no = await run(env, enable, 'n\n');
    expect(no.code).toBe(1);
    expect(no.out).toContain('Tools added');
    expect((await json(env, 'workspace extension list harbor')).length).toBe(0);
    await ok(env, enable, 'y\n');
    expect((await run(env, `${enable} --yes`)).code).toBe(2);
    expect((await run(env, 'workspace extension enable harbor acme-warranty --yes')).code).toBe(1);
    await ok(env, 'workspace extension update harbor acme-warranty@1.1.0 --yes');
    await ok(env, 'workspace extension rollback harbor acme-warranty --yes');
    await ok(env, 'workspace update harbor --writes --approval client');
    await ok(env, 'workspace extension writes harbor acme-warranty --allow');
    expect((await json(env, 'workspace extension list harbor'))[0]).toMatchObject({ writes: true });
    await ok(env, 'workspace extension writes harbor acme-warranty --no-allow');
    await ok(env, 'workspace update harbor --no-writes --approval panel');
    expect((await json(env, 'workspace extension list harbor'))[0]).toMatchObject({ version: '1.0.0' });
    await ok(env, 'workspace extension disable harbor acme-warranty --yes');
    await ok(env, 'extension uninstall acme-warranty@1.1.0');
  });

  it('sets and clears the address of the Admin of a workspace', async () => {
    const env = local('links.db');
    await ok(env, 'init --name Ada --email ada@example.com');
    await setUp(env);
    await ok(env, 'workspace update harbor --store-admin-url https://admin.example.com/backend/');
    expect(await json(env, 'workspace show harbor')).toMatchObject({
      storeAdminUrl: 'https://admin.example.com/backend',
    });
    const both = 'workspace update harbor --store-admin-url https://a.example.com --clear-store-admin-url';
    expect((await run(env, both)).code).not.toBe(0);
    await ok(env, 'workspace update harbor --clear-store-admin-url');
    expect(await json(env, 'workspace show harbor')).not.toHaveProperty('storeAdminUrl');
  });

  it('reads an admin password from standard input, and wraps again with a new key', async () => {
    const env = local('keys.db');
    await ok(env, 'init --name Ada --email ada@example.com');
    await setUp(env);
    await ok(
      env,
      'credential add --store shop --name token --kind bearer --secret-stdin',
      'invented-token-9999\n',
    );
    await ok(env, 'credential replace main --secret-stdin', `${Object.values(SECRETS).join('\n')}\n`);
    const nextKey = await ok(env, 'key generate --version 2');
    const rotated = {
      ...env,
      SAB_MASTER_KEY: nextKey,
      SAB_MASTER_KEY_PREVIOUS: env['SAB_MASTER_KEY'] as string,
    };
    expect(await ok(rotated, 'key rotate')).toContain('Wrapped 2 secret(s) with key version 2');
    expect(await json(rotated, 'key status')).toMatchObject({
      state: 'complete',
      currentVersion: 2,
      previousVersions: [1],
      canRemovePreviousKeys: true,
    });
    expect(await ok(rotated, 'key status')).toContain('canRemovePreviousKeys  true');
    expect(printed.join('\n')).not.toContain('invented-token-9999');
  });
});

describe('admin of people who sign in', () => {
  it('makes a personal workspace, unbinds, ends sessions and takes a personal login away', async () => {
    const env = local('signin.db');
    await ok(env, 'init --name Ada --email ada@example.com');
    await setUp(env);
    await ok(env, 'workspace add --slug own --name Own --personal --store shop');
    expect(await json(env, 'workspace show own')).toMatchObject({ mode: 'personal' });
    expect(await ok(env, 'workspace list')).toMatch(/MODE[\s\S]*personal/);
    for (const args of [
      'workspace add --slug x --name X --personal --credential main',
      'workspace add --slug x --name X --personal',
      'workspace add --slug x --name X --store shop',
    ])
      expect((await run(env, args)).code, args).toBe(2);

    await ok(env, 'grant add --workspace own --user bo@example.com');
    const refused = await run(env, 'token create --user bo@example.com --workspace own --name laptop');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('Only the person can make a token for a personal workspace, in the panel.');
    expect(refused.err).toContain('My workspaces');

    // What only the panel makes is written to the database.
    const storage = openSqliteStorage(env['SAB_DATABASE'] as string);
    const now = Date.now();
    const bo = (await storage.users.list({ limit: 10 })).items.find((u) => u.email === 'bo@example.com');
    const own = await storage.workspaces.bySlug('own');
    const identity = await storage.identities.bind(
      { userId: bo?.id as string, provider: 'github', subject: 'sub-7', email: 'bo@example.com' },
      now,
    );
    const signIn = () =>
      storage.sessions.create(
        {
          userId: identity.userId,
          identityId: identity.id,
          provider: 'github',
          secretHash: 'c'.repeat(64),
          authenticatedAt: now,
          expiresAt: now + 60_000,
        },
        now,
      );
    await signIn();
    const login = `pcr_${'a'.repeat(26)}`;
    await storage.personalCredentials.set(
      {
        id: login,
        workspaceId: own?.id as string,
        userId: identity.userId,
        storeId: own?.storeId as string,
        authKind: 'bearer',
        sealed: (await storage.credentials.list()).items[0]?.sealed as never,
        hint: '…0000',
      },
      null,
      now,
    );

    expect(await ok(env, 'user show bo@example.com')).toContain('provider: github');
    expect((await json(env, 'user show bo@example.com')).identity).toMatchObject({ provider: 'github' });
    expect(await json(env, 'user show ada@example.com')).not.toHaveProperty('identity');

    expect((await run(env, 'session end-all', 'n\n')).code).toBe(1);
    expect(await json(env, 'session end-all --yes')).toEqual({ ended: 1 });
    await signIn();
    await ok(env, 'user unbind bo@example.com');
    expect(await storage.identities.byUser(identity.userId)).toBeUndefined();
    expect(await json(env, 'session end-all --yes')).toEqual({ ended: 0 });
    expect((await run(env, 'user unbind bo@example.com')).err).toContain('SAB_NOT_FOUND');

    expect(await ok(env, 'personal-login list --workspace own --user bo@example.com')).toContain(login);
    expect(await ok(env, 'personal-login list')).not.toContain('…0000');
    await ok(env, `personal-login delete ${login}`);
    expect(await json(env, 'personal-login list')).toEqual([]);
    expect((await run(env, `personal-login delete ${login}`)).code).toBe(1);
    await storage.close();
  });
});

describe('admin of apps', () => {
  it('lists, disables and enables them, and lets apps register themselves only when told', async () => {
    const env = local('apps.db');
    await ok(env, 'init --name Ada --email ada@example.com');
    const storage = openSqliteStorage(env['SAB_DATABASE'] as string);
    // What only a consent makes is written to the database.
    const now = Date.now();
    const app = await storage.oauth.clients.upsertCimd(
      {
        clientId: 'https://app.example.com/client.json',
        name: 'Example Notes',
        redirectUris: ['https://app.example.com/callback'],
        authMethod: 'none',
        fetchedAt: now,
        staleAt: now + 60_000,
      },
      now,
    );
    expect(await json(env, 'app list')).toMatchObject([
      { id: app.id, name: 'Example Notes', kind: 'cimd', verifiedHost: 'app.example.com', liveDevices: 0 },
    ]);
    expect((await run(env, `app disable ${app.id}`, 'n\n')).code).toBe(1);
    expect((await storage.oauth.clients.get(app.id))?.disabledAt).toBeUndefined();
    await ok(env, `app disable ${app.id} --yes`);
    expect((await storage.oauth.clients.get(app.id))?.disabledAt).toBeTypeOf('number');
    await ok(env, `app enable ${app.id}`);
    expect((await storage.oauth.clients.get(app.id))?.disabledAt).toBeUndefined();
    expect((await run(env, 'app disable ocl_unknown --yes')).code).toBe(1);

    expect(await json(env, 'app self-registration on')).toMatchObject({ selfRegistration: true });
    expect(await json(env, 'app self-registration off')).toMatchObject({ selfRegistration: false });
    expect((await run(env, 'app self-registration maybe')).code).toBe(2);
    const log = await ok(env, 'audit list');
    for (const action of ['oauth.client.disable', 'oauth.client.enable', 'oauth.settings.set'])
      expect(log).toContain(action);
    await storage.close();
  });
});

// Mostly against a recording transport, because the server would ask Adobe about `ims`.
describe('admin of Adobe credentials', () => {
  const ADOBE = '--client-id invented-client-id --org-id ABCDEF1234567890@AdobeOrg';
  const SECRET = 'invented-client-secret';

  async function sent(words: string, args: string, stored?: string, stdin = `${SECRET}\n`) {
    const bodies: unknown[] = [];
    const out: string[] = [];
    const api: Transport = {
      request: async (method, path, body) => {
        if (method !== 'GET') bodies.push(body);
        const record = { id: 'crd_1', name: 'main', authKind: stored };
        const items = path.startsWith('/stores') ? [{ id: 'sto_1', name: 'shop' }] : [record];
        return { status: 200, json: method === 'GET' ? { items } : {} };
      },
      close: async () => {},
    };
    const command = COMMANDS.find((c) => c.words === words);
    const code = await command?.run({
      args: parseFlags(args.split(' '), command.flags ?? {}),
      env: { ADOBE_SECRET: SECRET },
      stdin: input(stdin),
      api,
      out: (t) => out.push(t),
      err: (t) => out.push(t),
    });
    expect(out.join('\n')).not.toContain(SECRET);
    return { code, body: bodies[0] };
  }

  it.each(['ims', 'ims-app'])('adds and replaces %s with the secret from a source', async (kind) => {
    const values = {
      authKind: kind,
      clientId: 'invented-client-id',
      orgId: 'ABCDEF1234567890@AdobeOrg',
      clientSecret: SECRET,
    };
    const add = await sent(
      'credential add',
      `--store shop --name main --kind ${kind} ${ADOBE} --secret-stdin`,
    );
    expect(add).toEqual({ code: 0, body: { storeId: 'sto_1', name: 'main', ...values } });
    const replace = await sent('credential replace', `main ${ADOBE} --secret-env ADOBE_SECRET`, kind);
    expect(replace).toEqual({ code: 0, body: values });
  });

  it('stores an Adobe app, which nobody asks Adobe about', async () => {
    // With private addresses allowed, no name is looked up on the internet.
    const env = { ...local('adobe.db'), ADOBE_SECRET: SECRET, SAB_ALLOW_PRIVATE_ADDRESSES: 'true' };
    await ok(env, 'init --name Ada --email ada@example.com --token-only');
    await ok(env, 'store add --name cloud --url https://na1.api.commerce.adobe.com/invented-tenant');
    const add = `credential add --store cloud --kind ims-app ${ADOBE}`;
    await ok(env, `${add} --name app --secret-env ADOBE_SECRET`);
    expect(await json(env, 'credential show app')).toMatchObject({ authKind: 'ims-app', revision: 1 });
    await ok(env, `credential replace app ${ADOBE} --secret-stdin`, `${SECRET}\n`);
    const shown = await ok(env, 'credential show app');
    expect(shown).not.toContain(SECRET);
    expect(await json(env, 'credential show app')).toMatchObject({ revision: 2 });
    expect((await run(env, `${add} --name second --secret-env ADOBE_SECRET`)).code).toBe(1);
    expect((await run(env, 'credential test app')).code).toBe(1);
    expect((await run(env, 'workspace add --slug x --name X --credential app')).code).toBe(1);
  });

  it('wants both ids for these kinds and none for the others', async () => {
    const add = 'credential add';
    const base = '--store shop --name main --secret-stdin';
    for (const args of [
      `${base} --kind ims`,
      `${base} --kind ims --client-id invented-client-id`,
      `${base} --kind ims-app --org-id ABCDEF1234567890@AdobeOrg`,
      `${base} --kind bearer --client-id invented-client-id`,
      `${base} --kind ims ${ADOBE} --username robot`,
    ])
      await expect(sent(add, args), args).rejects.toThrow(/go(es)? with --kind/);
    // The ids are sealed with the secret, so the old ones cannot be used again.
    await expect(sent('credential replace', 'main --secret-stdin', 'ims')).rejects.toThrow(/--client-id/);
  });
});

describe('what admin refuses', () => {
  it('takes no secret as an argument and repeats none', async () => {
    const secret = 'invented-secret-value-123';
    for (const args of [
      `credential add --token ${secret}`,
      `credential add --password=${secret}`,
      `credential add --consumer-secret ${secret}`,
      `credential add --client-secret ${secret}`,
      `credential add --store shop --name x --kind bearer --secret-env ${secret}`,
      `user add --unknown ${secret}`,
      `user add ${secret}`,
      secret,
    ]) {
      const r = await run(local('refused.db'), args);
      expect(r.code, args).not.toBe(0);
      expect(r.out + r.err, args).not.toContain(secret);
    }
  });

  it('needs an owner, one target and a safe address', async () => {
    expect((await run(local('empty.db'), 'user list')).err).toContain('admin init');
    const both = { ...local('empty.db'), SAB_ADMIN_URL: 'https://bridge.example.com' };
    expect((await run(both, 'user list')).err).toContain('--local or --remote');
    const token = `saba_${'a'.repeat(43)}`;
    for (const url of ['http://bridge.example.com', 'http://x.localhost', 'https://u:p@bridge.example.com'])
      expect((await run({ SAB_ADMIN_URL: url, SAB_ADMIN_TOKEN: token }, 'user list')).code, url).toBe(2);
    expect((await run({}, 'help')).out).toContain('workspace extension rollback');
    expect((await run({}, 'init --name A --email a@example.com --remote')).code).toBe(2);
  });
});

describe('admin of a running server', () => {
  it('does over the network what it does on the database, and writes control characters out', async () => {
    const env = local('remote.db');
    const token = await ok(env, 'init --name Ada --email ada@example.com --token-only');
    // The server checks the Host header against its public address, so the port must be known.
    const spare = createServer();
    await new Promise<void>((resolve) => spare.listen(0, '127.0.0.1', resolve));
    const { port } = spare.address() as AddressInfo;
    await new Promise((resolve) => spare.close(resolve));
    const url = `http://127.0.0.1:${port}`;
    const handle = await startServe({
      ...env,
      SAB_PUBLIC_URL: url,
      SAB_LISTEN: `127.0.0.1:${port}`,
      SAB_LOG_LEVEL: 'error',
    });
    try {
      const remote = { SAB_ADMIN_URL: url, SAB_ADMIN_TOKEN: token };
      await setUp(remote);
      expect(await ok(remote, 'workspace list')).toContain('harbor');
      const bad = await run(remote, 'user add --name a\u202eb --email x@example.com');
      expect(bad.code).toBe(1);
      expect(bad.err).toContain('control characters');
      const wrong = await run({ ...remote, SAB_ADMIN_TOKEN: `saba_${'a'.repeat(43)}` }, 'user list');
      expect(wrong.err).toContain('SAB_UNAUTHENTICATED');
      expect(wrong.err).not.toContain('a'.repeat(43));
    } finally {
      await handle.close();
    }
  });
});

it('starts with an Adobe app among the stored credentials', async () => {
  const env = local('adobe-app.db');
  await ok(env, 'init --name Ada --email ada@example.com');
  await ok(env, `store add --name shop --url ${shopUrl}`);
  const storage = openSqliteStorage(env['SAB_DATABASE'] as string);
  const [store] = (await storage.stores.list()).items;
  const id = `crd_${'a'.repeat(26)}`;
  const sealed = await sealCredential(
    await loadKeyring({ current: env['SAB_MASTER_KEY'] as string }),
    { id, storeId: store?.id as string, storeUrl: store?.url as string },
    {
      kind: 'ims-app',
      clientId: 'invented-client-id',
      clientSecret: 'invented-client-secret',
      orgId: 'ABCDEF1234567890@AdobeOrg',
    },
  );
  await storage.credentials.create({ id, storeId: store?.id as string, name: 'app', ...sealed }, Date.now());
  await storage.close();
  const spare = createServer();
  await new Promise<void>((resolve) => spare.listen(0, '127.0.0.1', resolve));
  const { port } = spare.address() as AddressInfo;
  await new Promise((resolve) => spare.close(resolve));
  const handle = await startServe({
    ...env,
    SAB_PUBLIC_URL: `http://127.0.0.1:${port}`,
    SAB_LISTEN: `127.0.0.1:${port}`,
    SAB_LOG_LEVEL: 'error',
  });
  await handle.close();
});

it('closes the database when the command cannot start', async () => {
  let closed = 0;
  const runtime = {
    deps: { storage: { users: { list: async () => ({ items: [] }) } } },
    close: async () => {
      closed++;
    },
  } as unknown as Runtime;
  await expect(openLocal(runtime)).rejects.toThrow('no owner yet');
  expect(closed).toBe(1);
});

describe('admin config', () => {
  it('writes the configuration without secrets and reads it into another database', async () => {
    const from = local('config-from.db');
    await ok(from, 'init --name Ada --email ada@example.com');
    await setUp(from);
    const file = join(dir, 'config.json');
    const said = await ok(from, `config export --out ${file}`);
    expect(said).toContain('shop/main');
    const text = readFileSync(file, 'utf8');
    for (const secret of Object.values(SECRETS)) expect(text).not.toContain(secret);
    // Windows has no such modes.
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await run(from, `config export --out ${file}`)).err).toContain('--force');
    await ok(from, `config export --out ${file} --force`);
    // Never over the database.
    const over = await run(from, `config export --out ${from['SAB_DATABASE']} --force`);
    expect(over.code).toBe(2);
    await ok(from, 'user list');

    const to = local('config-to.db');
    await ok(to, 'init --name Ada --email ada@example.com');
    const shown = await run(to, `config import --in ${file}`);
    expect(shown.code, shown.err).toBe(0);
    expect(shown.out).toContain(`store shop: new address ${shopUrl}`);
    const plan = /--plan (sha256:[0-9a-f]{64})/.exec(shown.err)?.[1] as string;
    expect((await run(to, `config import --in ${file} --apply`)).code).toBe(2);
    const refused = await run(to, `config import --in ${file} --apply --plan ${plan}`);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('--allow-wider-access');
    expect(await json(to, 'store list')).toEqual([]);
    await ok(to, `config import --in ${file} --apply --plan ${plan} --allow-wider-access`);
    expect(await json(to, 'store list')).toMatchObject([{ name: 'shop', url: shopUrl }]);
    expect((await run(to, `config import --in ${dir}`)).code).toBe(2);
  });
});

it('says that an answer is too large, not that the server is away', async () => {
  const env = { SAB_ADMIN_URL: 'https://bridge.example.com', SAB_ADMIN_TOKEN: `saba_${'a'.repeat(43)}` };
  const huge = async () => new Response('{}', { headers: { 'content-length': String(9 * 1024 * 1024) } });
  await expect(openRemote(env, huge).request('GET', '/users')).rejects.toMatchObject({
    code: 'SAB_LIMIT_RESPONSE_TOO_LARGE',
    message: expect.stringContaining('larger than this command reads (8 MiB)'),
  });
});

it.each([
  [
    'a proxy that would read it',
    {
      SAB_ADMIN_URL: 'http://localhost:8787',
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: 'http://proxy.example.com',
    },
    /NO_PROXY/,
  ],
  [
    'certificate checks that are off',
    { SAB_ADMIN_URL: 'https://bridge.example.com', NODE_TLS_REJECT_UNAUTHORIZED: '0' },
    /certificate checks off/,
  ],
])('does not send the admin token with %s', (_what, env, message) => {
  const SAB_ADMIN_TOKEN = `saba_${'a'.repeat(43)}`;
  expect(() => openRemote({ ...env, SAB_ADMIN_TOKEN })).toThrow(message);
  expect(() =>
    openRemote({ ...env, SAB_ADMIN_TOKEN, NO_PROXY: 'localhost', NODE_TLS_REJECT_UNAUTHORIZED: '1' }),
  ).not.toThrow();
});
