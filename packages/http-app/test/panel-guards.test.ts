// SPDX-License-Identifier: Apache-2.0
// The frame of signed-in pages and forms (ADR-0019), through test pages mounted like any screen: session limits,
// changes of the person during a request, CSRF, Origin, Host, size and rate limits, roles, and the headers.
import { ASSET_CACHE_CONTROL, ASSETS, assetHref, PANEL_CSP } from '@storeadmin-bridge/admin-ui';
import { describe, expect, it, vi } from 'vitest';
import {
  ALL_PROVIDERS,
  type Client,
  type Mount,
  type Panel,
  type PanelOptions,
  panelApp,
  probeScreens,
} from './panel-harness.ts';

const probe = vi.hoisted(() => ({ ran: [] as string[], mount: undefined as Mount | undefined }));
vi.mock('../src/panel/screens/index.ts', async (original) => {
  const real = await original<typeof import('../src/panel/screens/index.ts')>();
  return {
    screens: (...[on]: Parameters<Mount>) => {
      real.screens(on);
      probe.mount?.(on);
    },
  };
});
probe.mount = (on) => probeScreens(on, probe.ran);

const MIN = 60_000;
const app = async (options: PanelOptions = {}) => {
  probe.ran.length = 0;
  return panelApp(options);
};
const rows = async (p: Panel, action: string) => (await p.audit()).filter((r) => r.action === action);
const status = async (b: Client, path = '/account/probe') => (await b.get(path)).status;

describe('how long a session lasts', () => {
  const env = { ...ALL_PROVIDERS, SAB_SESSION_IDLE_MINUTES: '10', SAB_SESSION_MAX_HOURS: '1' };

  it('ends after the idle time, and says so', async () => {
    const p = await app({ env });
    const b = await p.session('member');
    p.advance(10 * MIN - 1);
    expect(await status(b)).toBe(200);
    p.advance(10 * MIN);
    const res = await b.get('/account/probe?x=1');
    expect(res.location).toBe('/auth/sign-in?return=%2Faccount%2Fprobe%3Fx%3D1&notice=expired');
    expect(b.session).toBeUndefined();
    expect((await b.get(res.location ?? '')).text).toContain('Your session ended');
  });

  it('ends at the absolute limit whatever the activity', async () => {
    const p = await app({ env });
    const b = await p.session('member');
    for (let i = 0; i < 6; i++) {
      p.advance(9 * MIN);
      expect(await status(b)).toBe(200);
    }
    p.advance(6 * MIN - 1);
    expect(await status(b)).toBe(200);
    p.advance(1);
    expect((await b.get('/account/probe')).location).toContain('notice=expired');
    expect(p.requests).toEqual([]);
  });

  it('a form after the end is not run', async () => {
    const p = await app({ env });
    const b = await p.session('member');
    p.advance(10 * MIN);
    const res = await b.submit('/account/probe');
    expect([res.status, res.location]).toEqual([401, null]);
    expect(res.cookies.get(b.sessionCookie)).toMatch(/Max-Age=0/);
    expect(probe.ran).toEqual([]);
  });
});

/** What an owner, or time, does to the person of a session. */
const changes: readonly (readonly [string, (p: Panel, userId: string) => Promise<unknown>])[] = [
  ['disabled', (p, id) => p.storage.users.update(id, { disabledAt: p.deps.clock.now() })],
  ['demoted', (p, id) => p.storage.users.update(id, { role: 'member' })],
  ['promoted', (p, id) => p.storage.users.update(id, { role: 'owner' })],
  ['unbound', (p, id) => p.storage.identities.unbind(id)],
  ['erased', (p, id) => p.storage.users.erase(id, p.deps.clock.now())],
  ['ended with every session', (p) => p.storage.sessions.deleteAll()],
  ['idle too long', async (p) => p.advance(31 * MIN)],
  ['past the absolute limit', async (p) => p.advance(13 * 60 * MIN)],
];

