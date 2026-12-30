// SPDX-License-Identifier: Apache-2.0
import { webCryptoRandom } from '@storeadmin-bridge/core';
import { describe, expect, it } from 'vitest';
import { issueSession, loadSession, MAX_SESSIONS_PER_USER } from '../../src/index.ts';
import { memoryStorage } from '../harness/memory-identity.ts';

const NOW = 1_800_000_000_000;
const limits = { idleMs: 30 * 60_000, maxMs: 12 * 3_600_000 };

async function world() {
  const m = memoryStorage();
  const user = m.addUser('ada@example.com');
  const identity = await m.storage.identities.bind(
    { userId: user.id, provider: 'google', subject: 'sub', email: user.email },
    NOW,
  );
  const issue = (now = NOW, authenticatedAt = now) =>
    issueSession(m.storage, { user, identity, authenticatedAt, now, limits, random: webCryptoRandom });
  return { ...m, user, issue };
}

async function must<T>(made: Promise<T | undefined>): Promise<T> {
  const value = await made;
  if (value === undefined) throw new Error('no session');
  return value;
}

describe('sessions', () => {
  it('keeps only the hash of the secret, and loads by the cookie', async () => {
    const w = await world();
    const s = await must(w.issue());
    expect(s.cookieValue).not.toContain(s.record.secretHash);
    expect(JSON.stringify(s.record)).not.toContain(s.cookieValue.split('.')[1]);
    expect(await loadSession(w.storage, s.cookieValue, NOW, limits)).toMatchObject({
      ok: true,
      csrf: s.csrf,
    });
    const forged = `${s.record.id}.${'A'.repeat(43)}`;
    expect(await loadSession(w.storage, forged, NOW, limits)).toEqual({ ok: false, reason: 'unknown' });
    expect(await loadSession(w.storage, undefined, NOW, limits)).toEqual({ ok: false, reason: 'malformed' });
    expect(w.sessions.size).toBe(1);
  });

  it('never states a sign-in time later than now', async () => {
    const w = await world();
    expect((await must(w.issue(NOW, NOW + 60_000))).record.authenticatedAt).toBe(NOW);
  });

  it.each([
    ['idle', limits.idleMs],
    ['expired', limits.maxMs],
  ])('ends a session that is %s', async (why, after) => {
    const w = await world();
    const s = await must(w.issue());
    expect(await loadSession(w.storage, s.cookieValue, NOW + after, limits)).toEqual({
      ok: false,
      reason: why,
    });
    expect(w.sessions.size).toBe(0);
  });

  it('refuses a disabled person, and makes no session for one', async () => {
    const w = await world();
    const s = await must(w.issue());
    w.users[0] = { ...w.user, disabledAt: NOW };
    expect(await loadSession(w.storage, s.cookieValue, NOW, limits)).toEqual({
      ok: false,
      reason: 'user-unavailable',
    });
    expect(await w.issue()).toBeUndefined();
  });

  it('asks for at most twenty live ones for a person', async () => {
    const w = await world();
    for (let i = 0; i <= MAX_SESSIONS_PER_USER; i++) await w.issue();
    expect(w.sessions.size).toBe(20);
  });
});
