// SPDX-License-Identifier: Apache-2.0
// `POST /oauth/token` and `POST /oauth/revoke` (RFC 6749, RFC 7009, RFC 8707; ADR-0020). Clients call them, not pages
// of ours: no cookie, CORS open, limited for each address and client.
import {
  type GracePair,
  hashToken,
  newOAuthSecret,
  OAUTH_ACCESS_TTL_MS,
  OAUTH_REFRESH_GRACE_MS,
  OAUTH_REFRESH_TTL_MS,
  OAUTH_SCOPE,
  openGrace,
  parseRevocationRequest,
  parseTokenRequest,
  resourceFor,
  sealGrace,
  verifyPkceS256,
} from '@storeadmin-bridge/auth';
import { newRequestId } from '@storeadmin-bridge/core';
import type { NewAuditRecord, OAuthTokenPair, TokenRecord } from '@storeadmin-bridge/storage';
import { appendAudit } from '../audit.ts';
import { readBody, tookTooLong } from '../http.ts';
import { authenticateClient } from './clients.ts';
import type { OAuthApp, OAuthContext, OAuthKit } from './context.ts';
import { isFormType, type OAuthErrorCode, oauthError, oauthJson, tooMany } from './http.ts';
import { issuedHere } from './issued.ts';
import {
  type Client,
  clientOf,
  OAUTH_LIMITS,
  overLimit,
  recordFailure,
  recordRefusal,
  WINDOWS,
} from './limits.ts';
import { OAuthAudit } from './settings.ts';

const MAX_FORM_BYTES = 8 * 1024;
const REFRESH_ROW_MS = 3_600_000;

/** One request to these endpoints. */
interface Visit extends Client {
  readonly c: OAuthContext;
  readonly requestId: string;
  readonly now: number;
  /** Sent by a page of another site. */
  readonly byPage: boolean;
}

interface Minted {
  readonly pair: OAuthTokenPair;
  readonly grace: GracePair;
}

async function mint(kit: OAuthKit, now: number): Promise<Minted> {
  const accessToken = newOAuthSecret('access', kit.deps.random);
  const refreshToken = newOAuthSecret('refresh', kit.deps.random);
  const accessExpiresAt = now + OAUTH_ACCESS_TTL_MS;
  const refreshExpiresAt = now + OAUTH_REFRESH_TTL_MS;
  return {
    pair: {
      accessHash: await hashToken(accessToken),
      accessExpiresAt,
      refreshHash: await hashToken(refreshToken),
      refreshExpiresAt,
    },
    grace: { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt },
  };
}

/** The storage ends a token with its device, so the answer says so too. */
function tokens(p: GracePair, device: TokenRecord, now: number): Response {
  const ends = Math.min(p.accessExpiresAt, device.expiresAt ?? p.accessExpiresAt);
  return oauthJson(200, {
    access_token: p.accessToken,
    token_type: 'Bearer',
    expires_in: Math.max(0, Math.floor((ends - now) / 1000)),
    refresh_token: p.refreshToken,
    scope: OAUTH_SCOPE,
  });
}

const authRow = (
  now: number,
  action: string,
  outcome: NewAuditRecord['outcome'],
  device: TokenRecord,
  requestId: string,
  errorCode?: string,
): NewAuditRecord => ({
  at: now,
  kind: 'auth',
  action,
  outcome,
  userId: device.userId,
  tokenId: device.id,
  targetId: device.id,
  ...(device.workspaceId === undefined ? {} : { workspaceId: device.workspaceId }),
  ...(errorCode === undefined ? {} : { errorCode }),
  requestId,
});

