// SPDX-License-Identifier: Apache-2.0
// Stands in for `@storeadmin-bridge/storage-sqlite` when the HTTP suites run under workerd: the same names, backed by
// the test D1 database. Each storage it opens starts from an empty database, so a harness sees what an in-memory SQLite
// database would give it.
import { env } from 'cloudflare:workers';
import { createSqlStorage, type SqlDriver, type Storage } from '@storeadmin-bridge/storage';
import { type D1DatabaseLike, openD1Driver } from '@storeadmin-bridge/storage-d1';

/** The test D1 database, emptied. */
export async function emptyD1(): Promise<D1DatabaseLike> {
  const db = env['DB'] as D1DatabaseLike;
  const { results } = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    )
    .all();
  const names = (results ?? []).map((r) => String(r['name']));
  if (names.length > 0)
    await db.batch([
      db.prepare('PRAGMA defer_foreign_keys = ON'),
      ...names.map((n) => db.prepare(`DROP TABLE IF EXISTS "${n}"`)),
    ]);
  return db;
}

export function openSqliteDriver(_path: string): SqlDriver {
  let ready: Promise<SqlDriver> | undefined;
  // The first statement waits until the database is empty.
  const driver = (): Promise<SqlDriver> => {
    ready ??= emptyD1().then((db) => openD1Driver(db));
    return ready;
  };
  return {
    all: async (s) => (await driver()).all(s),
    run: async (s) => (await driver()).run(s),
    batch: async (s) => (await driver()).batch(s),
    close: async () => {},
  };
}

export function openSqliteStorage(path: string): Storage {
  return createSqlStorage(openSqliteDriver(path));
}
