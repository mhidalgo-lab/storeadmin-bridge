// SPDX-License-Identifier: Apache-2.0
// What a configuration file is made from and merged into (ADR-0031). No secret is ever read here: of a credential only
// its store, name and kind.
//
// Each table is read as one JSON text, its "mark". An import repeats the same expressions inside its batch, and a mark
// that differs fails the whole batch: what is written is decided on what is still there. One statement for each table
// and one batch for all writes, so that D1 counts few calls (ADR-0018) and no statement is near its 100 parameters.

import { parseRemovedGrant, removedGrantKey } from './quotas.ts';
import {
  GRANT_COLS,
  mapGrant,
  mapStore,
  mapUser,
  mapWorkspace,
  STORE_COLS,
  selectCols,
  USER_COLS,
  VERSION_COLS,
  WORKSPACE_COLS,
} from './rows.ts';
import { auditStatement, bit, mapDbError, marks } from './sql.ts';
import {
  type ConfigChanges,
  type ConfigState,
  type ConfigStore,
  type SqlDriver,
  type SqlRow,
  type SqlStatement,
  type SqlValue,
  StorageError,
} from './types.ts';
import { grantValues, quotaColumn, versionValues, workspaceValues } from './values.ts';

/** The most rows of each table that an export or import handles. One more is read, to know that there are more. */
export const CONFIG_STATE_MAX: Readonly<Record<ConfigTable, number>> = Object.freeze({
  users: 1000,
  stores: 100,
  credentials: 500,
  workspaces: 200,
  grants: 2000,
  pins: 2000,
  versions: 500,
  releases: 500,
});

type ConfigTable =
  | 'users'
  | 'stores'
  | 'credentials'
  | 'workspaces'
  | 'grants'
  | 'pins'
  | 'versions'
  | 'releases';

const CREDENTIAL_NAMES = ['id', 'store_id', 'name', 'auth_kind'] as const;
const PIN_COLS = ['workspace_id', 'extension_id', 'digest', 'writes'] as const;
const VERSION_NAMES = ['digest', 'extension_id', 'version', 'kind'] as const;

const TABLES: Readonly<Record<ConfigTable, { cols: readonly string[]; from: string; order: string }>> = {
  // Erased accounts are no part of a configuration, and do not count toward the cap: an owner can free room.
  users: { cols: USER_COLS, from: "users WHERE email != 'erased-' || id || '@invalid'", order: 'id' },
  stores: { cols: STORE_COLS, from: 'stores', order: 'id' },
  credentials: { cols: CREDENTIAL_NAMES, from: 'credentials', order: 'id' },
  workspaces: { cols: WORKSPACE_COLS, from: 'workspaces', order: 'id' },
  grants: { cols: [...GRANT_COLS, 'extensions'], from: 'grants', order: 'id' },
  pins: { cols: PIN_COLS, from: 'workspace_extensions', order: 'workspace_id, extension_id' },
  versions: { cols: VERSION_NAMES, from: 'extension_versions', order: 'digest' },
  // The ids that were ever code: one for each, however many releases it had.
  releases: {
    cols: ['extension_id'],
    from: '(SELECT DISTINCT extension_id FROM code_extension_releases)',
    order: 'extension_id',
  },
};

/** One value: the rows of a table as a JSON list of lists, in a fixed order. */
function markSql(table: ConfigTable): string {
  const { cols, from, order } = TABLES[table];
  const inner = cols.map((c) =>
    c === 'extensions'
      ? '(SELECT json_group_array(extension_id) FROM (SELECT extension_id FROM grant_extensions WHERE grant_id = grants.id ORDER BY extension_id)) AS extensions'
      : c,
  );
  // `json()`: the list of extensions stays a list, and does not turn into a text of one.
  const outer = cols.map((c) => (c === 'extensions' ? 'json(extensions)' : c));
  return `(SELECT json_group_array(json_array(${outer.join(', ')})) FROM (SELECT ${inner.join(', ')} FROM ${from} ORDER BY ${order} LIMIT ${CONFIG_STATE_MAX[table] + 1}))`;
}

