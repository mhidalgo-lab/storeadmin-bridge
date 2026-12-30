// SPDX-License-Identifier: Apache-2.0
// The frame of the admin API: sign-in, roles, limits, and how strict it is with what it is sent.
import { newToken } from '@storeadmin-bridge/auth';
import { afterEach, describe, expect, it } from 'vitest';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { listTools, PUBLIC_URL } from './helpers.ts';

let t: AdminApp;
afterEach(() => t.close());

describe('sign-in', () => {
  it('gives the same 401 for every token that does not open the admin API', async () => {
    t = await adminApp();
    const p = await t.person();
    const member = await t.signedIn('member');
    const revoked = await t.signedIn('admin');
    await t.storage.tokens.revoke(revoked.tokenId, t.deps.clock.now());
    const disabled = await t.signedIn('admin');
    await t.storage.users.update(disabled.userId, { disabledAt: t.deps.clock.now() });
    const expired = await t.signedIn('admin');
    const seen = new Set<string>();
    for (const token of [null, 'nonsense', newToken('admin'), p.token, member, revoked, disabled]) {
      const res = await t.api(token, 'GET', '/users');
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      seen.add(`${res.status} ${res.text}`);
    }
    t.advance(2 * 86_400_000);
    const late = await t.api(expired, 'GET', '/users');
    seen.add(`${late.status} ${late.text}`);
    expect([...seen]).toHaveLength(1);
    expect([...seen][0]).toMatch(/^401 .*SAB_UNAUTHENTICATED/);
    // And an admin token opens no workspace.
    expect((await t.post(p.workspace.slug, t.owner.token, listTools)).status).toBe(401);
  });

  it('reads the role at each request', async () => {
    t = await adminApp();
    expect((await t.api(t.admin, 'GET', '/me')).body).toMatchObject({ user: { role: 'admin' } });
    await t.storage.users.update(t.admin.userId, { role: 'member' });
    expect((await t.api(t.admin, 'GET', '/me')).status).toBe(401);
    // The demotion revoked the token: promoting again does not bring it back.
    await t.storage.users.update(t.admin.userId, { role: 'admin' });
    expect((await t.api(t.admin, 'GET', '/me')).status).toBe(401);
  });

  it('counts failures of an address with those of the MCP route, and audits them', async () => {
    t = await adminApp({ deps: { clientAddress: () => '203.0.113.7' } });
    for (let i = 0; i < 31; i++) await t.api('wrong', 'GET', '/users');
    expect((await t.api(t.owner, 'GET', '/users')).status).toBe(429);
    expect((await t.post('harbor', 'wrong', listTools)).status).toBe(429);
    const rows = await t.audit();
    expect(rows.map((r) => r.action)).toEqual(['admin.token.refused']);
    t.advance(61_000);
    expect((await t.api(t.owner, 'GET', '/users')).status).toBe(200);
  });

  it('lets one token make 120 requests a minute', async () => {
    t = await adminApp();
    for (let i = 0; i < 120; i++) expect((await t.api(t.owner, 'GET', '/me')).status).toBe(200);
    const over = await t.api(t.owner, 'GET', '/me');
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toBeDefined();
    expect((await t.api(t.admin, 'GET', '/me')).status).toBe(200);
    t.advance(61_000);
    expect((await t.api(t.owner, 'GET', '/me')).status).toBe(200);
  });

  it('names the caller in the log and never the token', async () => {
    t = await adminApp();
    await t.api(t.owner, 'GET', '/users');
    expect(t.logs.join()).toContain(t.owner.userId);
    expect(t.logs.join()).toContain(t.owner.tokenId);
    expect(await t.seen()).not.toContain(t.owner.token);
  });
});

describe('what is refused', () => {
  it('has no route outside its resources and no CORS', async () => {
    t = await adminApp();
    expect((await t.api(t.owner, 'GET', '/nothing')).status).toBe(404);
    const preflight = await t.app.request(`${PUBLIC_URL}/admin/api/v1/users`, {
      method: 'OPTIONS',
      headers: { origin: 'https://other.example.com' },
    });
    expect(preflight.status).toBe(403);
    const own = await t.api(t.owner, 'GET', '/users', undefined, { headers: { origin: PUBLIC_URL } });
    expect(own.headers.get('access-control-allow-origin')).toBeNull();
    expect(own.headers.get('cache-control')).toBe('no-store');
  });

  it('refuses fields it does not name, without repeating what was sent', async () => {
    t = await adminApp();
    const user = { name: 'Bo', email: 'bo@example.com' };
    for (const body of [
      { ...user, id: 'usr_aaaaaaaaaaaaaaaaaaaaaaaaaa' },
      { ...user, createdAt: 1 },
      { ...user, disabledAt: null },
      { ...user, 'invented-field secret': 'hunter2-value' },
    ]) {
      const res = await t.api(t.owner, 'POST', '/users', body);
      expect(res.status, res.text).toBe(400);
      expect(res.text).not.toContain('hunter2');
    }
    const person = await t.person();
    for (const patch of [{ userId: person.userId }, { workspaceId: person.workspace.id }, { id: 'x' }, {}])
      expect((await t.api(t.owner, 'PATCH', `/grants/${person.grant.id}`, patch)).status).toBe(400);
    expect((await t.storage.users.list()).items).toHaveLength(3);
  });

  it('refuses bodies that are not JSON, too large or of another type', async () => {
    t = await adminApp({ config: { maxRequestBytes: 2_000 } });
    const post = (body: string, headers?: Record<string, string>) =>
      t.api(t.owner, 'POST', '/users', body, headers === undefined ? {} : { headers });
    expect((await post('{"name": hunter2')).text).not.toContain('hunter2');
    expect((await post('{"name": hunter2')).status).toBe(400);
    expect((await post('[]')).status).toBe(400);
    expect((await post('{}', { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await post(JSON.stringify({ name: 'x'.repeat(3_000) }))).status).toBe(413);
  });

  it('treats an id of another kind, or a malformed one, as unknown', async () => {
    t = await adminApp();
    const p = await t.person();
    for (const path of [
      `/users/${p.workspace.id}`,
      `/stores/${p.userId}`,
      `/workspaces/${p.grant.id}`,
      `/grants/${p.tokenId}`,
      `/tokens/${p.userId}`,
      `/credentials/${p.workspace.storeId}`,
      '/users/1%20OR%201',
      '/extensions/latest',
    ])
      expect((await t.api(t.owner, 'GET', path)).status, path).toBe(404);
    for (const path of ['/users?limit=0', '/users?limit=101', '/users?offset=1', '/users?limit=1&limit=2'])
      expect((await t.api(t.owner, 'GET', path)).status, path).toBe(400);
    expect((await t.api(t.owner, 'GET', '/users?after=nonsense')).status).toBe(422);
  });

  it('pages by key', async () => {
    t = await adminApp();
    const first = await t.api(t.owner, 'GET', '/users?limit=1');
    const next = await t.api(t.owner, 'GET', `/users?limit=1&after=${first.body.next}`);
    expect(next.body.items[0].id).not.toBe(first.body.items[0].id);
    expect(next.body.next).toBeUndefined();
  });
});
