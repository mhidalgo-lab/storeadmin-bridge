// SPDX-License-Identifier: Apache-2.0
// The Worker's settings (ADR-0018). Names and meaning follow `serve` (ADR-0016). Those that only make sense for a
// process are refused with the reason, and unknown SAB_* names as everywhere.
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
  DEFAULT_PRICE_CHANGE_PCT,
  DEFAULT_WRITE_LIMIT,
  KEYCHAIN_PREFIX,
  MAX_CONCURRENCY,
  parseTelemetrySettings,
  TELEMETRY_ENV_KEYS,
  TelemetryConfigError,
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
import type { D1DatabaseLike } from '@storeadmin-bridge/storage-d1';
import { PLANS, type PlanPreset } from './plans.ts';

/** What the platform hands the Worker: bindings, variables and secrets. */
export interface WorkerEnv {
  readonly DB?: D1DatabaseLike;
  readonly [name: string]: unknown;
}

/** A configuration problem. The message names settings, never their values: safe to log, never sent to a client. */
export class WorkerConfigError extends Error {
  override readonly name = 'WorkerConfigError';
}

export const WORKER_ENV_KEYS = [
  'SAB_MASTER_KEY',
  'SAB_MASTER_KEY_PREVIOUS',
  'SAB_PUBLIC_URL',
  'SAB_ALLOWED_STORE_DOMAINS',
  'SAB_AUDIT_RETENTION_DAYS',
  'SAB_CACHE',
  'SAB_CALL_BUDGET',
  'SAB_CONCURRENCY',
  'SAB_LOG_LEVEL',
  'SAB_TEST_MODE',
  'SAB_PLAN',
  // Changes that a person approves (ADR-0023).
  'SAB_WRITES',
  'SAB_WRITES_EXPERIMENTAL',
  'SAB_WRITE_LIMIT',
  'SAB_WRITE_LIMIT_SERVER',
  'SAB_WRITE_PRICE_CHANGE_PCT',
  // Sign-in with identity providers (ADR-0019); client secrets are secrets of the Worker.
  ...IDENTITY_ENV_KEYS,
  // OAuth for MCP clients (ADR-0020).
  ...OAUTH_ENV_KEYS,
  // Self-monitoring (ADR-0029); the headers are a secret of the Worker. There is no interval: each request sends.
  ...TELEMETRY_ENV_KEYS.filter((k) => k !== 'SAB_OTEL_INTERVAL_MS'),
] as const;

const NOT_ON_WORKERS: Readonly<Record<string, string>> = {
  SAB_DATABASE: 'the Worker uses its D1 binding "DB"',
  SAB_LISTEN: 'the platform serves the Worker',
  SAB_TRUSTED_PROXIES: 'the client address comes from the CF-Connecting-IP header Cloudflare sets',
  SAB_ALLOW_PRIVATE_ADDRESSES: 'a Worker does not reach private networks',
  SAB_OTEL_INTERVAL_MS: 'a Worker sends what it recorded at the end of each request',
  SAB_TASKS:
    'MCP Tasks need a process that outlives the request, and a Worker may cancel work 30 seconds after its response (ADR-0030); use "storeadmin-bridge serve" for tasks',
};

export interface WorkerConfig {
  readonly app: AppConfig;
  readonly plan: PlanPreset;
  readonly masterKey: string | undefined;
  readonly masterKeyPrevious: string | undefined;
  /** Absent: telemetry is off. */
  readonly telemetry: TelemetrySettings | undefined;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
}

/** Variables may be JSON values in the configuration; settings are read as text. */
function text(env: WorkerEnv, name: string): string | undefined {
  const v = env[name];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')
    throw new WorkerConfigError(`${name} must be text.`);
  return String(v).trim() || undefined;
}

function oneOf<T extends string>(env: WorkerEnv, name: string, allowed: readonly T[], fallback: T): T {
  const v = text(env, name) ?? fallback;
  if (!(allowed as readonly string[]).includes(v))
    throw new WorkerConfigError(`${name} must be one of ${allowed.join(', ')}.`);
  return v as T;
}

