// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import { listTools, type TestApp, testApp } from './helpers.ts';

let t: TestApp;
afterEach(() => t.close());

type Result = { isError?: boolean; content: Array<{ text: string }> };

async function customerData(workspace: boolean, grant: boolean): Promise<string> {
  t = await testApp();
  const w = await t.addWorkspace('harbor', { customerData: workspace });
  const p = await t.person(w, { customerData: grant });
  const client = await t.connect('harbor', p.token);
  const got = (await client.callTool({
    name: 'get_order',
    arguments: { order_number: '000000001' },
  })) as Result;
  expect(got.isError, got.content[0]?.text).not.toBe(true);
  return got.content[0]?.text ?? '';
}

describe('customer data', () => {
  it.each([
    [false, false],
    [true, false],
    [false, true],
  ])('is hidden with workspace %s and grant %s', async (workspace, grant) => {
    expect(await customerData(workspace, grant)).not.toContain('ada@example.com');
  });

  it('is shown when both allow it', async () => {
    expect(await customerData(true, true)).toContain('ada@example.com');
  });
});

describe('packs', () => {
  it('offers what workspace and grant both have, and core always', async () => {
    t = await testApp();
    const w = await t.addWorkspace('harbor', { packs: ['catalog', 'orders'] });
    const p = await t.person(w, { packs: ['orders', 'stock'] });
    const listed = (await (await t.connect('harbor', p.token)).listTools()).tools.map((x) => x.name);
    expect(listed).toContain('whoami');
    expect(listed).toContain('search_orders');
    expect(listed).not.toContain('search_products');
    expect(listed).not.toContain('get_stock');
  });

  it('does not offer a tool that cannot keep to a store limit', async () => {
    t = await testApp();
    const w = await t.addWorkspace('harbor');
    await t.enableExtension(w.id, await t.addExtension(CLAIMS));
    const storeLimit = { websites: ['base'], storeViews: [] };
    const listed = async (grant: Parameters<TestApp['person']>[1]) => {
      const p = await t.person(w, { extensions: ['acme-warranty'], ...grant });
      return (await (await t.connect('harbor', p.token)).listTools()).tools.map((x) => x.name);
    };
    expect(await listed({})).toContain('acme_warranty_list_jobs');
    const limited = await listed({ storeLimit });
    expect(limited).not.toContain('acme_warranty_list_jobs');
    expect(limited).toContain('acme_warranty_search_claims');
  });
});

describe('a workspace that cannot be served', () => {
  it('answers 503 for an address outside the policy, and sends nothing', async () => {
    t = await testApp({ config: { allowedDomains: ['allowed.example.com'] } });
    const p = await t.person();
    const res = await t.post('harbor', p.token, listTools);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'SAB_WORKSPACE_UNAVAILABLE' } });
    expect(t.requests).toEqual([]);
  });

  it('answers 503 for a secret that does not open', async () => {
    t = await testApp();
    const p = await t.person();
    const access = t.storage.access;
    Object.assign(t.storage, {
      access: async (...args: Parameters<typeof access>) => {
        const row = await access(...args);
        return (
          row && {
            ...row,
            credential: { ...row.credential, id: 'crd_moved' },
            workspace: { ...row.workspace, credentialId: 'crd_moved' },
          }
        );
      },
    });
    const res = await t.post('harbor', p.token, listTools);
    expect(res.status).toBe(503);
    expect(t.logs.join()).not.toContain('-of-the-test');
  });
});
