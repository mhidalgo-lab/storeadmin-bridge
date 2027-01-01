// SPDX-License-Identifier: Apache-2.0
// Column lists and row mappers. A row maps to a record; null columns become absent fields.

import { type GrantQuotaSettings, parseQuotas, type QuotaSettings } from './quotas.ts';
import type {
  AccessRow,
  AuditRecord,
  CredentialRecord,
  CredentialValidation,
  ExtensionVersionRecord,
  GrantRecord,
  IdentityRecord,
  OAuthClientRecord,
  OAuthCodeRecord,
  OAuthTokenRecord,
  PendingWriteRecord,
  PersonalCredentialRecord,
  SealedSecret,
  SessionRecord,
  SqlRow,
  SqlValue,
  StoreRecord,
  TokenRecord,
  UserRecord,
  WorkspaceExtensionRecord,
  WorkspaceRecord,
} from './types.ts';

export const USER_COLS = ['id', 'name', 'email', 'role', 'created_at', 'disabled_at'] as const;
export const STORE_COLS = ['id', 'name', 'url', 'created_at'] as const;
export const CREDENTIAL_COLS = [
  'id',
  'store_id',
  'name',
  'auth_kind',
  'username',
  'sealed',
  'hint',
  'revision',
  'validation',
  'created_at',
] as const;
export const WORKSPACE_COLS = [
  'id',
  'slug',
  'name',
  'store_id',
  'mode',
  'credential_id',
  'store_view',
  'packs',
  'customer_data',
  'created_at',
  'writes',
  'writes_experimental',
  'write_approval',
  'quotas',
  'store_admin_url',
] as const;
export const IDENTITY_COLS = [
  'id',
  'user_id',
  'provider',
  'subject',
  'email',
  'created_at',
  'last_sign_in_at',
] as const;
export const SESSION_COLS = [
  'id',
  'user_id',
  'identity_id',
  'provider',
  'secret_hash',
  'created_at',
  'authenticated_at',
  'last_seen_at',
  'expires_at',
] as const;
export const PERSONAL_COLS = [
  'id',
  'workspace_id',
  'user_id',
  'store_id',
  'auth_kind',
  'username',
  'sealed',
  'hint',
  'revision',
  'validation',
  'expires_at',
  'created_at',
  'updated_at',
] as const;
/** Without the extensions, which live in their own table (`grantSelect`). */
export const GRANT_COLS = [
  'id',
  'workspace_id',
  'user_id',
  'packs',
  'customer_data',
  'websites',
  'store_views',
  'created_at',
  'writes',
  'quotas',
] as const;
export const TOKEN_COLS = [
  'id',
  'kind',
  'user_id',
  'workspace_id',
  'name',
  'hash',
  'issued_by',
  'customer_data',
  'oauth_client_id',
  'created_at',
  'expires_at',
  'revoked_at',
  'last_used_at',
  'writes',
] as const;
export const PENDING_WRITE_COLS = [
  'id',
  'user_id',
  'token_id',
  'workspace_id',
  'grant_id',
  'tool',
  'pack',
  'extension_id',
  'extension_digest',
  'experimental',
  'connection',
  'operation',
  'fingerprint',
  'summary',
  'changes_json',
  'confirmations_json',
  'notes_json',
  'targets_json',
  'status',
  'created_at',
  'expires_at',
  'approved_via',
  'outcome',
  'error_code',
  'ended_at',
] as const;
export const OAUTH_CLIENT_COLS = [
  'id',
  'client_id',
  'kind',
  'name',
  'redirect_uris',
  'auth_method',
  'secret_hash',
  'fetched_at',
  'stale_at',
  'created_at',
  'last_used_at',
  'disabled_at',
] as const;
export const OAUTH_CODE_COLS = [
  'hash',
  'device_id',
  'client_row_id',
  'redirect_uri',
  'resource',
  'code_challenge',
  'expires_at',
  'used_at',
] as const;
export const OAUTH_TOKEN_COLS = [
  'hash',
  'kind',
  'device_id',
  'client_row_id',
  'created_at',
  'expires_at',
  'rotated_at',
  'grace_sealed',
  'grace_until',
] as const;
export const VERSION_INFO_COLS = [
  'digest',
  'extension_id',
  'version',
  'title',
  'installed_at',
  'installed_by',
  'kind',
] as const;
export const VERSION_COLS: readonly string[] = [...VERSION_INFO_COLS, 'manifest'];
export const AUDIT_COLS = [
  'seq',
  'at',
  'kind',
  'action',
  'outcome',
  'user_id',
  'token_id',
  'workspace_id',
  'target_id',
  'extension_id',
  'extension_version',
  'extension_digest',
  'previous_digest',
  'arg_names',
  'error_code',
  'upstream_requests',
  'duration_ms',
  'request_id',
] as const;

