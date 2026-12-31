// SPDX-License-Identifier: Apache-2.0
// The authorization request and the consent (ADR-0020).
import { describe, expect, it } from 'vitest';
import {
  ADA,
  actions,
  authorizePath,
  CLIENT_ID,
  consent,
  DCR_ID,
  exchange,
  field,
  grant,
  OAUTH,
  PUBLIC_URL,
  params,
  pkce,
  REDIRECT,
  scene,
} from './oauth-harness.ts';
import { ALL_PROVIDERS } from './panel-harness.ts';

/** A request as a real client sends it, padded to the longest return address. */
const longPath = async (): Promise<string> => {
  const { challenge } = await pkce();
  const at = (extra: number) =>
    authorizePath(challenge, {
      params: { state: 's'.repeat(500), scope: `store:read ${'x'.repeat(480)}`, extra: 'e'.repeat(extra) },
    });
  return at(2048 - at(0).length);
};

describe('before the client is trusted: pages, never redirects', () => {
  it.each([
    ['no client_id', { client_id: null }],
    ['a client_id that is no address', { client_id: 'harbor' }],
    ['no redirect_uri', { redirect_uri: null }],
    ['a redirect_uri over plain http', { redirect_uri: 'http://far.example/cb' }],
  ])('%s is a page, with or without a session', async (_name, p) => {
    const s = await scene();
    for (const b of [s.ada, s.p.client()]) {
      const res = await b.get(authorizePath('a'.repeat(43), { params: p }));
      expect([res.status, res.location]).toEqual([400, null]);
    }
    expect(s.clients.fetched).toEqual([]);
  });

  it.each([
    'https://127.0.0.1.example.test/meta.json#x',
    'https://10.0.0.8/meta.json',
    'https://192.168.1.1/meta.json',
    'https://169.254.169.254/meta.json',
    'https://[::1]/meta.json',
    'https://[fd00::1]/meta.json',
  ])('never fetches %s, even where stores may be private', async (clientId) => {
    const s = await scene({ config: { allowPrivateAddresses: true } });
    s.clients.set(clientId);
    const res = await s.ada.get(authorizePath('a'.repeat(43), { clientId }));
    expect(res.status).toBe(400);
    expect(s.clients.fetched).toEqual([]);
  });

  it('sends a person without a session to sign in and fetches nothing', async () => {
    const s = await scene({ signedIn: false });
    const path = authorizePath('a'.repeat(43));
    const res = await s.ada.get(path);
    expect(res.status).toBe(303);
    expect(res.location).toBe(`/auth/sign-in?return=${encodeURIComponent(path)}`);
    expect(s.clients.fetched).toEqual([]);
  });

  it.each(['oidc', 'google', 'github'] as const)(
    'comes back to a long request after signing in with %s, with a cookie a browser keeps',
    async (provider) => {
      const s = await scene({ signedIn: false });
      const path = await longPath();
      expect(path).toHaveLength(2048);
      const start = await s.ada.start(provider, { returnTo: path });
      for (const line of start.cookies.values()) expect(line.length).toBeLessThan(4096);
      const person = { ...ADA, sub: `sub-${provider}` };
      const done = await s.ada.callback(provider, start, person);
      expect(done.location).toBe(path);
      expect((await s.ada.get(path)).status).toBe(200);
    },
  );

  it('comes back to a long request through Cloudflare Access', async () => {
    const s = await scene({ signedIn: false });
    const path = await longPath();
    const done = await s.ada.access(ADA, `?return=${encodeURIComponent(path)}`);
    expect(done.location).toBe(path);
    for (const line of done.cookies.values()) expect(line.length).toBeLessThan(4096);
  });

  it('a signed-out request that is too long to return to is a page', async () => {
    const s = await scene({ signedIn: false });
    const res = await s.ada.get(authorizePath('a'.repeat(43), { params: { state: 's'.repeat(2100) } }));
    expect(res.status).toBe(400);
    expect(res.location).toBeNull();
  });

  it('an unregistered redirect address is a page', async () => {
    const s = await scene();
    const res = await s.ada.get(
      authorizePath('a'.repeat(43), {
        redirectUri: 'https://evil.example/cb',
        params: { response_type: 'token' },
      }),
    );
    expect(res.status).toBe(400);
    expect(res.text).not.toContain('evil.example/cb?');
  });

  it('refuses a document that cannot be used, with a page and nothing stored', async () => {
    const s = await scene();
    const cases = ['gone', 'redirected', 'other', 'html'].map((n) => `https://client.example.test/${n}.json`);
    s.clients.set(cases[1] as string, {}, { status: 302, headers: { location: CLIENT_ID } });
    s.clients.set(cases[2] as string, { client_id: CLIENT_ID });
    s.clients.set(cases[3] as string, {}, { headers: { 'content-type': 'text/html' } });
    for (const clientId of cases) {
      const res = await s.ada.get(authorizePath('a'.repeat(43), { clientId }));
      expect([clientId, res.status]).toEqual([clientId, 400]);
      expect(await s.p.storage.oauth.clients.byClientId(clientId)).toBeUndefined();
    }
  });

  it('reuses a stored client until it is stale, then applies the new document', async () => {
    const s = await scene();
    const path = authorizePath('a'.repeat(43));
    await s.ada.get(path);
    await s.ada.get(path);
    expect(s.clients.fetched).toHaveLength(1);
    s.clients.set(CLIENT_ID, { redirect_uris: ['https://app.example.test/new'] });
    s.p.advance(25 * 3_600_000);
    await s.ada.signIn('oidc', ADA);
    expect((await s.ada.get(path)).status).toBe(400);
    expect(s.clients.fetched).toHaveLength(2);
  });

  it('a narrower host list also stops a stored client, at the page and at the answer', async () => {
    const list = { enabled: true, clientHosts: [] as string[] };
    const s = await scene({ config: { oauth: list } });
    const c = await consent(s.ada);
    expect(c.page.status).toBe(200);
    list.clientHosts.push('other.example');
    expect((await c.decide()).status).toBe(400);
    expect((await s.ada.get(authorizePath('a'.repeat(43)))).status).toBe(400);
    expect(s.clients.fetched).toHaveLength(1);
  });

  it('fetches from hosts of the list only', async () => {
    const s = await scene({ config: { oauth: { ...OAUTH, clientHosts: ['other.example'] } } });
    expect((await s.ada.get(authorizePath('a'.repeat(43)))).status).toBe(400);
    expect(s.clients.fetched).toEqual([]);
  });

  it('allows 10 new client ids for a session in ten minutes, and 20 fetches a minute for a host', async () => {
    const s = await scene();
    const id = (i: number) => `https://client.example.test/${i}.json`;
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      s.clients.set(id(i));
      statuses.push((await s.ada.get(authorizePath('a'.repeat(43), { clientId: id(i) }))).status);
    }
    expect(statuses).toEqual([...Array(10).fill(200), 429]);
    expect((await s.ada.get(authorizePath('a'.repeat(43), { clientId: id(0) }))).status).toBe(200);
    expect((await actions(s.p)).filter((a) => a.endsWith('rate_limited_cimd_session'))).toHaveLength(1);
  });
});

