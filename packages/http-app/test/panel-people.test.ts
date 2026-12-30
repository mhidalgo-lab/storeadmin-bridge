// SPDX-License-Identifier: Apache-2.0
// `/admin`, people, tokens and the audit in the panel.
import { afterEach, describe, expect, it } from 'vitest';
import { expectSafe, HOSTILE } from '../../admin-ui/test/helpers.ts';
import { type Panel, panelApp } from './panel-harness.ts';

let p: Panel;
afterEach(() => p.close());

const confirm = { confirm: 'yes' };
const MINUTE = 60_000;

async function setup() {
  p = await panelApp();
  const owner = await p.session('owner');
  const admin = await p.session('admin');
  const ada = await p.user('ada@example.com', 'member', 'Ada Harbor');
  return { owner, admin, ada };
}

function countStorage(): { n: number } {
  const count = { n: 0 };
  for (const methods of Object.values(p.storage)) {
    if (typeof methods !== 'object' || methods === null) continue;
    for (const [name, fn] of Object.entries(methods as Record<string, unknown>)) {
      if (typeof fn !== 'function') continue;
      Object.assign(methods, {
        [name]: (...args: unknown[]) => {
          count.n++;
          return (fn as (...a: unknown[]) => unknown).apply(methods, args);
        },
      });
    }
  }
  return count;
}

const userOf = async (id: string) => {
  const user = await p.storage.users.get(id);
  if (user === undefined) throw new Error('no such user');
  return user;
};

describe('who gets in', () => {
  it('is owners and admins', async () => {
    const { owner, admin, ada } = await setup();
    const member = await p.session(ada);
    for (const path of [
      '/admin',
      '/admin/users',
      '/admin/tokens',
      '/admin/audit',
      `/admin/users/${ada.id}`,
    ]) {
      expect((await owner.get(path)).status).toBe(200);
      expect((await admin.get(path)).status).toBe(200);
      expect((await member.get(path)).status).toBe(403);
    }
    const res = await member.submit('/admin/users', { name: 'X', email: 'x@example.com' });
    expect(res.status).toBe(403);
    expect(await p.storage.users.byEmail('x@example.com')).toBeUndefined();
  });
});

describe('the overview', () => {
  it('names the next step', async () => {
    const { owner } = await setup();
    expect((await owner.get('/admin')).text).toContain('Next step: <a href="/admin/stores">');
    const w = await p.addWorkspace('harbor');
    expect((await owner.get('/admin')).text).toContain('Next step: <a href="/admin/workspaces">');
    await p.addGrant(w.id, owner.user.id);
    expect((await owner.get('/admin')).text).toContain('This server is set up.');
  });
});

