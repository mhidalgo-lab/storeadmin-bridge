// SPDX-License-Identifier: Apache-2.0
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqlStorage, type Storage } from '@storeadmin-bridge/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { looseFileModes, openSqliteDriver } from '../src/index.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sab-sqlite-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('openSqliteDriver', () => {
  it('sets WAL, the busy timeout, foreign keys and synchronous=NORMAL on a file', async () => {
    const d = openSqliteDriver(join(dir, 'a.db'), { busyTimeoutMs: 1234 });
    const pragma = async (p: string): Promise<number | string> => {
      const r = await d.all({ sql: `PRAGMA ${p}` });
      return Object.values(r[0] ?? {})[0] as number | string;
    };
    expect(await pragma('journal_mode')).toBe('wal');
    expect(await pragma('busy_timeout')).toBe(1234);
    expect(await pragma('foreign_keys')).toBe(1);
    expect(await pragma('synchronous')).toBe(1); // NORMAL
    await d.close();
  });

  it.skipIf(process.platform === 'win32')('creates a new database file with mode 0600', async () => {
    const path = join(dir, 'private.db');
    const d = openSqliteDriver(path);
    await d.run({ sql: 'CREATE TABLE t (x)' });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    await d.close();
  });

  it('rolls a batch back on error and reports changes per statement', async () => {
    const d = openSqliteDriver(':memory:');
    await d.run({ sql: 'CREATE TABLE t (x INTEGER PRIMARY KEY)' });
    expect(
      await d.batch([
        { sql: 'INSERT INTO t VALUES (?)', params: [1] },
        { sql: 'INSERT INTO t VALUES (2), (3)' },
      ]),
    ).toEqual([{ changes: 1 }, { changes: 2 }]);
    await expect(
      d.batch([{ sql: 'INSERT INTO t VALUES (10)' }, { sql: 'INSERT INTO t VALUES (1)' }]),
    ).rejects.toThrow();
    expect(await d.all({ sql: 'SELECT COUNT(*) AS n FROM t' })).toEqual([{ n: 3 }]);
    // The connection is usable after a failed batch.
    await d.run({ sql: 'INSERT INTO t VALUES (11)' });
    await d.close();
    await d.close(); // idempotent
  });

  it('serialises concurrent batches (one writer)', async () => {
    const d = openSqliteDriver(':memory:');
    await d.run({ sql: 'CREATE TABLE t (n INTEGER)' });
    await d.run({ sql: 'INSERT INTO t VALUES (0)' });
    await Promise.all(
      Array.from({ length: 25 }, () =>
        d.batch([{ sql: 'UPDATE t SET n = n + 1' }, { sql: 'UPDATE t SET n = n + 1' }]),
      ),
    );
    expect(await d.all({ sql: 'SELECT n FROM t' })).toEqual([{ n: 50 }]);
    await d.close();
  });

  it('rejects a bad busy timeout', () => {
    expect(() => openSqliteDriver(':memory:', { busyTimeoutMs: -1 })).toThrow(RangeError);
  });
});