describe('a change of the person counts at the next request', () => {
  it.each(changes)('%s: the next page and the next form are refused', async (_name, change) => {
    const p = await app();
    await p.user('root@example.com', 'owner');
    const a = await p.signIn('admin');
    const b = await p.session(a.user);
    await b.get('/admin/probe');
    await change(p, a.user.id);
    expect((await a.get('/admin/probe')).status).toBe(303);
    expect((await b.submit('/admin/probe')).status).toBe(401);
    expect(probe.ran).toEqual([]);
  });

  it.each(changes)('%s while a form is held back: it is not run', async (_name, change) => {
    const p = await app();
    await p.user('root@example.com', 'owner');
    const b = await p.session('admin');
    let asked!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Nothing is pulled before the server reads, which it does after it has looked at the session once.
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          asked();
          await released;
          controller.enqueue(new TextEncoder().encode(`_csrf=${b.token}`));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const answer = b.fetch('/admin/probe', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      duplex: 'half',
    } as RequestInit);
    await reading;
    await change(p, b.user.id);
    release();
    const res = await answer;
    expect(res.status).toBe(401);
    expect(res.text).toContain('Your session has ended');
    expect(probe.ran).toEqual([]);
  });

  it('a held form runs when nothing changed', async () => {
    const p = await app();
    const b = await p.session('admin');
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(`_csrf=${b.token?.slice(0, 9)}`));
        c.enqueue(new TextEncoder().encode(`${b.token?.slice(9)}&note=split&pick=a&pick=b`));
        c.close();
      },
    });
    const res = await b.fetch('/admin/probe', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      duplex: 'half',
    } as RequestInit);
    expect([res.status, res.text]).toEqual([200, 'did it split a,b']);
  });
});

describe('CSRF, Origin and Host', () => {
  it('refuses a missing, wrong or foreign token, with one row a minute', async () => {
    const p = await app();
    const ada = await p.user('ada@example.com', 'owner');
    const [a, other] = [await p.session(ada), await p.session(ada)];
    for (const csrf of [null, '', 'x'.repeat(43), other.token ?? '', `${a.token} `])
      expect((await a.submit('/admin/probe', {}, { csrf })).status, String(csrf)).toBe(403);
    expect((await a.submit(`/admin/probe?_csrf=${a.token}`, {}, { csrf: null })).status).toBe(403);
    const plain = await a.submit('/admin/probe', {}, { headers: { 'content-type': 'text/plain' } });
    expect(plain.status).toBe(403);
    expect(probe.ran).toEqual([]);
    expect(await rows(p, 'csrf.refused')).toHaveLength(1);
    expect((await a.submit('/admin/probe')).status).toBe(200);
    expect((await a.submit('/admin/probe', {}, { multipart: true })).status).toBe(200);
    expect(probe.ran).toEqual(['admin:owner', 'admin:owner']);
  });

  it('refuses another origin, `null` and another host before the session is used', async () => {
    const p = await app();
    const b = await p.session('owner');
    for (const origin of [
      'https://evil.example.test',
      'null',
      `${p.base}.evil.example.test`,
      'http://bridge.example.com',
    ])
      expect((await b.submit('/admin/probe', {}, { headers: { origin } })).status, origin).toBe(403);
    const elsewhere = await p.app.request('https://evil.example.test/account/probe', {
      headers: { cookie: `${b.sessionCookie}=${b.session}` },
    });
    expect(elsewhere.status).toBe(421);
    expect((await b.get('/account/probe', { host: 'evil.example.test' })).status).toBe(421);
    expect(probe.ran).toEqual([]);
    // no Origin at all: the token still decides
    expect((await b.submit('/admin/probe', {}, { headers: { origin: '' } })).status).toBe(200);
  });

  it('a form of more than 64 KiB is refused, whatever length it announces', async () => {
    const p = await app();
    const b = await p.session('member');
    const enc = new TextEncoder();
    const chunks = [`_csrf=${b.token}&pad=`, 'x'.repeat(40_000), 'x'.repeat(40_000)];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const x of chunks) c.enqueue(enc.encode(x));
        c.close();
      },
    });
    const res = await b.fetch('/account/probe', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(413);
    expect((await b.submit('/account/probe', { pad: 'x'.repeat(70_000) }, { multipart: true })).status).toBe(
      413,
    );
    expect((await b.submit('/account/probe', { pad: 'x'.repeat(2_000_000) })).status).toBe(413);
    expect(probe.ran).toEqual([]);
    expect((await b.submit('/account/probe', { pad: 'x'.repeat(60_000) })).status).toBe(200);
  });
});

