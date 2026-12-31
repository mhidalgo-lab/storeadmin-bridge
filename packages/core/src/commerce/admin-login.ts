// SPDX-License-Identifier: Apache-2.0
// Sign-in of an admin user (ADR-0004). One attempt per call: repeating a refused one locks the account.
import { ErrorCode, SabError } from '../errors.ts';
import { discard, readJsonPrefix } from '../http/read.ts';
import { Secret } from '../secret.ts';
import type { Connection } from './connection.ts';
import { type SendOptions, send } from './send.ts';

export type SignInResult =
  /** `until`: when it ends, in seconds since 1970, where the answer says so and the token does not. */
  | { readonly kind: 'token'; readonly token: Secret; readonly until?: number }
  /** Two-factor is on: the providers this user has set up, such as `google`. */
  | { readonly kind: 'code-needed'; readonly providers: readonly string[] }
  /** Wrong password, locked account, or wrong code: the store does not say which of the first two. */
  | { readonly kind: 'refused' }
  /** Refused before the password mattered: usually two-factor is on and this user has not set it up. */
  | { readonly kind: 'not-ready' };

const PLAIN = '/rest/V1/integration/admin/token';
const GOOGLE = '/rest/V1/tfa/provider/google/authenticate';

/** The expiry in a token (seconds since 1970), or undefined for older stores, whose tokens do not hold one. */
export function tokenExpiry(token: string): number | undefined {
  const payload = token.split('.')[1];
  if (payload === undefined) return undefined;
  try {
    const claims = JSON.parse(atob(payload.replaceAll('-', '+').replaceAll('_', '/'))) as { exp?: unknown };
    return typeof claims.exp === 'number' && Number.isFinite(claims.exp) ? claims.exp : undefined;
  } catch {
    return undefined;
  }
}

export async function signInAdmin(
  connection: Connection,
  login: { readonly username: string; readonly password: Secret; readonly code?: string },
  options: SendOptions,
): Promise<SignInResult> {
  const res = await send(
    connection.url + (login.code === undefined ? PLAIN : GOOGLE),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: login.username,
        password: login.password.reveal(),
        ...(login.code === undefined ? {} : { otp: login.code }),
      }),
    },
    options,
  );
  const status = res.status;
  if (status === 200) {
    const token = await readJsonPrefix(res);
    if (typeof token === 'string' && /^[\w.~+/=-]{16,4096}$/.test(token))
      return { kind: 'token', token: new Secret(token) };
    throw new SabError(ErrorCode.UpstreamError, 'The store answered the sign-in with something unexpected.', {
      hint: 'Check that the address of the connection is the storefront of a Magento store.',
    });
  }
  if (status === 401 && res.headers.get('www-authenticate') === null) {
    discard(res);
    return { kind: 'refused' };
  }
  if (status === 400) {
    const body = (await readJsonPrefix(res)) as { parameters?: { active_providers?: unknown } } | undefined;
    const active = body?.parameters?.active_providers;
    if (!Array.isArray(active)) return { kind: 'not-ready' };
    return {
      kind: 'code-needed',
      providers: active
        .filter((p): p is string => typeof p === 'string' && /^[\w-]{1,40}$/.test(p))
        .slice(0, 10),
    };
  }
  discard(res);
  throw statusError(status);
}

/** The error of a status that says nothing about the credential. */
export function statusError(status: number): SabError {
  const details = { status };
  const fail = (code: ErrorCode, message: string, hint: string) =>
    new SabError(code, message, { hint, details, localDetails: true });
  if (status === 401)
    return fail(
      ErrorCode.UpstreamAuth,
      'The website asks for its own password before the store is reached.',
      'Ask for this server to be let through that password: it uses the same header as the store sign-in.',
    );
  if (status === 403)
    return fail(
      ErrorCode.UpstreamForbidden,
      'The request was blocked before the store answered it.',
      'A firewall, an address filter or bot protection may be in front of the store: allow this server there.',
    );
  if (status === 429)
    return fail(ErrorCode.UpstreamRateLimited, 'The store is limiting requests.', 'Try again in a while.');
  if (status === 404)
    return fail(
      ErrorCode.UpstreamRejected,
      'The store does not have this address.',
      'Check the address of the connection, and that the module this needs is installed.',
    );
  if (status >= 500)
    return fail(
      ErrorCode.UpstreamUnavailable,
      `The store failed with status ${status}.`,
      'Try again later. If it repeats, the logs of the store say why.',
    );
  return fail(ErrorCode.UpstreamError, `The store answered with status ${status}.`, 'Try again later.');
}
