// SPDX-License-Identifier: Apache-2.0
// Sign-in of the panel (ADR-0019): every provider, every way to be refused, the state between start and callback, the
// cookies, and what there is without a sign-in configured.
import { hashToken } from '@storeadmin-bridge/auth';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_RATE_LIMITS } from '../src/index.ts';
import { testApp } from './helpers.ts';
import {
  ADA,
  ALL_PROVIDERS,
  BEN,
  type Client,
  FAKE_CLIENT_SECRET,
  FAKE_ISSUER,
  FAKE_TEAM,
  type Mount,
  type Panel,
  PUBLIC_URL,
  panelApp,
  probeScreens,
  type RedirectProvider,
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
const REFUSED = '/auth/sign-in?notice=refused';
const gh = { ...ADA, githubId: 7 };
const ADDRESS = { deps: { clientAddress: () => '203.0.113.9' } };

const refusals = async (p: Panel) =>
  (await p.audit()).filter((r) => r.action === 'signin.refused' && r.outcome === 'refused');
const sessionsOf = async (p: Panel, userId: string) =>
  (await p.storage.sessions.listForUser(userId, { limit: 100 })).items.length;

describe('the sign-in page', () => {
  it('lists the enabled providers, and binds the Access button to a cookie', async () => {
    const p = await panelApp();
    const b = p.client();
    const res = await b.get('/auth/sign-in');
    expect(res.status).toBe(200);
    for (const id of ['google', 'github', 'oidc']) expect(res.text).toContain(`href="/auth/start/${id}"`);
    expect(res.text).toContain(`href="/auth/start/cf-access?intent=${b.jar.get(b.intentCookie)}"`);
    expect(res.text).toContain('Harbor Lane SSO');
    expect(res.text).toContain('not affiliated with Adobe');
    expect(res.cookies.get('__Host-sab_intent')).toMatch(
      /; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/,
    );
    // a second look keeps the value, so that a page in another tab still works
    const value = b.jar.get(b.intentCookie);
    await b.get('/auth/sign-in');
    expect(b.jar.get(b.intentCookie)).toBe(value);
  });

  it('shows only notices it knows, and never what the request says', async () => {
    const p = await panelApp();
    const b = p.client();
    expect((await b.get('/auth/sign-in?notice=signed-out')).text).toContain('signed out');
    const hostile = await b.get(
      '/auth/sign-in?notice=%3Cscript%3Ealert(1)%3C/script%3E&return=%22%3E%3Cb%3E',
    );
    expect(hostile.status).toBe(200);
    expect(hostile.text).not.toContain('alert(1)');
    expect(hostile.text).not.toContain('<b>');
    for (const notice of ['reauth', 'reauth-stale', 'none-configured', 'constructor'])
      expect((await b.get(`/auth/sign-in?notice=${notice}`)).text).not.toContain('class="flash');
  });

  it('sends a signed-in person on, and an unknown provider is a 404', async () => {
    const p = await panelApp();
    const b = await p.signIn('member');
    expect((await b.get('/auth/sign-in?return=%2Faccount%2Fprobe')).location).toBe('/account/probe');
    expect((await p.client().get('/auth/start/nope')).status).toBe(404);
    expect((await p.client().get('/auth/callback/nope?code=a&state=b')).status).toBe(404);
  });
});

describe('every provider signs a person in', () => {
  for (const provider of ['google', 'github', 'oidc'] as const)
    it(`${provider}: binds by the verified address, then by the identity`, async () => {
      const p = await panelApp();
      const ada = await p.user('ada@example.com', 'owner', 'Ada Harbor');
      const b = p.client();
      const res = await b.signIn(provider, gh);
      expect([res.status, res.location]).toEqual([303, '/account']);
      expect(res.cookies.get(b.sessionCookie)).toBeDefined();
      expect(b.jar.has(b.stateCookie)).toBe(false);
      expect((await b.get('/account')).text).toContain('Ada Harbor');
      const identity = await p.storage.identities.byUser(ada.id);
      expect(identity).toMatchObject({ provider, lastSignInAt: p.deps.clock.now() });
      // the address may change afterwards: the identity is what counts
      p.advance(MIN);
      const again = await p.client().signIn(provider, { ...gh, email: 'ada.harbor@example.com' });
      expect(again.location).toBe('/account');
      expect(await sessionsOf(p, ada.id)).toBe(2);
      const actions = (await p.audit()).map((r) => r.action);
      expect(actions.filter((a) => a === 'identity.bind')).toHaveLength(1);
      expect(actions.filter((a) => a === 'signin.ok')).toHaveLength(2);
    });

  it('Cloudflare Access: by the signed assertion, and only by a good one', async () => {
    const p = await panelApp();
    await p.user('ada@example.com', 'member');
    const b = p.client();
    const ok = await b.access();
    expect([ok.status, ok.location]).toEqual([303, '/account']);
    expect(b.session).toBeDefined();
    expect((await p.client().get('/auth/start/cf-access')).location).toBe(REFUSED);
    const assertion = await p.idp.accessAssertion(ADA);
    for (const bad of [`${assertion.slice(0, -4)}AAAA`, 'junk', ''])
      expect(
        (await p.client().get('/auth/start/cf-access', { 'cf-access-jwt-assertion': bad })).location,
      ).toBe(REFUSED);
    expect((await p.client().get('/auth/callback/cf-access?code=x&state=y')).status).toBe(404);
  });

  it('keeps the issuer or the team with the subject', async () => {
    for (const [way, subject] of [
      ['oidc', `${FAKE_ISSUER}|sub-ada`],
      ['google', 'sub-ada'],
      ['cf-access', `${FAKE_TEAM}|sub-ada`],
    ] as const) {
      const p = await panelApp();
      const ada = await p.user('ada@example.com');
      if (way === 'cf-access') await p.client().access();
      else await p.client().signIn(way, ADA);
      expect((await p.storage.identities.byUser(ada.id))?.subject).toBe(subject);
    }
  });
});

describe('who may sign in', () => {
  it('a domain of the list makes a member without a workspace, never more', async () => {
    const p = await panelApp({ env: { ...ALL_PROVIDERS, SAB_LOGIN_ALLOW_DOMAINS: 'example.com' } });
    const b = p.client();
    expect((await b.signIn('oidc', { ...BEN, name: ' Ben\u0000  Quay ' })).location).toBe('/account');
    const ben = await p.storage.users.byEmail('ben@example.com');
    expect(ben).toMatchObject({ role: 'member', name: 'Ben Quay' });
    expect((await b.get('/admin/probe')).status).toBe(403);
    for (const email of ['x@example.net', 'x@example.com.example.net', 'x@sub.example.com'])
      expect((await p.client().signIn('oidc', { sub: email, email })).location).toBe(REFUSED);
  });

  it('every refusal gives the same page and cookies, and nothing is bound', async () => {
    const p = await panelApp();
    const disabled = await p.user('ada@example.com');
    await p.storage.users.update(disabled.id, { disabledAt: p.deps.clock.now() });
    const other = await p.user('ben@example.com');
    await p.storage.identities.bind(
      { userId: other.id, provider: 'google', subject: 'someone-else', email: 'ben@example.com' },
      p.deps.clock.now(),
    );
    const off = await p.user('cy@example.com');
    const unverified = { sub: 'sub-cy', email: off.email, emailVerified: false };
    const answers = [];
    for (const person of [ADA, BEN, { sub: 'sub-eve', email: 'eve@example.net' }, unverified]) {
      const b = p.client();
      const res = await b.signIn('oidc', person);
      answers.push([res.status, res.location, res.text, [...res.cookies], b.session]);
    }
    expect(answers[0]).toEqual([303, REFUSED, '', expect.anything(), undefined]);
    for (const a of answers) expect(a).toEqual(answers[0]);
    expect((await p.client().get(REFUSED)).text).toContain('Sign-in was not completed');
    expect(await p.storage.identities.byUser(disabled.id)).toBeUndefined();
    expect(await p.storage.identities.byUser(off.id)).toBeUndefined();
  });

  it('writes one row a minute for an address, with nothing of the person, and then blocks it', async () => {
    const p = await panelApp({
      ...ADDRESS,
      config: { rateLimits: { ...DEFAULT_RATE_LIMITS, authFailuresPerMinute: 4 } },
    });
    const b = p.client();
    for (let i = 0; i < 4; i++) await b.signIn('oidc', { sub: `s${i}`, email: `x${i}@example.net` });
    const rows = await refusals(p);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'auth', errorCode: 'SAB_UNAUTHENTICATED' });
    expect(rows[0]?.userId).toBeUndefined();
    expect(JSON.stringify(rows)).not.toMatch(/example\.net|203\.0|s0/);
    // the fifth is counted and closes the door
    await b.signIn('oidc', { sub: 's4', email: 'x4@example.net' });
    for (const path of ['/auth/start/oidc', '/auth/callback/oidc?code=a&state=b', '/auth/start/cf-access']) {
      const blocked = await b.get(path);
      expect(blocked.status, path).toBe(429);
      expect(blocked.res.headers.get('retry-after')).toMatch(/^\d+$/);
      expect(blocked.res.headers.get('content-security-policy')).toContain("script-src 'self'");
    }
    expect(await refusals(p)).toHaveLength(1);
    p.advance(2 * MIN);
    expect((await b.get('/auth/start/oidc')).status).toBe(303);
  });

  it('without a client address the row is still throttled and nothing is blocked', async () => {
    const p = await panelApp();
    for (let i = 0; i < 40; i++)
      await p.client().signIn('oidc', { sub: `s${i}`, email: `x${i}@example.net` });
    expect(await refusals(p)).toHaveLength(1);
    expect((await p.client().get('/auth/start/oidc')).status).toBe(303);
  });

  it('nor with pictures that point to the API or to a workspace', async () => {
    const p = await panelApp(ADDRESS);
    const headers = { 'sec-fetch-site': 'cross-site' };
    for (let i = 0; i < 60; i++) {
      expect((await p.client().get(`/admin/api/v1/me?${i}`, headers)).status).toBe(401);
      expect((await p.client().get(`/w/harbor/mcp?${i}`, headers)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await p.client().get('/auth/start/oidc')).status).toBe(303);
    // Guesses still count.
    for (let i = 0; i < 40; i++)
      await p.client().get('/admin/api/v1/me', { authorization: `Bearer saba_${i}` });
    expect((await p.client().get('/auth/start/oidc')).status).toBe(429);
  });

  it('a page of another site cannot lock out an address with callbacks nobody began', async () => {
    const p = await panelApp(ADDRESS);
    const ada = await p.user('ada@example.com');
    const headers = { 'sec-fetch-site': 'cross-site' };
    for (let i = 0; i < 100; i++) {
      const res = await p.client().get('/auth/callback/oidc?code=a&state=b', headers);
      expect([res.status, res.location]).toEqual([303, REFUSED]);
    }
    expect(await refusals(p)).toHaveLength(0);
    await p.client().signIn('oidc', ADA);
    expect(await sessionsOf(p, ada.id)).toBe(1);
  });

  it('limits the successful sign-ins of one person, and refuses like any other', async () => {
    const p = await panelApp(ADDRESS);
    const ada = await p.user('ada@example.com');
    for (let i = 0; i < 20; i++) expect((await p.client().signIn('oidc')).location).toBe('/account');
    const b = p.client();
    expect((await b.signIn('oidc')).location).toBe(REFUSED);
    expect(b.session).toBeUndefined();
    expect(await sessionsOf(p, ada.id)).toBe(20);
    expect(await refusals(p)).toHaveLength(1);
    p.advance(11 * MIN);
    expect((await p.client().signIn('oidc')).location).toBe('/account');
    // the 21st session ends the oldest
    expect(await sessionsOf(p, ada.id)).toBe(20);
  });

  it('two first sign-ins of one person at once bind once; two identities for one address, one wins', async () => {
    const p = await panelApp();
    await p.user('ada@example.com');
    const [a, b] = [p.client(), p.client()];
    const [sa, sb] = [await a.start('oidc'), await b.start('oidc')];
    const both = await Promise.all([a.callback('oidc', sa), b.callback('oidc', sb)]);
    expect(both.map((r) => r.location)).toEqual(['/account', '/account']);
    expect((await p.audit()).filter((r) => r.action === 'identity.bind')).toHaveLength(1);

    const q = await panelApp();
    await q.user('ada@example.com');
    const [c, d] = [q.client(), q.client()];
    const [sc, sd] = [await c.start('oidc'), await d.start('google')];
    const two = await Promise.all([
      c.callback('oidc', sc),
      d.callback('google', sd, { ...ADA, sub: 'g-ada' }),
    ]);
    expect(two.map((r) => r.location).sort()).toEqual(['/account', REFUSED]);
  });
});

