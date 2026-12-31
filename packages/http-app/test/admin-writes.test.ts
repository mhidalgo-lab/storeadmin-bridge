// SPDX-License-Identifier: Apache-2.0
// Who may give the right to propose changes (ADR-0023): only an owner switches it on, an admin may switch it off, and no
// admin can get it for themself, or act as a person who has it.
import { describe, expect, it } from 'vitest';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { ALL_PROVIDERS, panelApp } from './panel-harness.ts';

async function setup() {
  const t = await adminApp();
  const workspace = await t.addWorkspace('harbor');
  const member = await t.addUser('Mel');
  const grant = await t.addGrant(workspace.id, member);
  return { t, workspace, member, grant };
}

const token = (t: AdminApp, id: string) => t.storage.tokens.get(id);

describe('the switches of a workspace', () => {
  it.each([
    ['writes', true],
    ['writesExperimental', true],
    ['writeApproval', 'client'],
  ])('only an owner switches %s on; an admin switches it off', async (field, on) => {
    const { t, workspace } = await setup();
    const path = `/workspaces/${workspace.id}`;
    const off = field === 'writeApproval' ? 'panel' : false;
    expect((await t.api(t.admin, 'PATCH', path, { [field]: on })).status).toBe(403);
    expect((await t.api(t.owner, 'PATCH', path, { [field]: on })).body[field]).toBe(on);
    // "As it is" from an admin writes nothing, so it cannot undo an owner who just switched it off.
    expect((await t.api(t.admin, 'PATCH', path, { [field]: on, name: 'Renamed' })).status).toBe(200);
    expect((await t.api(t.admin, 'PATCH', path, { [field]: off })).body[field]).toBe(off);
  });

  it('keeps everything off unless it is asked for', async () => {
    const { workspace, grant } = await setup();
    expect(workspace).toMatchObject({ writes: false, writesExperimental: false, writeApproval: 'panel' });
    expect(grant.writes).toBe(false);
  });
});

describe('the grant', () => {
  it('only an owner lets a person propose changes, and an admin may take it away', async () => {
    const { t, grant } = await setup();
    const path = `/grants/${grant.id}`;
    expect((await t.api(t.admin, 'PATCH', path, { writes: true })).status).toBe(403);
    expect((await t.api(t.owner, 'PATCH', path, { writes: true })).body.writes).toBe(true);
    expect((await t.api(t.admin, 'PATCH', path, { storeLimit: { websites: ['base'] } })).status).toBe(403);
    expect((await t.api(t.admin, 'PATCH', path, { writes: false })).body.writes).toBe(false);
  });

  it('gives an admin none for themself or for a new grant', async () => {
    const { t, workspace } = await setup();
    const body = { workspaceId: workspace.id, userId: t.admin.userId, writes: true };
    expect((await t.api(t.admin, 'POST', '/grants', body)).status).toBe(403);
    const own = await t.api(t.admin, 'POST', '/grants', { ...body, writes: false });
    expect(own.status).toBe(201);
    expect((await t.api(t.admin, 'PATCH', `/grants/${own.body.id}`, { writes: true })).status).toBe(403);
  });
});

