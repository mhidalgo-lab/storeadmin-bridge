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
