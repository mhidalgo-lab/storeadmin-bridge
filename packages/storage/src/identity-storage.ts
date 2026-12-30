// SPDX-License-Identifier: Apache-2.0
// Identities and sessions (ADR-0019). Who may get one is decided in the insert, so that it holds between processes.

import { IDENTITY_COLS, mapIdentity, mapSession, SESSION_COLS, selectCols } from './rows.ts';
import { conflict, type Guard, isInt, isText, marks, need, type Sql } from './sql.ts';
import type {
  IdentityRecord,
  SessionRecord,
  SqlDriver,
  SqlStatement,
  SqlValue,
  Storage,
  UserRecord,
} from './types.ts';

const MAX_SESSIONS = 20;
const TOUCH_MS = 60_000;

const PROVIDERS: readonly string[] = ['google', 'github', 'oidc', 'cf-access'];

function emailOf(email: string): string {
  const out = email.trim().toLowerCase();
  need(out.length > 3 && out.length <= 254 && out.includes('@'), 'identities.email');
  return out;
}

export function createIdentityStorage(
  driver: SqlDriver,
  sql: Sql,
  id: (prefix: string) => string,
): Pick<Storage, 'identities' | 'sessions'> {
  const { write, forCreate, one, getById, listPage } = sql;

  const identity = (where: string, params: readonly SqlValue[]): Promise<IdentityRecord | undefined> =>
    one(`SELECT ${selectCols(IDENTITY_COLS)} FROM identities WHERE ${where}`, params, mapIdentity);

  const identities: Storage['identities'] = {
    find: (provider, subject) => identity('provider = ? AND subject = ?', [provider, subject]),
    byUser: (userId) => identity('user_id = ?', [userId]),
    async bind(input, now, opts) {
      need(PROVIDERS.includes(input.provider), 'identities.provider');
      need(isText(input.subject, 512), 'identities.subject');
      const iid = id('idn');
      const values: SqlValue[] = [
        iid,
        input.userId,
        input.provider,
        input.subject,
        emailOf(input.email),
        now,
      ];
      const free: Guard = {
        sql: `EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM identities WHERE user_id = ?)
          AND NOT EXISTS (SELECT 1 FROM identities WHERE provider = ? AND subject = ?)`,
        params: [input.userId, input.userId, input.provider, input.subject],
      };
      const [res] = await write(
        [
          {
            sql: `INSERT INTO identities (id, user_id, provider, subject, email, created_at) SELECT ${marks(values)} WHERE ${free.sql}`,
            params: [...values, ...free.params],
          },
        ],
        { audit: forCreate(opts, iid), guard: free },
      );
      if (!res?.changes) conflict('the person cannot take this identity');
      return (await identity('id = ?', [iid])) as IdentityRecord;
    },
    async provisionMember(input, now, opts) {
      const email = emailOf(input.email);
      need(input.name.trim().length > 0 && input.name.length <= 200, 'users.name');
      need(PROVIDERS.includes(input.provider), 'identities.provider');
      need(isText(input.subject, 512), 'identities.subject');
      const uid = id('usr');
      const iid = id('idn');
      const audit = forCreate(opts, uid);
      // A taken address or identity is a unique key: the whole batch goes back.
      await write(
        [
          {
            sql: `INSERT INTO users (id, name, email, role, created_at) VALUES (?, ?, ?, 'member', ?)`,
            params: [uid, input.name, email, now],
          },
          {
            sql: 'INSERT INTO identities (id, user_id, provider, subject, email, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            params: [iid, uid, input.provider, input.subject, email, now],
          },
        ],
        // The caller cannot know the id of the new person.
        { audit: audit && { ...audit, userId: audit.userId ?? uid } },
      );
      const user: UserRecord = { id: uid, name: input.name, email, role: 'member', createdAt: now };
      return { user, identity: (await identity('id = ?', [iid])) as IdentityRecord };
    },
    async unbind(userId, opts) {
      const bound: Guard = { sql: 'EXISTS (SELECT 1 FROM identities WHERE user_id = ?)', params: [userId] };
      const res = await write(
        [
          { sql: 'DELETE FROM sessions WHERE user_id = ?', params: [userId] },
          { sql: 'DELETE FROM identities WHERE user_id = ?', params: [userId] },
        ],
        { audit: opts?.audit, guard: bound },
      );
      return !!res[1]?.changes;
    },
    async touchSignIn(iid, now, email) {
      await write([
        {
          sql: 'UPDATE identities SET last_sign_in_at = ?, email = ? WHERE id = ?',
          params: [now, emailOf(email), iid],
        },
      ]);
    },
  };

  const sessions: Storage['sessions'] = {
    async create(input, now, opts) {
      need(/^[0-9a-f]{64}$/.test(input.secretHash), 'sessions.secretHash');
      need(isInt(input.authenticatedAt), 'sessions.authenticatedAt');
      need(isInt(input.expiresAt), 'sessions.expiresAt');
      const max = opts?.maxPerUser ?? MAX_SESSIONS;
      need(isInt(max) && max > 0, 'sessions.maxPerUser');
      const sid = id('ses');
      const values: SqlValue[] = [
        sid,
        input.userId,
        input.identityId,
        input.provider,
        input.secretHash,
        now,
        input.authenticatedAt,
        now,
        input.expiresAt,
      ];
      const theirs: Guard = {
        sql: `EXISTS (SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id
          WHERE i.id = ? AND i.user_id = ? AND i.provider = ? AND u.disabled_at IS NULL)`,
        params: [input.identityId, input.userId, input.provider],
      };
      // The new one always stays, also when a clock makes it look the oldest.
      const oldest: SqlStatement = {
        sql: `DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE user_id = ? AND id <> ?
            ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?)
          AND EXISTS (SELECT 1 FROM sessions WHERE id = ?)`,
        params: [input.userId, sid, max - 1, sid],
      };
      const [res] = await write(
        [
          {
            sql: `INSERT INTO sessions (${SESSION_COLS.join(', ')}) SELECT ${marks(values)} WHERE ${theirs.sql}`,
            params: [...values, ...theirs.params],
          },
          oldest,
        ],
        { audit: forCreate(opts, sid), guard: theirs },
      );
      return res?.changes ? sessions.get(sid) : undefined;
    },
    get: (sid) => getById('sessions', SESSION_COLS, sid, mapSession),
    listForUser: (userId, page) =>
      listPage<SessionRecord>({
        table: 'sessions',
        select: selectCols(SESSION_COLS),
        tag: 'ses',
        newestFirst: true,
        where: ['user_id = ?'],
        params: [userId],
        page,
        map: mapSession,
      }),
    async touch(sid, now) {
      try {
        await driver.run({
          sql: 'UPDATE sessions SET last_seen_at = ? WHERE id = ? AND last_seen_at <= ?',
          params: [now, sid, now - TOUCH_MS],
        });
      } catch {
        // best effort: never fails a request
      }
    },
    async delete(sid, userId, opts) {
      const own: Guard = {
        sql: 'EXISTS (SELECT 1 FROM sessions WHERE id = ? AND user_id = ?)',
        params: [sid, userId],
      };
      const [res] = await write(
        [{ sql: 'DELETE FROM sessions WHERE id = ? AND user_id = ?', params: [sid, userId] }],
        { audit: opts?.audit, guard: own },
      );
      return !!res?.changes;
    },
    async deleteAll(opts) {
      const [res] = await write([{ sql: 'DELETE FROM sessions' }], { audit: opts?.audit });
      return res?.changes ?? 0;
    },
    async purge(now, idleBefore, max) {
      need(isInt(max) && max > 0, 'sessions.purge max');
      const res = await driver.run({
        sql: 'DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE expires_at <= ? OR last_seen_at < ? LIMIT ?)',
        params: [now, idleBefore, max],
      });
      return res.changes;
    },
  };

  return { identities, sessions };
}
