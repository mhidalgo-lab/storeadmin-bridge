// SPDX-License-Identifier: Apache-2.0
// The throttle before anything else (ADR-0018): the Rate Limiting binding `EDGE_RATE_LIMIT`, which setup adds, by client address, so
// that a flood costs no database work. It is local to one location and permissive by design; the limits that count
// live in D1. When the binding itself fails, the request goes on.
import { clientBucket, rateLimited } from '@storeadmin-bridge/http-app';
import { OWN_ANSWER_HEADERS } from './headers.ts';

/** The part of the Rate Limiting binding the Worker uses. */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** The shorter of the two periods the binding allows. */
const RETRY_AFTER_SECONDS = 10;

/** A 429 when the address is over the limit; `undefined` to go on. */
export async function edgeThrottle(
  request: Request,
  env: Readonly<Record<string, unknown>>,
  log: (message: string) => void = (message) => console.warn(message),
): Promise<Response | undefined> {
  const binding = env['EDGE_RATE_LIMIT'] as RateLimitBinding | undefined;
  if (typeof binding?.limit !== 'function') return undefined;
  // IPv6 counts by its /64. Without an address nobody is throttled: everyone would share one key.
  const bucket = clientBucket(request.headers.get('cf-connecting-ip') ?? undefined);
  if (bucket === undefined) return undefined;
  try {
    if ((await binding.limit({ key: bucket })).success) return undefined;
  } catch {
    log(JSON.stringify({ level: 'warn', msg: 'edge rate limit binding failed; continuing without it' }));
    return undefined;
  }
  const res = rateLimited('Too many requests from this address.', 'address', RETRY_AFTER_SECONDS);
  for (const [name, value] of Object.entries(OWN_ANSWER_HEADERS)) res.headers.set(name, value);
  return res;
}
