// SPDX-License-Identifier: Apache-2.0
// OAuth settings (ADR-0020), shared by `serve` and the Worker. Validation errors name the variable, never its value.
import { IdentityConfigError } from '../identity/errors.ts';
import { CLIENT_HOSTS_VARIABLE, parseClientHostPatterns } from './client-id.ts';

export const OAUTH_ENV_KEYS: readonly ['SAB_OAUTH', 'SAB_OAUTH_CLIENT_HOSTS'] = [
  'SAB_OAUTH',
  CLIENT_HOSTS_VARIABLE,
];

export interface OAuthConfig {
  readonly enabled: boolean;
  /** Hosts whose apps may ask (`*.domain` includes the domain). Empty: any public host. */
  readonly clientHosts: readonly string[];
}

/** `signIn`: whether a sign-in provider is configured. */
export function parseOAuthConfig(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly signIn: boolean },
): OAuthConfig {
  const value = env['SAB_OAUTH']?.trim() || 'false';
  if (value !== 'true' && value !== 'false')
    throw new IdentityConfigError('SAB_OAUTH', 'SAB_OAUTH must be true or false.');
  const enabled = value === 'true';
  if (enabled && !options.signIn)
    throw new IdentityConfigError('SAB_OAUTH', 'SAB_OAUTH is true but no sign-in provider is configured.');
  const clientHosts = Object.freeze(parseClientHostPatterns(env[CLIENT_HOSTS_VARIABLE]));
  return Object.freeze({ enabled, clientHosts });
}
