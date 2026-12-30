// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_RATE_LIMITS } from '../src/index.ts';
import { listTools, type TestApp, testApp } from './helpers.ts';

let t: TestApp;
afterEach(() => t.close());

const rates = (over: Partial<typeof DEFAULT_RATE_LIMITS>) => ({
  config: { rateLimits: { ...DEFAULT_RATE_LIMITS, ...over } },
});

describe('limits per device and per person', () => {
  it('refuses over the device limit, names it, and writes one row a minute', async () => {
    t = await testApp(rates({ perDevicePerMinute: 2 }));
    const p = await t.person();
    for (let i = 0; i < 2; i++) expect((await t.post('harbor', p.token, listTools)).status).toBe(200);
    for (let i = 0; i < 3; i++) {
      const res = await t.post('harbor', p.token, listTools);
      expect(res.status).toBe(429);
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(await res.json()).toMatchObject({ error: { code: 'SAB_RATE_LIMITED', limit: 'device' } });
    }
    expect((await t.audit()).map((r) => r.action)).toEqual(['rate.refused']);
  });

  it('counts a person across devices and not the next person', async () => {
    t = await testApp(rates({ perUserPerMinute: 2 }));
    const p = await t.person();
    const q = await t.person(p.workspace);
    const second = await t.addToken(p.userId, p.workspace.id);
    await t.post('harbor', p.token, listTools);
    await t.post('harbor', second.token, listTools);
    const res = await t.post('harbor', second.token, listTools);
    expect(await res.json()).toMatchObject({ error: { limit: 'person' } });
    expect((await t.post('harbor', q.token, listTools)).status).toBe(200);
  });

  it('serves nothing when the limits cannot be checked', async () => {
    t = await testApp();
    const p = await t.person();
    Object.assign(t.storage.limits, { hit: () => Promise.reject(new Error('gone')) });
    const res = await t.post('harbor', p.token, listTools);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'SAB_SERVER_BUSY' } });
    expect(t.requests).toEqual([]);
  });
});