/** `SELECT` list for `cols` of `alias`, each renamed `<prefix><col>`. */
export function selectCols(cols: readonly string[], alias = '', prefix = ''): string {
  return cols.map((c) => `${alias ? `${alias}.` : ''}${c} AS ${prefix}${c}`).join(', ');
}

/** The `SELECT` list of a grant from the table or alias `alias`, extensions included. */
export function grantSelect(alias = 'grants', prefix = ''): string {
  return `${selectCols(GRANT_COLS, alias, prefix)}, (SELECT json_group_array(extension_id) FROM grant_extensions WHERE grant_id = ${alias}.id) AS ${prefix}extensions`;
}

type R = SqlRow;

function str(r: R, k: string): string {
  const v = r[k];
  if (typeof v !== 'string') throw new Error(`storage row: ${k} is not text`);
  return v;
}
function int(r: R, k: string): number {
  const v = r[k];
  if (typeof v !== 'number') throw new Error(`storage row: ${k} is not a number`);
  return v;
}
function optStr(r: R, k: string): string | undefined {
  const v = r[k];
  return v === null || v === undefined ? undefined : String(v);
}
function optInt(r: R, k: string): number | undefined {
  const v = r[k];
  return v === null || v === undefined ? undefined : Number(v);
}
const bool = (r: R, k: string): boolean => int(r, k) === 1;
const list = (r: R, k: string): string[] => JSON.parse(str(r, k)) as string[];

/** Drops keys whose value is undefined (exactOptionalPropertyTypes). */
function compact<T extends object>(o: { [K in keyof T]: T[K] | undefined }): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}

/** The sub-row of columns starting with `prefix`, prefix removed. */
function subRow(row: R, prefix: string): R {
  const out: Record<string, SqlValue> = {};
  for (const [k, v] of Object.entries(row)) if (k.startsWith(prefix)) out[k.slice(prefix.length)] = v;
  return out;
}

export function mapUser(r: R): UserRecord {
  return compact<UserRecord>({
    id: str(r, 'id'),
    name: str(r, 'name'),
    email: str(r, 'email'),
    role: str(r, 'role') as UserRecord['role'],
    createdAt: int(r, 'created_at'),
    disabledAt: optInt(r, 'disabled_at'),
  });
}

export function mapStore(r: R): StoreRecord {
  return {
    id: str(r, 'id'),
    name: str(r, 'name'),
    url: str(r, 'url'),
    createdAt: int(r, 'created_at'),
  };
}

export function mapCredential(r: R): CredentialRecord {
  const validation = optStr(r, 'validation');
  return compact<CredentialRecord>({
    id: str(r, 'id'),
    storeId: str(r, 'store_id'),
    name: str(r, 'name'),
    authKind: str(r, 'auth_kind') as CredentialRecord['authKind'],
    username: optStr(r, 'username'),
    sealed: JSON.parse(str(r, 'sealed')) as SealedSecret,
    hint: str(r, 'hint'),
    revision: int(r, 'revision'),
    validation: validation === undefined ? undefined : (JSON.parse(validation) as CredentialValidation),
    createdAt: int(r, 'created_at'),
  });
}

