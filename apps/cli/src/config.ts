// SPDX-License-Identifier: Apache-2.0
// Configuration (docs/reference/configuration.md). Two sources:
//   A. SAB_* environment variables: one connection, named "default";
//   B. SAB_CONFIG: a YAML file with named connections; secrets only as ${NAME} references, never written in it.
// An unknown SAB_* name or file key stops the start, so a typing mistake never silently changes which store or
// credential is used. Messages name settings, never their values.
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import {
  BUILT_IN_PACKS,
  CONNECTION_NAME_RE,
  type Connection,
  type Credential,
  DEFAULT_CONCURRENCY,
  DEFAULT_LIMITS,
  DEFAULT_PRICE_CHANGE_PCT,
  DEFAULT_WRITE_LIMIT,
  fitsPlatform,
  imsProblem,
  KEYCHAIN_PREFIX,
  type Limits,
  MAX_CONCURRENCY,
  normaliseAdminUrl,
  normaliseStoreUrl,
  PACK_NAME_RE,
  PLATFORMS,
  parseTelemetrySettings,
  platformOf,
  Secret,
  STORE_VIEW_RE,
  TELEMETRY_ENV_KEYS,
  TelemetryConfigError,
  type TelemetrySettings,
} from '@storeadmin-bridge/core';
import { parseDocument, visit } from 'yaml';
import { type Binding, Keychain, KeychainError, releaseFor, type StoredSignIn } from './keychain/keychain.ts';
import { proxied } from './proxy.ts';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export type Env = Readonly<Record<string, string | undefined>>;

/** Settings of the one connection of source A; refused next to SAB_CONFIG. */
export const CONNECTION_KEYS = [
  'SAB_URL',
  'SAB_PLATFORM',
  'SAB_CONSUMER_KEY',
  'SAB_CONSUMER_SECRET',
  'SAB_ACCESS_TOKEN',
  'SAB_ACCESS_TOKEN_SECRET',
  'SAB_BEARER_TOKEN',
  'SAB_ADMIN_USERNAME',
  'SAB_ADMIN_PASSWORD',
  'SAB_IMS_CLIENT_ID',
  'SAB_IMS_CLIENT_SECRET',
  'SAB_IMS_ORG_ID',
  'SAB_STORE_VIEW',
  'SAB_STORE_ADMIN_URL',
  'SAB_PACKS',
  'SAB_CUSTOMER_DATA',
  'SAB_EXTENSIONS',
  'SAB_CODE_EXTENSIONS',
  'SAB_WRITES',
  'SAB_WRITES_EXPERIMENTAL',
  'SAB_WRITE_EXTENSIONS',
] as const;

export const ENV_KEYS = [
  'SAB_CONFIG',
  ...CONNECTION_KEYS,
  'SAB_CACHE',
  'SAB_TASKS',
  'SAB_CALL_BUDGET',
  'SAB_CONCURRENCY',
  'SAB_WRITE_LIMIT',
  'SAB_WRITE_PRICE_CHANGE_PCT',
  'SAB_LOG_LEVEL',
  'SAB_STATE_DIR',
  // Self-monitoring (ADR-0029): off unless SAB_OTEL=true.
  ...TELEMETRY_ENV_KEYS,
] as const;

/** Those whose value is a secret: they also take `keychain:<name>`. */
export const SECRET_KEYS = [
  'SAB_CONSUMER_KEY',
  'SAB_CONSUMER_SECRET',
  'SAB_ACCESS_TOKEN',
  'SAB_ACCESS_TOKEN_SECRET',
  'SAB_BEARER_TOKEN',
  'SAB_ADMIN_PASSWORD',
  'SAB_IMS_CLIENT_SECRET',
] as const satisfies readonly (typeof CONNECTION_KEYS)[number][];

/** Settings that are still taken and will go away. None today: add one here when an ADR deprecates it. */
export const DEPRECATED_SETTINGS: readonly { readonly name: string; readonly instead: string }[] = [];

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
const MAX_FILE_BYTES = 262_144;

/** An extension as the configuration names it. Reading it comes later: `loadExtensions`. */
export interface ExtensionRef {
  /** As written, for messages. */
  readonly name: string;
  /** Absent: one that comes with this package, called `name`. */
  readonly file?: string;
  /** The only version that may be loaded. */
  readonly digest?: string;
}

