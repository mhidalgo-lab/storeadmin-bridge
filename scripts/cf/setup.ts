// SPDX-License-Identifier: Apache-2.0
// `pnpm cf:setup` (ADR-0018): everything a deployment on Cloudflare needs. It can stop anywhere and be run again:
// it never makes a second database and never replaces a master key.
//
//   1. finds the D1 database, or creates it;
//   2. writes apps/worker/wrangler.deploy.jsonc and deploys;
//   3. makes the master key when the Worker has none, keeps it in a file only you can read and hands it to wrangler on
//      standard input;
//   4. waits for the Worker, which creates its tables at its first request;
//   5. writes the first owner and the hash of their admin token to the database, and shows the token once.
// The token is the only secret this prints.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Ask } from '../../apps/cli/src/prompt.ts';
import { generateMasterKey, parseMasterKey } from '../../packages/auth/src/keyring.ts';
import { hashToken, newToken } from '../../packages/auth/src/tokens.ts';
import { email as emailRules, userName as nameRules } from '../../packages/http-app/src/admin/schemas.ts';
import { newId } from '../../packages/storage/src/ids.ts';
import { buildConfig, databasesOf, type Json, readJsonc, SetupError, varsOf } from './config.ts';
import { firstOwnerSql, literal, ownerTokenSql } from './owner.ts';
import type { Wrangler, WranglerResult } from './wrangler.ts';

const DEFAULT_NAME = 'storeadmin-bridge';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const WORKER_DIR = resolve(ROOT, 'apps/worker');
const KEY_PREFIX = '.sab-master-key';
const HEALTH_TRIES = 40;

export interface SetupOptions {
  readonly publicUrl?: string | undefined;
  readonly name?: string | undefined;
  readonly database?: string | undefined;
  readonly plan?: string | undefined;
  readonly keyFile?: string | undefined;
  readonly ownerName?: string | undefined;
  readonly ownerEmail?: string | undefined;
  /** Only make a new admin token for this owner. */
  readonly adminTokenFor?: string | undefined;
  readonly skipOwner?: boolean | undefined;
  /** Where the configurations are; tests use a folder of their own. */
  readonly workerDir?: string | undefined;
}

export interface SetupDeps {
  readonly wrangler: Wrangler;
  readonly out: (line: string) => void;
  /** Asks on the terminal; absent when there is none. */
  readonly ask?: Ask | undefined;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<unknown>;
  readonly now?: () => number;
}

const DEPLOY = 'wrangler.deploy.jsonc';

/** wrangler's own last lines: they hold the reason, and no secret of ours. */
function failed(what: string, r: WranglerResult): SetupError {
  const lines = (r.stderr.trim() || r.stdout.trim()).split('\n').slice(-8);
  return new SetupError([`${what} failed.`, ...lines].join('\n').trim());
}

