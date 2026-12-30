// SPDX-License-Identifier: Apache-2.0
// In-memory users, identities and sessions, as much of the storage contract as sign-in calls.
import {
  type IdentityRecord,
  type NewAuditRecord,
  type SessionRecord,
  type Storage,
  StorageError,
  type UserRecord,
} from '@storeadmin-bridge/storage';

export interface Memory {
  readonly storage: Storage;
  readonly users: UserRecord[];
  readonly identities: IdentityRecord[];
  readonly sessions: Map<string, SessionRecord>;
  readonly audit: NewAuditRecord[];
  addUser(email: string, over?: Partial<UserRecord>): UserRecord;
}

export function memoryStorage(): Memory {
  const users: UserRecord[] = [];
  const identities: IdentityRecord[] = [];
  const sessions = new Map<string, SessionRecord>();
  const audit: NewAuditRecord[] = [];
  let n = 0;
  const id = (prefix: string): string =>
    `${prefix}_${String(++n)
      .replace(/\d/g, (d) => 'abcdefghij'[+d] as string)
      .padStart(26, 'a')}`;
  const conflict = (): StorageError => new StorageError('conflict', 'taken');
  const note = (row: NewAuditRecord | undefined): void => {
    if (row !== undefined) audit.push(row);
  };

  const addUser = (email: string, over: Partial<UserRecord> = {}): UserRecord => {
    const user = {
      id: id('usr'),
      name: 'Ada Example',
      email,
      role: 'member',
      createdAt: 0,
      ...over,
    } as UserRecord;
    users.push(user);
    return user;
  };

  const bind: Storage['identities']['bind'] = async (input, now, opts) => {
    const taken = identities.some(
      (i) => i.userId === input.userId || (i.provider === input.provider && i.subject === input.subject),
    );
    if (taken) throw conflict();
    const record: IdentityRecord = { id: id('idn'), ...input, createdAt: now };
    identities.push(record);
    note(opts?.audit);
    return record;
  };

  const repos = {
    users: {
      get: async (uid: string) => users.find((u) => u.id === uid),
      byEmail: async (email: string) => users.find((u) => u.email === email),
    },
    identities: {
      find: async (provider: string, subject: string) =>
        identities.find((i) => i.provider === provider && i.subject === subject),
      byUser: async (userId: string) => identities.find((i) => i.userId === userId),
      bind,
      provisionMember: async (input, now, opts) => {
        if (users.some((u) => u.email === input.email)) throw conflict();
        const user = addUser(input.email, { name: input.name, createdAt: now });
        const identity = await bind({ ...input, userId: user.id }, now, opts);
        return { user, identity };
      },
    } satisfies Partial<Storage['identities']>,
    sessions: {
      create: async (input, now, opts) => {
        const user = users.find((u) => u.id === input.userId);
        if (user === undefined || user.disabledAt !== undefined) return undefined;
        if (!identities.some((i) => i.id === input.identityId && i.userId === user.id)) return undefined;
        const record = { id: id('ses'), ...input, createdAt: now, lastSeenAt: now };
        sessions.set(record.id, record);
        const mine = [...sessions.values()].filter((s) => s.userId === user.id);
        for (const s of mine.slice(0, Math.max(0, mine.length - (opts?.maxPerUser ?? 20))))
          sessions.delete(s.id);
        note(opts?.audit);
        return record;
      },
      get: async (sid: string) => sessions.get(sid),
      touch: async (sid: string, now: number) => {
        const s = sessions.get(sid);
        if (s !== undefined && now - s.lastSeenAt >= 60_000) sessions.set(sid, { ...s, lastSeenAt: now });
      },
      delete: async (sid: string, userId: string) =>
        sessions.get(sid)?.userId === userId && sessions.delete(sid),
    } satisfies Partial<Storage['sessions']>,
  };

  return { storage: repos as unknown as Storage, users, identities, sessions, audit, addUser };
}
