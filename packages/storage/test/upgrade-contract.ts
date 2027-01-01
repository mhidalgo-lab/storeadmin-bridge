// SPDX-License-Identifier: Apache-2.0
// A database in use is brought from the released schema to the next one, on every adapter. Data is invented.

import { describe, expect, it } from 'vitest';
import { createSqlStorage, MIGRATIONS, SCHEMA_VERSION, type SqlDriver, StorageError } from '../src/index.ts';
import { mapDbError } from '../src/sql.ts';

/** A database as the release of `version` left it. */
async function released(d: SqlDriver, version: number): Promise<void> {
  await d.run({
    sql: 'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)',
  });
  for (const m of MIGRATIONS.filter((x) => x.version <= version))
    await d.batch([
      ...m.statements.map((sql) => ({ sql })),
      { sql: 'INSERT INTO schema_migrations (version, applied_at) VALUES (?, 0)', params: [m.version] },
    ]);
}

/** Every row of every table, and what the schema says about columns, keys and indexes. */
async function snapshot(d: SqlDriver) {
  const all = (sql: string) => d.all({ sql });
  // D1 keeps tables of its own, which it does not let be read.
  const ours = (await all('SELECT type, name, sql FROM sqlite_master ORDER BY name')).filter(
    (r) => !/^(sqlite_|_cf_)/.test(String(r['name'])) && r['name'] !== 'schema_migrations',
  );
  const tables: Record<string, unknown> = {};
  for (const r of ours.filter((x) => x['type'] === 'table')) {
    const t = String(r['name']);
    tables[t] = {
      rows: await all(`SELECT * FROM ${t} ORDER BY 1, 2`),
      columns: await all(`PRAGMA table_info(${t})`),
      keys: (await all(`PRAGMA foreign_key_list(${t})`))
        .map((k) => `${k['from']}>${k['table']}.${k['to']}`)
        .sort(),
    };
  }
  const named = (type: string) =>
    Object.fromEntries(ours.filter((r) => r['type'] === type).map((r) => [String(r['name']), r['sql']]));
  return { tables, indexes: named('index'), triggers: Object.keys(named('trigger')) };
}

/** What steps 5 to 8 added: switches, pending writes, quotas, the address of the Admin, code extensions. Left out to compare the rest. */
const ADDED = ['writes', 'writes_experimental', 'write_approval', 'quotas', 'store_admin_url'];
/** `kind` is new on installed versions only: tokens had one before. */
const added = (table: string, name: string): boolean =>
  ADDED.includes(name) || (table === 'extension_versions' && name === 'kind');
const oldRows = (table: string, rows: ReadonlyArray<Record<string, unknown>>) =>
  rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !added(table, k))));
function before5(s: Awaited<ReturnType<typeof snapshot>>) {
  const {
    pending_writes: _,
    quota_usage: _q,
    code_extension_releases: _c,
    ...tables
  } = s.tables as Record<
    string,
    { rows: Record<string, unknown>[]; columns: Record<string, unknown>[]; keys: string[] }
  >;
  return {
    ...s,
    tables: Object.fromEntries(
      Object.entries(tables).map(([name, t]) => [
        name,
        {
          ...t,
          rows: oldRows(name, t.rows),
          columns: t.columns.filter((c) => !added(name, String(c['name']))),
        },
      ]),
    ),
    indexes: Object.fromEntries(
      Object.entries(s.indexes).filter(([n]) => !n.startsWith('pending_writes_') && n !== 'quota_usage_day'),
    ),
  };
}

