// SPDX-License-Identifier: Apache-2.0
// An app proposes changes only when the person ticked the box for it (ADR-0020, ADR-0023).
import { describe, expect, it } from 'vitest';
import { connectApp, consent, exchange, grant, scene } from './oauth-harness.ts';

type S = Awaited<ReturnType<typeof scene>>;

async function writing(o: { workspace?: boolean; grant?: boolean; client?: boolean } = {}): Promise<S> {
  const s = await scene({ config: { writes: {} } });
  await s.p.storage.workspaces.update(s.workspace.id, {
    writes: o.workspace ?? true,
    writeApproval: o.client === true ? 'client' : 'panel',
  });
  const [given] = (await s.p.storage.grants.list({ userId: s.userId })).items;
  await s.p.storage.grants.update(given?.id ?? '', { writes: o.grant ?? true });
  return s;
}

const device = async (s: S) =>
  (await s.p.storage.tokens.list({ limit: 50 })).items.find((t) => t.oauthClientId);

describe('consent and changes', () => {
  it('offers an unticked box, and gives the app nothing without it', async () => {
    const s = await writing();
    const { page } = await consent(s.ada);
    expect(page.text).toContain('name="writes"');
    expect(page.text).not.toMatch(/name="writes"[^>]*checked/);
    await connectApp(s);
    expect((await device(s))?.writes).toBeUndefined();
  });

  it('gives it when the box is ticked', async () => {
    const s = await writing();
    const g = await grant(s.ada, { extra: { writes: 'true' } });
    expect((await exchange(s.p, g)).status).toBe(200);
    expect((await device(s))?.writes).toBe(true);
  });

  it('warns where the app itself may ask', async () => {
    const s = await writing({ client: true });
    expect((await consent(s.ada)).page.text).toContain('tick this only for an app you trust');
  });

  it.each([
    ['the workspace', { workspace: false }],
    ['the grant', { grant: false }],
  ])('offers none, and takes none, when %s does not allow changes', async (_level, off) => {
    const s = await writing(off);
    expect((await consent(s.ada)).page.text).not.toContain('name="writes"');
    const g = await grant(s.ada, { extra: { writes: 'true' } });
    await exchange(s.p, g);
    expect((await device(s))?.writes).toBeUndefined();
  });
});