/** The JSON in what wrangler printed, which may start with other lines. */
function json<T>(what: string, r: WranglerResult): T {
  if (r.code !== 0) throw failed(what, r);
  const start = /^[[{]/m.exec(r.stdout)?.index;
  try {
    return JSON.parse(r.stdout.slice(start ?? 0)) as T;
  } catch {
    throw new SetupError(`${what} failed: wrangler did not answer with JSON.`);
  }
}

/** The one database this deployment uses, and its commands. */
function d1(wrangler: Wrangler, database: string, config: string) {
  const target = ['d1', 'execute', database, '--remote', '--config', config];
  const query = (sql: string) => wrangler([...target, '--json', '--command', sql]);
  return {
    query,
    async count(sql: string): Promise<number> {
      const r = await query(sql);
      return Number(
        json<Array<{ results: Array<{ n: number }> }>>('Reading the database', r)[0]?.results[0]?.n,
      );
    },
    /** Through a private file, run as a whole: the names and addresses stay off the command line. */
    async file(sql: string): Promise<WranglerResult> {
      const dir = mkdtempSync(join(tmpdir(), 'sab-cf-'));
      try {
        const path = join(dir, 'owner.sql');
        writeFileSync(path, sql, { mode: 0o600, flag: 'wx' });
        return await wrangler([...target, '--yes', '--file', path]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
type D1 = ReturnType<typeof d1>;

function checked(rules: typeof nameRules | typeof emailRules, value: string, what: string): string {
  const parsed = rules.safeParse(value);
  // Never repeats the input.
  if (!parsed.success) throw new SetupError(what);
  return parsed.data;
}
const ownerName = (v: string) =>
  checked(nameRules, v, 'The owner name must be 1 to 200 characters without control characters.');
const ownerEmail = (v: string) => checked(emailRules, v, 'The owner email is not a valid email address.');

async function answer(
  ask: Ask | undefined,
  question: string,
  check: (v: string) => string,
  out: (line: string) => void,
): Promise<string> {
  if (ask === undefined)
    throw new SetupError(
      'There is no owner yet and no terminal to ask on: give --owner-name and --owner-email, or --skip-owner.',
    );
  for (let tries = 1; ; tries++) {
    try {
      return check(await ask(question));
    } catch (error) {
      if (!(error instanceof SetupError) || tries === 3) throw error;
      out(error.message);
    }
  }
}

/** Writes the owner or the token, and says whether it is really there: only then may the token be shown. */
async function written(db: D1, sql: string, tokenId: string): Promise<{ ok: boolean; run: WranglerResult }> {
  // Looked at also after a failure: wrangler can lose the answer of a write that happened.
  const run = await db.file(sql);
  try {
    const n = await db.count(`SELECT COUNT(*) AS n FROM tokens WHERE id = ${literal(tokenId)}`);
    return { ok: n === 1, run };
  } catch (error) {
    throw new SetupError(
      `Could not check what was written, so no token is shown. If an owner exists now, run \`pnpm cf:setup --admin-token-for <their email>\`.\n${(error as Error).message}`,
    );
  }
}

function showToken(out: (line: string) => void, who: string, token: string): void {
  out('');
  out(`The admin token of ${who}, shown once and valid for 30 days. Keep it in a password manager:`);
  out(token);
}

async function newAdminToken(email: string, db: D1, deps: SetupDeps): Promise<void> {
  const token = newToken('admin');
  const tokenId = newId('tkn');
  const now = (deps.now ?? Date.now)();
  const sql = ownerTokenSql({ email, tokenId, hash: await hashToken(token), now });
  const { ok, run } = await written(db, sql, tokenId);
  if (!ok) {
    if (run.code !== 0) throw failed('Writing the token', run);
    throw new SetupError(
      'No token was made: there is no enabled owner with that email, or they already hold 10 live admin tokens.',
    );
  }
  showToken(deps.out, email, token);
}

/** A key file inside the repository must be one git ignores. */
function keyPath(option: string | undefined, workerDir: string): string {
  const path = resolve(option ?? join(workerDir, `${KEY_PREFIX}.env`));
  if (path.startsWith(resolve(ROOT) + sep) && !basename(path).startsWith(KEY_PREFIX))
    throw new SetupError(
      `A key file inside the repository must be named ${KEY_PREFIX}*, so that git ignores it.`,
    );
  return path;
}

function savedKey(path: string): { key: string; version: number } | undefined {
  if (!existsSync(path)) return undefined;
  const key = /^SAB_MASTER_KEY=(.*)$/m.exec(readFileSync(path, 'utf8'))?.[1]?.trim();
  try {
    return { key: key as string, version: parseMasterKey(key ?? '').version };
  } catch {
    throw new SetupError(
      `${path} exists but holds no SAB_MASTER_KEY=v<N>:... line. Move it away (keep it if it matters) and run setup again.`,
    );
  }
}

async function masterKey(
  wrangler: Wrangler,
  db: D1,
  config: string,
  path: string,
  out: (line: string) => void,
): Promise<void> {
  const listed = await wrangler(['secret', 'list', '--format', 'json', '--config', config]);
  if (
    json<Array<{ name: string }>>('Listing the secrets of the Worker', listed).some(
      (s) => s.name === 'SAB_MASTER_KEY',
    )
  ) {
    out('The Worker already has its master key.');
    return;
  }
  let saved = savedKey(path);
  // A key other than the one that sealed the stored credentials would leave them unreadable.
  const probe = await db.query(`SELECT COUNT(*) AS n FROM credentials WHERE kv <> ${saved?.version ?? -1}`);
  // A database the Worker has not used yet has no tables.
  if (!/no such table/i.test(probe.stdout + probe.stderr)) {
    const rows = json<Array<{ results: Array<{ n: number }> }>>('Looking for stored credentials', probe);
    if (rows[0]?.results[0]?.n !== 0)
      throw new SetupError(
        `The Worker has no SAB_MASTER_KEY, but the database holds credentials that ${saved ? `the key in ${path} did not seal` : 'another key sealed'}. Put their key in a file as SAB_MASTER_KEY=v<N>:... and give it with --key-file.`,
      );
  }
  if (saved === undefined) {
    saved = { key: generateMasterKey(1), version: 1 };
    // `wx`: never over another file.
    writeFileSync(path, `SAB_MASTER_KEY=${saved.key}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(path, 0o600);
    out(`A new master key is in ${path}.`);
    out('COPY IT INTO A PASSWORD MANAGER NOW. Without it the stored credentials cannot be recovered.');
  } else out(`Using the master key in ${path}.`);
  const put = await wrangler(['secret', 'put', 'SAB_MASTER_KEY', '--config', config], saved.key);
  if (put.code !== 0) throw failed('Storing SAB_MASTER_KEY', put);
}

function publicOrigin(text: string): string {
  const u = URL.parse(text.trim());
  if (u === null || u.protocol !== 'https:' || u.port !== '' || u.href !== `${u.origin}/`)
    throw new SetupError('--public-url must be an https address without a port or a path.');
  return u.origin;
}

async function healthy(url: string, deps: SetupDeps): Promise<boolean> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let i = 0; i < HEALTH_TRIES; i++) {
    try {
      const res = await (deps.fetch ?? fetch)(`${url}/healthz`, { signal: AbortSignal.timeout(10_000) });
      if (res.status === 200 && (await res.text()).trim() === 'ok') return true;
    } catch {
      // Not there yet: a new address takes a while.
    }
    await sleep(3000);
  }
  return false;
}

export async function runSetup(options: SetupOptions, deps: SetupDeps): Promise<void> {
  const { wrangler, out } = deps;
  const workerDir = options.workerDir ?? WORKER_DIR;
  const configPath = join(workerDir, DEPLOY);
  const existing = readJsonc(configPath);
  const bound = databasesOf(existing).find((d) => d.binding === 'DB');
  // Everything that can be refused without Cloudflare is, before anything changes.
  const tokenFor = options.adminTokenFor === undefined ? undefined : ownerEmail(options.adminTokenFor);
  const given = {
    name: options.ownerName === undefined ? undefined : ownerName(options.ownerName),
    email: options.ownerEmail === undefined ? undefined : ownerEmail(options.ownerEmail),
  };

  const who = await wrangler(['whoami']);
  if (who.code !== 0 || /not authenticated/i.test(who.stdout + who.stderr))
    throw new SetupError(
      'wrangler is not signed in. Run `pnpm --filter @storeadmin-bridge/worker exec wrangler login` first.',
    );

  if (tokenFor !== undefined) {
    if (bound === undefined)
      throw new SetupError(`There is no ${DEPLOY} here: run \`pnpm cf:setup\` once first.`);
    await newAdminToken(tokenFor, d1(wrangler, bound.database_name, configPath), deps);
    return;
  }

  const base = readJsonc(join(workerDir, 'wrangler.jsonc'));
  if (base === undefined) throw new SetupError('apps/worker/wrangler.jsonc is missing.');
  // A later run without options means the same deployment, not a second one with the default names.
  const name = options.name ?? (existing?.['name'] as string | undefined) ?? DEFAULT_NAME;
  const database = options.database ?? bound?.database_name ?? DEFAULT_NAME;
  const plan = options.plan ?? varsOf(existing)['SAB_PLAN'] ?? 'free';
  const address = options.publicUrl ?? varsOf(existing)['SAB_PUBLIC_URL'];
  let publicUrl = address === undefined ? undefined : publicOrigin(address);
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name))
    throw new SetupError('The Worker name must be lower-case letters, digits and "-".');
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(database))
    throw new SetupError('The database name must be letters, digits, "-" and "_".');
  if (plan !== 'free' && plan !== 'paid') throw new SetupError('--plan must be free or paid.');
  if (bound !== undefined && bound.database_name !== database)
    throw new SetupError(
      `${DEPLOY} uses the database "${bound.database_name}". To start another deployment, move that file away first.`,
    );
  const keyFile = keyPath(options.keyFile, workerDir);

  // 1. The database.
  const find = async () =>
    json<Array<{ name: string; uuid: string }>>(
      'Listing the databases',
      await wrangler(['d1', 'list', '--json']),
    ).find((d) => d.name === database)?.uuid;
  let databaseId = await find();
  if (bound !== undefined && databaseId !== bound.database_id)
    throw new SetupError(
      `This account does not have the database that ${DEPLOY} names. Check the account (CLOUDFLARE_ACCOUNT_ID); to start over, move that file away.`,
    );
  if (databaseId === undefined) {
    out(`Creating the database "${database}".`);
    const made = await wrangler(['d1', 'create', database]);
    if (made.code !== 0) throw failed('Creating the database', made);
    databaseId = await find();
    if (databaseId === undefined)
      throw new SetupError('The new database is not listed yet. Run setup again.');
  }

  // 2. The configuration and the deployment. The Worker must exist before it can hold a secret.
  const id = databaseId;
  const write = (): void => {
    const config: Json = buildConfig({ base, existing, name, database, databaseId: id, plan, publicUrl });
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  };
  const deploy = async (): Promise<string> => {
    out('Deploying the Worker.');
    const r = await wrangler(['deploy', '--config', configPath]);
    const said = `${r.stdout}\n${r.stderr}`;
    if (r.code === 0) return said;
    // wrangler's last lines do not say it (L-221).
    if (/code: 10072\]|cron triggers per account/i.test(said))
      throw new SetupError(
        'This account has no Cron Trigger left (Workers Free allows 5, and the Worker needs 1). Remove one from another Worker or move to Workers Paid, then run setup again.',
      );
    throw failed('Deploying the Worker', r);
  };
  write();
  const said = await deploy();
  if (publicUrl === undefined) {
    publicUrl = /https:\/\/[a-z0-9.-]+\.workers\.dev/i.exec(said)?.[0];
    if (publicUrl === undefined)
      throw new SetupError('The deploy did not tell the address. Run setup again with --public-url.');
    write();
    await deploy();
  }

  // 3. and 4.
  const db = d1(wrangler, database, configPath);
  await masterKey(wrangler, db, configPath, keyFile, out);
  out(`Waiting for ${publicUrl}/healthz.`);
  if (!(await healthy(publicUrl, deps)))
    throw new SetupError(
      `The Worker does not answer at ${publicUrl}/healthz. Run setup again in a few minutes; if it stays so, read the log with \`wrangler tail\`.`,
    );

  out('');
  out(`The server is at ${publicUrl}. Manage it with:`);
  out(`  export SAB_ADMIN_URL=${publicUrl}`);
  out('  export SAB_ADMIN_TOKEN=<your admin token>');
  out('Then add a store: docs/guide/cloudflare.md.');

  // 5. The first owner.
  if (options.skipOwner === true) return;
  const owners = () => db.count("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'");
  const exists =
    'An owner already exists. For a new token of theirs: pnpm cf:setup --admin-token-for <email>';
  if ((await owners()) > 0) {
    out(exists);
    return;
  }
  const person = {
    name: given.name ?? (await answer(deps.ask, 'Your name (the first owner): ', ownerName, out)),
    email: given.email ?? (await answer(deps.ask, 'Your email: ', ownerEmail, out)),
  };
  const token = newToken('admin');
  const tokenId = newId('tkn');
  const sql = firstOwnerSql({
    ...person,
    userId: newId('usr'),
    tokenId,
    hash: await hashToken(token),
    now: (deps.now ?? Date.now)(),
  });
  const { ok, run } = await written(db, sql, tokenId);
  if (ok) showToken(out, person.email, token);
  else if (run.code !== 0 || (await owners()) === 0) throw failed('Writing the first owner', run);
  else out(exists);
}
