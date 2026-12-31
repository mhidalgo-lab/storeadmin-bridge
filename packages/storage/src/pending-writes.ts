// SPDX-License-Identifier: Apache-2.0
// The changes that a person approves (ADR-0023). Every change of state is ONE batch: the first statement carries the
// whole condition, and each one after it applies only when the one before did (SQLite's `changes()`), the audit row
// included. A failing audit insert rolls the change back: no row, no approval, and no claim, so nothing is sent.

import { mapPendingWrite, PENDING_WRITE_COLS, selectCols } from './rows.ts';
import { auditStatement, conflict, type Guard, invalid, mapDbError, marks, type Sql } from './sql.ts';
import type {
  NewAuditRecord,
  PendingClaim,
  PendingWriteRecord,
  PendingWriteScope,
  PendingWriteStore,
  SqlDriver,
  SqlStatement,
  SqlValue,
  WriteLimits,
} from './types.ts';

const DAY_MS = 24 * 60 * 60_000;
/** A write that ended this long ago is deleted. */
const ENDED_RETENTION_MS = DAY_MS;
const LISTED = 20;
const ID_RE = /^[0-9a-f]{32}$/;

/** The text of a pending write: the only columns with values of the store or of the assistant. */
const CLEAR_TEXT = "summary = '', changes_json = '[]', confirmations_json = '[]', notes_json = '[]'";

/**
 * Removes the pending writes that match, for the batch that deletes or revokes what they belong to. One that is being
 * sent stays, without its text, so that its outcome is still recorded.
 */
export const endedWith = (match: Guard): readonly SqlStatement[] => [
  {
    sql: `UPDATE pending_writes SET ${CLEAR_TEXT} WHERE status = 'executing' AND ${match.sql}`,
    params: match.params,
  },
  { sql: `DELETE FROM pending_writes WHERE status <> 'executing' AND ${match.sql}`, params: match.params },
];

/** The same for every device that was revoked: at the end of a batch that revokes some, whatever chose them. */
export const endedOfRevoked: readonly SqlStatement[] = endedWith({
  sql: 'token_id IN (SELECT id FROM tokens WHERE revoked_at IS NOT NULL)',
  params: [],
});

/** A value of a JSON list column of another table. */
const listed = (column: string): string =>
  `EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = pending_writes.pack)`;

/**
 * Every switch still allows this write, and its person, grant and token are live (ADR-0023). Part of the statement
 * that changes the state, so that nothing can be turned off between the check and the change. One parameter: now.
 */
const ALLOWED = `EXISTS (SELECT 1 FROM users u, workspaces w, grants g, tokens t
  WHERE u.id = pending_writes.user_id AND u.disabled_at IS NULL
    AND w.id = pending_writes.workspace_id AND w.writes = 1
    AND (pending_writes.experimental = 0 OR w.writes_experimental = 1)
    AND g.id = pending_writes.grant_id AND g.workspace_id = w.id AND g.user_id = u.id AND g.writes = 1
    AND t.id = pending_writes.token_id AND t.kind = 'device' AND t.user_id = u.id AND t.workspace_id = w.id
    AND t.writes = 1 AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?)
    AND (t.oauth_client_id IS NULL OR EXISTS
      (SELECT 1 FROM oauth_clients c WHERE c.id = t.oauth_client_id AND c.disabled_at IS NULL))
    AND CASE WHEN pending_writes.extension_id IS NULL
      THEN ${listed('w.packs')} AND ${listed('g.packs')}
      ELSE EXISTS (SELECT 1 FROM workspace_extensions we
        JOIN grant_extensions ge ON ge.workspace_id = we.workspace_id AND ge.extension_id = we.extension_id
        WHERE ge.grant_id = g.id AND we.workspace_id = w.id AND we.extension_id = pending_writes.extension_id
          AND we.digest = pending_writes.extension_digest AND we.writes = 1)
      END)`;

/** An approval given in the client counts only while the workspace allows that. */
const clientAllowed = `EXISTS (SELECT 1 FROM workspaces p WHERE p.id = pending_writes.workspace_id AND p.write_approval = 'client')`;

const grantKey = (grantId: string): string => `wg:${grantId}`;
const SERVER_KEY = 'wd:';

/** Applies only when the statement before it changed something. */
const PREVIOUS: Guard = { sql: 'changes() > 0', params: [] };

