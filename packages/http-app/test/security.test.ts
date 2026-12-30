// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest';
import { clientBucket, failureBucket } from '../src/index.ts';
import { call, listTools, PUBLIC_URL, type TestApp, testApp } from './helpers.ts';

let t: TestApp;
afterEach(() => t.close());

const expectHeaders = (res: Response) => {
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('x-frame-options')).toBe('DENY');
  expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('strict-transport-security')).toContain('max-age=');
  expect(res.headers.get('server')).toBeNull();
};

describe('headers and names', () => {
  it('sends the security headers on every answer, errors included', async () => {
    t = await testApp();
    const p = await t.person();
    for (const res of [
      await t.app.request(`${PUBLIC_URL}/healthz`),
      await t.app.request(`${PUBLIC_URL}/nothing`),
      await t.app.request('https://evil.example.com/w/harbor/mcp'),
      await t.post('harbor', undefined, listTools),
      await t.post('harbor', p.token, listTools),
      await t.post('harbor', p.token, '{'),
    ])
      expectHeaders(res);
  });

  it('sends no HSTS when the public address is plain http', async () => {
    t = await testApp({ config: { publicUrl: 'http://bridge.example.com' } });
    const res = await t.app.request('http://bridge.example.com/healthz');
    expect(res.headers.get('strict-transport-security')).toBeNull();
  });

  it('serves only /healthz, the MCP route and the admin path', async () => {
    t = await testApp();
    const health = await t.app.request(`${PUBLIC_URL}/healthz`);
    expect(await health.text()).toBe('ok');
    for (const path of ['/', '/w/harbor', '/admin', '/metrics'])
      expect((await t.app.request(`${PUBLIC_URL}${path}`)).status, path).toBe(404);
    expect((await t.app.request(`${PUBLIC_URL}/admin/api/v1/users`)).status).toBe(401);
  });

  it('refuses another Host and another Origin, except on /healthz, without writing them down', async () => {
    t = await testApp();
    const p = await t.person();
    const host = await t.post('harbor', p.token, listTools, { headers: { host: 'other.example.com' } });
    expect(host.status).toBe(421);
    expect(await host.json()).toMatchObject({ error: { code: 'SAB_HOST_REFUSED' } });
    const origin = await t.post('harbor', p.token, listTools, {
      headers: { origin: 'https://other.example.com' },
    });
    expect(origin.status).toBe(403);
    expect(await origin.json()).toMatchObject({ error: { code: 'SAB_ORIGIN_REFUSED' } });
    const spelled = await t.post('harbor', p.token, listTools, {
      headers: { host: 'bridge.example.com:443', origin: PUBLIC_URL },
    });
    expect(spelled.status).toBe(200);
    const health = await t.app.request('http://10.0.0.1/healthz');
    expect(health.status).toBe(200);
    expect(t.logs.join()).not.toContain('other.example.com');
  });

  it('refuses plain http that a trusted proxy reports, before the token is read', async () => {
    t = await testApp({ deps: { reportsPlainHttp: () => true } });
    const p = await t.person();
    const res = await t.post('harbor', p.token, listTools);
    expect(res.status).toBe(421);
    expectHeaders(res);
    expect(t.requests).toEqual([]);
    expect((await t.app.request(`${PUBLIC_URL}/healthz`)).status).toBe(200);
  });
});

describe('caps', () => {
  it('refuses a body over the cap', async () => {
    t = await testApp({ config: { maxRequestBytes: 200 } });
    const p = await t.person();
    const res = await t.post('harbor', p.token, call('whoami', { connection: 'x'.repeat(300) }));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: 'SAB_PAYLOAD_TOO_LARGE' } });
    expectHeaders(res);
  });

  it('refuses an answer over the cap and sends none of it', async () => {
    t = await testApp();
    const app = await testApp({ config: { limits: { ...t.deps.config.limits, maxResponseBytes: 300 } } });
    const p = await app.person();
    const res = await app.post('harbor', p.token, listTools);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: 'SAB_RESPONSE_TOO_LARGE' } });
    await app.close();
  });
});

describe('address buckets', () => {
  it('keeps IPv4 whole, cuts IPv6 to /64 and ignores what many share', () => {
    expect(clientBucket('203.0.113.7')).toBe('203.0.113.7');
    expect(clientBucket('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(clientBucket('::ffff:203.0.113.7')).toBe('203.0.113.7');
    for (const shared of ['10.0.0.1', '127.0.0.1', '::1', 'fd00::1', 'junk', undefined])
      expect(clientBucket(shared)).toBeUndefined();
    expect(failureBucket('10.0.0.1')).toBe('10.0.0.1');
    for (const shared of ['127.0.0.1', '::1', '0.0.0.0', 'junk', undefined])
      expect(failureBucket(shared)).toBeUndefined();
  });
});