describe('tokens and sign-in', () => {
  it('never lets a token an admin makes for somebody else propose changes, then or later', async () => {
    const { t, workspace, member, grant } = await setup();
    const body = { userId: member, workspaceId: workspace.id, name: 'copy' };
    const theirs = await t.api(t.admin, 'POST', '/tokens', body);
    expect(theirs.status, theirs.text).toBe(201);
    await t.api(t.owner, 'PATCH', `/workspaces/${workspace.id}`, { writes: true });
    await t.api(t.owner, 'PATCH', `/grants/${grant.id}`, { writes: true });
    const later = await t.api(t.admin, 'POST', '/tokens', body);
    for (const made of [theirs, later]) expect((await token(t, made.body.id))?.writes).toBeUndefined();
    const owners = await t.api(t.owner, 'POST', '/tokens', body);
    expect((await token(t, owners.body.id))?.writes).toBe(true);
  });

  it.each([
    ['is recent', true, 1, true],
    ['is old, and changes are on', true, 15, 'asks'],
    ['is old, and changes are off for now', false, 15, undefined],
  ] as const)('gives a device the right to write when the sign-in %s', async (_what, on, age, expected) => {
    const p = await panelApp({ config: on ? { writes: { experimental: false } } : {} });
    const user = await p.user('ada@example.com', 'member', 'Ada');
    const workspace = await p.addWorkspace('harbor');
    await p.addGrant(workspace.id, user.id);
    const ada = await p.session(user, { authenticatedAt: p.deps.clock.now() - age * 60_000 });
    const page = '/account/workspaces/harbor/tokens';
    const r = await ada.submit(page, { name: 'laptop' }, { csrf: await ada.csrf('/account') });
    const [made] = (await p.storage.tokens.list({ userId: user.id })).items;
    if (expected === 'asks') {
      expect(r.location).toContain('/auth/reauth');
      expect(made).toBeUndefined();
    } else {
      expect(made, r.text.slice(0, 300)).toBeDefined();
      expect(made?.writes).toBe(expected);
    }
  });

  it('lets only an owner unlink the sign-in of a person who may propose changes', async () => {
    const { t, member, grant } = await setup();
    await t.storage.identities.bind(
      { userId: member, provider: 'oidc', subject: 's', email: 'mel@example.com' },
      t.deps.clock.now(),
    );
    await t.api(t.owner, 'PATCH', `/grants/${grant.id}`, { writes: true });
    expect((await t.api(t.admin, 'POST', `/users/${member}/unbind`)).status).toBe(403);
    expect((await t.api(t.owner, 'POST', `/users/${member}/unbind`)).status).toBe(204);
  });
});

describe('the changes of an extension', () => {
  it('only an owner allows them, for the version they read', async () => {
    const { t, workspace } = await setup();
    const digest = await t.addExtension(CLAIMS);
    await t.enableExtension(workspace.id, digest);
    const path = `/workspaces/${workspace.id}/extensions/acme-warranty/writes`;
    const body = { digest, writes: true };
    expect((await t.api(t.admin, 'PUT', path, body)).status).toBe(403);
    expect((await t.api(t.owner, 'PUT', path, { ...body, digest: `sha256:${'0'.repeat(64)}` })).status).toBe(
      409,
    );
    expect((await t.api(t.owner, 'PUT', path, body)).body.writes).toBe(true);
    expect((await t.api(t.admin, 'PUT', path, body)).body.writes).toBe(true);
    expect((await t.api(t.admin, 'PUT', path, { digest, writes: false })).body.writes).toBe(false);
    expect((await t.audit()).filter((r) => r.action === 'extension.writes')).not.toEqual([]);
  });
});

describe('the panel', () => {
  it('lets an owner switch changes on, warns about the client, and an admin save keeps it', async () => {
    const p = await panelApp({ env: ALL_PROVIDERS, config: { writes: {} } });
    const workspace = await p.addWorkspace('harbor');
    const path = `/admin/workspaces/${workspace.id}`;
    const owner = await p.session('owner');
    const before = await owner.get(path);
    expect(before.text).toContain('cannot tell a person from a client that answers by itself');
    const fields = {
      name: 'harbor',
      writesWas: 'off',
      writes: 'true',
      writesExperimentalWas: 'off',
      writeApprovalWas: 'panel',
      writeApproval: 'panel',
    };
    const saved = await owner.submit(path, fields);
    expect(saved.status, saved.text).toBe(303);
    expect(await p.storage.workspaces.get(workspace.id)).toMatchObject({
      writes: true,
      writeApproval: 'panel',
    });
    expect((await owner.get('/admin/workspaces')).text).toContain('can change the store');

    const admin = await p.session('admin');
    await admin.get(path);
    await admin.submit(path, { name: 'harbor', writesWas: 'on', writes: 'true' });
    expect((await p.storage.workspaces.get(workspace.id))?.writes).toBe(true);
    await admin.submit(path, { name: 'harbor', writesWas: 'on' });
    expect((await p.storage.workspaces.get(workspace.id))?.writes).toBe(false);
  });
});
