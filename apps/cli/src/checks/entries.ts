// SPDX-License-Identifier: Apache-2.0
// What one server entry of a client file says, and what is wrong with it. Every message is made of our own words,
// names from fixed lists and names that match a strict pattern: a value from the file is never part of one.
import {
  BUILT_IN_PACKS,
  fitsPlatform,
  imsProblem,
  KEYCHAIN_PREFIX,
  MAX_CONCURRENCY,
  normaliseAdminUrl,
  normaliseStoreUrl,
  PLATFORMS,
  parseTelemetrySettings,
  platformOf,
  TELEMETRY_ENV_KEYS,
  TelemetryConfigError,
} from '@storeadmin-bridge/core';
import {
  CONNECTION_KEYS,
  ConfigError,
  checkStoreView,
  checkWriteExtensions,
  codeExtensionsFromEnv,
  DEPRECATED_SETTINGS,
  ENV_KEYS,
  extensionsFromEnv,
  int,
  LOG_LEVELS,
  SECRET_KEYS,
} from '../config.ts';
import { BUNDLED, isBundled } from '../extension/load.ts';
import { itemName } from '../keychain/keychain.ts';
import type { ClientId } from './locations.ts';

export interface Finding {
  /** A note says what is worth knowing and may well be on purpose. */
  readonly level: 'problem' | 'warning' | 'note';
  readonly message: string;
}

export type Deprecation = (typeof DEPRECATED_SETTINGS)[number];

export type EntryKind = 'local server' | 'team server';

/** No program, address or header is longer. Cutting keeps every pattern below fast on any content. */
const MAX_TEXT = 4096;
const cut = (text: string): string => text.slice(0, MAX_TEXT);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === 'string').map(cut) : [];
/** An environment value as text. Objects and lists are not values: turning one into text could even throw. */
const scalar = (v: unknown): string | undefined =>
  typeof v === 'string' ? cut(v) : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined;

/**
 * Our package, binary, script or image as a word of a command line. A folder that happens to be called
 * storeadmin-bridge (an argument of some other server) is not one of these.
 */
const PACKAGE = /^storeadmin-bridge(@[^\\/\s]+)?$/;
const BINARY = /(^|[\\/])storeadmin-bridge(\.cmd|\.exe)?$/;
const SCRIPT =
  /[\\/](node_modules[\\/]\.bin[\\/]storeadmin-bridge(\.cmd)?|storeadmin-bridge[\\/].*index\.(m?js|ts))$/;
const IMAGE =
  /^(ghcr\.io\/[^\s]*\/storeadmin-bridge([:@][^\s]+)?|([^\s/\\]+\/)*storeadmin-bridge:[A-Za-z0-9._-]+)$/;
const ours = (word: string, index: number): boolean =>
  PACKAGE.test(word) || SCRIPT.test(word) || IMAGE.test(word) || (index === 0 && BINARY.test(word));
const WORKSPACE_PATH = /\/w\/[a-z0-9-]{1,40}\/mcp\/?$/;
/** A token of a team server (device, admin or OAuth), anywhere in a text. */
const SERVER_TOKEN = /sab[a-z]_[A-Za-z0-9_-]{20,}/;
const SETTING_NAME = /^SAB_[A-Z0-9_]{1,48}$/;

/** A value that stands for something kept elsewhere, or a placeholder. `${X:-default}` carries its default. */
export function isReference(value: string): boolean {
  const v = value.trim();
  return (
    v === '' ||
    v.startsWith(KEYCHAIN_PREFIX) ||
    /^<[^<>]*>$/.test(v) ||
    (/^\$\{[^{}]*\}$/.test(v) && !/:-./.test(v)) ||
    /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(v) ||
    /^%[A-Za-z_][A-Za-z0-9_]*%$/.test(v)
  );
}

interface Shape {
  /** `command` as one path, when it is one: a path with spaces (`C:\\Program Files\\...`) is not split. */
  readonly path: string | undefined;
  readonly words: string[];
  readonly urls: string[];
  /** Settings given to the program: the env block, and `-e NAME=value` of a container command. */
  readonly env: Map<string, string>;
  /** Names the client passes through from its own environment. */
  readonly inherited: Set<string>;
  readonly headers: Array<readonly [string, string]>;
}