export interface Config {
  readonly telemetry?: TelemetrySettings;
  readonly connections: readonly Connection[];
  readonly extensions: readonly ExtensionRef[];
  /**
   * Code extensions (ADR-0024): files and package names, looked up from `codeBase`. A setting of its own, so that a name in
   * a list of manifests never makes the server run code.
   */
  readonly codeExtensions: readonly string[];
  /** The folder of the file of SAB_CONFIG, else the working folder. */
  readonly codeBase: string;
  /** The one connection of the environment has all of them on; in a file each connection names its own. */
  readonly extensionsOnEverywhere: boolean;
  readonly defaultConnection: string | undefined;
  readonly limits: Limits;
  readonly concurrency: number;
  /** `SAB_CACHE` (ADR-0025): the query cache. Absent: off. */
  readonly cache?: boolean;
  /** `SAB_TASKS` (ADR-0030, experimental): offer MCP Tasks. Absent: off. */
  readonly tasks?: boolean;
  /** For changes (ADR-0023): how many a day, and what makes a price change large. */
  readonly writeLimits: { readonly perDay: number; readonly priceChangePct: number };
  readonly logLevel: (typeof LOG_LEVELS)[number];
  /** Which settings took their secret from the keychain, for `doctor`. */
  readonly fromKeychain: readonly { readonly where: string; readonly name: string }[];
}

export const present = (v: string | undefined): v is string => v !== undefined && v.trim() !== '';

export function int(env: Env, name: string, fallback: number, max: number): number {
  const v = env[name];
  if (!present(v)) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new ConfigError(`${name} must be a number from 1 to ${max}.`);
  return n;
}

export function oneOf<T extends string>(where: string, v: unknown, allowed: readonly T[], fallback: T): T {
  if (v === undefined || v === '') return fallback;
  if (!(allowed as readonly unknown[]).includes(v))
    throw new ConfigError(`${where} must be one of ${allowed.join(', ')}.`);
  return v as T;
}

interface Draft {
  readonly name: string;
  /** Turns the name of a part into how the person wrote it: `SAB_URL`, or `connections.staging.url`. */
  readonly at: (part: string) => string;
  readonly url: string | undefined;
  readonly platform: unknown;
  readonly oauth: Readonly<
    Record<'consumer_key' | 'consumer_secret' | 'access_token' | 'access_token_secret', string | undefined>
  >;
  readonly bearer: string | undefined;
  readonly username: string | undefined;
  readonly password: string | undefined;
  /** Of an Adobe OAuth Server-to-Server credential (ADR-0022). */
  readonly ims: Readonly<Record<'client_id' | 'client_secret' | 'org_id', string | undefined>>;
  readonly storeView: string | undefined;
  readonly storeAdminUrl: string | undefined;
  readonly packs: readonly string[] | undefined;
  readonly extensions?: readonly string[] | undefined;
  readonly customerData: boolean;
  readonly writes: boolean;
  readonly writesExperimental: boolean;
  readonly writeExtensions: readonly string[] | undefined;
  /** A client that asks for the values may start before they are filled in: `whoami` then says so. */
  readonly mayWait?: true;
}

/** Reads each item once: on some systems starting the tool takes a second. */
interface References {
  /** NODE_TLS_REJECT_UNAUTHORIZED=0: whoever is in the way of the connection could read what is sent. */
  readonly unverified: boolean;
  readonly env: Env;
  readonly keychain: Keychain;
  readonly items: Map<string, StoredSignIn | undefined>;
  readonly used: { where: string; name: string }[];
}