export function mapWorkspace(r: R): WorkspaceRecord {
  const quotas = optStr(r, 'quotas');
  return compact<WorkspaceRecord>({
    id: str(r, 'id'),
    slug: str(r, 'slug'),
    name: str(r, 'name'),
    storeId: str(r, 'store_id'),
    mode: str(r, 'mode') as WorkspaceRecord['mode'],
    credentialId: optStr(r, 'credential_id'),
    storeView: optStr(r, 'store_view'),
    packs: list(r, 'packs'),
    customerData: bool(r, 'customer_data'),
    writes: bool(r, 'writes'),
    writesExperimental: bool(r, 'writes_experimental'),
    writeApproval: str(r, 'write_approval') as WorkspaceRecord['writeApproval'],
    quotas: quotas === undefined ? undefined : parseQuotas<QuotaSettings>(quotas, false),
    storeAdminUrl: optStr(r, 'store_admin_url'),
    createdAt: int(r, 'created_at'),
  });
}

export function mapIdentity(r: R): IdentityRecord {
  return compact<IdentityRecord>({
    id: str(r, 'id'),
    userId: str(r, 'user_id'),
    provider: str(r, 'provider') as IdentityRecord['provider'],
    subject: str(r, 'subject'),
    email: str(r, 'email'),
    createdAt: int(r, 'created_at'),
    lastSignInAt: optInt(r, 'last_sign_in_at'),
  });
}

export function mapSession(r: R): SessionRecord {
  return {
    id: str(r, 'id'),
    userId: str(r, 'user_id'),
    identityId: str(r, 'identity_id'),
    provider: str(r, 'provider') as SessionRecord['provider'],
    secretHash: str(r, 'secret_hash'),
    createdAt: int(r, 'created_at'),
    authenticatedAt: int(r, 'authenticated_at'),
    lastSeenAt: int(r, 'last_seen_at'),
    expiresAt: int(r, 'expires_at'),
  };
}

export function mapPersonal(r: R): PersonalCredentialRecord {
  const validation = optStr(r, 'validation');
  return compact<PersonalCredentialRecord>({
    id: str(r, 'id'),
    workspaceId: str(r, 'workspace_id'),
    userId: str(r, 'user_id'),
    storeId: str(r, 'store_id'),
    authKind: str(r, 'auth_kind') as PersonalCredentialRecord['authKind'],
    username: optStr(r, 'username'),
    sealed: JSON.parse(str(r, 'sealed')) as SealedSecret,
    hint: str(r, 'hint'),
    revision: int(r, 'revision'),
    validation: validation === undefined ? undefined : (JSON.parse(validation) as CredentialValidation),
    expiresAt: optInt(r, 'expires_at'),
    createdAt: int(r, 'created_at'),
    updatedAt: int(r, 'updated_at'),
  });
}

export function mapGrant(r: R): GrantRecord {
  const websites = optStr(r, 'websites');
  const quotas = optStr(r, 'quotas');
  return compact<GrantRecord>({
    id: str(r, 'id'),
    workspaceId: str(r, 'workspace_id'),
    userId: str(r, 'user_id'),
    packs: list(r, 'packs'),
    extensions: list(r, 'extensions').sort(),
    customerData: bool(r, 'customer_data'),
    writes: bool(r, 'writes'),
    storeLimit:
      websites === undefined
        ? undefined
        : { websites: JSON.parse(websites) as string[], storeViews: list(r, 'store_views') },
    quotas: quotas === undefined ? undefined : parseQuotas<GrantQuotaSettings>(quotas, true),
    createdAt: int(r, 'created_at'),
  });
}

export function mapToken(r: R): TokenRecord {
  return compact<TokenRecord>({
    id: str(r, 'id'),
    kind: str(r, 'kind') as TokenRecord['kind'],
    userId: str(r, 'user_id'),
    workspaceId: optStr(r, 'workspace_id'),
    name: str(r, 'name'),
    hash: str(r, 'hash'),
    issuedBy: optStr(r, 'issued_by'),
    customerData: int(r, 'customer_data') === 1 ? true : undefined,
    writes: int(r, 'writes') === 1 ? true : undefined,
    oauthClientId: optStr(r, 'oauth_client_id'),
    createdAt: int(r, 'created_at'),
    expiresAt: optInt(r, 'expires_at'),
    revokedAt: optInt(r, 'revoked_at'),
    lastUsedAt: optInt(r, 'last_used_at'),
  });
}

