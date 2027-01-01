// SPDX-License-Identifier: Apache-2.0
// Forward-only schema migrations, SQLite dialect (D1 speaks it too). Never edit a released step: add a new one.
// Conventions: booleans 0/1, lists and objects JSON text, times epoch milliseconds, ids opaque text.
// What must never happen (a credential of another store, a grant of an extension that is off, removing a version in
// use) is a foreign key or a CHECK, so that it holds between processes too.

import type { SqlStatement } from './types.ts';

export interface Migration {
  readonly version: number;
  readonly statements: readonly string[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE users (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner','admin','member')),
        created_at INTEGER NOT NULL,
        disabled_at INTEGER
      )`,
      `CREATE UNIQUE INDEX users_email ON users (email)`,
      `CREATE INDEX users_page ON users (created_at, id)`,

      `CREATE TABLE stores (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`,
      `CREATE UNIQUE INDEX stores_name ON stores (name)`,
      `CREATE INDEX stores_page ON stores (created_at, id)`,

      `CREATE TABLE credentials (
        id TEXT PRIMARY KEY NOT NULL,
        store_id TEXT NOT NULL REFERENCES stores (id),
        name TEXT NOT NULL,
        auth_kind TEXT NOT NULL CHECK (auth_kind IN ('oauth','bearer','admin')),
        username TEXT,
        sealed TEXT NOT NULL,
        kv INTEGER NOT NULL,
        hint TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        validation TEXT,
        created_at INTEGER NOT NULL,
        CHECK ((auth_kind = 'admin') = (username IS NOT NULL))
      )`,
      `CREATE UNIQUE INDEX credentials_store_name ON credentials (store_id, name)`,
      // The target of the workspaces key: a workspace names a credential together with its store.
      `CREATE UNIQUE INDEX credentials_id_store ON credentials (id, store_id)`,
      `CREATE INDEX credentials_kv ON credentials (kv, created_at, id)`,
      `CREATE INDEX credentials_page ON credentials (created_at, id)`,

      `CREATE TABLE workspaces (
        id TEXT PRIMARY KEY NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        store_id TEXT NOT NULL REFERENCES stores (id),
        credential_id TEXT NOT NULL,
        store_view TEXT,
        packs TEXT NOT NULL,
        customer_data INTEGER NOT NULL CHECK (customer_data IN (0,1)),
        created_at INTEGER NOT NULL,
        FOREIGN KEY (credential_id, store_id) REFERENCES credentials (id, store_id)
      )`,
      `CREATE UNIQUE INDEX workspaces_slug ON workspaces (slug)`,
      `CREATE INDEX workspaces_store ON workspaces (store_id)`,
      `CREATE INDEX workspaces_credential ON workspaces (credential_id)`,
      `CREATE INDEX workspaces_page ON workspaces (created_at, id)`,

      // installed_by has no foreign key: it is history.
      `CREATE TABLE extension_versions (
        digest TEXT PRIMARY KEY NOT NULL,
        extension_id TEXT NOT NULL,
        version TEXT NOT NULL,
        title TEXT NOT NULL,
        manifest TEXT NOT NULL,
        installed_at INTEGER NOT NULL,
        installed_by TEXT
      )`,
      `CREATE UNIQUE INDEX extension_versions_version ON extension_versions (extension_id, version)`,
      `CREATE UNIQUE INDEX extension_versions_digest_id ON extension_versions (digest, extension_id)`,
      `CREATE INDEX extension_versions_page ON extension_versions (installed_at, digest)`,

      `CREATE TABLE workspace_extensions (
        workspace_id TEXT NOT NULL REFERENCES workspaces (id),
        extension_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        previous_digest TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, extension_id),
        FOREIGN KEY (digest, extension_id) REFERENCES extension_versions (digest, extension_id),
        FOREIGN KEY (previous_digest, extension_id) REFERENCES extension_versions (digest, extension_id)
      )`,
      `CREATE INDEX workspace_extensions_digest ON workspace_extensions (digest)`,
      `CREATE INDEX workspace_extensions_previous ON workspace_extensions (previous_digest)`,

      `CREATE TABLE grants (
        id TEXT PRIMARY KEY NOT NULL,
        workspace_id TEXT NOT NULL REFERENCES workspaces (id),
        user_id TEXT NOT NULL REFERENCES users (id),
        packs TEXT NOT NULL,
        customer_data INTEGER NOT NULL CHECK (customer_data IN (0,1)),
        websites TEXT,
        store_views TEXT,
        created_at INTEGER NOT NULL,
        CHECK ((websites IS NULL) = (store_views IS NULL)),
        CHECK (websites IS NULL OR json_array_length(websites) + json_array_length(store_views) > 0)
      )`,
      `CREATE UNIQUE INDEX grants_workspace_user ON grants (workspace_id, user_id)`,
      `CREATE UNIQUE INDEX grants_id_workspace ON grants (id, workspace_id)`,
      `CREATE INDEX grants_user ON grants (user_id)`,
      `CREATE INDEX grants_page ON grants (created_at, id)`,

      // A table, not a list in the grant: the key to workspace_extensions is what keeps an extension that is off
      // out of every grant.
      `CREATE TABLE grant_extensions (
        grant_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        extension_id TEXT NOT NULL,
        PRIMARY KEY (grant_id, extension_id),
        FOREIGN KEY (grant_id, workspace_id) REFERENCES grants (id, workspace_id),
        FOREIGN KEY (workspace_id, extension_id) REFERENCES workspace_extensions (workspace_id, extension_id)
      )`,
      `CREATE INDEX grant_extensions_workspace ON grant_extensions (workspace_id, extension_id)`,

      // workspace_id has no foreign key on purpose: deleting a workspace revokes its tokens and keeps them for history.
      `CREATE TABLE tokens (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('device','admin')),
        user_id TEXT NOT NULL REFERENCES users (id),
        workspace_id TEXT,
        name TEXT NOT NULL,
        hash TEXT NOT NULL,
        issued_by TEXT,
        customer_data INTEGER NOT NULL DEFAULT 0 CHECK (customer_data IN (0,1)),
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER,
        last_used_at INTEGER,
        CHECK ((kind = 'device') = (workspace_id IS NOT NULL))
      )`,
      `CREATE UNIQUE INDEX tokens_hash ON tokens (hash)`,
      `CREATE INDEX tokens_user ON tokens (user_id, kind)`,
      `CREATE INDEX tokens_workspace ON tokens (workspace_id)`,
      `CREATE INDEX tokens_page ON tokens (created_at, id)`,

      `CREATE TABLE store_profiles (
        workspace_id TEXT PRIMARY KEY NOT NULL REFERENCES workspaces (id),
        credential_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        profile TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,

      `CREATE TABLE audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('tool','admin','auth')),
        action TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('ok','error','refused')),
        user_id TEXT,
        token_id TEXT,
        workspace_id TEXT,
        target_id TEXT,
        extension_id TEXT,
        extension_version TEXT,
        extension_digest TEXT,
        previous_digest TEXT,
        arg_names TEXT,
        error_code TEXT,
        upstream_requests INTEGER,
        duration_ms INTEGER,
        request_id TEXT
      )`,
      `CREATE INDEX audit_at ON audit (at)`,
      `CREATE INDEX audit_workspace ON audit (workspace_id, seq)`,
      `CREATE INDEX audit_user ON audit (user_id, seq)`,
      `CREATE INDEX audit_extension ON audit (extension_id, seq)`,

      `CREATE TABLE settings (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      )`,

      // Shared limits. window_ms is kept so that expired windows can be purged.
      `CREATE TABLE limit_windows (
        key TEXT PRIMARY KEY NOT NULL,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL,
        allowed INTEGER NOT NULL,
        window_ms INTEGER NOT NULL
      )`,
      `CREATE TABLE limit_leases (
        id TEXT PRIMARY KEY NOT NULL,
        key TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE INDEX limit_leases_key ON limit_leases (key, expires_at)`,
      `CREATE TABLE limit_backoff (
        key TEXT PRIMARY KEY NOT NULL,
        until INTEGER NOT NULL
      )`,
    ],
  },
  {
    // ADR-0019: identities and sessions (sign-in), personal workspaces and the logins people add to them.
    version: 2,
    statements: [
      // One identity per person, and one person per identity.
      `CREATE TABLE identities (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL REFERENCES users (id),
        provider TEXT NOT NULL CHECK (provider IN ('google','github','oidc','cf-access')),
        subject TEXT NOT NULL,
        email TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_sign_in_at INTEGER
      )`,
      `CREATE UNIQUE INDEX identities_provider_subject ON identities (provider, subject)`,
      `CREATE UNIQUE INDEX identities_user ON identities (user_id)`,
      // The target of the sessions key: a session names an identity together with its person.
      `CREATE UNIQUE INDEX identities_id_user ON identities (id, user_id)`,

      // Only the SHA-256 of the cookie's secret is stored.
      `CREATE TABLE sessions (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL REFERENCES users (id),
        identity_id TEXT NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('google','github','oidc','cf-access')),
        secret_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        authenticated_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        FOREIGN KEY (identity_id, user_id) REFERENCES identities (id, user_id)
      )`,
      `CREATE INDEX sessions_user ON sessions (user_id, created_at, id)`,
      `CREATE INDEX sessions_identity ON sessions (identity_id)`,
      `CREATE INDEX sessions_expiry ON sessions (expires_at)`,
      `CREATE INDEX sessions_seen ON sessions (last_seen_at)`,

      // SQLite cannot drop a NOT NULL, so workspaces is rebuilt. Foreign keys are enforced on D1 and on the Node
      // driver. Dropping a referenced table with `PRAGMA defer_foreign_keys` does not work (the implicit DELETE of
      // the DROP counts violations that the renamed copy never clears, so the commit fails), and the pragma that
      // switches enforcement off does nothing inside a transaction. So the child rows are set aside and deleted,
      // the table is rebuilt while nothing references it, and the rows go back after the rename. No pragma, so the
      // same batch runs on both drivers.
      `CREATE TABLE grant_extensions_save AS SELECT grant_id, workspace_id, extension_id FROM grant_extensions`,
      `CREATE TABLE grants_save AS SELECT id, workspace_id, user_id, packs, customer_data, websites, store_views, created_at FROM grants`,
      `CREATE TABLE workspace_extensions_save AS SELECT workspace_id, extension_id, digest, previous_digest, updated_at FROM workspace_extensions`,
      `DELETE FROM grant_extensions`,
      `DELETE FROM grants`,
      `DELETE FROM workspace_extensions`,
      // A cache, read again from the stores. Its key changes: one profile per workspace and credential.
      `DROP TABLE store_profiles`,
      `CREATE TABLE workspaces_new (
        id TEXT PRIMARY KEY NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        store_id TEXT NOT NULL REFERENCES stores (id),
        mode TEXT NOT NULL DEFAULT 'shared' CHECK (mode IN ('shared','personal')),
        credential_id TEXT,
        store_view TEXT,
        packs TEXT NOT NULL,
        customer_data INTEGER NOT NULL CHECK (customer_data IN (0,1)),
        created_at INTEGER NOT NULL,
        CHECK ((mode = 'shared') = (credential_id IS NOT NULL)),
        FOREIGN KEY (credential_id, store_id) REFERENCES credentials (id, store_id)
      )`,
      `INSERT INTO workspaces_new (id, slug, name, store_id, credential_id, store_view, packs, customer_data, created_at)
        SELECT id, slug, name, store_id, credential_id, store_view, packs, customer_data, created_at FROM workspaces`,
      `DROP TABLE workspaces`,
      `ALTER TABLE workspaces_new RENAME TO workspaces`,
      `CREATE UNIQUE INDEX workspaces_slug ON workspaces (slug)`,
      `CREATE INDEX workspaces_store ON workspaces (store_id)`,
      `CREATE INDEX workspaces_credential ON workspaces (credential_id)`,
      `CREATE INDEX workspaces_page ON workspaces (created_at, id)`,
      // The target of the personal_credentials key: only a personal workspace, and only its store.
      `CREATE UNIQUE INDEX workspaces_id_store_mode ON workspaces (id, store_id, mode)`,
      `INSERT INTO workspace_extensions (workspace_id, extension_id, digest, previous_digest, updated_at)
        SELECT workspace_id, extension_id, digest, previous_digest, updated_at FROM workspace_extensions_save`,
      `INSERT INTO grants (id, workspace_id, user_id, packs, customer_data, websites, store_views, created_at)
        SELECT id, workspace_id, user_id, packs, customer_data, websites, store_views, created_at FROM grants_save`,
      `INSERT INTO grant_extensions (grant_id, workspace_id, extension_id)
        SELECT grant_id, workspace_id, extension_id FROM grant_extensions_save`,
      `DROP TABLE grant_extensions_save`,
      `DROP TABLE grants_save`,
      `DROP TABLE workspace_extensions_save`,

      // The login of one person, apart from the shared credentials. `mode` is constant: it is there for the key.
      `CREATE TABLE personal_credentials (
        id TEXT PRIMARY KEY NOT NULL,
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        store_id TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'personal' CHECK (mode = 'personal'),
        auth_kind TEXT NOT NULL CHECK (auth_kind IN ('oauth','bearer','login')),
        username TEXT,
        sealed TEXT NOT NULL,
        kv INTEGER NOT NULL,
        hint TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        validation TEXT,
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK ((auth_kind = 'login') = (username IS NOT NULL)),
        CHECK (auth_kind = 'login' OR expires_at IS NULL),
        FOREIGN KEY (workspace_id, store_id, mode) REFERENCES workspaces (id, store_id, mode),
        FOREIGN KEY (workspace_id, user_id) REFERENCES grants (workspace_id, user_id)
      )`,
      `CREATE UNIQUE INDEX personal_credentials_workspace_user ON personal_credentials (workspace_id, user_id)`,
      `CREATE INDEX personal_credentials_user ON personal_credentials (user_id)`,
      `CREATE INDEX personal_credentials_kv ON personal_credentials (kv, created_at, id)`,
      `CREATE INDEX personal_credentials_page ON personal_credentials (created_at, id)`,

      // No key on credential_id: it is a shared or a personal credential.
      `CREATE TABLE store_profiles (
        workspace_id TEXT NOT NULL REFERENCES workspaces (id),
        credential_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        profile TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, credential_id)
      )`,
      `CREATE INDEX store_profiles_credential ON store_profiles (credential_id)`,

      // For tokens.purge.
      `CREATE INDEX tokens_revoked ON tokens (revoked_at)`,
      `CREATE INDEX tokens_expiry ON tokens (expires_at)`,
    ],
  },
  {
    // ADR-0020: the clients, codes and tokens of the authorization server, and the client of an app's device.
    version: 3,
    statements: [
      `CREATE TABLE oauth_clients (
        id TEXT PRIMARY KEY NOT NULL,
        client_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('cimd','dcr')),
        name TEXT,
        redirect_uris TEXT NOT NULL,
        auth_method TEXT NOT NULL CHECK (auth_method IN ('none','client_secret_basic','client_secret_post')),
        secret_hash TEXT,
        fetched_at INTEGER,
        stale_at INTEGER,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        disabled_at INTEGER
      )`,
      `CREATE UNIQUE INDEX oauth_clients_client_id ON oauth_clients (client_id)`,
      `CREATE INDEX oauth_clients_page ON oauth_clients (created_at, id)`,
      `CREATE INDEX oauth_clients_kind_page ON oauth_clients (kind, created_at, id)`,

      `CREATE TABLE oauth_codes (
        hash TEXT PRIMARY KEY NOT NULL,
        device_id TEXT NOT NULL REFERENCES tokens (id),
        client_row_id TEXT NOT NULL REFERENCES oauth_clients (id),
        redirect_uri TEXT NOT NULL,
        resource TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      )`,
      `CREATE INDEX oauth_codes_device ON oauth_codes (device_id)`,
      `CREATE INDEX oauth_codes_client ON oauth_codes (client_row_id)`,
      `CREATE INDEX oauth_codes_expiry ON oauth_codes (expires_at)`,

      `CREATE TABLE oauth_tokens (
        hash TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
        device_id TEXT NOT NULL REFERENCES tokens (id),
        client_row_id TEXT NOT NULL REFERENCES oauth_clients (id),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        rotated_at INTEGER,
        grace_sealed TEXT,
        grace_until INTEGER
      )`,
      `CREATE INDEX oauth_tokens_device ON oauth_tokens (device_id)`,
      `CREATE INDEX oauth_tokens_client ON oauth_tokens (client_row_id)`,
      `CREATE INDEX oauth_tokens_expiry ON oauth_tokens (expires_at)`,
      // Only the few rows that still hold a sealed pair, for the purge that clears them.
      `CREATE INDEX oauth_tokens_grace ON oauth_tokens (grace_until) WHERE grace_sealed IS NOT NULL`,

      // Set on the device a consent makes; NULL on personal and admin tokens.
      `ALTER TABLE tokens ADD COLUMN oauth_client_id TEXT REFERENCES oauth_clients (id)`,
      `CREATE INDEX tokens_oauth_client ON tokens (oauth_client_id)`,
    ],
  },
  {
    // ADR-0022: the kinds of Adobe credentials. SQLite cannot change a CHECK, so both credential tables are rebuilt.
    version: 4,
    statements: [
      // Only workspaces refers to credentials. Its shared rows let go of theirs while the table is rebuilt (see step 2
      // for why nothing may refer to a table that is dropped): as personal ones they pass the CHECK, and no login can
      // appear for them inside this transaction.
      `CREATE TABLE workspaces_save AS SELECT id, credential_id FROM workspaces WHERE mode = 'shared'`,
      `UPDATE workspaces SET mode = 'personal', credential_id = NULL WHERE mode = 'shared'`,
      `CREATE TABLE credentials_new (
        id TEXT PRIMARY KEY NOT NULL,
        store_id TEXT NOT NULL REFERENCES stores (id),
        name TEXT NOT NULL,
        auth_kind TEXT NOT NULL CHECK (auth_kind IN ('oauth','bearer','admin','ims','ims-app')),
        username TEXT,
        sealed TEXT NOT NULL,
        kv INTEGER NOT NULL,
        hint TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        validation TEXT,
        created_at INTEGER NOT NULL,
        CHECK ((auth_kind = 'admin') = (username IS NOT NULL))
      )`,
      `INSERT INTO credentials_new (id, store_id, name, auth_kind, username, sealed, kv, hint, revision, validation, created_at)
        SELECT id, store_id, name, auth_kind, username, sealed, kv, hint, revision, validation, created_at FROM credentials`,
      `DROP TABLE credentials`,
      `ALTER TABLE credentials_new RENAME TO credentials`,
      `CREATE UNIQUE INDEX credentials_store_name ON credentials (store_id, name)`,
      `CREATE UNIQUE INDEX credentials_id_store ON credentials (id, store_id)`,
      `CREATE INDEX credentials_kv ON credentials (kv, created_at, id)`,
      `CREATE INDEX credentials_page ON credentials (created_at, id)`,
      // One Adobe app per store: the sign-in of a person has no way to choose.
      `CREATE UNIQUE INDEX credentials_store_ims_app ON credentials (store_id) WHERE auth_kind = 'ims-app'`,
      `UPDATE workspaces SET mode = 'shared', credential_id = (SELECT s.credential_id FROM workspaces_save s WHERE s.id = workspaces.id)
        WHERE id IN (SELECT id FROM workspaces_save)`,
      `DROP TABLE workspaces_save`,

      // An Adobe app is for the sign-in of people, never the credential of a workspace. A later step that rebuilds
      // either table drops these two first and creates them again: dropping workspaces takes them with it, and a
      // rename fails while one of them names a table that is gone.
      `CREATE TRIGGER workspaces_insert_no_ims_app BEFORE INSERT ON workspaces
        WHEN EXISTS (SELECT 1 FROM credentials WHERE id = NEW.credential_id AND auth_kind = 'ims-app')
        BEGIN SELECT RAISE(ABORT, 'an ims-app credential cannot sign in for a workspace'); END`,
      `CREATE TRIGGER workspaces_update_no_ims_app BEFORE UPDATE OF credential_id ON workspaces
        WHEN EXISTS (SELECT 1 FROM credentials WHERE id = NEW.credential_id AND auth_kind = 'ims-app')
        BEGIN SELECT RAISE(ABORT, 'an ims-app credential cannot sign in for a workspace'); END`,

      // Nothing refers to personal_credentials.
      `CREATE TABLE personal_credentials_new (
        id TEXT PRIMARY KEY NOT NULL,
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        store_id TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'personal' CHECK (mode = 'personal'),
        auth_kind TEXT NOT NULL CHECK (auth_kind IN ('oauth','bearer','login','ims-login')),
        username TEXT,
        sealed TEXT NOT NULL,
        kv INTEGER NOT NULL,
        hint TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        validation TEXT,
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK ((auth_kind = 'login') = (username IS NOT NULL)),
        CHECK (auth_kind IN ('login','ims-login') OR expires_at IS NULL),
        FOREIGN KEY (workspace_id, store_id, mode) REFERENCES workspaces (id, store_id, mode),
        FOREIGN KEY (workspace_id, user_id) REFERENCES grants (workspace_id, user_id)
      )`,
      `INSERT INTO personal_credentials_new (id, workspace_id, user_id, store_id, mode, auth_kind, username, sealed, kv, hint,
        revision, validation, expires_at, created_at, updated_at)
        SELECT id, workspace_id, user_id, store_id, mode, auth_kind, username, sealed, kv, hint,
        revision, validation, expires_at, created_at, updated_at FROM personal_credentials`,
      `DROP TABLE personal_credentials`,
      `ALTER TABLE personal_credentials_new RENAME TO personal_credentials`,
      `CREATE UNIQUE INDEX personal_credentials_workspace_user ON personal_credentials (workspace_id, user_id)`,
      `CREATE INDEX personal_credentials_user ON personal_credentials (user_id)`,
      `CREATE INDEX personal_credentials_kv ON personal_credentials (kv, created_at, id)`,
      `CREATE INDEX personal_credentials_page ON personal_credentials (created_at, id)`,
    ],
  },
  {
    // ADR-0023: changes that a person approves. Every switch is off for what exists already.
    version: 5,
    statements: [
      `ALTER TABLE workspaces ADD COLUMN writes INTEGER NOT NULL DEFAULT 0 CHECK (writes IN (0,1))`,
      `ALTER TABLE workspaces ADD COLUMN writes_experimental INTEGER NOT NULL DEFAULT 0 CHECK (writes_experimental IN (0,1))`,
      `ALTER TABLE workspaces ADD COLUMN write_approval TEXT NOT NULL DEFAULT 'panel' CHECK (write_approval IN ('panel','client'))`,
      `ALTER TABLE workspace_extensions ADD COLUMN writes INTEGER NOT NULL DEFAULT 0 CHECK (writes IN (0,1))`,
      `ALTER TABLE grants ADD COLUMN writes INTEGER NOT NULL DEFAULT 0 CHECK (writes IN (0,1))`,
      `ALTER TABLE tokens ADD COLUMN writes INTEGER NOT NULL DEFAULT 0 CHECK (writes IN (0,1))`,
      // Another version may write something else: an owner allows it anew. Here and not only in the code, because during
      // a deploy a server of the version before, which does not know the column, can still change the digest.
      `CREATE TRIGGER workspace_extensions_new_version AFTER UPDATE OF digest ON workspace_extensions
        WHEN NEW.digest <> OLD.digest AND NEW.writes <> 0
        BEGIN
          UPDATE workspace_extensions SET writes = 0
            WHERE workspace_id = NEW.workspace_id AND extension_id = NEW.extension_id;
        END`,
      // What a person decides on. No keys to the records it names: deleting one of those ends or removes its rows in the
      // same batch, and every state change checks them again.
      `CREATE TABLE pending_writes (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        token_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        pack TEXT NOT NULL,
        extension_id TEXT,
        extension_digest TEXT,
        experimental INTEGER NOT NULL CHECK (experimental IN (0,1)),
        connection TEXT NOT NULL,
        operation TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        summary TEXT NOT NULL,
        changes_json TEXT NOT NULL,
        confirmations_json TEXT NOT NULL,
        notes_json TEXT NOT NULL,
        targets_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','approved','declined','executing','done')),
        approved_via TEXT CHECK (approved_via IN ('client','panel')),
        outcome TEXT CHECK (outcome IN ('ok','error','unknown')),
        error_code TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        ended_at INTEGER,
        CHECK ((extension_id IS NULL) = (extension_digest IS NULL))
      )`,
      `CREATE INDEX pending_writes_person ON pending_writes (user_id, status, created_at)`,
      `CREATE INDEX pending_writes_token ON pending_writes (token_id)`,
      `CREATE INDEX pending_writes_workspace ON pending_writes (workspace_id)`,
      `CREATE INDEX pending_writes_grant ON pending_writes (grant_id)`,
      `CREATE INDEX pending_writes_expiry ON pending_writes (expires_at)`,
      `CREATE INDEX pending_writes_ended ON pending_writes (ended_at)`,
    ],
  },
  {
    // ADR-0028: quotas of workspaces and grants, and what each grant used in a day. No key to the grant: rows of a
    // removed one hold an id and counts, and go when their month is over.
    version: 6,
    statements: [
      `ALTER TABLE workspaces ADD COLUMN quotas TEXT`,
      `ALTER TABLE grants ADD COLUMN quotas TEXT`,
      `CREATE TABLE quota_usage (
        grant_id TEXT NOT NULL,
        day INTEGER NOT NULL,
        calls INTEGER NOT NULL CHECK (calls >= 0),
        upstream INTEGER NOT NULL CHECK (upstream >= 0),
        PRIMARY KEY (grant_id, day)
      )`,
      `CREATE INDEX quota_usage_day ON quota_usage (day)`,
    ],
  },
  {
    // ADR-0026: where the Admin of a workspace's store is, for links. NULL: no links.
    version: 7,
    statements: [`ALTER TABLE workspaces ADD COLUMN store_admin_url TEXT`],
  },
  {
    // ADR-0024: code extensions that a deployment holds, recorded beside the installed manifests. The releases say which
    // declaration each version number had: a digest leaves the version out, so the table of versions cannot.
    version: 8,
    statements: [
      `ALTER TABLE extension_versions ADD COLUMN kind TEXT NOT NULL DEFAULT 'manifest' CHECK (kind IN ('manifest','code'))`,
      `CREATE TABLE code_extension_releases (
        extension_id TEXT NOT NULL,
        version TEXT NOT NULL,
        digest TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (extension_id, version)
      )`,
    ],
  },
];

export const SCHEMA_VERSION: number = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

export const MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY NOT NULL,
  applied_at INTEGER NOT NULL
)`;

export function migrationBatch(m: Migration, appliedAt: number): SqlStatement[] {
  return [
    ...m.statements.map((sql): SqlStatement => ({ sql })),
    {
      sql: 'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
      params: [m.version, appliedAt],
    },
  ];
}