/** The draft with every `keychain:<name>` replaced, each item released only for this store, kind and user. */
function fromKeychain(d: Draft, url: string, refs: References): Draft {
  const resolve = (
    part: string,
    value: string | undefined,
    field: string,
    binding: () => Binding,
  ): string | undefined => {
    if (!value?.trim().startsWith(KEYCHAIN_PREFIX)) return value;
    const name = value.trim().slice(KEYCHAIN_PREFIX.length);
    const expected = binding();
    if (refs.unverified)
      throw new ConfigError(
        `${d.at(part)}: a stored secret is not used while NODE_TLS_REJECT_UNAUTHORIZED=0 turns certificate checks off. Remove it; for a certificate of your own, use NODE_EXTRA_CA_CERTS.`,
      );
    try {
      if (!refs.items.has(name)) refs.items.set(name, refs.keychain.read(name));
      const secrets = releaseFor(name, refs.keychain.label, refs.items.get(name), expected);
      refs.used.push({ where: d.at(part), name });
      return secrets[field]?.reveal();
    } catch (error) {
      if (!(error instanceof KeychainError)) throw error;
      throw new ConfigError(`${d.at(part)}: ${error.message}`);
    }
  };
  /** The user name or client id the item is bound to: without one the credential is incomplete anyway. */
  const who = (part: 'username' | 'client_id', value: string | undefined) => {
    if (!present(value)) throw new ConfigError(`${d.at(part)} is missing.`);
    return value.trim();
  };
  const oauth = (part: keyof Draft['oauth'], field: string) =>
    resolve(part, d.oauth[part], field, () => ({ kind: 'oauth', url }));
  return {
    ...d,
    oauth: {
      consumer_key: oauth('consumer_key', 'consumerKey'),
      consumer_secret: oauth('consumer_secret', 'consumerSecret'),
      access_token: oauth('access_token', 'accessToken'),
      access_token_secret: oauth('access_token_secret', 'accessTokenSecret'),
    },
    bearer: resolve('bearer_token', d.bearer, 'token', () => ({ kind: 'bearer', url })),
    password: resolve('password', d.password, 'password', () => ({
      kind: 'admin',
      url,
      who: who('username', d.username),
    })),
    ims: {
      ...d.ims,
      client_secret: resolve('client_secret', d.ims.client_secret, 'clientSecret', () => ({
        kind: 'ims',
        url,
        who: who('client_id', d.ims.client_id),
      })),
    },
  };
}

export function checkStoreView(where: string, code: string | undefined): void {
  if (code !== undefined && !STORE_VIEW_RE.test(code))
    throw new ConfigError(`${where} must be the code of a store view, such as "default".`);
}

export function checkWriteExtensions(where: string, ids: readonly string[] | undefined): void {
  if (ids?.some((e) => !BUNDLED_RE.test(e)))
    throw new ConfigError(`${where} must be a list of the ids of extensions, such as "acme-tickets".`);
}

function connectionFrom(d: Draft, refs: References): Connection {
  if (!CONNECTION_NAME_RE.test(d.name))
    throw new ConfigError(
      'A connection name may only have lowercase letters, digits, "-" and "_" (up to 40).',
    );
  if (!present(d.url)) throw new ConfigError(`${d.at('url')} is missing.`);
  const url = normaliseStoreUrl(d.url);
  if ('problem' in url) throw new ConfigError(`${d.at('url')} ${url.problem}.`);
  // The address decides it. The setting may only say the same.
  const platform = platformOf(url.url);
  if (oneOf(d.at('platform'), d.platform, PLATFORMS, platform) !== platform)
    throw new ConfigError(
      `${d.at('platform')} does not fit the address, which is ${platform === 'saas' ? 'one' : 'not one'} of Adobe Commerce as a Cloud Service (https://<server>.api.commerce.adobe.com/<tenant id>).`,
    );
  checkStoreView(d.at('store_view'), d.storeView);
  if (d.packs?.some((p) => !PACK_NAME_RE.test(p)))
    throw new ConfigError(`${d.at('packs')} must be a list of pack names, such as "catalog".`);
  const admin = d.storeAdminUrl === undefined ? undefined : normaliseAdminUrl(d.storeAdminUrl);
  if (admin !== undefined && 'problem' in admin)
    throw new ConfigError(`${d.at('store_admin_url')} ${admin.problem}.`);
  const packs = BUILT_IN_PACKS.map((p) => p.id);
  const unknown = d.packs?.filter((p) => !packs.includes(p)) ?? [];
  if (unknown.length > 0)
    throw new ConfigError(
      `${d.at('packs')} has an unknown pack: ${unknown.join(', ')}. Packs: ${packs.join(', ')}.`,
    );
  const credential = credentialFrom(fromKeychain(d, url.url, refs));
  if (credential === undefined && d.mayWait !== true)
    throw new ConfigError(
      `The connection "${d.name}" has no credential: set ${platform === 'saas' ? 'the client id, client secret and organization id of an Adobe credential' : 'the four values of an integration, or an admin user name'}.`,
    );
  // Only a store on this computer may be http, and Node takes the proxy for it too.
  if (credential !== undefined && proxied(url.url, refs.env))
    throw new ConfigError(
      `A proxy of the environment would get the credential of "${d.name}" in clear text. Name the host of ${d.at('url')} in NO_PROXY.`,
    );
  if (credential !== undefined && !fitsPlatform(credential.kind, platform))
    throw new ConfigError(
      platform === 'saas'
        ? `The connection "${d.name}" is on Adobe Commerce as a Cloud Service, which only takes an Adobe credential: ${d.at('client_id')}, ${d.at('client_secret')} and ${d.at('org_id')}.`
        : `The connection "${d.name}" has an Adobe credential, which is only for Adobe Commerce as a Cloud Service.`,
    );
  return {
    name: d.name,
    url: url.url,
    platform,
    ...(credential === undefined ? {} : { credential }),
    ...(d.storeView === undefined ? {} : { storeView: d.storeView }),
    ...(admin === undefined ? {} : { storeAdminUrl: admin.url }),
    ...(d.packs === undefined ? {} : { packs: d.packs }),
    ...(d.extensions === undefined ? {} : { extensions: d.extensions }),
    customerData: d.customerData,
    ...writesFrom(d, platform),
  };
}

