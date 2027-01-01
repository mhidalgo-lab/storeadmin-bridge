// SPDX-License-Identifier: Apache-2.0
// The environment of `serve` (ADR-0016). The names are a public contract. An unknown SAB_* name stops the start, and the
// names of stdio that hold a store or a credential are unknown here: a team server never takes one from its environment.
import {
  IDENTITY_ENV_KEYS,
  type IdentityConfig,
  IdentityConfigError,
  OAUTH_ENV_KEYS,
  type OAuthConfig,
  parseIdentityConfig,
  parseOAuthConfig,
} from '@storeadmin-bridge/auth';
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_LIMITS,
  KEYCHAIN_PREFIX,
  MAX_CONCURRENCY,
  TELEMETRY_ENV_KEYS,
  type TelemetrySettings,
} from '@storeadmin-bridge/core';
import {
  type AppConfig,
  DEFAULT_MAX_REQUEST_BYTES,
  DEFAULT_RATE_LIMITS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_WRITE_LIMIT_SERVER,
  isAllowedDomain,
} from '@storeadmin-bridge/http-app';
import {
  ConfigError,
  codeExtensionsFromEnv,
  type Env,
  int,
  oneOf,
  present,
  telemetryFrom,
  writeLimitsFrom,
} from '../config.ts';
import { type Cidr, parseTrustedProxies } from './client-address.ts';

export const SERVE_ENV_KEYS = [
  'SAB_DATABASE',
  // Code extensions (ADR-0024): full paths of files. `serve` reads no configuration file.
  'SAB_CODE_EXTENSIONS',
  'SAB_MASTER_KEY',
  'SAB_MASTER_KEY_PREVIOUS',
  'SAB_PUBLIC_URL',
  'SAB_LISTEN',
  'SAB_TRUSTED_PROXIES',
  'SAB_ALLOWED_STORE_DOMAINS',
  'SAB_ALLOW_PRIVATE_ADDRESSES',
  'SAB_AUDIT_RETENTION_DAYS',
  'SAB_TEST_MODE',
  'SAB_CACHE',
  // MCP Tasks (ADR-0030, experimental).
  'SAB_TASKS',
  'SAB_CALL_BUDGET',
  'SAB_CONCURRENCY',
  'SAB_LOG_LEVEL',
  // Changes that a person approves (ADR-0023).
  'SAB_WRITES',
  'SAB_WRITES_EXPERIMENTAL',
  'SAB_WRITE_LIMIT',
  'SAB_WRITE_LIMIT_SERVER',
  'SAB_WRITE_PRICE_CHANGE_PCT',
  // Sign-in with identity providers (ADR-0019).
  ...IDENTITY_ENV_KEYS,
  // OAuth for MCP clients (ADR-0020).
  ...OAUTH_ENV_KEYS,
  // Self-monitoring (ADR-0029).
  ...TELEMETRY_ENV_KEYS,
] as const;

export const DEFAULT_LISTEN = '127.0.0.1:8787';

export interface ServeConfig {
  readonly database: string;
  /** Full paths of the code extensions to load. */
  readonly codeExtensions: readonly string[];
  readonly masterKey: string | undefined;
  readonly masterKeyPrevious: string | undefined;
  readonly listen: { readonly host: string; readonly port: number };
  readonly app: AppConfig;
  /** `SAB_TASKS` (ADR-0030, experimental): offer MCP Tasks. Absent: off. */
  readonly tasks?: boolean;
  /** Absent: telemetry is off. */
  readonly telemetry?: TelemetrySettings;
  /** Reverse proxies whose X-Forwarded-For and X-Forwarded-Proto are believed. */
  readonly trustedProxies: readonly Cidr[];
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
}

/** `host:port`, `[v6]:port`, `:port` or a bare port. */
export function parseListen(value: string): { host: string; port: number } {
  const m = /^(?:(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]*):)?(\d{1,5})$/.exec(value.trim());
  const port = m ? Number(m[2]) : 0;
  if (!m || port > 65_535)
    throw new ConfigError('SAB_LISTEN must be host:port, for example 127.0.0.1:8787 or 0.0.0.0:8787.');
  const host = (m[1] ?? '127.0.0.1').replace(/^\[|\]$/g, '');
  return { host: host === '' ? '127.0.0.1' : host, port };
}

/** The origin clients use. Checked here so the message names the setting. */
export function parsePublicUrlSetting(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ConfigError('SAB_PUBLIC_URL must be an absolute URL such as https://bridge.example.com.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new ConfigError('SAB_PUBLIC_URL must start with https:// (or http:// for local testing).');
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '')
    throw new ConfigError('SAB_PUBLIC_URL must not contain credentials, a query or a fragment.');
  if (url.pathname !== '/') throw new ConfigError('SAB_PUBLIC_URL must be an address without a path.');
  return url.origin;
}

function flag(env: Env, name: string): boolean {
  return oneOf(name, env[name], ['true', 'false'], 'false') === 'true';
}

