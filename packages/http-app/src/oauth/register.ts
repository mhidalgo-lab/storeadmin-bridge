// SPDX-License-Identifier: Apache-2.0
// `POST /oauth/register` (RFC 7591, ADR-0020), only while an owner has switched it on. A full registry answers 503 and
// writes nothing: RFC 7591 has no error for it.
import {
  hashToken,
  MAX_DCR_CLIENTS,
  newDcrClientId,
  newOAuthSecret,
  validateRegistrationRequest,
} from '@storeadmin-bridge/auth';
import { newRequestId } from '@storeadmin-bridge/core';
import { type OAuthClientRecord, StorageError } from '@storeadmin-bridge/storage';
import { readBody, tookTooLong } from '../http.ts';
import type { OAuthApp, OAuthKit } from './context.ts';
import { isJsonType, oauthError, oauthJson, tooMany } from './http.ts';
import { clientOf, OAUTH_LIMITS, overOpenLimit, recordRefusal, WINDOWS } from './limits.ts';
import { OAuthAudit, selfRegistrationOn } from './settings.ts';

const MAX_BODY_BYTES = 16 * 1024;

export function mountRegister(app: OAuthApp, kit: OAuthKit): void {
  const { deps } = kit;
  app.post('/oauth/register', async (c) => {
    if (!(await selfRegistrationOn(deps.storage))) return c.notFound();
    const requestId = newRequestId(deps.random);
    const now = deps.clock.now();
    try {
      const client = clientOf(deps, c);
      // Without a usable address all callers share one count, so that registration cannot be flooded.
      const wait = await overOpenLimit(
        kit,
        'oa-reg',
        client.bucket ?? 'none',
        OAUTH_LIMITS.registerPerHour,
        WINDOWS.hour,
        true,
      );
      if (wait !== undefined) {
        await recordRefusal(kit, 'rate_limited_register', client, requestId);
        return tooMany(wait);
      }
      if (!isJsonType(c.req.header('content-type')))
        return oauthError('invalid_client_metadata', { status: 415, description: 'Send application/json.' });
      const body = await readBody(c.req.raw, MAX_BODY_BYTES);
      if (c.get('signal').aborted) return tookTooLong();
      if ('problem' in body)
        return body.problem === 'size'
          ? oauthError('invalid_client_metadata', { status: 413, description: 'The body is too large.' })
          : oauthError('invalid_client_metadata');
      let json: unknown;
      try {
        json = JSON.parse(body.text);
      } catch {
        return oauthError('invalid_client_metadata');
      }
      const checked = validateRegistrationRequest(json, { testMode: deps.config.testMode });
      if (!checked.ok) return oauthError(checked.code);
      const meta = checked.value;
      const secret = meta.authMethod === 'none' ? undefined : newOAuthSecret('client_secret', deps.random);
      let row: OAuthClientRecord;
      try {
        row = await deps.storage.oauth.clients.registerDcr(
          {
            clientId: newDcrClientId(deps.random),
            ...(meta.name === undefined ? {} : { name: meta.name }),
            redirectUris: meta.redirectUris,
            authMethod: meta.authMethod,
            ...(secret === undefined ? {} : { secretHash: await hashToken(secret) }),
          },
          now,
          {
            maxClients: MAX_DCR_CLIENTS,
            audit: { at: now, kind: 'auth', action: OAuthAudit.register, outcome: 'ok', requestId },
          },
        );
      } catch (error) {
        if (!(error instanceof StorageError) || error.code !== 'conflict') throw error;
        await recordRefusal(kit, 'registry_full', client, requestId);
        return oauthError('temporarily_unavailable', {
          status: 503,
          retryAfterSeconds: 3600,
          description: 'This server is not taking new app registrations right now.',
        });
      }
      return oauthJson(201, {
        client_id: row.clientId,
        client_id_issued_at: Math.floor(row.createdAt / 1000),
        ...(secret === undefined ? {} : { client_secret: secret, client_secret_expires_at: 0 }),
        redirect_uris: row.redirectUris,
        ...(row.name === undefined ? {} : { client_name: row.name }),
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: row.authMethod,
      });
    } catch (error) {
      deps.logger.error('oauth registration failed', {
        requestId,
        error: error instanceof Error ? error.name : 'unknown',
      });
      return oauthError('temporarily_unavailable', { status: 503, retryAfterSeconds: 5 });
    }
  });
}