/** The switches for changes. One that would do nothing is a mistake somebody must see. */
function writesFrom(d: Draft, platform: Connection['platform']): Pick<Connection, 'writes'> {
  checkWriteExtensions(d.at('write_extensions'), d.writeExtensions);
  if (!d.writes) {
    const pack = d.packs?.find((p) => p.endsWith('-writes'));
    if (pack !== undefined)
      throw new ConfigError(`${d.at('packs')} has "${pack}", which does nothing without ${d.at('writes')}.`);
    const useless = [
      ...(d.writesExperimental ? ['writes_experimental'] : []),
      ...(d.writeExtensions === undefined ? [] : ['write_extensions']),
    ];
    if (useless.length > 0)
      throw new ConfigError(`${useless.map(d.at).join(' and ')} does nothing without ${d.at('writes')}.`);
    return {};
  }
  if (platform === 'saas' && !d.writesExperimental)
    throw new ConfigError(
      `Changes to Adobe Commerce as a Cloud Service were never checked on a real tenant. To allow them all the same, set ${d.at('writes_experimental')} too.`,
    );
  return {
    writes: {
      ...(d.writesExperimental ? { experimental: true } : {}),
      ...(d.writeExtensions === undefined ? {} : { extensions: d.writeExtensions }),
    },
  };
}

function credentialFrom(d: Draft): Credential | undefined {
  const oauth = Object.entries(d.oauth);
  const given = oauth.filter(([, v]) => present(v));
  const ims = Object.entries(d.ims);
  const imsGiven = ims.filter(([, v]) => present(v));
  const kinds = [
    given.length > 0,
    present(d.bearer),
    present(d.username) || present(d.password),
    imsGiven.length > 0,
  ];
  if (kinds.filter(Boolean).length > 1)
    throw new ConfigError(`The connection "${d.name}" has more than one kind of credential: keep one.`);
  if (imsGiven.length > 0) {
    const missing = ims.filter(([, v]) => !present(v)).map(([k]) => d.at(k));
    if (missing.length > 0)
      throw new ConfigError(`An Adobe credential needs three values. Missing: ${missing.join(', ')}.`);
    const value = (k: keyof Draft['ims']) => (d.ims[k] as string).trim();
    const problem = imsProblem(value('client_id'), value('org_id'));
    if (problem === 'clientId')
      throw new ConfigError(`${d.at('client_id')} is not the client id of an Adobe credential.`);
    if (problem === 'orgId')
      throw new ConfigError(`${d.at('org_id')} must be an organization id, which ends in @AdobeOrg.`);
    return {
      kind: 'ims',
      clientId: value('client_id'),
      orgId: value('org_id'),
      clientSecret: new Secret(value('client_secret')),
    };
  }
  if (given.length > 0) {
    const missing = oauth.filter(([, v]) => !present(v)).map(([k]) => d.at(k));
    if (missing.length > 0)
      throw new ConfigError(`An integration needs four values. Missing: ${missing.join(', ')}.`);
    const secret = (k: keyof Draft['oauth']) => new Secret((d.oauth[k] as string).trim());
    return {
      kind: 'oauth',
      consumerKey: secret('consumer_key'),
      consumerSecret: secret('consumer_secret'),
      accessToken: secret('access_token'),
      accessTokenSecret: secret('access_token_secret'),
    };
  }
  if (present(d.bearer)) return { kind: 'bearer', token: new Secret(d.bearer.trim()) };
  if (!present(d.username)) {
    if (present(d.password)) throw new ConfigError(`${d.at('username')} is missing.`);
    return undefined;
  }
  return {
    kind: 'admin',
    username: d.username.trim(),
    ...(present(d.password) ? { password: new Secret(d.password) } : {}),
  };
}

const ENV_NAME: Readonly<Record<string, string>> = {
  username: 'SAB_ADMIN_USERNAME',
  password: 'SAB_ADMIN_PASSWORD',
  bearer_token: 'SAB_BEARER_TOKEN',
  client_id: 'SAB_IMS_CLIENT_ID',
  client_secret: 'SAB_IMS_CLIENT_SECRET',
  org_id: 'SAB_IMS_ORG_ID',
};

