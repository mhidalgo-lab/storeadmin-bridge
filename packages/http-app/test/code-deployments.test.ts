// SPDX-License-Identifier: Apache-2.0
// What one deployment of code extensions does to what another one, a manifest or the panel has (ADR-0024).
import { type CodeExtension, parseExtension } from '@storeadmin-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { recordCodeExtensions } from '../src/index.ts';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { codeExtension, deployment, SET, TAGS, tagStore } from './code-harness.ts';
import { call, listTools, type Person } from './helpers.ts';
import { ALL_PROVIDERS, type Panel, panelApp } from './panel-harness.ts';
import { writeToken } from './writes-harness.ts';

let t: AdminApp;
afterEach(() => t.close());

/** Its tool is served under the name of the reading tool of the code extension. */
const TAKES_THE_NAME = `apiVersion: storeadmin-bridge/v1
id: acme
version: 1.0.0
title: Acme (unofficial)
operations:
  tags: { rest: 'GET /V1/acme/tags', search: {} }
tools:
  tags_list_tags:
    title: Taken name
    description: A manifest tool that has the very same served name.
    operation: tags
    fields: [id]
    storeScope: global
`;

async function setup() {
  const one = await codeExtension();
  t = await adminApp({
    handler: tagStore,
    deps: { codeExtensions: [one] },
    config: { writes: { experimental: false } },
    identity: ALL_PROVIDERS,
  });
  await recordCodeExtensions(t.storage, [one], 1);
  const workspace = await t.addWorkspace('harbor', { writes: true, writeApproval: 'panel' });
  const p = await t.person(workspace, { writes: true });
  const path = `/workspaces/${workspace.id}/extensions`;
  const res = await t.api(t.admin, 'PUT', `${path}/acme-tags`, { digest: one.digest, expect: null });
  expect(res.status, res.text).toBe(200);
  await t.api(t.admin, 'PATCH', `/grants/${p.grant.id}`, { extensions: ['acme-tags'] });
  return { one, p, path, workspace };
}

