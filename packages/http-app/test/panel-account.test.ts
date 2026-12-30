// SPDX-License-Identifier: Apache-2.0
// `/account` in the panel: what a person sees and changes about themselves.
import { afterEach, describe, expect, it } from 'vitest';
import { expectSafe, HOSTILE } from '../../admin-ui/test/helpers.ts';
import type { FakeRequest, Handler } from '../../core/test/harness/fake-store.ts';
import { call } from './helpers.ts';
import { type Panel, type PanelOptions, panelApp } from './panel-harness.ts';

let p: Panel;
afterEach(() => p.close());

const PASSWORD = ' invented pass word 7 ';
const CODE = '204060';
const PLAIN = '/rest/V1/integration/admin/token';
const GOOGLE = '/rest/V1/tfa/provider/google/authenticate';
const b64 = (v: unknown) => btoa(JSON.stringify(v)).replaceAll('=', '');

const store: Handler = (r: FakeRequest) =>
  r.path === PLAIN || r.path === GOOGLE
    ? [200, `${b64({ alg: 'HS256' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600 })}.c2lnbmF0dXJl`]
    : undefined;

async function setup(options: PanelOptions = {}) {
  p = await panelApp({ handler: store, ...options });
  const own = await p.addWorkspace('own', { mode: 'personal' });
  const shared = await p.addWorkspace('shared');
  const ada = await p.session('member');
  await p.addGrant(own.id, ada.user.id);
  await p.addGrant(shared.id, ada.user.id);
  return { own, shared, ada };
}

/** Counts every call of a repository from now on. */
function countStorage(): { n: number; calls: string[] } {
  const count = { n: 0, calls: [] as string[] };
  for (const [repo, methods] of Object.entries(p.storage)) {
    if (typeof methods !== 'object' || methods === null) continue;
    for (const [name, fn] of Object.entries(methods as Record<string, unknown>)) {
      if (typeof fn !== 'function') continue;
      Object.assign(methods, {
        [name]: (...args: unknown[]) => {
          count.n++;
          count.calls.push(`${repo}.${name}`);
          return (fn as (...a: unknown[]) => unknown).apply(methods, args);
        },
      });
    }
  }
  return count;
}

const login = { authKind: 'login', username: 'jane', password: PASSWORD, code: CODE };
const confirm = { confirm: 'yes' };

describe('my workspaces', () => {
  it('lists only those with a grant, and says where a login is missing', async () => {
    const { ada } = await setup();
    await p.addWorkspace('secret-one');
    const page = await ada.get('/account');
    expect(page.status).toBe(200);
    expect(page.text).toContain('href="/account/workspaces/own/login"');
    expect(page.text).toContain('not added');
    expect(page.text).toContain('href="/account/workspaces/shared"');
    expect(page.text).not.toContain('secret-one');
  });

  it('pages within the storage budget, however many there are', async () => {
    const { ada } = await setup();
    for (let i = 0; i < 20; i++) {
      const w = await p.addWorkspace(`many-${i}`, { mode: 'personal' });
      await p.addGrant(w.id, ada.user.id);
    }
    const count = countStorage();
    const first = await ada.get('/account');
    expect(count.n).toBeLessThanOrEqual(25);
    const next = /href="(\/account\?after=[^"]+)"/.exec(first.text)?.[1];
    expect((await ada.get((next ?? '').replaceAll('&amp;', '&'))).status).toBe(200);
  });

  it('answers an unknown slug and a workspace without a grant alike', async () => {
    const { ada } = await setup();
    await p.addWorkspace('theirs', { mode: 'personal' });
    for (const tail of ['', '/login']) {
      const unknown = await ada.get(`/account/workspaces/nothing${tail}`);
      const theirs = await ada.get(`/account/workspaces/theirs${tail}`);
      expect([unknown.status, theirs.status]).toEqual([404, 404]);
      expect(theirs.text).toBe(unknown.text);
    }
    const posted = await ada.submit('/account/workspaces/theirs/tokens', { name: 'x' });
    expect(posted.status).toBe(404);
    expect((await ada.submit('/account/workspaces/theirs/login', login)).status).toBe(404);
    expect((await p.storage.tokens.list({ userId: ada.user.id })).items).toHaveLength(0);
  });

  it('keeps stored text harmless', async () => {
    const { ada } = await setup();
    const w = await p.addWorkspace('hostile', { name: HOSTILE, mode: 'personal' });
    await p.addGrant(w.id, ada.user.id);
    for (const path of ['/account', '/account/workspaces/hostile', '/account/workspaces/hostile/login']) {
      const page = await ada.get(path);
      expect(page.status).toBe(200);
      expectSafe(page.text);
    }
  });
});

