// SPDX-License-Identifier: Apache-2.0
// Limits of the OAuth endpoints (ADR-0020), in the shared limit store under keys that hold an HMAC and never an address.
// A refusal leaves at most one audit row a minute for each kind and address, with our own codes only.
import { limitKeyFor } from '@storeadmin-bridge/auth';
import type { AppDeps } from '../deps.ts';
import { retryAfterSeconds } from '../http.ts';
import { failureBucket } from '../security.ts';
import type { OAuthContext, OAuthKit } from './context.ts';
import { OAuthAudit } from './settings.ts';

const MINUTE = 60_000;

export const OAUTH_LIMITS = {
  /** Registrations for a client address in an hour. */
  registerPerHour: 10,
  /** Authorization requests for a client address and for a session in a minute. */
  authorizePerMinute: 60,
  /** Token and revocation requests for a client address in a minute. */
  tokenPerAddressPerMinute: 120,
  /** And for a client at an address: a public client id is public, so a counter of its own would lock out its users. */
  tokenPerClientPerMinute: 60,
  /** Client metadata documents fetched from a host in a minute. */
  fetchesPerHostPerMinute: 20,
  /** Client ids not stored yet that a session may have fetched in ten minutes. */
  newClientsPerSession: 10,
} as const;

export const WINDOWS = { minute: MINUTE, tenMinutes: 10 * MINUTE, hour: 60 * MINUTE } as const;

/** Counts one hit on `ns` and `value`. Undefined: within the limit; else the seconds to wait. */
export async function overLimit(
  deps: AppDeps,
  ns: string,
  value: string,
  limit: number,
  windowMs: number,
  now: number,
): Promise<number | undefined> {
  const hit = await deps.storage.limits.hit(await limitKeyFor(deps.keyring, ns, value), limit, windowMs, now);
  return hit.allowed ? undefined : retryAfterSeconds(hit.resetAt, now);
}

/** The same for a request that needs no account: it cannot use up what the host may write. */
export async function overOpenLimit(
  { deps, services }: OAuthKit,
  ns: string,
  value: string,
  limit: number,
  windowMs: number,
  exact?: boolean,
): Promise<number | undefined> {
  const hit = await services.failures.hit(await limitKeyFor(deps.keyring, ns, value), limit, windowMs, exact);
  return hit.allowed ? undefined : retryAfterSeconds(hit.resetAt, deps.clock.now());
}

export interface Client {
  /** As the host reports it: what failed sign-ins are counted by. */
  readonly address: string | undefined;
  /** The address for limits; undefined when there is none that tells clients apart. */
  readonly bucket: string | undefined;
}

export function clientOf(deps: AppDeps, c: OAuthContext): Client {
  const address = deps.clientAddress?.(c.req.raw, c.env);
  return { address, bucket: failureBucket(address) };
}

async function row(deps: AppDeps, errorCode: string, requestId: string): Promise<void> {
  await deps.storage.audit.append({
    at: deps.clock.now(),
    kind: 'auth',
    action: OAuthAudit.refused,
    outcome: 'refused',
    errorCode,
    requestId,
  });
}

/** A refusal that is no failed sign-in. Never changes the answer. */
export async function recordRefusal(
  { deps, services }: OAuthKit,
  errorCode: string,
  client: Client,
  requestId: string,
): Promise<void> {
  try {
    const key = await limitKeyFor(deps.keyring, `oref-${errorCode}`, client.bucket ?? 'none');
    if (await services.failures.once(key)) await row(deps, errorCode, requestId);
  } catch (error) {
    deps.logger.error('could not record an OAuth refusal', { requestId, error });
  }
}

/** A wrong code, verifier, refresh token or client secret: a failed sign-in of the address (ADR-0016). */
export async function recordFailure(
  { deps, services }: OAuthKit,
  errorCode: string,
  client: Client,
  requestId: string,
): Promise<void> {
  try {
    if (await services.failures.failed(client.address)) await row(deps, errorCode, requestId);
  } catch (error) {
    deps.logger.error('could not count an OAuth failure', { requestId, error });
  }
}
