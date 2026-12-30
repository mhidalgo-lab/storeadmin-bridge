// SPDX-License-Identifier: Apache-2.0
// A host where no request may wait for a promise of another one (ADR-0018). Here the first request never gets its
// answers, as if the platform had cancelled it: the others must not notice.
import { afterEach, describe, expect, it } from 'vitest';
import { shopData, shopHandler } from '../../core/test/harness/shop.ts';
import { call, listTools, type TestApp, testApp } from './helpers.ts';

let t: TestApp;
afterEach(() => t.close());

const never = new Promise<never>(() => undefined);

describe('a request that was cancelled', () => {
  it('holds back nobody at the store, at the sign-in or in a queue', async () => {
    const shop = shopHandler(shopData());
    let stuck = true;
    let sent = 0;
    t = await testApp({
      config: { concurrency: 3, requestTimeoutMs: 60_000 },
      deps: {
        awaitsAcrossRequests: false,
        fetch: async (url, init) => {
          sent++;
          if (stuck) return never;
          const u = new URL(url);
          if (u.pathname.endsWith('/integration/admin/token')) return new Response('"token-of-the-admin"');
          const [status, body] = shop({
            url,
            method: init.method ?? 'GET',
            path: u.pathname,
            query: u.searchParams,
            headers: new Headers(init.headers),
            body: undefined,
          }) ?? [404, {}];
          return new Response(JSON.stringify(body), { status });
        },
      },
    });
    const storeId = await t.addStore();
    const credentialId = await t.addCredential(storeId, { kind: 'admin', password: 'of-the-test' }, 'jane');
    const p = await t.person(await t.addWorkspace('harbor', { storeId, credentialId }));
    void t.post('harbor', p.token, call('search_products'));
    await expect.poll(() => sent).toBeGreaterThan(0);
    stuck = false;
    const res = await t.post('harbor', p.token, call('search_products'));
    expect(await res.text()).toContain('MUG-1');
  });

  it('does not stop the look at the store for ever', async () => {
    let stuck = true;
    let sent = 0;
    t = await testApp({
      deps: {
        awaitsAcrossRequests: false,
        fetch: async (url) => {
          sent++;
          if (stuck) return never;
          return url.endsWith('/rest/V1/modules')
            ? new Response('["Magento_Store"]')
            : new Response('{}', { status: 404 });
        },
      },
    });
    const p = await t.person();
    expect((await t.post('harbor', p.token, listTools)).status).toBe(200);
    await expect.poll(() => sent).toBe(1);
    stuck = false;
    t.advance(11 * 60_000);
    await t.post('harbor', p.token, listTools);
    await expect
      .poll(() => t.storage.profiles.get(p.workspace.id, p.workspace.credentialId, 1))
      .toBeDefined();
  });
});

it('a refused password is not sent again by another process', async () => {
  t = await testApp({ handler: () => [401, { message: 'no' }] });
  const storeId = await t.addStore();
  const credentialId = await t.addCredential(storeId, { kind: 'admin', password: 'wrong' }, 'jane');
  const p = await t.person(await t.addWorkspace('harbor', { storeId, credentialId }));
  const { createApp } = await import('../src/index.ts');
  const logins = () => t.requests.filter((r) => r.path.endsWith('/token')).length;
  for (let process = 0; process < 4; process++) {
    const res = await createApp(t.deps).request('https://bridge.example.com/w/harbor/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${p.token}`,
      },
      body: JSON.stringify(call('search_products')),
    });
    expect(await res.text()).toContain('SAB_UPSTREAM_AUTH');
  }
  expect(logins()).toBe(1);
});