describe('connecting a client', () => {
  it('shows a new token once, in the answer of the POST, with the settings', async () => {
    const { ada } = await setup();
    const page = await ada.get('/account/workspaces/shared');
    expect(page.text).toContain('https://bridge.example.com/w/shared/mcp');
    expect(page.text).toContain('&lt;your-device-token&gt;');
    const made = await ada.submit('/account/workspaces/shared/tokens', {
      workspaceId: 'ignored',
      name: 'laptop',
      expiresInDays: '7',
    });
    expect(made.status).toBe(200);
    expect(made.location).toBeNull();
    const token = /<code id="device-token">([^<]+)</.exec(made.text)?.[1] ?? '';
    expect(token).toMatch(/^sabd_/);
    expect(made.text).toContain(`Bearer ${token}`);
    expect((await p.post('shared', token, call('list_store_views'))).status).toBe(200);
    for (const path of ['/account/workspaces/shared', '/account/devices'])
      expect((await ada.get(path)).text).not.toContain(token);
    expect([...p.logs, JSON.stringify(await p.audit())].join()).not.toContain(token);
    expect((await p.seen()).split(token).length - 1).toBe(made.text.split(token).length - 1);
  });

  it('shows a refusal on the page with what was typed', async () => {
    const { ada } = await setup();
    const res = await ada.submit('/account/workspaces/shared/tokens', {
      name: 'laptop',
      expiresInDays: '999',
    });
    expect(res.status).toBe(400);
    expect(res.text).toContain('expiresInDays is too large');
    expect(res.text).toMatch(/name="name"[^>]*value="laptop"/);
    expect(res.text).not.toContain('sabd_');
    const words = await ada.submit('/account/workspaces/shared/tokens', { name: 'x', expiresInDays: 'ten' });
    expect(words.text).toContain('must be a whole number');
  });
});

describe('my store login', () => {
  const path = '/account/workspaces/own/login';

  it('signs in with a one-time code and shows neither it nor the password again', async () => {
    const { ada, own } = await setup({
      handler: (r) =>
        r.path === PLAIN ? [400, { message: '2fa', parameters: { active_providers: ['google'] } }] : store(r),
    });
    const first = await ada.submit(path, { authKind: 'login', username: 'jane', password: PASSWORD });
    expect(first.status).toBe(422);
    expect(first.text).toContain('one-time code');
    expect(first.text).toMatch(/name="username"[^>]*value="jane"/);
    expect(first.text).not.toContain('invented pass');

    const second = await ada.submit(path, login);
    expect(second.location).toBe(`${path}?flash=login_saved`);
    // Exactly as typed.
    expect(p.requests.at(-1)?.body).toMatchObject({ password: PASSWORD, otp: CODE });
    const page = await ada.get(second.location ?? '');
    expect(page.text).toContain('Your store login was saved.');
    expect(page.text).toContain('signed in');
    expect(page.text).toContain('jane');
    expect(await p.seen()).not.toContain('invented pass');
    expect(await p.seen()).not.toContain(CODE);

    p.advance(2 * 3_600_000);
    const later = await p.session(ada.user);
    expect((await later.get(path)).text).toContain('ended');
    expect(await p.storage.personalCredentials.get(own.id, ada.user.id)).toBeDefined();
  });

  it('keeps a refused key or token out of the page', async () => {
    const { ada } = await setup();
    const res = await ada.submit(path, { authKind: 'bearer', token: 'has a space in it' });
    expect(res.status).toBe(400);
    expect(res.text).not.toContain('has a space');
  });

  it('needs a recent sign-in, and comes back to the page', async () => {
    const { ada } = await setup();
    const old = await p.session(ada.user, { authenticatedAt: p.deps.clock.now() - 11 * 60_000 });
    const res = await old.submit(path, login, { referer: `${p.base}${path}` });
    expect(res.location).toBe(`/auth/reauth?return=${encodeURIComponent(path)}`);
    expect(p.requests).toHaveLength(0);
  });

  it('is removed only with the box ticked', async () => {
    const { ada, own } = await setup();
    await ada.submit(path, login);
    const unticked = await ada.submit(`${path}/delete`);
    expect(unticked.status).toBe(400);
    expect(unticked.text).toContain('confirmation was not ticked');
    expect(await p.storage.personalCredentials.get(own.id, ada.user.id)).toBeDefined();
    const res = await ada.submit(`${path}/delete`, confirm);
    expect(res.location).toBe(`${path}?flash=login_deleted`);
    expect(await p.storage.personalCredentials.get(own.id, ada.user.id)).toBeUndefined();
    expect((await ada.submit(`${path}/delete`, confirm)).status).toBe(404);
  });

  it('is not offered on a shared workspace', async () => {
    const { ada } = await setup();
    const res = await ada.get('/account/workspaces/shared/login');
    expect(res.location).toBe('/account/workspaces/shared');
    expect((await ada.submit('/account/workspaces/shared/login', login)).status).toBe(422);
    expect(p.requests).toHaveLength(0);
  });
});