export function describeUpgradeContract(name: string, empty: () => Promise<SqlDriver>): void {
  describe(`upgrade: ${name}`, () => {
    it('refuses a database from a newer server, and leaves it as it was', async () => {
      const d = await empty();
      await released(d, SCHEMA_VERSION);
      await d.run({
        sql: 'INSERT INTO schema_migrations (version, applied_at) VALUES (?, 0)',
        params: [SCHEMA_VERSION + 1],
      });
      const s = createSqlStorage(d);
      await expect(s.migrate()).rejects.toBeInstanceOf(StorageError);
      expect(await s.schemaVersion()).toBe(SCHEMA_VERSION + 1);
      await s.close();
    });

    it('step 2 and later lose nothing of a database filled at version 1', async () => {
      const d = await empty();
      const run = (sql: string) => d.run({ sql });
      const all = (sql: string) => d.all({ sql });
      const [first] = MIGRATIONS;
      await run(
        'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)',
      );
      await d.batch([
        ...(first?.statements ?? []).map((sql) => ({ sql })),
        { sql: 'INSERT INTO schema_migrations (version, applied_at) VALUES (1, 0)' },
      ]);
      const hash = 'a'.repeat(64);
      const digest = (n: number) => `sha256:${String(n).repeat(64)}`;
      const sealed = '{"v":1,"kv":1,"dk":"a","iv":"b","ct":"c"}';
      for (const sql of [
        `INSERT INTO users VALUES ('usr_a', 'Ada', 'ada@example.com', 'owner', 1, NULL)`,
        `INSERT INTO users VALUES ('usr_b', 'Bo', 'bo@example.com', 'member', 2, 3)`,
        `INSERT INTO stores VALUES ('sto_a', 'a', 'https://a.example.com/', 1)`,
        `INSERT INTO credentials VALUES ('crd_a', 'sto_a', 'ops', 'bearer', NULL, '${sealed}', 1, 'abcd', 1, NULL, 1)`,
        `INSERT INTO workspaces VALUES ('wsp_a', 'one', 'One', 'sto_a', 'crd_a', 'en', '["sales"]', 1, 1)`,
        `INSERT INTO workspaces VALUES ('wsp_b', 'two', 'Two', 'sto_a', 'crd_a', NULL, '[]', 0, 2)`,
        `INSERT INTO extension_versions VALUES ('${digest(1)}', 'wishlist', '1.0.0', 'W', '{}', 1, NULL)`,
        `INSERT INTO extension_versions VALUES ('${digest(2)}', 'wishlist', '1.0.1', 'W', '{}', 2, NULL)`,
        `INSERT INTO workspace_extensions VALUES ('wsp_a', 'wishlist', '${digest(2)}', '${digest(1)}', 5)`,
        `INSERT INTO grants VALUES ('grt_a', 'wsp_a', 'usr_a', '["sales"]', 1, '["base"]', '[]', 1)`,
        `INSERT INTO grants VALUES ('grt_b', 'wsp_b', 'usr_b', '[]', 0, NULL, NULL, 2)`,
        `INSERT INTO grant_extensions VALUES ('grt_a', 'wsp_a', 'wishlist')`,
        `INSERT INTO tokens VALUES ('tkn_a', 'device', 'usr_a', 'wsp_a', 'laptop', '${hash}', 'usr_a', 1, 1, NULL, NULL, 4)`,
        `INSERT INTO store_profiles VALUES ('wsp_a', 'crd_a', 1, '{}', 1)`,
        `INSERT INTO audit (at, kind, action, outcome) VALUES (1, 'admin', 'x', 'ok')`,
        `INSERT INTO settings VALUES ('k', 'v')`,
      ])
        await run(sql);
      const tables = [
        'users',
        'stores',
        'credentials',
        'extension_versions',
        'workspace_extensions',
        'grants',
        'grant_extensions',
        'tokens',
        'audit',
        'settings',
      ];
      const names = async (type: string): Promise<string[]> =>
        (await d.all({ sql: 'SELECT name FROM sqlite_master WHERE type = ?', params: [type] })).map((r) =>
          String(r['name']),
        );
      const dump = () => Promise.all(tables.map((t) => all(`SELECT * FROM ${t} ORDER BY 1, 2`)));
      const before = await dump();
      const workspacesBefore = await all('SELECT * FROM workspaces ORDER BY id');

      const s = createSqlStorage(d);
      expect(await s.migrate()).toEqual({ from: 1, to: SCHEMA_VERSION });

      // Step 3 adds the client of an app's device to the tokens; the rows there are stay personal tokens.
      expect((await dump()).map((rows, i) => oldRows(tables[i] as string, rows))).toEqual(
        before.map((rows, i) =>
          tables[i] === 'tokens' ? rows.map((r) => ({ ...r, oauth_client_id: null })) : rows,
        ),
      );
      expect(oldRows('workspaces', await all('SELECT * FROM workspaces ORDER BY id'))).toEqual(
        workspacesBefore.map((w) => ({ ...w, mode: 'shared' })),
      );
      expect(await all('PRAGMA foreign_key_check')).toEqual([]);
      expect(await all('SELECT * FROM store_profiles')).toEqual([]);
      expect((await names('table')).filter((n) => n.endsWith('_save') || n.endsWith('_new'))).toEqual([]);
      const idx = await names('index');
      for (const sql of first?.statements ?? []) {
        const name = /^CREATE (?:UNIQUE )?INDEX (\w+)/.exec(sql)?.[1];
        if (name) expect(idx).toContain(name);
      }
      // The references of the children point at the new table, not at a name that is gone.
      for (const t of ['workspace_extensions', 'grants']) {
        const fks = await all(`PRAGMA foreign_key_list(${t})`);
        expect(fks.map((f) => f['table'])).toContain('workspaces');
      }
      expect((await s.access(hash, 'one', 10))?.extensions).toMatchObject([
        { extensionId: 'wishlist', previousDigest: digest(1) },
      ]);

      const fail = async (sql: string, why: RegExp) => expect(run(sql)).rejects.toThrow(why);
      await fail(`DELETE FROM workspaces WHERE id = 'wsp_a'`, /FOREIGN KEY/);
      await fail(`INSERT INTO grant_extensions VALUES ('grt_a', 'wsp_a', 'not-on')`, /FOREIGN KEY/);
      await fail(`UPDATE workspaces SET store_id = 'sto_none'`, /FOREIGN KEY/);
      await fail(`UPDATE workspaces SET credential_id = NULL`, /CHECK/);
      await fail(`UPDATE workspaces SET mode = 'personal'`, /CHECK/);
      await fail(`UPDATE workspaces SET slug = 'same'`, /UNIQUE/);
      await s.close();
    });

    it('step 3 adds OAuth to a database in use at version 2, keeping every reference', async () => {
      const d = await empty();
      await d.run({
        sql: 'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)',
      });
      for (const m of MIGRATIONS.filter((x) => x.version <= 2))
        await d.batch([
          ...m.statements.map((sql) => ({ sql })),
          { sql: 'INSERT INTO schema_migrations (version, applied_at) VALUES (?, 0)', params: [m.version] },
        ]);
      const hex = (n: number): string => n.toString(16).padStart(64, '0');
      const sealed = '{"v":1,"kv":1,"dk":"a","iv":"b","ct":"c"}';
      for (const sql of [
        `INSERT INTO users VALUES ('usr_a', 'Ada', 'ada@example.com', 'owner', 1, NULL)`,
        `INSERT INTO stores VALUES ('sto_a', 'a', 'https://a.example.com/', 1)`,
        `INSERT INTO credentials VALUES ('crd_a', 'sto_a', 'ops', 'bearer', NULL, '${sealed}', 1, 'abcd', 1, NULL, 1)`,
        `INSERT INTO workspaces (id, slug, name, store_id, mode, credential_id, packs, customer_data, created_at)
          VALUES ('wsp_a', 'one', 'One', 'sto_a', 'shared', 'crd_a', '[]', 0, 1)`,
        `INSERT INTO grants VALUES ('grt_a', 'wsp_a', 'usr_a', '[]', 0, NULL, NULL, 1)`,
        `INSERT INTO tokens VALUES ('tkn_a', 'device', 'usr_a', 'wsp_a', 'laptop', '${hex(1)}', 'usr_a', 0, 1, NULL, NULL, 4)`,
      ])
        await d.run({ sql });

      const s = createSqlStorage(d);
      expect(await s.migrate()).toEqual({ from: 2, to: SCHEMA_VERSION });
      expect(await d.all({ sql: 'PRAGMA foreign_key_check' })).toEqual([]);
      const old = await s.tokens.get('tkn_a');
      expect(old).toMatchObject({ name: 'laptop', hash: hex(1) });
      expect(old?.oauthClientId).toBeUndefined();
      expect((await s.access(hex(1), 'one', 10))?.token.id).toBe('tkn_a');

      // An app can be approved on the upgraded database, next to the old token.
      const client = await s.oauth.clients.upsertCimd(
        {
          clientId: 'https://client.example.test/meta.json',
          redirectUris: ['https://client.example.test/cb'],
          authMethod: 'none',
          fetchedAt: 10,
          staleAt: 11,
        },
        10,
      );
      const { device } = await s.oauth.consent(
        {
          userId: 'usr_a',
          workspaceId: 'wsp_a',
          clientRowId: client.id,
          deviceName: 'Agent',
          deviceHash: hex(2),
          deviceExpiresAt: 1_000_000,
          maxLiveDevices: 10,
          customerData: false,
          code: {
            hash: hex(3),
            redirectUri: 'https://client.example.test/cb',
            resource: 'https://mcp.example.test/w/one/mcp',
            codeChallenge: 'a'.repeat(43),
            expiresAt: 300_000,
          },
        },
        10,
      );
      expect(device.oauthClientId).toBe(client.id);
      expect(await d.all({ sql: 'PRAGMA foreign_key_check' })).toEqual([]);
      // The new references hold.
      await expect(d.run({ sql: `DELETE FROM tokens WHERE id = '${device.id}'` })).rejects.toThrow(
        /FOREIGN KEY/,
      );
      await expect(d.run({ sql: `UPDATE tokens SET oauth_client_id = 'ocl_none'` })).rejects.toThrow(
        /FOREIGN KEY/,
      );
      await s.close();
    });

    it('step 4 adds the Adobe kinds to a database in use at version 3, keeping everything', async () => {
      const d = await empty();
      await released(d, 3);
      const hex = (n: number): string => n.toString(16).padStart(64, '0');
      const sealed = '{"v":1,"kv":1,"dk":"a","iv":"b","ct":"c"}';
      const digest = (n: number) => `sha256:${String(n).repeat(64)}`;
      const client = 'https://client.example.test';
      for (const sql of [
        `INSERT INTO users VALUES ('usr_a', 'Ada', 'ada@example.com', 'owner', 1, NULL)`,
        `INSERT INTO users VALUES ('usr_b', 'Bo', 'bo@example.com', 'member', 2, NULL)`,
        `INSERT INTO identities VALUES ('idn_a', 'usr_a', 'github', 'sub-1', 'ada@example.com', 1, 2)`,
        `INSERT INTO sessions VALUES ('ses_a', 'usr_a', 'idn_a', 'github', '${hex(9)}', 1, 1, 1, 99)`,
        `INSERT INTO stores VALUES ('sto_a', 'a', 'https://a.example.com/', 1)`,
        `INSERT INTO stores VALUES ('sto_b', 'b', 'https://b.example.com/', 2)`,
        `INSERT INTO credentials VALUES ('crd_a', 'sto_a', 'ops', 'bearer', NULL, '${sealed}', 1, 'abcd', 3, '{"checkedAt":1,"status":"ok"}', 1)`,
        `INSERT INTO credentials VALUES ('crd_b', 'sto_a', 'adm', 'admin', 'robot', '${sealed}', 2, '…', 1, NULL, 2)`,
        `INSERT INTO credentials VALUES ('crd_c', 'sto_b', 'ops', 'oauth', NULL, '${sealed}', 1, 'wxyz', 1, NULL, 3)`,
        `INSERT INTO workspaces (id, slug, name, store_id, mode, credential_id, store_view, packs, customer_data, created_at) VALUES
          ('wsp_a', 'one', 'One', 'sto_a', 'shared', 'crd_a', 'en', '["sales"]', 1, 1),
          ('wsp_b', 'two', 'Two', 'sto_a', 'shared', 'crd_a', NULL, '[]', 0, 2),
          ('wsp_c', 'three', 'Three', 'sto_b', 'shared', 'crd_c', NULL, '[]', 0, 3),
          ('wsp_p', 'own', 'Own', 'sto_a', 'personal', NULL, NULL, '[]', 0, 4)`,
        `INSERT INTO extension_versions VALUES ('${digest(1)}', 'wishlist', '1.0.0', 'W', '{}', 1, NULL)`,
        `INSERT INTO extension_versions VALUES ('${digest(2)}', 'wishlist', '1.0.1', 'W', '{}', 2, NULL)`,
        `INSERT INTO workspace_extensions VALUES ('wsp_a', 'wishlist', '${digest(2)}', '${digest(1)}', 5)`,
        `INSERT INTO grants VALUES ('grt_a', 'wsp_a', 'usr_a', '["sales"]', 1, '["base"]', '[]', 1)`,
        `INSERT INTO grants VALUES ('grt_p', 'wsp_p', 'usr_a', '[]', 0, NULL, NULL, 2)`,
        `INSERT INTO grants VALUES ('grt_q', 'wsp_p', 'usr_b', '[]', 0, NULL, NULL, 3)`,
        `INSERT INTO grant_extensions VALUES ('grt_a', 'wsp_a', 'wishlist')`,
        `INSERT INTO personal_credentials (id, workspace_id, user_id, store_id, auth_kind, username, sealed, kv, hint, revision, validation, expires_at, created_at, updated_at) VALUES
          ('pcr_a', 'wsp_p', 'usr_a', 'sto_a', 'login', 'jane', '${sealed}', 1, '…', 2, '{"checkedAt":1,"status":"ok"}', 500, 1, 2),
          ('pcr_b', 'wsp_p', 'usr_b', 'sto_a', 'bearer', NULL, '${sealed}', 2, 'abcd', 1, NULL, NULL, 3, 3)`,
        `INSERT INTO oauth_clients VALUES ('ocl_a', '${client}/meta.json', 'cimd', 'App', '["${client}/cb"]', 'none', NULL, 1, 2, 1, 3, NULL)`,
        `INSERT INTO tokens VALUES ('tkn_a', 'device', 'usr_a', 'wsp_a', 'laptop', '${hex(1)}', 'usr_a', 1, 1, NULL, NULL, 4, NULL)`,
        `INSERT INTO tokens VALUES ('tkn_b', 'device', 'usr_a', 'wsp_p', 'app', '${hex(2)}', 'usr_a', 0, 2, 99, NULL, NULL, 'ocl_a')`,
        `INSERT INTO oauth_codes VALUES ('${hex(3)}', 'tkn_b', 'ocl_a', '${client}/cb', 'r', 'c', 9, NULL)`,
        `INSERT INTO oauth_tokens VALUES ('${hex(4)}', 'refresh', 'tkn_b', 'ocl_a', 1, 9, 2, 'sealed', 3)`,
        `INSERT INTO store_profiles VALUES ('wsp_a', 'crd_a', 3, '{}', 1)`,
        `INSERT INTO store_profiles VALUES ('wsp_p', 'pcr_a', 2, '{}', 1)`,
        `INSERT INTO audit (at, kind, action, outcome) VALUES (1, 'admin', 'x', 'ok')`,
        `INSERT INTO settings VALUES ('k', 'v')`,
      ])
        await d.run({ sql });
      const before = await snapshot(d);

      const s = createSqlStorage(d);
      expect(await s.migrate()).toEqual({ from: 3, to: SCHEMA_VERSION });

      const after = before5(await snapshot(d));
      const { credentials_store_ims_app: added, ...kept } = after.indexes;
      expect(added).toBeDefined();
      expect(kept).toEqual(before.indexes);
      expect(after.tables).toEqual(before.tables);
      expect(after.triggers).toEqual([
        'workspace_extensions_new_version',
        'workspaces_insert_no_ims_app',
        'workspaces_update_no_ims_app',
      ]);
      // A server of the version before, still up during a deploy, does not know the column: the switch goes all the same.
      const writes = async () =>
        Number((await d.all({ sql: 'SELECT writes FROM workspace_extensions' }))[0]?.['writes']);
      await d.run({ sql: 'UPDATE workspace_extensions SET writes = 1' });
      await d.run({ sql: 'UPDATE workspace_extensions SET updated_at = 6' });
      expect(await writes()).toBe(1);
      await d.run({ sql: `UPDATE workspace_extensions SET digest = '${digest(1)}'` });
      expect(await writes()).toBe(0);
      await d.run({ sql: `UPDATE workspace_extensions SET digest = '${digest(2)}'` });
      expect(await d.all({ sql: 'PRAGMA foreign_key_check' })).toEqual([]);
      expect((await s.access(hex(1), 'one', 10))?.credential?.id).toBe('crd_a');
      expect((await s.access(hex(2), 'own', 10))?.personal?.id).toBe('pcr_a');

      const run = (sql: string) => d.run({ sql });
      const fail = async (sql: string, why: RegExp) => expect(run(sql)).rejects.toThrow(why);
      // The keys of both rebuilt tables hold, from them and to them.
      await fail(`DELETE FROM credentials WHERE id = 'crd_a'`, /FOREIGN KEY/);
      await fail(`UPDATE workspaces SET credential_id = 'crd_c' WHERE id = 'wsp_a'`, /FOREIGN KEY/);
      await fail(`UPDATE personal_credentials SET workspace_id = 'wsp_a' WHERE id = 'pcr_a'`, /FOREIGN KEY/);
      await fail(`DELETE FROM grants WHERE id = 'grt_p'`, /FOREIGN KEY/);

      const cred = (id: string, kind: string, username = 'NULL', store = 'sto_a') =>
        `INSERT INTO credentials VALUES ('${id}', '${store}', '${id}', '${kind}', ${username}, '{}', 1, 'h', 1, NULL, 1)`;
      await run(cred('crd_ims', 'ims'));
      await run(cred('crd_app', 'ims-app'));
      await run(cred('crd_app_b', 'ims-app', 'NULL', 'sto_b'));
      await fail(cred('crd_app_2', 'ims-app'), /UNIQUE/);
      await fail(cred('crd_x', 'ims', `'robot'`), /CHECK/);
      await fail(cred('crd_y', 'admin'), /CHECK/);
      await fail(cred('crd_z', 'ims-login'), /CHECK/);
      await run(`UPDATE workspaces SET credential_id = 'crd_ims' WHERE id = 'wsp_b'`);

      const raw = await run(`UPDATE workspaces SET credential_id = 'crd_app' WHERE id = 'wsp_a'`).catch(
        (e: unknown) => e,
      );
      expect(mapDbError(raw, undefined)).toMatchObject({ code: 'conflict' });
      await fail(
        `INSERT INTO workspaces (id, slug, name, store_id, mode, credential_id, packs, customer_data, created_at)
          VALUES ('wsp_n', 'new', 'N', 'sto_a', 'shared', 'crd_app', '[]', 0, 1)`,
        /ims-app/,
      );

      const login = (kind: string, username: string, until: string) =>
        `UPDATE personal_credentials SET auth_kind = '${kind}', username = ${username}, expires_at = ${until} WHERE id = 'pcr_a'`;
      await run(login('ims-login', 'NULL', '7'));
      await fail(login('ims-login', `'jane'`, '7'), /CHECK/);
      await fail(login('bearer', 'NULL', '7'), /CHECK/);
      await fail(login('login', 'NULL', '7'), /CHECK/);
      await fail(login('ims-app', 'NULL', 'NULL'), /CHECK/);
      await s.close();
    });
  });
}