describe('people', () => {
  it('adds a person, and shows a refusal with what was typed', async () => {
    const { owner, admin } = await setup();
    const res = await owner.submit('/admin/users', { name: 'Bo', email: 'bo@example.com', role: 'member' });
    const made = await p.storage.users.byEmail('bo@example.com');
    expect(res.location).toBe(`/admin/users/${made?.id}?flash=created`);
    const again = await admin.submit('/admin/users', {
      name: 'Cy',
      email: 'cy@example.com',
      role: 'owner',
    });
    expect(again.status).toBe(403);
    expect(again.text).toContain('Only an owner can change');
    expect(again.text).toMatch(/name="email"[^>]*value="cy@example.com"/);
    expect((await owner.get('/admin/users/new')).status).toBe(200);
  });

  it('changes role, disables, enables, unbinds and erases', async () => {
    const { owner, ada } = await setup();
    await p.session(ada);
    const base = `/admin/users/${ada.id}`;
    expect((await owner.submit(base, { role: 'admin' })).location).toBe(`${base}?flash=saved`);
    expect((await userOf(ada.id)).role).toBe('admin');
    expect((await owner.submit(base, { disabled: 'true' })).status).toBe(400);
    expect((await userOf(ada.id)).disabledAt).toBeUndefined();
    expect((await owner.submit(base, { disabled: 'true', ...confirm })).location).toBe(
      `${base}?flash=disabled`,
    );
    expect((await owner.submit(base, { disabled: 'false' })).location).toBe(`${base}?flash=enabled`);
    expect((await owner.get(base)).text).toContain('Unbind identity');
    expect((await owner.submit(`${base}/unbind`)).status).toBe(400);
    expect((await owner.submit(`${base}/unbind`, confirm)).location).toBe(`${base}?flash=unbound`);
    expect(await p.storage.identities.byUser(ada.id)).toBeUndefined();
    expect((await owner.submit(`${base}/unbind`, confirm)).status).toBe(404);
    expect((await owner.submit(`${base}/erase`)).status).toBe(400);
    expect((await owner.submit(`${base}/erase`, confirm)).location).toBe('/admin/users?flash=erased');
    expect((await userOf(ada.id)).name).toBe('(erased)');
  });

  it('keeps an admin away from owners and admins', async () => {
    const { owner, admin } = await setup();
    const base = `/admin/users/${owner.user.id}`;
    const page = await admin.get(base);
    expect(page.text).not.toContain(`action="${base}"`);
    for (const [path, fields] of [
      [base, { disabled: 'true', ...confirm }],
      [base, { role: 'member' }],
      [`${base}/unbind`, confirm],
      [`${base}/erase`, confirm],
    ] as const) {
      const res = await admin.submit(path, fields);
      expect(res.status).toBe(403);
      expect(res.text).toContain('Only an owner');
      expect(res.text).toContain('<h2>Identity</h2>');
    }
    expect(await userOf(owner.user.id)).toMatchObject({ role: 'owner' });
    expect(await p.storage.identities.byUser(owner.user.id)).toBeDefined();
    expect((await admin.submit('/admin/sessions/end-all', confirm)).status).toBe(403);
  });

  it('asks for a recent sign-in and comes back', async () => {
    const { owner, ada } = await setup();
    const old = await p.session(owner.user, { authenticatedAt: p.deps.clock.now() - 11 * MINUTE });
    const base = `/admin/users/${ada.id}`;
    const res = await old.submit(base, { role: 'admin' }, { referer: `${p.base}${base}` });
    expect(res.location).toBe(`/auth/reauth?return=${encodeURIComponent(base)}`);
    expect((await userOf(ada.id)).role).toBe('member');
  });

  it('signs everybody out, the one who asks included', async () => {
    const { owner, admin } = await setup();
    expect((await owner.submit('/admin/sessions/end-all')).status).toBe(400);
    const res = await owner.submit('/admin/sessions/end-all', confirm);
    expect(res.location).toBe('/auth/sign-in?notice=all-ended');
    expect(owner.session).toBeUndefined();
    expect((await admin.get('/admin')).status).toBe(303);
  });

  it('removes a store login of a person and goes back to them', async () => {
    const { admin, ada } = await setup();
    const w = await p.addWorkspace('own', { mode: 'personal' });
    await p.addGrant(w.id, ada.id);
    const sealed = { v: 1, kv: 1, dk: 'ZGs', iv: 'aXY', ct: 'Y3Q' } as const;
    const row = await p.storage.personalCredentials.set(
      {
        id: 'pcr_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        workspaceId: w.id,
        userId: ada.id,
        storeId: w.storeId,
        authKind: 'bearer',
        hint: 'wxyz',
        sealed,
      },
      null,
      p.deps.clock.now(),
    );
    const page = await admin.get(`/admin/users/${ada.id}`);
    expect(page.text).toContain('Personal store logins (1)');
    expect(page.text).not.toContain('wxyz');
    const path = `/admin/personal-credentials/${row.id}/delete`;
    expect((await admin.submit(path)).status).toBe(400);
    expect((await admin.submit(path, confirm)).location).toBe(`/admin/users/${ada.id}?flash=login_deleted`);
    expect(await p.storage.personalCredentials.byId(row.id)).toBeUndefined();
  });

  it('keeps stored text harmless', async () => {
    const { owner } = await setup();
    const bad = await p.user('bad@example.com', 'member', HOSTILE);
    const w = await p.addWorkspace('harbor', { name: HOSTILE });
    await p.addGrant(w.id, bad.id);
    await p.addToken(bad.id, w.id);
    for (const path of [
      '/admin/users',
      `/admin/users/${bad.id}`,
      '/admin/tokens',
      '/admin/tokens/new',
      '/admin/audit',
    ]) {
      const page = await owner.get(path);
      expect(page.status).toBe(200);
      expectSafe(page.text);
    }
  });
});

