// SPDX-License-Identifier: Apache-2.0
// The team server's storage contract. Runtime-free: no `node:*`, no driver. Every adapter (node:sqlite
// now, D1 in phase 4) implements the small `SqlDriver` below; the queries, the schema and the migrations are
// written once in this package (SQLite dialect, which D1 speaks too). Records hold our own configuration and counters,
// never data of a store. Secrets are stored sealed and only `@storeadmin-bridge/auth` opens them.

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
export type AuthKind = 'oauth' | 'bearer' | 'admin';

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

/** A workspace is one project's connection, offered at `/w/<slug>/mcp`: one store and one credential of it. */
export interface WorkspaceRecord {
  readonly id: string;
  /** URL segment and connection name, `^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$`; unique. */
  readonly slug: string;
  readonly name: string;
  readonly storeId: string;
  readonly credentialId: string;
  /** Code of the store view used when a call names none. */
  readonly storeView?: string;
  /** Built-in packs the workspace allows. `core` is always on and never listed. */
  readonly packs: readonly string[];
  /** Customer data allowed; shown only when the grant allows it too. */
  readonly customerData: boolean;
  readonly createdAt: number;
}

/** One installed version of an extension. Never changed: another text is another version (ADR-0003). */
export interface ExtensionVersionRecord {
  readonly extensionId: string;
  /** `sha256:...` of core `parseExtension`; unique. */
  readonly digest: string;
  /** The version its author wrote. Unique per extension: the same version with another digest is refused. */
  readonly version: string;
  readonly title: string;
  /** The manifest as it was installed. */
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
  readonly updatedAt: number;
}

/** Codes of websites and store views. A person sees a store view when it, or its website, is in the list. */
export interface StoreLimitRecord {
  readonly websites: readonly string[];
  readonly storeViews: readonly string[];
}

/** Who may use a workspace, and how much of it. One grant per user and workspace. */
export interface GrantRecord {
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
  readonly credential: CredentialRecord;
  /** On in the workspace and granted to the person, with the pinned version. */
  readonly extensions: readonly WorkspaceExtensionRecord[];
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
     * With `keepOneOwner`, a patch that demotes or disables an enabled owner applies only while another enabled owner
     * remains (decided in the same statement as the change; otherwise `StorageError('conflict')`).
     */
    update(
      id: string,
      patch: { name?: string; role?: UserRole; disabledAt?: number | null },
      opts?: MutationOptions & { keepOneOwner?: boolean },
    ): Promise<UserRecord>;
    /**
     * Right to erasure, one batch: revokes the user's tokens, deletes their grants, sets the name to `(erased)`, the
     * email to `erased-<id>@invalid` and `disabledAt` to `now`. Conflict when this would leave no enabled owner.
     * Audit rows keep only the user id.
     */
    erase(id: string, now: number, opts?: MutationOptions): Promise<UserRecord>;
    count(role?: UserRole): Promise<number>;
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
    /** Refused (conflict) when the credential belongs to another store. */
    create(
      input: Omit<WorkspaceRecord, 'id' | 'createdAt'>,
      now: number,
      opts?: MutationOptions,
    ): Promise<WorkspaceRecord>;
    get(id: string): Promise<WorkspaceRecord | undefined>;
    bySlug(slug: string): Promise<WorkspaceRecord | undefined>;
    list(page?: PageRequest): Promise<Page<WorkspaceRecord>>;
    /** Another credential must belong to the same store, and drops the stored profile. */
    update(
      id: string,
      patch: Partial<Pick<WorkspaceRecord, 'name' | 'packs' | 'customerData' | 'credentialId'>> & {
        storeView?: string | null;
      },
      opts?: MutationOptions,
    ): Promise<WorkspaceRecord>;
    /** With its grants, extensions and profile; revokes its device tokens. One batch. */
    delete(id: string, now: number, opts?: MutationOptions): Promise<void>;
  };
  /** Installed versions, for the whole server. Installing turns nothing on. */
  readonly extensions: {
    /** Conflict when this digest is installed, or this version of the extension with another digest. */
    install(
      input: Omit<ExtensionVersionRecord, 'installedAt'>,
      now: number,
      opts?: MutationOptions,
    ): Promise<ExtensionVersionRecord>;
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
    /**
     * Switches an extension on, or moves it to another installed version (the old one becomes `previousDigest`).
     * `expect`: the digest it has now, or null when it is off; another one is a conflict and nothing is written.
     */
    set(
      input: { workspaceId: string; digest: string; expect: string | null },
      now: number,
      opts?: MutationOptions,
    ): Promise<WorkspaceExtensionRecord>;
    /** Switches it off and takes it from every grant of the workspace, in one batch. */
    remove(workspaceId: string, extensionId: string, opts?: MutationOptions): Promise<void>;
  };
  /** What a store looked like (ADR-0013), per workspace. Opaque JSON text of core `StoreProfile`. */
  readonly profiles: {
    /** Only one that was written with this credential and revision. */
    get(workspaceId: string, credentialId: string, revision: number): Promise<string | undefined>;
    put(
      input: { workspaceId: string; credentialId: string; revision: number; profile: string },
      now: number,
    ): Promise<void>;
  };
  readonly grants: {
    /** Conflict when the user has a grant on the workspace, or an extension is not on there. */
    create(
      input: Omit<GrantRecord, 'id' | 'createdAt'>,
      now: number,
      opts?: MutationOptions,
    ): Promise<GrantRecord>;
    get(id: string): Promise<GrantRecord | undefined>;
    list(page?: PageRequest & { workspaceId?: string; userId?: string }): Promise<Page<GrantRecord>>;
    /** `extensions` replaces the whole list; conflict when one is not on in the workspace. */
    update(
      id: string,
      patch: Partial<Pick<GrantRecord, 'packs' | 'extensions' | 'customerData'>> & {
        storeLimit?: StoreLimitRecord | null;
      },
      opts?: MutationOptions,
    ): Promise<GrantRecord>;
    /** Revokes the user's device tokens for that workspace in the same batch. */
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
    /** Live (not revoked, not expired) tokens of a user, for the per-user cap. */
    countLive(userId: string, kind: TokenKind, now: number): Promise<number>;
    revoke(id: string, now: number, opts?: MutationOptions): Promise<void>;
    /** Best effort, at most once a minute per token (callers throttle); never fails a request. */
    touch(id: string, now: number): Promise<void>;
  };
  readonly audit: {
    append(row: NewAuditRecord): Promise<AuditRecord>;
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
  readonly limits: LimitStore;
  /** Key-value settings of the server (audit retention days, owner bootstrapped). */
  readonly settings: {
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string, opts?: MutationOptions): Promise<void>;
  };
  close(): Promise<void>;
}