describe('the state between start and callback', () => {
  const back = async (p: Panel, b: Client, provider: RedirectProvider = 'oidc') => {
    const start = await b.start(provider);
    return new URL(await p.idp.authorize(start.location ?? '', ADA));
  };

  it('is a sealed cookie, with state, nonce and a PKCE challenge in the address only', async () => {
    const p = await panelApp();
    const b = p.client();
    const start = await b.start('oidc');
    expect(start.status).toBe(303);
    const q = new URL(start.location ?? '').searchParams;
    expect(q.get('redirect_uri')).toBe(`${PUBLIC_URL}/auth/callback/oidc`);
    expect(q.get('code_challenge_method')).toBe('S256');
    for (const k of ['state', 'nonce', 'code_challenge']) expect(q.get(k)).toHaveLength(43);
    expect(start.cookies.get('__Host-sab_signin')).toMatch(
      /; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/,
    );
    expect(b.jar.get(b.stateCookie)).not.toContain(q.get('state') ?? 'x');
    expect(new URL((await b.start('oidc')).location ?? '').searchParams.get('state')).not.toBe(
      q.get('state'),
    );
  });

  it('refuses none, another state, a tampered cookie, another provider and a provider error', async () => {
    const p = await panelApp();
    const ada = await p.user('ada@example.com');
    expect((await p.client().get('/auth/callback/oidc?code=c&state=s')).location).toBe(REFUSED);

    const a = p.client();
    const one = await back(p, a);
    expect(
      (await a.get(`/auth/callback/oidc?code=${one.searchParams.get('code')}&state=wrong`)).location,
    ).toBe(REFUSED);
    // Any page can send a browser there with a made-up state: the sign-in that is going on is not lost.
    expect((await a.get(`/auth/callback/oidc${one.search}`)).location).toBe('/account');

    for (const [from, to] of [
      ['oidc', 'google'],
      ['google', 'github'],
      ['github', 'oidc'],
    ] as const) {
      const b = p.client();
      expect((await b.get(`/auth/callback/${to}${(await back(p, b, from)).search}`)).location).toBe(REFUSED);
    }

    const c = p.client();
    const three = await back(p, c);
    c.jar.set(c.stateCookie, `${c.jar.get(c.stateCookie)?.slice(0, -4)}AAAA`);
    expect((await c.get(`/auth/callback/oidc${three.search}`)).location).toBe(REFUSED);

    for (const query of ['error=access_denied', 'code=', `code=${'c'.repeat(2049)}`]) {
      const d = p.client();
      const url = await back(p, d);
      const state = url.searchParams.get('state');
      expect((await d.get(`/auth/callback/oidc?${query}&state=${state}`)).location, query).toBe(REFUSED);
    }
    // Only the one that was finished.
    expect(await sessionsOf(p, ada.id)).toBe(1);
  });

  it('expires after ten minutes', async () => {
    const p = await panelApp();
    await p.user('ada@example.com');
    const a = p.client();
    const early = await back(p, a);
    p.advance(10 * MIN - 1000);
    expect((await a.get(`/auth/callback/oidc${early.search}`)).location).toBe('/account');
    const b = p.client();
    const late = await back(p, b);
    p.advance(10 * MIN);
    expect((await b.get(`/auth/callback/oidc${late.search}`)).location).toBe(REFUSED);
  });

  it('cannot be replayed after it worked, even with a copy of the cookie', async () => {
    const p = await panelApp();
    await p.user('ada@example.com');
    const a = p.client();
    const url = await back(p, a);
    const cookie = a.jar.get(a.stateCookie) ?? '';
    expect((await a.get(`/auth/callback/oidc${url.search}`)).location).toBe('/account');
    expect((await a.get(`/auth/callback/oidc${url.search}`)).location).toBe(REFUSED);
    const thief = p.client();
    thief.jar.set(thief.stateCookie, cookie);
    expect((await thief.get(`/auth/callback/oidc${url.search}`)).location).toBe(REFUSED);
    expect(thief.session).toBeUndefined();
  });

  it('refuses every fault of the provider the same way', async () => {
    const p = await panelApp();
    await p.user('ada@example.com');
    const faults = [
      { iss: 'https://evil.example.test' },
      { aud: 'someone-else' },
      { nonce: 'other' },
      { nonce: null },
      { expiresIn: -120 },
      { alg: 'HS256' as const },
      { alg: 'none' as const },
      { kid: 'unknown' },
      { tokenError: 400 },
      { oversized: 'token' as const },
      { redirect: 'token' as const },
      { callbackIss: 'https://evil.example.test' },
    ];
    for (const fault of faults) {
      p.idp.reset();
      Object.assign(p.idp.switches, fault);
      const b = p.client();
      const res = await b.signIn('oidc');
      expect([res.status, res.location, res.text, b.session], JSON.stringify(fault)).toEqual([
        303,
        REFUSED,
        '',
        undefined,
      ]);
    }
  });

  it('says that the provider cannot be reached, without saying why', async () => {
    const p = await panelApp();
    p.idp.switches.oversized = 'discovery';
    const res = await p.client().start('oidc');
    expect(res.status).toBe(503);
    expect(res.text).toContain('could not be reached');
    expect(res.text).not.toContain('127.0.0.1');
    expect(res.cookies.size).toBe(0);
  });
});

