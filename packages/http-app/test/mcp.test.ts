// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import { call, listTools, type TestApp, testApp } from './helpers.ts';

let t: TestApp;
afterEach(() => t.close());

const names = async (client: Awaited<ReturnType<TestApp['connect']>>) =>
  (await client.listTools()).tools.map((x) => x.name).sort();

type Result = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: unknown };

describe('the MCP endpoint', () => {
  it('serves the tools of the grant to the SDK client and audits a call', async () => {
    t = await testApp();
    const p = await t.person();
    const client = await t.connect('harbor', p.token);
    expect(await names(client)).toContain('search_orders');
    const got = (await client.callTool({
      name: 'search_orders',
      arguments: { limit: 2 },
    })) as Result;
    expect(got.isError, got.content[0]?.text).not.toBe(true);
    const rows = await t.audit();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'tool',
      action: 'search_orders',
      outcome: 'ok',
      userId: p.userId,
      tokenId: p.tokenId,
      workspaceId: p.workspace.id,
      argNames: ['limit'],
    });
    expect(rows[0]?.upstreamRequests).toBeGreaterThan(0);
    expect(rows[0]?.extensionId).toBeUndefined();
  });

  it('answers a message of its own without a handshake', async () => {
    t = await testApp();
    const p = await t.person();
    const res = await t.post('harbor', p.token, call('whoami'));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('harbor');
    expect(text).toContain('search_orders');
    expect(text).not.toContain('token-secret-of-the-test');
    expect((await t.post('harbor', p.token, listTools)).status).toBe(200);
  });

  it('does not register what is off, and audits a call to it by name only', async () => {
    t = await testApp();
    const p = await t.person('harbor', { packs: ['catalog'] });
    const client = await t.connect('harbor', p.token);
    const listed = await names(client);
    expect(listed).toContain('search_products');
    expect(listed).not.toContain('search_orders');
    await client.callTool({ name: 'search_orders', arguments: {} }).catch(() => undefined);
    await client.callTool({ name: 'Not a tool; secret text', arguments: {} }).catch(() => undefined);
    const rows = await t.audit();
    expect(rows.map((r) => [r.action, r.outcome, r.errorCode])).toEqual([
      ['(unknown)', 'refused', 'SAB_NOT_SUPPORTED'],
      ['search_orders', 'refused', 'SAB_NOT_SUPPORTED'],
    ]);
    expect(t.requests.filter((r) => r.path === '/rest/V1/orders')).toHaveLength(0);
  });

  it('serves the pinned version of an extension, with its id and digest in the audit', async () => {
    t = await testApp({
      handler: (r) => (r.path === '/rest/V1/acme/tags' ? [200, [{ id: 'blue' }]] : undefined),
    });
    const workspace = await t.addWorkspace('harbor');
    const other = await t.addWorkspace('lake');
    const digest = await t.addExtension(CLAIMS);
    await t.enableExtension(workspace.id, digest);
    const p = await t.person(workspace, { extensions: ['acme-warranty'] });
    const q = await t.person(other);
    const client = await t.connect('harbor', p.token);
    expect(await names(client)).toContain('acme_warranty_list_tags');
    const got = (await client.callTool({ name: 'acme_warranty_list_tags', arguments: {} })) as Result;
    expect(got.isError, got.content[0]?.text).not.toBe(true);
    expect((await t.audit())[0]).toMatchObject({
      action: 'acme_warranty_list_tags',
      extensionId: 'acme-warranty',
      extensionVersion: '1.0.0',
      extensionDigest: digest,
    });
    // The other workspace learns nothing of it.
    const theirs = await t.connect('lake', q.token);
    expect((await names(theirs)).join()).not.toContain('acme');
    const who = (await theirs.callTool({ name: 'whoami', arguments: {} })) as Result;
    expect(JSON.stringify(who)).not.toContain('acme');
  });

  it('leaves out an extension whose text does not match the digest, and says which', async () => {
    t = await testApp();
    const workspace = await t.addWorkspace('harbor');
    const digest = await t.addExtension(CLAIMS);
    await t.enableExtension(workspace.id, digest);
    const p = await t.person(workspace, { extensions: ['acme-warranty'] });
    const { byDigests } = t.storage.extensions;
    Object.assign(t.storage.extensions, {
      byDigests: async (digests: string[]) =>
        (await byDigests(digests)).map((r) => ({
          ...r,
          manifest: r.manifest.replace('Search claims', 'Changed'),
        })),
    });
    const listed = await names(await t.connect('harbor', p.token));
    expect(listed).toContain('search_orders');
    expect(listed.join()).not.toContain('acme');
    expect(t.logs.join()).toContain('"extension":"acme-warranty"');
  });

  it('refuses a batch and a body that is not JSON', async () => {
    t = await testApp();
    const p = await t.person();
    const batch = await t.post('harbor', p.token, [call('whoami')]);
    expect(batch.status).toBe(400);
    expect(await batch.json()).toMatchObject({ error: { code: 'SAB_INPUT_INVALID' } });
    for (const body of ['{', "{'a':1}", '']) {
      const res = await t.post('harbor', p.token, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: -32700 } });
    }
    expect(await t.audit()).toEqual([]);
  });

  it('looks at the store in the background and remembers what it saw', async () => {
    t = await testApp();
    const p = await t.person();
    await t.post('harbor', p.token, listTools);
    const { workspace } = p;
    const stored = () => t.storage.profiles.get(workspace.id, workspace.credentialId as string, 1);
    await expect.poll(stored).toBeDefined();
    const res = await t.post('harbor', p.token, call('whoami', { refresh: true }));
    expect(res.status).toBe(200);
  });

  it('does not fail a request when the store cannot be looked at', async () => {
    t = await testApp({ handler: () => [500, { message: 'broken' }] });
    const p = await t.person();
    expect((await t.post('harbor', p.token, listTools)).status).toBe(200);
  });

  it('records a call that the time limit cut off', async () => {
    let release: () => void = () => undefined;
    t = await testApp({ config: { requestTimeoutMs: 200 } });
    const inner = t.deps.fetch;
    Object.assign(t.deps, {
      fetch: async (url: string, init: RequestInit) => {
        if (!url.includes('/V1/orders')) return inner(url, init);
        return new Promise<Response>((_resolve, reject) => {
          release = () => reject(new Error('gone'));
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      },
    });
    const { createApp } = await import('../src/index.ts');
    const app = createApp(t.deps);
    const p = await t.person();
    const res = await app.request('https://bridge.example.com/w/harbor/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${p.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(call('search_orders')),
    });
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ error: { code: 'SAB_REQUEST_TIMEOUT' } });
    await expect.poll(async () => (await t.audit()).map((r) => r.action)).toEqual(['search_orders']);
    release();
  });
});