export function mountToken(app: OAuthApp, kit: OAuthKit): void {
  const { deps, services } = kit;
  const { storage, logger } = deps;

  const endpoint = (path: string, handle: (v: Visit, form: URLSearchParams) => Promise<Response>): void => {
    app.post(path, async (c) => {
      const requestId = newRequestId(deps.random);
      try {
        const from = clientOf(deps, c);
        // A web page can make the browser of a visitor send forms here. What it sends says nothing about the visitor, so
        // it is never a failed sign-in of their address, and has limits of its own. Nothing here can be guessed.
        const origin = c.req.header('origin');
        const byPage = origin !== undefined && origin !== kit.origin;
        const v: Visit = { c, requestId, now: deps.clock.now(), byPage, ...from };
        // As on every route: an address that guesses gets nothing.
        const blocked = await services.failures.blocked(v.address);
        if (blocked !== undefined) return tooMany(Number(blocked.headers.get('retry-after') ?? 60));
        if (v.bucket !== undefined) {
          const wait = await overLimit(
            deps,
            byPage ? 'oa-tok-addr-web' : 'oa-tok-addr',
            v.bucket,
            OAUTH_LIMITS.tokenPerAddressPerMinute,
            WINDOWS.minute,
            v.now,
          );
          if (wait !== undefined) {
            await recordRefusal(kit, 'rate_limited_address', v, requestId);
            return tooMany(wait);
          }
        }
        if (!isFormType(c.req.header('content-type')))
          return oauthError('invalid_request', {
            status: 415,
            description: 'Send application/x-www-form-urlencoded.',
          });
        const body = await readBody(c.req.raw, MAX_FORM_BYTES);
        // The client has its answer already: nothing may happen after it. A rotation would lose the new pair.
        if (c.get('signal').aborted) return tookTooLong();
        if ('problem' in body)
          return body.problem === 'size'
            ? oauthError('invalid_request', { status: 413, description: 'The body is too large.' })
            : oauthError('invalid_request');
        // The time again: a body that was held back must not be judged by when it began.
        return await handle({ ...v, now: deps.clock.now() }, new URLSearchParams(body.text));
      } catch (error) {
        logger.error('oauth request failed', {
          requestId,
          error: error instanceof Error ? error.name : 'unknown',
        });
        return oauthError('temporarily_unavailable', { status: 503, retryAfterSeconds: 5 });
      }
    });
  };

  const failure = (v: Visit, error: OAuthErrorCode): Promise<void> =>
    v.byPage ? recordRefusal(kit, error, v, v.requestId) : recordFailure(kit, error, v, v.requestId);
  /** A guess: counted against the address. */
  const guessed = async (v: Visit, error: OAuthErrorCode, basic = false): Promise<Response> => {
    await failure(v, error);
    return oauthError(error, { basic });
  };
  /** Something of ours that no longer works, or a mistake that guesses nothing. */
  const declined = async (v: Visit, error: OAuthErrorCode, basic = false): Promise<Response> => {
    await recordRefusal(kit, error, v, v.requestId);
    return oauthError(error, { basic });
  };

  /** A request without any credential guesses nothing, and any web page can make a browser send one. */
  const carries = (v: Visit, form: URLSearchParams): boolean =>
    v.c.req.header('authorization') !== undefined ||
    ['client_secret', 'code', 'refresh_token', 'token'].some((k) => form.has(k));

  /** The client of a request, within its limit; or the answer that ends it. */
  async function admit(
    v: Visit,
    auth: Parameters<typeof authenticateClient>[1],
    presented: string | undefined,
  ) {
    const basic = v.c.req.header('authorization') !== undefined;
    const check = await authenticateClient(kit, auth);
    if ('refused' in check) {
      const ours =
        check.refused === 'disabled' && presented !== undefined && (await issuedHere(storage, presented));
      return (ours ? declined : guessed)(v, 'invalid_client', basic);
    }
    const { client } = check;
    const wait = await overLimit(
      deps,
      v.byPage ? 'oa-tok-cli-web' : 'oa-tok-cli',
      // Without an address, by what was presented: a client id is public, and one count would lock out all its users.
      `${client.id}|${v.bucket ?? (presented === undefined ? '' : await hashToken(presented))}`,
      OAUTH_LIMITS.tokenPerClientPerMinute,
      WINDOWS.minute,
      v.now,
    );
    if (wait === undefined) return client;
    await recordRefusal(kit, 'rate_limited_client', v, v.requestId);
    return tooMany(wait);
  }

  /** One row for a device and hour: a client may rotate in a loop. The tokens are rotated, so this never fails. */
  async function recordRefresh(v: Visit, device: TokenRecord): Promise<void> {
    try {
      if (!(await storage.limits.hit(`rf:${device.id}`, 1, REFRESH_ROW_MS, v.now)).allowed) return;
      await appendAudit(storage, logger, authRow(v.now, OAuthAudit.refresh, 'ok', device, v.requestId));
    } catch (error) {
      logger.error('could not record a token refresh', { requestId: v.requestId, error });
    }
  }

  endpoint('/oauth/token', async (v, form) => {
    const header = v.c.req.header('authorization') ?? null;
    const parsed = parseTokenRequest(form, header);
    if (!parsed.ok) {
      const guess = parsed.error === 'invalid_grant' || parsed.error === 'invalid_client';
      return (guess && carries(v, form) ? guessed : declined)(v, parsed.error, header !== null);
    }
    const req = parsed.value;
    const presented = req.grantType === 'authorization_code' ? req.code : req.refreshToken;
    const client = await admit(v, req.client, presented);
    if (client instanceof Response) return client;
    const { now, requestId } = v;

    if (req.grantType === 'authorization_code') {
      const codeHash = await hashToken(req.code);
      const code = await storage.oauth.getCode(codeHash);
      if (code === undefined || code.clientRowId !== client.id) return guessed(v, 'invalid_grant');
      const device = await storage.tokens.get(code.deviceId);
      if (device === undefined) return declined(v, 'invalid_grant');
      const minted = await mint(kit, now);
      const replayed = () =>
        appendAudit(
          storage,
          logger,
          authRow(now, OAuthAudit.replay, 'refused', device, requestId, 'code_reuse'),
        );
      if (code.usedAt !== undefined) {
        // A code used twice ends the device it made (RFC 6749 section 4.1.2).
        const again = await storage.oauth.redeemCode(codeHash, client.id, minted.pair, now);
        if (again.outcome === 'reused') await replayed();
        return declined(v, 'invalid_grant');
      }
      if (now >= code.expiresAt || req.redirectUri !== code.redirectUri) return declined(v, 'invalid_grant');
      if (req.resource !== undefined && req.resource !== code.resource) return declined(v, 'invalid_target');
      if (!(await verifyPkceS256(req.codeVerifier, code.codeChallenge))) return guessed(v, 'invalid_grant');
      const done = await storage.oauth.redeemCode(codeHash, client.id, minted.pair, now, {
        audit: authRow(now, OAuthAudit.code, 'ok', device, requestId),
      });
      // Two exchanges of one code at once: the second one ended the device.
      if (done.outcome === 'reused') await replayed();
      if (done.outcome !== 'redeemed') return declined(v, 'invalid_grant');
      await storage.oauth.clients.touch(client.id, now);
      return tokens(minted.grace, device, now);
    }

    const oldHash = await hashToken(req.refreshToken);
    const old = await storage.oauth.getToken(oldHash);
    if (old === undefined || old.kind !== 'refresh' || old.clientRowId !== client.id)
      return guessed(v, 'invalid_grant');
    const device = await storage.tokens.get(old.deviceId);
    if (device === undefined || device.workspaceId === undefined) return declined(v, 'invalid_grant');
    if (req.resource !== undefined) {
      const workspace = await storage.workspaces.get(device.workspaceId);
      if (workspace === undefined || req.resource !== resourceFor(kit.origin, workspace.slug))
        return declined(v, 'invalid_target');
    }
    const minted = await mint(kit, now);
    const sealed = await sealGrace(deps.keyring, minted.grace, oldHash, now);
    const out = await storage.oauth.rotate(
      oldHash,
      client.id,
      minted.pair,
      { sealed, until: now + OAUTH_REFRESH_GRACE_MS },
      now,
      { replayAudit: authRow(now, OAuthAudit.replay, 'refused', device, requestId, 'refresh_reuse') },
    );
    if (out.outcome === 'rotated') {
      await storage.oauth.clients.touch(client.id, now);
      await recordRefresh(v, device);
      return tokens(minted.grace, device, now);
    }
    if (out.outcome === 'grace') {
      const pair = await openGrace(deps.keyring, out.graceSealed, oldHash, now);
      if (pair !== undefined) return tokens(pair, device, now);
    }
    return declined(v, 'invalid_grant');
  });

  endpoint('/oauth/revoke', async (v, form) => {
    const header = v.c.req.header('authorization') ?? null;
    const parsed = parseRevocationRequest(form, header);
    if (!parsed.ok) {
      const guess = parsed.error === 'invalid_client' && carries(v, form);
      return (guess ? guessed : declined)(v, parsed.error, header !== null);
    }
    const req = parsed.value;
    const client = await admit(v, req.client, req.token);
    if (client instanceof Response) return client;
    // RFC 7009: 200 whether or not the token was known, ours or already dead.
    const ok = (): Response => new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
    if (req.tokenKind === undefined) return ok();
    const hash = await hashToken(req.token);
    const token = await storage.oauth.getToken(hash);
    // Counted all the same: a public client id with an unknown token.
    if (token === undefined) await failure(v, 'invalid_grant');
    if (token === undefined || token.clientRowId !== client.id) return ok();
    const device = await storage.tokens.get(token.deviceId);
    if (device !== undefined)
      await storage.oauth.revokeByToken(hash, client.id, v.now, {
        audit: authRow(v.now, OAuthAudit.revoke, 'ok', device, v.requestId),
      });
    return ok();
  });
}
