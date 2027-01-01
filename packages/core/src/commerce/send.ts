// SPDX-License-Identifier: Apache-2.0
// One request to a configured store: the address is built here, redirects are reported, failures become our errors.
import { ErrorCode, SabError } from '../errors.ts';
import { discard, stoppedError, throwIfStopped } from '../http/read.ts';
import { type FetchLike, noRedirects } from '../outbound.ts';
import { USER_AGENT } from '../version.ts';
import type { Connection } from './connection.ts';

/** `/V1/...`, already percent-encoded. No dot segment, empty segment, query or encoded slash. */
const REST_PATH_RE =
  /^\/V\d+(?:\/(?!\.{1,2}(?:\/|$))(?:[A-Za-z0-9\-._~:@!$&'()*+,;=]|%(?!2[Ff]|5[Cc]|00)[0-9A-Fa-f]{2})+)+$/;

/** The address of a REST path on this store, and on no other. */
export function restUrl(connection: Connection, path: string, storeView?: string): string {
  const view = storeView ?? connection.storeView;
  const url =
    connection.platform === 'saas'
      ? connection.url + path
      : `${connection.url}/rest${view === undefined ? '' : `/${view}`}${path}`;
  // Parsing must not change it: then no part of the path can lead anywhere else.
  if (!REST_PATH_RE.test(path) || new URL(url).href !== url)
    throw new SabError(ErrorCode.InputInvalid, 'A value cannot be used in the address of a request.', {
      hint: 'Check the ids and codes in the arguments: they may not be empty or contain a slash.',
    });
  return url;
}

/** What goes with a REST request besides the sign-in: the Cloud Service takes the store view in a header. */
export function restHeaders(connection: Connection, storeView?: string): Record<string, string> {
  const { credential, platform } = connection;
  if (platform !== 'saas') return {};
  const view = storeView ?? connection.storeView;
  return {
    ...(view === undefined ? {} : { store: view }),
    ...(credential?.kind === 'ims'
      ? { 'x-api-key': credential.clientId, 'x-gw-ims-org-id': credential.orgId }
      : {}),
  };
}

export const graphqlUrl = (connection: Connection): string => `${connection.url}/graphql`;

/** A failure to send a request or to read its answer. */
export function transportError(cause: unknown, signal: AbortSignal | undefined): SabError {
  if (signal?.aborted) return stoppedError(signal);
  if ((cause as { name?: unknown } | null)?.name === 'TimeoutError')
    return new SabError(ErrorCode.UpstreamTimeout, 'The store did not answer in time.', {
      hint: 'Ask for less data, or try again later.',
      cause,
    });
  return new SabError(ErrorCode.UpstreamUnavailable, 'The store could not be reached.', {
    hint: 'Check the address of the connection, and that the store is up and reachable from this server.',
    cause,
  });
}

export interface SendOptions {
  readonly fetch: FetchLike;
  readonly timeoutMs: number;
  /** The host's time limit for the whole call. */
  readonly signal?: AbortSignal | undefined;
}

export async function send(url: string, init: RequestInit, options: SendOptions): Promise<Response> {
  throwIfStopped(options.signal);
  const timeout = AbortSignal.timeout(options.timeoutMs);
  let res: Response;
  try {
    res = await noRedirects(options.fetch)(url, {
      ...init,
      headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...(init.headers as object) },
      signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]),
    });
  } catch (cause) {
    throw transportError(cause, options.signal);
  }
  // A Workers or browser fetch may hide the status of a redirect behind this type.
  if ((res.status >= 300 && res.status < 400 && res.status !== 304) || res.type === 'opaqueredirect') {
    const location = res.headers.get('location');
    discard(res);
    throw new SabError(
      ErrorCode.UpstreamRejected,
      'The store answered with a redirect, which is not followed.',
      {
        hint: 'Set the address of the connection to the final one: often it needs "www." or another path.',
        ...(location === null ? {} : { details: { location: location.slice(0, 300) } }),
      },
    );
  }
  return res;
}