function int(env: WorkerEnv, name: string, fallback: number, max: number): number {
  const v = text(env, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new WorkerConfigError(`${name} must be a number from 1 to ${max}.`);
  return n;
}

function publicUrl(value: string | undefined): string {
  if (value === undefined)
    throw new WorkerConfigError(
      'SAB_PUBLIC_URL is not set. Set it to the address clients use, for example https://bridge.example.com.',
    );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WorkerConfigError('SAB_PUBLIC_URL must be an absolute URL such as https://bridge.example.com.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new WorkerConfigError('SAB_PUBLIC_URL must start with https:// (or http:// for local testing).');
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '')
    throw new WorkerConfigError('SAB_PUBLIC_URL must not contain credentials, a query or a fragment.');
  if (url.pathname !== '/') throw new WorkerConfigError('SAB_PUBLIC_URL must be an address without a path.');
  return url.origin;
}

/**
 * The sign-in settings, from variables and secrets alike, and whether apps may use them; a half configured provider names
 * what is missing.
 */
function signInFrom(env: WorkerEnv, testMode: boolean): { identity: IdentityConfig; oauth: OAuthConfig } {
  const values: Record<string, string | undefined> = {};
  for (const name of [...IDENTITY_ENV_KEYS, ...OAUTH_ENV_KEYS]) values[name] = text(env, name);
  try {
    const identity = parseIdentityConfig(values, { testMode });
    return { identity, oauth: parseOAuthConfig(values, { signIn: identity.providers.length > 0 }) };
  } catch (error) {
    if (error instanceof IdentityConfigError) throw new WorkerConfigError(error.message);
    throw error;
  }
}

function telemetryFrom(env: WorkerEnv): TelemetrySettings | undefined {
  const values: Record<string, string | undefined> = {};
  for (const name of TELEMETRY_ENV_KEYS) values[name] = text(env, name);
  try {
    return parseTelemetrySettings(values);
  } catch (error) {
    if (error instanceof TelemetryConfigError) throw new WorkerConfigError(error.message);
    throw error;
  }
}

/** As `serve` reads them. The plan bounds how many store requests a write tool may declare. */
function writesFrom(env: WorkerEnv, plan: PlanPreset): Pick<AppConfig, 'writes'> {
  const on = oneOf(env, 'SAB_WRITES', ['true', 'false'], 'false') === 'true';
  const experimental = oneOf(env, 'SAB_WRITES_EXPERIMENTAL', ['true', 'false'], 'false') === 'true';
  const perGrant = int(env, 'SAB_WRITE_LIMIT', DEFAULT_WRITE_LIMIT, 1_000);
  const perServer = int(env, 'SAB_WRITE_LIMIT_SERVER', DEFAULT_WRITE_LIMIT_SERVER, 10_000);
  const priceChangePct = int(env, 'SAB_WRITE_PRICE_CHANGE_PCT', DEFAULT_PRICE_CHANGE_PCT, 50);
  if (experimental && !on) throw new WorkerConfigError('SAB_WRITES_EXPERIMENTAL=true needs SAB_WRITES=true.');
  return on
    ? { writes: { experimental, perGrant, perServer, priceChangePct, maxToolCost: plan.writeToolCost } }
    : {};
}

/** Reads and checks the settings. Throws `WorkerConfigError`. */
export function parseWorkerEnv(env: WorkerEnv): WorkerConfig {
  const names = Object.keys(env).filter((k) => k.startsWith('SAB_'));
  const misplaced = names.filter((k) => NOT_ON_WORKERS[k] !== undefined);
  if (misplaced.length > 0)
    throw new WorkerConfigError(
      `${misplaced.map((k) => `${k} is not a Worker setting: ${NOT_ON_WORKERS[k]}.`).join(' ')} Remove it.`,
    );
  const unknown = names.filter((k) => !(WORKER_ENV_KEYS as readonly string[]).includes(k));
  if (unknown.length > 0)
    throw new WorkerConfigError(
      `Unknown setting: ${unknown.join(', ')}. Valid for the Worker: ${WORKER_ENV_KEYS.join(', ')}.`,
    );

  const referring = names.filter((k) => {
    const v = env[k];
    return typeof v === 'string' && v.trim().startsWith(KEYCHAIN_PREFIX);
  });
  if (referring.length > 0)
    throw new WorkerConfigError(
      `${referring.join(', ')}: a Worker has no keychain. Give the value itself, as a secret of the Worker.`,
    );

  const allowedDomains = (text(env, 'SAB_ALLOWED_STORE_DOMAINS') ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d !== '');
  if (!allowedDomains.every(isAllowedDomain))
    throw new WorkerConfigError(
      'SAB_ALLOWED_STORE_DOMAINS must be a comma-separated list of domain names such as shop.example.com.',
    );
  const plan = PLANS[oneOf(env, 'SAB_PLAN', ['free', 'paid'], 'free')];
  const callBudget = int(env, 'SAB_CALL_BUDGET', plan.callBudget, plan.maxCallBudget);
  const testMode = oneOf(env, 'SAB_TEST_MODE', ['true', 'false'], 'false') === 'true';
  const app: AppConfig = {
    publicUrl: publicUrl(text(env, 'SAB_PUBLIC_URL')),
    testMode,
    ...(oneOf(env, 'SAB_CACHE', ['true', 'false'], 'false') === 'true' ? { cache: true } : {}),
    ...signInFrom(env, testMode),
    allowedDomains,
    allowPrivateAddresses: false,
    limits: { ...DEFAULT_LIMITS, maxResponseBytes: plan.responseBytes, callBudget },
    concurrency: int(env, 'SAB_CONCURRENCY', DEFAULT_CONCURRENCY, MAX_CONCURRENCY),
    maxRequestBytes: DEFAULT_MAX_REQUEST_BYTES,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    rateLimits: DEFAULT_RATE_LIMITS,
    auditRetentionDays: int(env, 'SAB_AUDIT_RETENTION_DAYS', 90, 3650),
    ...(plan.look === undefined ? {} : { look: plan.look }),
    ...writesFrom(env, plan),
  };
  return {
    app,
    plan,
    telemetry: telemetryFrom(env),
    masterKey: text(env, 'SAB_MASTER_KEY'),
    masterKeyPrevious: text(env, 'SAB_MASTER_KEY_PREVIOUS'),
    logLevel: oneOf(env, 'SAB_LOG_LEVEL', ['debug', 'info', 'warn', 'error'], 'info'),
  };
}
