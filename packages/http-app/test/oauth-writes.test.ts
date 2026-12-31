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

  it('wants a recent sign-in where the box is offered, whoever approves today', async () => {
    for (const o of [{ client: true }, { client: false }, { grant: false }]) {
      const s = await writing(o);
      s.p.advance(15 * 60_000);
      const { page } = await consent(s.ada);
      if (o.grant === false) expect(page.text).toContain('approve');
      else expect(page.location).toContain('/auth/reauth?return=%2Foauth%2Fauthorize');
    }
  });

  it('takes the waiting changes of an app away with its access', async () => {
    const s = await writing();
    await exchange(s.p, await grant(s.ada, { extra: { writes: 'true' } }));
    const app = await device(s);
    const [given] = (await s.p.storage.grants.list({ userId: s.userId })).items;
    await s.p.storage.workspaces.update(s.workspace.id, { packs: ['order-writes'] });
    await s.p.storage.grants.update(given?.id ?? '', { packs: ['order-writes'] });
    const now = s.p.deps.clock.now();
    const { id } = await s.p.storage.pendingWrites.create(
      {
        id: '7'.repeat(32),
        userId: s.userId,
        tokenId: app?.id ?? '',
        workspaceId: s.workspace.id,
        grantId: given?.id ?? '',
        tool: 'add_order_comment',
        pack: 'order-writes',
        experimental: false,
        connection: 'x',
        operation: 'sales.add_comment',
        fingerprint: '7'.repeat(64),
        summary: 'Add a comment',
        changes: [{ label: 'Comment', after: 'Hello' }],
        confirmations: [],
        notes: [],
        targets: [],
        expiresAt: now + 600_000,
      },
      now,
      { maxPending: 5 },
    );
    const { storage } = s.p;
    expect((await storage.pendingWrites.get(id, { userId: s.userId }))?.status).toBe('pending');
    await storage.oauth.clients.disable(app?.oauthClientId ?? '', now + 1);
    expect(await storage.pendingWrites.get(id, { userId: s.userId })).toBeUndefined();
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
