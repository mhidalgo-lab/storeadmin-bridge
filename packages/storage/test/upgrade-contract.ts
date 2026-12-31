// SPDX-License-Identifier: Apache-2.0
// A database in use is brought from the released schema to the next one, on every adapter. Data is invented.

import { describe, expect, it } from 'vitest';
import { createSqlStorage, MIGRATIONS, SCHEMA_VERSION, type SqlDriver } from '../src/index.ts';

export function describeUpgradeContract(name: string, empty: () => Promise<SqlDriver>): void {
  describe(`upgrade: ${name}`, () => {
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
      expect(await dump()).toEqual(
        before.map((rows, i) =>
          tables[i] === 'tokens' ? rows.map((r) => ({ ...r, oauth_client_id: null })) : rows,
        ),
      );
      expect(await all('SELECT * FROM workspaces ORDER BY id')).toEqual(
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
  });
}
