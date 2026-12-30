// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  assuranceWarnings,
  IdentityConfigError,
  parseIdentityConfig,
  reauthFailure,
} from '../../src/index.ts';

const parse = (env: Record<string, string>, testMode = false) => parseIdentityConfig(env, { testMode });
const message = (env: Record<string, string>, testMode = false): string => {
  try {
    parse(env, testMode);
  } catch (e) {
    expect(e).toBeInstanceOf(IdentityConfigError);
    return `${(e as IdentityConfigError).variable}: ${(e as Error).message}`;
  }
  throw new Error('expected a configuration error');
};

describe('identity configuration', () => {
  it('has no providers and default sessions when nothing is set', () => {
    const c = parse({});
    expect(c.providers).toEqual([]);
    expect(c.allowDomains).toEqual([]);
    expect(c.sessionIdleMs).toBe(30 * 60_000);
    expect(c.sessionMaxMs).toBe(12 * 3_600_000);
  });

  it('reads every provider, the allow-list and the session limits', () => {
    const c = parse({
      SAB_GOOGLE_CLIENT_ID: 'g-id',
      SAB_GOOGLE_CLIENT_SECRET: 'g-secret',
      SAB_GOOGLE_HOSTED_DOMAIN: 'Example.COM',
      SAB_GITHUB_CLIENT_ID: 'gh-id',
      SAB_GITHUB_CLIENT_SECRET: 'gh-secret',
      SAB_OIDC_ISSUER: 'https://sso.example.com/realm',
      SAB_OIDC_CLIENT_ID: 'o-id',
      SAB_OIDC_CLIENT_SECRET: 'o-secret',
      SAB_OIDC_LABEL: 'Example SSO',
      SAB_OIDC_SCOPES: 'openid email',
      SAB_CF_ACCESS_TEAM: 'example-team.cloudflareaccess.com',
      SAB_CF_ACCESS_AUD: 'a'.repeat(64),
      SAB_LOGIN_ALLOW_DOMAINS: 'Example.com, @example.test',
      SAB_SESSION_IDLE_MINUTES: '15',
      SAB_SESSION_MAX_HOURS: '8',
    });
    expect(c.providers.map((p) => p.kind)).toEqual(['google', 'github', 'oidc', 'cf-access']);
    expect(c.providers[0]).toMatchObject({ hostedDomain: 'example.com' });
    expect(c.providers[2]).toMatchObject({ label: 'Example SSO', scopes: ['openid', 'email'] });
    expect(c.providers[3]).toMatchObject({ team: 'example-team' });
    expect(c.allowDomains).toEqual(['example.com', 'example.test']);
    expect(c.sessionIdleMs).toBe(15 * 60_000);
    expect(c.sessionMaxMs).toBe(8 * 3_600_000);
    expect(
      parse({
        SAB_OIDC_ISSUER: 'https://i.example.com',
        SAB_OIDC_CLIENT_ID: 'x',
        SAB_OIDC_CLIENT_SECRET: 'y',
      }).providers[0],
    ).toMatchObject({
      label: 'Single sign-on',
      scopes: ['openid', 'email', 'profile'],
    });
  });

  it('keeps client secrets in Secret, out of JSON and strings', () => {
    const c = parse({ SAB_GITHUB_CLIENT_ID: 'gh-id', SAB_GITHUB_CLIENT_SECRET: 'very-secret-value' });
    expect(JSON.stringify(c)).not.toContain('very-secret-value');
    expect(String(c.providers[0]?.kind === 'github' ? c.providers[0].clientSecret : '')).not.toContain(
      'very-secret-value',
    );
  });

  it.each([
    [{ SAB_GOOGLE_CLIENT_ID: 'x' }, 'SAB_GOOGLE_CLIENT_SECRET'],
    [{ SAB_GOOGLE_CLIENT_SECRET: 'x' }, 'SAB_GOOGLE_CLIENT_ID'],
    [{ SAB_GOOGLE_HOSTED_DOMAIN: 'example.com' }, 'SAB_GOOGLE_CLIENT_ID'],
    [{ SAB_GITHUB_CLIENT_ID: 'x' }, 'SAB_GITHUB_CLIENT_SECRET'],
    [{ SAB_GITHUB_CLIENT_SECRET: 'x' }, 'SAB_GITHUB_CLIENT_ID'],
    [{ SAB_OIDC_ISSUER: 'https://i.example.com' }, 'SAB_OIDC_CLIENT_ID'],
    [{ SAB_OIDC_CLIENT_ID: 'x', SAB_OIDC_CLIENT_SECRET: 'y' }, 'SAB_OIDC_ISSUER'],
    [{ SAB_OIDC_ISSUER: 'https://i.example.com', SAB_OIDC_CLIENT_ID: 'x' }, 'SAB_OIDC_CLIENT_SECRET'],
    [{ SAB_OIDC_LABEL: 'SSO' }, 'SAB_OIDC_ISSUER'],
    [{ SAB_CF_ACCESS_TEAM: 'example-team' }, 'SAB_CF_ACCESS_AUD'],
    [{ SAB_CF_ACCESS_AUD: 'a'.repeat(64) }, 'SAB_CF_ACCESS_TEAM'],
  ])('refuses a half-configured provider and names the variable %#', (env, variable) => {
    expect(message(env)).toMatch(new RegExp(`^${variable}:`));
  });

  it('refuses bad values with the variable named, never the value', () => {
    const cases: Array<[Record<string, string>, string]> = [
      [
        { SAB_GOOGLE_CLIENT_ID: 'x', SAB_GOOGLE_CLIENT_SECRET: 'y', SAB_GOOGLE_HOSTED_DOMAIN: 'zz qq vv' },
        'SAB_GOOGLE_HOSTED_DOMAIN',
      ],
      [
        { SAB_OIDC_ISSUER: 'http://sso.example.com', SAB_OIDC_CLIENT_ID: 'x', SAB_OIDC_CLIENT_SECRET: 'y' },
        'SAB_OIDC_ISSUER',
      ],
      [
        {
          SAB_OIDC_ISSUER: 'https://sso.example.com/?x=1',
          SAB_OIDC_CLIENT_ID: 'x',
          SAB_OIDC_CLIENT_SECRET: 'y',
        },
        'SAB_OIDC_ISSUER',
      ],
      [
        {
          SAB_OIDC_ISSUER: 'https://i.example.com',
          SAB_OIDC_CLIENT_ID: 'x',
          SAB_OIDC_CLIENT_SECRET: 'y',
          SAB_OIDC_SCOPES: 'email profile',
        },
        'SAB_OIDC_SCOPES',
      ],
      [{ SAB_CF_ACCESS_TEAM: 'Bad Team!', SAB_CF_ACCESS_AUD: 'a'.repeat(64) }, 'SAB_CF_ACCESS_TEAM'],
      [{ SAB_CF_ACCESS_TEAM: 'example-team', SAB_CF_ACCESS_AUD: 'short' }, 'SAB_CF_ACCESS_AUD'],
      [
        { SAB_GITHUB_CLIENT_ID: 'x', SAB_GITHUB_CLIENT_SECRET: 'y', SAB_LOGIN_ALLOW_DOMAINS: 'nodot' },
        'SAB_LOGIN_ALLOW_DOMAINS',
      ],
      [{ SAB_LOGIN_ALLOW_DOMAINS: 'example.com' }, 'SAB_LOGIN_ALLOW_DOMAINS'],
      [{ SAB_SESSION_IDLE_MINUTES: '4' }, 'SAB_SESSION_IDLE_MINUTES'],
      [{ SAB_SESSION_IDLE_MINUTES: '1441' }, 'SAB_SESSION_IDLE_MINUTES'],
      [{ SAB_SESSION_IDLE_MINUTES: '1.5' }, 'SAB_SESSION_IDLE_MINUTES'],
      [{ SAB_SESSION_MAX_HOURS: '0' }, 'SAB_SESSION_MAX_HOURS'],
      [{ SAB_SESSION_MAX_HOURS: '169' }, 'SAB_SESSION_MAX_HOURS'],
      [{ SAB_SESSION_IDLE_MINUTES: '600', SAB_SESSION_MAX_HOURS: '5' }, 'SAB_SESSION_IDLE_MINUTES'],
    ];
    for (const [env, variable] of cases) {
      const text = message(env);
      expect(text, JSON.stringify(env)).toMatch(new RegExp(`^${variable}:`));
      for (const value of Object.values(env)) if (value.length > 6) expect(text).not.toContain(value);
    }
  });

  it('allows a loopback http issuer only in test mode', () => {
    const env = {
      SAB_OIDC_ISSUER: 'http://127.0.0.1:9100',
      SAB_OIDC_CLIENT_ID: 'x',
      SAB_OIDC_CLIENT_SECRET: 'y',
    };
    expect(message(env)).toMatch(/^SAB_OIDC_ISSUER:/);
    expect(parse(env, true).providers).toHaveLength(1);
    expect(message({ ...env, SAB_OIDC_ISSUER: 'http://sso.example.com' }, true)).toMatch(/^SAB_OIDC_ISSUER:/);
  });
});

