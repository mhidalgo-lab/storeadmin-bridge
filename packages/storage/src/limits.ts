// SPDX-License-Identifier: Apache-2.0
// Shared limits in SQL: they hold across processes because each decision is one statement or one batch.

import { quotaPurgeStatement } from './quotas.ts';
import { type LimitStore, type SqlDriver, type SqlStatement, StorageError } from './types.ts';

const posInt = (n: number, what: string): void => {
  if (!Number.isSafeInteger(n) || n < 1)
    throw new StorageError('invalid', `${what} must be a positive integer`);
};

/** Only ever moves later. */
function backoffStatement(key: string, until: number): SqlStatement {
  if (!Number.isSafeInteger(until)) throw new StorageError('invalid', 'until must be an integer');
  return {
    sql: 'INSERT INTO limit_backoff (key, until) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET until = MAX(until, excluded.until)',
    params: [key, until],
  };
}

export function createLimitStore(driver: SqlDriver, newLeaseId: (prefix: string) => string): LimitStore {
  return {
    async hit(key, limit, windowMs, now) {
      posInt(limit, 'limit');
      posInt(windowMs, 'windowMs');
      // One atomic upsert: a new key opens a window; an expired window restarts; a full window refuses.
      const rows = await driver.all({
        sql: `INSERT INTO limit_windows (key, window_start, count, allowed, window_ms) VALUES (?, ?, 1, 1, ?)
          ON CONFLICT (key) DO UPDATE SET
            window_ms = excluded.window_ms,
            window_start = CASE WHEN window_start + ? <= ? THEN ? ELSE window_start END,
            count = CASE WHEN window_start + ? <= ? THEN 1 WHEN count < ? THEN count + 1 ELSE count END,
            allowed = CASE WHEN window_start + ? <= ? THEN 1 WHEN count < ? THEN 1 ELSE 0 END
          RETURNING window_start, count, allowed`,
        params: [key, now, windowMs, windowMs, now, now, windowMs, now, limit, windowMs, now, limit],
      });
      const row = rows[0];
      if (!row) throw new Error('storage: limit upsert returned no row');
      return {
        allowed: Number(row['allowed']) === 1,
        count: Number(row['count']),
        resetAt: Number(row['window_start']) + windowMs,
      };
    },
    async take(request, now) {
      const { slots, ttlMs, ticketTtlMs, pauseKey, waitKey } = request;
      posInt(ttlMs, 'ttlMs');
      posInt(ticketTtlMs, 'ticketTtlMs');
      if (slots.length < 1 || slots.length > 5) throw new StorageError('invalid', 'one to five slots');
      for (const { max } of slots) posInt(max, 'max');
      const leaseIds = slots.map(() => newLeaseId('lse'));
      const first = leaseIds[0] as string;
      const ticket = request.ticket ?? newLeaseId('lsw');
      const keys = [...slots.map((s) => s.key), waitKey];
      const newcomer = request.ticket === undefined && request.waited !== true;
      const res = await driver.batch([
        {
          sql: `DELETE FROM limit_leases WHERE expires_at <= ? AND key IN (${keys.map(() => '?').join(', ')})`,
          params: [now, ...keys],
        },
        {
          // One statement: all of them or none.
          sql: `INSERT INTO limit_leases (id, key, expires_at)
            SELECT * FROM (VALUES ${slots.map(() => '(?, ?, ?)').join(', ')})
            WHERE NOT EXISTS (SELECT 1 FROM limit_backoff WHERE key = ? AND until > ?)
              ${slots.map(() => 'AND (SELECT COUNT(*) FROM limit_leases WHERE key = ?) < ?').join(' ')}
              ${newcomer ? 'AND NOT EXISTS (SELECT 1 FROM limit_leases WHERE key = ?)' : ''}`,
          params: [
            ...slots.flatMap((s, i) => [leaseIds[i] as string, s.key, now + ttlMs]),
            pauseKey,
            now,
            ...slots.flatMap((s) => [s.key, s.max]),
            ...(newcomer ? [waitKey] : []),
          ],
        },
        request.ticket === undefined
          ? {
              sql: 'INSERT INTO limit_leases (id, key, expires_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM limit_leases WHERE id = ?)',
              params: [ticket, waitKey, now + ticketTtlMs, first],
            }
          : {
              sql: 'DELETE FROM limit_leases WHERE id = ? AND EXISTS (SELECT 1 FROM limit_leases WHERE id = ?)',
              params: [ticket, first],
            },
      ]);
      if ((res[1]?.changes ?? 0) > 0) return { taken: true, leaseIds };
      // Only to say why, so it may be a moment later than the refusal. When it fails, the caller must still learn its
      // ticket, to give it back.
      const why = driver.all({
        sql: `SELECT (SELECT until FROM limit_backoff WHERE key = ? AND until > ?) AS paused${slots
          .map((_, i) => `, (SELECT COUNT(*) FROM limit_leases WHERE key = ? AND expires_at > ?) AS n${i}`)
          .join('')}`,
        params: [pauseKey, now, ...slots.flatMap((s) => [s.key, now])],
      });
      const rows = await why.catch(() => []);
      const paused = rows[0]?.['paused'];
      const full = slots.find((s, i) => Number(rows[0]?.[`n${i}`]) >= s.max)?.key;
      return {
        taken: false,
        ticket,
        ...(full === undefined ? {} : { full }),
        ...(paused === null || paused === undefined ? {} : { pausedUntil: Number(paused) }),
      };
    },
    async release(ids, pause) {
      const statements = [
        ...(pause === undefined ? [] : [backoffStatement(pause.key, pause.until)]),
        ...(ids.length === 0
          ? []
          : [
              { sql: `DELETE FROM limit_leases WHERE id IN (${ids.map(() => '?').join(', ')})`, params: ids },
            ]),
      ];
      if (statements.length > 0) await driver.batch(statements);
    },
    async setBackoff(key, until) {
      await driver.run(backoffStatement(key, until));
    },
    async clearBackoff(key) {
      await driver.run({ sql: 'DELETE FROM limit_backoff WHERE key = ?', params: [key] });
    },
    async purge(now, max) {
      posInt(max, 'max');
      const res = await driver.batch([
        {
          sql: 'DELETE FROM limit_windows WHERE key IN (SELECT key FROM limit_windows WHERE window_start + window_ms <= ? LIMIT ?)',
          params: [now, max],
        },
        {
          sql: 'DELETE FROM limit_leases WHERE id IN (SELECT id FROM limit_leases WHERE expires_at <= ? LIMIT ?)',
          params: [now, max],
        },
        {
          sql: 'DELETE FROM limit_backoff WHERE key IN (SELECT key FROM limit_backoff WHERE until <= ? LIMIT ?)',
          params: [now, max],
        },
        // Here so that the purge of counters adds no query.
        quotaPurgeStatement(now, max),
      ]);
      return res.reduce((n, r) => n + r.changes, 0);
    },
    async backoffUntil(key, now) {
      const rows = await driver.all({ sql: 'SELECT until FROM limit_backoff WHERE key = ?', params: [key] });
      const until = rows[0] ? Number(rows[0]['until']) : undefined;
      return until !== undefined && until > now ? until : undefined;
    },
  };
}
