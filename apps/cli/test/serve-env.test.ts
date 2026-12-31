// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../src/config.ts';
import { parseListen, parseServeEnv } from '../src/serve/env.ts';

const KEY = `v1:${'A'.repeat(43)}`;
const BASE = {
  SAB_DATABASE: '/var/lib/bridge.db',
  SAB_MASTER_KEY: KEY,
  SAB_PUBLIC_URL: 'https://bridge.example.com',
};

const fails = (env: Record<string, string>): string => {
  try {
    parseServeEnv(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as Error).message;
  }
  throw new Error('expected a ConfigError');
};

describe('serve environment', () => {
  it('reads the settings with their defaults', () => {
    const c = parseServeEnv(BASE);
    expect(c.listen).toEqual({ host: '127.0.0.1', port: 8787 });
    expect(c.app).toMatchObject({
      publicUrl: 'https://bridge.example.com',
      auditRetentionDays: 90,
      testMode: false,
      allowPrivateAddresses: false,
      allowedDomains: [],
      concurrency: 3,
      rateLimits: {
        perUserPerMinute: 300,
        perDevicePerMinute: 120,
        perAdminPerMinute: 120,
        authFailuresPerMinute: 30,
      },
    });
    expect(c.trustedProxies).toEqual([]);
  });

  it('reads every optional setting', () => {
    const c = parseServeEnv({
      ...BASE,
      SAB_LISTEN: '0.0.0.0:9000',
      SAB_MASTER_KEY_PREVIOUS: `v2:${'A'.repeat(43)}`,
      SAB_ALLOWED_STORE_DOMAINS: 'Shop.Example.com, other.example.org',
      SAB_ALLOW_PRIVATE_ADDRESSES: 'true',
      SAB_AUDIT_RETENTION_DAYS: '30',
      SAB_TRUSTED_PROXIES: '10.0.0.0/8',
      SAB_TEST_MODE: 'true',
      SAB_CALL_BUDGET: '5',
      SAB_CONCURRENCY: '2',
      SAB_LOG_LEVEL: 'debug',
    });
    expect(c.listen).toEqual({ host: '0.0.0.0', port: 9000 });
    expect(c.app.allowedDomains).toEqual(['shop.example.com', 'other.example.org']);
    expect(c.app.allowPrivateAddresses && c.app.testMode).toBe(true);
    expect(c.app.limits.callBudget).toBe(5);
    expect(c.app.concurrency).toBe(2);
    expect(c.trustedProxies).toHaveLength(1);
    expect(c.logLevel).toBe('debug');
  });

  it('refuses what is missing, wrong or unknown, naming the setting and never the value', () => {
    expect(fails({ SAB_PUBLIC_URL: BASE.SAB_PUBLIC_URL })).toMatch(/SAB_DATABASE is not set/);
    expect(fails({ SAB_DATABASE: 'x' })).toMatch(/SAB_PUBLIC_URL is not set/);
    for (const [name, value] of [
      ['SAB_PUBLIC_URL', 'ftp://private-value'],
      ['SAB_PUBLIC_URL', 'https://bridge.example.com/private-value'],
      ['SAB_LISTEN', 'private-value'],
      ['SAB_ALLOWED_STORE_DOMAINS', 'private-value/x'],
      ['SAB_TEST_MODE', 'private-value'],
      ['SAB_AUDIT_RETENTION_DAYS', '0'],
      ['SAB_TRUSTED_PROXIES', 'private-value'],
    ] as const) {
      const message = fails({ ...BASE, [name]: value });
      expect(message).toContain(name);
      expect(message).not.toContain('private-value');
    }
    // A store or a credential never comes from the environment of a team server.
    for (const name of ['SAB_URL', 'SAB_ACCESS_TOKEN', 'SAB_ADMIN_PASSWORD', 'SAB_DATABSE'])
      expect(fails({ ...BASE, [name]: 'private-value' })).toContain(`Unknown setting: ${name}`);
  });

  it('reads the sign-in settings, and none means no provider', () => {
    expect(parseServeEnv(BASE).app.identity).toMatchObject({ providers: [], allowDomains: [] });
    const c = parseServeEnv({
      ...BASE,
      SAB_GITHUB_CLIENT_ID: 'id',
      SAB_GITHUB_CLIENT_SECRET: 'private-value',
      SAB_LOGIN_ALLOW_DOMAINS: 'example.com',
      SAB_SESSION_IDLE_MINUTES: '15',
    });
    expect(c.app.identity).toMatchObject({ allowDomains: ['example.com'], sessionIdleMs: 900_000 });
    expect(c.app.identity?.providers.map((p) => p.kind)).toEqual(['github']);
    expect(JSON.stringify(c.app)).not.toContain('private-value');
  });

  it('stops at a half configured provider', () => {
    const message = fails({ ...BASE, SAB_GITHUB_CLIENT_SECRET: 'private-value' });
    expect(message).toContain('SAB_GITHUB_CLIENT_ID');
    expect(message).not.toContain('private-value');
  });

  it('lets apps connect only when told to, and only with a sign-in', () => {
    const provider = { ...BASE, SAB_GITHUB_CLIENT_ID: 'id', SAB_GITHUB_CLIENT_SECRET: 'private-value' };
    expect(parseServeEnv(provider).app.oauth).toEqual({ enabled: false, clientHosts: [] });
    expect(
      parseServeEnv({ ...provider, SAB_OAUTH: 'true', SAB_OAUTH_CLIENT_HOSTS: 'app.example, *.example.com' })
        .app.oauth,
    ).toEqual({ enabled: true, clientHosts: ['app.example', '*.example.com'] });
    expect(fails({ ...BASE, SAB_OAUTH: 'true' })).toContain('SAB_OAUTH');
    expect(fails({ ...provider, SAB_OAUTH: 'yes' })).toContain('SAB_OAUTH');
  });

  it('switches changes on only when told to, with their limits', () => {
    expect(parseServeEnv(BASE).app.writes).toBeUndefined();
    expect(parseServeEnv({ ...BASE, SAB_WRITES: 'true' }).app.writes).toEqual({
      experimental: false,
      perGrant: 20,
      perServer: 200,
      priceChangePct: 20,
    });
    expect(
      parseServeEnv({
        ...BASE,
        SAB_WRITES: 'true',
        SAB_WRITES_EXPERIMENTAL: 'true',
        SAB_WRITE_LIMIT: '3',
        SAB_WRITE_LIMIT_SERVER: '30',
        SAB_WRITE_PRICE_CHANGE_PCT: '5',
      }).app.writes,
    ).toEqual({ experimental: true, perGrant: 3, perServer: 30, priceChangePct: 5 });
    expect(fails({ ...BASE, SAB_WRITES: 'yes' })).toContain('SAB_WRITES');
    expect(fails({ ...BASE, SAB_WRITES_EXPERIMENTAL: 'true' })).toContain('needs SAB_WRITES=true');
    expect(fails({ ...BASE, SAB_WRITE_PRICE_CHANGE_PCT: '51' })).toContain('SAB_WRITE_PRICE_CHANGE_PCT');
  });

  it('reads every form of the listen address', () => {
    expect(parseListen('8080')).toEqual({ host: '127.0.0.1', port: 8080 });
    expect(parseListen(':8080')).toEqual({ host: '127.0.0.1', port: 8080 });
    expect(parseListen('[::]:8080')).toEqual({ host: '::', port: 8080 });
    expect(() => parseListen('host:70000')).toThrow(ConfigError);
  });
});