/** Absent: no change can be made. The other settings say something only when changes are on. */
function writesFrom(env: Env): Pick<AppConfig, 'writes'> {
  const on = flag(env, 'SAB_WRITES');
  const experimental = flag(env, 'SAB_WRITES_EXPERIMENTAL');
  // Checked also when off, so that a mistake does not wait for the day changes are switched on.
  const { perDay, priceChangePct } = writeLimitsFrom(env);
  const perServer = int(env, 'SAB_WRITE_LIMIT_SERVER', DEFAULT_WRITE_LIMIT_SERVER, 10_000);
  if (experimental && !on) throw new ConfigError('SAB_WRITES_EXPERIMENTAL=true needs SAB_WRITES=true.');
  return on ? { writes: { experimental, perGrant: perDay, perServer, priceChangePct } } : {};
}

const list = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '');

/** The sign-in settings, and whether apps may use them; a half configured provider names what is missing. */
function signInFrom(env: Env, testMode: boolean): { identity: IdentityConfig; oauth: OAuthConfig } {
  try {
    const identity = parseIdentityConfig(env, { testMode });
    return { identity, oauth: parseOAuthConfig(env, { signIn: identity.providers.length > 0 }) };
  } catch (error) {
    if (error instanceof IdentityConfigError) throw new ConfigError(error.message);
    throw error;
  }
}

/** Reads and checks the environment. Messages name settings, never values. */
export function parseServeEnv(env: Env): ServeConfig {
  const unknown = Object.keys(env).filter(
    (k) => k.startsWith('SAB_') && !(SERVE_ENV_KEYS as readonly string[]).includes(k),
  );
  if (unknown.length > 0)
    throw new ConfigError(
      `Unknown setting: ${unknown.join(', ')}. Valid for serve: ${SERVE_ENV_KEYS.join(', ')}.`,
    );
  const referring = SERVE_ENV_KEYS.filter((k) => env[k]?.trim().startsWith(KEYCHAIN_PREFIX));
  if (referring.length > 0)
    throw new ConfigError(
      `${referring.join(', ')}: a team server does not read the keychain of a system. Give the value itself, from the secret store of your host.`,
    );
  const database = env['SAB_DATABASE'];
  if (!present(database))
    throw new ConfigError(
      'SAB_DATABASE is not set. Set it to the path of the database file, for example /var/lib/storeadmin-bridge/bridge.db.',
    );
  const publicUrl = env['SAB_PUBLIC_URL'];
  if (!present(publicUrl))
    throw new ConfigError(
      'SAB_PUBLIC_URL is not set. Set it to the address clients use, for example https://bridge.example.com.',
    );
  const allowedDomains = list(env['SAB_ALLOWED_STORE_DOMAINS']).map((d) => d.toLowerCase());
  if (!allowedDomains.every(isAllowedDomain))
    throw new ConfigError(
      'SAB_ALLOWED_STORE_DOMAINS must be a comma-separated list of domain names such as shop.example.com.',
    );
  const masterKey = env['SAB_MASTER_KEY'];
  const previous = env['SAB_MASTER_KEY_PREVIOUS'];
  const testMode = flag(env, 'SAB_TEST_MODE');
  const app: AppConfig = {
    publicUrl: parsePublicUrlSetting(publicUrl),
    testMode,
    ...(flag(env, 'SAB_CACHE') ? { cache: true } : {}),
    ...signInFrom(env, testMode),
    allowedDomains,
    allowPrivateAddresses: flag(env, 'SAB_ALLOW_PRIVATE_ADDRESSES'),
    limits: { ...DEFAULT_LIMITS, callBudget: int(env, 'SAB_CALL_BUDGET', DEFAULT_LIMITS.callBudget, 100) },
    concurrency: int(env, 'SAB_CONCURRENCY', DEFAULT_CONCURRENCY, MAX_CONCURRENCY),
    maxRequestBytes: DEFAULT_MAX_REQUEST_BYTES,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    rateLimits: DEFAULT_RATE_LIMITS,
    auditRetentionDays: int(env, 'SAB_AUDIT_RETENTION_DAYS', 90, 3650),
    ...writesFrom(env),
  };
  const telemetry = telemetryFrom(env);
  return {
    ...(flag(env, 'SAB_TASKS') ? { tasks: true } : {}),
    ...(telemetry === undefined ? {} : { telemetry }),
    database: database.trim(),
    codeExtensions: codeExtensionsFromEnv(env['SAB_CODE_EXTENSIONS'] ?? ''),
    masterKey: present(masterKey) ? masterKey : undefined,
    masterKeyPrevious: present(previous) ? previous : undefined,
    listen: parseListen(present(env['SAB_LISTEN']) ? env['SAB_LISTEN'] : DEFAULT_LISTEN),
    app,
    trustedProxies: parseTrustedProxies(list(env['SAB_TRUSTED_PROXIES'])),
    logLevel: oneOf('SAB_LOG_LEVEL', env['SAB_LOG_LEVEL'], ['debug', 'info', 'warn', 'error'], 'info'),
  };
}
