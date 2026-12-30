// SPDX-License-Identifier: Apache-2.0
// Every query of the `Storage` interface, written once in SQLite dialect over a `SqlDriver`. Mutations are one batch
// each (atomic); with `MutationOptions.audit` the audit row is the first statement of that batch. A condition that
// decides a change is part of the statement, and the audit row carries the same one: no change, no row. Reads made
// before a batch only choose which error to report.

import { decodeCursor, encodeCursor, pageLimit } from './cursor.ts';
import { newId, secureRandom } from './ids.ts';
import { createLimitStore } from './limits.ts';
import { MIGRATIONS, MIGRATIONS_TABLE, migrationBatch } from './migrations.ts';
import {
  ACCESS_SELECT,
  AUDIT_COLS,
  CREDENTIAL_COLS,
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
  type AccessRow,
  type AuditRecord,
  type CredentialRecord,
  type ExtensionVersionRecord,
  type GrantRecord,
  type MutationOptions,
  type NewAuditRecord,
  type Page,
  type PageRequest,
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

function invalid(message: string): never {
  throw new StorageError('invalid', message);
}
function notFound(what: string): never {
  throw new StorageError('not-found', `${what} does not exist`);
}
function conflict(message: string): never {
  throw new StorageError('conflict', message);
}
function need(cond: boolean, message: string): void {
  if (!cond) invalid(message);
}
const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);
const isText = (s: unknown, max: number): boolean => typeof s === 'string' && s.length > 0 && s.length <= max;
const bit = (b: boolean): number => (b ? 1 : 0);
const marks = (values: readonly unknown[]): string => values.map(() => '?').join(', ');

function checkCodes(codes: readonly string[], field: string): void {
  need(Array.isArray(codes) && codes.length <= 1000 && codes.every((c) => isText(c, 64)), field);
}
function checkStoreLimit(limit: StoreLimitRecord): void {
  checkCodes(limit.websites, 'grants.storeLimit');
  checkCodes(limit.storeViews, 'grants.storeLimit');
  need(limit.websites.length + limit.storeViews.length > 0, 'grants.storeLimit');
}

/** Turns driver constraint errors into `StorageError`s naming our columns, never request values. */
function mapDbError(e: unknown, fk: 'create' | 'delete' | undefined): unknown {
  if (e instanceof StorageError) return e;
  const msg = e instanceof Error ? e.message : '';
  const unique = /UNIQUE constraint failed: ([A-Za-z0-9_.]+(?:, [A-Za-z0-9_.]+)*)/.exec(msg);
  if (unique) return new StorageError('conflict', `${unique[1]} is already in use`);
  if (/FOREIGN KEY constraint failed/.test(msg)) {
    return fk === 'delete'
      ? new StorageError('conflict', 'the record is still referenced')
      : new StorageError('not-found', 'a referenced record does not exist');
  }
  const notNull = /NOT NULL constraint failed: ([A-Za-z0-9_.]+)/.exec(msg);
  if (notNull) return new StorageError('invalid', `${notNull[1]} is required`);
  if (/CHECK constraint failed/.test(msg))
    return new StorageError('invalid', 'a field is outside its allowed values');
  return e;
}

