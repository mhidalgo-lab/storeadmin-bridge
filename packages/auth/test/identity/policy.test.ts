// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { resolveSignIn, sanitizeName, type VerifiedIdentity } from '../../src/index.ts';
import { type Memory, memoryStorage } from '../harness/memory-identity.ts';

const NOW = 1_800_000_000_000;
const who = (over: Partial<VerifiedIdentity> = {}): VerifiedIdentity => ({
  provider: 'google',
  subject: 'sub-ada',
  email: 'ada@example.com',
  emailVerified: true,
  displayName: 'Ada Example',
  ...over,
});
const sign = (m: Memory, over: Partial<VerifiedIdentity> = {}, domains: string[] = []) =>
  resolveSignIn(m.storage, who(over), { allowDomains: domains }, { now: NOW, requestId: 'req' });
const reason = async (p: ReturnType<typeof sign>) => {
  const out = await p;
  return out.kind === 'refused' ? out.reason : out.kind;
};

describe('who may sign in', () => {
  it('binds a person without identity by the verified address, then knows them by subject', async () => {
    const m = memoryStorage();
    const ada = m.addUser('ada@example.com', { role: 'owner' });
    expect(await sign(m)).toMatchObject({ kind: 'ok', how: 'bind-by-email', user: { id: ada.id } });
    expect(m.audit).toMatchObject([{ action: 'identity.bind', userId: ada.id }]);
    expect(await sign(m, { email: 'new@example.org' })).toMatchObject({ how: 'bound', user: { id: ada.id } });
  });

  it('refuses a disabled person, bound or not', async () => {
    const m = memoryStorage();
    m.addUser('ada@example.com', { disabledAt: NOW });
    expect(await reason(sign(m))).toBe('user-disabled');
    expect(m.identities).toHaveLength(0);
    m.identities.push({
      id: 'idn_x',
      userId: m.users[0]?.id ?? '',
      provider: 'google',
      subject: 'sub-ada',
      email: 'ada@example.com',
      createdAt: 0,
    });
    expect(await reason(sign(m))).toBe('user-disabled');
  });

  it('refuses a second identity for one person: another subject, provider or issuer', async () => {
    const m = memoryStorage();
    m.addUser('ada@example.com');
    await sign(m, { provider: 'oidc', subject: 'https://a.example.com|1' });
    for (const other of [
      { provider: 'oidc' as const, subject: 'https://b.example.com|1' },
      { provider: 'google' as const, subject: 'sub-ada' },
    ])
      expect(await reason(sign(m, other, ['example.com']))).toBe('email-has-other-identity');
  });

  it('makes a member only for an allow-listed domain, matched whole', async () => {
    const m = memoryStorage();
    for (const email of ['ada@example.com', 'ada@sub.example.net', 'ada@notexample.net'])
      expect(await reason(sign(m, { email }, ['example.net']))).toBe('not-invited');
    expect(await reason(sign(m))).toBe('not-invited'); // no owner yet changes nothing
    expect(m.users).toHaveLength(0);
    expect(await sign(m, {}, ['example.com'])).toMatchObject({
      how: 'provisioned',
      user: { role: 'member' },
    });
    expect(m.audit).toMatchObject([{ action: 'identity.bind' }]);
  });

  it('signs in with the identity that won a race, and refuses when another did', async () => {
    const m = memoryStorage();
    m.addUser('ada@example.com');
    const bind = m.storage.identities.bind;
    let subject = 'sub-ada';
    Object.assign(m.storage.identities, {
      bind: async (input: Parameters<typeof bind>[0], now: number) => {
        await bind({ ...input, subject }, now);
        return bind(input, now);
      },
    });
    expect(await reason(sign(m))).toBe('ok');
    m.identities.length = 0;
    subject = 'someone-else';
    expect(await reason(sign(m))).toBe('conflict');
  });

  it('cleans the name a provider gives', () => {
    expect(sanitizeName('  Ada\u202e\n  Example ', 'ada@example.com')).toBe('Ada Example');
    expect(sanitizeName(null, 'ada@example.com')).toBe('ada');
    expect(sanitizeName('x'.repeat(300), 'ada@example.com')).toHaveLength(100);
  });
});
