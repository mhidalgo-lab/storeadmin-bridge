// SPDX-License-Identifier: Apache-2.0
// Who may widen a grant that shows customer data (ADR-0016).
import { afterEach, expect, it } from 'vitest';
import { PUBLIC_URL, type TestApp, testApp } from './helpers.ts';

let t: TestApp;
afterEach(() => t.close());

const BASE = { websites: ['base'], storeViews: [] };

async function patch(role: 'owner' | 'admin', customerData: boolean, body: object): Promise<number> {
  t = await testApp();
  const p = await t.person('harbor', { customerData, storeLimit: BASE });
  const { token } = await t.addToken(await t.addUser('Grace', role), undefined, 'admin');
  const res = await t.app.request(`${PUBLIC_URL}/admin/api/v1/grants/${p.grant.id}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.status;
}

it.each([
  ['admin', true, { storeLimit: null }, 403],
  ['admin', true, { storeLimit: { websites: ['base', 'second'], storeViews: [] } }, 403],
  ['admin', true, { storeLimit: null, customerData: false }, 200],
  ['admin', false, { storeLimit: null }, 200],
  ['owner', true, { storeLimit: null }, 200],
] as const)('%s, customer data %s, %j: %i', async (role, customerData, body, status) => {
  expect(await patch(role, customerData, body)).toBe(status);
});
