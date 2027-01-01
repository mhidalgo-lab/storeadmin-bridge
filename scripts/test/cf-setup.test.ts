// SPDX-License-Identifier: Apache-2.0
// pnpm cf:setup against a fake wrangler whose database is a real SQLite one. Nothing here reaches Cloudflare.
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SCHEDULE_CRON } from '../../apps/worker/src/crons.ts';
import {
  generateMasterKey,
  hashToken,
  loadKeyring,
  rotateCredentials,
  sealCredential,
  sealPersonal,
} from '../../packages/auth/src/index.ts';
import { createLogger, DEFAULT_LIMITS, webCryptoRandom } from '../../packages/core/src/index.ts';
import { bootstrapOwner } from '../../packages/http-app/src/admin/bootstrap.ts';
import { createApp, createAppServices, DEFAULT_RATE_LIMITS } from '../../packages/http-app/src/index.ts';
import { openSqliteStorage } from '../../packages/storage-sqlite/src/index.ts';
import { type CheckCode, checkCode } from '../cf/code.ts';
import { buildConfig, parseJsonc, SetupError } from '../cf/config.ts';
import { firstOwnerSql, literal } from '../cf/owner.ts';
import { runSetup, type SetupDeps, type SetupOptions } from '../cf/setup.ts';
import { localWrangler, type WranglerResult } from '../cf/wrangler.ts';

const DB_ID = '11111111-2222-3333-4444-555555555555';
const NOW = 1_800_000_000_000;
const URL_ = 'https://storeadmin-bridge.harbor-lane.workers.dev';
const TOKEN = /^saba_[A-Za-z0-9_-]{43}$/;

let dir: string;
let dbFile: string;
let lines: string[];
let account: Account;

/** One Cloudflare account: databases, one Worker with its secrets, and a D1 that is a SQLite file. */
class Account {
  calls: Array<{ args: readonly string[]; stdin?: string | undefined }> = [];
  databases: Array<{ name: string; uuid: string }> = [];
  /** Workers of other projects. */
  workers = new Set<string>();
  secrets = new Map<string, string>();
  sqlFiles: string[] = [];
  /** A command that fails, by its first two words. */
  broken: string | undefined;
  signedIn = true;
  cronLimit = false;

  run = async (args: readonly string[], stdin?: string): Promise<WranglerResult> => {
    this.calls.push({ args, stdin });
    const ok = (stdout = ''): WranglerResult => ({ code: 0, stdout, stderr: '' });
    const bad = (stderr: string): WranglerResult => ({ code: 1, stdout: '', stderr });
    const command = args.slice(0, 2).join(' ');
    if (command === this.broken) return bad('network down');
    if (command === 'whoami') return ok(this.signedIn ? 'You are logged in' : 'You are not authenticated.');
    if (command === 'd1 list') return ok(JSON.stringify(this.databases));
    if (command === 'd1 create') {
      this.databases.push({ name: args[2] as string, uuid: DB_ID });
      return ok('created');
    }
    if (command === 'deployments list')
      return this.workers.has(args[3] as string)
        ? ok('[]')
        : bad('This Worker does not exist on your account. [code: 10007]');
    if (command === 'secret bulk') {
      for (const [k, v] of Object.entries(JSON.parse(stdin ?? ''))) this.secrets.set(k, v as string);
      return ok();
    }
    if (command === 'secret delete') {
      this.secrets.delete(args[2] as string);
      return ok();
    }
    if (args[0] === 'deploy') {
      if (this.cronLimit) return bad('limit of 5 cron triggers per account. [code: 10072]\nlast line');
      return ok(`Uploaded\n  ${URL_}\n`);
    }
    if (command === 'secret list')
      return ok(JSON.stringify([...this.secrets.keys()].map((name) => ({ name }))));
    if (command === 'secret put') {
      this.secrets.set(args[2] as string, stdin ?? '');
      return ok();
    }
    if (command === 'd1 execute') return this.execute(args, ok, bad);
    return bad(`unexpected: ${args.join(' ')}`);
  };

  private execute(
    args: readonly string[],
    ok: (s?: string) => WranglerResult,
    bad: (s: string) => WranglerResult,
  ): WranglerResult {
    const db = new DatabaseSync(dbFile);
    try {
      const file = args.indexOf('--file');
      if (file < 0) {
        const rows = db.prepare(args[args.indexOf('--command') + 1] as string).all();
        return ok(`wrangler\n${JSON.stringify([{ results: rows, success: true }])}`);
      }
      const path = args[file + 1] as string;
      this.sqlFiles.push(path);
      if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
      // As D1 runs a file: all of it or nothing.
      db.exec(`BEGIN;\n${readFileSync(path, 'utf8')}\nCOMMIT;`);
      return ok();
    } catch (error) {
      return bad((error as Error).message);
    } finally {
      db.close();
    }
  }

  /** What the Worker does at its first request. */
  async migrate(): Promise<void> {
    const storage = openSqliteStorage(dbFile);
    await storage.migrate();
    await storage.close();
  }
}

const health = async (): Promise<Response> => {
  await account.migrate();
  return new Response('ok');
};

const deps = (extra: Partial<SetupDeps> = {}): SetupDeps => ({
  wrangler: account.run,
  out: (l) => lines.push(l),
  fetch: health,
  sleep: async () => {},
  now: () => NOW,
  ...extra,
});