export function mapPendingWrite(r: R): PendingWriteRecord {
  const extension = optStr(r, 'extension_id');
  return compact<PendingWriteRecord>({
    id: str(r, 'id'),
    userId: str(r, 'user_id'),
    tokenId: str(r, 'token_id'),
    workspaceId: str(r, 'workspace_id'),
    grantId: str(r, 'grant_id'),
    tool: str(r, 'tool'),
    pack: str(r, 'pack'),
    extension: extension === undefined ? undefined : { id: extension, digest: str(r, 'extension_digest') },
    experimental: bool(r, 'experimental'),
    connection: str(r, 'connection'),
    operation: str(r, 'operation'),
    fingerprint: str(r, 'fingerprint'),
    summary: str(r, 'summary'),
    changes: JSON.parse(str(r, 'changes_json')) as unknown[],
    confirmations: JSON.parse(str(r, 'confirmations_json')) as unknown[],
    notes: list(r, 'notes_json'),
    targets: list(r, 'targets_json'),
    status: str(r, 'status') as PendingWriteRecord['status'],
    createdAt: int(r, 'created_at'),
    expiresAt: int(r, 'expires_at'),
    approvedVia: optStr(r, 'approved_via') as PendingWriteRecord['approvedVia'],
    outcome: optStr(r, 'outcome') as PendingWriteRecord['outcome'],
    errorCode: optStr(r, 'error_code'),
    endedAt: optInt(r, 'ended_at'),
  });
}

export function mapOAuthClient(r: R): OAuthClientRecord {
  return compact<OAuthClientRecord>({
    id: str(r, 'id'),
    clientId: str(r, 'client_id'),
    kind: str(r, 'kind') as OAuthClientRecord['kind'],
    name: optStr(r, 'name'),
    redirectUris: list(r, 'redirect_uris'),
    authMethod: str(r, 'auth_method') as OAuthClientRecord['authMethod'],
    secretHash: optStr(r, 'secret_hash'),
    fetchedAt: optInt(r, 'fetched_at'),
    staleAt: optInt(r, 'stale_at'),
    createdAt: int(r, 'created_at'),
    lastUsedAt: optInt(r, 'last_used_at'),
    disabledAt: optInt(r, 'disabled_at'),
  });
}

export function mapOAuthCode(r: R): OAuthCodeRecord {
  return compact<OAuthCodeRecord>({
    hash: str(r, 'hash'),
    deviceId: str(r, 'device_id'),
    clientRowId: str(r, 'client_row_id'),
    redirectUri: str(r, 'redirect_uri'),
    resource: str(r, 'resource'),
    codeChallenge: str(r, 'code_challenge'),
    expiresAt: int(r, 'expires_at'),
    usedAt: optInt(r, 'used_at'),
  });
}

export function mapOAuthToken(r: R): OAuthTokenRecord {
  return compact<OAuthTokenRecord>({
    hash: str(r, 'hash'),
    kind: str(r, 'kind') as OAuthTokenRecord['kind'],
    deviceId: str(r, 'device_id'),
    clientRowId: str(r, 'client_row_id'),
    createdAt: int(r, 'created_at'),
    expiresAt: int(r, 'expires_at'),
    rotatedAt: optInt(r, 'rotated_at'),
    graceSealed: optStr(r, 'grace_sealed'),
    graceUntil: optInt(r, 'grace_until'),
  });
}

export function mapVersionInfo(r: R): Omit<ExtensionVersionRecord, 'manifest'> {
  return compact<Omit<ExtensionVersionRecord, 'manifest'>>({
    kind: str(r, 'kind') as ExtensionVersionRecord['kind'],
    extensionId: str(r, 'extension_id'),
    digest: str(r, 'digest'),
    version: str(r, 'version'),
    title: str(r, 'title'),
    installedAt: int(r, 'installed_at'),
    installedBy: optStr(r, 'installed_by'),
  });
}

export function mapVersion(r: R): ExtensionVersionRecord {
  return { ...mapVersionInfo(r), manifest: str(r, 'manifest') };
}

export function mapWorkspaceExtension(r: R): WorkspaceExtensionRecord {
  return compact<WorkspaceExtensionRecord>({
    workspaceId: str(r, 'workspace_id'),
    extensionId: str(r, 'extension_id'),
    digest: str(r, 'digest'),
    version: str(r, 'version'),
    previousDigest: optStr(r, 'previous_digest'),
    writes: bool(r, 'writes'),
    updatedAt: int(r, 'updated_at'),
  });
}