describe('the way back after a sign-in', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['/admin/probe?x=1', '/admin/probe?x=1'],
    ['/account', '/account'],
    ['/account/probe#top', '/account/probe'],
    ['//evil.example.test', '/account'],
    ['https://evil.example.test/account', '/account'],
    ['/\\evil.example.test', '/account'],
    ['/\t/evil.example.test', '/account'],
    ['/account\\..\\..\\evil', '/account'],
    ['/account/..//evil.example.test', '/account'],
    ['/account/%2e%2e//evil.example.test', '/account'],
    ['/%2F%2Fevil.example.test', '/account'],
    ['/account/../../etc', '/account'],
    ['javascript:alert(1)', '/account'],
    ['/admin/api/v1/users', '/account'],
    ['/admin/api', '/account'],
    ['/admin/%61pi/v1/users', '/account'],
    ['/%61dmin/api/v1/users', '/account'],
    ['/admin/x/../api/v1/users', '/account'],
    ['/admin/%2e%2e/w/harbor/mcp', '/account'],
    ['/w/harbor/mcp', '/account'],
    ['/auth/sign-out', '/account'],
    ['/account\r\nx: y', '/account'],
    ['/account%0d%0aset-cookie:x=y', '/account'],
    ['/account/%', '/account'],
    [`/account/${'é'.repeat(300)}`, '/account'],
  ];
  it.each(cases)('return=%j goes to %j', async (asked, expected) => {
    const p = await panelApp();
    await p.user('ada@example.com');
    const res = await p.client().signIn('oidc', ADA, { returnTo: asked });
    expect(res.location).toBe(expected);
  });

  it('is kept through the sign-in page and the provider buttons', async () => {
    const p = await panelApp();
    const res = await p.client().get('/auth/sign-in?return=%2Fadmin%2Fprobe');
    expect(res.text).toContain('/auth/start/oidc?return=%2Fadmin%2Fprobe');
    for (const bad of ['//evil.example.test', '/admin/api/v1/users']) {
      const page = await p.client().get(`/auth/sign-in?return=${encodeURIComponent(bad)}`);
      expect(page.text).not.toMatch(/evil\.example\.test|admin(%2F|\/)api/);
    }
  });
});

