// SPDX-License-Identifier: Apache-2.0
// Requests to a host that a stranger names: the documents of OAuth clients (ADR-0020). The address that was checked is the
// one that is connected to, so a name that changes in between (DNS rebinding) gains nothing. Private addresses are
// refused whatever SAB_ALLOW_PRIVATE_ADDRESSES says: that is for stores, which an owner chose.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import type { FetchLike } from '@storeadmin-bridge/core';
import { isPrivateAddress } from '@storeadmin-bridge/http-app';

export type LookupAll = (
  hostname: string,
  done: (error: Error | null, addresses: readonly LookupAddress[]) => void,
) => void;

export interface PublicFetchOptions {
  /** Test mode: a loopback host is called as it is, over http too. */
  readonly isAllowedLoopback?: (hostname: string) => boolean;
  readonly lookup?: LookupAll;
}

const lookupAll: LookupAll = (hostname, done) =>
  dnsLookup(hostname, { all: true }, (error, addresses) => done(error, addresses ?? []));

/** One GET. Redirects are answers like any other. */
export function publicFetch(options: PublicFetchOptions = {}): FetchLike {
  const resolve = options.lookup ?? lookupAll;
  return async (input, init) => {
    const url = new URL(String(input));
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const loopback = options.isAllowedLoopback?.(host) === true;
    const literal = /^[\d.]+$/.test(host) || host.includes(':');
    if (!loopback && (url.protocol !== 'https:' || (literal && isPrivateAddress(host))))
      throw new TypeError('the address is not a public https address');
    const checked: LookupFunction = (hostname, how, done) =>
      resolve(hostname, (error, addresses) => {
        const [first] = addresses;
        if (error !== null || first === undefined || addresses.some((a) => isPrivateAddress(a.address)))
          return done(error ?? new Error('the host does not resolve to a public address'), '', 4);
        if (how.all === true) return done(null, [...addresses]);
        return done(null, first.address, first.family);
      });
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const answer = await new Promise<IncomingMessage>((done, fail) => {
      const req = send(url, {
        method: 'GET',
        headers: Object.fromEntries(new Headers(init?.headers)),
        // A connection of its own: a pooled one was checked for another request.
        agent: false,
        ...(init?.signal ? { signal: init.signal } : {}),
        ...(loopback ? {} : { lookup: checked }),
      });
      req.on('response', done);
      req.on('error', fail);
      req.end();
    });
    const headers = new Headers();
    for (const [name, value] of Object.entries(answer.headers))
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    const status = answer.statusCode ?? 502;
    const empty = status === 204 || status === 205 || status === 304;
    if (empty) answer.resume();
    return new Response(empty ? null : (Readable.toWeb(answer) as ReadableStream<Uint8Array>), {
      status: status >= 200 && status <= 599 ? status : 502,
      headers,
    });
  };
}
