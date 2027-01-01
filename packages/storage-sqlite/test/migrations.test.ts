// SPDX-License-Identifier: Apache-2.0

import { createSqlStorage, MIGRATIONS, SCHEMA_VERSION, StorageError } from '@storeadmin-bridge/storage';
import { describe, expect, it } from 'vitest';
import { describeUpgradeContract } from '../../storage/test/upgrade-contract.ts';
import { openSqliteDriver } from '../src/index.ts';

const names = async (d: ReturnType<typeof openSqliteDriver>, type: string): Promise<string[]> =>
  (
    await d.all({
      sql: 'SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE ? ORDER BY name',
      params: [type, 'sqlite_%'],
    })
  ).map((r) => String(r['name']));

describe('migrations', () => {
  it('are numbered 1..n without gaps', () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    expect(SCHEMA_VERSION).toBe(MIGRATIONS.length);
  });

  it('run every step from an empty database and leave the final schema', async () => {
    const d = openSqliteDriver(':memory:');
    const s = createSqlStorage(d);
    expect(await s.migrate()).toEqual({ from: 0, to: SCHEMA_VERSION });
    expect(await s.schemaVersion()).toBe(SCHEMA_VERSION);
    const rows = await d.all({ sql: 'SELECT version FROM schema_migrations ORDER BY version' });
    expect(rows.map((r) => Number(r['version']))).toEqual(MIGRATIONS.map((m) => m.version));
    expect(await names(d, 'table')).toEqual(
      [
        'audit',
        'credentials',
        'grants',
        'stores',
        'extension_versions',
        'workspace_extensions',
        'grant_extensions',
        'store_profiles',
        'limit_backoff',
        'limit_leases',
        'limit_windows',
        'schema_migrations',
        'settings',
        'tokens',
        'users',
        'workspaces',
        'identities',
        'sessions',
        'personal_credentials',
        'oauth_clients',
        'oauth_codes',
        'oauth_tokens',
        'pending_writes',
        'quota_usage',
        'code_extension_releases',
      ].sort(),
    );
    const idx = await names(d, 'index');
    for (const i of [
      'tokens_hash',
      'workspaces_slug',
      'users_email',
      'stores_name',
      'extension_versions_version',
      'credentials_store_name',
      'grants_workspace_user',
      'audit_workspace',
      'audit_user',
      'credentials_kv',
      'identities_provider_subject',
      'identities_user',
      'personal_credentials_workspace_user',
      'tokens_revoked',
      'tokens_expiry',
      'workspaces_id_store_mode',
      'oauth_clients_client_id',
      'oauth_codes_device',
      'oauth_tokens_device',
      'oauth_tokens_grace',
      'tokens_oauth_client',
      'credentials_store_ims_app',
    ]) {
      expect(idx).toContain(i);
    }
    const fk = await d.all({ sql: 'PRAGMA foreign_keys' });
    expect(Number(fk[0]?.['foreign_keys'])).toBe(1);
    await s.close();
  });

  it('applies each step on its own, in order, and is idempotent', async () => {
    const d = openSqliteDriver(':memory:');
    await d.run({
      sql: 'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)',
    });
    for (const m of MIGRATIONS) {
      await d.batch([
        ...m.statements.map((sql) => ({ sql })),
        { sql: 'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', params: [m.version, 0] },
      ]);
    }
    const s = createSqlStorage(d);
    expect(await s.migrate()).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    await s.close();
  });

  it('refuse a database from a newer server', async () => {
    const d = openSqliteDriver(':memory:');
    const s = createSqlStorage(d);
    await s.migrate();
    await d.run({
      sql: 'INSERT INTO schema_migrations (version, applied_at) VALUES (?, 0)',
      params: [SCHEMA_VERSION + 1],
    });
    await expect(s.migrate()).rejects.toBeInstanceOf(StorageError);
    await s.close();
  });

  it('keeps in the schema itself what must never happen', async () => {
    const d = openSqliteDriver(':memory:');
    const s = createSqlStorage(d);
    await s.migrate();
    const sealed = { v: 1, kv: 1, dk: 'a', iv: 'b', ct: 'c' } as const;
    const a = await s.stores.create({ name: 'a', url: 'https://a.example.com/' }, 0);
    const b = await s.stores.create({ name: 'b', url: 'https://b.example.com/' }, 0);
    const cred = await s.credentials.create(
      { id: 'crd_a', storeId: a.id, name: 'ops', authKind: 'bearer', sealed, hint: 'abcd' },
      0,
    );
    const ws = await s.workspaces.create(
      {
        slug: 'w',
        name: 'W',
        storeId: a.id,
        mode: 'shared',
        credentialId: cred.id,
        packs: [],
        customerData: false,
      },
      0,
    );
    const user = await s.users.create({ name: 'Ada', email: 'ada@example.com', role: 'member' }, 0);
    const grant = await s.grants.create(
      { workspaceId: ws.id, userId: user.id, packs: [], extensions: [], customerData: false },
      0,
    );
    for (const sql of [
      `UPDATE workspaces SET store_id = '${b.id}'`,
      `INSERT INTO grant_extensions VALUES ('${grant.id}', '${ws.id}', 'not-on')`,
      `INSERT INTO workspace_extensions (workspace_id, extension_id, digest, previous_digest, updated_at) VALUES ('${ws.id}', 'x', 'sha256:none', NULL, 0)`,
    ])
      await expect(d.run({ sql })).rejects.toThrow(/FOREIGN KEY/);
    await s.close();
  });

  it('lets no login exist outside a personal workspace of its store, with a grant', async () => {
    const d = openSqliteDriver(':memory:');
    const s = createSqlStorage(d);
    await s.migrate();
    const a = await s.stores.create({ name: 'a', url: 'https://a.example.com/' }, 0);
    const b = await s.stores.create({ name: 'b', url: 'https://b.example.com/' }, 0);
    const sealed = { v: 1, kv: 1, dk: 'a', iv: 'b', ct: 'c' } as const;
    await s.credentials.create(
      { id: 'crd_a', storeId: a.id, name: 'ops', authKind: 'bearer', sealed, hint: 'abcd' },
      0,
    );
    const workspace = { name: 'W', storeId: a.id, packs: [], customerData: false } as const;
    const shared = await s.workspaces.create(
      { ...workspace, slug: 's', mode: 'shared', credentialId: 'crd_a' },
      0,
    );
    const personal = await s.workspaces.create({ ...workspace, slug: 'p', mode: 'personal' }, 0);
    const user = await s.users.create({ name: 'Ada', email: 'ada@example.com', role: 'member' }, 0);
    const other = await s.users.create({ name: 'Bo', email: 'bo@example.com', role: 'member' }, 0);
    for (const w of [shared, personal])
      await s.grants.create(
        { workspaceId: w.id, userId: user.id, packs: [], extensions: [], customerData: false },
        0,
      );
    const insert = (ws: string, uid: string, sto: string, mode = 'personal') =>
      d.run({
        sql: `INSERT INTO personal_credentials (id, workspace_id, user_id, store_id, mode, auth_kind, sealed, kv, hint,
          revision, created_at, updated_at) VALUES ('pcr_a', ?, ?, ?, ?, 'bearer', '{}', 1, 'h', 1, 0, 0)`,
        params: [ws, uid, sto, mode],
      });
    await expect(insert(shared.id, user.id, a.id)).rejects.toThrow(/FOREIGN KEY/);
    await expect(insert(shared.id, user.id, a.id, 'shared')).rejects.toThrow(/CHECK/);
    await expect(insert(personal.id, user.id, b.id)).rejects.toThrow(/FOREIGN KEY/);
    await expect(insert(personal.id, other.id, a.id)).rejects.toThrow(/FOREIGN KEY/);
    await insert(personal.id, user.id, a.id);
    await expect(d.run({ sql: 'DELETE FROM grants' })).rejects.toThrow(/FOREIGN KEY/);
    await s.close();
  });
});

describeUpgradeContract('sqlite', async () => openSqliteDriver(':memory:'));