function rowsOf(table: ConfigTable, mark: string): SqlRow[] {
  const { cols } = TABLES[table];
  return (JSON.parse(mark) as unknown[][]).map((values) =>
    Object.fromEntries(
      cols.map((c, i) => {
        const v = values[i];
        return [c, typeof v === 'object' && v !== null ? JSON.stringify(v) : (v as SqlValue)];
      }),
    ),
  );
}

const STALE = 'the configuration changed';

export function createConfigStore(driver: SqlDriver): ConfigStore {
  return {
    async read() {
      const marksByTable: Record<string, string> = {};
      const rows = {} as Record<ConfigTable, SqlRow[]>;
      for (const table of Object.keys(TABLES) as ConfigTable[]) {
        const [row] = await driver.all({ sql: `SELECT ${markSql(table)} AS mark` });
        const mark = String(row?.['mark'] ?? '[]');
        marksByTable[table] = mark;
        rows[table] = rowsOf(table, mark);
      }
      // A version is never changed, so its text needs no mark.
      const manifests = await driver.all({
        sql: `SELECT ${selectCols(['digest', 'manifest'])} FROM extension_versions
          WHERE digest IN (SELECT digest FROM workspace_extensions)`,
      });
      const state: ConfigState = {
        marks: marksByTable,
        full: (Object.keys(TABLES) as ConfigTable[]).filter((t) => rows[t].length > CONFIG_STATE_MAX[t]),
        users: rows.users.map(mapUser),
        stores: rows.stores.map(mapStore),
        credentials: rows.credentials.map((r) => ({
          id: String(r['id']),
          storeId: String(r['store_id']),
          name: String(r['name']),
          authKind: String(r['auth_kind']) as ConfigState['credentials'][number]['authKind'],
        })),
        workspaces: rows.workspaces.map(mapWorkspace),
        grants: rows.grants.map(mapGrant),
        pins: rows.pins.map((r) => ({
          workspaceId: String(r['workspace_id']),
          extensionId: String(r['extension_id']),
          digest: String(r['digest']),
          writes: r['writes'] === 1,
        })),
        versions: rows.versions.map((r) => ({
          digest: String(r['digest']),
          extensionId: String(r['extension_id']),
          version: String(r['version']),
          kind: String(r['kind']) as ConfigState['versions'][number]['kind'],
        })),
        codeIds: rows.releases.map((r) => String(r['extension_id'])),
        manifests: new Map(manifests.map((r) => [String(r['digest']), String(r['manifest'])])),
      };
      return state;
    },

    async removedGrants(pairs) {
      const keys = JSON.stringify(pairs.map((p) => removedGrantKey(p.workspaceId, p.userId)));
      const rows = await driver.all({
        sql: 'SELECT key, value FROM settings WHERE key IN (SELECT value FROM json_each(?))',
        params: [keys],
      });
      const held = new Map(rows.map((r) => [String(r['key']), String(r['value'])]));
      return pairs.map(({ workspaceId, userId }) => {
        const value = held.get(removedGrantKey(workspaceId, userId));
        const left = value === undefined ? undefined : parseRemovedGrant(value);
        return {
          workspaceId,
          userId,
          ...(value === undefined ? {} : { seen: value }),
          ...(left === undefined ? {} : { grantId: left.grant }),
          ...(left?.quotas === undefined ? {} : { quotas: left.quotas }),
        };
      });
    },

    async apply(changes, expected, now) {
      const statements = [
        // A NULL time cannot be written: a table that is not as it was read undoes the whole batch.
        ...(Object.keys(TABLES) as ConfigTable[]).map(
          (table): SqlStatement => ({
            sql: `INSERT INTO audit (at, kind, action, outcome) SELECT NULL, 'admin', 'config.import', 'error'
              WHERE ${markSql(table)} IS NOT ?`,
            params: [expected[table] ?? ''],
          }),
        ),
        ...changes.audit.map((a) => auditStatement(a, undefined)),
        // What removed grants left is as the plan read it, in one statement however many.
        {
          sql: `INSERT INTO audit (at, kind, action, outcome) SELECT NULL, 'admin', 'config.import', 'error'
            WHERE EXISTS (SELECT 1 FROM json_each(?) j
              WHERE (SELECT value FROM settings WHERE key = j.value ->> 'k') IS NOT j.value ->> 'v')`,
          params: [
            JSON.stringify(
              changes.remade.map((r) => ({
                k: removedGrantKey(r.workspaceId, r.userId),
                v: r.seen ?? null,
              })),
            ),
          ],
        },
        ...writes(changes, now),
      ];
      try {
        await driver.batch(statements);
      } catch (e) {
        if (e instanceof Error && /NOT NULL constraint failed: audit\.at/.test(e.message))
          throw new StorageError('conflict', STALE);
        throw mapDbError(e, 'create');
      }
    },
  };
}

