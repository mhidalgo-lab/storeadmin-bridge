// SPDX-License-Identifier: Apache-2.0
// Client metadata (ADR-0020): the rules for a fetched Client ID Metadata Document and for an RFC 7591 registration
// request. Pure; neither fetches. Only the fields below are read; logos and every other URL are ignored.
import type { OAuthClientAuthMethod } from '@storeadmin-bridge/storage';
import { isCimdClientId } from './client-id.ts';
import { MAX_REDIRECT_URIS, validateRedirectUri } from './redirect-uri.ts';

export const MAX_CLIENT_NAME_LENGTH = 60;

/**
 * A client's display name: at most 60 characters, control characters turned into spaces, format and bidirectional
 * control characters (and private-use or lone surrogates) removed, white space collapsed. Undefined when nothing is left.
 */
export function sanitizeClientName(text?: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  const cleaned = text
    .slice(0, 1000)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/[\p{Cf}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = Array.from(cleaned).slice(0, MAX_CLIENT_NAME_LENGTH).join('').trim();
  return clipped === '' ? undefined : clipped;
}

export type ClientMetadataErrorCode =
  | 'invalid_document'
  | 'client_id_mismatch'
  | 'invalid_redirect_uris'
  | 'unsupported_auth_method'
  | 'unsupported_grant_types'
  | 'unsupported_response_types';

export interface ClientMetadata<M extends OAuthClientAuthMethod = OAuthClientAuthMethod> {
  readonly name?: string;
  readonly redirectUris: readonly string[];
  readonly authMethod: M;
}

export type ClientMetadataResult =
  | { readonly ok: true; readonly value: ClientMetadata<'none'> }
  | { readonly ok: false; readonly code: ClientMetadataErrorCode };

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/**
 * Whether a list names what this server does. The rest of it is for other servers and gives nothing here: the documents of
 * well-known clients name grants of their own.
 */
const names = (value: unknown, needed: string): boolean =>
  Array.isArray(value) &&
  value.length <= 20 &&
  value.every((v) => typeof v === 'string') &&
  value.includes(needed);

function redirectUris(value: unknown, testMode: boolean): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_REDIRECT_URIS) return undefined;
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== 'string' || !validateRedirectUri(v, { testMode }).ok) return undefined;
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

const GRANT = 'authorization_code';
const RESPONSE = 'code';

export function validateClientMetadataDocument(
  json: unknown,
  expectedClientId: string,
  options: { readonly testMode?: boolean } = {},
): ClientMetadataResult {
  const testMode = options.testMode === true;
  const doc = record(json);
  if (doc === null) return { ok: false, code: 'invalid_document' };
  if (!isCimdClientId(expectedClientId, { testMode })) return { ok: false, code: 'invalid_document' };
  if (doc['client_id'] !== expectedClientId) return { ok: false, code: 'client_id_mismatch' };
  // A document is public: it must not carry a shared secret (draft-ietf-oauth-client-id-metadata-document).
  if ('client_secret' in doc || 'client_secret_expires_at' in doc)
    return { ok: false, code: 'invalid_document' };
  const uris = redirectUris(doc['redirect_uris'], testMode);
  if (uris === undefined) return { ok: false, code: 'invalid_redirect_uris' };
  if (doc['token_endpoint_auth_method'] !== undefined && doc['token_endpoint_auth_method'] !== 'none') {
    return { ok: false, code: 'unsupported_auth_method' };
  }
  if (doc['grant_types'] !== undefined && !names(doc['grant_types'], GRANT)) {
    return { ok: false, code: 'unsupported_grant_types' };
  }
  if (doc['response_types'] !== undefined && !names(doc['response_types'], RESPONSE)) {
    return { ok: false, code: 'unsupported_response_types' };
  }
  const name = sanitizeClientName(doc['client_name']);
  return {
    ok: true,
    value: { ...(name === undefined ? {} : { name }), redirectUris: uris, authMethod: 'none' },
  };
}

export type RegistrationErrorCode = 'invalid_redirect_uri' | 'invalid_client_metadata';

export type RegistrationResult =
  | { readonly ok: true; readonly value: ClientMetadata }
  | { readonly ok: false; readonly code: RegistrationErrorCode };

const AUTH_METHODS: readonly OAuthClientAuthMethod[] = ['none', 'client_secret_basic', 'client_secret_post'];

/**
 * An RFC 7591 registration request (the subset of ADR-0020). An omitted `token_endpoint_auth_method` is the RFC's
 * default, `client_secret_basic`; clients that want no secret say `none`. Unknown members are ignored.
 */
export function validateRegistrationRequest(
  json: unknown,
  options: { readonly testMode?: boolean } = {},
): RegistrationResult {
  const testMode = options.testMode === true;
  const body = record(json);
  if (body === null) return { ok: false, code: 'invalid_client_metadata' };
  const uris = redirectUris(body['redirect_uris'], testMode);
  if (uris === undefined) return { ok: false, code: 'invalid_redirect_uri' };
  let authMethod: OAuthClientAuthMethod = 'client_secret_basic';
  if (body['token_endpoint_auth_method'] !== undefined) {
    const m = body['token_endpoint_auth_method'];
    if (typeof m !== 'string' || !AUTH_METHODS.includes(m as OAuthClientAuthMethod)) {
      return { ok: false, code: 'invalid_client_metadata' };
    }
    authMethod = m as OAuthClientAuthMethod;
  }
  if (body['grant_types'] !== undefined && !names(body['grant_types'], GRANT)) {
    return { ok: false, code: 'invalid_client_metadata' };
  }
  if (body['response_types'] !== undefined && !names(body['response_types'], RESPONSE)) {
    return { ok: false, code: 'invalid_client_metadata' };
  }
  if (body['client_name'] !== undefined && typeof body['client_name'] !== 'string') {
    return { ok: false, code: 'invalid_client_metadata' };
  }
  const name = sanitizeClientName(body['client_name']);
  return { ok: true, value: { ...(name === undefined ? {} : { name }), redirectUris: uris, authMethod } };
}