interface Guard {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

function auditStatement(a: NewAuditRecord, guard: Guard | undefined): SqlStatement {
  const params: SqlValue[] = [
    a.at,
    a.kind,
    a.action,
    a.outcome,
    a.userId ?? null,
    a.tokenId ?? null,
    a.workspaceId ?? null,
    a.targetId ?? null,
    a.extensionId ?? null,
    a.extensionVersion ?? null,
    a.extensionDigest ?? null,
    a.previousDigest ?? null,
    a.argNames === undefined ? null : JSON.stringify(a.argNames),
    a.errorCode ?? null,
    a.upstreamRequests ?? null,
    a.durationMs ?? null,
    a.requestId ?? null,
  ];
  return {
    sql: `INSERT INTO audit (${AUDIT_COLS.slice(1).join(', ')}) SELECT ${marks(params)}${guard ? ` WHERE ${guard.sql}` : ''}`,
    params: [...params, ...(guard?.params ?? [])],
  };
}

export function createSqlStorage(driver: SqlDriver, options: SqlStorageOptions = {}): Storage {
  const random = options.random ?? secureRandom;
  const id = (prefix: string): string => newId(prefix, random);

  /** One atomic batch; the audit row (when asked for) goes first and counts nothing in the result. */
  async function write(
    statements: readonly SqlStatement[],
    o: { audit?: NewAuditRecord | undefined; guard?: Guard | undefined; fk?: 'create' | 'delete' } = {},
  ): Promise<ReadonlyArray<{ readonly changes: number }>> {
    const all = o.audit ? [auditStatement(o.audit, o.guard), ...statements] : [...statements];
    try {
      const res = await driver.batch(all);
      return o.audit ? res.slice(1) : res;
    } catch (e) {
      throw mapDbError(e, o.fk);
    }
  }
  const forCreate = (
    opts: MutationOptions | undefined,
    targetId: string,
    workspaceId?: string,
  ): NewAuditRecord | undefined =>
    opts?.audit
      ? {
          ...opts.audit,
          targetId: opts.audit.targetId ?? targetId,
          ...(workspaceId === undefined ? {} : { workspaceId: opts.audit.workspaceId ?? workspaceId }),
        }
      : undefined;
  const and = (...guards: Array<Guard | undefined>): Guard | undefined => {
    const all = guards.filter((g) => g !== undefined);
    return all.length === 0
      ? undefined
      : { sql: all.map((g) => `(${g.sql})`).join(' AND '), params: all.flatMap((g) => g.params) };
  };
  /** Holds unless `uid` is an enabled owner and no other enabled owner exists. */
  const otherOwnerRemains = (uid: string): Guard => ({
    sql: `(NOT EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'owner' AND disabled_at IS NULL) OR EXISTS (SELECT 1 FROM users WHERE id <> ? AND role = 'owner' AND disabled_at IS NULL))`,
    params: [uid, uid],
  });
  const exists = (table: string, rowId: string): Guard => ({
    sql: `EXISTS (SELECT 1 FROM ${table} WHERE id = ?)`,
    params: [rowId],
  });

  async function one<T>(
    sql: string,
    params: readonly SqlValue[],
    map: (r: SqlRow) => T,
  ): Promise<T | undefined> {
    const rows = await driver.all({ sql, params });
    const row = rows[0];
    return row ? map(row) : undefined;
  }
  async function getById<T>(
    table: string,
    cols: readonly string[],
    rowId: string,
    map: (r: SqlRow) => T,
  ): Promise<T | undefined> {
    return one(`SELECT ${selectCols(cols)} FROM ${table} WHERE id = ?`, [rowId], map);
  }

  /** Keyset page ascending over `(at, key)`, by default `(created_at, id)`. */
  async function listPage<T>(o: {
    table: string;
    select: string;
    tag: string;
    order?: readonly [at: string, key: string];
    where?: readonly string[];
    params?: readonly SqlValue[];
    page: PageRequest | undefined;
    map: (r: SqlRow) => T;
  }): Promise<Page<T>> {
    const limit = pageLimit(o.page);
    const [at, key] = o.order ?? ['created_at', 'id'];
    const where = [...(o.where ?? [])];
    const params: SqlValue[] = [...(o.params ?? [])];
    if (o.page?.after !== undefined) {
      const [time, rowKey] = decodeCursor(o.tag, o.page.after, 'ns') as [number, string];
      where.push(`(${at} > ? OR (${at} = ? AND ${key} > ?))`);
      params.push(time, time, rowKey);
    }
    const rows = await driver.all({
      sql: `SELECT ${o.select} FROM ${o.table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ${at} ASC, ${key} ASC LIMIT ?`,
      params: [...params, limit + 1],
    });
    const slice = rows.slice(0, limit);
    const last = slice[slice.length - 1];
    const more = rows.length > limit && last !== undefined;
    return {
      items: slice.map(o.map),
      ...(more ? { next: encodeCursor(o.tag, [Number(last[at]), String(last[key])]) } : {}),
    };
  }

  /** `column = ?` for every filter that was given. */
  function filters(entries: ReadonlyArray<readonly [string, SqlValue | undefined]>): {
    where: string[];
    params: SqlValue[];
  } {
    const where: string[] = [];
    const params: SqlValue[] = [];
    for (const [column, value] of entries) {
      if (value === undefined) continue;
      where.push(`${column} = ?`);
      params.push(value);
    }
    return { where, params };
  }

  function patchSql(
    table: string,
    rowId: string,
    sets: Array<[string, SqlValue]>,
    guard?: Guard,
  ): SqlStatement {
    const extra = guard ? ` AND ${guard.sql}` : '';
    const more = guard ? guard.params : [];
    const assign = sets.length === 0 ? 'id = id' : sets.map(([c]) => `${c} = ?`).join(', ');
    return {
      sql: `UPDATE ${table} SET ${assign} WHERE id = ?${extra}`,
      params: [...sets.map(([, v]) => v), rowId, ...more],
    };
  }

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
          guarded(
            'DELETE FROM grant_extensions WHERE grant_id IN (SELECT id FROM grants WHERE user_id = ?)',
            [uid],
          ),
          guarded('DELETE FROM grants WHERE user_id = ?', [uid]),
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
    async rewrap(cid, sealed, expect) {
      need(isInt(sealed.kv), 'credentials.sealed');
      // Compared by its parts, not by the JSON text.
      const [res] = await write([
        {
          sql: `UPDATE credentials SET sealed = ?, kv = ? WHERE id = ? AND kv = ? AND json_extract(sealed, '$.dk') = ? AND json_extract(sealed, '$.iv') = ? AND json_extract(sealed, '$.ct') = ?`,
          params: [JSON.stringify(sealed), sealed.kv, cid, expect.kv, expect.dk, expect.iv, expect.ct],
        },
      ]);
      if (res?.changes) return true;
      if ((await credentials.get(cid)) === undefined) notFound('credential');
      return false;
    },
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
  }

