// SPDX-License-Identifier: Apache-2.0
// Answers of the OAuth endpoints (ADR-0020): RFC 6749 error bodies in our own fixed words, CORS for the endpoints a
// client in a browser calls, and the address that leads back to a client.

export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'unsupported_grant_type'
  | 'invalid_target'
  | 'invalid_redirect_uri'
  | 'invalid_client_metadata'
  | 'temporarily_unavailable';

/** Nothing of a request or a stored value ever reaches a description. */
const DESCRIPTIONS: Readonly<Record<OAuthErrorCode, string>> = {
  invalid_request: 'The request is malformed or a parameter is missing, repeated or not acceptable.',
  invalid_client: 'Client authentication failed.',
  invalid_grant: 'The authorization code or refresh token is invalid, expired or already used.',
  unsupported_grant_type: 'Only the authorization_code and refresh_token grants are supported.',
  invalid_target: 'The resource is not the workspace the grant was issued for.',
  invalid_redirect_uri: 'A redirect URI is not acceptable.',
  invalid_client_metadata: 'The client metadata is not acceptable.',
  temporarily_unavailable: 'The server cannot take this request right now. Try again later.',
};

export interface OAuthErrorOptions {
  readonly status?: number;
  /** Basic authentication was attempted: RFC 6749 section 5.2 asks for 401 and a challenge. */
  readonly basic?: boolean;
  readonly retryAfterSeconds?: number;
  readonly description?: string;
}

export function oauthJson(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      pragma: 'no-cache',
      ...headers,
    },
  });
}

export function oauthError(error: OAuthErrorCode, options: OAuthErrorOptions = {}): Response {
  const status = options.status ?? (error === 'invalid_client' && options.basic === true ? 401 : 400);
  const headers: Record<string, string> = {};
  if (status === 401 && options.basic === true) headers['www-authenticate'] = 'Basic realm="oauth"';
  if (options.retryAfterSeconds !== undefined) headers['retry-after'] = String(options.retryAfterSeconds);
  return oauthJson(status, { error, error_description: options.description ?? DESCRIPTIONS[error] }, headers);
}

export const tooMany = (retryAfterSeconds: number): Response =>
  oauthError('temporarily_unavailable', {
    status: 429,
    retryAfterSeconds,
    description: 'Too many requests. Wait before trying again.',
  });

/** Paths that answer CORS without credentials and skip the Origin check. `/oauth/authorize` is not one. */
export function isCorsPath(path: string): boolean {
  return (
    path === '/.well-known/oauth-authorization-server' ||
    path === '/oauth/token' ||
    path === '/oauth/revoke' ||
    path === '/oauth/register' ||
    /^\/\.well-known\/oauth-protected-resource\/w\/[^/]+\/mcp$/.test(path)
  );
}

export function addCorsHeaders(headers: Headers): void {
  headers.set('access-control-allow-origin', '*');
  headers.set('access-control-expose-headers', 'retry-after, www-authenticate');
}

export function preflight(methods: string): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-methods': methods,
      'access-control-allow-headers': 'content-type, authorization',
      'access-control-max-age': '600',
    },
  });
}

export const isFormType = (header: string | undefined): boolean =>
  /^application\/x-www-form-urlencoded\s*(?:;|$)/i.test(header ?? '');
export const isJsonType = (header: string | undefined): boolean =>
  /^application\/json\s*(?:;|$)/i.test(header ?? '');

/** `redirectUri` with `params` added to its query, whatever it already holds and whatever its scheme. */
export function withQuery(redirectUri: string, params: Record<string, string | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, v);
  const hash = redirectUri.indexOf('#'); // registered ones have none; never a query after a fragment
  const base = hash < 0 ? redirectUri : redirectUri.slice(0, hash);
  return `${base}${base.includes('?') ? '&' : '?'}${q}`;
}
