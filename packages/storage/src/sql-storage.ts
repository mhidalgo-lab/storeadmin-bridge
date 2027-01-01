// SPDX-License-Identifier: Apache-2.0
// Every query of the `Storage` interface, written once in SQLite dialect over a `SqlDriver`. Mutations are one batch
// each (atomic); with `MutationOptions.audit` the audit row is the first statement of that batch. A condition that
// decides a change is part of the statement, and the audit row carries the same one: no change, no row. Reads made
// before a batch only choose which error to report.

import { decodeCursor, encodeCursor, pageLimit } from './cursor.ts';
import { createIdentityStorage } from './identity-storage.ts';
import { newId, secureRandom } from './ids.ts';
import { createLimitStore } from './limits.ts';
import { MIGRATIONS, MIGRATIONS_TABLE, migrationBatch } from './migrations.ts';
import { createOAuthStore } from './oauth.ts';
import { createPendingWriteStore, endedWith } from './pending-writes.ts';
import { createPersonalStorage } from './personal-storage.ts';
import {
  checkQuotas,
  createQuotaStore,
  parseRemovedGrant,
  QUOTA_FIELDS,
  quotasAre,
  removedGrantKey,
} from './quotas.ts';
import {
  AUDIT_COLS,
  accessSql,
  CREDENTIAL_COLS,
  GRANT_COLS,
  grantSelect,
  mapAccess,
  mapAudit,
  mapCredential,
  mapGrant,
  mapStore,
  mapToken,
  mapUser,
  mapVersion,
  mapVersionInfo,
  mapWorkspace,
  mapWorkspaceExtension,
  STORE_COLS,
  selectCols,
  TOKEN_COLS,
  USER_COLS,
  VERSION_COLS,
  VERSION_INFO_COLS,
  WORKSPACE_COLS,
} from './rows.ts';
import {
  auditStatement,
  bit,
  conflict,
  createSql,
  type Guard,
  IMS_APP_IN_WORKSPACE,
  invalid,
  isInt,
  isText,
  mapDbError,
  marks,
  need,
  notFound,
} from './sql.ts';
import {
  type AccessRow,
  type AuditRecord,
  type CredentialRecord,
  type ExtensionVersionRecord,
  type GrantRecord,
  type SqlDriver,
  type SqlRow,
  type SqlStatement,
  type SqlValue,
  type Storage,
  StorageError,
  type StoreLimitRecord,
  type StoreRecord,
  type TokenKind,
  type TokenRecord,
  type UserRecord,
  type WorkspaceRecord,
} from './types.ts';

export interface SqlStorageOptions {
  /** Random bytes for ids; defaults to the platform CSPRNG. Injectable for tests. */
  readonly random?: (n: number) => Uint8Array;
}

const LABEL = /^[a-z][a-z0-9_-]{0,31}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const ID = /^[a-z]{2,8}_[a-z0-9_]{1,64}$/;
const EXTENSION_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const MAX_WORKSPACE_EXTENSIONS = 50;

function checkCodes(codes: readonly string[], field: string): void {
  need(Array.isArray(codes) && codes.length <= 1000 && codes.every((c) => isText(c, 64)), field);
}
function checkStoreLimit(limit: StoreLimitRecord): void {
  checkCodes(limit.websites, 'grants.storeLimit');
  checkCodes(limit.storeViews, 'grants.storeLimit');
  need(limit.websites.length + limit.storeViews.length > 0, 'grants.storeLimit');
}

const quotaColumn = (quotas: object | undefined): string | null =>
  quotas === undefined || Object.keys(quotas).length === 0 ? null : JSON.stringify(quotas);

