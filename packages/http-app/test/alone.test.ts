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
  it('holds back nobody at the sign-in once its turn has ended', async () => {
    const shop = shopHandler(shopData());
    let stuck = true;
    let sent = 0;
    let logins = 0;
    t = await testApp({
      config: { concurrency: 3, requestTimeoutMs: 60_000 },
      deps: {
        awaitsAcrossRequests: false,
        gate: { pollMs: 20, maxWaitMs: 100 },
        fetch: async (url, init) => {
          sent++;
          if (url.endsWith('/token')) logins++;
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
    // Nobody knows whether the store has counted that password, so it is not sent beside it.
    const early = await t.post('harbor', p.token, call('search_products'));
    expect(await early.text()).toContain('SAB_RATE_LIMITED');
    expect(logins).toBe(1);
    t.advance(6 * 60_000);
    const res = await t.post('harbor', p.token, call('search_products'));
    expect(await res.text()).toContain('MUG-1');
  });

  it('holds back nobody in a queue once its slots have ended', async () => {
    const shop = shopHandler(shopData());
    let stuck = true;
    let sent = 0;
    t = await testApp({
      deps: {
        awaitsAcrossRequests: false,
        fetch: async (url, init) => {
          sent++;
          if (stuck) return never;
          const u = new URL(url);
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
    const p = await t.person();
    // As many as one person may have in flight.
    for (let i = 0; i < 2; i++) void t.post('harbor', p.token, call('search_products'));
    await expect.poll(() => sent).toBeGreaterThanOrEqual(2);
    stuck = false;
    t.advance(6 * 60_000);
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

it('a wrong password is sent once, however many requests arrive together', async () => {
  let logins = 0;
  t = await testApp({
    config: { concurrency: 8 },
    deps: {
      awaitsAcrossRequests: false,
      gate: { pollMs: 20 },
      fetch: async (url) => {
        if (url.endsWith('/token')) logins++;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return new Response('{"message":"no"}', { status: 401 });
      },
    },
  });
  const storeId = await t.addStore();
  const credentialId = await t.addCredential(storeId, { kind: 'admin', password: 'wrong' }, 'jane');
  const workspace = await t.addWorkspace('harbor', { storeId, credentialId });
  const people = [await t.person(workspace), await t.person(workspace), await t.person(workspace)];
  const answers = await Promise.all(
    Array.from({ length: 12 }, async (_, i) =>
      (await t.post('harbor', people[i % 3]?.token, call('search_products'))).text(),
    ),
  );
  for (const text of answers) expect(text).toMatch(/SAB_UPSTREAM_AUTH|SAB_RATE_LIMITED/);
  expect(logins).toBe(1);
});

it('a test by the owner sends a refused password once more, and lifts the refusal when it works', async () => {
  let locked = true;
  let logins = 0;
  t = await testApp({
    handler: (r) => {
      if (!r.path.endsWith('/token')) return undefined;
      logins++;
      return locked ? [401, { message: 'no' }] : [200, 'token-of-the-admin'];
    },
  });
  const storeId = await t.addStore();
  const credentialId = await t.addCredential(storeId, { kind: 'admin', password: 'right' }, 'jane');
  const p = await t.person(await t.addWorkspace('harbor', { storeId, credentialId }));
  const owner = await t.addToken(await t.addUser('Olga', 'owner'), undefined, 'admin');
  const search = async () => (await t.post('harbor', p.token, call('search_products'))).text();
  const test = async () =>
    (
      await t.app.request(`https://bridge.example.com/admin/api/v1/credentials/${credentialId}/test`, {
        method: 'POST',
        headers: { authorization: `Bearer ${owner.token}` },
      })
    ).text();
  expect(await search()).toContain('SAB_UPSTREAM_AUTH');
  expect(await test()).toContain('"failed"');
  expect(await search()).toContain('SAB_UPSTREAM_AUTH');
  expect(logins).toBe(2);
  locked = false;
  expect(await search()).toContain('SAB_UPSTREAM_AUTH');
  expect(logins).toBe(2);
  expect(await test()).toContain('"ok"');
  expect(await search()).toContain('MUG-1');
});

it('requests of one call wait for each other, and not at the shared limit', async () => {
  const shop = shopHandler(shopData());
  let now = 0;
  let most = 0;
  t = await testApp({
    deps: {
      awaitsAcrossRequests: false,
      gate: { pollMs: 20, maxWaitMs: 60, maxRefusals: 1 },
      fetch: async (url, init) => {
        most = Math.max(most, ++now);
        // Longer than anybody may wait for a slot.
        await new Promise((resolve) => setTimeout(resolve, 100));
        now--;
        const u = new URL(url);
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
    config: { look: { besideCalls: false } },
  });
  const p = await t.person();
  for (const tool of ['get_stock', 'diagnose_product'])
    expect(await (await t.post('harbor', p.token, call(tool, { sku: 'MUG-1' }))).text()).not.toContain(
      'SAB_RATE_LIMITED',
    );
  // Side by side, as many as one person may have.
  expect(most).toBe(2);
});