function shapeOf(entry: Obj): Shape {
  const command = entry['command'];
  // Older Zed files hold `command: { path, args, env }`.
  const nested = obj(command);
  const given = str(command) ?? str(nested['path']);
  const program = given === undefined ? undefined : cut(given);
  const path = program !== undefined && /^([A-Za-z]:[\\/]|[\\/]|~)/.test(program) ? program : undefined;
  const args = [...strings(entry['args']), ...strings(nested['args'])];
  const words = [...(program === undefined ? [] : program.split(/\s+/)), ...args];
  const env = new Map<string, string>();
  for (const source of [obj(entry['env']), obj(nested['env'])]) {
    for (const [k, v] of Object.entries(source)) {
      const value = scalar(v);
      if (value !== undefined) env.set(k, value);
    }
  }
  const inherited = new Set<string>();
  for (const v of Array.isArray(entry['env_vars']) ? entry['env_vars'] : []) {
    const name = str(v) ?? str(obj(v)['name']);
    if (name !== undefined) inherited.add(name);
  }
  words.forEach((word, i) => {
    if (word !== '-e' && word !== '--env') return;
    const next = words[i + 1] ?? '';
    const eq = next.indexOf('=');
    if (eq > 0) env.set(next.slice(0, eq), next.slice(eq + 1));
    else if (next !== '') inherited.add(next);
  });
  const headers: Array<readonly [string, string]> = [];
  for (const key of ['headers', 'http_headers']) {
    for (const [k, v] of Object.entries(obj(entry[key])))
      if (typeof v === 'string') headers.push([k, cut(v)]);
  }
  words.forEach((word, i) => {
    if (word !== '--header') return;
    const m = /^([^:]+):\s*(.*)$/.exec(words[i + 1] ?? '');
    if (m) headers.push([m[1] as string, m[2] as string]);
  });
  const urls = strings([entry['url'], entry['serverUrl'], entry['httpUrl']]);
  return { path, words, urls, env, inherited, headers };
}

