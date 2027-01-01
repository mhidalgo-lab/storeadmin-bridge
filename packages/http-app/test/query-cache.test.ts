// SPDX-License-Identifier: Apache-2.0
// The query cache on the team server (ADR-0025): off by default, shared only by people of one credential, and gone with
// the credential.
import { afterEach, describe, expect, it } from 'vitest';
import { SECRETS, type TestApp, testApp } from './helpers.ts';

let t: TestApp;
afterEach(() => t.close());

type Result = { content: Array<{ text: string }> };
const categories = async (slug: string, token: string): Promise<string> => {
  const client = await t.connect(slug, token);
  const got = (await client.callTool({ name: 'list_categories', arguments: {} })) as Result;
  return got.content[0]?.text ?? '';
};
const asked = () => t.requests.filter((r) => r.path.endsWith('/V1/categories/list')).length;

describe('the query cache of a team server', () => {
  it('is off unless the server switches it on', async () => {
    t = await testApp();
    const p = await t.person();
    await categories('harbor', p.token);
    expect(await categories('harbor', p.token)).not.toContain('kept since');
    expect(asked()).toBe(2);
  });

  it('answers a second person of the same credential, and nobody of another', async () => {
    t = await testApp({ config: { cache: true } });
    const ada = await t.person();
    const bo = await t.person(ada.workspace);
    // The same store and secrets under a credential of its own.
    const other = await t.person(
      await t.addWorkspace('lake', {
        credentialId: await t.addCredential(ada.workspace.storeId, SECRETS),
        storeId: ada.workspace.storeId,
      }),
    );
    await categories('harbor', ada.token);
    expect(await categories('harbor', bo.token)).toContain('kept since');
    expect(asked()).toBe(1);
    expect(await categories('lake', other.token)).not.toContain('kept since');
    expect(asked()).toBe(2);
    expect((await t.audit()).map((r) => r.upstreamRequests).sort()).toEqual([0, 1, 1]);
  });
});