function fromEnv(env: Env, refs: References): Connection[] {
  const lists = ['SAB_EXTENSIONS', 'SAB_CODE_EXTENSIONS'];
  if (!CONNECTION_KEYS.some((k) => !lists.includes(k) && present(env[k]))) return [];
  return [
    connectionFrom(
      {
        name: 'default',
        mayWait: true,
        at: (part) => ENV_NAME[part] ?? `SAB_${part.toUpperCase()}`,
        url: env['SAB_URL'],
        platform: env['SAB_PLATFORM'],
        oauth: {
          consumer_key: env['SAB_CONSUMER_KEY'],
          consumer_secret: env['SAB_CONSUMER_SECRET'],
          access_token: env['SAB_ACCESS_TOKEN'],
          access_token_secret: env['SAB_ACCESS_TOKEN_SECRET'],
        },
        bearer: env['SAB_BEARER_TOKEN'],
        username: env['SAB_ADMIN_USERNAME'],
        password: env['SAB_ADMIN_PASSWORD'],
        ims: {
          client_id: env['SAB_IMS_CLIENT_ID'],
          client_secret: env['SAB_IMS_CLIENT_SECRET'],
          org_id: env['SAB_IMS_ORG_ID'],
        },
        storeView: present(env['SAB_STORE_VIEW']) ? env['SAB_STORE_VIEW'] : undefined,
        storeAdminUrl: present(env['SAB_STORE_ADMIN_URL']) ? env['SAB_STORE_ADMIN_URL'] : undefined,
        packs: present(env['SAB_PACKS']) ? env['SAB_PACKS'].split(',').map((p) => p.trim()) : undefined,
        customerData:
          oneOf('SAB_CUSTOMER_DATA', env['SAB_CUSTOMER_DATA'], ['true', 'false'], 'false') === 'true',
        writes: oneOf('SAB_WRITES', env['SAB_WRITES'], ['true', 'false'], 'false') === 'true',
        writesExperimental:
          oneOf('SAB_WRITES_EXPERIMENTAL', env['SAB_WRITES_EXPERIMENTAL'], ['true', 'false'], 'false') ===
          'true',
        writeExtensions: present(env['SAB_WRITE_EXTENSIONS'])
          ? env['SAB_WRITE_EXTENSIONS'].split(',').map((e) => e.trim())
          : undefined,
      },
      refs,
    ),
  ];
}

const BUNDLED_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const PIN_RE = /^sha256:[0-9a-f]{64}$/;

/** A `#` can be part of a path: only one before `sha256:` pins. */
export function splitPin(written: string): { readonly name: string; readonly digest?: string } {
  const [, name, digest] = /^(.*)#\s*(sha256:.*)$/i.exec(written) ?? [];
  return name === undefined || digest === undefined
    ? { name: written.trim() }
    : { name: name.trim(), digest: digest.trim() };
}

/** `mage-os-rma`, or the path of a manifest; `#sha256:...` after it pins the version. */
function extensionRef(where: string, written: string, base: string | undefined): ExtensionRef {
  const { name, digest } = splitPin(written);
  if (digest !== undefined && !PIN_RE.test(digest))
    throw new ConfigError(
      `${where}: what comes after "#" must be a digest, "sha256:" and 64 hex digits. "storeadmin-bridge extension check" prints it.`,
    );
  const pin = digest === undefined ? {} : { digest };
  if (BUNDLED_RE.test(name)) return { name, ...pin };
  if (!/\.ya?ml$/i.test(name))
    throw new ConfigError(
      `${where} must hold ids of extensions that come with this package, or paths of .yaml files.`,
    );
  // The folder that a client starts the server in is not known to the person who writes the setting.
  if (base === undefined && !isAbsolute(name))
    throw new ConfigError(`${where}: write the full path of each file, from the root of the disk.`);
  return { name, file: base === undefined ? name : resolve(base, name), ...pin };
}

/** The extensions that `SAB_EXTENSIONS` names. */
export const extensionsFromEnv = (written: string): ExtensionRef[] =>
  written
    .split(',')
    .filter((e) => e.trim() !== '')
    .map((e) => extensionRef('SAB_EXTENSIONS', e.trim(), undefined));