describe('limits', () => {
  it('a session has 120 requests a minute', async () => {
    const p = await app();
    const ada = await p.user('ada@example.com');
    const [a, other] = [await p.session(ada), await p.session(ada)];
    for (let i = 0; i < 120; i++) expect(await status(a)).toBe(200);
    const over = await a.get('/account/probe');
    expect(over.status).toBe(429);
    expect(over.res.headers.get('retry-after')).toMatch(/^\d+$/);
    expect((await a.submit('/account/probe')).status).toBe(429);
    expect(await status(other)).toBe(200);
    p.advance(MIN + 1000);
    expect(await status(a)).toBe(200);
  });

  it('a person has 300, however many sessions', async () => {
    const p = await app();
    const ada = await p.user('ada@example.com');
    const clients = [await p.session(ada), await p.session(ada), await p.session(ada), await p.session(ada)];
    let served = 0;
    for (let i = 0; i < 80; i++) for (const b of clients) if ((await status(b)) === 200) served += 1;
    expect(served).toBe(300);
    expect(await status(await p.session(ada))).toBe(429);
    expect(await status(await p.session('member'))).toBe(200);
  });
});

describe('a member and the pages of /admin', () => {
  it('gets 403 for a page and for a form, with one row a route and a minute', async () => {
    const p = await app();
    const b = await p.session('member');
    for (let i = 0; i < 3; i++) {
      const page = await b.get('/admin/probe');
      expect(page.status).toBe(403);
      expect(page.text).toContain('action="/auth/sign-out"');
      expect((await b.submit('/admin/probe')).status).toBe(403);
    }
    expect((await b.get('/%61dmin/probe')).status).toBe(403);
    expect((await b.submit('/%61dmin/probe')).status).toBe(403);
    expect((await b.submit('/admin/probe/end-all')).status).toBe(403);
    expect((await b.get('/admin/probe/users')).status).toBe(403);
    expect(probe.ran).toEqual([]);
    const refused = await rows(p, 'role.refused');
    expect(refused.length).toBe(3);
    expect(refused[0]).toMatchObject({ userId: b.user.id, kind: 'auth', outcome: 'refused' });
  });

  it('is refused by the operation too, from a page of their own', async () => {
    const p = await app();
    const b = await p.session('member');
    expect((await b.get('/account/probe/users')).status).toBe(403);
    expect((await (await p.session('admin')).get('/admin/probe/users')).status).toBe(200);
  });

  it('an admin cannot run what only an owner may', async () => {
    const p = await app();
    const b = await p.session('admin');
    expect((await b.submit('/admin/probe/end-all')).status).toBe(403);
    expect((await rows(p, 'session.end-all'))[0]).toMatchObject({ outcome: 'refused' });
    const owner = await p.session('owner');
    expect((await owner.submit('/admin/probe/end-all')).text).toBe('ended 2');
    expect(await status(b)).toBe(303);
    expect((await rows(p, 'session.end-all')).filter((r) => r.outcome === 'ok')).toHaveLength(1);
  });
});

const PANEL_HEADERS = {
  'content-security-policy': PANEL_CSP,
  'cache-control': 'no-store',
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'same-origin',
};
const picked = (res: Response) =>
  Object.fromEntries(Object.keys(PANEL_HEADERS).map((k) => [k, res.headers.get(k)]));

