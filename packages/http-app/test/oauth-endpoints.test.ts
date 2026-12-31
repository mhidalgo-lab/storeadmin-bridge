// SPDX-License-Identifier: Apache-2.0
// Discovery, CORS, the switch and self-registration (ADR-0020).
import { MAX_DCR_CLIENTS } from '@storeadmin-bridge/auth';
import { describe, expect, it } from 'vitest';
import { safeReturn } from '../src/panel/http.ts';
import { actions, CLIENT_ID, listTools, PUBLIC_URL, REDIRECT, SLUG, scene } from './oauth-harness.ts';

const request = (s: Awaited<ReturnType<typeof scene>>, path: string, init?: RequestInit) =>
  s.p.app.request(`${PUBLIC_URL}${path}`, init);

const on = (s: Awaited<ReturnType<typeof scene>>, value = 'on') =>
  s.p.storage.settings.set('oauth.self-registration', value);

const register = (
  s: Awaited<ReturnType<typeof scene>>,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  request(s, '/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const PATHS = [
  '/.well-known/oauth-authorization-server',
  `/.well-known/oauth-protected-resource/w/${SLUG}/mcp`,
  '/oauth/authorize',
  '/oauth/token',
  '/oauth/revoke',
  '/oauth/register',
];

describe('OAuth switched off', () => {
  it.each([
    ['not enabled', { config: { oauth: { enabled: false, clientHosts: [] } } }],
    ['no settings', { config: { oauth: undefined as never } }],
  ])('%s: none of the addresses exists', async (_name, options) => {
    const s = await scene({ ...options, signedIn: false });
    await on(s);
    for (const path of PATHS)
      for (const method of ['GET', 'POST', 'OPTIONS']) {
        const res = await request(s, path, { method });
        expect([path, method, res.status]).toEqual([path, method, 404]);
        expect(res.headers.get('access-control-allow-origin')).toBeNull();
      }
    const bare = await s.p.post(SLUG, undefined, listTools);
    expect(bare.headers.get('www-authenticate')).toBe('Bearer');
    const foreign = await request(s, '/oauth/token', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    expect(foreign.status).toBe(403);
  });
});

describe('discovery', () => {
  it('describes the server, and names registration only while it is on', async () => {
    const s = await scene({ signedIn: false });
    const get = async () => (await request(s, '/.well-known/oauth-authorization-server')).json();
    const off = (await get()) as Record<string, unknown>;
    expect(off['issuer']).toBe(PUBLIC_URL);
    expect(off['registration_endpoint']).toBeUndefined();
    expect(off['code_challenge_methods_supported']).toEqual(['S256']);
    await on(s);
    expect(((await get()) as Record<string, unknown>)['registration_endpoint']).toBe(
      `${PUBLIC_URL}/oauth/register`,
    );
  });

  it('answers the same for any well-formed workspace name, existing or not', async () => {
    const s = await scene({ signedIn: false });
    for (const slug of [SLUG, 'nobody-home']) {
      const res = await request(s, `/.well-known/oauth-protected-resource/w/${slug}/mcp`);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { resource: string }).resource).toBe(`${PUBLIC_URL}/w/${slug}/mcp`);
    }
    expect((await request(s, '/.well-known/oauth-protected-resource/w/No%20Good/mcp')).status).toBe(404);
  });
});

