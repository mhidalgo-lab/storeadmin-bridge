// SPDX-License-Identifier: Apache-2.0
// `SqlDriver` on Cloudflare D1. D1 has no interactive transactions; `batch` is atomic (one implicit transaction,
// rolled back on any error), which is the contract of `SqlDriver.batch`. The driver keeps no state between calls (no
// queue, no pending promise), so one driver serves every request of an isolate without sharing in-flight I/O between
// requests (ADR-0018). Foreign keys are always enforced on D1.
//
// The D1 types are structural, so this package needs no Workers type package and a test can hand it a fake.

import {
  createSqlStorage,
  type SqlDriver,
  type SqlRow,
  type SqlStatement,
  type Storage,
} from '@storeadmin-bridge/storage';

/** What D1 reports about one statement. Only the fields this driver reads. */
export interface D1ResultLike {
  readonly results?: readonly Record<string, unknown>[];
  readonly meta?: { readonly changes?: number };
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all(): Promise<D1ResultLike>;
  run(): Promise<D1ResultLike>;
}

export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatementLike;
  batch(statements: D1PreparedStatementLike[]): Promise<D1ResultLike[]>;
}

/** What one round trip to D1 was. A batch is one call, however many statements it holds. */
export interface D1Usage {
  readonly calls: number;
  readonly statements: number;
}

export interface D1DriverOptions {
  /** Called before every round trip, failed ones included. For measurement: a throw is ignored. */
  readonly onUsage?: (usage: D1Usage) => void;
}

function prepare(db: D1DatabaseLike, s: SqlStatement): D1PreparedStatementLike {
  const stmt = db.prepare(s.sql);
  return s.params !== undefined && s.params.length > 0 ? stmt.bind(...s.params) : stmt;
}

const changes = (r: D1ResultLike): { changes: number } => ({ changes: Number(r.meta?.changes ?? 0) });

export function openD1Driver(db: D1DatabaseLike, options: D1DriverOptions = {}): SqlDriver {
  const report = (statements: number): void => {
    try {
      options.onUsage?.({ calls: 1, statements });
    } catch {
      // measurement never fails a query
    }
  };
  return {
    async all(s) {
      report(1);
      // D1 returns numbers, strings and null for the values this schema holds.
      return ((await prepare(db, s).all()).results ?? []) as SqlRow[];
    },
    async run(s) {
      report(1);
      return changes(await prepare(db, s).run());
    },
    async batch(statements) {
      if (statements.length === 0) return [];
      report(statements.length);
      return (await db.batch(statements.map((s) => prepare(db, s)))).map(changes);
    },
    // The binding belongs to the platform: nothing to close.
    async close() {},
  };
}

/** The whole storage on a D1 database; call `migrate()` before use (the Worker does it once per isolate). */
export function openD1Storage(db: D1DatabaseLike, options: D1DriverOptions = {}): Storage {
  return createSqlStorage(openD1Driver(db, options));
}