export function mapAudit(r: R): AuditRecord {
  const names = optStr(r, 'arg_names');
  return compact<AuditRecord>({
    seq: int(r, 'seq'),
    at: int(r, 'at'),
    kind: str(r, 'kind') as AuditRecord['kind'],
    action: str(r, 'action'),
    outcome: str(r, 'outcome') as AuditRecord['outcome'],
    userId: optStr(r, 'user_id'),
    tokenId: optStr(r, 'token_id'),
    workspaceId: optStr(r, 'workspace_id'),
    targetId: optStr(r, 'target_id'),
    extensionId: optStr(r, 'extension_id'),
    extensionVersion: optStr(r, 'extension_version'),
    extensionDigest: optStr(r, 'extension_digest'),
    previousDigest: optStr(r, 'previous_digest'),
    argNames: names === undefined ? undefined : (JSON.parse(names) as string[]),
    errorCode: optStr(r, 'error_code'),
    upstreamRequests: optInt(r, 'upstream_requests'),
    durationMs: optInt(r, 'duration_ms'),
    requestId: optStr(r, 'request_id'),
  });
}

/** The extensions that are on and granted, as one column of the access row. */
const ACCESS_EXTENSIONS = `(SELECT json_group_array(json_object(
  'workspace_id', we.workspace_id, 'extension_id', we.extension_id, 'digest', we.digest, 'version', ev.version,
  'previous_digest', we.previous_digest, 'updated_at', we.updated_at, 'writes', we.writes))
  FROM grant_extensions ge
  JOIN workspace_extensions we ON we.workspace_id = ge.workspace_id AND we.extension_id = ge.extension_id
  JOIN extension_versions ev ON ev.digest = we.digest
  WHERE ge.grant_id = g.id) AS extensions`;

const ACCESS_SELECT: string = [
  selectCols(TOKEN_COLS, 't', 't_'),
  selectCols(USER_COLS, 'u', 'u_'),
  selectCols(WORKSPACE_COLS, 'w', 'w_'),
  grantSelect('g', 'g_'),
  selectCols(STORE_COLS, 's', 's_'),
  selectCols(CREDENTIAL_COLS, 'c', 'c_'),
  selectCols(PERSONAL_COLS, 'p', 'p_'),
  ACCESS_EXTENSIONS,
].join(', ');

/**
 * The one query behind every MCP request, so that a personal token and an app's access token cannot drift. `from`
 * yields the device row `t`; `match` picks it. Parameters: the workspace slug, those of `match`, then the time.
 */
export function accessSql(from: string, match: string): string {
  return `SELECT ${ACCESS_SELECT}
    FROM ${from}
    JOIN users u ON u.id = t.user_id
    JOIN workspaces w ON w.slug = ? AND w.id = t.workspace_id
    JOIN grants g ON g.workspace_id = w.id AND g.user_id = u.id
    JOIN stores s ON s.id = w.store_id
    LEFT JOIN credentials c ON c.id = w.credential_id
    LEFT JOIN personal_credentials p ON p.workspace_id = w.id AND p.user_id = u.id AND p.store_id = w.store_id
    WHERE ${match} AND t.kind = 'device' AND t.revoked_at IS NULL
      AND (t.expires_at IS NULL OR t.expires_at > ?) AND u.disabled_at IS NULL`;
}

export function mapAccess(r: R): AccessRow {
  const extensions = (JSON.parse(str(r, 'extensions')) as SqlRow[])
    .map(mapWorkspaceExtension)
    .sort((a, b) => (a.extensionId < b.extensionId ? -1 : 1));
  return compact<AccessRow>({
    token: mapToken(subRow(r, 't_')),
    user: mapUser(subRow(r, 'u_')),
    workspace: mapWorkspace(subRow(r, 'w_')),
    grant: mapGrant(subRow(r, 'g_')),
    store: mapStore(subRow(r, 's_')),
    // The outer joins give nulls where there is none.
    credential: r['c_id'] === null ? undefined : mapCredential(subRow(r, 'c_')),
    personal: r['p_id'] === null ? undefined : mapPersonal(subRow(r, 'p_')),
    extensions,
  });
}