describe('my devices', () => {
  it('lists own device tokens with their workspace and revokes them', async () => {
    const { ada, shared } = await setup();
    const owner = await p.session('owner');
    const mine = await p.addToken(ada.user.id, shared.id);
    const other = await p.addToken(owner.user.id, shared.id);
    await p.addToken(owner.user.id, undefined, 'admin');
    const page = await ada.get('/account/devices');
    expect(page.text).toContain(`/account/devices/${mine.tokenId}/revoke`);
    expect(page.text).toContain('<td>shared</td>');
    expect(page.text).not.toContain(other.tokenId);
    expect((await owner.get('/account/devices')).text).not.toContain('<td>admin');

    expect((await ada.submit(`/account/devices/${mine.tokenId}/revoke`)).status).toBe(400);
    const theirs = await ada.submit(`/account/devices/${other.tokenId}/revoke`, confirm);
    expect(theirs.status).toBe(404);
    expect((await p.storage.tokens.get(other.tokenId))?.revokedAt).toBeUndefined();
    const res = await ada.submit(`/account/devices/${mine.tokenId}/revoke`, confirm);
    expect(res.location).toBe('/account/devices?flash=revoked');
    expect((await ada.get(res.location ?? '')).text).toContain('revoked');
  });

  it('stays within the storage budget', async () => {
    const { ada, shared } = await setup();
    for (let i = 0; i < 20; i++) await p.addToken(ada.user.id, shared.id);
    const count = countStorage();
    expect((await ada.get('/account/devices')).status).toBe(200);
    expect(count.n).toBeLessThanOrEqual(25);
  });
});

describe('my sessions', () => {
  it('ends another one, and with the current one goes to sign-in', async () => {
    const { ada } = await setup();
    const other = await p.session(ada.user);
    const id = (client: typeof ada) => client.session?.split('.')[0] ?? '';
    const page = await ada.get('/account/sessions');
    expect(page.text).toContain(`/account/sessions/${id(other)}/end`);
    expect(page.text).not.toContain(`/account/sessions/${id(ada)}/end`);
    const res = await ada.submit(`/account/sessions/${id(other)}/end`, confirm);
    expect(res.location).toBe('/account/sessions?flash=session_ended');
    expect((await other.get('/account')).status).toBe(303);

    const self = await ada.submit(`/account/sessions/${id(ada)}/end`, confirm);
    expect(self.location).toBe('/auth/sign-in?notice=signed-out');
    expect(ada.session).toBeUndefined();
  });

  it('cannot end a session of somebody else', async () => {
    const { ada } = await setup();
    const owner = await p.session('owner');
    const id = owner.session?.split('.')[0] ?? '';
    expect((await ada.submit(`/account/sessions/${id}/end`, confirm)).status).toBe(404);
    expect((await owner.get('/account')).status).toBe(200);
  });
});