describe('tokens', () => {
  it('makes one, shown once, and revokes it', async () => {
    const { owner, ada } = await setup();
    const w = await p.addWorkspace('harbor');
    await p.addGrant(w.id, ada.id);
    const made = await owner.submit('/admin/tokens', {
      kind: 'device',
      userId: ada.id,
      workspaceId: w.id,
      name: 'ci',
      expiresInDays: '',
    });
    expect(made.status).toBe(200);
    const token = /<code id="new-token">([^<]+)</.exec(made.text)?.[1] ?? '';
    expect(token).toMatch(/^sabd_/);
    expect((await p.seen()).split(token).length - 1).toBe(1);
    const list = await owner.get(`/admin/tokens?kind=device&userId=${ada.id}&workspaceId=`);
    expect(list.text).toContain('Ada Harbor</a>');
    expect(list.text).toContain('harbor</a>');
    expect(list.text).not.toContain(token);
    const id = /\/admin\/tokens\/([a-z]{3}_[a-z2-7]+)\/revoke/.exec(list.text)?.[1] ?? '';
    expect((await owner.submit(`/admin/tokens/${id}/revoke`)).status).toBe(400);
    const res = await owner.submit(`/admin/tokens/${id}/revoke`, confirm);
    expect(res.location).toBe('/admin/tokens?flash=revoked');
    expect((await p.storage.tokens.get(id))?.revokedAt).toBeDefined();
  });

  it('shows a refusal on the form with what was chosen', async () => {
    const { owner, admin, ada } = await setup();
    const res = await owner.submit('/admin/tokens', { kind: 'device', userId: ada.id, name: 'ci' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('workspaceId: is required');
    expect(res.text).toMatch(/name="name"[^>]*value="ci"/);
    const theirs = await admin.submit('/admin/tokens', { kind: 'admin', userId: owner.user.id, name: 'x' });
    expect(theirs.status).toBe(403);
    const old = await p.session(owner.user, { authenticatedAt: p.deps.clock.now() - 11 * MINUTE });
    const stale = await old.submit('/admin/tokens', { kind: 'admin', userId: owner.user.id, name: 'x' });
    expect(stale.location).toMatch(/^\/auth\/reauth\?return=/);
    expect((await p.storage.tokens.list({ kind: 'admin' })).items).toHaveLength(0);
  });
});

describe('the audit', () => {
  it('filters by person, workspace, extension and day, with names', async () => {
    const { owner, ada } = await setup();
    const w = await p.addWorkspace('harbor');
    const now = p.deps.clock.now();
    await p.storage.audit.append({
      at: now,
      kind: 'tool',
      action: 'search_orders',
      outcome: 'ok',
      userId: ada.id,
      workspaceId: w.id,
      extensionId: 'acme-things',
    });
    await p.storage.audit.append({
      at: now - 3 * 86_400_000,
      kind: 'admin',
      action: 'old.thing',
      outcome: 'ok',
    });
    const day = new Date(now).toISOString().slice(0, 10);
    const all = await owner.get('/admin/audit');
    expect(all.text).toContain('old.thing');
    const query = `workspace=${w.id}&user=${ada.id}&extension=acme-things&since=${day}`;
    const some = await owner.get(`/admin/audit?${query}`);
    expect(some.text).toContain('<code>search_orders</code>');
    expect(some.text).toContain(`Ada Harbor <code>${ada.id}</code>`);
    expect(some.text).not.toContain('<code>old.thing</code>');
    expect((await owner.get('/admin/audit?user=&since=')).text).toContain('old.thing');
  });

  it('pages by cursor and keeps the filters', async () => {
    const { owner, ada } = await setup();
    for (let i = 0; i < 60; i++)
      await p.storage.audit.append({
        at: p.deps.clock.now(),
        kind: 'tool',
        action: `tool_${i}`,
        outcome: 'ok',
        userId: ada.id,
      });
    const count = countStorage();
    const first = await owner.get(`/admin/audit?user=${ada.id}`);
    expect(count.n).toBeLessThanOrEqual(25);
    const next = /href="(\/admin\/audit\?[^"]*after=[^"]+)"/.exec(first.text)?.[1] ?? '';
    expect(next).toContain(`user=${ada.id}`);
    expect((await owner.get(next.replaceAll('&amp;', '&'))).text).toContain('<code>tool_0</code>');
  });

  it('says what is wrong with a filter, on the page', async () => {
    const { owner } = await setup();
    for (const q of ['since=yesterday', 'user=nobody']) {
      const res = await owner.get(`/admin/audit?${q}`);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.text).toContain('Filter the audit');
      expect(res.text).toContain('role="alert"');
    }
  });
});

describe('the storage budget', () => {
  it('holds on every list, however many rows', async () => {
    const { owner, ada } = await setup();
    for (let i = 0; i < 30; i++) {
      const w = await p.addWorkspace(`w-${i}`);
      const user = await p.user(`u${i}@example.com`);
      await p.addGrant(w.id, user.id);
      await p.addGrant(w.id, ada.id);
      await p.addToken(user.id, w.id);
    }
    const count = countStorage();
    for (const path of [
      '/admin',
      '/admin/users',
      `/admin/users/${ada.id}`,
      '/admin/tokens',
      '/admin/tokens/new',
    ]) {
      count.n = 0;
      expect((await owner.get(path)).status).toBe(200);
      expect(count.n, path).toBeLessThanOrEqual(25);
    }
  });
});