describe('headers', () => {
  it('every answer on a path of the panel has them, errors included', async () => {
    const p = await app({ config: { requestTimeoutMs: 500 } });
    const anon = p.client();
    const b = await p.session('member');
    const answers = [
      await anon.get('/'),
      await anon.get('/auth/sign-in'),
      await anon.get('/auth/reauth'),
      await anon.get('/auth/start/nope'),
      await anon.start('oidc'),
      await anon.get('/auth/callback/oidc'),
      await anon.get('/account'),
      await anon.get('/account/probe'),
      await anon.get('/account/nothing-here'),
      await anon.get('/admin/nothing-here'),
      await anon.submit('/account/probe', {}, { csrf: null }),
      await anon.get('/%61ccount'),
      await anon.get('/%61dmin/probe'),
      await anon.get('/auth/%73ign-in'),
      await anon.get('/account', { host: 'evil.example.test' }),
      await anon.get('/account', { origin: 'https://evil.example.test' }),
      await b.get('/account'),
      await b.get('/admin'),
      await b.get('/account/probe'),
      await b.submit('/account/probe', {}, { csrf: null }),
      await b.submit('/account/probe', { pad: 'x'.repeat(70_000) }),
      await b.submit('/account/probe', { pad: 'x'.repeat(2_000_000) }),
      await b.get('/account/probe/boom'),
      await b.get('/account/probe/slow'),
    ];
    for (const [i, a] of answers.entries()) expect(picked(a.res), `answer ${i}`).toEqual(PANEL_HEADERS);
    expect(answers.map((a) => a.status)).toEqual(
      expect.arrayContaining([200, 303, 401, 403, 404, 413, 421, 500, 504]),
    );
    const boom = answers.at(-2);
    expect(boom?.text).toContain('Reference:');
    expect(await p.seen()).not.toContain('secret-text-of-a-failure');
  });

  it('never on the admin API or on MCP', async () => {
    const p = await app();
    for (const path of [
      '/admin/api/v1',
      '/admin/api/v1/',
      '/admin/api/v1/users',
      '/%61dmin/api/v1/users',
      '/admin/api',
      '/admin/api/v2/users',
      '/w/harbor/mcp',
      '/healthz',
    ]) {
      const res = (await p.client().get(path)).res;
      expect(res.headers.get('content-security-policy'), path).toContain("form-action 'none'");
      expect(res.headers.get('referrer-policy'), path).toBe('no-referrer');
      expect(res.headers.get('content-type') ?? '', path).not.toContain('text/html');
    }
  });

  it('pages have no inline script or style, and escape the name of a person', async () => {
    const p = await app();
    const b = await p.session(await p.user('ada@example.com', 'owner', 'Ada <b>Harbor</b>'));
    for (const path of ['/auth/sign-in', '/account', '/admin']) {
      const page = await (path.startsWith('/auth') ? p.client() : b).get(path);
      expect(page.status, path).toBe(200);
      expect(page.text, path).not.toMatch(/<script(?![^>]*\ssrc="\/assets\/)|<style|\sstyle=|\son[a-z]+=/i);
      expect(page.text, path).not.toContain('<b>Harbor');
    }
  });

  it('assets are cached for good; a name that is not one is a 404', async () => {
    const p = await app();
    for (const asset of Object.values(ASSETS)) {
      const res = (await p.client().get(assetHref(asset))).res;
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe(ASSET_CACHE_CONTROL);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-type')).toBe(asset.type);
    }
    for (const path of ['/assets/panel.css', '/assets/', '/assets/..%2f..%2fpackage.json']) {
      const res = (await p.client().get(path)).res;
      expect([res.status, res.headers.get('cache-control')], path).toEqual([404, 'no-store']);
    }
  });
});

describe('what was answered, logged and written', () => {
  it('holds no session secret after use and refusals', async () => {
    const p = await app();
    const b = await p.signIn('member');
    await b.get('/admin/probe');
    await b.submit('/account/probe', {}, { csrf: 'x'.repeat(43) });
    await b.submit('/auth/sign-out', {}, { csrf: await b.csrf('/account/probe') });
    const secret = (b.session ?? '').split('.')[1];
    const seen = await p.seen();
    if (secret !== undefined) expect(seen).not.toContain(secret);
    expect(p.logs.join('\n')).not.toContain(b.token);
  });
});

describe('a provider that was switched off', () => {
  it('takes the sessions that came through it along', async () => {
    const { SAB_GITHUB_CLIENT_ID: _id, SAB_GITHUB_CLIENT_SECRET: _secret, ...env } = ALL_PROVIDERS;
    const p = await panelApp({ env });
    expect((await (await p.session('owner', { provider: 'oidc' })).get('/admin/probe')).status).toBe(200);
    const gone = await (await p.session('owner', { provider: 'github' })).get('/admin/probe');
    expect([gone.status, gone.location]).toEqual([303, '/auth/sign-in?return=%2Fadmin%2Fprobe']);
  });
});