describe('two connections on one file (two processes)', () => {
  let a: Storage;
  let b: Storage;
  beforeEach(async () => {
    const path = join(dir, 'shared.db');
    a = createSqlStorage(openSqliteDriver(path));
    await a.migrate();
    b = createSqlStorage(openSqliteDriver(path));
    await b.migrate(); // idempotent from the second connection
  });
  afterEach(async () => {
    await a.close();
    await b.close();
  });
  const T = 1_700_000_000_000;

  it('shares fixed-window hits', async () => {
    const r = [];
    for (let i = 0; i < 6; i++) r.push(await (i % 2 ? b : a).limits.hit('shared', 4, 60_000, T));
    expect(r.map((x) => x.allowed)).toEqual([true, true, true, true, false, false]);
  });

  it('shares slots, releases and expiry', async () => {
    const slot = {
      slots: [{ key: 'lease', max: 2 }],
      ttlMs: 1000,
      pauseKey: 'bo',
      waitKey: 'cw',
      ticketTtlMs: 1000,
    };
    const l1 = await a.limits.take(slot, T);
    expect((await b.limits.take(slot, T)).taken).toBe(true);
    const refused = await a.limits.take(slot, T);
    if (!l1.taken || refused.taken) throw new Error('two slots');
    await b.limits.release(l1.leaseIds);
    expect((await a.limits.take({ ...slot, ticket: refused.ticket }, T)).taken).toBe(true);
    expect((await b.limits.take(slot, T + 10_000)).taken).toBe(true);
  });

  it('lets one connection win a change of an extension, and keeps a removed one out of grants', async () => {
    const st = await a.stores.create({ name: 'demo', url: 'https://demo.example.com/' }, T);
    const sealed = { v: 1, kv: 1, dk: 'a', iv: 'b', ct: 'c' } as const;
    const cred = await a.credentials.create(
      { id: 'crd_a', storeId: st.id, name: 'ops', authKind: 'bearer', sealed, hint: 'abcd' },
      T,
    );
    const ws = await a.workspaces.create(
      {
        slug: 'w',
        name: 'W',
        storeId: st.id,
        mode: 'shared',
        credentialId: cred.id,
        packs: [],
        customerData: false,
      },
      T,
    );
    for (const n of [1, 2])
      await a.extensions.install(
        {
          extensionId: 'wishlist',
          digest: `sha256:${String(n).repeat(64)}`,
          version: `1.0.${n}`,
          title: 'W',
          manifest: '{}',
        },
        T,
      );
    const results = await Promise.allSettled(
      [a, b].map((s, i) =>
        s.workspaceExtensions.set(
          { workspaceId: ws.id, digest: `sha256:${String(i + 1).repeat(64)}`, expect: null },
          T,
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const user = await a.users.create({ name: 'Ada', email: 'ada@example.com', role: 'member' }, T);
    const grant = await a.grants.create(
      { workspaceId: ws.id, userId: user.id, packs: [], extensions: ['wishlist'], customerData: false },
      T,
    );
    await b.workspaceExtensions.remove(ws.id, 'wishlist');
    await expect(a.grants.update(grant.id, { extensions: ['wishlist'] })).rejects.toMatchObject({
      code: 'conflict',
    });
    expect((await a.grants.get(grant.id))?.extensions).toEqual([]);
  });

  it('shares back-off and keeps it monotonic across connections', async () => {
    await a.limits.setBackoff('up', T + 500);
    await b.limits.setBackoff('up', T + 100);
    expect(await a.limits.backoffUntil('up', T)).toBe(T + 500);
    await b.limits.setBackoff('up', T + 700);
    expect(await a.limits.backoffUntil('up', T)).toBe(T + 700);
  });

  it('migrates concurrently without error', async () => {
    const path = join(dir, 'fresh.db');
    const x = createSqlStorage(openSqliteDriver(path));
    const y = createSqlStorage(openSqliteDriver(path));
    const [rx, ry] = await Promise.all([x.migrate(), y.migrate()]);
    expect(rx.to).toBe(ry.to);
    await x.close();
    await y.close();
  });

  it('sees committed writes from the other connection', async () => {
    const u = await a.users.create({ name: 'Ada', email: 'ada@example.com', role: 'owner' }, T);
    expect(await b.users.get(u.id)).toEqual(u);
    await expect(
      b.users.create({ name: 'Dup', email: 'ada@example.com', role: 'member' }, T),
    ).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe.skipIf(process.platform === 'win32')('looseFileModes', () => {
  it('reports the database, -wal and -shm that others can reach, and changes nothing', async () => {
    const path = join(dir, 'open.db');
    const d = openSqliteDriver(path);
    await d.run({ sql: 'CREATE TABLE t (x INTEGER)' });
    expect(looseFileModes(path)).toEqual([]);
    chmodSync(path, 0o640);
    chmodSync(`${path}-wal`, 0o604);
    chmodSync(`${path}-shm`, 0o660);
    const link = join(dir, 'link.db');
    symlinkSync(path, link);
    for (const p of [path, link])
      expect(looseFileModes(p).map((f) => [f.file.slice(f.file.lastIndexOf('/') + 1), f.mode])).toEqual([
        ['open.db', '0640'],
        ['open.db-wal', '0604'],
        ['open.db-shm', '0660'],
      ]);
    expect(statSync(path).mode & 0o777).toBe(0o640);
    await d.close();
  });

  it('says nothing on Windows, for a database in memory or for a file that is not there', () => {
    const path = join(dir, 'w.db');
    void openSqliteDriver(path).close();
    chmodSync(path, 0o644);
    expect(looseFileModes(path, 'win32')).toEqual([]);
    expect(looseFileModes(':memory:')).toEqual([]);
    expect(looseFileModes(join(dir, 'missing.db'))).toEqual([]);
  });
});

it.runIf(process.platform === 'linux')('does not keep a file open that is not a database', () => {
  const folder = mkdtempSync(join(tmpdir(), 'sab-open-'));
  try {
    const file = join(folder, 'notes.db');
    writeFileSync(file, 'These are notes, and not a database. '.repeat(100));
    expect(() => openSqliteDriver(file)).toThrow();
    const open = readdirSync('/proc/self/fd').flatMap((n) => {
      try {
        return [readlinkSync(`/proc/self/fd/${n}`)];
      } catch {
        return []; // the listing itself
      }
    });
    expect(open).not.toContain(file);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
