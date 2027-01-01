// SPDX-License-Identifier: Apache-2.0
// The commands that speak to the admin API, local or remote. A record is named by its id, or by what a person knows it
// by: a user's email, a workspace's slug, the name of a store or a credential.
import { type Extension, parseExtension } from '@storeadmin-bridge/core';
import type { Env } from '../config.ts';
import { describe } from '../extension/check.ts';
import { BUNDLED, bundledFile, readText } from '../extension/load.ts';
import { type FlagSpec, type Parsed, UsageError } from './args.ts';
import { configCommands } from './config-commands.ts';
import { block, cell, oneLine, type Row, table } from './output.ts';
import {
  GRANT_ADD_WORDS,
  GRANT_WORDS,
  QUOTA_SPEC,
  quotaBody,
  USAGE_COLUMNS,
  usageRows,
  WORKSPACE_ADD_WORDS,
  WORKSPACE_WORDS,
} from './quota-flags.ts';
import { askYes, readSecrets, SECRET_FIELDS, type SecretField, type TtyLike } from './secret.ts';
import { ApiFailure, type Transport } from './transport.ts';

export interface Ctx {
  readonly args: Parsed;
  readonly env: Env;
  readonly stdin: TtyLike | undefined;
  readonly api: Transport;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

export interface Command {
  /** The words after `admin`. */
  readonly words: string;
  /** What follows them, for the help. */
  readonly usage: string;
  readonly flags?: FlagSpec;
  /** How many names or ids follow. */
  readonly args?: number;
  run(ctx: Ctx): Promise<number>;
  /** On the database itself it needs the code extensions, which loading runs: no other command does. */
  readonly code?: boolean;
}

const str = (c: Ctx, name: string): string | undefined => c.args.flags[name] as string | undefined;
const many = (c: Ctx, name: string): string[] | undefined => c.args.flags[name] as string[] | undefined;
const bool = (c: Ctx, name: string): boolean | undefined => c.args.flags[name] as boolean | undefined;
const json = (c: Ctx): boolean => bool(c, 'json') === true;
const arg = (c: Ctx, n = 0): string => c.args.positionals[n] as string;

function required(c: Ctx, name: string, flag = name): string {
  const value = str(c, name);
  if (value === undefined) throw new UsageError(`--${flag} is needed.`);
  return value;
}

/** Only what was given. */
const given = (o: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

async function call(c: Ctx, method: string, path: string, body?: unknown): Promise<Row> {
  const reply = await c.api.request(method, path, body);
  if (reply.status < 300) return (reply.json ?? {}) as Row;
  const error = ((reply.json ?? {}) as { error?: Record<string, unknown> }).error ?? {};
  const details = [error['errors'], error['warnings']].flatMap((l) =>
    Array.isArray(l) ? l.map(String) : [],
  );
  const fields = error['fields'];
  if (typeof fields === 'object' && fields !== null)
    details.push(...Object.entries(fields).map(([k, v]) => `${k}: ${cell(k, v)}`));
  throw new ApiFailure(
    String(error['code'] ?? `HTTP ${reply.status}`),
    String(error['message'] ?? 'The server refused the request.'),
    error['hint'] === undefined ? undefined : String(error['hint']),
    details,
  );
}

const query = (params: Record<string, unknown>): string => {
  const q = new URLSearchParams(
    Object.entries(given(params)).map(([k, v]) => [k, String(v)] as [string, string]),
  ).toString();
  return q === '' ? '' : `?${q}`;
};

/** Every page, up to `most` rows. */
async function all(
  c: Ctx,
  path: string,
  params: Record<string, unknown> = {},
  most = 10_000,
): Promise<Row[]> {
  const rows: Row[] = [];
  let after: unknown;
  do {
    const page = await call(c, 'GET', `${path}${query({ ...params, limit: Math.min(100, most), after })}`);
    rows.push(...((page['items'] ?? []) as Row[]));
    after = page['next'];
  } while (after !== undefined && rows.length < most);
  return rows.slice(0, most);
}

async function find(c: Ctx, path: string, ref: string, key: string, what: string): Promise<Row> {
  const found = (await all(c, path)).filter(
    (r) => r['id'] === ref || r[key] === ref.toLowerCase() || r[key] === ref,
  );
  if (found.length === 1) return found[0] as Row;
  throw new ApiFailure(
    'SAB_NOT_FOUND',
    found.length === 0 ? `There is no such ${what}.` : `More than one ${what} has that ${key}: use its id.`,
  );
}

const user = (c: Ctx, ref: string) => find(c, '/users', ref, 'email', 'user');
const store = (c: Ctx, ref: string) => find(c, '/stores', ref, 'name', 'store');
const credential = (c: Ctx, ref: string) => find(c, '/credentials', ref, 'name', 'credential');
const workspace = (c: Ctx, ref: string) => find(c, '/workspaces', ref, 'slug', 'workspace');
const id = (row: Row): string => String(row['id']);
const optional = async (
  c: Ctx,
  ref: string | undefined,
  by: (c: Ctx, ref: string) => Promise<Row>,
): Promise<string | undefined> => (ref === undefined ? undefined : id(await by(c, ref)));

function print(c: Ctx, value: Row): number {
  c.out(json(c) ? JSON.stringify(value, null, 2) : block(value));
  return 0;
}

function printList(c: Ctx, rows: Row[], columns: readonly string[]): number {
  c.out(json(c) ? JSON.stringify(rows, null, 2) : table(columns, rows));
  return 0;
}

function done(c: Ctx, text: string): number {
  c.out(json(c) ? '{}' : text);
  return 0;
}

/** `--yes`, or a yes on standard input. */
async function confirmed(c: Ctx, question: string): Promise<boolean> {
  if (bool(c, 'yes') === true) return true;
  const yes = c.stdin !== undefined && (await askYes(c.stdin, c.err, question));
  if (!yes) c.err('Nothing was changed.');
  return yes;
}

const SECRET_FLAGS: FlagSpec = { 'secret-env': 'string', 'secret-stdin': 'boolean' };
const SECRETS: Record<string, readonly SecretField[]> = {
  ...SECRET_FIELDS,
  'ims-app': SECRET_FIELDS.ims,
};
/** Not secrets, but sealed with the secret, so they are given again with every new one. */
const IMS_FLAGS: FlagSpec = { 'client-id': 'string', 'org-id': 'string' };

async function secretBody(c: Ctx, kind: string, username: string | undefined): Promise<Row> {
  const fields = Object.hasOwn(SECRETS, kind) ? SECRETS[kind] : undefined;
  if (fields === undefined) throw new UsageError('--kind is oauth, bearer, admin, ims or ims-app.');
  if ((kind === 'admin') !== (username !== undefined))
    throw new UsageError('--username goes with --kind admin, and is needed there.');
  const clientId = str(c, 'clientId');
  const orgId = str(c, 'orgId');
  const adobe = kind === 'ims' || kind === 'ims-app';
  if (adobe ? clientId === undefined || orgId === undefined : (clientId ?? orgId) !== undefined)
    throw new UsageError(
      '--client-id and --org-id go with --kind ims or ims-app, and are both needed there.',
    );
  const values = await readSecrets(
    { stdin: bool(c, 'secretStdin') === true, env: str(c, 'secretEnv') },
    fields,
    c.env,
    c.stdin,
    c.err,
  );
  return { authKind: kind, ...given({ username, clientId, orgId }), ...values };
}

const USER_COLUMNS = ['id', 'email', 'name', 'role', 'disabledAt'];
const CREDENTIAL_COLUMNS = ['id', 'name', 'authKind', 'username', 'hint', 'validation'];
const WORKSPACE_COLUMNS = ['id', 'slug', 'name', 'mode', 'packs', 'customerData', 'writes', 'storeView'];
const TOKEN_COLUMNS = ['id', 'kind', 'name', 'userId', 'workspaceId', 'expiresAt', 'revokedAt', 'lastUsedAt'];
const APP_COLUMNS = ['id', 'name', 'kind', 'verifiedHost', 'liveDevices', 'lastUsedAt', 'disabledAt'];
const LOGIN_COLUMNS = ['id', 'workspaceId', 'userId', 'authKind', 'expiresAt', 'updatedAt'];
const AUDIT_COLUMNS = ['at', 'kind', 'action', 'outcome', 'userId', 'workspaceId', 'targetId', 'errorCode'];

const users: Command[] = [
  {
    words: 'user add',
    usage: '--name <name> --email <email> [--role member|admin|owner]',
    flags: { name: 'string', email: 'string', role: 'string' },
    async run(c) {
      const body = given({ name: required(c, 'name'), email: required(c, 'email'), role: str(c, 'role') });
      return print(c, await call(c, 'POST', '/users', body));
    },
  },
  { words: 'user list', usage: '', run: async (c) => printList(c, await all(c, '/users'), USER_COLUMNS) },
  {
    words: 'user show',
    usage: '<id or email>',
    args: 1,
    async run(c) {
      const found = await user(c, arg(c));
      const { identity } = await call(c, 'GET', `/users/${id(found)}/identity`);
      return print(c, { ...found, identity });
    },
  },
  {
    words: 'user unbind',
    usage: '<id or email>',
    args: 1,
    async run(c) {
      await call(c, 'POST', `/users/${id(await user(c, arg(c)))}/unbind`);
      return done(c, 'The identity was removed and their sessions ended.');
    },
  },
  {
    words: 'user update',
    usage: '<id or email> [--name <name>] [--role <role>] [--disabled | --no-disabled]',
    args: 1,
    flags: { name: 'string', role: 'string', disabled: 'boolean' },
    async run(c) {
      const body = given({ name: str(c, 'name'), role: str(c, 'role'), disabled: bool(c, 'disabled') });
      return print(c, await call(c, 'PATCH', `/users/${id(await user(c, arg(c)))}`, body));
    },
  },
  {
    words: 'user erase',
    usage: '<id or email> [--yes]',
    args: 1,
    flags: { yes: 'boolean' },
    async run(c) {
      const found = await user(c, arg(c));
      const ask = `Erase ${oneLine(String(found['email']))}, with their tokens and grants? This cannot be undone.`;
      if (!(await confirmed(c, ask))) return 1;
      return print(c, await call(c, 'POST', `/users/${id(found)}/erase`));
    },
  },
];

const stores: Command[] = [
  {
    words: 'store add',
    usage: '--name <name> --url <https address>',
    flags: { name: 'string', url: 'string' },
    async run(c) {
      return print(
        c,
        await call(c, 'POST', '/stores', { name: required(c, 'name'), url: required(c, 'url') }),
      );
    },
  },
  {
    words: 'store list',
    usage: '',
    run: async (c) => printList(c, await all(c, '/stores'), ['id', 'name', 'url']),
  },
  { words: 'store show', usage: '<id or name>', args: 1, run: async (c) => print(c, await store(c, arg(c))) },
  {
    words: 'store remove',
    usage: '<id or name>',
    args: 1,
    async run(c) {
      await call(c, 'DELETE', `/stores/${id(await store(c, arg(c)))}`);
      return done(c, 'The store was removed.');
    },
  },
  {
    words: 'credential add',
    usage:
      '--store <id or name> --name <name> --kind oauth|bearer|admin|ims|ims-app [--username <user>] [--client-id <id> --org-id <id>] (--secret-stdin | --secret-env <NAME or PREFIX>)',
    flags: {
      store: 'string',
      name: 'string',
      kind: 'string',
      username: 'string',
      ...IMS_FLAGS,
      ...SECRET_FLAGS,
    },
    async run(c) {
      const name = required(c, 'name');
      const kind = required(c, 'kind');
      const storeId = id(await store(c, required(c, 'store')));
      const secret = await secretBody(c, kind, str(c, 'username'));
      return print(c, await call(c, 'POST', '/credentials', { storeId, name, ...secret }));
    },
  },
  {
    words: 'credential list',
    usage: '[--store <id or name>]',
    flags: { store: 'string' },
    async run(c) {
      const storeId = await optional(c, str(c, 'store'), store);
      return printList(c, await all(c, '/credentials', { storeId }), CREDENTIAL_COLUMNS);
    },
  },
  {
    words: 'credential show',
    usage: '<id or name>',
    args: 1,
    run: async (c) => print(c, await credential(c, arg(c))),
  },
  {
    words: 'credential replace',
    usage:
      '<id or name> [--username <user>] [--client-id <id> --org-id <id>] (--secret-stdin | --secret-env <NAME or PREFIX>)',
    args: 1,
    flags: { username: 'string', ...IMS_FLAGS, ...SECRET_FLAGS },
    async run(c) {
      const current = await credential(c, arg(c));
      const kind = String(current['authKind']);
      const username = str(c, 'username') ?? (current['username'] as string | undefined);
      const body = await secretBody(c, kind, username);
      return print(c, await call(c, 'PUT', `/credentials/${id(current)}/secret`, body));
    },
  },
  {
    words: 'credential test',
    usage: '<id or name>',
    args: 1,
    async run(c) {
      const tried = await call(c, 'POST', `/credentials/${id(await credential(c, arg(c)))}/test`);
      print(c, tried);
      return (tried['validation'] as Row | undefined)?.['status'] === 'ok' ? 0 : 1;
    },
  },
  {
    words: 'credential remove',
    usage: '<id or name>',
    args: 1,
    async run(c) {
      await call(c, 'DELETE', `/credentials/${id(await credential(c, arg(c)))}`);
      return done(c, 'The credential was removed.');
    },
  },
];

const WORKSPACE_FLAGS: FlagSpec = {
  name: 'string',
  credential: 'string',
  'store-view': 'string',
  'store-admin-url': 'string',
  packs: 'many',
  'customer-data': 'boolean',
  writes: 'boolean',
  'writes-experimental': 'boolean',
  approval: 'string',
  ...QUOTA_SPEC,
};

const writeSettings = (c: Ctx) => ({
  writes: bool(c, 'writes'),
  writesExperimental: bool(c, 'writesExperimental'),
  writeApproval: str(c, 'approval'),
});

const workspaces: Command[] = [
  {
    words: 'workspace add',
    usage:
      '--slug <slug> --name <name> (--credential <id or name> | --personal --store <id or name>) [--store-view <code>] [--store-admin-url <address>] [--packs <a,b>] [--customer-data] [--writes] [--writes-experimental] [--approval panel|client] [--calls-per-day <n>] [--calls-per-month <n>] [--upstream-per-day <n>] [--upstream-per-month <n>]',
    flags: { slug: 'string', personal: 'boolean', store: 'string', ...WORKSPACE_FLAGS },
    async run(c) {
      const personal = bool(c, 'personal') === true;
      if (personal && str(c, 'credential') !== undefined)
        throw new UsageError('A personal workspace has no --credential: each person adds their own login.');
      if (!personal && str(c, 'store') !== undefined) throw new UsageError('--store goes with --personal.');
      const slug = required(c, 'slug');
      const name = required(c, 'name');
      const signIn = personal
        ? { mode: 'personal', storeId: id(await store(c, required(c, 'store'))) }
        : { credentialId: id(await credential(c, required(c, 'credential'))) };
      const body = given({
        slug,
        name,
        ...signIn,
        storeView: str(c, 'storeView'),
        storeAdminUrl: str(c, 'storeAdminUrl'),
        packs: many(c, 'packs'),
        customerData: bool(c, 'customerData'),
        ...writeSettings(c),
        quotas: quotaBody(c.args, WORKSPACE_ADD_WORDS),
      });
      return print(c, await call(c, 'POST', '/workspaces', body));
    },
  },
  {
    words: 'workspace list',
    usage: '',
    run: async (c) => printList(c, await all(c, '/workspaces'), WORKSPACE_COLUMNS),
  },
  {
    words: 'workspace show',
    usage: '<slug or id>',
    args: 1,
    run: async (c) => print(c, await workspace(c, arg(c))),
  },
  {
    words: 'workspace usage',
    usage: '<slug or id>',
    args: 1,
    async run(c) {
      const rows = await all(c, `/workspaces/${id(await workspace(c, arg(c)))}/usage`);
      return printList(c, json(c) ? rows : usageRows(rows), USAGE_COLUMNS);
    },
  },
  {
    words: 'workspace update',
    usage:
      '<slug or id> [--name <name>] [--credential <id or name>] [--store-view <code> | --clear-store-view] [--store-admin-url <address> | --clear-store-admin-url] [--packs <a,b>] [--customer-data | --no-customer-data] [--writes | --no-writes] [--writes-experimental | --no-writes-experimental] [--approval panel|client] [--calls-per-day <n|none>] [--calls-per-month <n|none>] [--upstream-per-day <n|none>] [--upstream-per-month <n|none>]',
    args: 1,
    flags: { ...WORKSPACE_FLAGS, 'clear-store-view': 'boolean', 'clear-store-admin-url': 'boolean' },
    async run(c) {
      if (bool(c, 'clearStoreView') === true && str(c, 'storeView') !== undefined)
        throw new UsageError('Give --store-view or --clear-store-view, not both.');
      if (bool(c, 'clearStoreAdminUrl') === true && str(c, 'storeAdminUrl') !== undefined)
        throw new UsageError('Give --store-admin-url or --clear-store-admin-url, not both.');
      const body = given({
        name: str(c, 'name'),
        storeAdminUrl: bool(c, 'clearStoreAdminUrl') === true ? null : str(c, 'storeAdminUrl'),
        credentialId: await optional(c, str(c, 'credential'), credential),
        storeView: bool(c, 'clearStoreView') === true ? null : str(c, 'storeView'),
        packs: many(c, 'packs'),
        customerData: bool(c, 'customerData'),
        ...writeSettings(c),
        quotas: quotaBody(c.args, WORKSPACE_WORDS),
      });
      return print(c, await call(c, 'PATCH', `/workspaces/${id(await workspace(c, arg(c)))}`, body));
    },
  },
  {
    words: 'workspace remove',
    usage: '<slug or id> [--yes]',
    args: 1,
    flags: { yes: 'boolean' },
    async run(c) {
      const found = await workspace(c, arg(c));
      const ask = `Remove the workspace ${oneLine(String(found['slug']))}, with its grants and tokens?`;
      if (!(await confirmed(c, ask))) return 1;
      await call(c, 'DELETE', `/workspaces/${id(found)}`);
      return done(c, 'The workspace was removed.');
    },
  },
];

/** `sha256:...` or `id@version`, never just an id: that would mean "latest". */
async function installed(c: Ctx, ref: string): Promise<Row> {
  const at = ref.indexOf('@');
  const found = ref.startsWith('sha256:')
    ? (await all(c, '/extensions')).find((e) => e['digest'] === ref)
    : at > 0
      ? (await all(c, '/extensions', { extensionId: ref.slice(0, at) })).find(
          (e) => e['version'] === ref.slice(at + 1),
        )
      : undefined;
  if (found === undefined)
    throw new ApiFailure(
      'SAB_NOT_FOUND',
      'No such installed version. Name it as id@version or by its sha256: digest (see "admin extension list").',
    );
  return found;
}

async function parsed(manifest: string): Promise<Extension> {
  const { extension, errors } = await parseExtension(manifest);
  if (extension === undefined)
    throw new ApiFailure('SAB_INPUT_INVALID', 'The manifest is not accepted.', undefined, errors);
  return extension;
}

/** A bundled id or a file. */
function manifestText(target: string): string {
  const read = readText((BUNDLED as readonly string[]).includes(target) ? bundledFile(target) : target);
  if ('problem' in read) throw new ApiFailure('SAB_INPUT_INVALID', `The manifest: ${read.problem}.`);
  return read.text;
}

const extensions: Command[] = [
  {
    words: 'extension list',
    code: true,
    usage: '',
    async run(c) {
      const rows = await all(c, '/extensions');
      // Of code only; "unknown" beside the database with no module loaded.
      const shown = json(c)
        ? rows
        : rows.map((r) => ({
            ...r,
            deployed:
              r['kind'] !== 'code'
                ? ''
                : r['deployed'] === undefined
                  ? 'unknown'
                  : r['deployed']
                    ? 'yes'
                    : 'no',
          }));
      return printList(c, shown, [
        'extensionId',
        'kind',
        'deployed',
        'version',
        'digest',
        'title',
        'installedAt',
      ]);
    },
  },
  {
    words: 'extension install',
    usage: `<file or ${BUNDLED.join('|')}>`,
    args: 1,
    async run(c) {
      const manifest = manifestText(arg(c));
      return print(c, await call(c, 'POST', '/extensions', { manifest }));
    },
  },
  {
    words: 'extension show',
    code: true,
    usage: '<id@version or digest>',
    args: 1,
    async run(c) {
      const found = await installed(c, arg(c));
      const full = await call(c, 'GET', `/extensions/${String(found['digest'])}`);
      if (json(c)) return print(c, full);
      // A declaration is not a manifest: what the server says of it is printed as it is.
      if (full['kind'] === 'code') return print(c, full);
      describe(await parsed(String(full['manifest'])), { out: c.out, err: c.err });
      return 0;
    },
  },
  {
    words: 'extension uninstall',
    usage: '<id@version or digest>',
    args: 1,
    async run(c) {
      await call(c, 'DELETE', `/extensions/${String((await installed(c, arg(c)))['digest'])}`);
      return done(c, 'The version was uninstalled.');
    },
  },
];

/** The preview of the server, for a person who is about to agree to it. */
export function difference(p: Row): string {
  // biome-ignore lint/suspicious/noExplicitAny: the JSON of the preview route
  const d = p as any;
  const lines = [
    d.from === undefined
      ? `${d.extensionId}: switch on ${d.to.version} (${d.to.digest})`
      : `${d.extensionId}: ${d.from.version} to ${d.to.version}\n  ${d.from.digest}\n  ${d.to.digest}`,
  ];
  const list = (title: string, items: readonly string[]) => {
    if (items.length > 0) lines.push(`${title}:`, ...items.map((i) => `  ${oneLine(i)}`));
  };
  if (d.code === true)
    lines.push(
      'THIS IS CODE of the deployment, with all the rights of the server. What follows is what it declares.',
    );
  if (d.unreadable === true)
    lines.push('The accepted declaration cannot be read any more: everything counts as new.');
  list('Changed of the extension itself', d.extension ?? []);
  for (const v of (d.values ?? []) as Array<{ of: string; what: string; before?: string; after?: string }>) {
    lines.push(`${oneLine(v.of)}, ${v.what}:`);
    if (v.before !== undefined) lines.push(`  accepted before: ${oneLine(v.before)}`);
    lines.push(`  deployed now:    ${oneLine(v.after ?? 'none')}`);
  }
  list('Tools added', d.tools.added);
  list('Tools removed', d.tools.removed);
  list(
    'Tools changed',
    d.tools.changed.map((t: { name: string; what: string[] }) => `${t.name}: ${t.what.join(', ')}`),
  );
  list('Newly read from the store', d.paths.added);
  list('No longer read', d.paths.removed);
  list('Fields added', d.fields.added);
  list('Fields removed', d.fields.removed);
  list('Customer data newly shown where it is allowed', d.personalData.added);
  list('NOW SHOWN TO EVERYBODY, was customer data', d.personalData.unmarked);
  list(
    'Store scope',
    d.scope.map((s: { tool: string; from?: string; to: string }) =>
      s.from === undefined ? `${s.tool}: ${s.to}` : `${s.tool}: ${s.from} to ${s.to}`,
    ),
  );
  list(
    'What the model will read',
    d.descriptions.map((t: { tool: string; text: string }) => `${t.tool}: ${t.text}`),
  );
  lines.push(
    `Tool list: ${d.catalogue.before} to ${d.catalogue.after} characters (at most ${d.catalogue.limit}).`,
  );
  return lines.join('\n');
}

const onWorkspace = async (c: Ctx, workspaceId: string): Promise<Row[]> =>
  (await call(c, 'GET', `/workspaces/${workspaceId}/extensions`))['items'] as Row[];

/** Shows what would change, asks, and changes it only if nobody else did meanwhile. */
async function move(c: Ctx, workspaceId: string, digest: string, mustBeOn: boolean): Promise<number> {
  const preview = await call(c, 'GET', `/workspaces/${workspaceId}/extensions/preview${query({ digest })}`);
  const from = preview['from'] as Row | undefined;
  if (mustBeOn && from === undefined)
    throw new UsageError('It is not on there: use "workspace extension enable".');
  if (!mustBeOn && from !== undefined)
    throw new UsageError('It is on there already: use "workspace extension update".');
  if (bool(c, 'yes') !== true || !json(c)) (json(c) ? c.err : c.out)(difference(preview));
  if (!(await confirmed(c, 'Make this change?'))) return 1;
  const set = await call(
    c,
    'PUT',
    `/workspaces/${workspaceId}/extensions/${String(preview['extensionId'])}`,
    {
      digest,
      expect: from?.['digest'] ?? null,
    },
  );
  return print(c, set);
}

const changes = (words: 'enable' | 'update'): Command => ({
  words: `workspace extension ${words}`,
  code: true,
  usage: '<workspace> <id@version or digest> [--yes]',
  args: 2,
  flags: { yes: 'boolean' },
  async run(c) {
    const { id: workspaceId } = (await workspace(c, arg(c))) as { id: string };
    const { digest } = (await installed(c, arg(c, 1))) as { digest: string };
    return move(c, workspaceId, digest, words === 'update');
  },
});

async function current(c: Ctx, workspaceId: string, extensionId: string): Promise<Row> {
  const found = (await onWorkspace(c, workspaceId)).find((e) => e['extensionId'] === extensionId);
  if (found === undefined)
    throw new ApiFailure('SAB_NOT_FOUND', 'That extension is not on in the workspace.');
  return found;
}

const workspaceExtensions: Command[] = [
  {
    words: 'workspace extension list',
    code: true,
    usage: '<workspace>',
    args: 1,
    async run(c) {
      const rows = await onWorkspace(c, id(await workspace(c, arg(c))));
      return printList(c, rows, [
        'extensionId',
        'version',
        'digest',
        'previousDigest',
        'writes',
        'paused',
        'leftOut',
      ]);
    },
  },
  changes('enable'),
  changes('update'),
  {
    words: 'workspace extension writes',
    code: true,
    usage: '<workspace> <extension id> (--allow | --no-allow)',
    args: 2,
    flags: { allow: 'boolean' },
    async run(c) {
      const allow = bool(c, 'allow');
      if (allow === undefined) throw new UsageError('Give --allow or --no-allow.');
      const workspaceId = id(await workspace(c, arg(c)));
      const on = await current(c, workspaceId, arg(c, 1));
      const set = await call(
        c,
        'PUT',
        `/workspaces/${workspaceId}/extensions/${String(on['extensionId'])}/writes`,
        // The version that was read: another one may write something else.
        { digest: on['digest'], writes: allow },
      );
      return print(c, set);
    },
  },
  {
    words: 'workspace extension rollback',
    code: true,
    usage: '<workspace> <extension id> [--yes]',
    args: 2,
    flags: { yes: 'boolean' },
    async run(c) {
      const workspaceId = id(await workspace(c, arg(c)));
      const previous = (await current(c, workspaceId, arg(c, 1)))['previousDigest'];
      if (typeof previous !== 'string') throw new UsageError('There is no earlier version to go back to.');
      return move(c, workspaceId, previous, true);
    },
  },
  {
    words: 'workspace extension disable',
    usage: '<workspace> <extension id> [--yes]',
    args: 2,
    flags: { yes: 'boolean' },
    async run(c) {
      const workspaceId = id(await workspace(c, arg(c)));
      const on = await current(c, workspaceId, arg(c, 1));
      const ask = `Switch off ${oneLine(String(on['extensionId']))} ${String(on['version'])}? It is taken from every grant of the workspace.`;
      if (!(await confirmed(c, ask))) return 1;
      await call(c, 'DELETE', `/workspaces/${workspaceId}/extensions/${String(on['extensionId'])}`);
      return done(c, 'The extension was switched off.');
    },
  },
];

const signIns: Command[] = [
  {
    words: 'session end-all',
    usage: '[--yes]',
    flags: { yes: 'boolean' },
    async run(c) {
      const ask = 'Sign every browser out of the panel, yours included? Tokens keep working.';
      if (!(await confirmed(c, ask))) return 1;
      return print(c, await call(c, 'POST', '/sessions/end-all'));
    },
  },
  {
    words: 'personal-login list',
    usage: '[--workspace <slug>] [--user <email>]',
    flags: { workspace: 'string', user: 'string' },
    async run(c) {
      const workspaceId = await optional(c, str(c, 'workspace'), workspace);
      const userId = await optional(c, str(c, 'user'), user);
      return printList(c, await all(c, '/personal-credentials', { workspaceId, userId }), LOGIN_COLUMNS);
    },
  },
  {
    words: 'personal-login delete',
    usage: '<id>',
    args: 1,
    async run(c) {
      await call(c, 'DELETE', `/personal-credentials/${encodeURIComponent(arg(c))}`);
      return done(c, 'The personal login was deleted.');
    },
  },
];

const apps: Command[] = [
  {
    words: 'app list',
    usage: '',
    run: async (c) => printList(c, await all(c, '/oauth/clients'), APP_COLUMNS),
  },
  {
    words: 'app disable',
    usage: '<app id> [--yes]',
    args: 1,
    flags: { yes: 'boolean' },
    async run(c) {
      const app = await find(c, '/oauth/clients', arg(c), 'id', 'app');
      const ask = `Disable ${oneLine(String(app['name'] ?? app['id']))}? ${String(app['liveDevices'])} connection(s) of it end now.`;
      if (!(await confirmed(c, ask))) return 1;
      return print(c, await call(c, 'POST', `/oauth/clients/${id(app)}/disable`));
    },
  },
  {
    words: 'app enable',
    usage: '<app id>',
    args: 1,
    run: async (c) =>
      print(
        c,
        await call(
          c,
          'POST',
          `/oauth/clients/${id(await find(c, '/oauth/clients', arg(c), 'id', 'app'))}/enable`,
        ),
      ),
  },
  {
    words: 'app self-registration',
    usage: 'on|off',
    args: 1,
    async run(c) {
      const to = arg(c);
      if (to !== 'on' && to !== 'off') throw new UsageError('Say on or off.');
      return print(c, await call(c, 'PUT', '/oauth/settings', { selfRegistration: to === 'on' }));
    },
  },
];

const GRANT_FLAGS: FlagSpec = {
  packs: 'many',
  extensions: 'many',
  'customer-data': 'boolean',
  writes: 'boolean',
  website: 'many',
  'store-view': 'many',
  ...QUOTA_SPEC,
};

function storeLimit(c: Ctx): { websites: string[]; storeViews: string[] } | undefined {
  const websites = many(c, 'website');
  const storeViews = many(c, 'storeView');
  if (websites === undefined && storeViews === undefined) return undefined;
  return { websites: websites ?? [], storeViews: storeViews ?? [] };
}

const grantView = (g: Row): Row => {
  const limit = g['storeLimit'] as { websites: string[]; storeViews: string[] } | undefined;
  return { ...g, websites: limit?.websites, storeViews: limit?.storeViews };
};
const GRANT_COLUMNS = [
  'id',
  'workspaceId',
  'userId',
  'packs',
  'extensions',
  'customerData',
  'writes',
  'websites',
  'storeViews',
];

const grants: Command[] = [
  {
    words: 'grant add',
    usage:
      '--workspace <slug> --user <email> [--packs <a,b>] [--extensions <a,b>] [--customer-data] [--writes] [--website <code>]... [--store-view <code>]... [--calls-per-day <n|unlimited>] [--calls-per-month <n|unlimited>] [--upstream-per-day <n|unlimited>] [--upstream-per-month <n|unlimited>]',
    flags: { workspace: 'string', user: 'string', ...GRANT_FLAGS },
    async run(c) {
      const body = given({
        workspaceId: id(await workspace(c, required(c, 'workspace'))),
        userId: id(await user(c, required(c, 'user'))),
        packs: many(c, 'packs'),
        extensions: many(c, 'extensions'),
        customerData: bool(c, 'customerData'),
        writes: bool(c, 'writes'),
        storeLimit: storeLimit(c),
        quotas: quotaBody(c.args, GRANT_ADD_WORDS),
      });
      return print(c, await call(c, 'POST', '/grants', body));
    },
  },
  {
    words: 'grant list',
    usage: '[--workspace <slug>] [--user <email>]',
    flags: { workspace: 'string', user: 'string' },
    async run(c) {
      const rows = await all(c, '/grants', {
        workspaceId: await optional(c, str(c, 'workspace'), workspace),
        userId: await optional(c, str(c, 'user'), user),
      });
      return printList(c, json(c) ? rows : rows.map(grantView), GRANT_COLUMNS);
    },
  },
  {
    words: 'grant show',
    usage: '<grant id>',
    args: 1,
    run: async (c) => print(c, await find(c, '/grants', arg(c), 'id', 'grant')),
  },
  {
    words: 'grant update',
    usage:
      '<grant id> [--packs <a,b>] [--extensions <a,b>] [--customer-data | --no-customer-data] [--writes | --no-writes] [--website <code>]... [--store-view <code>]... [--all-stores] [--calls-per-day <n|unlimited|inherit>] [--calls-per-month <n|unlimited|inherit>] [--upstream-per-day <n|unlimited|inherit>] [--upstream-per-month <n|unlimited|inherit>]',
    args: 1,
    flags: { ...GRANT_FLAGS, 'all-stores': 'boolean' },
    async run(c) {
      const limit = storeLimit(c);
      if (bool(c, 'allStores') === true && limit !== undefined)
        throw new UsageError('Give --all-stores or a limit, not both.');
      const body = given({
        packs: many(c, 'packs'),
        extensions: many(c, 'extensions'),
        customerData: bool(c, 'customerData'),
        writes: bool(c, 'writes'),
        storeLimit: bool(c, 'allStores') === true ? null : limit,
        quotas: quotaBody(c.args, GRANT_WORDS),
      });
      const grant = await find(c, '/grants', arg(c), 'id', 'grant');
      return print(c, await call(c, 'PATCH', `/grants/${id(grant)}`, body));
    },
  },
  {
    words: 'grant remove',
    usage: '<grant id>',
    args: 1,
    async run(c) {
      await call(c, 'DELETE', `/grants/${id(await find(c, '/grants', arg(c), 'id', 'grant'))}`);
      return done(c, 'The grant was removed.');
    },
  },
];

const tokens: Command[] = [
  {
    words: 'token create',
    usage:
      '--user <email> --name <label> (--workspace <slug> | --kind admin) [--days <1 to 365>] [--token-only]',
    flags: {
      user: 'string',
      name: 'string',
      workspace: 'string',
      kind: 'string',
      days: 'number',
      'token-only': 'boolean',
    },
    async run(c) {
      const body = given({
        kind: str(c, 'kind'),
        userId: id(await user(c, required(c, 'user'))),
        workspaceId: await optional(c, str(c, 'workspace'), workspace),
        name: required(c, 'name'),
        expiresInDays: c.args.flags['days'],
      });
      const made = await call(c, 'POST', '/tokens', body);
      if (bool(c, 'tokenOnly') === true) c.out(String(made['token']));
      else {
        print(c, made);
        if (!json(c)) c.err('This token is shown once. Keep it now.');
      }
      return 0;
    },
  },
  {
    words: 'token list',
    usage: '[--user <email>] [--workspace <slug>] [--kind device|admin]',
    flags: { user: 'string', workspace: 'string', kind: 'string' },
    async run(c) {
      const rows = await all(c, '/tokens', {
        userId: await optional(c, str(c, 'user'), user),
        workspaceId: await optional(c, str(c, 'workspace'), workspace),
        kind: str(c, 'kind'),
      });
      return printList(c, rows, TOKEN_COLUMNS);
    },
  },
  {
    words: 'token show',
    usage: '<token id>',
    args: 1,
    run: async (c) => print(c, await find(c, '/tokens', arg(c), 'id', 'token')),
  },
  {
    words: 'token revoke',
    usage: '<token id>',
    args: 1,
    async run(c) {
      const token = await find(c, '/tokens', arg(c), 'id', 'token');
      return print(c, await call(c, 'POST', `/tokens/${id(token)}/revoke`));
    },
  },
];

const audit: Command[] = [
  {
    words: 'audit list',
    usage:
      '[--workspace <slug>] [--user <email>] [--extension <id>] [--since <date or ISO time>] [--limit <rows, 100>]',
    flags: { workspace: 'string', user: 'string', extension: 'string', since: 'string', limit: 'number' },
    async run(c) {
      const since = str(c, 'since');
      const from = since === undefined ? undefined : Date.parse(since);
      if (from !== undefined && !(from >= 0)) throw new UsageError('--since is a date such as 2026-12-01.');
      const rows = await all(
        c,
        '/audit',
        {
          workspace: await optional(c, str(c, 'workspace'), workspace),
          user: await optional(c, str(c, 'user'), user),
          extension: str(c, 'extension'),
          since: from,
        },
        (c.args.flags['limit'] as number | undefined) || 100,
      );
      return printList(c, rows, AUDIT_COLUMNS);
    },
  },
];

const keys: Command[] = [
  {
    words: 'key status',
    usage: '',
    async run(c) {
      const status = await call(c, 'GET', '/key-rotation');
      if (json(c)) return print(c, status);
      const { failed, ...rest } = status;
      print(c, rest);
      const rows = (failed ?? []) as Row[];
      if (rows.length > 0) c.out(table(['id', 'name', 'code'], rows));
      return 0;
    },
  },
];

export const COMMANDS: readonly Command[] = [
  ...users,
  ...signIns,
  ...apps,
  ...stores,
  ...workspaces,
  ...extensions,
  ...workspaceExtensions,
  ...grants,
  ...tokens,
  ...audit,
  ...keys,
  ...configCommands(async (c, path, body) => call(c, 'POST', path, body)),
];
