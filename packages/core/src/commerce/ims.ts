// SPDX-License-Identifier: Apache-2.0
// Sign-in at Adobe IMS for Adobe Commerce as a Cloud Service (ADR-0022). The third way out of this server (AGENTS.md
// rule 7): one fixed address that no setting changes. What Adobe answers to a refusal is never shown or logged.
import { ErrorCode, SabError } from '../errors.ts';
import { discard, readJsonPrefix, stoppedError, throwIfStopped } from '../http/read.ts';
import { noRedirects } from '../outbound.ts';
import { Secret } from '../secret.ts';
import { USER_AGENT } from '../version.ts';
import type { SignInResult } from './admin-login.ts';
import type { SendOptions } from './send.ts';

export const IMS_TOKEN_URL = 'https://ims-na1.adobelogin.com/ims/token/v3';
export const IMS_AUTHORIZE_URL = 'https://ims-na1.adobelogin.com/ims/authorize/v2';
/** Exactly those Adobe documents for Commerce. `offline_access` is not one of them, so there is no refresh token. */
export const IMS_SCOPES =
  'AdobeID,openid,email,profile,additional_info.roles,additional_info.projectedProductContext,commerce.accs';

/** Both go into headers of a request. */
export const IMS_CLIENT_ID_RE: RegExp = /^[A-Za-z0-9_-]{8,128}$/;
export const IMS_ORG_ID_RE: RegExp = /^[A-Za-z0-9]{8,64}@AdobeOrg$/;
/** A token names every product of its owner, so it can be long. */
export const MAX_IMS_TOKEN_CHARS = 16_384;
const TOKEN_RE = /^[\w.~+/=-]{16,16384}$/;
const MAX_ANSWER_BYTES = 65_536;
/** The longest a token is believed to last, whatever the answer says. */
const MAX_LIFE_S = 86_400;

export interface ImsClient {
  readonly clientId: string;
  readonly clientSecret: Secret;
}

export interface ImsOptions extends SendOptions {
  /** Epoch ms. */
  readonly now: number;
}

/** Fills in what a wrong value is, or undefined. Never repeats it. */
export function imsProblem(clientId: string, orgId: string): 'clientId' | 'orgId' | undefined {
  if (!IMS_CLIENT_ID_RE.test(clientId)) return 'clientId';
  return IMS_ORG_ID_RE.test(orgId) ? undefined : 'orgId';
}

/** A token for the application itself. One attempt per call. */
export const signInIms = (client: ImsClient, options: ImsOptions): Promise<SignInResult> =>
  ask(
    {
      grant_type: 'client_credentials',
      client_id: client.clientId,
      client_secret: client.clientSecret.reveal(),
      scope: IMS_SCOPES,
    },
    {},
    options,
  );

/** The token of a person who comes back from Adobe with a code. A code is good for one try. */
export const exchangeImsCode = (
  client: ImsClient,
  code: string,
  options: ImsOptions,
): Promise<SignInResult> =>
  ask(
    { grant_type: 'authorization_code', code },
    { authorization: `Basic ${btoa(`${client.clientId}:${client.clientSecret.reveal()}`)}` },
    options,
  );

/** Where a person signs in with their Adobe ID. */
export function imsAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const url = new URL(IMS_AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: IMS_SCOPES,
    state,
    response_type: 'code',
  }).toString();
  return url.href;
}

const fail = (code: ErrorCode, message: string, hint: string): SabError =>
  new SabError(code, message, { hint });

async function ask(
  form: Readonly<Record<string, string>>,
  headers: Readonly<Record<string, string>>,
  o: ImsOptions,
): Promise<SignInResult> {
  throwIfStopped(o.signal);
  const timeout = AbortSignal.timeout(o.timeoutMs);
  let res: Response;
  try {
    res = await noRedirects(o.fetch)(IMS_TOKEN_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': USER_AGENT,
        ...headers,
      },
      body: new URLSearchParams(form).toString(),
      signal: o.signal === undefined ? timeout : AbortSignal.any([o.signal, timeout]),
    });
  } catch {
    // Without the cause: it could hold the request.
    if (o.signal?.aborted) throw stoppedError(o.signal);
    throw timeout.aborted
      ? fail(ErrorCode.UpstreamTimeout, 'The sign-in of Adobe did not answer in time.', 'Try again later.')
      : fail(
          ErrorCode.UpstreamUnavailable,
          'The sign-in of Adobe could not be reached.',
          'Check that this server may reach ims-na1.adobelogin.com.',
        );
  }
  const { status } = res;
  if (status === 200) {
    const body = (await readJsonPrefix(res, MAX_ANSWER_BYTES)) as
      | { access_token?: unknown; expires_in?: unknown }
      | null
      | undefined;
    const token = body?.access_token;
    if (typeof token !== 'string' || !TOKEN_RE.test(token))
      throw fail(
        ErrorCode.UpstreamError,
        'The sign-in of Adobe answered with something unexpected.',
        'Try again later.',
      );
    // Anything but a sensible number: shorter than usual, and a refusal by the store ends it earlier.
    const life = Number(body?.expires_in);
    const seconds = Number.isFinite(life) && life > 0 ? Math.min(life, MAX_LIFE_S) : 3_600;
    return { kind: 'token', token: new Secret(token), until: Math.floor(o.now / 1000 + seconds) };
  }
  if (status === 400 || status === 401) {
    // Only the code of the error is read. A refusal is remembered, so nothing else may count as one.
    const { error } = ((await readJsonPrefix(res)) ?? {}) as { error?: unknown };
    if (status === 401 || error === 'invalid_client' || error === 'invalid_grant') return { kind: 'refused' };
    throw fail(
      ErrorCode.UpstreamRejected,
      'Adobe gives no token for this project.',
      'Check in the Adobe Developer Console that the project has the Commerce API and a product profile of this tenant.',
    );
  }
  discard(res);
  if (status === 403)
    throw fail(
      ErrorCode.UpstreamForbidden,
      'The sign-in of Adobe was blocked.',
      'Check that a proxy or firewall of your network lets this server reach ims-na1.adobelogin.com.',
    );
  if (status === 429)
    throw fail(
      ErrorCode.UpstreamRateLimited,
      'The sign-in of Adobe is limiting requests.',
      'Try again in a while.',
    );
  if (status >= 500)
    throw fail(
      ErrorCode.UpstreamUnavailable,
      `The sign-in of Adobe failed with status ${status}.`,
      'Try again later.',
    );
  throw fail(
    ErrorCode.UpstreamError,
    `The sign-in of Adobe answered with status ${status}.`,
    'Try again later.',
  );
}