describe('CORS and the Origin check', () => {
  const origin = { origin: 'https://web-client.example' };

  it('is open without credentials on the paths a client calls, errors included', async () => {
    const s = await scene({ signedIn: false });
    await on(s);
    for (const path of PATHS.filter((p) => p !== '/oauth/authorize')) {
      const pre = await request(s, path, { method: 'OPTIONS', headers: origin });
      expect([path, pre.status]).toEqual([path, 204]);
      expect(pre.headers.get('access-control-allow-origin')).toBe('*');
      expect(pre.headers.get('access-control-allow-credentials')).toBeNull();
    }
    const bad = await request(s, '/oauth/token', { method: 'POST', headers: origin });
    expect(bad.status).toBe(415);
    expect(bad.headers.get('access-control-allow-origin')).toBe('*');
    expect(bad.headers.getSetCookie()).toEqual([]);
    const big = await request(s, '/oauth/token', {
      method: 'POST',
      headers: { ...origin, 'content-length': '9999999' },
    });
    expect([big.status, big.headers.get('access-control-allow-origin')]).toEqual([413, '*']);
  });

  it('keeps the Origin check everywhere else and the Host check everywhere', async () => {
    const s = await scene({ signedIn: false });
    for (const path of ['/oauth/authorize', `/w/${SLUG}/mcp`, '/account']) {
      const res = await request(s, path, { method: 'POST', headers: origin });
      expect([path, res.status]).toEqual([path, 403]);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
    const host = await request(s, '/oauth/token', { method: 'POST', headers: { host: 'evil.example' } });
    expect(host.status).toBe(421);
    const behindProxy = await scene({ signedIn: false, deps: { reportsPlainHttp: () => true } });
    const plain = await request(behindProxy, '/oauth/token', { method: 'POST' });
    expect(plain.status).toBe(421);
  });
});

describe('self-registration', () => {
  it('does not exist while off', async () => {
    const s = await scene({ signedIn: false });
    expect((await register(s, { redirect_uris: [REDIRECT] })).status).toBe(404);
    expect((await request(s, '/oauth/register', { method: 'OPTIONS' })).status).toBe(404);
  });

  it('registers a client, shows a secret once and stores its hash only', async () => {
    const s = await scene({ signedIn: false });
    await on(s);
    const res = await register(s, { redirect_uris: [REDIRECT], client_name: 'Pier Helper' });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, string>;
    expect(body['client_secret']).toMatch(/^sabs_/);
    const row = await s.p.storage.oauth.clients.byClientId(body['client_id'] ?? '');
    expect(row?.secretHash).toBeDefined();
    expect(JSON.stringify(row)).not.toContain(body['client_secret']);
    const open = await register(s, { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' });
    expect(((await open.json()) as Record<string, string>)['client_secret']).toBeUndefined();
    expect(await actions(s.p)).toContain('oauth.register:ok');
    expect(await s.p.seen()).not.toContain('pier-secret');
  });

  it('refuses bad metadata, other bodies and too much', async () => {
    const s = await scene({ signedIn: false });
    await on(s);
    const code = async (r: Promise<Response> | Response) => {
      const res = await r;
      return [res.status, ((await res.json()) as { error: string }).error];
    };
    expect(await code(register(s, { redirect_uris: ['http://far.example/cb'] }))).toEqual([
      400,
      'invalid_redirect_uri',
    ]);
    expect(await code(register(s, '{'))).toEqual([400, 'invalid_client_metadata']);
    expect((await register(s, '{}', { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await register(s, 'x'.repeat(17 * 1024))).status).toBe(413);
  });

  it('allows 10 an hour for an address, with one refusal row', async () => {
    const s = await scene({ signedIn: false });
    await on(s);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await register(s, { redirect_uris: [REDIRECT] })).status);
    expect(statuses.slice(9)).toEqual([201, 429, 429]);
    expect((await actions(s.p)).filter((a) => a.endsWith('rate_limited_register'))).toHaveLength(1);
  });

  it('writes nothing once the registry is full', async () => {
    const s = await scene({ signedIn: false });
    await on(s);
    for (let i = 0; i < MAX_DCR_CLIENTS; i++)
      await s.p.storage.oauth.clients.registerDcr(
        { clientId: `dcr_full${i}`, redirectUris: [REDIRECT], authMethod: 'none' },
        s.p.deps.clock.now(),
        { maxClients: MAX_DCR_CLIENTS },
      );
    const res = await register(s, { redirect_uris: [REDIRECT] });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('3600');
  });
});

describe('the return address', () => {
  it('allows the authorization request up to 2048 characters and nothing else longer', () => {
    const at = (n: number) => `/oauth/authorize?client_id=${encodeURIComponent(CLIENT_ID)}&x=`.padEnd(n, 'a');
    expect(safeReturn(at(2048), '')).toBe(at(2048));
    expect(safeReturn(at(2049), '')).toBe('');
    expect(safeReturn(`/account?x=`.padEnd(600, 'a'), '')).toBe('');
    for (const bad of [
      '/oauth/token?x=1',
      '/oauth/authorize',
      '/oauth/authorize/../token?x=1',
      '/oauth/authorize?/../../auth/sign-out',
    ])
      expect(safeReturn(bad, '')).toBe(bad === '/oauth/authorize?/../../auth/sign-out' ? bad : '');
    expect(safeReturn('//evil.example/oauth/authorize?x=1', '')).toBe('');
  });
});
