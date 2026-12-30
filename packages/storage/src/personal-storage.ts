// SPDX-License-Identifier: Apache-2.0
// The store logins people add to personal workspaces (ADR-0019). No route for shared credentials reaches this table.

import { mapPersonal, PERSONAL_COLS, selectCols } from './rows.ts';
import { conflict, type Guard, isInt, isText, marks, need, type Sql } from './sql.ts';
import type { PersonalCredentialRecord, SqlStatement, SqlValue, Storage } from './types.ts';

const ID = /^pcr_[a-z0-9_]{1,64}$/;

export function createPersonalStorage(sql: Sql): Storage['personalCredentials'] {
  const { write, forCreate, and, exists, one, getById, listPage, filters } = sql;

  const personal: Storage['personalCredentials'] = {
    get: (workspaceId, userId) =>
      one(
        `SELECT ${selectCols(PERSONAL_COLS)} FROM personal_credentials WHERE workspace_id = ? AND user_id = ?`,
        [workspaceId, userId],
        mapPersonal,
      ),
    byId: (pid) => getById('personal_credentials', PERSONAL_COLS, pid, mapPersonal),
    list: (page) =>
      listPage({
        table: 'personal_credentials',
        select: selectCols(PERSONAL_COLS),
        tag: 'pcr',
        ...filters([
          ['workspace_id', page?.workspaceId],
          ['user_id', page?.userId],
        ]),
        page,
        map: mapPersonal,
      }),
    async set(input, expect, now, opts) {
      need(ID.test(input.id) && (expect === null || expect.id === input.id), 'personalCredentials.id');
      need(input.hint.length <= 16, 'personalCredentials.hint');
      need(isInt(input.sealed.kv), 'personalCredentials.sealed');
      need(input.username === undefined || isText(input.username, 200), 'personalCredentials.username');
      need(input.expiresAt === undefined || isInt(input.expiresAt), 'personalCredentials.expiresAt');
      const secret: Array<[string, SqlValue]> = [
        ['auth_kind', input.authKind],
        ['username', input.username ?? null],
        ['sealed', JSON.stringify(input.sealed)],
        ['kv', input.sealed.kv],
        ['hint', input.hint],
        ['validation', input.validation ? JSON.stringify(input.validation) : null],
        ['expires_at', input.expiresAt ?? null],
        ['updated_at', now],
      ];
      const same: Guard =
        expect === null
          ? {
              sql: 'NOT EXISTS (SELECT 1 FROM personal_credentials WHERE workspace_id = ? AND user_id = ?)',
              params: [input.workspaceId, input.userId],
            }
          : {
              sql: 'EXISTS (SELECT 1 FROM personal_credentials WHERE id = ? AND workspace_id = ? AND user_id = ? AND revision = ?)',
              params: [expect.id, input.workspaceId, input.userId, expect.revision],
            };
      const guard = and(
        same,
        {
          sql: `EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND store_id = ? AND mode = 'personal')`,
          params: [input.workspaceId, input.storeId],
        },
        {
          sql: `EXISTS (SELECT 1 FROM grants g JOIN users u ON u.id = g.user_id
            WHERE g.workspace_id = ? AND u.id = ? AND u.disabled_at IS NULL)`,
          params: [input.workspaceId, input.userId],
        },
      ) as Guard;
      let statement: SqlStatement;
      if (expect === null) {
        const columns: Array<[string, SqlValue]> = [
          ['id', input.id],
          ['workspace_id', input.workspaceId],
          ['user_id', input.userId],
          ['store_id', input.storeId],
          ['revision', 1],
          ['created_at', now],
          ...secret,
        ];
        const values = columns.map(([, v]) => v);
        statement = {
          sql: `INSERT INTO personal_credentials (${columns.map(([c]) => c).join(', ')}) SELECT ${marks(values)} WHERE ${guard.sql}`,
          params: [...values, ...guard.params],
        };
      } else {
        statement = {
          sql: `UPDATE personal_credentials SET ${secret.map(([c]) => `${c} = ?`).join(', ')}, revision = revision + 1 WHERE id = ? AND ${guard.sql}`,
          params: [...secret.map(([, v]) => v), input.id, ...guard.params],
        };
      }
      const [res] = await write([statement], {
        audit: forCreate(opts, input.id, input.workspaceId),
        guard,
        fk: 'create',
      });
      if (!res?.changes) conflict('the login or the access of the person changed meanwhile');
      return (await personal.byId(input.id)) as PersonalCredentialRecord;
    },
    async delete(pid, opts) {
      const [, res] = await write(
        [
          {
            sql: 'DELETE FROM store_profiles WHERE credential_id = (SELECT id FROM personal_credentials WHERE id = ?)',
            params: [pid],
          },
          { sql: 'DELETE FROM personal_credentials WHERE id = ?', params: [pid] },
        ],
        { audit: opts?.audit, guard: exists('personal_credentials', pid) },
      );
      return !!res?.changes;
    },
    rewrap: (pid, sealed, expect) => sql.rewrap('personal_credentials', pid, sealed, expect),
    listNotWrappedWith: (kv, page) =>
      listPage({
        table: 'personal_credentials',
        select: selectCols(PERSONAL_COLS),
        tag: 'prk',
        where: ['kv <> ?'],
        params: [kv],
        page,
        map: mapPersonal,
      }),
  };
  return personal;
}