export function createSqlStorage(driver: SqlDriver, options: SqlStorageOptions = {}): Storage {
  const random = options.random ?? secureRandom;
  const id = (prefix: string): string => newId(prefix, random);

  const sql = createSql(driver);
  const { write, forCreate, and, exists, one, getById, listPage, filters, patchSql } = sql;
  /** Holds unless `uid` is an enabled owner and no other enabled owner exists. */
  const otherOwnerRemains = (uid: string): Guard => ({
    sql: `(NOT EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'owner' AND disabled_at IS NULL) OR EXISTS (SELECT 1 FROM users WHERE id <> ? AND role = 'owner' AND disabled_at IS NULL))`,
    params: [uid, uid],
  });

  // -------------------------------------------------------------------------------------------------------------
  const users: Storage['users'] = {
    async create(input, now, opts) {
      const email = input.email.trim().toLowerCase();
      need(input.name.trim().length > 0 && input.name.length <= 200, 'users.name');
      need(email.length > 3 && email.length <= 254 && email.includes('@'), 'users.email');
      const uid = id('usr');
      await write(
        [
          {
            sql: 'INSERT INTO users (id, name, email, role, created_at) VALUES (?, ?, ?, ?, ?)',
            params: [uid, input.name, email, input.role, now],
          },
        ],
        { audit: forCreate(opts, uid) },
      );
      return (await users.get(uid)) as UserRecord;
    },
    get: (uid) => getById('users', USER_COLS, uid, mapUser),
    byEmail: (email) =>
      one(
        `SELECT ${selectCols(USER_COLS)} FROM users WHERE email = ?`,
        [email.trim().toLowerCase()],
        mapUser,
      ),
    list: (page) =>
      listPage({ table: 'users', select: selectCols(USER_COLS), tag: 'usr', page, map: mapUser }),
    async update(uid, patch, opts) {
      if ((await users.get(uid)) === undefined) notFound('user');
      const sets: Array<[string, SqlValue]> = [];
      if (patch.name !== undefined) {
        need(patch.name.trim().length > 0 && patch.name.length <= 200, 'users.name');
        sets.push(['name', patch.name]);
      }
      if (patch.role !== undefined) sets.push(['role', patch.role]);
      if (patch.disabledAt !== undefined) sets.push(['disabled_at', patch.disabledAt]);
      const losesOwner =
        opts?.keepOneOwner === true &&
        ((patch.role !== undefined && patch.role !== 'owner') ||
          (patch.disabledAt !== undefined && patch.disabledAt !== null));
      const lastOwner = losesOwner ? otherOwnerRemains(uid) : undefined;
      const statements: SqlStatement[] = [];
      // Sessions end with disabling or another role. This goes before the change, while the old role can still be read.
      const disabling = patch.disabledAt !== undefined && patch.disabledAt !== null;
      if (disabling || patch.role !== undefined) {
        const changed: Guard | undefined = disabling
          ? undefined
          : {
              sql: 'EXISTS (SELECT 1 FROM users WHERE id = ? AND role <> ?)',
              params: [uid, patch.role as string],
            };
        const guard = and({ sql: 'user_id = ?', params: [uid] }, changed, lastOwner) as Guard;
        statements.push({ sql: `DELETE FROM sessions WHERE ${guard.sql}`, params: guard.params });
        if (disabling) statements.push(...endedWith(guard));
      }
      // A member has no admin tokens, and becoming an admin again must not bring the old ones back.
      if (patch.role === 'member')
        statements.push({
          sql: `UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND kind = 'admin' AND revoked_at IS NULL${lastOwner ? ` AND ${lastOwner.sql}` : ''}`,
          params: [opts?.audit?.at ?? Date.now(), uid, ...(lastOwner?.params ?? [])],
        });
      statements.push(patchSql('users', uid, sets, lastOwner));
      const res = await write(statements, {
        audit: opts?.audit,
        guard: and(exists('users', uid), lastOwner),
      });
      if (!res[res.length - 1]?.changes) {
        if ((await users.get(uid)) === undefined) notFound('user');
        conflict('the last enabled owner cannot be demoted or disabled');
      }
      return (await users.get(uid)) ?? notFound('user');
    },
    async erase(uid, now, opts) {
      if ((await users.get(uid)) === undefined) notFound('user');
      // Every statement carries the same guard; none of them changes who is an enabled owner before the last one.
      const lastOwner = otherOwnerRemains(uid);
      const guarded = (sql: string, params: readonly SqlValue[]): SqlStatement => ({
        sql: `${sql} AND ${lastOwner.sql}`,
        params: [...params, ...lastOwner.params],
      });
      const res = await write(
        [
          guarded('UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [now, uid]),
          guarded('DELETE FROM sessions WHERE user_id = ?', [uid]),
          guarded('DELETE FROM identities WHERE user_id = ?', [uid]),
          ...endedWith(and({ sql: 'user_id = ?', params: [uid] }, lastOwner) as Guard),
          guarded(
            'DELETE FROM store_profiles WHERE credential_id IN (SELECT id FROM personal_credentials WHERE user_id = ?)',
            [uid],
          ),
          guarded('DELETE FROM personal_credentials WHERE user_id = ?', [uid]),
          guarded(
            'DELETE FROM grant_extensions WHERE grant_id IN (SELECT id FROM grants WHERE user_id = ?)',
            [uid],
          ),
          guarded('DELETE FROM grants WHERE user_id = ?', [uid]),
          guarded(`DELETE FROM settings WHERE key LIKE 'gq:%' AND substr(key, -length(?)) = ?`, [
            `:${uid}`,
            `:${uid}`,
          ]),
          patchSql(
            'users',
            uid,
            [
              ['name', '(erased)'],
              ['email', `erased-${uid}@invalid`],
              ['disabled_at', now],
            ],
            lastOwner,
          ),
        ],
        { audit: opts?.audit, guard: and(exists('users', uid), lastOwner) },
      );
      if (!res[res.length - 1]?.changes) {
        if ((await users.get(uid)) === undefined) notFound('user');
        conflict('the last enabled owner cannot be erased');
      }
      return (await users.get(uid)) ?? notFound('user');
    },
    async count(role) {
      const row = await one(
        `SELECT COUNT(*) AS n FROM users${role ? ' WHERE role = ?' : ''}`,
        role ? [role] : [],
        (r) => Number(r['n']),
      );
      return row ?? 0;
    },
  };

  // -------------------------------------------------------------------------------------------------------------
  const stores: Storage['stores'] = {
    async create(input, now, opts) {
      need(LABEL.test(input.name), 'stores.name');
      need(isText(input.url, 512), 'stores.url');
      const sid = id('sto');
      await write(
        [
          {
            sql: 'INSERT INTO stores (id, name, url, created_at) VALUES (?, ?, ?, ?)',
            params: [sid, input.name, input.url, now],
          },
        ],
        { audit: forCreate(opts, sid) },
      );
      return (await stores.get(sid)) as StoreRecord;
    },
    get: (sid) => getById('stores', STORE_COLS, sid, mapStore),
    byName: (name) => one(`SELECT ${selectCols(STORE_COLS)} FROM stores WHERE name = ?`, [name], mapStore),
    list: (page) =>
      listPage({ table: 'stores', select: selectCols(STORE_COLS), tag: 'sto', page, map: mapStore }),
    async delete(sid, opts) {
      if ((await stores.get(sid)) === undefined) notFound('store');
      await write([{ sql: 'DELETE FROM stores WHERE id = ?', params: [sid] }], {
        audit: opts?.audit,
        guard: exists('stores', sid),
        fk: 'delete',
      });
    },
  };

  // -------------------------------------------------------------------------------------------------------------
  const credentials: Storage['credentials'] = {
    async create(input, now, opts) {
      need(ID.test(input.id), 'credentials.id');
      need(LABEL.test(input.name), 'credentials.name');
      need(input.hint.length <= 16, 'credentials.hint');
      need(isInt(input.sealed.kv), 'credentials.sealed');
      need(input.username === undefined || isText(input.username, 200), 'credentials.username');
      const values: SqlValue[] = [
        input.id,
        input.storeId,
        input.name,
        input.authKind,
        input.username ?? null,
        JSON.stringify(input.sealed),
        input.hint,
        1,
        input.validation ? JSON.stringify(input.validation) : null,
        now,
        input.sealed.kv,
      ];
      await write(
        [
          {
            sql: `INSERT INTO credentials (${CREDENTIAL_COLS.join(', ')}, kv) VALUES (${marks(values)})`,
            params: values,
          },
        ],
        { audit: forCreate(opts, input.id), fk: 'create' },
      );
      return (await credentials.get(input.id)) as CredentialRecord;
    },
    get: (cid) => getById('credentials', CREDENTIAL_COLS, cid, mapCredential),
    list: (page) =>
      listPage({
        table: 'credentials',
        select: selectCols(CREDENTIAL_COLS),
        tag: 'crd',
        ...filters([['store_id', page?.storeId]]),
        page,
        map: mapCredential,
      }),
    async replace(cid, next, opts) {
      need(next.hint.length <= 16, 'credentials.hint');
      need(isInt(next.sealed.kv), 'credentials.sealed');
      need(next.username === undefined || isText(next.username, 200), 'credentials.username');
      const [res] = await write(
        [
          {
            sql: 'UPDATE credentials SET sealed = ?, kv = ?, hint = ?, username = ?, validation = ?, revision = revision + 1 WHERE id = ?',
            params: [
              JSON.stringify(next.sealed),
              next.sealed.kv,
              next.hint,
              next.username ?? null,
              next.validation ? JSON.stringify(next.validation) : null,
              cid,
            ],
          },
        ],
        { audit: opts?.audit, guard: exists('credentials', cid) },
      );
      if (!res?.changes) notFound('credential');
      return (await credentials.get(cid)) ?? notFound('credential');
    },
    rewrap: (cid, sealed, expect) => sql.rewrap('credentials', cid, sealed, expect),
    async setValidation(cid, revision, validation, opts) {
      const same: Guard = {
        sql: 'EXISTS (SELECT 1 FROM credentials WHERE id = ? AND revision = ?)',
        params: [cid, revision],
      };
      const [res] = await write(
        [patchSql('credentials', cid, [['validation', JSON.stringify(validation)]], same)],
        { audit: opts?.audit, guard: same },
      );
      if (res?.changes) return true;
      if ((await credentials.get(cid)) === undefined) notFound('credential');
      return false;
    },
    listNotWrappedWith: (kv, page) =>
      listPage({
        table: 'credentials',
        select: selectCols(CREDENTIAL_COLS),
        tag: 'crk',
        where: ['kv <> ?'],
        params: [kv],
        page,
        map: mapCredential,
      }),
    async delete(cid, opts) {
      if ((await credentials.get(cid)) === undefined) notFound('credential');
      await write([{ sql: 'DELETE FROM credentials WHERE id = ?', params: [cid] }], {
        audit: opts?.audit,
        guard: exists('credentials', cid),
        fk: 'delete',
      });
    },
  };

  // -------------------------------------------------------------------------------------------------------------
  /** A credential opens one store; the key of the workspaces table holds the same between processes. */
  async function needCredentialOf(credentialId: string, storeId: string): Promise<void> {
    const cred = await credentials.get(credentialId);
    if (!cred) notFound('credential');
    if (cred.storeId !== storeId) conflict('the credential belongs to another store');
    if (cred.authKind === 'ims-app') conflict(IMS_APP_IN_WORKSPACE);
  }

  const workspaces: Storage['workspaces'] = {
    async create(input, now, opts) {
      need(SLUG.test(input.slug), 'workspaces.slug');
      need(input.name.trim().length > 0 && input.name.length <= 200, 'workspaces.name');
      checkCodes(input.packs, 'workspaces.packs');
      need(input.storeView === undefined || isText(input.storeView, 64), 'workspaces.storeView');
      need(input.mode === 'shared' || input.mode === 'personal', 'workspaces.mode');
      if (input.quotas !== undefined) checkQuotas(input.quotas, 'workspaces.quotas', {});
      need(input.storeAdminUrl === undefined || isText(input.storeAdminUrl, 200), 'workspaces.storeAdminUrl');
      if ((await stores.get(input.storeId)) === undefined) notFound('store');
      if ((input.mode === 'shared') !== (input.credentialId !== undefined))
        conflict('a shared workspace has a credential and a personal one has none');
      if (input.credentialId !== undefined) await needCredentialOf(input.credentialId, input.storeId);
      const wid = id('wsp');
      const values: SqlValue[] = [
        wid,
        input.slug,
        input.name,
        input.storeId,
        input.mode,
        input.credentialId ?? null,
        input.storeView ?? null,
        JSON.stringify(input.packs),
        bit(input.customerData),
        now,
        bit(input.writes === true),
        bit(input.writesExperimental === true),
        input.writeApproval ?? 'panel',
        quotaColumn(input.quotas),
        input.storeAdminUrl ?? null,
      ];
      await write(
        [
          {
            sql: `INSERT INTO workspaces (${WORKSPACE_COLS.join(', ')}) VALUES (${marks(values)})`,
            params: values,
          },
        ],
        { audit: forCreate(opts, wid, wid), fk: 'create' },
      );
      return (await workspaces.get(wid)) as WorkspaceRecord;
    },
    get: (wid) => getById('workspaces', WORKSPACE_COLS, wid, mapWorkspace),
    bySlug: (slug) =>
      one(`SELECT ${selectCols(WORKSPACE_COLS)} FROM workspaces WHERE slug = ?`, [slug], mapWorkspace),
    list: (page) =>
      listPage({
        table: 'workspaces',
        select: selectCols(WORKSPACE_COLS),
        tag: 'wsp',
        page,
        map: mapWorkspace,
      }),
    async update(wid, patch, opts) {
      const current = (await workspaces.get(wid)) ?? notFound('workspace');
      const sets: Array<[string, SqlValue]> = [];
      if (patch.name !== undefined) {
        need(patch.name.trim().length > 0 && patch.name.length <= 200, 'workspaces.name');
        sets.push(['name', patch.name]);
      }
      if (patch.packs !== undefined) {
        checkCodes(patch.packs, 'workspaces.packs');
        sets.push(['packs', JSON.stringify(patch.packs)]);
      }
      if (patch.customerData !== undefined) sets.push(['customer_data', bit(patch.customerData)]);
      if (patch.writes !== undefined) sets.push(['writes', bit(patch.writes)]);
      if (patch.writesExperimental !== undefined)
        sets.push(['writes_experimental', bit(patch.writesExperimental)]);
      if (patch.writeApproval !== undefined) sets.push(['write_approval', patch.writeApproval]);
      if (patch.quotas !== undefined) {
        checkQuotas(patch.quotas, 'workspaces.quotas', { removal: true });
        sets.push(['quotas', JSON.stringify(patch.quotas)]);
      }
      if (patch.storeView !== undefined) {
        need(patch.storeView === null || isText(patch.storeView, 64), 'workspaces.storeView');
        sets.push(['store_view', patch.storeView]);
      }
      if (patch.storeAdminUrl !== undefined) {
        need(patch.storeAdminUrl === null || isText(patch.storeAdminUrl, 200), 'workspaces.storeAdminUrl');
        sets.push(['store_admin_url', patch.storeAdminUrl]);
      }
      const seen = opts?.ifQuotas;
      let guard = exists('workspaces', wid);
      if (seen !== undefined) {
        const same = quotasAre('quotas', seen.workspace);
        guard = {
          sql: `EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND ${same.sql})`,
          params: [wid, ...same.params],
        };
      }
      const statements: SqlStatement[] = [];
      if (patch.credentialId !== undefined) {
        if (current.mode !== 'shared') conflict('a personal workspace has no credential');
        await needCredentialOf(patch.credentialId, current.storeId);
        sets.push(['credential_id', patch.credentialId]);
        statements.push({
          sql: `DELETE FROM store_profiles WHERE workspace_id = ? AND credential_id <> ? AND ${guard.sql}`,
          params: [wid, patch.credentialId, ...guard.params],
        });
      }
      // Last: the guard reads what this changes.
      statements.push(patchSql('workspaces', wid, sets, guard));
      const res = await write(statements, { audit: opts?.audit, guard });
      if (seen !== undefined && !res[res.length - 1]?.changes) quotasMoved(await workspaces.get(wid));
      return (await workspaces.get(wid)) ?? notFound('workspace');
    },
    async delete(wid, now, opts) {
      if ((await workspaces.get(wid)) === undefined) notFound('workspace');
      const from = (table: string, column = 'workspace_id'): SqlStatement => ({
        sql: `DELETE FROM ${table} WHERE ${column} = ?`,
        params: [wid],
      });
      await write(
        [
          {
            sql: `UPDATE tokens SET revoked_at = ? WHERE workspace_id = ? AND kind = 'device' AND revoked_at IS NULL`,
            params: [now, wid],
          },
          ...endedWith({ sql: 'workspace_id = ?', params: [wid] }),
          from('store_profiles'),
          from('personal_credentials'),
          from('grant_extensions'),
          from('grants'),
          from('workspace_extensions'),
          {
            sql: 'DELETE FROM settings WHERE key >= ? AND key < ?',
            params: [removedGrantKey(wid, ''), `gq:${wid};`],
          },
          from('workspaces', 'id'),
        ],
        { audit: opts?.audit, guard: exists('workspaces', wid), fk: 'delete' },
      );
    },
  };

  // -------------------------------------------------------------------------------------------------------------
  const checkVersion = (input: Omit<ExtensionVersionRecord, 'installedAt' | 'kind'>): void => {
    need(EXTENSION_ID.test(input.extensionId) && input.extensionId.length <= 64, 'extensions.extensionId');
    need(DIGEST.test(input.digest), 'extensions.digest');
    need(isText(input.version, 32), 'extensions.version');
    need(isText(input.title, 200), 'extensions.title');
    need(input.manifest.length > 0, 'extensions.manifest');
  };

  /** In the order of `VERSION_COLS`. */
  const versionValues = (
    input: Omit<ExtensionVersionRecord, 'installedAt' | 'kind'>,
    now: number,
    kind: 'manifest' | 'code',
  ): SqlValue[] => [
    input.digest,
    input.extensionId,
    input.version,
    input.title,
    now,
    input.installedBy ?? null,
    kind,
    input.manifest,
  ];

  const extensions: Storage['extensions'] = {
    async install(input, now, opts) {
      checkVersion(input);
      const values = versionValues(input, now, 'manifest');
      // An id that was code stays code, also when its record is gone: a deployment may bring it again.
      const free: Guard = {
        sql: 'NOT EXISTS (SELECT 1 FROM code_extension_releases WHERE extension_id = ?)',
        params: [input.extensionId],
      };
      const [res] = await write(
        [
          {
            sql: `INSERT INTO extension_versions (${VERSION_COLS.join(', ')}) SELECT ${marks(values)} WHERE ${free.sql}`,
            params: [...values, ...free.params],
          },
        ],
        { audit: opts?.audit, guard: free },
      );
      if (!res?.changes) conflict('the id is of a code extension');
      return (await extensions.byDigest(input.digest)) as ExtensionVersionRecord;
    },
    async wasCode(extensionId) {
      const rows = await driver.all({
        sql: 'SELECT 1 FROM code_extension_releases WHERE extension_id = ? LIMIT 1',
        params: [extensionId],
      });
      return rows.length > 0;
    },
    async recordCode(inputs, now, opts) {
      if (inputs.length === 0) return 'known';
      for (const input of inputs) checkVersion(input);
      const all = JSON.stringify(
        inputs.map((i) => ({ id: i.extensionId, version: i.version, digest: i.digest })),
      );
      const ids = JSON.stringify(inputs.map((i) => i.extensionId));
      // One query, whatever the number: a start that has nothing new costs this and no more (D1_COST.perStart).
      const look = async () => {
        const rows = await driver.all({
          sql: `SELECT 'release' AS what, extension_id, version, digest FROM code_extension_releases
              WHERE extension_id IN (SELECT value FROM json_each(?))
            UNION ALL SELECT kind, extension_id, version, digest FROM extension_versions
              WHERE extension_id IN (SELECT value FROM json_each(?))`,
          params: [ids, ids],
        });
        const has = (what: string, i: (typeof inputs)[number], key: 'version' | 'digest') =>
          rows.some((r) => r['what'] === what && r['extension_id'] === i.extensionId && r[key] === i[key]);
        for (const i of inputs) {
          const at = { extensionId: i.extensionId, version: i.version };
          if (rows.some((r) => r['what'] === 'manifest' && r['extension_id'] === i.extensionId))
            return { ...at, problem: 'manifest-installed' as const };
          const release = rows.find(
            (r) =>
              r['what'] === 'release' && r['extension_id'] === i.extensionId && r['version'] === i.version,
          );
          if (release !== undefined && release['digest'] !== i.digest)
            return { ...at, problem: 'version-changed' as const };
        }
        // Also a record that still shows another number of the same declaration: it shows the last one deployed.
        // Not when restoring: an older instance would set the number back.
        return inputs.filter((i) => {
          const version = rows.find((r) => r['what'] === 'code' && r['digest'] === i.digest)?.['version'];
          const stale = opts?.restore === true ? version === undefined : version !== i.version;
          return !has('release', i, 'version') || stale;
        });
      };
      const missing = await look();
      if (!Array.isArray(missing)) return missing;
      if (missing.length === 0) return 'known';
      // All or nothing: each statement asks again that none of them is refused, so a start that loses against
      // another one records no part of itself.
      const fits: Guard = {
        sql: `NOT EXISTS (SELECT 1 FROM json_each(?) j JOIN code_extension_releases r
              ON r.extension_id = j.value ->> 'id' AND r.version = j.value ->> 'version'
              WHERE r.digest <> j.value ->> 'digest')
            AND NOT EXISTS (SELECT 1 FROM json_each(?) j JOIN extension_versions v
              ON v.extension_id = j.value ->> 'id' AND v.kind = 'manifest')`,
        params: [all, all],
      };
      await write(
        missing.flatMap((i) => {
          const values = versionValues(i, now, 'code');
          const added: Guard = { sql: 'changes() > 0', params: [] };
          return [
            {
              sql: `INSERT INTO code_extension_releases (extension_id, version, digest, recorded_at)
                SELECT ?, ?, ?, ? WHERE ${fits.sql} ON CONFLICT (extension_id, version) DO NOTHING`,
              params: [i.extensionId, i.version, i.digest, now, ...fits.params],
            },
            {
              sql: `INSERT INTO extension_versions (${VERSION_COLS.join(', ')}) SELECT ${marks(values)}
                WHERE ${fits.sql} ON CONFLICT DO NOTHING`,
              params: [...values, ...fits.params],
            },
            // Right after the insert: one row for the start that added the version.
            auditStatement(
              {
                at: now,
                kind: 'admin',
                action: 'extension.deploy',
                outcome: 'ok',
                extensionId: i.extensionId,
                extensionVersion: i.version,
                extensionDigest: i.digest,
              },
              added,
            ),
            ...(opts?.restore === true
              ? []
              : [
                  {
                    sql: `UPDATE extension_versions SET version = ? WHERE digest = ? AND kind = 'code' AND ${fits.sql}`,
                    params: [i.version, i.digest, ...fits.params],
                  },
                ]),
          ];
        }),
      );
      const after = await look();
      return Array.isArray(after) ? 'recorded' : after;
    },
    byDigest: (digest) =>
      one(
        `SELECT ${selectCols(VERSION_COLS)} FROM extension_versions WHERE digest = ?`,
        [digest],
        mapVersion,
      ),
    async byDigests(digests) {
      need(digests.length <= MAX_WORKSPACE_EXTENSIONS, 'extensions.digests');
      if (digests.length === 0) return [];
      const rows = await driver.all({
        sql: `SELECT ${selectCols(VERSION_COLS)} FROM extension_versions WHERE digest IN (${marks(digests)})`,
        params: digests,
      });
      return rows.map(mapVersion);
    },
    list: (page) =>
      listPage({
        table: 'extension_versions',
        select: selectCols(VERSION_INFO_COLS),
        tag: 'ext',
        order: ['installed_at', 'digest'],
        ...filters([['extension_id', page?.extensionId]]),
        page,
        map: mapVersionInfo,
      }),
    async uninstall(digest, opts) {
      const unused: Guard = {
        sql: 'EXISTS (SELECT 1 FROM extension_versions WHERE digest = ?) AND NOT EXISTS (SELECT 1 FROM workspace_extensions WHERE digest = ? OR previous_digest = ?)',
        params: [digest, digest, digest],
      };
      const [res] = await write(
        [
          {
            sql: `DELETE FROM extension_versions WHERE digest = ? AND ${unused.sql}`,
            params: [digest, ...unused.params],
          },
        ],
        { audit: opts?.audit, guard: unused, fk: 'delete' },
      );
      if (res?.changes) return;
      if ((await extensions.byDigest(digest)) === undefined) notFound('extension version');
      conflict('the version is used by a workspace, now or as the one to go back to');
    },
  };

  // -------------------------------------------------------------------------------------------------------------
  const ON_SELECT = `SELECT we.workspace_id, we.extension_id, we.digest, v.version, we.previous_digest, we.writes, we.updated_at
    FROM workspace_extensions we JOIN extension_versions v ON v.digest = we.digest WHERE we.workspace_id = ?`;

  const workspaceExtensions: Storage['workspaceExtensions'] = {
    async list(workspaceId) {
      const rows = await driver.all({ sql: `${ON_SELECT} ORDER BY we.extension_id`, params: [workspaceId] });
      return rows.map(mapWorkspaceExtension);
    },
    async byDigest(digest) {
      const rows = await driver.all({
        sql: `SELECT w.id, w.name FROM workspace_extensions we JOIN workspaces w ON w.id = we.workspace_id
          WHERE we.digest = ? ORDER BY w.name, w.id LIMIT 100`,
        params: [digest],
      });
      return rows.map((r) => ({ id: String(r['id']), name: String(r['name']) }));
    },
    async set({ workspaceId, digest, expect }, now, opts) {
      if ((await workspaces.get(workspaceId)) === undefined) notFound('workspace');
      const version = (await extensions.byDigest(digest)) ?? notFound('extension version');
      const ext = version.extensionId;
      const row = 'SELECT 1 FROM workspace_extensions WHERE workspace_id = ? AND extension_id = ?';
      const asExpected: Guard =
        expect === null
          ? {
              sql: `NOT EXISTS (${row}) AND (SELECT COUNT(*) FROM workspace_extensions WHERE workspace_id = ?) < ${MAX_WORKSPACE_EXTENSIONS}`,
              params: [workspaceId, ext, workspaceId],
            }
          : { sql: `EXISTS (${row} AND digest = ?)`, params: [workspaceId, ext, expect] };
      const [res] = await write(
        [
          {
            sql: `INSERT INTO workspace_extensions (workspace_id, extension_id, digest, previous_digest, updated_at)
              SELECT ?, ?, ?, NULL, ? WHERE ${asExpected.sql}
              ON CONFLICT (workspace_id, extension_id) DO UPDATE SET
                previous_digest = CASE WHEN digest = excluded.digest THEN previous_digest ELSE digest END,
                -- Another version may write something else: an owner allows it anew.
                writes = CASE WHEN digest = excluded.digest THEN writes ELSE 0 END,
                digest = excluded.digest,
                updated_at = excluded.updated_at`,
            params: [workspaceId, ext, digest, now, ...asExpected.params],
          },
        ],
        {
          audit: opts?.audit,
          guard: and(asExpected, exists('workspaces', workspaceId), {
            sql: 'EXISTS (SELECT 1 FROM extension_versions WHERE digest = ?)',
            params: [digest],
          }),
          fk: 'create',
        },
      );
      const on = (await workspaceExtensions.list(workspaceId)).find((e) => e.extensionId === ext);
      if (res?.changes && on) return on;
      if (expect === null && on === undefined)
        conflict(`a workspace has at most ${MAX_WORKSPACE_EXTENSIONS} extensions`);
      return conflict('the extension changed since it was read');
    },
    async setWrites({ workspaceId, extensionId, digest, writes }, opts) {
      const on: Guard = {
        sql: 'EXISTS (SELECT 1 FROM workspace_extensions WHERE workspace_id = ? AND extension_id = ? AND digest = ?)',
        params: [workspaceId, extensionId, digest],
      };
      const [res] = await write(
        [
          {
            sql: 'UPDATE workspace_extensions SET writes = ? WHERE workspace_id = ? AND extension_id = ? AND digest = ?',
            params: [bit(writes), workspaceId, extensionId, digest],
          },
        ],
        { audit: opts?.audit, guard: on },
      );
      const found = (await workspaceExtensions.list(workspaceId)).find((e) => e.extensionId === extensionId);
      if (found === undefined) notFound('extension of the workspace');
      if (!res?.changes) conflict('the extension changed since it was read');
      return found;
    },
    async remove(workspaceId, extensionId, opts) {
      const on: Guard = {
        sql: 'EXISTS (SELECT 1 FROM workspace_extensions WHERE workspace_id = ? AND extension_id = ?)',
        params: [workspaceId, extensionId],
      };
      const from = (table: string): SqlStatement => ({
        sql: `DELETE FROM ${table} WHERE workspace_id = ? AND extension_id = ?`,
        params: [workspaceId, extensionId],
      });
      const res = await write([from('grant_extensions'), from('workspace_extensions')], {
        audit: opts?.audit,
        guard: on,
        fk: 'delete',
      });
      if (!res[1]?.changes) notFound('extension of the workspace');
    },
  };

  // -------------------------------------------------------------------------------------------------------------
  const profiles: Storage['profiles'] = {
    get: (workspaceId, credentialId, revision) =>
      one(
        'SELECT profile FROM store_profiles WHERE workspace_id = ? AND credential_id = ? AND revision = ?',
        [workspaceId, credentialId, revision],
        (r) => String(r['profile']),
      ),
    async put(input, now) {
      // Nothing is written when the workspace is gone or the credential is no longer one of its own.
      await write([
        {
          sql: `INSERT INTO store_profiles (workspace_id, credential_id, revision, profile, updated_at)
            SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND credential_id = ?)
              OR EXISTS (SELECT 1 FROM personal_credentials WHERE workspace_id = ? AND id = ?)
            ON CONFLICT (workspace_id, credential_id) DO UPDATE SET
              revision = excluded.revision, profile = excluded.profile, updated_at = excluded.updated_at`,
          params: [
            input.workspaceId,
            input.credentialId,
            input.revision,
            input.profile,
            now,
            input.workspaceId,
            input.credentialId,
            input.workspaceId,
            input.credentialId,
          ],
        },
      ]);
    },
  };

  // -------------------------------------------------------------------------------------------------------------
  /** The key of grant_extensions refuses this too; this gives the refusal its name. */
  async function needSwitchedOn(workspaceId: string, ids: readonly string[]): Promise<void> {
    const on = new Set((await workspaceExtensions.list(workspaceId)).map((e) => e.extensionId));
    if (!ids.every((e) => on.has(e))) conflict('an extension is not on in the workspace');
  }
  async function writeGrant(
    workspaceId: string,
    ids: readonly string[],
    run: () => Promise<unknown>,
  ): Promise<void> {
    await needSwitchedOn(workspaceId, ids);
    try {
      await run();
    } catch (e) {
      // Switched off between the check and the batch.
      if (e instanceof StorageError && e.code === 'not-found') await needSwitchedOn(workspaceId, ids);
      throw e;
    }
  }
  const unique = (ids: readonly string[]): string[] => {
    need(Array.isArray(ids) && ids.every((e) => isText(e, 64)), 'grants.extensions');
    return [...new Set(ids)].sort();
  };
  const grantExtension = (grantId: string, extensionId: string, guard?: Guard): SqlStatement => ({
    sql: `INSERT INTO grant_extensions (grant_id, workspace_id, extension_id) SELECT id, workspace_id, ? FROM grants WHERE id = ?${guard ? ` AND ${guard.sql}` : ''}`,
    params: [extensionId, grantId, ...(guard?.params ?? [])],
  });
  function quotasMoved(row: unknown): never {
    if (row === undefined) notFound('record');
    return conflict('the quotas changed while this was saved: read them again');
  }
  const removedGrant = (key: string): Promise<string | undefined> =>
    one('SELECT value FROM settings WHERE key = ?', [key], (r) => String(r['value']));

  const grants: Storage['grants'] = {
    async create(input, now, opts) {
      checkCodes(input.packs, 'grants.packs');
      if (input.storeLimit !== undefined) checkStoreLimit(input.storeLimit);
      if (input.quotas !== undefined) checkQuotas(input.quotas, 'grants.quotas', { unlimited: true });
      const ids = unique(input.extensions);
      if ((await workspaces.get(input.workspaceId)) === undefined) notFound('workspace');
      if ((await users.get(input.userId)) === undefined) notFound('user');
      const key = removedGrantKey(input.workspaceId, input.userId);
      const left = await removedGrant(key);
      const removed = left === undefined ? undefined : parseRemovedGrant(left);
      const seen = opts?.ifQuotas;
      let guard: Guard | undefined;
      if (seen !== undefined) {
        const same = quotasAre('quotas', seen.workspace);
        if (QUOTA_FIELDS.some((f) => (seen.removed?.[f] ?? null) !== (removed?.quotas?.[f] ?? null)))
          quotasMoved(input);
        guard = {
          sql: `EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND ${same.sql})
            AND (SELECT value FROM settings WHERE key = ?) IS ?`,
          params: [input.workspaceId, ...same.params, key, left ?? null],
        };
      }
      const gid = id('grt');
      const values: SqlValue[] = [
        gid,
        input.workspaceId,
        input.userId,
        JSON.stringify(input.packs),
        bit(input.customerData),
        input.storeLimit ? JSON.stringify(input.storeLimit.websites) : null,
        input.storeLimit ? JSON.stringify(input.storeLimit.storeViews) : null,
        now,
        bit(input.writes === true),
        quotaColumn({ ...removed?.quotas, ...input.quotas }),
      ];
      const made: Guard = { sql: 'EXISTS (SELECT 1 FROM grants WHERE id = ?)', params: [gid] };
      let changes = 0;
      await writeGrant(input.workspaceId, ids, async () => {
        const res = await write(
          [
            {
              sql: `INSERT INTO grants (${GRANT_COLS.join(', ')}) SELECT ${marks(values)}${guard ? ` WHERE ${guard.sql}` : ''}`,
              params: [...values, ...(guard?.params ?? [])],
            },
            ...ids.map((e) => grantExtension(gid, e)),
            ...(removed === undefined
              ? []
              : [
                  {
                    sql: `UPDATE quota_usage SET grant_id = ? WHERE grant_id = ? AND ${made.sql}`,
                    params: [gid, removed.grant, ...made.params],
                  },
                  {
                    sql: `DELETE FROM settings WHERE key = ? AND ${made.sql}`,
                    params: [key, ...made.params],
                  },
                ]),
          ],
          { audit: forCreate(opts, gid), guard, fk: 'create' },
        );
        changes = res[0]?.changes ?? 0;
      });
      if (guard !== undefined && changes === 0) quotasMoved(input);
      return (await grants.get(gid)) as GrantRecord;
    },
    async removedQuotas(workspaceId, userId) {
      const left = await removedGrant(removedGrantKey(workspaceId, userId));
      return left === undefined ? undefined : parseRemovedGrant(left).quotas;
    },
    get: (gid) => one(`SELECT ${grantSelect()} FROM grants WHERE id = ?`, [gid], mapGrant),
    list: (page) =>
      listPage({
        table: 'grants',
        select: grantSelect(),
        tag: 'grt',
        ...filters([
          ['workspace_id', page?.workspaceId],
          ['user_id', page?.userId],
        ]),
        page,
        map: mapGrant,
      }),
    async update(gid, patch, opts) {
      const current = (await grants.get(gid)) ?? notFound('grant');
      const sets: Array<[string, SqlValue]> = [];
      if (patch.packs !== undefined) {
        checkCodes(patch.packs, 'grants.packs');
        sets.push(['packs', JSON.stringify(patch.packs)]);
      }
      if (patch.customerData !== undefined) sets.push(['customer_data', bit(patch.customerData)]);
      if (patch.writes !== undefined) sets.push(['writes', bit(patch.writes)]);
      if (patch.storeLimit !== undefined) {
        const limit = patch.storeLimit;
        if (limit !== null) checkStoreLimit(limit);
        sets.push(['websites', limit && JSON.stringify(limit.websites)]);
        sets.push(['store_views', limit && JSON.stringify(limit.storeViews)]);
      }
      if (patch.quotas !== undefined) {
        checkQuotas(patch.quotas, 'grants.quotas', { unlimited: true, removal: true });
        sets.push(['quotas', JSON.stringify(patch.quotas)]);
      }
      const seen = opts?.ifQuotas;
      let guard: Guard | undefined;
      if (seen !== undefined) {
        const own = quotasAre('g.quotas', seen.grant);
        const ws = quotasAre('w.quotas', seen.workspace);
        guard = {
          sql: `EXISTS (SELECT 1 FROM grants g JOIN workspaces w ON w.id = g.workspace_id
            WHERE g.id = ? AND ${own.sql} AND ${ws.sql})`,
          params: [gid, ...own.params, ...ws.params],
        };
      }
      const statements: SqlStatement[] = [];
      let ids: string[] = [];
      if (patch.extensions !== undefined) {
        ids = unique(patch.extensions);
        statements.push(
          {
            sql: `DELETE FROM grant_extensions WHERE grant_id = ?${guard ? ` AND ${guard.sql}` : ''}`,
            params: [gid, ...(guard?.params ?? [])],
          },
          ...ids.map((e) => grantExtension(gid, e, guard)),
        );
      }
      // Last: the guard reads what this changes.
      statements.push(patchSql('grants', gid, sets, guard));
      let changes = 0;
      await writeGrant(current.workspaceId, ids, async () => {
        const res = await write(statements, {
          audit: opts?.audit,
          guard: guard ?? exists('grants', gid),
          fk: 'create',
        });
        changes = res[res.length - 1]?.changes ?? 0;
      });
      if (guard !== undefined && changes === 0) quotasMoved(await grants.get(gid));
      return (await grants.get(gid)) ?? notFound('grant');
    },
    async delete(gid, now, opts) {
      if ((await grants.get(gid)) === undefined) notFound('grant');
      await write(
        [
          {
            sql: `UPDATE tokens SET revoked_at = ? WHERE kind = 'device' AND revoked_at IS NULL
              AND workspace_id = (SELECT workspace_id FROM grants WHERE id = ?)
              AND user_id = (SELECT user_id FROM grants WHERE id = ?)`,
            params: [now, gid, gid],
          },
          {
            sql: `DELETE FROM store_profiles WHERE credential_id IN (SELECT p.id FROM personal_credentials p
              JOIN grants g ON g.workspace_id = p.workspace_id AND g.user_id = p.user_id WHERE g.id = ?)`,
            params: [gid],
          },
          {
            sql: `DELETE FROM personal_credentials WHERE (workspace_id, user_id) IN
              (SELECT workspace_id, user_id FROM grants WHERE id = ?)`,
            params: [gid],
          },
          ...endedWith({ sql: 'grant_id = ?', params: [gid] }),
          // Before the row goes: what a grant made again continues with (ADR-0028).
          {
            sql: `INSERT INTO settings (key, value)
              SELECT 'gq:' || workspace_id || ':' || user_id, json_object('grant', id, 'quotas', json(quotas))
                FROM grants WHERE id = ?
                AND (quotas IS NOT NULL OR EXISTS (SELECT 1 FROM quota_usage WHERE grant_id = grants.id))
              ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
            params: [gid],
          },
          { sql: 'DELETE FROM grant_extensions WHERE grant_id = ?', params: [gid] },
          { sql: 'DELETE FROM grants WHERE id = ?', params: [gid] },
        ],
        { audit: opts?.audit, guard: exists('grants', gid) },
      );
    },
  };

  // -------------------------------------------------------------------------------------------------------------
  const live = (now: number): Guard => ({
    sql: 'revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
    params: [now],
  });

  const tokens: Storage['tokens'] = {
    async create(input, now, opts) {
      need(input.name.trim().length > 0 && input.name.length <= 100, 'tokens.name');
      need(/^[0-9a-f]{64}$/.test(input.hash), 'tokens.hash');
      need(
        input.kind === 'device' ? input.workspaceId !== undefined : input.workspaceId === undefined,
        'tokens.workspaceId',
      );
      // The device of an app is made by a consent only, which checks the client.
      need(input.oauthClientId === undefined, 'tokens.oauthClientId');
      const tid = id('tkn');
      const values: SqlValue[] = [
        tid,
        input.kind,
        input.userId,
        input.workspaceId ?? null,
        input.name,
        input.hash,
        input.issuedBy ?? null,
        input.customerData === true ? 1 : 0,
        now,
        input.expiresAt ?? null,
        input.writes === true ? 1 : 0,
      ];
      const workspace = input.workspaceId === undefined ? undefined : exists('workspaces', input.workspaceId);
      let cap: Guard | undefined;
      if (opts?.maxLive !== undefined) {
        need(isInt(opts.maxLive) && opts.maxLive > 0, 'tokens.maxLive');
        const l = live(now);
        cap = {
          sql: `(SELECT COUNT(*) FROM tokens WHERE user_id = ? AND kind = ? AND ${l.sql}) < ?`,
          params: [input.userId, input.kind, ...l.params, opts.maxLive],
        };
      }
      const entitled: Guard | undefined =
        opts?.entitled !== true
          ? undefined
          : input.workspaceId === undefined
            ? {
                sql: `EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL AND role <> 'member')`,
                params: [input.userId],
              }
            : {
                sql: `EXISTS (SELECT 1 FROM grants g JOIN users u ON u.id = g.user_id WHERE u.id = ? AND u.disabled_at IS NULL AND g.workspace_id = ?)`,
                params: [input.userId, input.workspaceId],
              };
      const guard = and(workspace, cap, entitled);
      const [res] = await write(
        [
          {
            sql: `INSERT INTO tokens (id, kind, user_id, workspace_id, name, hash, issued_by, customer_data, created_at, expires_at, writes) SELECT ${marks(values)}${guard ? ` WHERE ${guard.sql}` : ''}`,
            params: [...values, ...(guard?.params ?? [])],
          },
        ],
        { audit: forCreate(opts, tid), guard, fk: 'create' },
      );
      if (!res?.changes) {
        if (input.workspaceId !== undefined && (await workspaces.get(input.workspaceId)) === undefined)
          notFound('workspace');
        if (
          opts?.maxLive !== undefined &&
          (await tokens.countLive(input.userId, input.kind, now)) >= opts.maxLive
        )
          conflict('the user holds the most live tokens of this kind');
        conflict('the access of the user changed meanwhile');
      }
      return (await tokens.get(tid)) as TokenRecord;
    },
    get: (tid) => getById('tokens', TOKEN_COLS, tid, mapToken),
    byHash: (hash) => one(`SELECT ${selectCols(TOKEN_COLS)} FROM tokens WHERE hash = ?`, [hash], mapToken),
    list: (page) =>
      listPage({
        table: 'tokens',
        select: selectCols(TOKEN_COLS),
        tag: 'tkn',
        newestFirst: true,
        ...filters([
          ['user_id', page?.userId],
          ['workspace_id', page?.workspaceId],
          ['kind', page?.kind],
        ]),
        page,
        map: mapToken,
      }),
    async purge(before, max) {
      need(isInt(max) && max > 0, 'tokens.purge max');
      // A device that codes or tokens still point at stays until `oauth.purge` has removed them.
      const res = await driver.run({
        sql: `DELETE FROM tokens WHERE id IN (SELECT t.id FROM tokens t WHERE (t.revoked_at < ? OR t.expires_at < ?)
          AND NOT EXISTS (SELECT 1 FROM oauth_codes c WHERE c.device_id = t.id)
          AND NOT EXISTS (SELECT 1 FROM oauth_tokens o WHERE o.device_id = t.id) LIMIT ?)`,
        params: [before, before, max],
      });
      return res.changes;
    },
    async countLive(userId: string, kind: TokenKind, now: number) {
      const l = live(now);
      const n = await one(
        `SELECT COUNT(*) AS n FROM tokens WHERE user_id = ? AND kind = ? AND ${l.sql}`,
        [userId, kind, ...l.params],
        (r) => Number(r['n']),
      );
      return n ?? 0;
    },
    async revoke(tid, now, opts) {
      if ((await tokens.get(tid)) === undefined) notFound('token');
      await write(
        [
          { sql: 'UPDATE tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', params: [now, tid] },
          ...endedWith({ sql: 'token_id = ?', params: [tid] }),
        ],
        { audit: opts?.audit, guard: exists('tokens', tid) },
      );
    },
    async touch(tid, now) {
      try {
        await driver.run({
          sql: 'UPDATE tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)',
          params: [now, tid, now],
        });
      } catch {
        // best effort: never fails a request
      }
    },
  };

  // -------------------------------------------------------------------------------------------------------------
  const audit: Storage['audit'] = {
    async append(row) {
      const stmt = auditStatement(row, undefined);
      let rows: SqlRow[];
      try {
        rows = await driver.all({ sql: `${stmt.sql} RETURNING seq`, params: stmt.params ?? [] });
      } catch (e) {
        throw mapDbError(e, undefined);
      }
      const seq = Number(rows[0]?.['seq']);
      if (!Number.isSafeInteger(seq)) throw new Error('storage: audit insert returned no seq');
      return { seq, ...row };
    },
    async appendOnce(row) {
      // `at` has an index; the rest tells the row of a call from the events of its change.
      const stmt = auditStatement(row, {
        sql: `NOT EXISTS (SELECT 1 FROM audit WHERE at = ? AND request_id IS ? AND kind = ? AND action = ?
          AND duration_ms IS ?)`,
        params: [row.at, row.requestId ?? null, row.kind, row.action, row.durationMs ?? null],
      });
      try {
        await driver.run({ sql: stmt.sql, params: stmt.params ?? [] });
      } catch (e) {
        throw mapDbError(e, undefined);
      }
    },
    async list(page) {
      const limit = pageLimit(page);
      const { where, params } = filters([
        ['workspace_id', page?.workspaceId],
        ['user_id', page?.userId],
        ['extension_id', page?.extensionId],
      ]);
      if (page?.since !== undefined) {
        where.push('at >= ?');
        params.push(page.since);
      }
      if (page?.after !== undefined) {
        const [seq] = decodeCursor('aud', page.after, 'n') as [number];
        where.push('seq < ?');
        params.push(seq);
      }
      const rows = await driver.all({
        sql: `SELECT ${selectCols(AUDIT_COLS)} FROM audit${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`,
        params: [...params, limit + 1],
      });
      const slice = rows.slice(0, limit);
      const last = slice[slice.length - 1];
      const items: AuditRecord[] = slice.map(mapAudit);
      return {
        items,
        ...(rows.length > limit && last ? { next: encodeCursor('aud', [Number(last['seq'])]) } : {}),
      };
    },
    async purge(before, max) {
      need(isInt(max) && max > 0, 'audit.purge max');
      const res = await driver.run({
        sql: 'DELETE FROM audit WHERE seq IN (SELECT seq FROM audit WHERE at < ? ORDER BY seq LIMIT ?)',
        params: [before, max],
      });
      return res.changes;
    },
  };

  // -------------------------------------------------------------------------------------------------------------
  async function currentVersion(): Promise<number> {
    const read = async (): Promise<number> =>
      (await one('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations', [], (r) =>
        Number(r['v']),
      )) ?? 0;
    // One call on every start but the first: each is counted on Cloudflare (apps/worker/src/plans.ts).
    try {
      return await read();
    } catch (error) {
      if (!/no such table/i.test((error as Error).message)) throw error;
    }
    await driver.run({ sql: MIGRATIONS_TABLE });
    return read();
  }

  return {
    async migrate() {
      const from = await currentVersion();
      const newest = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
      if (from > newest) invalid('the database schema is newer than this server understands');
      let at = from;
      for (const m of MIGRATIONS) {
        if (m.version <= from) continue;
        try {
          await driver.batch(migrationBatch(m, Date.now()));
        } catch (e) {
          // Another process may have applied this step first.
          if ((await currentVersion()) >= m.version) {
            at = m.version;
            continue;
          }
          throw e;
        }
        at = m.version;
      }
      return { from, to: at };
    },
    schemaVersion: currentVersion,
    users,
    ...createIdentityStorage(driver, sql, id),
    personalCredentials: createPersonalStorage(sql),
    stores,
    credentials,
    workspaces,
    extensions,
    workspaceExtensions,
    profiles,
    grants,
    tokens,
    audit,
    pendingWrites: createPendingWriteStore(driver, sql),
    async access(tokenHash, workspaceSlug, now): Promise<AccessRow | undefined> {
      return one(accessSql('tokens t', 't.hash = ?'), [workspaceSlug, tokenHash, now], mapAccess);
    },
    limits: createLimitStore(driver, id),
    quotas: createQuotaStore(driver, (a) => auditStatement(a, undefined)),
    oauth: createOAuthStore(driver, sql, id),
    settings: {
      async get(key) {
        return one('SELECT value FROM settings WHERE key = ?', [key], (r) => String(r['value']));
      },
      async set(key, value, opts) {
        need(key.length > 0 && key.length <= 128, 'settings.key');
        await write(
          [
            {
              sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
              params: [key, value],
            },
          ],
          { audit: opts?.audit },
        );
      },
    },
    close: () => driver.close(),
  };
}
