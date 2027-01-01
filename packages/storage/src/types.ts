// SPDX-License-Identifier: Apache-2.0
// The team server's storage contract. Runtime-free: no `node:*`, no driver. Every adapter (node:sqlite
// now, D1 in phase 4) implements the small `SqlDriver` below; the queries, the schema and the migrations are
// written once in this package (SQLite dialect, which D1 speaks too). Records hold our own configuration and counters,
// never data of a store. Secrets are stored sealed and only `@storeadmin-bridge/auth` opens them.

import type { GrantQuotaSettings, QuotaPatch, QuotaSettings, QuotaStore } from './quotas.ts';

// ---------------------------------------------------------------------------------------------------------------
// Driver

/** A value a statement binds. Booleans are stored as 0/1, lists and objects as JSON text, times as epoch ms. */
export type SqlValue = string | number | null;

export interface SqlStatement {
  readonly sql: string;
  readonly params?: readonly SqlValue[];
}

export type SqlRow = Readonly<Record<string, SqlValue>>;

/**
 * What an adapter provides. Async because D1 is. `batch` runs its statements in one transaction: all or nothing, in
 * order. There are no interactive transactions (D1 has none): a write that must be atomic is one batch.
 */
export interface SqlDriver {
  /** Rows of one read statement. */
  all(statement: SqlStatement): Promise<SqlRow[]>;
  /** Runs one write statement; `changes` is the number of rows it changed. */
  run(statement: SqlStatement): Promise<{ readonly changes: number }>;
  /** Runs statements atomically, in order; returns each statement's changed-row count. */
  batch(statements: readonly SqlStatement[]): Promise<ReadonlyArray<{ readonly changes: number }>>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------
// Paging

/** Keyset paging: `after` is the opaque cursor of the previous page's last row; never an offset. */
export interface PageRequest {
  /** Rows per page, 1-100; default 50. */
  readonly limit?: number;
  readonly after?: string;
}

export interface Page<T> {
  readonly items: readonly T[];
  /** Absent on the last page. */
  readonly next?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Records. Ids are random strings made by the storage (`<prefix>_<26 base32 chars>`, e.g. `usr_…`, `wsp_…`).
// Times are epoch milliseconds.

/** Owner: everything, including stores, credentials, extensions and admins. Admin: everything else. Member: uses workspaces. */
export type UserRole = 'owner' | 'admin' | 'member';
/** The credential kinds of core (ADR-0004). `admin`: only for stores that ask for no one-time code (ADR-0016). */
/**
 * `ims`: an Adobe server-to-server credential. `ims-app`: the Adobe app with which people sign in with their own Adobe ID;
 * it never signs in for a workspace, and a store has at most one (ADR-0022).
 */
export type AuthKind = 'oauth' | 'bearer' | 'admin' | 'ims' | 'ims-app';

export interface UserRecord {
  readonly id: string;
  /** Display name typed by an admin: our data, shown to admins only. */
  readonly name: string;
  /** Lower-cased; unique. Used by sign-in in phase 5. */
  readonly email: string;
  readonly role: UserRole;
  readonly createdAt: number;
  readonly disabledAt?: number;
}

/** The address of a store the server may call. Checked against the address policy when saved and at every start. */
export interface StoreRecord {
  readonly id: string;
  /** Short label, `^[a-z][a-z0-9_-]{0,31}$`; unique. */
  readonly name: string;
  /** In the stored form of core `normaliseStoreUrl`. */
  readonly url: string;
  readonly createdAt: number;
}

/** A secret sealed with envelope encryption. Opaque to storage; stored as JSON text. */
export interface SealedSecret {
  /** Format version of this record. */
  readonly v: 1;
  /** Master key version that wrapped `dk`. */
  readonly kv: number;
  /** Data key wrapped by the master key: base64url of iv (12 bytes) followed by the AES-GCM ciphertext. */
  readonly dk: string;
  /** base64url of the 12-byte iv for `ct`. */
  readonly iv: string;
  /** base64url of the AES-GCM ciphertext of the secret under the data key. */
  readonly ct: string;
}

/** What the last try of a credential found. Our words, no text of the store. */
export interface CredentialValidation {
  readonly checkedAt: number;
  /** failed: the store did not accept it; unknown: could not tell (network, 5xx). */
  readonly status: 'ok' | 'failed' | 'unknown';
  /** A `SAB_*` code when it is not ok. */
  readonly errorCode?: string;
}

/** `shared`: one credential for everybody. `personal`: each person adds their own store login (ADR-0019). Never changes. */
export type WorkspaceMode = 'shared' | 'personal';
/** `login`: the token an admin user of the store got by signing in. The password is never stored. */
export type PersonalAuthKind = 'oauth' | 'bearer' | 'login' | 'ims-login';

/**
 * The store login of one person in one personal workspace. In a table of its own, so that nothing that manages the shared
 * credentials can reach it. Needs a grant, and goes with it.
 */
export interface PersonalCredentialRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  /** The store of the workspace. */
  readonly storeId: string;
  readonly authKind: PersonalAuthKind;
  /** `login` only. */
  readonly username?: string;
  readonly sealed: SealedSecret;
  readonly hint: string;
  /** Goes up with every new secret, as in `CredentialRecord`. */
  readonly revision: number;
  readonly validation?: CredentialValidation;
  /** `login` only, when the token says when it ends. */
  readonly expiresAt?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type IdentityProviderId = 'google' | 'github' | 'oidc' | 'cf-access';

/** Who a person is at an identity provider. At most one for each person. */
export interface IdentityRecord {
  readonly id: string;
  readonly userId: string;
  readonly provider: IdentityProviderId;
  /** The provider's own id of the person, with its issuer or team where there can be several. */
  readonly subject: string;
  readonly email: string;
  readonly createdAt: number;
  readonly lastSignInAt?: number;
}

/** A browser that is signed in. The cookie holds the id and a secret, of which only the hash is here. */
export interface SessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly identityId: string;
  readonly provider: IdentityProviderId;
  /** Lower-case hex SHA-256. */
  readonly secretHash: string;
  readonly createdAt: number;
  /** When the person last proved who they are; 0 when the provider did not say. */
  readonly authenticatedAt: number;
  readonly lastSeenAt: number;
  readonly expiresAt: number;
}

export interface CredentialRecord {
  readonly id: string;
  readonly storeId: string;
  /** Label, same pattern as store names; unique per store. */
  readonly name: string;
  readonly authKind: AuthKind;
  /** `admin` only: not a secret, and shown to admins. */
  readonly username?: string;
  /** The secret values as one JSON text (`packages/auth`), sealed. Associated data: the credential id. */
  readonly sealed: SealedSecret;
  /** The last four characters of the access token, for display; `…` for a password. Computed before sealing. */
  readonly hint: string;
  /** Goes up with every new secret, so that what a process remembers of the old one is not used. */
  readonly revision: number;
  readonly validation?: CredentialValidation;
  readonly createdAt: number;
}

/** A workspace is one project's connection, offered at `/w/<slug>/mcp`: one store, and who signs in to it. */
export interface WorkspaceRecord {
  /** The default each of its grants gets (ADR-0028). Absent: no quota. */
  readonly quotas?: QuotaSettings;
  readonly id: string;
  /** URL segment and connection name, `^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`; unique. */
  readonly slug: string;
  readonly name: string;
  readonly storeId: string;
  readonly mode: WorkspaceMode;
  /** Present exactly when `mode` is `shared`. */
  readonly credentialId?: string;
  /** Code of the store view used when a call names none. */
  readonly storeView?: string;
  /** Built-in packs the workspace allows. `core` is always on and never listed. */
  readonly packs: readonly string[];
  /** Customer data allowed; shown only when the grant allows it too. */
  readonly customerData: boolean;
  /** Changes may be proposed here (ADR-0023), when the grant and the token allow it too. Absent: off. */
  readonly writes?: boolean;
  /** Also on the Cloud Service, where no change was ever checked. Absent: off. */
  readonly writesExperimental?: boolean;
  /** `client`: a client that can ask may approve. Absent: `panel`, only the page. */
  readonly writeApproval?: WriteApprovalPolicy;
  /** Where the Admin of the store is, for links people open (ADR-0026). Absent: no links. */
  readonly storeAdminUrl?: string;
  readonly createdAt: number;
}

export type WriteApprovalPolicy = 'panel' | 'client';

/** A manifest that an owner installed, or the declaration of a code extension that a deployment holds (ADR-0024). */
export type ExtensionKind = 'manifest' | 'code';

/** What became of recording a deployed code extension: `known` when all of it was recorded before. */
export type RecordedCode =
  | 'recorded'
  | 'known'
  | {
      readonly extensionId: string;
      readonly version: string;
      readonly problem: 'manifest-installed' | 'version-changed';
    };

/** One version of an extension. Never changed: another text is another version (ADR-0003). */
export interface ExtensionVersionRecord {
  readonly kind: ExtensionKind;
  readonly extensionId: string;
  /** `sha256:...` of core `parseExtension`; unique. */
  readonly digest: string;
  /** The version its author wrote. Unique per extension: the same version with another digest is refused. */
  readonly version: string;
  readonly title: string;
  /** The manifest as it was installed; of a code extension its declaration as JSON, and no code. */
  readonly manifest: string;
  readonly installedAt: number;
  readonly installedBy?: string;
}

/** An extension that is on in a workspace, at one version. */
export interface WorkspaceExtensionRecord {
  readonly workspaceId: string;
  readonly extensionId: string;
  readonly digest: string;
  readonly version: string;
  /** The version before the last change, for going back. */
  readonly previousDigest?: string;
  /** Its changes are allowed (ADR-0023). Off again when the version changes. */
  readonly writes?: boolean;
  readonly updatedAt: number;
}

/** Codes of websites and store views. A person sees a store view when it, or its website, is in the list. */
export interface StoreLimitRecord {
  readonly websites: readonly string[];
  readonly storeViews: readonly string[];
}

/** Who may use a workspace, and how much of it. One grant per user and workspace. */
export interface GrantRecord {
  /** Over the quotas of the workspace, field by field (ADR-0028). */
  readonly quotas?: GrantQuotaSettings;
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  /** Built-in packs granted; the effective set is this and the packs of the workspace. */
  readonly packs: readonly string[];
  /**
   * Ids of extensions granted, sorted. Only ones that are on in the workspace: switching one off there takes it from
   * every grant, so that switching it on again gives it to nobody.
   */
  readonly extensions: readonly string[];
  readonly customerData: boolean;
  /** The person may propose changes. Absent: they may not. */
  readonly writes?: boolean;
  /** Absent: the whole store. Never empty in both lists. */
  readonly storeLimit?: StoreLimitRecord;
  readonly createdAt: number;
}

/** `device`: one person on one device for one workspace (`sabd_…`). `admin`: the admin API (`saba_…`). */
export type TokenKind = 'device' | 'admin';

export interface TokenRecord {
  readonly id: string;
  readonly kind: TokenKind;
  readonly userId: string;
  /** Device tokens: the one workspace they open. Absent for admin tokens. */
  readonly workspaceId?: string;
  /** Label typed when the token was made ("laptop", "ci"). */
  readonly name: string;
  /** Lower-case hex SHA-256 of the whole token string. The token itself is never stored. */
  readonly hash: string;
  /** Who made it. */
  readonly issuedBy?: string;
  /** Made by its person or by an owner. Any other token never shows customer data: whoever made it may have a copy. */
  readonly customerData?: boolean;
  /** The same for proposing changes. A device of an app has it only when the person ticked the box. */
  readonly writes?: boolean;
  /**
   * The device of an approved app (ADR-0020): the row id of its `oauth_clients`. Nobody has the text of its `hash`; its access and
   * refresh tokens are in `oauth_tokens`.
   */
  readonly oauthClientId?: string;
  readonly createdAt: number;
  readonly expiresAt?: number;
  readonly revokedAt?: number;
  readonly lastUsedAt?: number;
}

/** One audit row. Names and numbers only: no argument values, no text of a store, no secret. */
export interface AuditRecord {
  /** Monotonic within one database; the keyset for paging. */
  readonly seq: number;
  readonly at: number;
  readonly kind: 'tool' | 'admin' | 'auth';
  /** Tool name (`search_orders`), admin action (`grant.create`) or auth event (`token.refused`). */
  readonly action: string;
  readonly outcome: 'ok' | 'error' | 'refused';
  readonly userId?: string;
  readonly tokenId?: string;
  readonly workspaceId?: string;
  /** Admin actions: the record the action touched (`wsp_…`). */
  readonly targetId?: string;
  /** The extension of the tool that was called, or that an admin action changed. */
  readonly extensionId?: string;
  readonly extensionVersion?: string;
  readonly extensionDigest?: string;
  /** Update and roll back: the version before. */
  readonly previousDigest?: string;
  /** Tool calls: argument names given, sorted. */
  readonly argNames?: readonly string[];
  readonly errorCode?: string;
  readonly upstreamRequests?: number;
  readonly durationMs?: number;
  readonly requestId?: string;
}

export type NewAuditRecord = Omit<AuditRecord, 'seq'>;

// ---------------------------------------------------------------------------------------------------------------
// Everything one MCP request needs, read in one round trip.

export interface AccessRow {
  readonly token: TokenRecord;
  readonly user: UserRecord;
  readonly workspace: WorkspaceRecord;
  readonly grant: GrantRecord;
  readonly store: StoreRecord;
  /** Shared workspaces: always. Personal ones: never. */
  readonly credential?: CredentialRecord;
  /** Personal workspaces only: the login of this very person. Absent when they have not added one. */
  readonly personal?: PersonalCredentialRecord;
  /** On in the workspace and granted to the person, with the pinned version. */
  readonly extensions: readonly WorkspaceExtensionRecord[];
}

// ---------------------------------------------------------------------------------------------------------------
// Changes that a person approves (ADR-0023).

export type PendingWriteStatus = 'pending' | 'approved' | 'declined' | 'executing' | 'done';
export type PendingWriteOutcome = 'ok' | 'error' | 'unknown';
export type ApprovedVia = 'client' | 'panel';

/** One change, as it was proposed. The text (summary, changes, confirmations, notes) is emptied once it is over. */
export interface PendingWriteRecord {
  /** 32 hex characters, made by the host. */
  readonly id: string;
  readonly userId: string;
  readonly tokenId: string;
  readonly workspaceId: string;
  readonly grantId: string;
  readonly tool: string;
  /** The pack of the tool: every step checks that the workspace and the grant still have it. */
  readonly pack: string;
  /** For a tool of an extension: its version, whose writes must still be allowed. */
  readonly extension?: { readonly id: string; readonly digest: string };
  /** The store is on the Cloud Service, which needs one more switch. */
  readonly experimental: boolean;
  readonly connection: string;
  readonly operation: string;
  readonly fingerprint: string;
  readonly summary: string;
  readonly changes: readonly unknown[];
  readonly confirmations: readonly unknown[];
  readonly notes: readonly string[];
  readonly targets: readonly string[];
  readonly status: PendingWriteStatus;
  readonly approvedVia?: ApprovedVia;
  readonly outcome?: PendingWriteOutcome;
  readonly errorCode?: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly endedAt?: number;
}

export type NewPendingWrite = Omit<
  PendingWriteRecord,
  'status' | 'approvedVia' | 'outcome' | 'errorCode' | 'createdAt' | 'endedAt'
>;

/** Whose pending writes a call may see: a person on their page; a connection names its token and workspace too. */
export interface PendingWriteScope {
  readonly userId: string;
  readonly tokenId?: string;
  readonly workspaceId?: string;
}

/** The two daily allowances an approval is counted against, in one step with it. */
export interface WriteLimits {
  readonly grantId: string;
  readonly perGrant: number;
  readonly perServer: number;
}

/** `writes_off`: a switch is off now, or the person, grant or token is gone. Nothing was approved or counted. */
export type PendingDecision = 'ok' | 'not_pending' | 'limit' | 'policy' | 'writes_off';
export type PendingClaim = 'claimed' | 'not_approved' | 'mismatch' | 'expired' | 'writes_off';

/**
 * Every change of state is ONE batch whose statements apply only when the first did, together with its audit row. An id
 * outside the scope is unknown.
 */
export interface PendingWriteStore {
  /**
   * Keeps a proposal while every switch allows it and the person has fewer than `maxPending` waiting. Throws
   * `StorageError('conflict')` with message `pending-cap` or `writes-off`.
   */
  create(
    input: NewPendingWrite,
    now: number,
    opts: { maxPending: number; audit?: NewAuditRecord },
  ): Promise<PendingWriteRecord>;
  get(id: string, scope: PendingWriteScope): Promise<PendingWriteRecord | undefined>;
  /** Those of a person that wait for their decision, newest first; at most 20. */
  listPending(userId: string, now: number): Promise<readonly PendingWriteRecord[]>;
  /** A decision on a waiting write. Approving counts one write of the day; `client` needs the policy of the workspace. */
  decide(
    id: string,
    scope: PendingWriteScope,
    decision: 'approve' | 'decline',
    via: ApprovedVia,
    now: number,
    limits: WriteLimits,
    opts?: MutationOptions,
  ): Promise<PendingDecision>;
  /** approved → executing, checking every switch again. No audit row, no claim. */
  claim(
    id: string,
    scope: PendingWriteScope,
    fingerprint: string,
    now: number,
    opts: { audit: NewAuditRecord },
  ): Promise<PendingClaim>;
  /** executing → done, and the text is gone. False when it was not being executed. */
  finish(
    id: string,
    scope: PendingWriteScope,
    outcome: PendingWriteOutcome,
    errorCode: string | null,
    now: number,
    opts?: MutationOptions,
  ): Promise<boolean>;
  remaining(limits: WriteLimits, now: number): Promise<{ readonly grant: number; readonly server: number }>;
  /** Empties the text of what expired, and deletes at most `max` rows that ended more than a day ago. */
  purge(now: number, max: number): Promise<number>;
}

// ---------------------------------------------------------------------------------------------------------------
// Shared limits. They live in storage so they hold across processes.

export interface WindowHit {
  readonly allowed: boolean;
  /** Hits counted in the current window, this one included when allowed. */
  readonly count: number;
  /** When the window resets: retry after this time when refused. */
  readonly resetAt: number;
}

export interface SlotRequest {
  /** One slot of each key, or none at all. Each key has at most `max` at a time. */
  readonly slots: ReadonlyArray<{ readonly key: string; readonly max: number }>;
  /** A slot ends by itself after this time (crashed holders). */
  readonly ttlMs: number;
  /** Nothing is taken while the back-off of this key lasts. */
  readonly pauseKey: string;
  /** Who waits has a ticket under this key. */
  readonly waitKey: string;
  /** The ticket of an earlier try. Without one, those who wait go first, and a refusal gives a ticket. */
  readonly ticket?: string;
  /** True: does not let those who wait go first, because this caller did so before. */
  readonly waited?: boolean;
  readonly ticketTtlMs: number;
}

export type SlotResult =
  | { readonly taken: true; readonly leaseIds: readonly string[] }
  | {
      readonly taken: false;
      readonly ticket: string;
      /** The first key without a free slot; none when others wait or a pause is on. */
      readonly full?: string;
      readonly pausedUntil?: number;
    };

export interface LimitStore {
  /** Fixed-window counter: counts one hit for `key` unless `limit` hits were already counted in the window. */
  hit(key: string, limit: number, windowMs: number, now: number): Promise<WindowHit>;
  /** Takes every slot of a request in one step. The ticket ends with success; otherwise `release` it. */
  take(request: SlotRequest, now: number): Promise<SlotResult>;
  /** Gives back slots and tickets, and with `pause` sets a back-off in the same step. Unknown ids do nothing. */
  release(ids: readonly string[], pause?: { readonly key: string; readonly until: number }): Promise<void>;
  /** Shared back-off (a 429 for one caller pauses every caller of the key): set only ever moves later. */
  setBackoff(key: string, until: number): Promise<void>;
  clearBackoff(key: string): Promise<void>;
  /** The time callers of `key` must wait for; undefined or a past time when none. */
  backoffUntil(key: string, now: number): Promise<number | undefined>;
  /** Deletes windows whose reset has passed, expired leases and past back-offs, at most `max` of each per call;
   * returns how many rows went. Nothing live is touched: an expired row decides nothing any more. */
  purge(now: number, max: number): Promise<number>;
}

// ---------------------------------------------------------------------------------------------------------------
// OAuth for MCP clients (ADR-0020)

export type OAuthClientKind = 'cimd' | 'dcr';
export type OAuthClientAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

/** A client of the authorization server: a fetched Client ID Metadata Document, or a dynamically registered client. */
export interface OAuthClientRecord {
  /** Our row id (`ocl_…`). Audit rows and devices point at this, never at `clientId`. */
  readonly id: string;
  /** The OAuth `client_id`: the document URL for CIMD, `dcr_…` for DCR. Unique. */
  readonly clientId: string;
  readonly kind: OAuthClientKind;
  /** Sanitised display name (at most 60 characters), or absent. */
  readonly name?: string;
  /** Validated redirect URIs, 1 to 10. */
  readonly redirectUris: readonly string[];
  readonly authMethod: OAuthClientAuthMethod;
  /** DCR confidential clients: lower-case hex SHA-256 of the client secret. */
  readonly secretHash?: string;
  /** CIMD: when the document was last fetched and validated. */
  readonly fetchedAt?: number;
  /** CIMD: when the stored fields must be fetched again (fetchedAt + bounded max-age). */
  readonly staleAt?: number;
  readonly createdAt: number;
  /** Last consent or token use, at most once a minute (best effort). */
  readonly lastUsedAt?: number;
  readonly disabledAt?: number;
}

/** A client row with what the admin screen shows next to it. */
export interface OAuthClientView extends OAuthClientRecord {
  /** Live OAuth devices of this client. */
  readonly liveDevices: number;
}

/** One authorization code (single use). Only the hash of the code is stored. */
export interface OAuthCodeRecord {
  readonly hash: string;
  /** The device (`tokens` row) the consent made. */
  readonly deviceId: string;
  /** `oauth_clients.id`. */
  readonly clientRowId: string;
  readonly redirectUri: string;
  readonly resource: string;
  /** S256 code challenge (base64url, 43 characters). */
  readonly codeChallenge: string;
  readonly expiresAt: number;
  readonly usedAt?: number;
}

export type OAuthTokenKind = 'access' | 'refresh';

/** An OAuth access or refresh token. Only the hash is stored. */
export interface OAuthTokenRecord {
  readonly hash: string;
  readonly kind: OAuthTokenKind;
  readonly deviceId: string;
  readonly clientRowId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Refresh tokens: when it was exchanged for a new pair. */
  readonly rotatedAt?: number;
  /** Refresh tokens, for 30 seconds after rotation: the successor pair, sealed (ADR-0020). */
  readonly graceSealed?: string;
  readonly graceUntil?: number;
}

/** A new access and refresh token pair, hashes only, written together. */
export interface OAuthTokenPair {
  readonly accessHash: string;
  readonly accessExpiresAt: number;
  readonly refreshHash: string;
  readonly refreshExpiresAt: number;
}

/** Outcome of a refresh-token rotation (`oauth.rotate`). */
export type OAuthRotation =
  /** The old token was live and unrotated: it is rotated now and the new pair is stored. */
  | { readonly outcome: 'rotated'; readonly device: TokenRecord }
  /** Already rotated, within its grace window: the sealed successor pair, to answer the same again. */
  | { readonly outcome: 'grace'; readonly graceSealed: string; readonly device: TokenRecord }
  /** Already rotated, past the grace window: the device (whole family) has been revoked in this call. */
  | { readonly outcome: 'replay'; readonly deviceId: string }
  /** Unknown, expired, of another client, or its device is not live. Nothing was written. */
  | { readonly outcome: 'invalid' };

/** Outcome of redeeming an authorization code (`oauth.redeemCode`). */
export type OAuthRedemption =
  /** The code was live and unused: it is used now and the pair is stored. */
  | { readonly outcome: 'redeemed'; readonly code: OAuthCodeRecord; readonly device: TokenRecord }
  /** The code had been used before: the device it made has been revoked in this call (RFC 6749 §4.1.2). */
  | { readonly outcome: 'reused'; readonly deviceId: string }
  /** Unknown, expired, of another client, or its device is not live. Nothing was written. */
  | { readonly outcome: 'invalid' };

/** The OAuth store (ADR-0020). Every write that must not race is one guarded batch (no interactive transactions). */
export interface OAuthStore {
  readonly clients: {
    get(id: string): Promise<OAuthClientRecord | undefined>;
    byClientId(clientId: string): Promise<OAuthClientRecord | undefined>;
    /** Those that exist, in any order; at most 100 ids. */
    byIds(ids: readonly string[]): Promise<readonly OAuthClientRecord[]>;
    /**
     * Inserts or refreshes a CIMD client from a validated document: on `clientId` conflict the name, redirect URIs,
     * auth method, `fetchedAt` and `staleAt` are replaced (never `disabledAt`, `createdAt` or `id`). Returns the row.
     */
    upsertCimd(
      input: {
        clientId: string;
        name?: string;
        redirectUris: readonly string[];
        authMethod: 'none';
        fetchedAt: number;
        staleAt: number;
      },
      now: number,
    ): Promise<OAuthClientRecord>;
    /**
     * Registers a DCR client while fewer than `maxClients` DCR clients exist (counted in the same statement);
     * otherwise `StorageError('conflict')`. With `opts.audit` the row is written in the same batch.
     */
    registerDcr(
      input: {
        clientId: string;
        name?: string;
        redirectUris: readonly string[];
        authMethod: OAuthClientAuthMethod;
        secretHash?: string;
      },
      now: number,
      opts?: MutationOptions & { maxClients: number },
    ): Promise<OAuthClientRecord>;
    /** Keyset paged, newest first, with the number of live devices of each. */
    list(page?: PageRequest & { kind?: OAuthClientKind }, now?: number): Promise<Page<OAuthClientView>>;
    /** Disables a client and revokes all its live devices in one batch. Returns whether it was enabled. */
    disable(id: string, now: number, opts?: MutationOptions): Promise<boolean>;
    /** Returns whether it was disabled. */
    enable(id: string, opts?: MutationOptions): Promise<boolean>;
    /** Sets `last_used_at` when the stored value is a minute or more behind; best effort, never throws. */
    touch(id: string, now: number): Promise<void>;
  };
  /**
   * Consent (ADR-0020), ONE guarded batch: while the user is enabled, holds a grant on `workspaceId` and has fewer than
   * `maxLiveDevices` live device tokens (the device it replaces does not count), and the client is enabled: revokes the
   * user's live OAuth devices of the same client and workspace, inserts the device (`tokens` row: kind `device`,
   * `oauth_client_id`, `issued_by` the user, a hash nobody holds) and the code. With `opts.audit` the audit row is written in the same batch
   * and only when it applies. `StorageError('conflict')` with message `device-cap` at the cap, `conflict` with
   * `not-allowed` when another guard fails; nothing written.
   */
  consent(
    input: {
      userId: string;
      workspaceId: string;
      clientRowId: string;
      deviceName: string;
      /** SHA-256 hex of 32 random bytes that were thrown away. */
      deviceHash: string;
      deviceExpiresAt: number;
      maxLiveDevices: number;
      /** The person ticked the box: the `customerData` of the device. */
      customerData: boolean;
      /** The same for proposing changes. */
      writes?: boolean;
      code: Omit<OAuthCodeRecord, 'deviceId' | 'clientRowId' | 'usedAt'>;
    },
    now: number,
    opts?: MutationOptions,
  ): Promise<{ device: TokenRecord }>;
  /**
   * Redeems a code for `clientRowId` in ONE guarded batch: marks it used only while unused and live and its device is
   * live, and stores the pair for that device. A used code revokes its device. See `OAuthRedemption`.
   */
  redeemCode(
    codeHash: string,
    clientRowId: string,
    pair: OAuthTokenPair,
    now: number,
    opts?: MutationOptions,
  ): Promise<OAuthRedemption>;
  /**
   * The code of that hash in any state (`usedAt`, `expiresAt` tell which), for the checks before redeeming: PKCE,
   * redirect URI, resource. `redeemCode` decides liveness in SQL; a used code must still reach it so reuse is detected.
   */
  getCode(codeHash: string): Promise<OAuthCodeRecord | undefined>;
  /**
   * Rotates a refresh token for `clientRowId` in ONE guarded batch: marks it rotated (storing `graceSealed` until
   * `graceUntil`) only while unrotated, unexpired and its device live, and stores the new pair. Sealed pairs of the same
   * device whose window is over (or whose device is revoked) are cleared in the same batch. See `OAuthRotation`.
   * Replay, code reuse, `revokeByToken`, a client's `disable` and a consent that replaces a device clear the sealed
   * pairs of the devices they revoke.
   * The new refresh token's expiry is capped by the device's.
   */
  rotate(
    refreshHash: string,
    clientRowId: string,
    pair: OAuthTokenPair,
    grace: { sealed: string; until: number },
    now: number,
    opts?: { replayAudit?: NewAuditRecord },
  ): Promise<OAuthRotation>;
  /** A token of that hash (any state), for the revocation endpoint and checks. */
  getToken(hash: string): Promise<OAuthTokenRecord | undefined>;
  /** Revokes the device (family) of a token issued to `clientRowId`. Returns whether a live device was revoked. */
  revokeByToken(
    tokenHash: string,
    clientRowId: string,
    now: number,
    opts?: MutationOptions,
  ): Promise<boolean>;
  /**
   * The MCP access row of a live OAuth access token for a workspace slug: the same joins as `Storage.access` (a live
   * device of an enabled user with a grant on that workspace), reached through the access token. `token` is the device.
   */
  access(accessHash: string, workspaceSlug: string, now: number): Promise<AccessRow | undefined>;
  /**
   * Deletes codes expired or used before `before` (so a late second use of a code still finds it and revokes its
   * device), tokens dead before `before` (expired, rotated past grace, or of a revoked device), DCR clients never
   * consented to (`last_used_at` unset; consent sets it) and created before `unusedDcrBefore`, and CIMD clients that are
   * enabled, have no device row and were last used (or created) before `before`; at most `max` rows of each kind.
   * First it clears every sealed grace pair whose window is over at `now` (not bounded by `before`), so no sealed token
   * outlives its grace. Returns how many rows were deleted (cleared blobs are not counted).
   */
  purge(now: number, before: number, unusedDcrBefore: number, max: number): Promise<number>;
}

// ---------------------------------------------------------------------------------------------------------------
// Repositories

/**
 * Options every mutation takes. With `audit`, the audit row is the first statement of the mutation's batch: the
 * change is written only together with its audit row, and not at all when the row cannot be written. The
 * admin API always passes it; `targetId` is filled in by the storage for creates when left out.
 */
export interface MutationOptions {
  readonly audit?: NewAuditRecord;
}

/** Thrown for unique-key clashes and missing parents; messages name our fields, never values from a request. */
export class StorageError extends Error {
  readonly code: 'conflict' | 'not-found' | 'invalid';
  constructor(code: 'conflict' | 'not-found' | 'invalid', message: string) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Configuration import and export (ADR-0031)

/** The configuration of the server, without any secret. */
export interface ConfigState {
  /** Each table as it was read, as one text. An import gives them back, and fails when one differs now. */
  readonly marks: Readonly<Record<string, string>>;
  /** Tables with more rows than an export or import handles. */
  readonly full: readonly string[];
  readonly users: readonly UserRecord[];
  readonly stores: readonly StoreRecord[];
  readonly credentials: ReadonlyArray<Pick<CredentialRecord, 'id' | 'storeId' | 'name' | 'authKind'>>;
  readonly workspaces: readonly WorkspaceRecord[];
  readonly grants: readonly GrantRecord[];
  readonly pins: ReadonlyArray<{
    readonly workspaceId: string;
    readonly extensionId: string;
    readonly digest: string;
    readonly writes: boolean;
  }>;
  readonly versions: ReadonlyArray<
    Pick<ExtensionVersionRecord, 'digest' | 'extensionId' | 'version' | 'kind'>
  >;
  /** The ids that were ever code extensions, whether their records are still there or not (ADR-0024). */
  readonly codeIds: readonly string[];
  /** The texts of the versions some workspace runs, by digest: manifests, and declarations of code. */
  readonly manifests: ReadonlyMap<string, string>;
}

/** Everything one import writes. The caller chooses the ids of new records, so that they can refer to each other. */
export interface ConfigChanges {
  readonly audit: readonly NewAuditRecord[];
  readonly users: ReadonlyArray<Omit<UserRecord, 'createdAt'>>;
  readonly stores: ReadonlyArray<Omit<StoreRecord, 'createdAt'>>;
  readonly versions: ReadonlyArray<Omit<ExtensionVersionRecord, 'installedAt' | 'kind'>>;
  readonly workspaces: ReadonlyArray<Omit<WorkspaceRecord, 'createdAt'>>;
  /** The whole record as it will be: every field an import may change is written. */
  readonly workspaceUpdates: ReadonlyArray<Omit<WorkspaceRecord, 'createdAt'>>;
  /** Switched on, or moved to another version. */
  readonly pins: ConfigState['pins'];
  readonly grants: ReadonlyArray<Omit<GrantRecord, 'createdAt'>>;
  readonly grantUpdates: ReadonlyArray<Omit<GrantRecord, 'createdAt'>>;
  /**
   * New grants of a person who may have had one there before. `seen` is what `removedGrants` read, absent when there
   * was nothing; the write fails when it is not so any more. With `replaces`, the counts of that grant go over.
   */
  readonly remade: ReadonlyArray<{
    readonly workspaceId: string;
    readonly userId: string;
    readonly grantId: string;
    readonly seen?: string;
    readonly replaces?: string;
  }>;
}

/** What a removed grant left for one that is made again (ADR-0028). */
export interface RemovedGrant {
  readonly workspaceId: string;
  readonly userId: string;
  /** As stored, for the write to compare. */
  readonly seen?: string;
  readonly grantId?: string;
  readonly quotas?: GrantQuotaSettings;
}

export interface ConfigStore {
  read(): Promise<ConfigState>;
  /** One query, whatever the number. An entry for each pair. */
  removedGrants(
    pairs: ReadonlyArray<{ readonly workspaceId: string; readonly userId: string }>,
  ): Promise<readonly RemovedGrant[]>;
  /**
   * Every change and audit row in ONE batch, applied only while the tables are as `marks` says. Otherwise
   * `StorageError('conflict')` and nothing is written.
   */
  apply(changes: ConfigChanges, marks: ConfigState['marks'], now: number): Promise<void>;
}

export interface Storage {
  /** Runs pending migrations, forward only; idempotent. */
  migrate(): Promise<{ readonly from: number; readonly to: number }>;
  schemaVersion(): Promise<number>;

