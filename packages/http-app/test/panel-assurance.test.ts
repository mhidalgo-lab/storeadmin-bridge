// SPDX-License-Identifier: Apache-2.0
// What counts as a recent sign-in with each provider (ADR-0019), the settings that ask for proof or for `amr` and `acr`,
// and who may start a sign-in.
import { describe, expect, it, vi } from 'vitest';
import {
  ADA,
  ALL_PROVIDERS,
  type Client,
  type FakePerson,
  type Mount,
  type Panel,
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
const REFUSED = '/auth/sign-in?notice=refused';
const gh: FakePerson = { ...ADA, githubId: 7 };

const owned = async (extra: Record<string, string> = {}): Promise<Panel> => {
  const p = await panelApp({ env: { ...ALL_PROVIDERS, ...extra } });
  await p.user('ada@example.com', 'owner', 'Ada Harbor');
  return p;
};

/** A change that needs a recent sign-in; the operation says `notFound` once it is let through. */
const sensitive = async (b: Client) => {
  const res = await b.submit('/account/probe/login', {}, { csrf: await b.csrf('/account/probe') });
  if (res.status === 303 && res.location?.startsWith('/auth/reauth')) return 'reauth';
  return res.status === 404 ? 'allowed' : `${res.status} ${res.location}`;
};

describe('a sensitive change needs a sign-in of the last ten minutes', () => {
  it('comes back to the page of the form, or to the page above it', async () => {
    const p = await owned();
    const b = p.client();
    await b.signIn('oidc');
    // the provider states whole seconds
    p.advance(10 * MIN - 1000);
    expect(await sensitive(b)).toBe('allowed');
    p.advance(1000);
    const enc = encodeURIComponent;
    const post = async (referer?: string) =>
      (await b.submit('/account/probe/login', {}, referer === undefined ? {} : { referer })).location;
    expect(await post()).toBe(`/auth/reauth?return=${enc('/account/probe')}`);
    expect(await post(`${p.base}/admin/probe?x=1`)).toBe(`/auth/reauth?return=${enc('/admin/probe?x=1')}`);
    for (const bad of [
      'https://evil.example.test/account/x',
      `${p.base}/admin/api/v1/users`,
      `${p.base}//evil.example.test`,
      `${p.base}/w/harbor/mcp`,
      'nonsense',
    ])
      expect(await post(bad), bad).toBe(`/auth/reauth?return=${enc('/account/probe')}`);
    // the owner's action of the server, the same way
    expect((await b.submit('/admin/probe/end-all')).location).toBe(
      `/auth/reauth?return=${enc('/admin/probe')}`,
    );
    expect(probe.ran).not.toContain('end-all');

    const page = await b.get('/auth/reauth?return=%2Fadmin%2Fprobe');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Confirm it is you');
    expect(page.text).toContain('/auth/start/oidc?reauth=1&amp;return=%2Fadmin%2Fprobe');
    const start = await b.start('oidc', { reauth: true, returnTo: '/admin/probe' });
    const q = new URL(start.location ?? '').searchParams;
    expect([q.get('max_age'), q.get('prompt')]).toEqual(['0', 'login']);
    expect((await b.callback('oidc', start)).location).toBe('/admin/probe');
    expect(await sensitive(b)).toBe('allowed');
    expect((await b.get('/auth/reauth')).location).toBe('/account');
  });

  it('a page that reads something sensitive comes back to itself', async () => {
    const p = await owned();
    const b = await p.session('owner', { authenticatedAt: 0 });
    const res = await b.submit('/admin/probe/end-all', {}, { referer: `${p.base}/admin/probe?tab=2` });
    expect(res.location).toBe(`/auth/reauth?return=${encodeURIComponent('/admin/probe?tab=2')}`);
    expect((await p.audit()).filter((r) => r.action === 'session.end-all')).toEqual([]);
  });

  it('asks a visitor at /auth/reauth to sign in first', async () => {
    const p = await owned();
    expect((await p.client().get('/auth/reauth?return=%2Fadmin')).location).toBe(
      '/auth/sign-in?return=%2Fadmin',
    );
  });

  it('a re-authentication needs a fresh auth_time, and otherwise the session stays as it was', async () => {
    const p = await owned();
    const b = p.client();
    await b.signIn('oidc');
    p.advance(11 * MIN);
    const before = b.session;
    const ago = (ms: number) => Math.floor((p.deps.clock.now() - ms) / 1000);
    p.idp.switches.noAuthTime = true;
    const none = await b.signIn('oidc', ADA, { reauth: true });
    expect(none.status).toBe(403);
    expect(none.text).toContain('did not state one');
    expect(none.text).toContain('action="/auth/sign-out"');
    p.idp.reset();
    for (const authTime of [ago(6 * MIN), ago(-10 * MIN)]) {
      const old = await b.signIn('oidc', { ...ADA, authTime }, { reauth: true });
      expect(old.location).toBe('/auth/reauth?stale=1');
    }
    expect(b.session).toBe(before);
    expect((await b.get('/auth/reauth?stale=1')).text).toContain('still reports your earlier sign-in');
    const ok = await b.signIn('oidc', { ...ADA, authTime: ago(4 * MIN) }, { reauth: true });
    expect(ok.location).toBe('/account');
    expect(await sensitive(b)).toBe('allowed');
    // it is as old as the provider says
    p.advance(6 * MIN);
    expect(await sensitive(b)).toBe('reauth');
  });

  it('OpenID Connect without auth_time is never recent, and an old one is honoured', async () => {
    const p = await owned();
    const b = p.client();
    p.idp.switches.noAuthTime = true;
    expect((await b.signIn('oidc')).location).toBe('/account');
    expect(await sensitive(b)).toBe('reauth');
    await b.signIn('oidc');
    expect(await sensitive(b)).toBe('reauth');
    p.idp.reset();
    await b.signIn('google', { ...ADA, sub: 'g', authTime: Math.floor(p.deps.clock.now() / 1000) - 3600 });
    expect(await sensitive(b)).not.toBe('allowed');
  });
});

describe('Google and GitHub', () => {
  it('without SAB_REAUTH_REQUIRE_PROOF count the round trip', async () => {
    for (const provider of ['github', 'google'] as const) {
      const p = await owned();
      p.idp.switches.noAuthTime = true;
      const b = p.client();
      await b.signIn(provider, gh);
      expect(await sensitive(b), provider).toBe('allowed');
      p.advance(11 * MIN);
      expect(await sensitive(b), provider).toBe('reauth');
      expect((await b.get('/auth/reauth')).status).toBe(200);
      expect((await b.signIn(provider, gh, { reauth: true })).location).toBe('/account');
      expect(await sensitive(b), provider).toBe('allowed');
    }
  });

  const on = { SAB_REAUTH_REQUIRE_PROOF: 'true' };

  it('with it, GitHub signs in but is told what to do instead', async () => {
    const p = await owned(on);
    const b = p.client();
    expect((await b.signIn('github', gh)).location).toBe('/account');
    expect(await sensitive(b)).toBe('reauth');
    const page = await b.get('/auth/reauth');
    expect(page.status).toBe(403);
    expect(page.text).toContain('command line or the admin API');
    expect(page.text).toContain('action="/auth/sign-out"');
    expect(page.text).not.toContain('/auth/start/');
    expect((await b.signIn('github', gh, { reauth: true })).status).toBe(403);
    expect(await sensitive(b)).toBe('reauth');
  });

  it('with it, Google without auth_time is refused with an explanation', async () => {
    const p = await owned(on);
    const b = p.client();
    p.idp.switches.noAuthTime = true;
    await b.signIn('google');
    expect(await sensitive(b)).toBe('reauth');
    const back = await b.signIn('google', ADA, { reauth: true });
    expect(back.status).toBe(403);
    expect(back.text).toContain('did not state one');
    expect(p.logs.join('\n')).toContain('"reason":"missing_auth_time"');
  });

  it('with it, a stated auth_time passes', async () => {
    for (const provider of ['google', 'oidc'] as const) {
      const p = await owned(on);
      const b = p.client();
      await b.signIn(provider);
      expect(await sensitive(b), provider).toBe('allowed');
    }
    const p = await owned(on);
    const b = p.client();
    await b.access();
    expect(await sensitive(b)).toBe('allowed');
  });
});

describe('Cloudflare Access needs a recent Access login', () => {
  for (const proof of ['false', 'true'])
    it(`an old login with a fresh assertion is not recent (proof ${proof})`, async () => {
      const p = await owned({ SAB_REAUTH_REQUIRE_PROOF: proof });
      const b = p.client();
      p.idp.switches.accessLoginAgo = 3600;
      p.idp.switches.issuedAgo = 0;
      expect((await b.access()).location).toBe('/account');
      expect(await sensitive(b)).toBe('reauth');
      const page = await b.get('/auth/reauth?return=%2Fadmin%2Fprobe');
      const back = encodeURIComponent(`${p.base}/auth/reauth?return=%2Fadmin%2Fprobe`);
      expect(page.text).toContain(`href="/cdn-cgi/access/logout?returnTo=${back}"`);
      const again = await b.access(ADA, '?reauth=1&return=%2Fadmin%2Fprobe');
      expect(again.location).toBe('/auth/reauth?stale=1&return=%2Fadmin%2Fprobe');
      const stale = await b.get(again.location ?? '');
      expect([stale.status, stale.text.includes('still holds your earlier login')]).toEqual([200, true]);
      p.idp.switches.accessLoginAgo = 30;
      expect((await b.access(ADA, '?reauth=1&return=%2Fadmin%2Fprobe')).location).toBe('/admin/probe');
      expect(await sensitive(b)).toBe('allowed');
    });

  const failures = [
    [{ accessIdentity: 'error' }, 'status_4xx'],
    [{ accessIdentity: 'server-error' }, 'status_5xx'],
    [{ accessIdentity: 'redirect' }, 'redirect'],
    [{ accessIdentity: 'junk' }, 'parse'],
    [{ accessIdentity: 'no-iat' }, 'iat_missing'],
    [{ accessIdentity: 'other-email' }, 'email_mismatch'],
    [{ accessLoginAgo: -3600 }, 'iat_future'],
  ] as const;
  for (const [switches, reason] of failures)
    it(`no login time (${reason}): signs in, never recent, and says why in the log`, async () => {
      const p = await owned();
      const b = p.client();
      Object.assign(p.idp.switches, switches);
      expect((await b.access()).location).toBe('/account');
      expect(p.logs.join('\n')).toMatch(new RegExp(`access login time unavailable.*"reason":"${reason}"`));
      expect(await sensitive(b)).toBe('reauth');
      expect((await b.get('/auth/reauth')).text).not.toContain('/cdn-cgi/access/logout');
      const again = await b.access(ADA, '?reauth=1');
      expect([again.status, again.text.includes('did not state one')]).toEqual([403, true]);
      expect(again.text).not.toContain('/cdn-cgi/access/logout');
      expect(p.logs.join('\n')).not.toContain('eyJ');
    });

  it('sends the assertion only to the team domain, and only an Access session gets its logout', async () => {
    const p = await owned();
    await p.client().access();
    const call = p.idp.requests.find((r) => r.url.endsWith('/get-identity'));
    expect(call?.url).toBe('https://example-team.cloudflareaccess.com/cdn-cgi/access/get-identity');
    expect(await p.seen()).not.toContain(call?.headers['cookie']?.split('=')[1]);
    const b = p.client();
    await b.signIn('github', gh);
    p.advance(11 * MIN);
    expect((await b.get('/auth/reauth')).text).not.toContain('/cdn-cgi/access/logout');
  });
});

describe('required amr and acr', () => {
  const sessions = async (p: Panel) => {
    const ada = await p.storage.users.byEmail('ada@example.com');
    return (await p.storage.sessions.listForUser(ada?.id ?? '')).items.length;
  };

  it('amr: a missing or other value refuses the sign-in and binds nothing', async () => {
    const p = await owned({ SAB_LOGIN_REQUIRE_AMR: 'mfa, hwk' });
    for (const amr of [undefined, [], ['pwd']]) {
      const res = await p.client().signIn('oidc', { ...ADA, ...(amr === undefined ? {} : { amr }) });
      expect(res.location).toBe(REFUSED);
    }
    const ada = await p.storage.users.byEmail('ada@example.com');
    expect(await p.storage.identities.byUser(ada?.id ?? '')).toBeUndefined();
    expect(await sessions(p)).toBe(0);
    expect((await p.client().signIn('oidc', { ...ADA, amr: ['pwd', 'hwk'] })).location).toBe('/account');
  });

  it('acr: asked of OpenID Connect, and checked', async () => {
    const p = await owned({ SAB_LOGIN_REQUIRE_ACR: 'urn:example:gold' });
    const start = await p.client().start('oidc');
    expect(new URL(start.location ?? '').searchParams.get('acr_values')).toBe('urn:example:gold');
    for (const acr of [undefined, 'urn:example:bronze'])
      expect(
        (await p.client().signIn('oidc', { ...ADA, ...(acr === undefined ? {} : { acr }) })).location,
      ).toBe(REFUSED);
    expect((await p.client().signIn('oidc', { ...ADA, acr: 'urn:example:gold' })).location).toBe('/account');
  });

  it('a re-authentication that loses the value is refused, and GitHub sends none', async () => {
    const p = await owned({ SAB_LOGIN_REQUIRE_AMR: 'mfa' });
    const b = p.client();
    await b.signIn('oidc', { ...ADA, amr: ['mfa'] });
    p.advance(11 * MIN);
    expect((await b.signIn('oidc', ADA, { reauth: true })).location).toBe(REFUSED);
    expect(await sensitive(b)).toBe('reauth');
    expect((await p.client().signIn('github', gh)).location).toBe(REFUSED);
  });

  it('Access: the amr of the assertion first, else of get-identity for the same person', async () => {
    const p = await owned({ SAB_LOGIN_REQUIRE_AMR: 'mfa' });
    p.idp.switches.accessIdentityAmr = ['pwd'];
    expect((await p.client().access()).location).toBe(REFUSED);
    p.idp.switches.accessIdentityAmr = ['mfa'];
    p.idp.switches.accessIdentity = 'other-email';
    expect((await p.client().access()).location).toBe(REFUSED);
    delete p.idp.switches.accessIdentity;
    expect((await p.client().access()).location).toBe('/account');
    delete p.idp.switches.accessIdentityAmr;
    expect((await p.client().access({ ...ADA, amr: ['mfa'] })).location).toBe('/account');
  });
});

describe('who may start a sign-in', () => {
  it('same-origin, direct and header-less requests go to the provider', async () => {
    const p = await owned();
    for (const site of ['same-origin', 'none', undefined]) {
      const res = await p
        .client()
        .get('/auth/start/oidc', site === undefined ? {} : { 'sec-fetch-site': site });
      expect(res.location, String(site)).toContain('/authorize?');
    }
  });

  it('another site, sibling hosts included, gets the sign-in page and no provider is called', async () => {
    const p = await owned();
    for (const site of ['cross-site', 'same-site', 'junk']) {
      const res = await p.client().get('/auth/start/oidc?return=%2Fadmin', { 'sec-fetch-site': site });
      expect([res.status, res.location], site).toEqual([303, '/auth/sign-in?return=%2Fadmin']);
      expect(res.cookies.size).toBe(0);
    }
    expect(p.idp.requests).toHaveLength(0);
    const again = await p.client().get('/auth/start/oidc?reauth=1', { 'sec-fetch-site': 'cross-site' });
    expect(again.location).toBe('/auth/reauth');
  });

  it('Access: a link from another site makes no session', async () => {
    const p = await owned();
    const b = p.client();
    for (const query of ['', '?intent=', `?intent=${'a'.repeat(43)}`]) {
      const res = await b.access(ADA, query, { 'sec-fetch-site': 'cross-site' });
      expect(res.location).toMatch(/^\/auth\/sign-in(\?notice=try-again)?$/);
      expect(b.session).toBeUndefined();
    }
  });

  it('Access: the button of the page comes back from the team domain and signs in', async () => {
    const p = await owned();
    const b = p.client();
    await b.get('/auth/sign-in');
    const intent = b.jar.get(b.intentCookie) ?? '';
    const cross = { 'sec-fetch-site': 'cross-site' };
    const other = await p.client().access(ADA, `?intent=${intent}`, cross);
    expect(other.location).toBe('/auth/sign-in?notice=try-again');
    expect((await p.client().get(other.location ?? '')).text).toContain('took too long');
    expect((await b.access(ADA, `?intent=${intent}`, cross)).location).toBe('/account');
    p.advance(11 * MIN);
    b.jar.delete(b.intentCookie);
    const late = await b.access(ADA, `?reauth=1&intent=${intent}`, cross);
    expect(late.location).toBe('/auth/reauth?expired=1');
    expect((await b.get(late.location ?? '')).text).toContain('took too long');
  });
});