export function createPendingWriteStore(driver: SqlDriver, sql: Sql): PendingWriteStore {
  /** `id`, as far as `scope` sees it. */
  const owned = (id: string, scope: PendingWriteScope): Guard => {
    const parts = ['id = ?', 'user_id = ?'];
    const params: SqlValue[] = [id, scope.userId];
    if (scope.tokenId !== undefined) {
      parts.push('token_id = ?');
      params.push(scope.tokenId);
    }
    if (scope.workspaceId !== undefined) {
      parts.push('workspace_id = ?');
      params.push(scope.workspaceId);
    }
    return { sql: parts.join(' AND '), params };
  };

  async function read(id: string, scope: PendingWriteScope): Promise<PendingWriteRecord | undefined> {
    if (!ID_RE.test(id)) return undefined;
    const g = owned(id, scope);
    return sql.one(
      `SELECT ${selectCols(PENDING_WRITE_COLS)} FROM pending_writes WHERE ${g.sql}`,
      g.params,
      mapPendingWrite,
    );
  }

  /** A batch without a leading audit row, so that `changes()` speaks of the statement before. */
  async function run(statements: readonly SqlStatement[]) {
    try {
      return await driver.batch(statements);
    } catch (e) {
      throw mapDbError(e, undefined);
    }
  }
  const after = (audit: NewAuditRecord | undefined): SqlStatement[] =>
    audit === undefined ? [] : [auditStatement(audit, PREVIOUS)];

  /** The window of `key` has room for one more. */
  const room = (key: string, limit: number, now: number): Guard => ({
    sql: 'NOT EXISTS (SELECT 1 FROM limit_windows WHERE key = ? AND window_start + window_ms > ? AND count >= ?)',
    params: [key, now, limit],
  });
  /** One more in the daily window of `key`, when the statement before it applied. */
  const charge = (key: string, now: number): SqlStatement => ({
    sql: `INSERT INTO limit_windows (key, window_start, count, allowed, window_ms) SELECT ?, ?, 1, 1, ? WHERE changes() > 0
      ON CONFLICT (key) DO UPDATE SET
        window_start = CASE WHEN window_start + window_ms <= ? THEN ? ELSE window_start END,
        count = CASE WHEN window_start + window_ms <= ? THEN 1 ELSE count + 1 END,
        window_ms = excluded.window_ms,
        allowed = 1`,
    params: [key, now, DAY_MS, now, now, now],
  });
  const checkLimits = ({ perGrant, perServer }: WriteLimits): void => {
    if (![perGrant, perServer].every((n) => Number.isSafeInteger(n) && n >= 1)) invalid('writes.limit');
  };

  return {
    async create(input, now, opts) {
      if (!ID_RE.test(input.id)) invalid('pendingWrites.id');
      const values: SqlValue[] = [
        input.id,
        input.userId,
        input.tokenId,
        input.workspaceId,
        input.grantId,
        input.tool,
        input.pack,
        input.extension?.id ?? null,
        input.extension?.digest ?? null,
        input.experimental ? 1 : 0,
        input.connection,
        input.operation,
        input.fingerprint,
        input.summary,
        JSON.stringify(input.changes),
        JSON.stringify(input.confirmations),
        JSON.stringify(input.notes),
        JSON.stringify(input.targets),
        'pending',
        now,
        input.expiresAt,
      ];
      const columns = PENDING_WRITE_COLS.filter(
        (c) => !['approved_via', 'outcome', 'error_code', 'ended_at'].includes(c),
      );
      // Inserted as if every switch allowed it, then taken back in the same batch when one does not: the condition
      // then reads the very columns that every later step reads.
      const cap: Guard = {
        sql: `(SELECT COUNT(*) FROM pending_writes WHERE user_id = ? AND status = 'pending' AND expires_at > ?) < ?`,
        params: [input.userId, now, opts.maxPending],
      };
      const res = await run([
        {
          sql: `INSERT INTO pending_writes (${columns.join(', ')}) SELECT ${marks(values)} WHERE ${cap.sql}`,
          params: [...values, ...cap.params],
        },
        { sql: `DELETE FROM pending_writes WHERE id = ? AND NOT ${ALLOWED}`, params: [input.id, now] },
        ...(opts.audit === undefined
          ? []
          : [
              auditStatement(opts.audit, {
                sql: 'EXISTS (SELECT 1 FROM pending_writes WHERE id = ?)',
                params: [input.id],
              }),
            ]),
      ]);
      if (!res[0]?.changes) conflict('pending-cap');
      if (res[1]?.changes) conflict('writes-off');
      return (await read(input.id, { userId: input.userId })) as PendingWriteRecord;
    },

    get: read,

    async listPending(userId, now) {
      const rows = await driver.all({
        sql: `SELECT ${selectCols(PENDING_WRITE_COLS)} FROM pending_writes
          WHERE user_id = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC, id LIMIT ${LISTED}`,
        params: [userId, now],
      });
      return rows.map(mapPendingWrite);
    },

    async decide(id, scope, decision, via, now, limits, opts) {
      if (!ID_RE.test(id)) return 'not_pending';
      const g = owned(id, scope);
      if (decision === 'decline') {
        const [res] = await run([
          {
            sql: `UPDATE pending_writes SET status = 'declined', ended_at = ?, ${CLEAR_TEXT}
              WHERE ${g.sql} AND status = 'pending' AND expires_at > ?`,
            params: [now, ...g.params, now],
          },
          ...after(opts?.audit),
        ]);
        return res?.changes ? 'ok' : 'not_pending';
      }
      checkLimits(limits);
      const rooms = [
        room(grantKey(limits.grantId), limits.perGrant, now),
        room(SERVER_KEY, limits.perServer, now),
      ];
      const [res] = await run([
        {
          sql: `UPDATE pending_writes SET status = 'approved', approved_via = ?
            WHERE ${g.sql} AND status = 'pending' AND expires_at > ? AND grant_id = ?
              ${via === 'client' ? `AND ${clientAllowed}` : ''}
              AND ${rooms.map((r) => r.sql).join(' AND ')} AND ${ALLOWED}`,
          params: [via, ...g.params, now, limits.grantId, ...rooms.flatMap((r) => r.params), now],
        },
        charge(grantKey(limits.grantId), now),
        charge(SERVER_KEY, now),
        ...after(opts?.audit),
      ]);
      if (res?.changes) return 'ok';
      // Nothing was written. Reading afterwards only picks what to say.
      const found = await read(id, scope);
      if (found?.status !== 'pending' || found.expiresAt <= now) return 'not_pending';
      const state = await sql.one(
        `SELECT ${ALLOWED} AS allowed, ${clientAllowed} AS client FROM pending_writes WHERE id = ?`,
        [now, id],
        (r) => ({ allowed: Number(r['allowed']) === 1, client: Number(r['client']) === 1 }),
      );
      if (state?.allowed !== true) return 'writes_off';
      return via === 'client' && !state.client ? 'policy' : 'limit';
    },

    async claim(id, scope, fingerprint, now, opts) {
      if (!ID_RE.test(id)) return 'not_approved';
      const g = owned(id, scope);
      const [res] = await run([
        {
          sql: `UPDATE pending_writes SET status = 'executing'
            WHERE ${g.sql} AND status = 'approved' AND expires_at > ? AND fingerprint = ?
              AND (approved_via = 'panel' OR ${clientAllowed}) AND ${ALLOWED}`,
          params: [...g.params, now, fingerprint, now],
        },
        auditStatement(opts.audit, PREVIOUS),
      ]);
      if (res?.changes) return 'claimed';
      const found = await read(id, scope);
      let out: PendingClaim = 'writes_off';
      if (found?.status !== 'approved') out = 'not_approved';
      else if (found.expiresAt <= now) out = 'expired';
      else if (found.fingerprint !== fingerprint) out = 'mismatch';
      return out;
    },

    async finish(id, scope, outcome, errorCode, now, opts) {
      if (!ID_RE.test(id)) return false;
      const g = owned(id, scope);
      const [res] = await run([
        {
          sql: `UPDATE pending_writes SET status = 'done', outcome = ?, error_code = ?, ended_at = ?, ${CLEAR_TEXT}
            WHERE ${g.sql} AND status = 'executing'`,
          params: [outcome, errorCode, now, ...g.params],
        },
        ...after(opts?.audit),
      ]);
      return (res?.changes ?? 0) > 0;
    },

    async remaining(limits, now) {
      checkLimits(limits);
      const keys = [grantKey(limits.grantId), SERVER_KEY];
      const rows = await driver.all({
        sql: `SELECT key, count FROM limit_windows WHERE key IN (?, ?) AND window_start + window_ms > ?`,
        params: [...keys, now],
      });
      const used = new Map(rows.map((r) => [String(r['key']), Number(r['count'])]));
      const left = (key: string, limit: number): number => Math.max(0, limit - (used.get(key) ?? 0));
      return { grant: left(keys[0] as string, limits.perGrant), server: left(SERVER_KEY, limits.perServer) };
    },

    async purge(now, max) {
      if (!Number.isSafeInteger(max) || max < 1) invalid('pendingWrites.purge max');
      const [, res] = await run([
        // Expiry is no event, so nothing else empties a write that nobody answered or sent.
        {
          sql: `UPDATE pending_writes SET ${CLEAR_TEXT} WHERE ended_at IS NULL AND expires_at <= ? AND summary <> ''`,
          params: [now],
        },
        {
          sql: `DELETE FROM pending_writes WHERE id IN (SELECT id FROM pending_writes
            WHERE ended_at < ? OR (ended_at IS NULL AND expires_at < ?) LIMIT ?)`,
          params: [now - ENDED_RETENTION_MS, now - ENDED_RETENTION_MS, max],
        },
      ]);
      return res?.changes ?? 0;
    },
  };
}
