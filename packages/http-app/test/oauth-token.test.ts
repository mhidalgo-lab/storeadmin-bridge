// SPDX-License-Identifier: Apache-2.0
// The token and revocation endpoints (ADR-0020).
import { hashToken, newOAuthSecret } from '@storeadmin-bridge/auth';
import { describe, expect, it, vi } from 'vitest';
import {
  actions,
  CLIENT_ID,
  connectApp,
  DCR_ID,
  exchange,
  grant,
  IP,
  PUBLIC_URL,
  post,
  REDIRECT,
  refresh,
  revoke,
  scene,
} from './oauth-harness.ts';

type S = Awaited<ReturnType<typeof scene>>;

/** Whether the address is now refused for failed sign-ins: 10 more wrong tokens would do it. */
const failures = async (s: S, run: () => Promise<unknown>): Promise<boolean> => {
  for (let i = 0; i < 35; i++) await run();
  return (await s.p.services.failures.blocked(IP)) !== undefined;
};

describe('the code', () => {
  it('gives tokens once, and a second use ends the device', async () => {
    const s = await scene();
    const g = await grant(s.ada);
    const first = await exchange(s.p, g);
    expect(first.status).toBe(200);
    expect(first.res.headers.get('cache-control')).toBe('no-store');
    expect(first.json.access_token).toMatch(/^sabo_/);
    expect(first.json.refresh_token).toMatch(/^sabr_/);
    expect([first.json.token_type, first.json.expires_in, first.json.scope]).toEqual([
      'Bearer',
      3600,
      'store:read',
    ]);
    expect((await exchange(s.p, g)).json.error).toBe('invalid_grant');
    expect((await refresh(s.p, first.json.refresh_token)).json.error).toBe('invalid_grant');
    expect(await actions(s.p)).toContain('oauth.replay:refused:code_reuse');
    expect(await s.p.seen()).not.toContain(first.json.access_token);
  });

  it('refuses another verifier, address, resource or client, and an old code', async () => {
    const s = await scene();
    const g = await grant(s.ada);
    const error = async (extra: Record<string, string>) => (await exchange(s.p, g, extra)).json.error;
    expect(await error({ code_verifier: 'a'.repeat(43) })).toBe('invalid_grant');
    expect(await error({ redirect_uri: `${REDIRECT}/other` })).toBe('invalid_grant');
    expect(await error({ resource: `${PUBLIC_URL}/w/lake/mcp` })).toBe('invalid_target');
    expect(await error({ client_id: 'https://client.example.test/nobody.json' })).toBe('invalid_client');
    s.p.advance(5 * 60_000 + 1);
    expect(await error({})).toBe('invalid_grant');
  });

  it('takes a form of at most 8 KiB and no other grant', async () => {
    const s = await scene();
    const json = await s.p.app.request(`${PUBLIC_URL}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(json.status).toBe(415);
    expect((await post(s.p, '/oauth/token', { x: 'a'.repeat(9000) })).status).toBe(413);
    expect(
      (await post(s.p, '/oauth/token', { grant_type: 'password', client_id: CLIENT_ID })).json.error,
    ).toBe('unsupported_grant_type');
  });
});

describe('refresh tokens', () => {
  it('rotate; the one just replaced gets the same pair; later it ends the device', async () => {
    const s = await scene();
    const t = await connectApp(s);
    const [a, b] = await Promise.all([refresh(s.p, t.refresh), refresh(s.p, t.refresh)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.json.refresh_token).toBe(b.json.refresh_token);
    expect(a.json.access_token).toBe(b.json.access_token);
    expect(a.json.refresh_token).not.toBe(t.refresh);
    s.p.advance(31_000);
    expect((await refresh(s.p, t.refresh)).json.error).toBe('invalid_grant');
    expect((await refresh(s.p, a.json.refresh_token)).json.error).toBe('invalid_grant');
    expect(await actions(s.p)).toContain('oauth.replay:refused:refresh_reuse');
    expect((await actions(s.p)).filter((x) => x === 'oauth.refresh:ok')).toHaveLength(1);
  });

  it('leaves at most one refresh row an hour for a device', async () => {
    const s = await scene();
    let token = (await connectApp(s)).refresh;
    for (let i = 0; i < 3; i++) token = (await refresh(s.p, token)).json.refresh_token;
    expect((await actions(s.p)).filter((x) => x === 'oauth.refresh:ok')).toHaveLength(1);
  });

  it('needs the resource of the device when one is named', async () => {
    const s = await scene();
    const t = await connectApp(s);
    expect((await refresh(s.p, t.refresh, { resource: `${PUBLIC_URL}/w/lake/mcp` })).json.error).toBe(
      'invalid_target',
    );
    expect((await refresh(s.p, t.refresh, { resource: `${PUBLIC_URL}/w/harbor/mcp` })).status).toBe(200);
  });

  it('stops with a disabled person', async () => {
    const s = await scene();
    const t = await connectApp(s);
    await s.p.storage.users.update(s.userId, { disabledAt: s.p.deps.clock.now() });
    expect((await refresh(s.p, t.refresh)).json.error).toBe('invalid_grant');
  });
});

describe('client authentication', () => {
  const secret = newOAuthSecret('client_secret');
  const confidential = async (s: S) => {
    await s.p.storage.oauth.clients.registerDcr(
      {
        clientId: DCR_ID,
        redirectUris: [REDIRECT],
        authMethod: 'client_secret_basic',
        secretHash: await hashToken(secret),
      },
      s.p.deps.clock.now(),
      { maxClients: 10 },
    );
    await s.p.storage.settings.set('oauth.self-registration', 'on');
    return grant(s.ada, { clientId: DCR_ID });
  };
  const basic = (value: string) => ({ authorization: `Basic ${btoa(`${DCR_ID}:${value}`)}` });
  const fields = (g: { code: string; verifier: string }) => ({
    grant_type: 'authorization_code',
    code: g.code,
    redirect_uri: REDIRECT,
    code_verifier: g.verifier,
  });

  it('takes the secret by its registered method only, and keeps working with registration off', async () => {
    const s = await scene();
    const g = await confidential(s);
    const wrong = await post(s.p, '/oauth/token', fields(g), basic('not-it'));
    expect(wrong.status).toBe(401);
    expect(wrong.res.headers.get('www-authenticate')).toBe('Basic realm="oauth"');
    const none = await post(s.p, '/oauth/token', { ...fields(g), client_id: DCR_ID });
    expect(none.json.error).toBe('invalid_client');
    await s.p.storage.settings.set('oauth.self-registration', 'off');
    expect((await post(s.p, '/oauth/token', fields(g), basic(secret))).status).toBe(200);
  });

  it('counts a wrong secret, and not the right one of a disabled client with its own token', async () => {
    const s = await scene();
    const g = await confidential(s);
    const t = await post(s.p, '/oauth/token', fields(g), basic(secret));
    const row = await s.p.storage.oauth.clients.byClientId(DCR_ID);
    await s.p.storage.oauth.clients.disable(row?.id ?? '', s.p.deps.clock.now());
    const again = () =>
      post(
        s.p,
        '/oauth/token',
        { grant_type: 'refresh_token', refresh_token: t.json.refresh_token },
        basic(secret),
      );
    expect((await again()).json.error).toBe('invalid_client');
    expect(await failures(s, again)).toBe(false);
    expect(await failures(s, () => post(s.p, '/oauth/token', fields(g), basic('not-it')))).toBe(true);
  });
});

describe('failed sign-ins and limits', () => {
  it('counts an unknown code, then blocks the address with one row', async () => {
    const s = await scene();
    const g = { code: `sabc_${'x'.repeat(43)}`, verifier: 'a'.repeat(43) };
    await grant(s.ada);
    expect(await failures(s, () => exchange(s.p, g))).toBe(true);
    const blocked = await exchange(s.p, g);
    expect(blocked.status).toBe(429);
    expect(blocked.res.headers.get('retry-after')).not.toBeNull();
  });

  it('does not count what it issued itself and no longer works', async () => {
    const s = await scene();
    const g = await grant(s.ada);
    const t = await exchange(s.p, g);
    await revoke(s.p, t.json.refresh_token);
    expect(await failures(s, () => refresh(s.p, t.json.refresh_token))).toBe(false);
    expect(await failures(s, () => exchange(s.p, g))).toBe(false);
  });

  it('never blocks a visitor for what a web page sends, and still answers an app in a browser', async () => {
    const s = await scene();
    const t = await connectApp(s);
    const origin = { origin: 'https://evil.example.test' };
    const bad = {
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: `sabr_${'x'.repeat(43)}`,
    };
    for (const from of [origin, { origin: 'null' }])
      expect(await failures(s, () => post(s.p, '/oauth/token', bad, from))).toBe(false);
    // Nor does it use up what the visitor's own app has.
    for (let i = 0; i < 125; i++) await post(s.p, '/oauth/token', bad, origin);
    expect((await post(s.p, '/oauth/token', bad, origin)).status).toBe(429);
    expect((await refresh(s.p, t.refresh)).status).toBe(200);
    s.p.advance(61_000);
    expect((await exchange(s.p, await grant(s.ada), {}, { origin: 'https://app.example.test' })).status).toBe(
      200,
    );
  });

  it('judges a body that was held back by when it arrived', async () => {
    const s = await scene();
    const t = await connectApp(s);
    const text = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: t.refresh,
    }).toString();
    let finish = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text.slice(0, 10)));
        finish = () => {
          controller.enqueue(new TextEncoder().encode(text.slice(10)));
          controller.close();
        };
      },
    });
    const held = s.p.app.request(`${PUBLIC_URL}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      duplex: 'half',
    } as RequestInit);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await refresh(s.p, t.refresh)).status).toBe(200);
    s.p.advance(31_000);
    finish();
    expect((await held).status).toBe(400);
    expect(await actions(s.p)).toContain('oauth.replay:refused:refresh_reuse');
  });

  it('without an address, does not let one stranger stop everybody who uses an app', async () => {
    const s = await scene({ deps: { clientAddress: () => undefined } });
    const t = await connectApp(s);
    for (let i = 0; i < 61; i++) await revoke(s.p, 'not-ours');
    expect((await revoke(s.p, 'not-ours')).status).toBe(429);
    expect((await refresh(s.p, t.refresh)).status).toBe(200);
  });

  it('a repeated refusal does not use up the rows of another address', async () => {
    const s = await scene({ deps: { failureWrites: { burst: 3, perMinute: 1 } } });
    const from = (ip: string) => post(s.p, '/oauth/token', {}, { 'x-test-ip': ip });
    for (let i = 0; i < 20; i++) await from('203.0.113.50');
    await from('203.0.113.51');
    expect((await actions(s.p)).filter((a) => a.startsWith('oauth.refused'))).toHaveLength(2);
  });

  it.each(['/oauth/token', '/oauth/revoke', '/oauth/authorize'])(
    'somebody without an account cannot use up the writes of the host: %s',
    async (path) => {
      const s = await scene({ deps: { failureWrites: { burst: 5, perMinute: 2 } } });
      const hit = vi.spyOn(s.p.storage.limits, 'hit');
      const row = vi.spyOn(s.p.storage.audit, 'append');
      const send = () =>
        path === '/oauth/authorize'
          ? s.p.app.request(`${PUBLIC_URL}${path}`, { headers: { 'x-test-ip': '203.0.113.60' } })
          : post(s.p, path, { client_id: CLIENT_ID }, { 'x-test-ip': '203.0.113.60' });
      const statuses: number[] = [];
      for (let i = 0; i < 300; i++) statuses.push((await send()).status);
      // The limit still holds in this process, and what it costs is bounded.
      expect(statuses.at(-1)).toBe(429);
      expect(hit.mock.calls.length + row.mock.calls.length).toBeLessThanOrEqual(20);
    },
  );

  it('keeps the limit while the share of writes comes back', async () => {
    const s = await scene({ deps: { failureWrites: { burst: 5, perMinute: 10 } } });
    let allowed = 0;
    for (let i = 0; i < 590; i++) {
      s.p.advance(100);
      if (
        (await post(s.p, '/oauth/token', { client_id: CLIENT_ID }, { 'x-test-ip': '203.0.113.62' }))
          .status !== 429
      )
        allowed += 1;
    }
    expect(allowed).toBeLessThanOrEqual(120);
  });

  it('does not write for a refusal that is known already', async () => {
    const s = await scene();
    const hit = vi.spyOn(s.p.storage.limits, 'hit');
    for (let i = 0; i < 400; i++) await post(s.p, '/oauth/token', {}, { 'x-test-ip': '203.0.113.61' });
    expect(hit.mock.calls.length).toBeLessThanOrEqual(125);
  });

  it('does not count a request that carries no credential', async () => {
    const s = await scene();
    expect(await failures(s, () => post(s.p, '/oauth/token', { grant_type: 'refresh_token' }))).toBe(false);
  });

  it('allows 60 a minute for a client at an address, and 120 for an address', async () => {
    const s = await scene();
    const t = await connectApp(s);
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await revoke(s.p, 'not-ours')).status);
    expect(statuses.at(-1)).toBe(429);
    const elsewhere = await post(
      s.p,
      '/oauth/revoke',
      { client_id: CLIENT_ID, token: t.access },
      { 'x-test-ip': '203.0.113.77' },
    );
    expect(elsewhere.status).toBe(200);
    for (let i = 0; i < 60; i++) await revoke(s.p, 'not-ours');
    expect((await actions(s.p)).filter((a) => a.endsWith('rate_limited_address'))).toHaveLength(1);
  });
});

describe('revocation', () => {
  it('ends the device of the calling client only', async () => {
    const s = await scene();
    const t = await connectApp(s);
    s.clients.set('https://other.example.test/meta.json');
    await grant(s.ada, { clientId: 'https://other.example.test/meta.json' });
    expect((await revoke(s.p, t.refresh, 'https://other.example.test/meta.json')).status).toBe(200);
    expect((await refresh(s.p, t.refresh)).status).toBe(200);
    expect((await revoke(s.p, t.access)).status).toBe(200);
    expect((await refresh(s.p, t.refresh)).status).toBe(400);
    expect(await actions(s.p)).toContain('oauth.revoke:ok');
    expect((await revoke(s.p, t.access, 'https://nobody.example.test/x.json')).status).toBe(400);
  });
});