const setup = (options: SetupOptions = {}, extra: Partial<SetupDeps> = {}) =>
  runSetup(
    { workerDir: dir, ownerName: 'Ada Example', ownerEmail: 'Ada@Example.com', ...options },
    deps(extra),
  );

const rows = (sql: string): Array<Record<string, unknown>> => {
  const db = new DatabaseSync(dbFile);
  try {
    return db
      .prepare(sql)
      .all()
      .map((r) => ({ ...r }));
  } finally {
    db.close();
  }
};
const config = () => JSON.parse(readFileSync(join(dir, 'wrangler.deploy.jsonc'), 'utf8'));
const keyFile = () => readFileSync(join(dir, '.sab-master-key.env'), 'utf8');
const printed = () => lines.join('\n');
const shown = () => lines.filter((l) => TOKEN.test(l));
const calls = (...words: string[]) => account.calls.filter((c) => words.every((w, i) => c.args[i] === w));

/** Signs in to the admin API with the token, on the storage of the fake D1. */
async function adminStatus(token: string): Promise<number> {
  const storage = openSqliteStorage(dbFile);
  const appDeps = {
    storage,
    keyring: await loadKeyring({ current: generateMasterKey(1) }),
    fetch: async () => new Response('{}'),
    clock: { now: () => NOW + 1000 },
    random: webCryptoRandom,
    logger: createLogger({ sink: () => {} }),
    bundledExtensions: [],
    config: {
      publicUrl: URL_,
      testMode: false,
      allowedDomains: [],
      allowPrivateAddresses: false,
      limits: DEFAULT_LIMITS,
      concurrency: 3,
      maxRequestBytes: 1_048_576,
      requestTimeoutMs: 30_000,
      rateLimits: DEFAULT_RATE_LIMITS,
      auditRetentionDays: 90,
    },
  };
  const app = createApp(appDeps, createAppServices(appDeps));
  const res = await app.request(`${URL_}/admin/api/v1/users`, {
    headers: { authorization: `Bearer ${token}` },
  });
  await storage.close();
  return res.status;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cf-setup-'));
  dbFile = join(dir, 'd1.db');
  lines = [];
  account = new Account();
  writeFileSync(
    join(dir, 'wrangler.jsonc'),
    `// base\n{ "name": "storeadmin-bridge", "main": "src/index.ts", "compatibility_date": "2026-12-01", }`,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('first run', () => {
  it('makes the database, configuration, key, deployment and owner', async () => {
    await setup();
    expect(account.databases).toEqual([{ name: 'storeadmin-bridge', uuid: DB_ID }]);
    expect(config()).toMatchObject({
      name: 'storeadmin-bridge',
      compatibility_flags: ['global_fetch_strictly_public'],
      d1_databases: [{ binding: 'DB', database_name: 'storeadmin-bridge', database_id: DB_ID }],
      triggers: { crons: [SCHEDULE_CRON] },
      placement: { mode: 'smart' },
      vars: { SAB_PUBLIC_URL: URL_, SAB_PLAN: 'free' },
      workers_dev: true,
    });
    // The first deploy tells the address, the second carries it.
    expect(calls('deploy')).toHaveLength(2);
    expect(rows('SELECT name, email, role FROM users')).toEqual([
      { name: 'Ada Example', email: 'ada@example.com', role: 'owner' },
    ]);
    // Shown once and last; only its hash is stored.
    expect(shown()).toHaveLength(1);
    expect(lines.at(-1)).toBe(shown()[0]);
    const token = shown()[0] as string;
    expect(rows('SELECT hash FROM tokens')).toEqual([{ hash: await hashToken(token) }]);
    expect(JSON.stringify(account.calls)).not.toContain(token);
    expect(await adminStatus(token)).toBe(200);
    // The SQL file is gone.
    expect(account.sqlFiles).toHaveLength(1);
    expect(existsSync(account.sqlFiles[0] as string)).toBe(false);
  });

  it('keeps the master key in a private file and hands it over on standard input only', async () => {
    await setup();
    const key = account.secrets.get('SAB_MASTER_KEY') as string;
    expect(key).toMatch(/^v1:[A-Za-z0-9_-]{43}$/);
    expect(keyFile()).toBe(`SAB_MASTER_KEY=${key}\n`);
    if (process.platform !== 'win32')
      expect(statSync(join(dir, '.sab-master-key.env')).mode & 0o777).toBe(0o600);
    expect(calls('secret', 'put')[0]?.stdin).toBe(key);
    expect(JSON.stringify(account.calls.map((c) => c.args))).not.toContain(key.slice(3));
    expect(printed()).not.toContain(key.slice(3));
    expect(printed()).toContain('PASSWORD MANAGER');
  });

  it('asks for the owner, again after an answer that is refused', async () => {
    const answers = ['', 'Grace Example', 'grace@example.com'];
    await setup({ ownerName: undefined, ownerEmail: undefined }, { ask: async () => answers.shift() ?? '' });
    expect(rows('SELECT name, email FROM users')).toEqual([
      { name: 'Grace Example', email: 'grace@example.com' },
    ]);
  });

  it('says what is missing without a terminal, and can be run again', async () => {
    await expect(setup({ ownerName: undefined })).rejects.toThrow(/--owner-name/);
    expect(rows('SELECT * FROM users')).toEqual([]);
    await setup();
    expect(shown()).toHaveLength(1);
  });

  it('uses --public-url as a custom domain, with one deploy', async () => {
    await setup({
      publicUrl: 'https://mcp.harbor-lane.example/',
      plan: 'paid',
      skipOwner: true,
      replaceDns: true,
    });
    expect(config()).toMatchObject({
      workers_dev: false,
      routes: [{ pattern: 'mcp.harbor-lane.example', custom_domain: true }],
      vars: { SAB_PUBLIC_URL: 'https://mcp.harbor-lane.example', SAB_PLAN: 'paid' },
    });
    expect(calls('deploy')).toHaveLength(1);
    expect(rows('SELECT * FROM users')).toEqual([]);
  });

  it('refuses bad options before anything changes', async () => {
    for (const bad of [
      { publicUrl: 'http://x.example' },
      { publicUrl: 'https://x.example/path' },
      { publicUrl: 'https://x.example:8443' },
      { plan: 'gold' },
      { name: 'Not A Name' },
      { ownerEmail: 'nobody' },
      { keyFile: join(process.cwd(), 'oops.env') },
    ])
      await expect(setup(bad)).rejects.toThrow(SetupError);
    expect(account.calls.filter((c) => c.args[0] !== 'whoami')).toEqual([]);
  });
});

describe('run again', () => {
  it('keeps names, plan, database, key and what the operator added', async () => {
    await setup({ name: 'bridge', database: 'bridge-db', plan: 'paid' });
    const key = keyFile();
    const added = {
      ...config(),
      ratelimits: [{ name: 'EDGE_RATE_LIMIT' }],
      placement: { region: 'aws:us-east-1' },
      compatibility_flags: ['old'],
      triggers: { crons: [] },
      compatibility_date: '2020-01-01',
      vars: { ...config().vars, SAB_LOG_LEVEL: 'debug' },
    };
    writeFileSync(join(dir, 'wrangler.deploy.jsonc'), JSON.stringify(added));
    lines = [];
    await setup();
    expect(config()).toEqual({
      ...added,
      compatibility_date: '2026-12-01',
      compatibility_flags: ['global_fetch_strictly_public'],
      triggers: { crons: [SCHEDULE_CRON] },
    });
    expect(account.databases).toHaveLength(1);
    expect(calls('secret', 'put')).toHaveLength(1);
    expect(keyFile()).toBe(key);
    expect(shown()).toEqual([]);
    expect(printed()).toContain('--admin-token-for');
    expect(rows('SELECT * FROM users')).toHaveLength(1);
  });

  it('keeps the sign-in settings of the operator, and refuses a secret among them', async () => {
    await setup();
    const signIn = {
      SAB_GOOGLE_CLIENT_ID: 'invented-client-id',
      SAB_LOGIN_ALLOW_DOMAINS: 'example.com',
      SAB_CF_ACCESS_TEAM: 'harbor-lane',
    };
    const path = join(dir, 'wrangler.deploy.jsonc');
    writeFileSync(path, JSON.stringify({ ...config(), vars: { ...config().vars, ...signIn } }));
    await setup();
    expect(config().vars).toMatchObject(signIn);
    expect(printed()).toContain('wrangler secret put SAB_GOOGLE_CLIENT_SECRET');

    for (const name of [
      'SAB_GOOGLE_CLIENT_SECRET',
      'SAB_GITHUB_CLIENT_SECRET',
      'SAB_OIDC_CLIENT_SECRET',
      'SAB_OTEL_HEADERS',
    ]) {
      const added = JSON.stringify({ ...config(), vars: { ...config().vars, [name]: 'invented-secret-7' } });
      writeFileSync(path, added);
      const before = account.calls.length;
      const refused = await setup().catch((e: Error) => e);
      expect(refused).toBeInstanceOf(SetupError);
      expect((refused as Error).message).toContain(name);
      expect((refused as Error).message).not.toContain('invented-secret-7');
      // Refused before the file is written or anything is deployed.
      expect(readFileSync(path, 'utf8')).toBe(added);
      expect(account.calls.slice(before).map((c) => c.args[0])).toEqual(['whoami']);
      const { [name]: _gone, ...vars } = config().vars;
      writeFileSync(path, JSON.stringify({ ...config(), vars }));
    }
  });

  it('stores the telemetry headers of its environment as a secret, on standard input only', async () => {
    const otelHeaders = 'x-api-key=invented-otlp-key';
    await setup({ otelHeaders });
    expect(account.secrets.get('SAB_OTEL_HEADERS')).toBe(otelHeaders);
    expect(JSON.stringify(account.calls.map((c) => c.args))).not.toContain('invented-otlp-key');
    expect(printed()).not.toContain('invented-otlp-key');
    expect(readFileSync(join(dir, 'wrangler.deploy.jsonc'), 'utf8')).not.toContain('invented-otlp-key');
    // A later run without it leaves the secret there is.
    await setup();
    expect(account.secrets.get('SAB_OTEL_HEADERS')).toBe(otelHeaders);
  });

  it('refuses telemetry headers it cannot read, before anything changes and without repeating them', async () => {
    const refused = await setup({ otelHeaders: 'invented-otlp-key' }).catch((e: Error) => e);
    expect(refused).toBeInstanceOf(SetupError);
    expect((refused as Error).message).toContain('SAB_OTEL_HEADERS');
    expect((refused as Error).message).not.toContain('invented-otlp-key');
    expect(account.calls).toEqual([]);
  });

  it('keeps addresses and headers of requests out of the logs of Cloudflare, also after an upgrade', async () => {
    // The one of the release.
    copyFileSync(new URL('../../apps/worker/wrangler.jsonc', import.meta.url), join(dir, 'wrangler.jsonc'));
    await setup();
    const safe = { redact_query_string: true, logs: { invocation_logs: false } };
    expect(config()).toMatchObject({ observability: safe });
    const write = (observability: object) =>
      writeFileSync(join(dir, 'wrangler.deploy.jsonc'), JSON.stringify({ ...config(), observability }));
    write({ enabled: true });
    await setup();
    expect(config()).toMatchObject({ observability: safe });
    // What an operator chose stays.
    write({ enabled: false });
    await setup();
    expect(config().observability).toEqual({ enabled: false });
  });

  it('limits requests at the edge, with a number of its own that stays the same', async () => {
    await setup({ name: 'bridge' });
    const [limit] = config().ratelimits;
    expect(limit).toEqual({
      name: 'EDGE_RATE_LIMIT',
      namespace_id: expect.stringMatching(/^[1-9]\d{5}$/),
      simple: { limit: 600, period: 60 },
    });
    await setup();
    expect(config().ratelimits).toEqual([limit]);
    const of = (name: string) =>
      buildConfig({
        base: {},
        existing: undefined,
        name,
        database: 'd',
        databaseId: 'i',
        plan: 'free',
        publicUrl: undefined,
      })['ratelimits'];
    expect(of('bridge')).toEqual([limit]);
    expect(of('bridge-staging')).not.toEqual([limit]);
  });

  it('adds the limit at the edge to an older deployment, and leaves it off when the operator turned it off', async () => {
    await setup();
    const { ratelimits, ...older } = config();
    writeFileSync(join(dir, 'wrangler.deploy.jsonc'), JSON.stringify(older));
    await setup();
    expect(config().ratelimits).toEqual(ratelimits);
    writeFileSync(join(dir, 'wrangler.deploy.jsonc'), JSON.stringify({ ...older, ratelimits: [] }));
    await setup();
    expect(config().ratelimits).toEqual([]);
  });

  it.each(['d1 list', 'd1 create', 'secret list', 'secret put', 'd1 execute'])(
    'finishes after a run that stopped at "%s"',
    async (step) => {
      account.broken = step;
      await expect(setup()).rejects.toThrow(SetupError);
      const key = existsSync(join(dir, '.sab-master-key.env')) ? keyFile() : undefined;
      account.broken = undefined;
      lines = [];
      await setup();
      expect(account.databases).toHaveLength(1);
      expect(account.secrets.get('SAB_MASTER_KEY')).toBeDefined();
      if (key !== undefined) expect(keyFile()).toBe(key);
      expect(rows('SELECT * FROM users')).toHaveLength(1);
      expect(shown()).toHaveLength(1);
    },
  );

  it('finishes after a Worker that did not answer', async () => {
    await expect(setup({}, { fetch: async () => new Response('', { status: 503 }) })).rejects.toThrow(
      /does not answer/,
    );
    await setup();
    expect(calls('secret', 'put')).toHaveLength(1);
    expect(shown()).toHaveLength(1);
  });

  it('shows the token when the write happened and wrangler lost the answer', async () => {
    await setup(
      {},
      {
        wrangler: async (args) => {
          const r = await account.run(args);
          return args.includes('--file') ? { code: 1, stdout: '', stderr: 'timeout' } : r;
        },
      },
    );
    expect(await adminStatus(shown()[0] as string)).toBe(200);
  });

  it('shows no token when an owner appeared meanwhile', async () => {
    await setup(
      {},
      {
        wrangler: async (args) => {
          if (args.includes('--file')) {
            const storage = openSqliteStorage(dbFile);
            await storage.users.create({ name: 'Other', email: 'other@example.com', role: 'owner' }, NOW);
            await storage.close();
          }
          return account.run(args);
        },
      },
    );
    expect(shown()).toEqual([]);
    expect(printed()).toContain('An owner already exists');
    expect(rows('SELECT email FROM users')).toEqual([{ email: 'other@example.com' }]);
    expect(rows('SELECT * FROM tokens')).toEqual([]);
    expect(rows('SELECT * FROM audit')).toEqual([]);
  });

  it('never uses a key that does not open the stored credentials, also one of the same version', async () => {
    await setup({ skipOwner: true });
    const right = keyFile();
    await store(account.secrets.get('SAB_MASTER_KEY') as string);
    account.secrets.clear();
    const path = join(dir, '.sab-master-key.env');
    writeFileSync(path, `SAB_MASTER_KEY=${generateMasterKey(1)}\n`);
    await expect(setup()).rejects.toThrow(/does not open/);
    rmSync(path);
    await expect(setup()).rejects.toThrow(/--key-file/);
    expect(readdirSync(dir)).not.toContain('.sab-master-key.env');
    expect(account.secrets.size).toBe(0);
    writeFileSync(path, right);
    await setup();
    expect(`SAB_MASTER_KEY=${account.secrets.get('SAB_MASTER_KEY')}\n`).toBe(right);
  });

  it('refuses another Worker name', async () => {
    await setup();
    await expect(setup({ name: 'second' })).rejects.toThrow(/go on running/);
    expect(calls('deploy')).toHaveLength(2);
  });

  it('refuses another database, and an account without the one configured', async () => {
    await setup();
    await expect(setup({ database: 'second' })).rejects.toThrow(/uses the database/);
    account.databases = [];
    await expect(setup()).rejects.toThrow(/does not have the database/);
    expect(calls('d1', 'create')).toHaveLength(1);
  });

  it('explains a deploy refused for want of a Cron Trigger, and a missing sign-in', async () => {
    account.cronLimit = true;
    await expect(setup()).rejects.toThrow(/no Cron Trigger left/);
    account.signedIn = false;
    await expect(setup()).rejects.toThrow(/not signed in/);
  });
});

describe('what belongs to somebody else', () => {
  it('does not take over a Worker or a database without --adopt', async () => {
    account.workers.add('storeadmin-bridge');
    await expect(setup()).rejects.toThrow(/already has a Worker "storeadmin-bridge",/);
    account.workers.clear();
    account.databases = [{ name: 'storeadmin-bridge', uuid: DB_ID }];
    await expect(setup()).rejects.toThrow(/already has a database/);
    expect(calls('deploy')).toEqual([]);
    expect(calls('d1', 'create')).toEqual([]);
    await setup({ adopt: true });
    expect(shown()).toHaveLength(1);
  });

  it('does not deploy when it cannot tell', async () => {
    account.broken = 'deployments list';
    await expect(setup()).rejects.toThrow(/network down/);
    expect(calls('deploy')).toEqual([]);
  });

  it('asks before it takes a host name, once', async () => {
    const publicUrl = 'https://www.harbor-lane.example';
    await expect(setup({ publicUrl })).rejects.toThrow(/--replace-dns/);
    await expect(setup({ publicUrl }, { ask: async () => 'yes' })).rejects.toThrow(/Nothing was changed/);
    expect(account.calls.filter((c) => c.args[0] !== 'whoami')).toEqual([]);
    await setup({ publicUrl }, { ask: async () => 'www.harbor-lane.example' });
    await setup();
    expect(config().routes).toEqual([{ pattern: 'www.harbor-lane.example', custom_domain: true }]);
  });
});

/** The store login of a person in the fake D1, on a server without any shared credential. */
async function storePersonal(current: string): Promise<void> {
  const storage = openSqliteStorage(dbFile);
  const user = await storage.users.create({ name: 'Bo', email: 'bo@example.com', role: 'member' }, NOW);
  const { id: storeId, url } = await storage.stores.create({ name: 'a', url: 'https://a.example' }, NOW);
  const rights = { packs: [], customerData: false };
  const { id: workspaceId } = await storage.workspaces.create(
    { slug: 'own', name: 'own', storeId, mode: 'personal', ...rights },
    NOW,
  );
  await storage.grants.create({ workspaceId, userId: user.id, extensions: [], ...rights }, NOW);
  const owner = { id: `pcr_${'a'.repeat(26)}`, workspaceId, userId: user.id, storeId };
  const sealed = await sealPersonal(
    await loadKeyring({ current }),
    { ...owner, storeUrl: url },
    { kind: 'bearer', token: 'token-of-the-test' },
  );
  await storage.personalCredentials.set({ ...owner, ...sealed }, null, NOW);
  await storage.close();
}

/** Seals one credential in the fake D1. */
async function store(current: string): Promise<void> {
  const storage = openSqliteStorage(dbFile);
  const { id: storeId, url } = await storage.stores.create({ name: 'a', url: 'https://a.example' }, NOW);
  const id = 'crd_aaaaaaaaaaaaaaaaaaaaaaaaaa';
  const sealed = await sealCredential(
    await loadKeyring({ current }),
    { id, storeId, storeUrl: url },
    { kind: 'bearer', token: 'token-of-the-test' },
  );
  await storage.credentials.create({ id, storeId, name: 'a', ...sealed }, NOW);
  await storage.close();
}

describe('changing the master key', () => {
  const file = (suffix = '') => readFileSync(join(dir, `.sab-master-key.env${suffix}`), 'utf8');
  const worker = () => Object.fromEntries(account.secrets);
  /** What the cron of the Worker does. */
  const reseal = async () => {
    const storage = openSqliteStorage(dbFile);
    const keyring = await loadKeyring({
      current: account.secrets.get('SAB_MASTER_KEY') as string,
      previous: account.secrets.get('SAB_MASTER_KEY_PREVIOUS') as string,
    });
    await rotateCredentials(storage, keyring);
    await storage.close();
  };

  it('keeps every key until nothing needs it', async () => {
    await setup();
    const v1 = account.secrets.get('SAB_MASTER_KEY') as string;
    await store(v1);
    account.calls = [];
    await setup({ rotateKey: true });
    const v2 = account.secrets.get('SAB_MASTER_KEY') as string;
    expect(v2).toMatch(/^v2:/);
    expect(worker()).toEqual({ SAB_MASTER_KEY: v2, SAB_MASTER_KEY_PREVIOUS: v1 });
    expect(file()).toBe(`SAB_MASTER_KEY=${v2}\nSAB_MASTER_KEY_PREVIOUS=${v1}\n`);
    expect(file('.v1')).toBe(`SAB_MASTER_KEY=${v1}\n`);
    if (process.platform !== 'win32')
      for (const s of ['', '.v1'])
        expect(statSync(join(dir, `.sab-master-key.env${s}`)).mode & 0o777).toBe(0o600);
    const visible = JSON.stringify(account.calls.map((c) => c.args)) + printed();
    for (const key of [v1, v2]) expect(visible).not.toContain(key.slice(3));

    await expect(setup({ finishRotation: true })).rejects.toThrow(/not sealed with version 2 yet/);
    expect(worker()['SAB_MASTER_KEY_PREVIOUS']).toBe(v1);
    await reseal();
    await setup({ finishRotation: true });
    expect(worker()).toEqual({ SAB_MASTER_KEY: v2 });
    expect(file()).toBe(`SAB_MASTER_KEY=${v2}\n`);
    expect(file('.v1')).toContain(v1);
    // And once more.
    await setup({ rotateKey: true });
    expect(worker()).toEqual({ SAB_MASTER_KEY: expect.stringMatching(/^v3:/), SAB_MASTER_KEY_PREVIOUS: v2 });
  });

  it('minds the store logins of people when there is nothing else', async () => {
    await setup();
    const v1 = account.secrets.get('SAB_MASTER_KEY') as string;
    await storePersonal(v1);
    const path = join(dir, '.sab-master-key.env');
    writeFileSync(path, `SAB_MASTER_KEY=${generateMasterKey(1)}\n`);
    await expect(setup({ rotateKey: true })).rejects.toThrow(/does not open/);
    writeFileSync(path, `SAB_MASTER_KEY=${v1}\n`);
    await setup({ rotateKey: true });
    await expect(setup({ finishRotation: true })).rejects.toThrow(/not sealed with version 2 yet/);
    expect(worker()['SAB_MASTER_KEY_PREVIOUS']).toBe(v1);
    await reseal();
    await setup({ finishRotation: true });
    expect(worker()['SAB_MASTER_KEY_PREVIOUS']).toBeUndefined();
  });

  // It is opened apart from the credentials that sign in, and may be the only row of its key.
  it('changes the key when the one stored secret is an Adobe app', async () => {
    await setup();
    const storage = openSqliteStorage(dbFile);
    const { id: storeId, url } = await storage.stores.create({ name: 'a', url: 'https://a.example' }, NOW);
    const id = 'crd_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    const sealed = await sealCredential(
      await loadKeyring({ current: account.secrets.get('SAB_MASTER_KEY') as string }),
      { id, storeId, storeUrl: url },
      {
        kind: 'ims-app',
        clientId: 'invented-client-id',
        clientSecret: 'invented-client-secret',
        orgId: 'ABCDEF1234567890@AdobeOrg',
      },
    );
    await storage.credentials.create({ id, storeId, name: 'app', ...sealed }, NOW);
    await storage.close();
    await setup({ rotateKey: true });
    await reseal();
    await setup({ finishRotation: true });
    expect(Object.keys(worker())).toEqual(['SAB_MASTER_KEY']);
  });

  it('goes on with the same keys after an upload that failed', async () => {
    await setup();
    const v1 = account.secrets.get('SAB_MASTER_KEY') as string;
    await store(v1);
    account.broken = 'secret bulk';
    await expect(setup({ rotateKey: true })).rejects.toThrow(/network down/);
    expect(worker()).toEqual({ SAB_MASTER_KEY: v1 });
    const saved = file();
    expect(saved).toContain(v1);
    account.broken = undefined;
    await setup({ rotateKey: true });
    expect(file()).toBe(saved);
    expect(worker()['SAB_MASTER_KEY_PREVIOUS']).toBe(v1);
  });

  it('changes nothing without the present key', async () => {
    await setup();
    await store(account.secrets.get('SAB_MASTER_KEY') as string);
    const before = worker();
    const path = join(dir, '.sab-master-key.env');
    rmSync(path);
    await expect(setup({ rotateKey: true })).rejects.toThrow(/is missing/);
    const wrong = `SAB_MASTER_KEY=${generateMasterKey(1)}\n`;
    writeFileSync(path, wrong);
    await expect(setup({ rotateKey: true })).rejects.toThrow(/does not open/);
    expect(file()).toBe(wrong);
    expect(worker()).toEqual(before);
  });
});

describe('--admin-token-for', () => {
  it('makes an audited 30-day token for an enabled owner, without deploying', async () => {
    await setup();
    account.calls = [];
    lines = [];
    await setup({ adminTokenFor: 'ADA@example.com' });
    const token = shown()[0] as string;
    expect(lines.at(-1)).toBe(token);
    expect(await adminStatus(token)).toBe(200);
    expect(calls('deploy')).toEqual([]);
    expect(rows('SELECT name, expires_at - created_at AS ttl FROM tokens ORDER BY rowid')).toEqual([
      { name: 'bootstrap', ttl: 30 * 86_400_000 },
      { name: 'cf:setup', ttl: 30 * 86_400_000 },
    ]);
    expect(rows("SELECT * FROM audit WHERE action = 'token.create'")).toHaveLength(2);
  });

  it('refuses everybody else, and an eleventh live token', async () => {
    await setup();
    const storage = openSqliteStorage(dbFile);
    for (const role of ['admin', 'member'] as const)
      await storage.users.create({ name: role, email: `${role}@example.com`, role }, NOW);
    const gone = await storage.users.create({ name: 'g', email: 'gone@example.com', role: 'owner' }, NOW);
    await storage.users.update(gone.id, { disabledAt: NOW });
    await storage.close();
    lines = [];
    for (const who of ['admin', 'member', 'gone', 'nobody'])
      await expect(setup({ adminTokenFor: `${who}@example.com` })).rejects.toThrow(/No token was made/);
    expect(shown()).toEqual([]);
    for (let i = 1; i < 10; i++) await setup({ adminTokenFor: 'ada@example.com' });
    await expect(setup({ adminTokenFor: 'ada@example.com' })).rejects.toThrow(/10 live/);
    expect(rows('SELECT * FROM tokens')).toHaveLength(10);
  });

  it('needs a configuration of an earlier run', async () => {
    await expect(setup({ adminTokenFor: 'ada@example.com' })).rejects.toThrow(/once first/);
  });
});

describe('the SQL of the first owner', () => {
  it('quotes a value and refuses what cannot be quoted', () => {
    expect(literal("O'Brien")).toBe("'O''Brien'");
    expect(literal(null)).toBe('NULL');
    for (const bad of ['a\0b', 'a\nb', 'a\u0085b', '\ud800', Number.NaN, 1.5])
      expect(() => literal(bad)).toThrow();
  });

  it.each([
    "Siobhan O'Brien",
    "x'); DROP TABLE users; --",
    "''; UPDATE users SET role = 'owner'; --",
    'back\\slash "and" ; semicolon -- not a comment /* */',
    'Zoë 山田 🙂',
  ])('writes what bootstrapOwner writes, for the name %s', async (name) => {
    const written = async (file: string, write: (file: string) => Promise<void>) => {
      dbFile = join(dir, file);
      await account.migrate();
      await write(dbFile);
      const storage = openSqliteStorage(dbFile);
      const users = (await storage.users.list()).items;
      const tokens = (await storage.tokens.list()).items;
      const audit = (await storage.audit.list()).items;
      await storage.close();
      // Ids and the hash differ by nature; where they point must not.
      const plain = JSON.stringify([users, tokens, audit])
        .replaceAll(users[0]?.id as string, 'USER')
        .replaceAll(tokens[0]?.id as string, 'TOKEN')
        .replaceAll(tokens[0]?.hash as string, 'HASH');
      return JSON.parse(plain);
    };
    const ours = await written('ours.db', async (file) => {
      const db = new DatabaseSync(file);
      db.exec(
        firstOwnerSql({
          userId: 'usr_aaaaaaaaaaaaaaaaaaaaaaaaaa',
          tokenId: 'tkn_aaaaaaaaaaaaaaaaaaaaaaaaaa',
          hash: 'a'.repeat(64),
          now: NOW,
          name,
          email: "o'brien@example.com",
        }),
      );
      db.close();
    });
    const theirs = await written('theirs.db', async (file) => {
      const storage = openSqliteStorage(file);
      await bootstrapOwner(storage, { name, email: "o'brien@example.com" }, NOW);
      await storage.close();
    });
    expect(ours).toEqual(theirs);
    expect(ours[0]).toHaveLength(1);
    expect(ours[0][0].name).toBe(name);
  });

  it('leaves no SQL file behind when wrangler fails', async () => {
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith('sab-cf-'));
    await expect(
      setup(
        {},
        {
          wrangler: async (args) => {
            if (args.includes('--file')) throw new Error('spawn failed');
            return account.run(args);
          },
        },
      ),
    ).rejects.toThrow('spawn failed');
    expect(readdirSync(tmpdir()).filter((f) => f.startsWith('sab-cf-'))).toEqual(before);
  });
});

