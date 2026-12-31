// SPDX-License-Identifier: Apache-2.0
// The access token of an app on the MCP endpoint (ADR-0020).
import { newOAuthSecret } from '@storeadmin-bridge/auth';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RATE_LIMITS } from '../src/index.ts';
import { call } from './helpers.ts';
import {
  CLIENT_ID,
  connectApp,
  grant,
  IP,
  listTools,
  PUBLIC_URL,
  refresh,
  revoke,
  SLUG,
  scene,
} from './oauth-harness.ts';

type S = Awaited<ReturnType<typeof scene>>;
const device = async (s: S) => {
  const found = (await s.p.storage.tokens.list({ limit: 50 })).items.find((t) => t.oauthClientId);
  if (found === undefined) throw new Error('no device');
  return found;
};

describe('the access token of an app', () => {
  it('works with a real MCP client and is audited under the device', async () => {
    const s = await scene();
    const t = await connectApp(s);
    const client = await s.p.connect(SLUG, t.access);
    expect((await client.listTools()).tools.map((x) => x.name)).toContain('whoami');
    const got = await client.callTool({ name: 'search_orders', arguments: {} });
    expect(got.isError).not.toBe(true);
    const id = (await device(s)).id;
    expect((await s.p.audit()).some((r) => r.kind === 'tool' && r.tokenId === id)).toBe(true);
  });

  it('opens its own workspace only', async () => {
    const s = await scene();
    const t = await connectApp(s);
    const lake = await s.p.addWorkspace('lake');
    await s.p.addGrant(lake.id, s.userId);
    expect((await s.p.post('lake', t.access, listTools)).status).toBe(401);
  });

  it.each<[string, (s: S) => Promise<unknown>]>([
    ['expiry', async (s) => s.p.advance(3_600_001)],
    ['a revoked device', async (s) => s.p.storage.tokens.revoke((await device(s)).id, s.p.deps.clock.now())],
    ['a disabled person', (s) => s.p.storage.users.update(s.userId, { disabledAt: 1 })],
    [
      'a removed grant',
      async (s) => {
        const [g] = (await s.p.storage.grants.list({ userId: s.userId, limit: 1 })).items;
        await s.p.storage.grants.delete(g?.id ?? '', s.p.deps.clock.now());
      },
    ],
    [
      'a disabled app',
      async (s) => {
        const row = await s.p.storage.oauth.clients.byClientId(CLIENT_ID);
        await s.p.storage.oauth.clients.disable(row?.id ?? '', s.p.deps.clock.now());
      },
    ],
  ])('ends with %s, and a token of ours is no failed sign-in', async (_name, change) => {
    const s = await scene();
    const t = await connectApp(s);
    expect((await s.p.post(SLUG, t.access, listTools)).status).toBe(200);
    await change(s);
    const headers = { 'x-test-ip': IP };
    for (let i = 0; i < 40; i++)
      expect((await s.p.post(SLUG, t.access, listTools, { headers })).status).toBe(401);
    expect(await s.p.services.failures.blocked(IP)).toBeUndefined();
  });

  it('counts an unknown access token as a failed sign-in', async () => {
    const s = await scene();
    let last = 0;
    for (let i = 0; i < 40; i++) last = (await s.p.post(SLUG, newOAuthSecret('access'), listTools)).status;
    expect(last).toBe(429);
  });

  it('never takes a refresh token, a code or a client secret as a bearer token', async () => {
    const s = await scene();
    const t = await connectApp(s);
    const g = await grant(s.ada);
    for (const value of [t.refresh, g.code, newOAuthSecret('client_secret')])
      expect((await s.p.post(SLUG, value, listTools)).status).toBe(401);
  });

  it('is not taken while OAuth is not served', async () => {
    const list = { enabled: true, clientHosts: [] };
    const s = await scene({ config: { oauth: list } });
    const t = await connectApp(s);
    list.enabled = false;
    const { createApp } = await import('../src/index.ts');
    const off = createApp(s.p.deps);
    const res = await off.request(`${PUBLIC_URL}/w/${SLUG}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t.access}`, 'content-type': 'application/json' },
      body: JSON.stringify(listTools),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('keeps one rate limit for the device across its access tokens', async () => {
    const s = await scene({
      config: {
        rateLimits: { ...DEFAULT_RATE_LIMITS, perDevicePerMinute: 2 },
      },
    });
    const t = await connectApp(s);
    const next = await refresh(s.p, t.refresh);
    const statuses = [];
    for (const token of [t.access, next.json.access_token, next.json.access_token])
      statuses.push((await s.p.post(SLUG, token, call('whoami'))).status);
    expect(statuses.at(-1)).toBe(429);
  });

  it('stops after revocation by the app', async () => {
    const s = await scene();
    const t = await connectApp(s);
    await revoke(s.p, t.refresh);
    expect((await s.p.post(SLUG, t.access, listTools)).status).toBe(401);
  });
});

describe('WWW-Authenticate of the MCP endpoint', () => {
  const metadata = `resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/w/${SLUG}/mcp"`;

  it('names where to start, and invalid_token only when a token came', async () => {
    const s = await scene();
    const bare = (await s.p.post(SLUG, undefined, listTools)).headers.get('www-authenticate') ?? '';
    expect(bare).toContain(metadata);
    expect(bare).toContain('scope="store:read"');
    expect(bare).not.toContain('invalid_token');
    const sent = async (token: string) =>
      (await s.p.post(SLUG, token, listTools)).headers.get('www-authenticate');
    const unknown = await sent(newOAuthSecret('access'));
    expect(unknown).toContain('error="invalid_token"');
    const t = await connectApp(s);
    s.p.advance(3_600_001);
    expect(await sent(t.access)).toBe(unknown);
    expect(await sent('nonsense')).toBe(unknown);
  });

  it('names no address for a malformed workspace', async () => {
    const s = await scene();
    const res = await s.p.post('No_Such', undefined, listTools);
    expect(res.headers.get('www-authenticate')).not.toContain('resource_metadata');
  });
});
