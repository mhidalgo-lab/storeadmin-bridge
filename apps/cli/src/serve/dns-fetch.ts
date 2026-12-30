// SPDX-License-Identifier: Apache-2.0
// DNS check before every request to a store. An address is checked when saved and at start, but a name can point
// somewhere else afterwards (DNS rebinding). So the host is resolved first (all addresses, kept briefly) and the request
// refused when any is private. What is left: this lookup and the one of `fetch` are two, so a name that answers
// differently in between can slip through; a firewall that blocks private ranges from this host closes that.
import { lookup } from 'node:dns/promises';
import { ErrorCode, type FetchLike, type Logger, outboundFetch, SabError } from '@storeadmin-bridge/core';
import { isPrivateAddress } from '@storeadmin-bridge/http-app';

export const DNS_CACHE_MS = 60_000;
const MAX_CACHED_HOSTS = 512;

export type Resolver = (hostname: string) => Promise<string[]>;

export async function resolveAll(hostname: string): Promise<string[]> {
  return (await lookup(hostname, { all: true })).map((a) => a.address);
}

export interface DnsFetchOptions {
  readonly allowPrivateAddresses: boolean;
  /** Test mode against a loopback store: nothing leaves the machine. */
  readonly skip?: (hostname: string) => boolean;
  readonly resolve?: Resolver;
  readonly now?: () => number;
  readonly logger?: Logger;
  readonly inner?: FetchLike;
}

export function dnsCheckedFetch(options: DnsFetchOptions): FetchLike {
  const resolve = options.resolve ?? resolveAll;
  const now = options.now ?? Date.now;
  const inner = options.inner ?? outboundFetch;
  const cache = new Map<string, { until: number; allowed: boolean }>();

  const refuse = (cause?: unknown): never => {
    throw new SabError(
      ErrorCode.UpstreamRejected,
      'The request was refused: the store host does not resolve to a public address.',
      {
        hint: 'The host name resolves to a private address, or could not be resolved. Check the store address and the DNS of this server (SAB_ALLOW_PRIVATE_ADDRESSES allows private addresses).',
        ...(cause === undefined ? {} : { cause }),
      },
    );
  };

  return async (url, init) => {
    if (options.allowPrivateAddresses) return inner(url, init);
    let host: string;
    try {
      host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    } catch {
      return inner(url, init); // the URL checks of the caller refuse it
    }
    if (options.skip?.(host) === true) return inner(url, init);
    if (/^[\d.]+$/.test(host) || host.includes(':')) return inner(url, init); // a literal: judged by the URL policy
    const t = now();
    let entry = cache.get(host);
    if (entry === undefined || entry.until <= t) {
      let addresses: string[];
      try {
        addresses = await resolve(host);
      } catch (error) {
        options.logger?.warn('outbound host could not be resolved', { host });
        return refuse(error);
      }
      if (cache.size >= MAX_CACHED_HOSTS) cache.clear();
      entry = {
        until: t + DNS_CACHE_MS,
        allowed: addresses.length > 0 && !addresses.some((a) => isPrivateAddress(a)),
      };
      cache.set(host, entry);
    }
    if (!entry.allowed) {
      options.logger?.warn('outbound request refused: host resolves to a private address', { host });
      return refuse();
    }
    return inner(url, init);
  };
}
