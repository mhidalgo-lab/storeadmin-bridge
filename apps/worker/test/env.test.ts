// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { parseWorkerEnv, WorkerConfigError } from '../src/env.ts';
import { PLANS } from '../src/plans.ts';

const env = (over: Record<string, unknown> = {}) => ({
  SAB_PUBLIC_URL: 'https://bridge.example.com/',
  SAB_MASTER_KEY: 'v1:key',
  ...over,
});
const refused = (over: Record<string, unknown>): string => {
  try {
    parseWorkerEnv(env(over));
  } catch (error) {
    expect(error).toBeInstanceOf(WorkerConfigError);
    return (error as Error).message;
  }
  throw new Error('accepted');
};

describe('the settings of the Worker', () => {
  it('takes the Free plan by default, which does not read the list of endpoints', () => {
    const c = parseWorkerEnv(env());
    expect(c.plan.name).toBe('free');
    expect(c.app.publicUrl).toBe('https://bridge.example.com');
    expect(c.app.limits.callBudget).toBe(PLANS.free.callBudget);
    expect(c.app.limits.maxResponseBytes).toBe(1_048_576);
    expect(c.app.look).toEqual({ endpoints: false, maxResponseBytes: 1_048_576, besideCalls: false });
    expect(c.app.allowPrivateAddresses).toBe(false);
  });

  it('switches changes on only when told to, within what the plan can send', () => {
    expect(parseWorkerEnv(env()).app.writes).toBeUndefined();
    expect(parseWorkerEnv(env({ SAB_WRITES: true, SAB_WRITE_LIMIT: '3' })).app.writes).toEqual({
      experimental: false,
      perGrant: 3,
      perServer: 200,
      priceChangePct: 20,
      maxToolCost: PLANS.free.writeToolCost,
    });
    expect(refused({ SAB_WRITES_EXPERIMENTAL: 'true' })).toContain('needs SAB_WRITES=true');
    expect(refused({ SAB_WRITES: 'on' })).toContain('SAB_WRITES');
  });

  it('reads the other settings, as text', () => {
    const c = parseWorkerEnv(
      env({
        SAB_PLAN: 'paid',
        SAB_CALL_BUDGET: 50,
        SAB_CONCURRENCY: '5',
        SAB_AUDIT_RETENTION_DAYS: '7',
        SAB_ALLOWED_STORE_DOMAINS: 'Example.com, shop.example.org',
        SAB_LOG_LEVEL: 'debug',
      }),
    );
    expect(c.app.limits.callBudget).toBe(50);
    expect(c.app.concurrency).toBe(5);
    expect(c.app.auditRetentionDays).toBe(7);
    expect(c.app.allowedDomains).toEqual(['example.com', 'shop.example.org']);
    expect(c.app.look).toBeUndefined();
    expect(c.logLevel).toBe('debug');
  });

  it('lets a setting lower what the plan allows, never raise it', () => {
    expect(parseWorkerEnv(env({ SAB_CALL_BUDGET: '1' })).app.limits.callBudget).toBe(1);
    expect(refused({ SAB_CALL_BUDGET: String(PLANS.free.maxCallBudget + 1) })).toContain('SAB_CALL_BUDGET');
    expect(refused({ SAB_PLAN: 'paid', SAB_CALL_BUDGET: '101' })).toContain('from 1 to 100');
  });

  it('refuses the settings of a process with the reason, and unknown names', () => {
    for (const name of ['SAB_DATABASE', 'SAB_LISTEN', 'SAB_TRUSTED_PROXIES', 'SAB_ALLOW_PRIVATE_ADDRESSES'])
      expect(refused({ [name]: 'x' })).toContain(`${name} is not a Worker setting`);
    expect(refused({ SAB_URL: 'x' })).toContain('Unknown setting: SAB_URL');
  });

  it('refuses a bad value without repeating it', () => {
    for (const [name, value] of [
      ['SAB_PUBLIC_URL', 'ftp://secret.example.com'],
      ['SAB_PUBLIC_URL', 'https://user:secret@example.com'],
      ['SAB_PLAN', 'secret'],
      ['SAB_TEST_MODE', 'secret'],
      ['SAB_ALLOWED_STORE_DOMAINS', 'secret'],
    ] as const) {
      const message = refused({ [name]: value });
      expect(message).toContain(name);
      expect(message).not.toContain('secret');
    }
  });

  it('reads the sign-in settings from variables and secrets, and stops at half a provider', () => {
    expect(parseWorkerEnv(env()).app.identity?.providers).toEqual([]);
    const c = parseWorkerEnv(
      env({
        SAB_CF_ACCESS_TEAM: 'example-team',
        SAB_CF_ACCESS_AUD: 'a'.repeat(64),
        SAB_SESSION_MAX_HOURS: 8,
      }),
    );
    expect(c.app.identity?.providers.map((p) => p.kind)).toEqual(['cf-access']);
    expect(c.app.identity?.sessionMaxMs).toBe(8 * 3_600_000);
    const message = refused({ SAB_OIDC_CLIENT_SECRET: 'secret-value', SAB_OIDC_CLIENT_ID: 'id' });
    expect(message).toContain('SAB_OIDC_ISSUER');
    expect(message).not.toContain('secret-value');
  });

  it('lets apps connect only when told to, and only with a sign-in', () => {
    const access = { SAB_CF_ACCESS_TEAM: 'example-team', SAB_CF_ACCESS_AUD: 'a'.repeat(64) };
    expect(parseWorkerEnv(env(access)).app.oauth).toEqual({ enabled: false, clientHosts: [] });
    expect(
      parseWorkerEnv(env({ ...access, SAB_OAUTH: true, SAB_OAUTH_CLIENT_HOSTS: 'app.example' })).app.oauth,
    ).toEqual({ enabled: true, clientHosts: ['app.example'] });
    expect(refused({ SAB_OAUTH: 'true' })).toContain('SAB_OAUTH');
  });
});

it('refuses a reference to a keychain, without repeating it', () => {
  const message = refused({ SAB_MASTER_KEY: 'keychain:master-item' });
  expect(message).toContain('SAB_MASTER_KEY: a Worker has no keychain');
  expect(message).not.toContain('master-item');
});

describe('the query cache', () => {
  it('is off unless SAB_CACHE says so', () => {
    expect(parseWorkerEnv(env()).app.cache).toBeUndefined();
    expect(parseWorkerEnv(env({ SAB_CACHE: true })).app.cache).toBe(true);
    expect(refused({ SAB_CACHE: 'on' })).toContain('SAB_CACHE must be one of');
  });
});

describe('MCP Tasks', () => {
  it('are refused: a Worker may stop work soon after its response', () => {
    for (const value of ['true', 'false'])
      expect(refused({ SAB_TASKS: value })).toContain('MCP Tasks need a process that outlives the request');
  });
});