  const workspaces: Storage['workspaces'] = {
    async create(input, now, opts) {
      need(SLUG.test(input.slug), 'workspaces.slug');
      need(input.name.trim().length > 0 && input.name.length <= 200, 'workspaces.name');
      checkCodes(input.packs, 'workspaces.packs');
      need(input.storeView === undefined || isText(input.storeView, 64), 'workspaces.storeView');
      if ((await stores.get(input.storeId)) === undefined) notFound('store');
      await needCredentialOf(input.credentialId, input.storeId);
      const wid = id('wsp');
      const values: SqlValue[] = [
        wid,
        input.slug,
        input.name,
        input.storeId,
        input.credentialId,
        input.storeView ?? null,
        JSON.stringify(input.packs),
        bit(input.customerData),
        now,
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
      if (patch.storeView !== undefined) {
        need(patch.storeView === null || isText(patch.storeView, 64), 'workspaces.storeView');
        sets.push(['store_view', patch.storeView]);
      }
      const statements: SqlStatement[] = [];
      if (patch.credentialId !== undefined) {
        await needCredentialOf(patch.credentialId, current.storeId);
        sets.push(['credential_id', patch.credentialId]);
        statements.push({
          sql: 'DELETE FROM store_profiles WHERE workspace_id = ? AND credential_id <> ?',
          params: [wid, patch.credentialId],
        });
      }
      statements.push(patchSql('workspaces', wid, sets));
      await write(statements, { audit: opts?.audit, guard: exists('workspaces', wid) });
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
          from('grant_extensions'),
          from('grants'),
          from('workspace_extensions'),
          from('store_profiles'),
          from('workspaces', 'id'),
        ],
        { audit: opts?.audit, guard: exists('workspaces', wid), fk: 'delete' },
      );
    },
  };

  // -------------------------------------------------------------------------------------------------------------
  const extensions: Storage['extensions'] = {
    async install(input, now, opts) {
      need(EXTENSION_ID.test(input.extensionId) && input.extensionId.length <= 64, 'extensions.extensionId');
      need(DIGEST.test(input.digest), 'extensions.digest');
      need(isText(input.version, 32), 'extensions.version');
      need(isText(input.title, 200), 'extensions.title');
      need(input.manifest.length > 0, 'extensions.manifest');
      const values: SqlValue[] = [
        input.digest,
        input.extensionId,
        input.version,
        input.title,
        now,
        input.installedBy ?? null,
        input.manifest,
      ];
      await write(
        [
          {
            sql: `INSERT INTO extension_versions (${VERSION_COLS.join(', ')}) VALUES (${marks(values)})`,
            params: values,
          },
        ],
        { audit: opts?.audit },
      );
      return (await extensions.byDigest(input.digest)) as ExtensionVersionRecord;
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
  const ON_SELECT = `SELECT we.workspace_id, we.extension_id, we.digest, v.version, we.previous_digest, we.updated_at
    FROM workspace_extensions we JOIN extension_versions v ON v.digest = we.digest WHERE we.workspace_id = ?`;

  const workspaceExtensions: Storage['workspaceExtensions'] = {
    async list(workspaceId) {
      const rows = await driver.all({ sql: `${ON_SELECT} ORDER BY we.extension_id`, params: [workspaceId] });
      return rows.map(mapWorkspaceExtension);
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
      // Nothing is written when the workspace is gone or uses another credential by now.
      await write([
        {
          sql: `INSERT INTO store_profiles (workspace_id, credential_id, revision, profile, updated_at)
            SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND credential_id = ?)
            ON CONFLICT (workspace_id) DO UPDATE SET credential_id = excluded.credential_id,
              revision = excluded.revision, profile = excluded.profile, updated_at = excluded.updated_at`,
          params: [
            input.workspaceId,
            input.credentialId,
            input.revision,
            input.profile,
            now,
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
  const grantExtension = (grantId: string, extensionId: string): SqlStatement => ({
    sql: 'INSERT INTO grant_extensions (grant_id, workspace_id, extension_id) SELECT id, workspace_id, ? FROM grants WHERE id = ?',
    params: [extensionId, grantId],
  });

  const grants: Storage['grants'] = {
    async create(input, now, opts) {
      checkCodes(input.packs, 'grants.packs');
      if (input.storeLimit !== undefined) checkStoreLimit(input.storeLimit);
      const ids = unique(input.extensions);
      if ((await workspaces.get(input.workspaceId)) === undefined) notFound('workspace');
      if ((await users.get(input.userId)) === undefined) notFound('user');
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
      ];
      await writeGrant(input.workspaceId, ids, () =>
        write(
          [
            {
              sql: `INSERT INTO grants (id, workspace_id, user_id, packs, customer_data, websites, store_views, created_at) VALUES (${marks(values)})`,
              params: values,
            },
            ...ids.map((e) => grantExtension(gid, e)),
          ],
          { audit: forCreate(opts, gid), fk: 'create' },
        ),
      );
      return (await grants.get(gid)) as GrantRecord;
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
      if (patch.storeLimit !== undefined) {
        const limit = patch.storeLimit;
        if (limit !== null) checkStoreLimit(limit);
        sets.push(['websites', limit && JSON.stringify(limit.websites)]);
        sets.push(['store_views', limit && JSON.stringify(limit.storeViews)]);
      }
      const statements: SqlStatement[] = [patchSql('grants', gid, sets)];
      let ids: string[] = [];
      if (patch.extensions !== undefined) {
        ids = unique(patch.extensions);
        statements.push(
          { sql: 'DELETE FROM grant_extensions WHERE grant_id = ?', params: [gid] },
          ...ids.map((e) => grantExtension(gid, e)),
        );
      }
      await writeGrant(current.workspaceId, ids, () =>
        write(statements, { audit: opts?.audit, guard: exists('grants', gid), fk: 'create' }),
      );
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
            sql: `INSERT INTO tokens (id, kind, user_id, workspace_id, name, hash, issued_by, customer_data, created_at, expires_at) SELECT ${marks(values)}${guard ? ` WHERE ${guard.sql}` : ''}`,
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
        ...filters([
          ['user_id', page?.userId],
          ['workspace_id', page?.workspaceId],
          ['kind', page?.kind],
        ]),
        page,
        map: mapToken,
      }),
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
        [{ sql: 'UPDATE tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', params: [now, tid] }],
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
    await driver.run({ sql: MIGRATIONS_TABLE });
    return (
      (await one('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations', [], (r) =>
        Number(r['v']),
      )) ?? 0
    );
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
    stores,
    credentials,
    workspaces,
    extensions,
    workspaceExtensions,
    profiles,
    grants,
    tokens,
    audit,
    async access(tokenHash, workspaceSlug, now): Promise<AccessRow | undefined> {
      return one(
        `SELECT ${ACCESS_SELECT}
         FROM tokens t
         JOIN users u ON u.id = t.user_id
         JOIN workspaces w ON w.slug = ? AND w.id = t.workspace_id
         JOIN grants g ON g.workspace_id = w.id AND g.user_id = u.id
         JOIN stores s ON s.id = w.store_id
         JOIN credentials c ON c.id = w.credential_id
         WHERE t.hash = ? AND t.kind = 'device' AND t.revoked_at IS NULL
           AND (t.expires_at IS NULL OR t.expires_at > ?) AND u.disabled_at IS NULL`,
        [workspaceSlug, tokenHash, now],
        mapAccess,
      );
    },
    limits: createLimitStore(driver, id),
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