/** A file of code, by how it ends. A manifest never ends like this. */
export const CODE_FILE_RE = /\.[mc]?[jt]s$/;
/** Also without `./` this is a file: no package is named like this. One that ends in `.js` can be (`chart.js`). */
const ONLY_FILE_RE = /\.(?:[mc]?ts|[mc]js)$/;
/** An npm package, or a path inside one. */
export const PACKAGE_RE = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*(?:\/[\w.-]+)*$/;
/**
 * A path that means the same wherever the server is started. On Windows `\x\y` is absolute for Node, and is on the
 * drive of the working folder.
 */
export const isFullPath = (path: string, platform: NodeJS.Platform = process.platform): boolean =>
  platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(path) : isAbsolute(path);
const isPath = (name: string): boolean => /^\.{1,2}(?:[\\/]|$)/.test(name) || isAbsolute(name);

/** Whether a name can only mean a file. */
export const isCodePath = (name: string): boolean => isPath(name) || ONLY_FILE_RE.test(name);

/** An entry of `code_extensions`: the full path of a file, looked up from `base`, or the name of a package. */
export function codeExtensionRef(where: string, written: string, base: string): string {
  const name = written.trim();
  if (isCodePath(name)) {
    if (!CODE_FILE_RE.test(name)) throw new ConfigError(`${where}: name the file itself, such as ./acme.ts.`);
    return resolve(base, name);
  }
  if (/\.ya?ml$/i.test(name))
    throw new ConfigError(`${where} has a manifest. Name it in extensions (or SAB_EXTENSIONS).`);
  if (!PACKAGE_RE.test(name))
    throw new ConfigError(`${where} must hold paths of .ts or .js files, or names of packages.`);
  return name;
}

/**
 * The files that `SAB_CODE_EXTENSIONS` names. Full paths only: many clients start the server in the folder of the project
 * that is open, and a relative path or a name of a package would let that project say which code runs.
 */
export const codeExtensionsFromEnv = (written: string): string[] =>
  written
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e !== '')
    .map((e) => {
      if (!isFullPath(e) || !CODE_FILE_RE.test(e))
        throw new ConfigError(
          'SAB_CODE_EXTENSIONS takes full paths of .ts or .js files only: anything else would be looked up in the folder the server is started in, which can be a project that somebody else wrote. A relative path or a package goes in code_extensions of a SAB_CONFIG file.',
        );
      return resolve(e);
    });

type Fields = Readonly<Record<string, unknown>>;

function object(where: string, v: unknown, keys?: readonly string[]): Fields {
  if (v === null || typeof v !== 'object' || Array.isArray(v))
    throw new ConfigError(`${where} must hold settings.`);
  const unknown = keys === undefined ? [] : Object.keys(v).filter((k) => !keys.includes(k));
  if (unknown.length > 0) {
    const named = unknown.map((k) => (/^\w{1,40}$/.test(k) ? k : '(unreadable name)')).join(', ');
    throw new ConfigError(`${where} has an unknown setting: ${named}. Valid: ${keys?.join(', ')}.`);
  }
  return v as Fields;
}

function text(where: string, v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new ConfigError(`${where} must be text.`);
  return v;
}

function names(where: string, v: unknown, what: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string'))
    throw new ConfigError(`${where} must be a list of ${what}.`);
  return v;
}

const REFERENCE_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** A secret must be a whole `${NAME}`; the message never repeats what was written instead. */
function secret(where: string, v: unknown, env: Env, used: Set<string>): string | undefined {
  if (v === undefined) return undefined;
  // A reference to the keychain is no secret, so it may be written in the file.
  if (typeof v === 'string' && v.startsWith(KEYCHAIN_PREFIX)) return v;
  const name = typeof v === 'string' ? REFERENCE_RE.exec(v)?.[1] : undefined;
  if (name === undefined)
    throw new ConfigError(
      `${where} must be a reference to an environment variable, such as \${STAGING_KEY}, or to the keychain, such as ${KEYCHAIN_PREFIX}staging, never the secret itself.`,
    );
  used.add(name);
  if (!present(env[name])) throw new ConfigError(`${where} refers to ${name}, which is not set.`);
  return env[name];
}

type Stores = Pick<
  Config,
  'connections' | 'defaultConnection' | 'extensions' | 'codeExtensions' | 'codeBase'
>;