describe('assurance settings (ADR-0019)', () => {
  const github = { SAB_GITHUB_CLIENT_ID: 'id', SAB_GITHUB_CLIENT_SECRET: 'secret' };
  const oidc = {
    SAB_OIDC_ISSUER: 'https://id.example.com',
    SAB_OIDC_CLIENT_ID: 'id',
    SAB_OIDC_CLIENT_SECRET: 'secret',
  };
  it('are off by default', () => {
    expect(parse(github)).toMatchObject({ requireProvenReauth: false, requireAmr: [], requireAcr: [] });
  });

  it('reads comma-separated values', () => {
    const c = parse({ SAB_LOGIN_REQUIRE_AMR: 'mfa, hwk', SAB_LOGIN_REQUIRE_ACR: 'urn:a:b' });
    expect([c.requireAmr, c.requireAcr]).toEqual([['mfa', 'hwk'], ['urn:a:b']]);
  });

  it.each([
    ['SAB_REAUTH_REQUIRE_PROOF', 'yes'],
    ['SAB_LOGIN_REQUIRE_AMR', ','],
    ['SAB_LOGIN_REQUIRE_ACR', 'two words'],
  ])('refuses %s=%s rather than reading it as off', (name, value) => {
    expect(() => parse({ [name]: value })).toThrow(name);
  });

  it('warns when no enabled provider can satisfy them', () => {
    const proof = { SAB_REAUTH_REQUIRE_PROOF: 'true' };
    expect(assuranceWarnings(parse({ ...github, ...proof }))[0]).toContain('no enabled provider can prove');
    expect(assuranceWarnings(parse({ ...github, ...oidc, ...proof }))).toEqual([]);
    expect(assuranceWarnings(parse(github))).toEqual([]);
    expect(assuranceWarnings(parse({ ...github, SAB_LOGIN_REQUIRE_AMR: 'mfa' }))[0]).toContain('GitHub');
    const google = { SAB_GOOGLE_CLIENT_ID: 'id', SAB_GOOGLE_CLIENT_SECRET: 'secret' };
    expect(assuranceWarnings(parse({ ...google, ...proof }))[0]).toContain('only Google');
    expect(assuranceWarnings(parse(proof))).toEqual([]);
  });
});

describe('what counts as a re-authentication', () => {
  const NOW = 1_800_000_000_000;
  it.each<[Parameters<typeof reauthFailure>[0]['provider'], number | undefined, boolean, string | undefined]>(
    [
      ['oidc', NOW - 300_000, false, undefined],
      ['oidc', NOW - 300_001, false, 'stale'],
      ['oidc', NOW + 60_001, false, 'stale'],
      ['oidc', undefined, false, 'missing_auth_time'],
      ['cf-access', undefined, false, 'missing_auth_time'],
      ['cf-access', NOW - 3_600_000, false, 'stale'],
      ['google', undefined, false, undefined],
      ['google', undefined, true, 'missing_auth_time'],
      ['google', NOW - 3_600_000, false, 'stale'],
      ['github', undefined, false, undefined],
      ['github', undefined, true, 'missing_auth_time'],
    ],
  )('%s, signed in at %s, proof %s', (provider, authenticatedAt, proof, expected) => {
    const who = { provider, ...(authenticatedAt === undefined ? {} : { authenticatedAt }) };
    expect(reauthFailure(who, proof, NOW)).toBe(expected);
  });
});