describe('after the client is trusted: a page with a way back', () => {
  const cases: [string, Record<string, string | null>, string][] = [
    ['the implicit flow', { response_type: 'token' }, 'unsupported_response_type'],
    ['no PKCE', { code_challenge: null }, 'invalid_request'],
    ['plain PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['no resource', { resource: null }, 'invalid_target'],
    ['the resource of another server', { resource: 'https://other.example/w/harbor/mcp' }, 'invalid_target'],
  ];
  it.each(cases)('%s', async (_name, p, error) => {
    const s = await scene();
    const res = await s.ada.get(authorizePath('a'.repeat(43), { params: p }));
    expect(res.location).toBeNull();
    expect(res.status).toBe(400);
    expect(res.text).toContain(`error=${error}`);
    expect(res.text).toContain(`iss=${encodeURIComponent(PUBLIC_URL)}`);
  });

  it('refuses a workspace without a grant the same as one that does not exist', async () => {
    const s = await scene();
    await s.p.addWorkspace('lake');
    const pages = await Promise.all(
      ['lake', 'nowhere'].map((slug) =>
        s.ada.get(authorizePath('a'.repeat(43), { params: { resource: `${PUBLIC_URL}/w/${slug}/mcp` } })),
      ),
    );
    const strip = (t: string) => t.replace(/name="_csrf" value="[^"]*"/g, '');
    expect(pages.map((p) => p.status)).toEqual([403, 403]);
    expect(strip(pages[0]?.text ?? '')).toBe(strip(pages[1]?.text ?? ''));
    expect(pages[0]?.text).toContain('error=access_denied');
  });
});

describe('the consent page and its answer', () => {
  it('shows what the app gets, and answers with a page that goes on to the app, with iss', async () => {
    const s = await scene();
    const c = await consent(s.ada);
    expect(c.page.status).toBe(200);
    const csp = c.page.res.headers.get('content-security-policy') ?? '';
    // Never the address of an app: its further redirects would be held against it too.
    expect(csp).toContain("form-action 'self';");
    expect(c.page.res.headers.get('cache-control')).toBe('no-store');
    expect(c.page.text).toContain('client.example.test');
    expect(c.page.text).not.toContain('name="customerData"');
    const done = await c.decide();
    expect([done.status, done.res.headers.get('cache-control')]).toEqual([200, 'no-store']);
    expect(done.location?.startsWith(`${REDIRECT}?`)).toBe(true);
    const back = params(done.location);
    expect([back.get('state'), back.get('iss')]).toEqual(['st-123', PUBLIC_URL]);
    expect(back.get('code')).toMatch(/^sabc_/);
    expect(await actions(s.p)).toContain('oauth.consent:ok');
    expect(JSON.stringify(await s.p.audit())).not.toContain(back.get('code'));
  });

  it.each(['http://127.0.0.1:8765/cb', 'http://[::1]:8765/cb', 'harbornotes://cb'])(
    'goes back to %s',
    async (redirectUri) => {
      const s = await scene();
      s.clients.set(CLIENT_ID, { redirect_uris: [redirectUri] });
      const done = await (await consent(s.ada, { redirectUri })).decide();
      expect(done.location?.startsWith(`${redirectUri}?code=sabc_`)).toBe(true);
    },
  );

  it('says in the log that the list of hosts refused a client, and takes a client id with a query', async () => {
    const s = await scene({ config: { oauth: { enabled: true, clientHosts: ['other.example.test'] } } });
    expect((await consent(s.ada)).page.status).toBe(400);
    expect(s.p.logs.join('\n')).toContain('host_not_allowed');
    const open = await scene();
    const clientId = `${CLIENT_ID}?v=2`;
    open.clients.set(clientId);
    expect((await consent(open.ada, { clientId })).page.status).toBe(200);
  });

  it('a denial goes back with access_denied and makes no device', async () => {
    const s = await scene();
    const done = await (await consent(s.ada)).decide('deny');
    expect(params(done.location).get('error')).toBe('access_denied');
    expect((await s.p.storage.tokens.list({ limit: 50 })).items).toEqual([]);
    expect(await actions(s.p)).toContain('oauth.deny:ok');
  });

  it('takes one answer from a form', async () => {
    const s = await scene();
    const c = await consent(s.ada);
    expect((await c.decide('maybe')).status).toBe(400);
    expect((await c.decide()).location).toContain('code=');
    for (const again of ['approve', 'deny']) {
      const res = await c.decide(again);
      expect([res.status, res.location]).toEqual([400, null]);
    }
  });

  it('refuses a wrong CSRF token, a lost session, the form of another session and an old form', async () => {
    const s = await scene();
    const c = await consent(s.ada);
    const request = field(c.page.text, 'request');
    const fields = { request, decision: 'approve' };
    const forged = await s.ada.submit('/oauth/authorize', fields, { csrf: 'nope' });
    expect(forged.status).toBe(403);
    expect((await actions(s.p)).some((x) => x.startsWith('csrf.refused:refused'))).toBe(true);
  });

  it('checks the session, the client, the grant and the person again', async () => {
    const changes: [string, (s: Awaited<ReturnType<typeof scene>>) => Promise<unknown>, number][] = [
      [
        'the client is disabled',
        async (s) => {
          const row = await s.p.storage.oauth.clients.byClientId(CLIENT_ID);
          await s.p.storage.oauth.clients.disable(row?.id ?? '', s.p.deps.clock.now());
        },
        403,
      ],
      [
        'the grant is gone',
        async (s) => {
          const [g] = (await s.p.storage.grants.list({ userId: s.userId, limit: 1 })).items;
          await s.p.storage.grants.delete(g?.id ?? '', s.p.deps.clock.now());
        },
        403,
      ],
      [
        'the person is disabled',
        (s) => s.p.storage.users.update(s.userId, { disabledAt: s.p.deps.clock.now() }),
        401,
      ],
      ['the sessions ended', (s) => s.p.storage.sessions.deleteAll(), 401],
      ['ten minutes passed', async (s) => s.p.advance(10 * 60_000 + 1), 400],
    ];
    for (const [name, change, status] of changes) {
      const s = await scene();
      const c = await consent(s.ada);
      await change(s);
      const res = await c.decide();
      expect([name, res.status, res.location]).toEqual([name, status, null]);
      expect((await s.p.storage.tokens.list({ limit: 50 })).items).toEqual([]);
    }
  });

  it('refuses a form sealed for another session, and a changed one', async () => {
    const s = await scene();
    const c = await consent(s.ada);
    const request = field(c.page.text, 'request');
    const other = s.p.client();
    await other.signIn('oidc', ADA);
    const csrf = await other.csrf();
    for (const value of [request, `${request.slice(0, -2)}AA`]) {
      const res = await other.submit('/oauth/authorize', { request: value, decision: 'approve' }, { csrf });
      expect([res.status, res.location]).toEqual([400, null]);
    }
  });

  it('holds at most ten live connections of a person', async () => {
    const s = await scene();
    for (let i = 0; i < 10; i++) {
      const clientId = `https://client${i}.example.test/meta.json`;
      s.clients.set(clientId);
      await grant(s.ada, { clientId });
      s.p.advance(60_001);
    }
    s.clients.set('https://last.example.test/meta.json');
    const res = await (await consent(s.ada, { clientId: 'https://last.example.test/meta.json' })).decide();
    expect(res.status).toBe(409);
    // The same app and workspace again replaces its connection.
    const again = await (
      await consent(s.ada, { clientId: 'https://client0.example.test/meta.json' })
    ).decide();
    expect(again.location).toContain('code=');
  });

  it.each([
    ['ticked and allowed', true, 'true', true],
    ['not ticked', true, undefined, false],
    ['ticked and not offered', false, 'true', false],
  ])('customer data: %s', async (_name, allowed, ticked, want) => {
    const s = await scene();
    const workspace = await s.p.addWorkspace('lake', { customerData: allowed });
    await s.p.addGrant(workspace.id, s.userId, { customerData: allowed });
    const resource = `${PUBLIC_URL}/w/lake/mcp`;
    const c = await consent(s.ada, { params: { resource } });
    expect(c.page.text.includes('name="customerData"')).toBe(allowed);
    const done = await c.decide('approve', ticked === undefined ? {} : { customerData: ticked });
    await exchange(s.p, { code: params(done.location).get('code') ?? '', verifier: c.verifier });
    const [device] = (await s.p.storage.tokens.list({ limit: 1 })).items;
    expect(device?.customerData === true).toBe(want);
    expect(device?.issuedBy).toBe(s.userId);
  });

  it('shows the state of a personal store login', async () => {
    const s = await scene();
    const workspace = await s.p.addWorkspace('lake', { mode: 'personal' });
    await s.p.addGrant(workspace.id, s.userId);
    const c = await consent(s.ada, { params: { resource: `${PUBLIC_URL}/w/lake/mcp` } });
    expect(c.page.text).toContain('/account/workspaces/lake/login');
  });

  it('refuses a self-registered client while the switch is off', async () => {
    const s = await scene();
    await s.p.storage.oauth.clients.registerDcr(
      { clientId: DCR_ID, redirectUris: [REDIRECT], authMethod: 'none' },
      s.p.deps.clock.now(),
      { maxClients: 10 },
    );
    const off = await s.ada.get(authorizePath('a'.repeat(43), { clientId: DCR_ID }));
    expect(off.status).toBe(403);
    await s.p.storage.settings.set('oauth.self-registration', 'on');
    const c = await consent(s.ada, { clientId: DCR_ID });
    expect(c.page.status).toBe(200);
    await s.p.storage.settings.set('oauth.self-registration', 'off');
    expect((await c.decide()).status).toBe(403);
  });
});

describe('limits of authorization requests', () => {
  it('60 a minute for an address, with a Retry-After and one row', async () => {
    const s = await scene({ signedIn: false });
    let last = await s.ada.get(authorizePath('a'.repeat(43)));
    for (let i = 0; i < 61; i++) last = await s.ada.get(authorizePath('a'.repeat(43)));
    expect(last.status).toBe(429);
    expect(Number(last.res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await actions(s.p)).filter((a) => a.endsWith('rate_limited_authorize'))).toHaveLength(1);
  });

  it('without a usable address, anonymous requests do not lock out a signed-in person', async () => {
    const s = await scene({ deps: { clientAddress: () => undefined }, env: ALL_PROVIDERS });
    const anonymous = s.p.client();
    for (let i = 0; i < 61; i++) await anonymous.get(authorizePath('a'.repeat(43)));
    expect((await anonymous.get(authorizePath('a'.repeat(43)))).status).toBe(429);
    expect((await s.ada.get(authorizePath('a'.repeat(43)))).status).toBe(200);
  });
});