/** The admin API of another deployment on the same database. */
function redeployed(next: readonly CodeExtension[], over: { deploymentUnknown?: boolean } = {}) {
  const other = deployment({ ...t, deps: { ...t.deps, ...over } }, next);
  return async (method: string, path: string, body?: unknown, token = t.owner.token) => {
    const res = await other.app.request(`https://bridge.example.com/admin/api/v1${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    return { status: res.status, body: text === '' ? undefined : JSON.parse(text), text };
  };
}

const whoami = async (p: Person): Promise<string> => (await t.post('harbor', p.token, call('whoami'))).text();

describe('the names of a code extension that is paused or not deployed', () => {
  it('are not given to a manifest', async () => {
    const s = await setup();
    const without = redeployed([]);
    const manifest = (await parseExtension(TAKES_THE_NAME)).extension;
    const installed = await without('POST', '/extensions', { manifest: TAKES_THE_NAME });
    expect(installed.status, installed.text).toBe(201);
    const enabled = await without('PUT', `${s.path}/acme`, { digest: manifest?.digest, expect: null });
    expect(enabled.status, enabled.text).toBe(409);
    expect(enabled.body.error.message).toContain('names');
  });

  it('stay with the accepted code when both are on all the same, and the other is said to be left out', async () => {
    const s = await setup();
    const manifest = (await parseExtension(TAKES_THE_NAME)).extension;
    // By digest the manifest would come first: only the rule gives the names to the code.
    expect((manifest?.digest ?? '') < s.one.digest).toBe(true);
    await t.api(t.owner, 'POST', '/extensions', { manifest: TAKES_THE_NAME });
    // As two changes at once could leave it: past the check of the API.
    await t.storage.workspaceExtensions.set(
      { workspaceId: s.workspace.id, digest: manifest?.digest ?? '', expect: null },
      2,
    );
    await t.api(t.admin, 'PATCH', `/grants/${s.p.grant.id}`, { extensions: ['acme-tags', 'acme'] });
    const listed = await (await t.post('harbor', s.p.token, listTools)).text();
    expect(listed).toContain('List tags');
    expect(listed).not.toContain('Taken name');
    const { items } = (await t.api(t.admin, 'GET', s.path)).body;
    expect(items.find((e: { extensionId: string }) => e.extensionId === 'acme').leftOut).toMatch(
      /same names/,
    );
    expect(items.find((e: { extensionId: string }) => e.extensionId === 'acme-tags').leftOut).toBeUndefined();
    expect(await whoami(s.p)).toContain('no tools of the extension \\"acme\\"');
  });
});

describe('a paused extension', () => {
  it('is named by whoami to who holds it, with the reason', async () => {
    const s = await setup();
    expect(await whoami(s.p)).not.toContain('extensionsLeftOut');
    const two = await codeExtension({ version: '2.0.0', personal: true });
    await recordCodeExtensions(t.storage, [two], 2);
    const app = deployment(t, [two]);
    const answer = await (await app.post('harbor', s.p.token, call('whoami'))).text();
    expect(answer).toContain('no tools of the extension \\"acme-tags\\". Paused');
  });

  it('shows the last version it ran', async () => {
    const s = await setup();
    const renumbered = await codeExtension({ version: '1.5.0' });
    await recordCodeExtensions(t.storage, [renumbered], 2);
    const two = await codeExtension({ version: '2.0.0', personal: true });
    await recordCodeExtensions(t.storage, [two], 3);
    const { items } = (await redeployed([two])('GET', s.path)).body;
    expect(items[0]).toMatchObject({ version: '1.5.0', paused: 'declaration-changed' });
  });

  it('names old and new of what is accepted, in full', async () => {
    const s = await setup();
    const two = await codeExtension({ version: '2.0.0', description: `${'Long words. '.repeat(40)}THE END` });
    await recordCodeExtensions(t.storage, [two], 2);
    const app = redeployed([two]);
    const { body } = await app('GET', `${s.path}/preview?digest=${two.digest}`);
    const changed = body.values.find((v: { what: string }) => v.what === 'description');
    expect(changed.before).toContain('Lists every tag');
    expect(changed.after).toContain('THE END');
    const enabling = (await app('GET', `${s.path}/preview?digest=${two.digest}`)).body.values;
    expect(enabling.length).toBeGreaterThan(0);
    // Of a new one: the requests, and the parameters and body of a write.
    const other = await t.addWorkspace('second', { writes: true });
    const all = (await app('GET', `/workspaces/${other.id}/extensions/preview?digest=${two.digest}`)).body;
    const write = all.values.find((v: { of: string; what: string }) => v.of === SET && v.what === 'request');
    for (const part of ['PUT /V1/things/{id}', '"params"', 'thing.label'])
      expect(write.after).toContain(part);
    expect(all.values.some((v: { of: string }) => v.of === TAGS)).toBe(true);
  });
});

describe('the record of a deployed code extension', () => {
  it('is not removed beside the database', async () => {
    const s = await setup();
    await t.api(t.admin, 'DELETE', `${s.path}/acme-tags`);
    const local = redeployed([], { deploymentUnknown: true });
    const refused = await local('DELETE', `/extensions/${s.one.digest}`);
    expect(refused.status, refused.text).toBe(409);
    expect(await t.storage.extensions.byDigest(s.one.digest)).toBeDefined();
    // And nothing is claimed of what is deployed.
    expect((await local('GET', '/extensions')).body.items[0]).not.toHaveProperty('deployed');
  });

  it('comes back when an instance that does not have it removed it', async () => {
    const s = await setup();
    await t.api(t.admin, 'DELETE', `${s.path}/acme-tags`);
    const older = await redeployed([])('DELETE', `/extensions/${s.one.digest}`);
    expect(older.status, older.text).toBe(204);
    expect(await t.storage.extensions.byDigest(s.one.digest)).toBeUndefined();
    const listed = (await t.api(t.owner, 'GET', '/extensions')).body.items;
    expect(listed).toMatchObject([{ extensionId: 'acme-tags', deployed: true }]);
  });
});

describe('an id that was code', () => {
  it('is refused at the review of a manifest too, also when no record of it is left', async () => {
    const s = await setup();
    await t.api(t.admin, 'DELETE', `${s.path}/acme-tags`);
    const without = redeployed([]);
    expect((await without('DELETE', `/extensions/${s.one.digest}`)).status).toBe(204);
    const manifest = TAKES_THE_NAME.replace('id: acme\n', 'id: acme-tags\n');
    const reviewed = await without('POST', '/extensions/review', { manifest });
    expect(reviewed.status, reviewed.text).toBe(409);
    expect(reviewed.body.error.message).toContain('code extension');
  });
});

describe('the number that a record shows', () => {
  it('is not set back when an older instance restores records on a read', async () => {
    const s = await setup();
    const renumbered = await codeExtension({ version: '1.5.0' });
    await recordCodeExtensions(t.storage, [renumbered], 2);
    const shown = async () => (await t.storage.extensions.byDigest(s.one.digest))?.version;
    // The older instance, with 1.0.0, reads its library.
    expect((await t.api(t.owner, 'GET', '/extensions')).status).toBe(200);
    expect(await shown()).toBe('1.5.0');
  });
});

describe('the tool list beside the database', () => {
  it('counts the code extensions that are on, from what was recorded', async () => {
    const s = await setup();
    const packs = `/workspaces/${s.workspace.id}/catalogue`;
    const server = (await t.api(t.admin, 'GET', packs)).body.characters;
    const local = redeployed([], { deploymentUnknown: true });
    expect((await local('GET', packs)).body.characters).toBe(server);
    // The control: a server without the module offers no tool of it.
    expect((await redeployed([])('GET', packs)).body.characters).toBeLessThan(server);
  });
});

describe('a change of a paused extension', () => {
  let panel: Panel;

  it('is said to be paused on its approval page', async () => {
    const one = await codeExtension();
    const deployed = [one];
    panel = await panelApp({
      handler: tagStore,
      deps: { codeExtensions: deployed },
      config: { writes: { experimental: false } },
    });
    t = panel as unknown as AdminApp;
    await recordCodeExtensions(panel.storage, [one], 1);
    const workspace = await panel.addWorkspace('harbor', { writes: true, writeApproval: 'panel' });
    const member = await panel.session('member');
    const grant = await panel.addGrant(workspace.id, member.user.id, { writes: true });
    await panel.storage.workspaceExtensions.set(
      { workspaceId: workspace.id, digest: one.digest, expect: null },
      2,
    );
    await panel.storage.workspaceExtensions.setWrites({
      workspaceId: workspace.id,
      extensionId: 'acme-tags',
      digest: one.digest,
      writes: true,
    });
    await panel.storage.grants.update(grant.id, { extensions: ['acme-tags'] });
    const token = await writeToken(panel, member.user.id, workspace.id);
    const proposed = await (
      await panel.post('harbor', token.token, call(SET, { id: 7, label: 'new' }))
    ).text();
    const id = /"approvalId":"([0-9a-f]{32})"/.exec(proposed)?.[1];
    expect(id, proposed).toBeDefined();
    const page = () => member.get(`/account/approvals/${id}`);
    expect((await page()).text).toContain('Approve this change');

    deployed[0] = await codeExtension({ version: '2.0.0', personal: true });
    const text = (await page()).text;
    expect(text).toContain('is paused');
    expect(text).not.toContain('switched off on this server');
    expect(text).not.toContain('Approve this change');
  });
});