const insert = (table: string, cols: readonly string[], values: SqlValue[]): SqlStatement => ({
  sql: `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${marks(values)})`,
  params: values,
});

/** In the order the foreign keys ask for. */
function writes(c: ConfigChanges, now: number): SqlStatement[] {
  return [
    ...c.users.map((u) =>
      insert('users', USER_COLS, [u.id, u.name, u.email, u.role, now, u.disabledAt ?? null]),
    ),
    ...c.stores.map((s) => insert('stores', STORE_COLS, [s.id, s.name, s.url, now])),
    ...c.versions.map((v) => insert('extension_versions', VERSION_COLS, versionValues(v, now, 'manifest'))),
    ...c.workspaces.map((w) => insert('workspaces', WORKSPACE_COLS, workspaceValues(w, w.id, now))),
    ...c.workspaceUpdates.map(
      (w): SqlStatement => ({
        sql: `UPDATE workspaces SET name = ?, store_view = ?, packs = ?, customer_data = ?, writes = ?,
          writes_experimental = ?, write_approval = ?, quotas = ?, store_admin_url = ? WHERE id = ?`,
        params: [
          w.name,
          w.storeView ?? null,
          JSON.stringify(w.packs),
          bit(w.customerData),
          bit(w.writes === true),
          bit(w.writesExperimental === true),
          w.writeApproval ?? 'panel',
          quotaColumn(w.quotas),
          w.storeAdminUrl ?? null,
          w.id,
        ],
      }),
    ),
    ...c.pins.map(
      (p): SqlStatement => ({
        sql: `INSERT INTO workspace_extensions (workspace_id, extension_id, digest, previous_digest, updated_at, writes)
          VALUES (?, ?, ?, NULL, ?, ?)
          ON CONFLICT (workspace_id, extension_id) DO UPDATE SET
            previous_digest = CASE WHEN digest = excluded.digest THEN previous_digest ELSE digest END,
            digest = excluded.digest, writes = excluded.writes, updated_at = excluded.updated_at`,
        params: [p.workspaceId, p.extensionId, p.digest, now, bit(p.writes)],
      }),
    ),
    ...c.grants.map((g) => insert('grants', GRANT_COLS, grantValues(g, g.id, now))),
    // A grant made again goes on with the counts of the removed one, as `grants.create` does.
    ...c.remade.flatMap((r): SqlStatement[] =>
      r.replaces === undefined
        ? []
        : [
            {
              sql: 'UPDATE quota_usage SET grant_id = ? WHERE grant_id = ?',
              params: [r.grantId, r.replaces],
            },
            {
              sql: 'DELETE FROM settings WHERE key = ?',
              params: [removedGrantKey(r.workspaceId, r.userId)],
            },
          ],
    ),
    ...c.grantUpdates.flatMap((g): SqlStatement[] => [
      {
        sql: 'UPDATE grants SET packs = ?, customer_data = ?, websites = ?, store_views = ?, writes = ?, quotas = ? WHERE id = ?',
        params: [
          JSON.stringify(g.packs),
          bit(g.customerData),
          g.storeLimit ? JSON.stringify(g.storeLimit.websites) : null,
          g.storeLimit ? JSON.stringify(g.storeLimit.storeViews) : null,
          bit(g.writes === true),
          quotaColumn(g.quotas),
          g.id,
        ],
      },
      { sql: 'DELETE FROM grant_extensions WHERE grant_id = ?', params: [g.id] },
    ]),
    ...[...c.grants, ...c.grantUpdates].flatMap((g) =>
      g.extensions.map((e) =>
        insert('grant_extensions', ['grant_id', 'workspace_id', 'extension_id'], [g.id, g.workspaceId, e]),
      ),
    ),
  ];
}