  readonly users: {
    create(
      input: { name: string; email: string; role: UserRole },
      now: number,
      opts?: MutationOptions,
    ): Promise<UserRecord>;
    get(id: string): Promise<UserRecord | undefined>;
    byEmail(email: string): Promise<UserRecord | undefined>;
    list(page?: PageRequest): Promise<Page<UserRecord>>;
    /**
     * Disabling, or a change of role, also ends the person's sessions, in the same batch; a change to `member` also
     * revokes their admin tokens.
     * With `keepOneOwner`, a patch that demotes or disables an enabled owner applies only while another enabled owner
     * remains (decided in the same statement as the change; otherwise `StorageError('conflict')`).
     */
    update(
      id: string,
      patch: { name?: string; role?: UserRole; disabledAt?: number | null },
      opts?: MutationOptions & { keepOneOwner?: boolean },
    ): Promise<UserRecord>;
    /**
     * Right to erasure, one batch: revokes the user's tokens, deletes their sessions, identity, personal credentials and
     * grants, sets the name to `(erased)`, the
     * email to `erased-<id>@invalid` and `disabledAt` to `now`. Conflict when this would leave no enabled owner.
     * Audit rows keep only the user id.
     */
    erase(id: string, now: number, opts?: MutationOptions): Promise<UserRecord>;
    count(role?: UserRole): Promise<number>;
  };
  readonly identities: {
    find(provider: IdentityProviderId, subject: string): Promise<IdentityRecord | undefined>;
    byUser(userId: string): Promise<IdentityRecord | undefined>;
    /**
     * Inserts only while the user exists, is enabled and has no identity, and `(provider, subject)` is free. All of it
     * is decided in the insert; otherwise `StorageError('conflict')` and no audit row.
     */
    bind(
      input: { userId: string; provider: IdentityProviderId; subject: string; email: string },
      now: number,
      opts?: MutationOptions,
    ): Promise<IdentityRecord>;
    /** A new member together with their identity, in one batch. Conflict when the address or the identity is taken. */
    provisionMember(
      input: { name: string; email: string; provider: IdentityProviderId; subject: string },
      now: number,
      opts?: MutationOptions,
    ): Promise<{ readonly user: UserRecord; readonly identity: IdentityRecord }>;
    /** With all sessions of the person, in one batch. Returns whether there was one; without one nothing is written. */
    unbind(userId: string, opts?: MutationOptions): Promise<boolean>;
    touchSignIn(id: string, now: number, email: string): Promise<void>;
  };
  readonly sessions: {
    /**
     * Ends the person's oldest sessions beyond `maxPerUser` (default 20) in the same batch. The insert holds only while
     * the user is enabled and the identity is theirs; otherwise undefined and nothing is written.
     */
    create(
      input: Omit<SessionRecord, 'id' | 'createdAt' | 'lastSeenAt'>,
      now: number,
      opts?: MutationOptions & { maxPerUser?: number },
    ): Promise<SessionRecord | undefined>;
    get(id: string): Promise<SessionRecord | undefined>;
    /** Newest first; expired ones may be among them. */
    listForUser(userId: string, page?: PageRequest): Promise<Page<SessionRecord>>;
    /** Writes `last_seen_at` when it is a minute or more behind; best effort, never throws. */
    touch(id: string, now: number): Promise<void>;
    /** Only a session of this person. Returns whether there was one; without one nothing is written. */
    delete(id: string, userId: string, opts?: MutationOptions): Promise<boolean>;
    /** Every session of everybody; returns how many. The audit row is always written. */
    deleteAll(opts?: MutationOptions): Promise<number>;
    /** Past their end, or not seen since `idleBefore`; at most `max`; returns how many. */
    purge(now: number, idleBefore: number, max: number): Promise<number>;
  };
  readonly personalCredentials: {
    /** The one of this person in this workspace. */
    get(workspaceId: string, userId: string): Promise<PersonalCredentialRecord | undefined>;
    byId(id: string): Promise<PersonalCredentialRecord | undefined>;
    list(
      page?: PageRequest & { workspaceId?: string; userId?: string },
    ): Promise<Page<PersonalCredentialRecord>>;
    /**
     * Adds it or replaces the one there, under the same id: `expect` is the id and revision that were read, or null when
     * there was none, and `id` is the one the secret was sealed for (the same as `expect.id`). Conflict when that changed,
     * when the workspace is not personal or of another store, or when the person is disabled or has no grant.
     */
    set(
      input: Omit<PersonalCredentialRecord, 'revision' | 'createdAt' | 'updatedAt'>,
      expect: { readonly id: string; readonly revision: number } | null,
      now: number,
      opts?: MutationOptions,
    ): Promise<PersonalCredentialRecord>;
    /** Returns whether there was one; without one nothing is written. */
    delete(id: string, opts?: MutationOptions): Promise<boolean>;
    /** As in `credentials`: for rotation of the master key. */
    rewrap(id: string, sealed: SealedSecret, expect: SealedSecret): Promise<boolean>;
    listNotWrappedWith(kv: number, page?: PageRequest): Promise<Page<PersonalCredentialRecord>>;
  };
  readonly stores: {
    create(input: { name: string; url: string }, now: number, opts?: MutationOptions): Promise<StoreRecord>;
    get(id: string): Promise<StoreRecord | undefined>;
    byName(name: string): Promise<StoreRecord | undefined>;
    list(page?: PageRequest): Promise<Page<StoreRecord>>;
    /** Refused (conflict) while a credential or workspace uses it. */
    delete(id: string, opts?: MutationOptions): Promise<void>;
  };
  readonly credentials: {
    /** `id` is chosen by the caller (`newId('crd')`) so the secret can be sealed with it as associated data first. */
    create(
      input: Omit<CredentialRecord, 'createdAt' | 'revision'>,
      now: number,
      opts?: MutationOptions,
    ): Promise<CredentialRecord>;
    get(id: string): Promise<CredentialRecord | undefined>;
    list(page?: PageRequest & { storeId?: string }): Promise<Page<CredentialRecord>>;
    /** A new secret: `revision` goes up. */
    replace(
      id: string,
      next: Pick<CredentialRecord, 'sealed' | 'hint' | 'username' | 'validation'>,
      opts?: MutationOptions,
    ): Promise<CredentialRecord>;
    /**
     * Rotation of the master key: the same secret wrapped again, applied only while the stored value is `expect`.
     * `revision` stays. `false`: it changed meanwhile and nothing was written.
     */
    rewrap(id: string, sealed: SealedSecret, expect: SealedSecret): Promise<boolean>;
    /** Only while the stored revision is this one. Returns whether it applied. */
    setValidation(
      id: string,
      revision: number,
      validation: CredentialValidation,
      opts?: MutationOptions,
    ): Promise<boolean>;
    /** Credentials wrapped with another master key version than `kv`, keyset paged (rotation). */
    listNotWrappedWith(kv: number, page?: PageRequest): Promise<Page<CredentialRecord>>;
    /** Refused (conflict) while a workspace uses it. */
    delete(id: string, opts?: MutationOptions): Promise<void>;
  };
  readonly workspaces: {
    /** Refused (conflict) when the credential belongs to another store, or does not fit the mode. */
    create(
      input: Omit<WorkspaceRecord, 'id' | 'createdAt'>,
      now: number,
      opts?: MutationOptions,
    ): Promise<WorkspaceRecord>;
    get(id: string): Promise<WorkspaceRecord | undefined>;
    bySlug(slug: string): Promise<WorkspaceRecord | undefined>;
    list(page?: PageRequest): Promise<Page<WorkspaceRecord>>;
    /** Another credential must belong to the same store, and drops the stored profiles. Shared workspaces only. */
    update(
      id: string,
      patch: Partial<
        Pick<
          WorkspaceRecord,
          | 'name'
          | 'packs'
          | 'customerData'
          | 'credentialId'
          | 'writes'
          | 'writesExperimental'
          | 'writeApproval'
        >
      > & {
        storeView?: string | null;
        /** Field by field: absent keeps, `null` removes. */
        quotas?: QuotaPatch<QuotaSettings>;
        storeAdminUrl?: string | null;
      },
      /** With `ifQuotas`, only while the quotas are still these: otherwise conflict, and nothing is written. */
      opts?: MutationOptions & { ifQuotas?: { workspace: QuotaSettings | undefined } },
    ): Promise<WorkspaceRecord>;
    /** With its grants, personal credentials, extensions and profiles; revokes its device tokens. One batch. */
    delete(id: string, now: number, opts?: MutationOptions): Promise<void>;
  };
  /** Installed versions, for the whole server. Installing turns nothing on. */
  readonly extensions: {
    /**
     * Of a manifest. Conflict when this digest is installed, this version of the extension with another digest, or the
     * id is of a code extension.
     */
    install(
      input: Omit<ExtensionVersionRecord, 'installedAt' | 'kind'>,
      now: number,
      opts?: MutationOptions,
    ): Promise<ExtensionVersionRecord>;
    /**
     * Records what a deployment holds, at its start, all of it or nothing. Several may do so at once: a version
     * number keeps the declaration that was recorded first, and an id is of manifests or of code, never both. One
     * query when nothing is new. Writes one audit row for each declaration it adds.
     */
    recordCode(
      inputs: ReadonlyArray<Omit<ExtensionVersionRecord, 'installedAt' | 'installedBy' | 'kind'>>,
      now: number,
      /** `restore`: writes back what was removed, and leaves the number that a record shows. */
      opts?: { readonly restore?: boolean },
    ): Promise<RecordedCode>;
    /** Whether the id was ever recorded as code, also when no record of it is left. */
    wasCode(extensionId: string): Promise<boolean>;
    byDigest(digest: string): Promise<ExtensionVersionRecord | undefined>;
    /** Those that are installed, in any order: at most as many as one workspace may have on. */
    byDigests(digests: readonly string[]): Promise<readonly ExtensionVersionRecord[]>;
    /** Without the text of the manifests. */
    list(
      page?: PageRequest & { extensionId?: string },
    ): Promise<Page<Omit<ExtensionVersionRecord, 'manifest'>>>;
    /** Refused (conflict) while a workspace uses it, now or as the version to go back to. */
    uninstall(digest: string, opts?: MutationOptions): Promise<void>;
  };
  readonly workspaceExtensions: {
    /** At most 50 per workspace, so without pages. Sorted by id. */
    list(workspaceId: string): Promise<readonly WorkspaceExtensionRecord[]>;
    /** The workspaces that run this very version, by name; at most 100. */
    byDigest(digest: string): Promise<ReadonlyArray<{ readonly id: string; readonly name: string }>>;
    /**
     * Switches an extension on, or moves it to another installed version (the old one becomes `previousDigest`).
     * `expect`: the digest it has now, or null when it is off; another one is a conflict and nothing is written.
     */
    set(
      input: { workspaceId: string; digest: string; expect: string | null },
      now: number,
      opts?: MutationOptions,
    ): Promise<WorkspaceExtensionRecord>;
    /** Allows or forbids its changes, only for the version the caller saw; another one is a conflict. */
    setWrites(
      input: { workspaceId: string; extensionId: string; digest: string; writes: boolean },
      opts?: MutationOptions,
    ): Promise<WorkspaceExtensionRecord>;
    /** Switches it off and takes it from every grant of the workspace, in one batch. */
    remove(workspaceId: string, extensionId: string, opts?: MutationOptions): Promise<void>;
  };
  /** What a store looked like (ADR-0013), per workspace and credential (shared or personal). Opaque JSON text of core
   * `StoreProfile`. */
  readonly profiles: {
    /** Only one that was written with this credential and revision. */
    get(workspaceId: string, credentialId: string, revision: number): Promise<string | undefined>;
    put(
      input: { workspaceId: string; credentialId: string; revision: number; profile: string },
      now: number,
    ): Promise<void>;
  };
  readonly grants: {
    /**
     * Conflict when the user has a grant on the workspace, or an extension is not on there. A grant made again takes
     * the own quotas of the removed one, under those of `input`, and its counts. With `ifQuotas`, only while the
     * quotas of the workspace and of the removed grant are still these.
     */
    create(
      input: Omit<GrantRecord, 'id' | 'createdAt'>,
      now: number,
      opts?: MutationOptions & {
        ifQuotas?: { workspace: QuotaSettings | undefined; removed: GrantQuotaSettings | undefined };
      },
    ): Promise<GrantRecord>;
    /** The own quotas of the grant this person had on the workspace, when it was removed with some. */
    removedQuotas(workspaceId: string, userId: string): Promise<GrantQuotaSettings | undefined>;
    get(id: string): Promise<GrantRecord | undefined>;
    list(page?: PageRequest & { workspaceId?: string; userId?: string }): Promise<Page<GrantRecord>>;
    /** `extensions` replaces the whole list; conflict when one is not on in the workspace. */
    update(
      id: string,
      patch: Partial<Pick<GrantRecord, 'packs' | 'extensions' | 'customerData' | 'writes'>> & {
        storeLimit?: StoreLimitRecord | null;
        quotas?: QuotaPatch<GrantQuotaSettings>;
      },
      /** With `ifQuotas`, only while those of the workspace and of the grant are still these. */
      opts?: MutationOptions & {
        ifQuotas?: { workspace: QuotaSettings | undefined; grant: GrantQuotaSettings | undefined };
      },
    ): Promise<GrantRecord>;
    /** Revokes the user's device tokens for that workspace and deletes their personal credential, in the same batch. */
    delete(id: string, now: number, opts?: MutationOptions): Promise<void>;
  };
  readonly tokens: {
    /**
     * With `maxLive`, the token is made only while the user holds fewer live tokens of this kind, counted in the
     * same statement as the insert; otherwise `StorageError('conflict')` and no audit row. With `entitled` also only
     * while the user is enabled and holds a grant on the workspace, or for an admin token is an owner or admin.
     */
    create(
      input: Omit<TokenRecord, 'id' | 'createdAt' | 'revokedAt' | 'lastUsedAt'>,
      now: number,
      opts?: MutationOptions & { maxLive?: number; entitled?: boolean },
    ): Promise<TokenRecord>;
    get(id: string): Promise<TokenRecord | undefined>;
    byHash(hash: string): Promise<TokenRecord | undefined>;
    list(
      page?: PageRequest & { userId?: string; workspaceId?: string; kind?: TokenKind },
    ): Promise<Page<TokenRecord>>;
    /** Deletes tokens that were revoked, or expired, before `before`; at most `max`; returns how many. */
    purge(before: number, max: number): Promise<number>;
    /** Live (not revoked, not expired) tokens of a user, for the per-user cap. */
    countLive(userId: string, kind: TokenKind, now: number): Promise<number>;
    revoke(id: string, now: number, opts?: MutationOptions): Promise<void>;
    /** Best effort, at most once a minute per token (callers throttle); never fails a request. */
    touch(id: string, now: number): Promise<void>;
  };
  readonly audit: {
    append(row: NewAuditRecord): Promise<AuditRecord>;
    /** Appends the row unless it is there: for a retry after a batch that may have been applied (same request, action and time). */
    appendOnce(row: NewAuditRecord): Promise<void>;
    /** Newest first; `after` continues below a seq. */
    list(
      page?: PageRequest & { workspaceId?: string; userId?: string; extensionId?: string; since?: number },
    ): Promise<Page<AuditRecord>>;
    /** Deletes rows older than `before`, at most `max` per call; returns how many. */
    purge(before: number, max: number): Promise<number>;
  };
  /** Everything one MCP request needs, in one round trip: a live token of this hash for this workspace slug,
   * an enabled user, a grant of that user on that workspace. Undefined when any part is missing. Expiry and
   * revocation are checked by the caller against `now` too (defence in depth). */
  access(tokenHash: string, workspaceSlug: string, now: number): Promise<AccessRow | undefined>;
  readonly config: ConfigStore;
  readonly limits: LimitStore;
  /** OAuth for MCP clients (ADR-0020). */
  readonly oauth: OAuthStore;
  readonly pendingWrites: PendingWriteStore;
  readonly quotas: QuotaStore;
  /** Key-value settings of the server (audit retention days, owner bootstrapped). */
  readonly settings: {
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string, opts?: MutationOptions): Promise<void>;
  };
  close(): Promise<void>;
}
