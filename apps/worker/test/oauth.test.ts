// SPDX-License-Identifier: Apache-2.0
// OAuth on the Worker as it starts from its own settings (ADR-0020), on D1 under workerd: an app from its first question
// to its end, and what each step costs. The Free plan allows 50 subrequests an invocation.
import { describe, expect, it } from 'vitest';
import {
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  FAKE_ISSUER,
  FakeIdp,
} from '../../../packages/auth/test/harness/fake-idp.ts';
import {
  CLIENT_ID,
  consent,
  exchange,
  FakeClients,
  params,
  refresh,
  revoke,
  wayBack,
} from '../../../packages/http-app/test/oauth-harness.ts';
import { ADA, Client, type Panel } from '../../../packages/http-app/test/panel-harness.ts';
import { D1_COST, SUBREQUESTS } from '../src/plans.ts';
import { PUBLIC_URL, type World, world } from './world.ts';

const HOUR = 3_600_000;
const SETTINGS = {
  SAB_TEST_MODE: 'true',
  SAB_OAUTH: 'true',
  SAB_OIDC_ISSUER: FAKE_ISSUER,
  SAB_OIDC_CLIENT_ID: FAKE_CLIENT_ID,
  SAB_OIDC_CLIENT_SECRET: FAKE_CLIENT_SECRET,
};

async function setUp() {
  let now = Date.now();
  const clients = new FakeClients();
  clients.set(CLIENT_ID);
  const idp = new FakeIdp({ now: () => now });
  const w = await world(SETTINGS, {
    clock: { now: () => now },
    identityFetch: idp.fetch,
    clientMetadataFetch: clients.fetch,
  });
  const { storage } = w.runtime.deps;
  const user = await storage.users.create(
    { name: 'Ada Harbor', email: ADA.email as string, role: 'member' },
    now,
  );
  const workspaceId = (await storage.workspaces.bySlug('harbor'))?.id as string;
  await storage.grants.create(
    { workspaceId, userId: user.id, packs: ['orders'], extensions: [], customerData: false },
    now,
  );
  // The parts of the panel harness that a browser and an app need, over the Worker's own app.
  const over = (on: World): Panel =>
    ({
      base: PUBLIC_URL,
      idp,
      app: {
        request: (url: string, init: RequestInit = {}) => {
          const headers = new Headers(init.headers);
          headers.set('cf-connecting-ip', '192.0.2.1');
          return on.runtime.app.fetch(new Request(url, { ...init, headers }));
        },
      },
    }) as unknown as Panel;
  const p = over(w);
  return { w, p, over, storage, browser: new Client(p, []), later: (ms: number) => (now += ms) };
}

describe('OAuth on the Worker', () => {
  it('connects an app, renews it, and ends it when a refresh token comes back', async () => {
    const { w, p, storage, browser, later } = await setUp();
    expect((await p.app.request(`${PUBLIC_URL}/.well-known/oauth-authorization-server`)).status).toBe(200);
    const bare = await p.app.request(`${PUBLIC_URL}/w/harbor/mcp`, { method: 'POST', body: '{}' });
    expect(bare.status).toBe(401);
    expect(bare.headers.get('www-authenticate')).toContain('resource_metadata=');

    await browser.signIn('oidc', ADA);
    const asked = await consent(browser);
    expect(asked.page.status).toBe(200);
    const code = params((await asked.decide()).location).get('code') as string;
    const first = await exchange(p, { code, verifier: asked.verifier });
    expect(first.status).toBe(200);
    expect(await w.call(first.json.access_token, 'search_orders')).toContain('000000001');

    // Two requests with one refresh token get the same pair, each in its own context.
    const [a, b] = await Promise.all([0, 1].map(() => refresh(p, first.json.refresh_token)));
    expect([a?.status, b?.status]).toEqual([200, 200]);
    expect(b?.json.refresh_token).toBe(a?.json.refresh_token);

    later(HOUR + 1_000);
    expect(await w.call(a?.json.access_token, 'whoami')).toContain('SAB_UNAUTHENTICATED');
    const next = await refresh(p, a?.json.refresh_token);
    expect(await w.call(next.json.access_token, 'whoami')).toContain('harbor');
    expect((await refresh(p, first.json.refresh_token)).json.error).toBe('invalid_grant');
    expect(await w.call(next.json.access_token, 'whoami')).toContain('SAB_UNAUTHENTICATED');
    const actions = (await storage.audit.list({ limit: 100 })).items.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['oauth.consent', 'oauth.code', 'oauth.replay']));
  });

  it('stays within what the Free plan allows, on an isolate that has nothing in memory', async () => {
    const { w, over, browser } = await setUp();
    await browser.signIn('oidc', ADA);
    const cost: Record<string, number> = {};
    /** One step on a new isolate; its start counts. */
    const step = async <T>(name: string, run: (p: Panel, on: World) => Promise<T>): Promise<T> => {
      const fresh = await w.restart();
      fresh.count.reset();
      const result = await run(over(fresh), fresh);
      cost[name] = fresh.started + fresh.count.d1 + fresh.count.store;
      return result;
    };
    const as = (p: Panel): Client => {
      const client = new Client(p, []);
      for (const [k, v] of browser.jar) client.jar.set(k, v);
      return client;
    };
    const asked = await step('page', (p) => consent(as(p)));
    const request = /name="request" value="([^"]*)"/.exec(asked.page.text)?.[1] as string;
    const csrf = /name="_csrf" value="([^"]*)"/.exec(asked.page.text)?.[1] as string;
    const answer = await step('approve', (p) =>
      as(p).submit('/oauth/authorize', { request, decision: 'approve' }, { csrf }),
    );
    const code = params(wayBack(answer).location).get('code') as string;
    const pair = await step('code', (p) => exchange(p, { code, verifier: asked.verifier }));
    expect(pair.status).toBe(200);
    const next = await step('refresh', (p) => refresh(p, pair.json.refresh_token));
    expect(next.status).toBe(200);
    // The first call of all looks at the store, whoever makes it: not what is measured here.
    await w.call(next.json.access_token, 'whoami');
    const called = await step('call', (_p, on) => on.call(next.json.access_token, 'whoami'));
    expect(called).toContain('harbor');
    const ended = await step('revoke', (p) => revoke(p, next.json.refresh_token));
    expect(ended.status).toBe(200);
    // A tool call of an app costs no more than one of a personal token, which the call budget is made from.
    expect(cost['call']).toBeLessThanOrEqual(D1_COST.perStart + D1_COST.perCall);
    // The document of the app is one more request.
    for (const [name, n] of Object.entries(cost)) expect(n + 1, name).toBeLessThan(SUBREQUESTS.free / 2);
  });
});
