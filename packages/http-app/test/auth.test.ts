// SPDX-License-Identifier: Apache-2.0
import { newToken } from '@storeadmin-bridge/auth';
import { afterEach, describe, expect, it } from 'vitest';
import { listTools, type TestApp, testApp } from './helpers.ts';

let t: TestApp;
afterEach(() => t.close());

const from = (address: string) => ({ deps: { clientAddress: () => address } });

describe('every refused sign-in is the same 401', () => {
  it('whatever the reason', async () => {
    t = await testApp();
    const p = await t.person();
    const revoked = await t.person('lake');
    await t.storage.tokens.revoke(revoked.tokenId, t.deps.clock.now());
    const disabled = await t.person('pond');
    await t.storage.users.update(disabled.userId, { disabledAt: t.deps.clock.now() });
    const admin = await t.addToken(p.userId, undefined, 'admin');
    const tries: Array<[string, string | undefined]> = [
      ['harbor', undefined],
      ['harbor', 'nonsense'],
      ['harbor', newToken('device')],
      ['harbor', admin.token],
      ['harbor', revoked.token],
      ['lake', revoked.token],
      ['pond', disabled.token],
      ['lake', p.token],
      ['nowhere', p.token],
      ['Not%20A%20Slug', p.token],
    ];
    const seen = new Set<string>();
    for (const [slug, token] of tries) {
      const res = await t.post(slug, token, listTools);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      seen.add(`${res.status} ${await res.text()}`);
    }
    t.advance(2 * 86_400_000);
    const expired = await t.post('harbor', p.token, listTools);
    seen.add(`${expired.status} ${await expired.text()}`);
    expect([...seen]).toHaveLength(1);
    expect([...seen][0]).toMatch(/^401 .*SAB_UNAUTHENTICATED/);
    expect(t.requests).toEqual([]);
  });

  it('writes one row a minute and never the text of the caller', async () => {
    t = await testApp(from('203.0.113.7'));
    const p = await t.person();
    const other = newToken('device');
    for (let i = 0; i < 3; i++) await t.post(other, other, listTools);
    await t.post('harbor', other, listTools);
    const rows = await t.audit();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'auth', action: 'token.refused', outcome: 'refused' });
    const logged = t.logs.join('\n');
    expect(logged).not.toContain(other);
    expect(logged).not.toContain(p.token);
    expect(logged).toContain('(invalid)');
    // One line a minute for one reason and client.
    expect(t.logs.filter((l) => l.includes('request refused'))).toHaveLength(2);
  });

  it('blocks an address after too many failures, even with a valid token, until the window ends', async () => {
    t = await testApp(from('203.0.113.7'));
    const p = await t.person();
    for (let i = 0; i < 31; i++) await t.post('harbor', 'wrong', listTools);
    const res = await t.post('harbor', p.token, listTools);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBeDefined();
    expect(await res.json()).toMatchObject({
      error: { code: 'SAB_RATE_LIMITED', limit: 'authentication' },
    });
    t.advance(61_000);
    expect((await t.post('harbor', p.token, listTools)).status).toBe(200);
  });

  it('counts a revoked token too while OAuth is off', async () => {
    t = await testApp(from('203.0.113.7'));
    const p = await t.person();
    const [row] = (await t.storage.tokens.list({ limit: 1 })).items;
    await t.storage.tokens.revoke(row?.id as string, t.deps.clock.now());
    for (let i = 0; i < 31; i++) await t.post('harbor', p.token, listTools);
    expect((await t.post('harbor', p.token, listTools)).status).toBe(429);
  });

  it('counts a private address that the host tells apart, and no loopback or unknown one', async () => {
    for (const [address, status] of [
      ['10.0.0.7', 429],
      ['127.0.0.1', 401],
      ['::1', 401],
    ] as const) {
      const app = await testApp(from(address));
      for (let i = 0; i < 31; i++) await app.post('harbor', 'wrong', listTools);
      expect((await app.post('harbor', 'wrong', listTools)).status, address).toBe(status);
      await app.close();
    }
    t = await testApp();
    for (let i = 0; i < 40; i++) await t.post('harbor', 'wrong', listTools);
    expect((await t.post('harbor', 'wrong', listTools)).status).toBe(401);
    expect(await t.audit()).toHaveLength(1);
  });

  it('records the use of a token at most once a minute', async () => {
    t = await testApp();
    const p = await t.person();
    let touched = 0;
    const touch = t.storage.tokens.touch;
    Object.assign(t.storage.tokens, {
      touch: (id: string, now: number) => {
        touched += 1;
        return touch(id, now);
      },
    });
    await t.post('harbor', p.token, listTools);
    await t.post('harbor', p.token, listTools);
    expect(touched).toBe(1);
  });
});