/** The keys of the file of `SAB_CONFIG`: part of the public contract (ADR-0033). */
export const FILE_KEYS = ['default', 'extensions', 'code_extensions', 'connections'] as const;
export const FILE_CONNECTION_KEYS = [
  'url',
  'platform',
  'integration',
  'admin',
  'ims',
  'store_view',
  'store_admin_url',
  'packs',
  'extensions',
  'customer_data',
  'writes',
  'writes_experimental',
  'write_extensions',
] as const;
const OAUTH_KEYS = ['consumer_key', 'consumer_secret', 'access_token', 'access_token_secret'] as const;
export const FILE_CREDENTIAL_KEYS = {
  integration: [...OAUTH_KEYS, 'bearer_token'],
  admin: ['username', 'password'],
  ims: ['client_id', 'client_secret', 'org_id'],
} as const;

function fromFile(path: string, env: Env, used: Set<string>, refs: References): Stores {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    throw new ConfigError('The file in SAB_CONFIG cannot be read.');
  }
  if (raw.length > MAX_FILE_BYTES) throw new ConfigError('The file in SAB_CONFIG is too large.');
  const doc = parseDocument(raw);
  const line = doc.errors[0]?.linePos?.[0]?.line;
  if (doc.errors.length > 0)
    throw new ConfigError(
      `The file in SAB_CONFIG is not valid YAML${line === undefined ? '' : ` (line ${line})`}.`,
    );
  visit(doc, {
    Alias() {
      throw new ConfigError('The file in SAB_CONFIG may not use YAML aliases.');
    },
  });
  const root = object('The file in SAB_CONFIG', doc.toJS(), FILE_KEYS);
  // The same folder that a client starts the server in would say where the code is.
  if (root['code_extensions'] !== undefined && !isFullPath(path))
    throw new ConfigError('With code_extensions, SAB_CONFIG must be a full path.');
  const codeBase = dirname(resolve(path));
  const codeExtensions = (
    names('code_extensions', root['code_extensions'], 'paths of files or names of packages') ?? []
  ).map((e) => codeExtensionRef('code_extensions', e, codeBase));
  const extensions = (names('extensions', root['extensions'], 'ids or paths of extensions') ?? []).map((e) =>
    extensionRef('extensions', e, dirname(resolve(path))),
  );
  const connections = Object.entries(object('connections', root['connections'])).map(([name, value]) => {
    if (!CONNECTION_NAME_RE.test(name))
      throw new ConfigError(
        'A connection name may only have lowercase letters, digits, "-" and "_" (up to 40).',
      );
    const where = `connections.${name}`;
    const c = object(where, value, FILE_CONNECTION_KEYS);
    const part = (key: string, keys: readonly string[]): Fields =>
      c[key] === undefined ? {} : object(`${where}.${key}`, c[key], keys);
    const integration = part('integration', FILE_CREDENTIAL_KEYS.integration);
    const admin = part('admin', FILE_CREDENTIAL_KEYS.admin);
    const ims = part('ims', FILE_CREDENTIAL_KEYS.ims);
    const hidden = (group: string, fields: Fields, key: string) =>
      secret(`${where}.${group}.${key}`, fields[key], env, used);
    /** What is no secret may be written in the file. */
    const plain = (group: string, fields: Fields, key: string) => {
      const v = text(`${where}.${group}.${key}`, fields[key]);
      return v !== undefined && REFERENCE_RE.test(v) ? hidden(group, fields, key) : v;
    };
    for (const key of ['customer_data', 'writes', 'writes_experimental'])
      if (c[key] !== undefined && typeof c[key] !== 'boolean')
        throw new ConfigError(`${where}.${key} must be true or false.`);
    const draft: Draft = {
      name,
      at: (p) =>
        `${where}.${(OAUTH_KEYS as readonly string[]).includes(p) ? 'integration.' : /^(?:username|password)$/.test(p) ? 'admin.' : /^(?:client_id|client_secret|org_id)$/.test(p) ? 'ims.' : ''}${p}`,
      url: text(`${where}.url`, c['url']),
      platform: c['platform'],
      oauth: {
        consumer_key: hidden('integration', integration, 'consumer_key'),
        consumer_secret: hidden('integration', integration, 'consumer_secret'),
        access_token: hidden('integration', integration, 'access_token'),
        access_token_secret: hidden('integration', integration, 'access_token_secret'),
      },
      bearer: hidden('integration', integration, 'bearer_token'),
      username: plain('admin', admin, 'username'),
      password: hidden('admin', admin, 'password'),
      ims: {
        client_id: plain('ims', ims, 'client_id'),
        client_secret: hidden('ims', ims, 'client_secret'),
        org_id: plain('ims', ims, 'org_id'),
      },
      storeView: text(`${where}.store_view`, c['store_view']),
      storeAdminUrl: text(`${where}.store_admin_url`, c['store_admin_url']),
      packs: names(`${where}.packs`, c['packs'], 'pack names, such as [catalog]'),
      extensions: names(`${where}.extensions`, c['extensions'], 'ids of extensions'),
      customerData: c['customer_data'] === true,
      writes: c['writes'] === true,
      writesExperimental: c['writes_experimental'] === true,
      writeExtensions: names(`${where}.write_extensions`, c['write_extensions'], 'ids of extensions'),
    };
    return connectionFrom(draft, refs);
  });
  if (connections.length === 0) throw new ConfigError('The file in SAB_CONFIG has no connections.');
  const named = text('default', root['default']);
  if (named !== undefined && !connections.some((c) => c.name === named))
    throw new ConfigError('default must be the name of one of the connections.');
  return {
    connections,
    extensions,
    codeExtensions,
    codeBase,
    defaultConnection: named ?? (connections.length === 1 ? connections[0]?.name : undefined),
  };
}

