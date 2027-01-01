// SPDX-License-Identifier: Apache-2.0
// What the repositories share: errors, input checks, the atomic write with its audit row, and reads.

import { decodeCursor, encodeCursor, pageLimit } from './cursor.ts';
import { AUDIT_COLS, selectCols } from './rows.ts';
import {
  type MutationOptions,
  type NewAuditRecord,
  type Page,
  type PageRequest,
  type SealedSecret,
  type SqlDriver,
  type SqlRow,
  type SqlStatement,
  type SqlValue,
  StorageError,
} from './types.ts';

export function invalid(message: string): never {
  throw new StorageError('invalid', message);
}
export function notFound(what: string): never {
  throw new StorageError('not-found', `${what} does not exist`);
}
export function conflict(message: string): never {
  throw new StorageError('conflict', message);
}
export function need(cond: boolean, message: string): void {
  if (!cond) invalid(message);
}
export const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);
export const isText = (s: unknown, max: number): boolean =>
  typeof s === 'string' && s.length > 0 && s.length <= max;
export const bit = (b: boolean): number => (b ? 1 : 0);
export const marks = (values: readonly unknown[]): string => values.map(() => '?').join(', ');

export const IMS_APP_IN_WORKSPACE = 'an ims-app credential cannot sign in for a workspace';

/** Turns driver constraint errors into `StorageError`s naming our columns, never request values. */
export function mapDbError(e: unknown, fk: 'create' | 'delete' | undefined): unknown {
  if (e instanceof StorageError) return e;
  const msg = e instanceof Error ? e.message : '';
  // The trigger of migration 4.
  if (msg.includes(IMS_APP_IN_WORKSPACE)) return new StorageError('conflict', IMS_APP_IN_WORKSPACE);
  const unique = /UNIQUE constraint failed: ([A-Za-z0-9_.]+(?:, [A-Za-z0-9_.]+)*)/.exec(msg);
  // The only index on the store alone is the one of the Adobe app.
  if (unique?.[1] === 'credentials.store_id')
    return new StorageError('conflict', 'the store already has an ims-app credential');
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

export interface Guard {
  readonly sql: string;
  readonly params: readonly SqlValue[];
}

export function auditStatement(a: NewAuditRecord, guard: Guard | undefined): SqlStatement {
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

export interface Sql {
  /** One atomic batch; the audit row (when asked for) goes first and counts nothing in the result. */
  write(
    statements: readonly SqlStatement[],
    o?: { audit?: NewAuditRecord | undefined; guard?: Guard | undefined; fk?: 'create' | 'delete' },
  ): Promise<ReadonlyArray<{ readonly changes: number }>>;
  forCreate(
    opts: MutationOptions | undefined,
    targetId: string,
    workspaceId?: string,
  ): NewAuditRecord | undefined;
  and(...guards: Array<Guard | undefined>): Guard | undefined;
  exists(table: string, rowId: string): Guard;
  one<T>(sql: string, params: readonly SqlValue[], map: (r: SqlRow) => T): Promise<T | undefined>;
  getById<T>(
    table: string,
    cols: readonly string[],
    rowId: string,
    map: (r: SqlRow) => T,
  ): Promise<T | undefined>;
  /** Keyset page over `(at, key)`, by default `(created_at, id)`, oldest first. */
  listPage<T>(o: {
    table: string;
    select: string;
    tag: string;
    order?: readonly [at: string, key: string];
    newestFirst?: boolean;
    where?: readonly string[];
    params?: readonly SqlValue[];
    page: PageRequest | undefined;
    map: (r: SqlRow) => T;
  }): Promise<Page<T>>;
  /** `column = ?` for every filter that was given. */
  filters(entries: ReadonlyArray<readonly [string, SqlValue | undefined]>): {
    where: string[];
    params: SqlValue[];
  };
  patchSql(table: string, rowId: string, sets: Array<[string, SqlValue]>, guard?: Guard): SqlStatement;
  /** The same secret under another master key, only while the stored value is `expect`. */
  rewrap(
    table: 'credentials' | 'personal_credentials',
    rowId: string,
    sealed: SealedSecret,
    expect: SealedSecret,
  ): Promise<boolean>;
}

/** A quota patch merged into the stored settings (RFC 7396: `null` removes a field); nothing left is NULL. */
const QUOTA_MERGE = `NULLIF(json_patch(COALESCE(quotas, '{}'), ?), '{}')`;

export function createSql(driver: SqlDriver): Sql {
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
    newestFirst?: boolean;
    where?: readonly string[];
    params?: readonly SqlValue[];
    page: PageRequest | undefined;
    map: (r: SqlRow) => T;
  }): Promise<Page<T>> {
    const limit = pageLimit(o.page);
    const [at, key] = o.order ?? ['created_at', 'id'];
    const [beyond, dir] = o.newestFirst ? ['<', 'DESC'] : ['>', 'ASC'];
    const where = [...(o.where ?? [])];
    const params: SqlValue[] = [...(o.params ?? [])];
    if (o.page?.after !== undefined) {
      const [time, rowKey] = decodeCursor(o.tag, o.page.after, 'ns') as [number, string];
      where.push(`(${at} ${beyond} ? OR (${at} = ? AND ${key} ${beyond} ?))`);
      params.push(time, time, rowKey);
    }
    const rows = await driver.all({
      sql: `SELECT ${o.select} FROM ${o.table}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ${at} ${dir}, ${key} ${dir} LIMIT ?`,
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
    const assign =
      sets.length === 0
        ? 'id = id'
        : sets.map(([c]) => `${c} = ${c === 'quotas' ? QUOTA_MERGE : '?'}`).join(', ');
    return {
      sql: `UPDATE ${table} SET ${assign} WHERE id = ?${extra}`,
      params: [...sets.map(([, v]) => v), rowId, ...more],
    };
  }

  /** The same secret under another master key, only while the stored value is `expect`. Compared by its parts. */
  async function rewrap(
    table: 'credentials' | 'personal_credentials',
    rowId: string,
    sealed: SealedSecret,
    expect: SealedSecret,
  ): Promise<boolean> {
    need(isInt(sealed.kv), `${table}.sealed`);
    const [res] = await write([
      {
        sql: `UPDATE ${table} SET sealed = ?, kv = ? WHERE id = ? AND kv = ? AND json_extract(sealed, '$.dk') = ? AND json_extract(sealed, '$.iv') = ? AND json_extract(sealed, '$.ct') = ?`,
        params: [JSON.stringify(sealed), sealed.kv, rowId, expect.kv, expect.dk, expect.iv, expect.ct],
      },
    ]);
    if (res?.changes) return true;
    if ((await one(`SELECT id FROM ${table} WHERE id = ?`, [rowId], () => true)) === undefined)
      notFound(table === 'credentials' ? 'credential' : 'personal credential');
    return false;
  }

  return { write, forCreate, and, exists, one, getById, listPage, filters, patchSql, rewrap };
}