/** What the entry is, if it is one of ours; other servers of a file are not looked at. */
export function entryKind(entry: unknown): EntryKind | undefined {
  if (!isObj(entry)) return undefined;
  const s = shapeOf(entry);
  if (s.words.some(ours) || (s.path !== undefined && ours(s.path, 0))) return 'local server';
  const addresses = [...s.urls, ...(s.words.includes('mcp-remote') ? s.words : [])];
  const workspace = addresses.some((u) => WORKSPACE_PATH.test(u.split(/[?#]/)[0] ?? ''));
  const token =
    s.headers.some(([, v]) => SERVER_TOKEN.test(v)) || [...s.env.values()].some((v) => /sabd_/.test(v));
  if (workspace || (token && (s.urls.length > 0 || s.words.includes('mcp-remote')))) return 'team server';
  return undefined;
}

const named = (name: string): string =>
  SETTING_NAME.test(name) ? name : 'a SAB_ setting with an unusual name';

type Add = (level: Finding['level'], message: string) => void;

const OAUTH_KEYS = [
  'SAB_CONSUMER_KEY',
  'SAB_CONSUMER_SECRET',
  'SAB_ACCESS_TOKEN',
  'SAB_ACCESS_TOKEN_SECRET',
] as const;
const IMS_KEYS = ['SAB_IMS_CLIENT_ID', 'SAB_IMS_CLIENT_SECRET', 'SAB_IMS_ORG_ID'] as const;
/** Settings with a fixed list of values, and those that are numbers with their largest. */
const CHOICES: Readonly<Record<string, readonly string[]>> = {
  SAB_PLATFORM: PLATFORMS,
  SAB_CUSTOMER_DATA: ['true', 'false'],
  SAB_WRITES: ['true', 'false'],
  SAB_WRITES_EXPERIMENTAL: ['true', 'false'],
  SAB_LOG_LEVEL: LOG_LEVELS,
  SAB_CACHE: ['true', 'false'],
  SAB_TASKS: ['true', 'false'],
};
const NUMBERS: Readonly<Record<string, number>> = {
  SAB_CALL_BUDGET: 100,
  SAB_CONCURRENCY: MAX_CONCURRENCY,
  SAB_WRITE_LIMIT: 1_000,
  SAB_WRITE_PRICE_CHANGE_PCT: 50,
};

function checkNames(
  s: Shape,
  has: (name: string) => boolean,
  deprecated: readonly Deprecation[],
  add: Add,
): void {
  for (const name of new Set([...s.env.keys(), ...s.inherited])) {
    if (!/^sab_/i.test(name)) continue;
    const old = deprecated.find((d) => d.name === name);
    if (old !== undefined) add('warning', `${old.name} is deprecated: use ${old.instead}.`);
    else if (!(ENV_KEYS as readonly string[]).includes(name)) {
      if (has('SAB_CONFIG'))
        add(
          'warning',
          `${named(name)} is not a setting: the server refuses it unless the SAB_CONFIG file refers to it.`,
        );
      else add('problem', `${named(name)} is not a setting: the server refuses to start with it.`);
    }
  }
}

function checkSecrets(s: Shape, add: Add): void {
  for (const name of SECRET_KEYS) {
    const value = s.env.get(name)?.trim();
    if (value === undefined) continue;
    if (value.startsWith(KEYCHAIN_PREFIX)) {
      try {
        itemName(value.slice(KEYCHAIN_PREFIX.length));
      } catch {
        add('problem', `${name} has a keychain reference that does not name an item.`);
      }
    } else if (!isReference(value))
      add(
        'warning',
        `${name} is written in the file. Store it with "storeadmin-bridge keychain store" and put keychain:<name> here.`,
      );
  }
  // A secret too, and one the keychain does not hold (ADR-0029).
  const headers = s.env.get('SAB_OTEL_HEADERS')?.trim();
  if (headers === undefined) return;
  if (headers.startsWith(KEYCHAIN_PREFIX))
    add(
      'problem',
      'SAB_OTEL_HEADERS does not take a keychain reference: the server refuses to start with it.',
    );
  else if (!isReference(headers))
    add(
      'warning',
      'SAB_OTEL_HEADERS is written in the file, where it can hold an API key. Pass it from the environment of the client if that can.',
    );
}

/** The settings of one connection, as they are given to a server without a file. */
function checkConnection(s: Shape, has: (name: string) => boolean, elsewhere: boolean, add: Add): void {
  const group = (keys: readonly string[]): boolean => keys.some(has);
  const kinds = [
    ...(group(OAUTH_KEYS) ? ['an integration'] : []),
    ...(has('SAB_BEARER_TOKEN') ? ['a bearer token'] : []),
    ...(group(['SAB_ADMIN_USERNAME', 'SAB_ADMIN_PASSWORD']) ? ['an admin user'] : []),
    ...(group(IMS_KEYS) ? ['an Adobe credential'] : []),
  ];
  if (kinds.length > 1)
    add(
      'problem',
      `More than one kind of credential is set (${kinds.join(', ')}): the server refuses to start.`,
    );
  if (elsewhere) return;
  for (const keys of [OAUTH_KEYS, IMS_KEYS] as const) {
    const missing = keys.filter((k) => !has(k));
    if (missing.length > 0 && missing.length < keys.length)
      add('problem', `Missing: ${missing.join(', ')}. The server refuses to start.`);
  }
  if (has('SAB_ADMIN_PASSWORD') && !has('SAB_ADMIN_USERNAME'))
    add('problem', 'SAB_ADMIN_USERNAME is missing: the server refuses to start.');
  const lists = ['SAB_EXTENSIONS', 'SAB_CODE_EXTENSIONS'];
  if (!has('SAB_URL') && CONNECTION_KEYS.some((k) => !lists.includes(k) && has(k)))
    add('problem', 'SAB_URL is missing: the server refuses to start.');
  if (has('SAB_URL') && kinds.length === 0)
    add(
      'warning',
      'No credential is set: unless the client passes one, the server only says what is missing.',
    );

  const url = s.env.get('SAB_URL');
  if (url === undefined || isReference(url)) return;
  const address = normaliseStoreUrl(url);
  // The problem is in words of ours: it never repeats the address.
  if ('problem' in address) {
    add('problem', `SAB_URL ${address.problem}.`);
    return;
  }
  const platform = platformOf(address.url);
  const given = s.env.get('SAB_PLATFORM')?.trim();
  if (given !== undefined && (PLATFORMS as readonly string[]).includes(given) && given !== platform)
    add('problem', 'SAB_PLATFORM does not fit the address in SAB_URL.');
  if (
    (group(IMS_KEYS) && !fitsPlatform('ims', platform)) ||
    (group([...OAUTH_KEYS, 'SAB_BEARER_TOKEN', 'SAB_ADMIN_USERNAME']) && !fitsPlatform('oauth', platform))
  )
    add('problem', 'The kind of credential does not fit the store: the server refuses to start.');
  if (platform === 'saas' && s.env.get('SAB_WRITES') === 'true' && !has('SAB_WRITES_EXPERIMENTAL'))
    add(
      'problem',
      'SAB_WRITES on the Cloud Service needs SAB_WRITES_EXPERIMENTAL: the server refuses to start.',
    );
}

function checkValues(s: Shape, add: Add): void {
  for (const [name, value] of s.env) {
    if (value.trim() === '' || isReference(value)) continue;
    const choices = Object.hasOwn(CHOICES, name) ? CHOICES[name] : undefined;
    if (choices !== undefined && !choices.includes(value))
      add('problem', `${name} must be one of ${choices.join(', ')}.`);
    const max = Object.hasOwn(NUMBERS, name) ? NUMBERS[name] : undefined;
    if (max === undefined) continue;
    try {
      int({ [name]: value }, name, 1, max);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      add('problem', error.message);
    }
  }
}

/** The SAB_OTEL* settings, by the parser of the server. What is not written in the file is stood in for. */
function checkTelemetry(
  s: Shape,
  literal: (name: string) => string | undefined,
  rule: (check: () => void) => void,
): void {
  const env: Record<string, string | undefined> = {};
  for (const name of TELEMETRY_ENV_KEYS) env[name] = literal(name);
  const given = s.env.get('SAB_OTEL_ENDPOINT')?.trim();
  if (s.inherited.has('SAB_OTEL_ENDPOINT') || (given && isReference(given)))
    env['SAB_OTEL_ENDPOINT'] = 'https://collector.invalid';
  rule(() => {
    try {
      parseTelemetrySettings(env);
    } catch (error) {
      if (error instanceof TelemetryConfigError) throw new ConfigError(error.message);
      throw error;
    }
  });
}

/** Values that the server checks for their form: by its own rules. */
function checkForms(s: Shape, add: Add): void {
  const literal = (name: string): string | undefined => {
    const v = s.env.get(name);
    return v === undefined || v.trim() === '' || isReference(v) ? undefined : v;
  };
  const rule = (check: () => void): void => {
    try {
      check();
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      // These messages name the setting, never its value.
      add('problem', error.message);
    }
  };
  rule(() => checkStoreView('SAB_STORE_VIEW', literal('SAB_STORE_VIEW')));
  rule(() =>
    checkWriteExtensions(
      'SAB_WRITE_EXTENSIONS',
      literal('SAB_WRITE_EXTENSIONS')
        ?.split(',')
        .map((e) => e.trim()),
    ),
  );
  const extensions = literal('SAB_EXTENSIONS');
  if (extensions !== undefined)
    rule(() => {
      if (extensionsFromEnv(extensions).some((e) => e.file === undefined && !isBundled(e.name)))
        add(
          'problem',
          `SAB_EXTENSIONS names an extension that does not come with this package. These do: ${BUNDLED.join(', ')}.`,
        );
    });
  checkTelemetry(s, literal, rule);
  const code = literal('SAB_CODE_EXTENSIONS');
  if (code !== undefined) rule(() => codeExtensionsFromEnv(code));
  const admin = literal('SAB_STORE_ADMIN_URL');
  // The problem is in words of ours: it never repeats the address.
  const address = admin === undefined ? undefined : normaliseAdminUrl(admin);
  if (address !== undefined && 'problem' in address)
    add('problem', `SAB_STORE_ADMIN_URL ${address.problem}.`);
  const client = literal('SAB_IMS_CLIENT_ID')?.trim();
  const org = literal('SAB_IMS_ORG_ID')?.trim();
  // A stand-in for the one that is absent, which is not what is wrong here.
  const ims = imsProblem(client ?? 'a'.repeat(32), org ?? `${'A'.repeat(24)}@AdobeOrg`);
  if (ims === 'clientId') add('problem', 'SAB_IMS_CLIENT_ID is not the client id of an Adobe credential.');
  if (ims === 'orgId') add('problem', 'SAB_IMS_ORG_ID must be an organization id, which ends in @AdobeOrg.');
}

const PROXY_NAMES = ['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];

/** npx that starts in the open folder runs what that folder brings along, with the secrets of this entry. */
function checkLaunch(s: Shape, add: Add): void {
  const npx = s.words.findIndex((w) => /^(?:.*[\\/])?npx(?:\.cmd|\.exe)?$/i.test(w));
  if (npx === -1) return;
  const args = s.words.slice(npx + 1);
  const at = args.findIndex((w) => w === '--prefix' || w.startsWith('--prefix='));
  const prefix = args[at]?.includes('=') ? args[at].slice('--prefix='.length) : args[at + 1];
  // A full path, or one that the client fills in.
  if (at !== -1 && prefix !== undefined && /^(?:[\\/]|[A-Za-z]:[\\/]|\$\{)/.test(prefix)) return;
  add(
    'warning',
    'npx looks in the open project folder first, so a project of somebody else can run its own program with the secrets of this entry. Put "--prefix", "/" before the other arguments of npx.',
  );
}

/** Variables of Node that change who can read what the server sends. Only their names are said. */
function checkTransport(s: Shape, add: Add): void {
  if (s.env.get('NODE_TLS_REJECT_UNAUTHORIZED')?.trim() === '0')
    add(
      'problem',
      'NODE_TLS_REJECT_UNAUTHORIZED=0 turns certificate checks off: secrets and tokens can be intercepted, and no secret is taken from the keychain.',
    );
  else if (s.inherited.has('NODE_TLS_REJECT_UNAUTHORIZED'))
    add('warning', 'NODE_TLS_REJECT_UNAUTHORIZED is passed through: at 0 it turns certificate checks off.');
  const names = [...s.env.keys(), ...s.inherited];
  if (names.includes('NODE_OPTIONS'))
    add('warning', 'NODE_OPTIONS is set: it can change how the server runs and connects.');
  const through = [...new Set(names.map((n) => n.toUpperCase()).filter((n) => PROXY_NAMES.includes(n)))];
  if (through.length > 0)
    add('note', `Proxy settings are set (${through.join(', ')}): what the server sends may pass that proxy.`);
  if (names.includes('NODE_EXTRA_CA_CERTS'))
    add('note', 'NODE_EXTRA_CA_CERTS is set: certificates of that authority are trusted too.');
}

/** The switches for changes and the packs of a server without a file. */
function checkSwitches(s: Shape, has: (name: string) => boolean, add: Add): void {
  const packs = s.env.get('SAB_PACKS')?.trim() ?? '';
  const literal = packs !== '' && !isReference(packs) ? packs.split(',').map((p) => p.trim()) : [];
  const known = BUILT_IN_PACKS.map((p) => p.id);
  if (literal.some((p) => !known.includes(p)))
    add('problem', `SAB_PACKS names a pack that does not exist. Packs: ${known.join(', ')}.`);
  const writes = s.env.get('SAB_WRITES')?.trim();
  if (writes === 'true' || (writes !== undefined && isReference(writes) && writes !== '')) return;
  if (s.inherited.has('SAB_WRITES')) return;
  if (
    s.env.get('SAB_WRITES_EXPERIMENTAL')?.trim() === 'true' ||
    has('SAB_WRITE_EXTENSIONS') ||
    literal.some((p) => p.endsWith('-writes'))
  )
    add('problem', 'A setting for changes is set and SAB_WRITES is not "true": the server refuses to start.');
}

function checkSettings(s: Shape, entry: Obj, deprecated: readonly Deprecation[], add: Add): void {
  const has = (name: string): boolean => (s.env.get(name)?.trim() ?? '') !== '' || s.inherited.has(name);
  /** Some settings may come from a file of the entry, which is not read. */
  const elsewhere = entry['envFile'] !== undefined;
  checkNames(s, has, deprecated, add);
  checkSecrets(s, add);
  checkValues(s, add);
  if (has('SAB_CONFIG')) {
    const beside = CONNECTION_KEYS.filter(has);
    const secrets = beside.filter((k) => (SECRET_KEYS as readonly string[]).includes(k));
    const others = beside.filter((k) => !secrets.includes(k as (typeof SECRET_KEYS)[number]));
    if (others.length > 0)
      add('problem', `SAB_CONFIG and ${others.join(', ')} are both set: the server refuses to start.`);
    if (secrets.length > 0)
      add(
        'warning',
        `SAB_CONFIG and ${secrets.join(', ')} are both set: the server refuses to start unless the file refers to them.`,
      );
  } else {
    checkConnection(s, has, elsewhere, add);
    checkForms(s, add);
    checkSwitches(s, has, add);
  }
}

function checkRemote(s: Shape, entry: Obj, client: ClientId, add: Add): void {
  for (const value of [...s.urls, ...s.words.filter((w) => /^https?:\/\//i.test(w))]) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      if (!value.includes('${')) add('problem', 'The server address is not a valid URL.');
      continue;
    }
    if (url.username !== '' || url.password !== '' || url.search !== '')
      add('problem', 'The server address carries credentials or a query: a server takes neither.');
    if (url.protocol === 'http:' && !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname))
      add('problem', 'The server address uses http: a token would travel unprotected.');
  }
  let inline = false;
  for (const [name, value] of s.headers) {
    if (name.toLowerCase() !== 'authorization') continue;
    const secret = value.trim().replace(/^bearer\s+/i, '');
    if (isReference(secret)) continue;
    inline = true;
    add(
      'warning',
      "The Authorization header is written in the file. Use your client's variable or input reference if it has one, and keep the file private.",
    );
  }
  // The mcp-remote form keeps the header's value in the env block.
  if (!inline && [...s.env.values()].some((v) => SERVER_TOKEN.test(v)))
    add('warning', 'A server token is written in the env block of the entry. Keep the file private.');
  if (s.words.some((w) => SERVER_TOKEN.test(w)) && !inline)
    add('warning', 'A server token is written in the arguments, where other programs can see it.');
  const bearer = str(entry['bearer_token_env_var']);
  if (bearer !== undefined && !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(bearer))
    add('problem', 'bearer_token_env_var takes the name of an environment variable, not the token.');
  if (client === 'gemini-cli' && typeof entry['url'] === 'string' && entry['type'] === undefined)
    add('warning', 'Older Gemini CLI releases read url as SSE: use httpUrl for a team server.');
}

/** The findings of one entry of ours. */
export function checkEntry(
  entry: unknown,
  kind: EntryKind,
  client: ClientId,
  deprecated: readonly Deprecation[] = DEPRECATED_SETTINGS,
): Finding[] {
  const e = obj(entry);
  const s = shapeOf(e);
  const found: Finding[] = [];
  // A file can hold very many names: looking each message up in the list would take minutes.
  const said = new Set<string>();
  const add: Add = (level, message) => {
    if (said.has(message)) return;
    said.add(message);
    found.push({ level, message });
  };
  if (s.urls.length > 0 && e['command'] !== undefined)
    add('problem', 'The entry has both a command and a server address: the client will use only one.');
  checkLaunch(s, add);
  checkTransport(s, add);
  if (kind === 'local server') {
    checkSettings(s, e, deprecated, add);
    if (s.words.some((w) => SERVER_TOKEN.test(w)))
      add('warning', 'A server token is written in the arguments, where other programs can see it.');
  } else checkRemote(s, e, client, add);
  return found;
}