describe('the session and its cookie', () => {
  it('is __Host-, HttpOnly, Secure, Lax, and only a hash of its secret is kept', async () => {
    const p = await panelApp();
    const ada = await p.user('ada@example.com', 'owner');
    const b = p.client();
    const res = await b.signIn('oidc');
    expect(res.cookies.get('__Host-sab_session')).toMatch(
      /^__Host-sab_session=ses_[a-z2-7]{26}\.[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200; Secure$/,
    );
    const [id = '', secret = ''] = (b.session ?? '').split('.');
    const row = await p.storage.sessions.get(id);
    expect(row?.secretHash).toBe(await hashToken(secret));
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(row).toMatchObject({ userId: ada.id, provider: 'oidc' });
  });

  it('on http loopback the cookies have plain names and no Secure', async () => {
    const p = await panelApp({ config: { publicUrl: 'http://127.0.0.1:8787' } });
    await p.user('ada@example.com');
    const b = p.client();
    const page = await b.get('/auth/sign-in');
    expect(page.cookies.get('sab_intent')).toMatch(/HttpOnly; SameSite=Lax; Max-Age=600$/);
    const start = await b.start('oidc');
    expect(start.cookies.get('sab_signin')).toMatch(/HttpOnly; SameSite=Lax; Max-Age=600$/);
    const res = await b.callback('oidc', start);
    expect(res.cookies.get('sab_session')).toMatch(/HttpOnly; SameSite=Lax; Max-Age=43200$/);
    expect(res.res.headers.get('strict-transport-security')).toBeNull();
    expect((await b.get('/account/probe')).status).toBe(200);
    expect((await b.submit('/account/probe')).status).toBe(200);
  });

  it('never takes a cookie the browser brought, and ends the one it replaces', async () => {
    const p = await panelApp();
    await p.user('ada@example.com');
    const planted = `ses_${'a'.repeat(26)}.${'B'.repeat(43)}`;
    const b = p.client();
    b.jar.set(b.sessionCookie, planted);
    await b.signIn('oidc');
    expect(b.session).not.toBe(planted);
    const old = b.session ?? '';
    await b.signIn('oidc');
    expect(b.session).not.toBe(old);
    const stolen = p.client();
    stolen.jar.set(stolen.sessionCookie, old);
    expect((await stolen.get('/account/probe')).status).toBe(303);
    expect((await b.get('/account/probe')).status).toBe(200);
  });

  it('a session of one person is replaced when another signs in with the same browser', async () => {
    const p = await panelApp();
    const b = await p.signIn('member');
    const old = b.session ?? '';
    await p.user('ben@example.com', 'admin');
    await b.signIn('oidc', BEN);
    expect((await b.get('/admin/probe')).status).toBe(200);
    expect(await p.storage.sessions.get(old.split('.')[0] ?? '')).toBeUndefined();
  });

  it('refuses a cookie with the right id and a wrong secret, without ending the session', async () => {
    const p = await panelApp();
    const b = await p.session('member');
    const forged = p.client();
    forged.jar.set(forged.sessionCookie, `${b.session?.split('.')[0]}.${'A'.repeat(43)}`);
    const res = await forged.get('/account/probe');
    expect(res.status).toBe(303);
    expect(res.cookies.get(forged.sessionCookie)).toMatch(/Max-Age=0/);
    expect((await b.get('/account/probe')).status).toBe(200);
  });
});

describe('sign-out', () => {
  it('needs the token of this session, ends only it and clears the cookie', async () => {
    const p = await panelApp();
    const ada = await p.user('ada@example.com');
    const [b, other] = [await p.session(ada), await p.session(ada)];
    for (const csrf of [null, '', 'x'.repeat(43), other.token ?? '']) {
      expect((await b.submit('/auth/sign-out', {}, { csrf })).status).toBe(403);
    }
    expect(
      (await b.submit('/auth/sign-out', {}, { headers: { origin: 'https://evil.example.test' } })).status,
    ).toBe(403);
    expect((await b.get('/auth/sign-out')).status).toBe(404);
    expect((await b.get('/account/probe')).status).toBe(200);
    const ok = await b.submit('/auth/sign-out');
    expect([ok.status, ok.location]).toEqual([303, '/auth/sign-in?notice=signed-out']);
    expect(b.session).toBeUndefined();
    expect((await p.audit()).filter((r) => r.action === 'csrf.refused')).toHaveLength(1);
    expect(await sessionsOf(p, ada.id)).toBe(1);
    expect((await other.get('/account/probe')).status).toBe(200);
    expect((await p.audit()).find((r) => r.action === 'signout')).toMatchObject({
      userId: ada.id,
      kind: 'auth',
      outcome: 'ok',
    });
  });

  it('is harmless without a session', async () => {
    const p = await panelApp();
    const res = await p.client().submit('/auth/sign-out', {}, { csrf: null });
    expect([res.status, res.location]).toEqual([303, '/auth/sign-in']);
  });
});

describe('nothing of a provider or a secret is shown, logged or stored', () => {
  it('across sign-ins that work and that fail', async () => {
    const p = await panelApp();
    await p.user('ada@example.com', 'owner');
    const b = p.client();
    await b.signIn('oidc');
    await b.signIn('github', gh);
    await b.access();
    p.idp.switches.tokenError = 400;
    await p.client().signIn('oidc');
    const seen = await p.seen();
    expect(seen).not.toContain(FAKE_CLIENT_SECRET);
    expect(seen).not.toContain((b.session ?? '.').split('.')[1]);
    expect(seen).not.toMatch(/eyJ[\w-]{10,}\.|gho_\d|the code was refused|at-\d/);
    expect(p.logs.join('\n')).not.toMatch(/ada@example\.com|code-\d|sub-ada/);
  });
});

describe('without a sign-in configured', () => {
  it('has none of the panel paths', async () => {
    for (const env of [undefined, {}]) {
      const t = await testApp(env === undefined ? {} : { identity: env });
      for (const path of [
        '/',
        '/account',
        '/admin',
        '/admin/users',
        '/auth/sign-in',
        '/auth/start/oidc',
        '/assets/panel.css',
      ]) {
        const res = await t.app.request(`${PUBLIC_URL}${path}`);
        expect(res.status, path).toBe(404);
        expect(await res.json(), path).toEqual({ error: { code: 'SAB_NOT_FOUND', message: 'Not found.' } });
        expect(res.headers.get('content-security-policy'), path).toContain("form-action 'none'");
      }
      const post = await t.app.request(`${PUBLIC_URL}/auth/sign-out`, { method: 'POST' });
      expect(post.status).toBe(404);
    }
  });
});