/** The same names and values for stdio and for a team server. */
/** Absent: telemetry is off. The messages name the setting, never its value. */
export function telemetryFrom(env: Env): TelemetrySettings | undefined {
  try {
    const settings = parseTelemetrySettings(env);
    if (settings !== undefined && settings.headers.length > 0 && proxied(settings.endpoint, env))
      throw new ConfigError(
        'A proxy of the environment would get SAB_OTEL_HEADERS in clear text. Use an https SAB_OTEL_ENDPOINT, or name its host in NO_PROXY.',
      );
    return settings;
  } catch (error) {
    if (error instanceof TelemetryConfigError) throw new ConfigError(error.message);
    throw error;
  }
}

export const writeLimitsFrom = (env: Env): Config['writeLimits'] => ({
  perDay: int(env, 'SAB_WRITE_LIMIT', DEFAULT_WRITE_LIMIT, 1_000),
  priceChangePct: int(env, 'SAB_WRITE_PRICE_CHANGE_PCT', DEFAULT_PRICE_CHANGE_PCT, 50),
});

export function loadConfig(env: Env, keychain: Keychain = new Keychain()): Config {
  const used = new Set<string>();
  const unverified = env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0';
  const refs: References = { unverified, env, keychain, items: new Map(), used: [] };
  const path = env['SAB_CONFIG'];
  let stores: Stores;
  if (present(path)) {
    const both = CONNECTION_KEYS.filter((k) => present(env[k]));
    stores = fromFile(path, env, used, refs);
    const clash = both.filter((k) => !used.has(k));
    if (clash.length > 0)
      throw new ConfigError(`With SAB_CONFIG, the connections are in the file. Remove ${clash.join(', ')}.`);
  } else {
    const connections = fromEnv(env, refs);
    const extensions = present(env['SAB_EXTENSIONS']) ? extensionsFromEnv(env['SAB_EXTENSIONS']) : [];
    const codeExtensions = codeExtensionsFromEnv(env['SAB_CODE_EXTENSIONS'] ?? '');
    // Nothing is looked up from it: every entry is a full path.
    const codeBase = resolve('/');
    stores = { connections, extensions, codeExtensions, codeBase, defaultConnection: connections[0]?.name };
  }
  const known = new Set<string>([...ENV_KEYS, ...used]);
  const unknown = Object.keys(env).filter((k) => k.startsWith('SAB_') && !known.has(k));
  if (unknown.length > 0)
    throw new ConfigError(`Unknown setting: ${unknown.join(', ')}. Valid: ${ENV_KEYS.join(', ')}.`);
  const telemetry = telemetryFrom(env);
  return {
    ...stores,
    extensionsOnEverywhere: !present(path),
    limits: { ...DEFAULT_LIMITS, callBudget: int(env, 'SAB_CALL_BUDGET', DEFAULT_LIMITS.callBudget, 100) },
    concurrency: int(env, 'SAB_CONCURRENCY', DEFAULT_CONCURRENCY, MAX_CONCURRENCY),
    writeLimits: writeLimitsFrom(env),
    ...(oneOf('SAB_CACHE', env['SAB_CACHE'], ['true', 'false'], 'false') === 'true' ? { cache: true } : {}),
    ...(oneOf('SAB_TASKS', env['SAB_TASKS'], ['true', 'false'], 'false') === 'true' ? { tasks: true } : {}),
    logLevel: oneOf('SAB_LOG_LEVEL', env['SAB_LOG_LEVEL'], LOG_LEVELS, 'info'),
    fromKeychain: refs.used,
    ...(telemetry === undefined ? {} : { telemetry }),
  };
}
