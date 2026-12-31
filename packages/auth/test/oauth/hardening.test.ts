// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  IdentityConfigError,
  isCimdClientId,
  newOAuthSecret,
  OAUTH_ENV_KEYS,
  oauthSecretKind,
  parseOAuthConfig,
  sanitizeClientName,
  validateRedirectUri,
} from '../../src/index.ts';

describe('parseOAuthConfig', () => {
  const variable = (env: Record<string, string>, signIn = true): string | undefined => {
    try {
      parseOAuthConfig(env, { signIn });
    } catch (error) {
      expect(error).toBeInstanceOf(IdentityConfigError);
      return (error as IdentityConfigError).variable;
    }
    return undefined;
  };

  it('is off by default, with any host', () => {
    expect(parseOAuthConfig({}, { signIn: false })).toEqual({ enabled: false, clientHosts: [] });
    expect(parseOAuthConfig({ SAB_OAUTH: ' ' }, { signIn: true }).enabled).toBe(false);
    expect(OAUTH_ENV_KEYS).toEqual(['SAB_OAUTH', 'SAB_OAUTH_CLIENT_HOSTS']);
  });

  it('switches on with a sign-in provider and reads the hosts', () => {
    const env = { SAB_OAUTH: 'true', SAB_OAUTH_CLIENT_HOSTS: 'App.example.com, *.example.org' };
    expect(parseOAuthConfig(env, { signIn: true })).toEqual({
      enabled: true,
      clientHosts: ['app.example.com', '*.example.org'],
    });
  });

  it('names the variable it refuses', () => {
    expect(variable({ SAB_OAUTH: 'true' }, false)).toBe('SAB_OAUTH');
    for (const v of ['1', 'yes', 'TRUE']) expect(variable({ SAB_OAUTH: v })).toBe('SAB_OAUTH');
    for (const v of [
      '*',
      '*.com',
      'a.example.com:443',
      'https://a.example.com',
      'a.example.com.',
      '10.0.0.1',
    ])
      expect(variable({ SAB_OAUTH_CLIENT_HOSTS: v }), v).toBe('SAB_OAUTH_CLIENT_HOSTS');
  });
});

describe('hardening', () => {
  it('refuses client ids on names that only exist inside a network', () => {
    for (const host of ['a.localhost', 'printer.local', 'db.internal', 'x.localdomain', 'nas.home.arpa'])
      expect(isCimdClientId(`https://${host}/client.json`), host).toBe(false);
  });

  it('refuses an https redirect whose host is an address or not what a browser reads', () => {
    for (const uri of [
      'https://127.0.0.1/cb',
      'https://10.0.0.1/cb',
      'https://2130706433/cb',
      'https://0x7f.1/cb',
      'https://app.example.0x1/cb',
    ])
      expect(validateRedirectUri(uri).ok, uri).toBe(false);
  });

  it('refuses more handlers of the operating system', () => {
    for (const uri of ['itms-services://?x=1', 'ldap://host/x', 'mhtml:file', 'rdp://host', 'sftp://host/x'])
      expect(validateRedirectUri(uri).ok, uri).toBe(false);
  });

  it('leaves no invisible name', () => {
    expect(sanitizeClientName('\u3164\u115f')).toBeUndefined();
  });

  it('tells the kind of a secret by its whole prefix', () => {
    const access = newOAuthSecret('access');
    expect(access).toHaveLength(48);
    expect(oauthSecretKind(access)).toBe('access');
    expect(oauthSecretKind(`sabd_${access.slice(5)}`)).toBeUndefined();
  });
});
