// SPDX-License-Identifier: Apache-2.0
// The SQL of the first owner and of a new admin token (ADR-0018). `wrangler d1 execute` takes no parameters, so values
// become SQL text, only through `literal`. The rows are those the storage package writes; a test compares them.
import { DEFAULT_ADMIN_TOKEN_TTL_MS, MAX_LIVE_TOKENS_PER_USER } from '../../packages/auth/src/tokens.ts';

/** An SQL literal. Inside single quotes SQLite reads nothing but the doubled quote. */
export function literal(value: string | number | null): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('not a whole number');
    return String(value);
  }
  // A NUL would cut the statement short; no control character or half a character belongs in what is written here.
  if (/[\p{Cc}\p{Cs}]/u.test(value)) throw new Error('a value holds a control character');
  return `'${value.replaceAll("'", "''")}'`;
}

export interface NewToken {
  readonly tokenId: string;
  /** SHA-256 of the token: the token itself is never part of a statement. */
  readonly hash: string;
  readonly now: number;
}

export interface FirstOwner extends NewToken {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
}

/** `INSERT ... SELECT`: no row unless `from` gives one. */
function insert(table: string, row: Record<string, string>, from: string): string {
  return `INSERT INTO ${table} (${Object.keys(row).join(', ')}) SELECT ${Object.values(row).join(', ')} ${from};`;
}

/** The token row and its audit row, for the user that `from` selects. */
function adminToken(t: NewToken, name: string, userId: string, from: string): string[] {
  const id = literal(t.tokenId);
  return [
    insert(
      'tokens',
      {
        id,
        kind: literal('admin'),
        user_id: userId,
        name: literal(name),
        hash: literal(t.hash),
        customer_data: literal(0),
        created_at: literal(t.now),
        expires_at: literal(t.now + DEFAULT_ADMIN_TOKEN_TTL_MS),
      },
      from,
    ),
    insert(
      'audit',
      {
        at: literal(t.now),
        kind: literal('admin'),
        action: literal('token.create'),
        outcome: literal('ok'),
        user_id: 'user_id',
        target_id: 'id',
      },
      `FROM tokens WHERE id = ${id}`,
    ),
  ];
}

/** One file, run as a whole. When an owner exists by then, the first statement adds nothing, and so none does. */
export function firstOwnerSql(o: FirstOwner): string {
  const userId = literal(o.userId);
  const made = `FROM users WHERE id = ${userId}`;
  return [
    insert(
      'users',
      {
        id: userId,
        name: literal(o.name),
        email: literal(o.email),
        role: literal('owner'),
        created_at: literal(o.now),
      },
      "WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'owner')",
    ),
    insert(
      'audit',
      {
        at: literal(o.now),
        kind: literal('admin'),
        action: literal('owner.bootstrap'),
        outcome: literal('ok'),
        target_id: 'id',
      },
      made,
    ),
    ...adminToken(o, 'bootstrap', 'id', made),
    '',
  ].join('\n');
}

/** For an enabled owner only, within the most live tokens a person may hold (ADR-0016). */
export function ownerTokenSql(t: NewToken & { readonly email: string }): string {
  const live = `SELECT COUNT(*) FROM tokens t WHERE t.user_id = u.id AND t.kind = 'admin' AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ${literal(t.now)})`;
  const from = `FROM users u WHERE u.email = ${literal(t.email)} AND u.role = 'owner' AND u.disabled_at IS NULL AND (${live}) < ${literal(MAX_LIVE_TOKENS_PER_USER)}`;
  return [...adminToken(t, 'cf:setup', 'u.id', from), ''].join('\n');
}