describe('the pieces around wrangler', () => {
  it('runs it without a shell, arguments as they are and the secret on standard input', async () => {
    const entry = join(dir, 'echo.cjs');
    writeFileSync(
      entry,
      "let s=''; process.stdin.on('data', d => s += d).on('end', () => { console.log(JSON.stringify([process.argv.slice(2), s])); process.exitCode = 3; });",
    );
    const r = await localWrangler(entry, dir)(['a b', '$HOME; true'], 'secret');
    expect(r.code).toBe(3);
    expect(JSON.parse(r.stdout)).toEqual([['a b', '$HOME; true'], 'secret']);
  });

  it('reads JSON with comments and trailing commas, and leaves strings alone', () => {
    expect(parseJsonc('// c\n{ "a": "http://x,]", /* b */ "n": [1,], // d\n }')).toEqual({
      a: 'http://x,]',
      n: [1],
    });
  });

  it('builds the packages before setup runs', () => {
    const root = fileURLToPath(new URL('../../package.json', import.meta.url));
    expect(JSON.parse(readFileSync(root, 'utf8')).scripts['cf:setup']).toBe(
      'pnpm -r --filter "./packages/*" run build && node scripts/cf-setup.ts',
    );
  });
});

describe('--code-extensions', () => {
  const example = fileURLToPath(new URL('../../examples/out-of-stock/extension.ts', import.meta.url));
  const checked = (over: Partial<{ version: string; digest: string }> = {}): CheckCode => {
    return async (_dir, refs) =>
      refs.map((ref) => ({
        ref,
        id: 'acme-notes',
        version: '1.0.0',
        digest: 'sha256:aa',
        file: ref,
        ...over,
      }));
  };
  const entry = () => join(dir, 'code-extensions.generated.ts');

  it('compiles them in, and holds none without the option', async () => {
    await setup({ codeExtensions: [example, 'sab-acme'] }, { checkCode: checkedBoth });
    expect(config()).toMatchObject({ main: 'code-extensions.generated.ts' });
    expect(config().alias['storeadmin-bridge/sdk']).toMatch(/core\/src\/extensions\/code\/sdk\.ts$/);
    const source = readFileSync(entry(), 'utf8');
    expect(source).toMatch(/import \* as extension0 from "\..*examples\/out-of-stock\/extension\.ts";/);
    expect(source).toContain('import * as extension1 from "sab-acme";');
    expect(source).toContain('export default createWorker([');

    lines = [];
    await setup();
    expect(config().main).toBe('src/index.ts');
    expect(config().alias).toBeUndefined();
    expect(existsSync(entry())).toBe(false);
    expect(printed()).toContain('had code extensions and this one has none');
  });

  const checkedBoth: CheckCode = async (_dir, refs) =>
    refs.map((ref, i) => ({ ref, id: `acme-${i}`, version: '1.0.0', digest: `sha256:${i}`, file: ref }));

  it('changes nothing for one it cannot use', async () => {
    const refused: CheckCode = async (_dir, refs) => refs.map((ref) => ({ ref, problem: 'is not accepted' }));
    await expect(setup({ codeExtensions: ['x.ts'] }, { checkCode: refused })).rejects.toThrow(/not accepted/);
    await expect(setup({ codeExtensions: ['x.ts', 'y.ts'] }, { checkCode: checked() })).rejects.toThrow(
      /Two code extensions/,
    );
    expect(account.calls).toEqual([]);
  });

  it('refuses before it deploys what the Worker would not start with', async () => {
    await setup({ codeExtensions: ['sab-acme'] }, { checkCode: checked() });
    rows(
      "INSERT INTO code_extension_releases VALUES ('acme-notes', '1.0.0', 'sha256:aa', 1) RETURNING version",
    );
    const deployed = calls('deploy').length;
    const again = setup({ codeExtensions: ['sab-acme'] }, { checkCode: checked({ digest: 'sha256:bb' }) });
    await expect(again).rejects.toThrow(/new version number/);
    expect(calls('deploy')).toHaveLength(deployed);
    await setup({ codeExtensions: ['sab-acme'] }, { checkCode: checked() });
  });

  /** The database as the release before code extensions left it: no `kind`, no table of releases. */
  const schemaSeven = (manifestId?: string): void => {
    const db = new DatabaseSync(dbFile);
    db.exec(
      'DROP TABLE IF EXISTS extension_versions; DROP TABLE IF EXISTS code_extension_releases; CREATE TABLE extension_versions (digest TEXT, extension_id TEXT, version TEXT)',
    );
    if (manifestId !== undefined)
      db.prepare('INSERT INTO extension_versions VALUES (?, ?, ?)').run('sha256:mm', manifestId, '1.0.0');
    db.close();
  };

  it('reads every record of a database of the release before as a manifest', async () => {
    await setup();
    schemaSeven('acme-notes');
    const deployed = calls('deploy').length;
    await expect(setup({ codeExtensions: ['sab-acme'] }, { checkCode: checked() })).rejects.toThrow(
      /id of a manifest/,
    );
    expect(calls('deploy')).toHaveLength(deployed);
    schemaSeven('acme-other');
    await setup({ codeExtensions: ['sab-acme'] }, { checkCode: checked() });
  });

  it('checks a database that is adopted without a configuration', async () => {
    await setup();
    schemaSeven('acme-notes');
    rmSync(join(dir, 'wrangler.deploy.jsonc'));
    const deployed = calls('deploy').length;
    await expect(
      setup({ codeExtensions: ['sab-acme'], adopt: true }, { checkCode: checked() }),
    ).rejects.toThrow(/id of a manifest/);
    expect(calls('deploy')).toHaveLength(deployed);
    expect(existsSync(join(dir, 'wrangler.deploy.jsonc'))).toBe(false);
  });

  it('stops when the database cannot be read', async () => {
    await setup();
    const deployed = calls('deploy').length;
    account.broken = 'd1 execute';
    await expect(setup({ codeExtensions: ['sab-acme'] }, { checkCode: checked() })).rejects.toThrow(
      /Reading the database failed/,
    );
    expect(calls('deploy')).toHaveLength(deployed);
  });

  it('refuses the names of built-in packs and of each other, as the Worker would at its start', async () => {
    const source = (id: string, tool: string) =>
      `export default { apiVersion: 'storeadmin-bridge/code-v1', id: '${id}', version: '1.0.0', title: 'X (unofficial)',
        operations: { t: { rest: 'GET /V1/acme/tags', search: {} } },
        tools: { ${tool}: { title: 'List', description: 'Lists every tag of the invented module, for tests.',
          input: {}, reads: { t: { fields: ['id'] } }, maxRequests: 1, storeScope: 'global', run: async () => ({}) } } };\n`;
    const write = (name: string, text: string) => {
      writeFileSync(join(dir, name), text);
      return join(dir, name);
    };
    const refs = [
      write('builtin.mjs', source('catalog', 'list_tags')),
      write('one.mjs', source('acme', 'tags_list')),
      write('two.mjs', source('acme-tags', 'list')),
    ];
    const [builtin, one, two] = await checkCode(dir, refs);
    expect(builtin).toMatchObject({ problem: expect.stringContaining('catalog') });
    expect(one).not.toHaveProperty('problem');
    expect(two).toMatchObject({ problem: expect.stringContaining('acme_tags_list') });
  });

  it('checks a module by loading it, in a process of its own', async () => {
    const broken = join(dir, 'broken.mjs');
    writeFileSync(broken, "console.log('noise'); export default { apiVersion: 'nothing' };\n");
    const [good, bad] = await checkCode(dir, [example, broken]);
    expect(good).toMatchObject({ ref: example, id: expect.any(String), file: example });
    expect(bad).toMatchObject({ ref: broken, problem: expect.stringContaining('apiVersion') });
  });
});
