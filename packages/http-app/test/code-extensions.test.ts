// SPDX-License-Identifier: Apache-2.0
// Code extensions on a team server (ADR-0024): what is recorded, who may switch one on, and what another deployment
// does to a workspace that accepted a declaration.
import type { CodeExtension } from '@storeadmin-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import { checkCodeExtensions, DeploymentError, recordCodeExtensions } from '../src/index.ts';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { codeExtension, deployment, SET, TAGS, tagStore } from './code-harness.ts';
import { call, listTools, type Person, type TestApp } from './helpers.ts';
import { ALL_PROVIDERS } from './panel-harness.ts';
import { writeClient, writesSent, writeToken } from './writes-harness.ts';

let t: AdminApp;
afterEach(() => t.close());

/** A server that has `first` deployed, and a workspace with a person who allows changes. */
async function setup(first?: CodeExtension) {
  const one = first ?? (await codeExtension());
  t = await adminApp({
    handler: tagStore,
    deps: { codeExtensions: [one] },
    config: { writes: { experimental: false } },
    identity: ALL_PROVIDERS,
  });
  await recordCodeExtensions(t.storage, [one], t.deps.clock.now());
  const workspace = await t.addWorkspace('harbor', { writes: true, writeApproval: 'panel' });
  const p = await t.person(workspace, { writes: true });
  const path = `/workspaces/${workspace.id}/extensions`;
  const on = async (app: AdminApp = t) => (await app.api(app.admin, 'GET', path)).body.items[0];
  const grant = () => t.api(t.admin, 'PATCH', `/grants/${p.grant.id}`, { extensions: ['acme-tags'] });
  const enable = async () => {
    const res = await t.api(t.admin, 'PUT', `${path}/acme-tags`, { digest: one.digest, expect: null });
    expect(res.status, res.text).toBe(200);
    await grant();
  };
  return { one, p, path, on, enable, workspace };
}

/** The admin API of another deployment on the same database. */
function redeployed(next: readonly CodeExtension[]): AdminApp {
  const other = deployment(t, next);
  const api: AdminApp['api'] = async (who, method, path, body) => {
    const token = typeof who === 'string' ? who : who?.token;
    const res = await other.app.request(`https://bridge.example.com/admin/api/v1${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        authorization: `Bearer ${token}`,
      },
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text === '' ? undefined : JSON.parse(text),
      text,
      headers: res.headers,
    };
  };
  return { ...t, ...other, api };
}

const toolsOf = async (app: TestApp, p: Person): Promise<string[]> =>
  ((await (await app.post('harbor', p.token, listTools)).text()).match(/acme_tags_\w+/g) ?? []).sort();

const answerOf = async (app: TestApp, p: Person, name = TAGS): Promise<string> =>
  (await app.post('harbor', p.token, call(name))).text();

describe('what a deployment records', () => {
  it('keeps the declaration and its digest, never code, and shows it with a warning', async () => {
    const s = await setup();
    const [record] = (await t.storage.extensions.list()).items;
    expect(record).toMatchObject({ kind: 'code', extensionId: 'acme-tags', digest: s.one.digest });
    const full = await t.storage.extensions.byDigest(s.one.digest);
    expect(full?.manifest).not.toMatch(/=>|function|async/);
    const shown = (await t.api(t.admin, 'GET', `/extensions/${s.one.digest}`)).body;
    expect(shown).toMatchObject({ kind: 'code', deployed: true, version: '1.0.0' });
    expect(shown.warnings[0]).toMatch(/not contained/);
    expect(shown.tools[0]).toMatchObject({ name: TAGS, fields: ['tags.id'] });
    expect(shown.characters).toBeGreaterThan(100);
    expect((await t.audit()).map((a) => a.action)).toContain('extension.deploy');
  });

  it('refuses an id that is taken, and another declaration under a recorded version', async () => {
    await setup();
    const clash = await codeExtension({
      description: 'Another text for the same version number, for tests.',
    });
    await expect(recordCodeExtensions(t.storage, [clash], 1)).rejects.toThrow(/new version number/);
    const builtIn = await codeExtension({ id: 'catalog' });
    expect(() => checkCodeExtensions([builtIn])).toThrow(DeploymentError);
    const twice = await codeExtension();
    expect(() => checkCodeExtensions([twice, twice])).toThrow(DeploymentError);
    await t.addExtension(CLAIMS);
    const asManifest = await codeExtension({ id: 'acme-warranty' });
    await expect(recordCodeExtensions(t.storage, [asManifest], 1)).rejects.toThrow(/installed manifest/);
  });

  it('lets nobody upload it, take its id with a manifest or remove it while deployed', async () => {
    const s = await setup();
    const manifest = CLAIMS.replace('id: acme-warranty', 'id: acme-tags');
    for (const app of [t, redeployed([])]) {
      for (const path of ['/extensions/review', '/extensions']) {
        const res = await app.api(app.owner, 'POST', path, { manifest });
        expect(res.status, res.text).toBe(409);
        expect(res.text).toContain('code extension');
      }
    }
    // The declaration itself is not something that can be installed.
    const text = (await t.storage.extensions.byDigest(s.one.digest))?.manifest;
    expect((await t.api(t.owner, 'POST', '/extensions', { manifest: text })).status).toBe(422);
    expect((await t.api(t.owner, 'DELETE', `/extensions/${s.one.digest}`)).status).toBe(409);
    const gone = redeployed([]);
    expect((await gone.api(gone.owner, 'DELETE', `/extensions/${s.one.digest}`)).status).toBe(204);
  });
});

describe('a code extension in a workspace', () => {
  it('is off until it is switched on and granted, and then runs', async () => {
    const s = await setup();
    expect(await toolsOf(t, s.p)).toEqual([]);
    await s.enable();
    expect(await toolsOf(t, s.p)).toEqual([TAGS]);
    expect(await answerOf(t, s.p)).toContain('blue');
    expect(await s.on()).toMatchObject({ code: true, version: '1.0.0' });
    expect((await s.on()).paused).toBeUndefined();
    const row = (await t.audit()).find((a) => a.action === TAGS);
    expect(row).toMatchObject({ extensionId: 'acme-tags', extensionDigest: s.one.digest, outcome: 'ok' });
  });

  it('keeps working when a new version declares the same', async () => {
    const s = await setup();
    await s.enable();
    const next = await codeExtension({ version: '1.1.0' });
    await recordCodeExtensions(t.storage, [next], 2);
    const app = redeployed([next]);
    expect(await answerOf(app, s.p)).toContain('blue');
    expect(await s.on(app)).toMatchObject({ version: '1.1.0' });
    expect((await s.on(app)).paused).toBeUndefined();
  });

  it('is paused by another declaration until an admin accepts exactly what was shown', async () => {
    const s = await setup();
    await s.enable();
    await t.api(t.owner, 'PUT', `${s.path}/acme-tags/writes`, { digest: s.one.digest, writes: true });
    const two = await codeExtension({
      version: '2.0.0',
      description: 'Lists each tag of the invented module, said in other words.',
    });
    await recordCodeExtensions(t.storage, [two], 2);
    const app = redeployed([two]);

    expect(await toolsOf(app, s.p)).toEqual([]);
    const refused = await answerOf(app, s.p);
    expect(refused).not.toContain('blue');
    expect(await s.on(app)).toMatchObject({
      paused: 'declaration-changed',
      digest: s.one.digest,
      deployed: { version: '2.0.0', digest: two.digest },
    });
    expect((await s.on(app)).pausedReason).toMatch(/accept/);
    // Side by side during a rollout: the older server goes on with what was accepted, and never with the new one.
    expect(await answerOf(t, s.p)).toContain('blue');
    // Writes cannot be allowed for what is not there.
    const writes = await app.api(app.owner, 'PUT', `${s.path}/acme-tags/writes`, {
      digest: s.one.digest,
      writes: false,
    });
    expect(writes.status).toBe(200);
    expect(
      (await app.api(app.owner, 'PUT', `${s.path}/acme-tags/writes`, { digest: s.one.digest, writes: true }))
        .status,
    ).toBe(409);

    const preview = (await app.api(app.admin, 'GET', `${s.path}/preview?digest=${two.digest}`)).body;
    expect(preview).toMatchObject({ code: true, from: { digest: s.one.digest }, to: { digest: two.digest } });
    expect(preview.tools.changed).toEqual([{ name: TAGS, what: ['description'] }]);
    expect(preview.descriptions[0].text).toContain('said in other words');

    // A third deployment between the look and the click: what was not seen is not accepted.
    const three = await codeExtension({ version: '3.0.0', personal: true });
    await recordCodeExtensions(t.storage, [three], 3);
    const later = redeployed([three]);
    const stale = await later.api(later.admin, 'PUT', `${s.path}/acme-tags`, {
      digest: two.digest,
      expect: s.one.digest,
    });
    expect(stale.status, stale.text).toBe(409);
    expect(await toolsOf(later, s.p)).toEqual([]);

    await t.api(t.owner, 'PUT', `${s.path}/acme-tags/writes`, { digest: s.one.digest, writes: true });
    const accepted = await app.api(app.admin, 'PUT', `${s.path}/acme-tags`, {
      digest: two.digest,
      expect: s.one.digest,
    });
    expect(accepted.body).toMatchObject({ digest: two.digest, writes: false });
    expect(await toolsOf(app, s.p)).toEqual([TAGS]);
    // Now the older server is the one that has not what was accepted.
    expect(await toolsOf(t, s.p)).toEqual([]);
  });

  it('says so when it is not deployed any more, and comes back with the same declaration', async () => {
    const s = await setup();
    await s.enable();
    const app = redeployed([]);
    expect(await toolsOf(app, s.p)).toEqual([]);
    expect(await s.on(app)).toMatchObject({ paused: 'not-deployed' });
    const preview = await app.api(app.admin, 'GET', `${s.path}/preview?digest=${s.one.digest}`);
    expect(preview.status).toBe(409);
    expect(await toolsOf(t, s.p)).toEqual([TAGS]);
  });

  it('does not send a change that was approved before the declaration changed', async () => {
    const s = await setup();
    await s.enable();
    await t.api(t.owner, 'PUT', `${s.path}/acme-tags/writes`, { digest: s.one.digest, writes: true });
    const person = { ...s.p, ...(await writeToken(t, s.p.userId, s.workspace.id)) };
    const propose = async () => {
      const res = await t.post('harbor', person.token, call(SET, { id: 7, label: 'new' }));
      const text = await res.text();
      const id = /"approvalId":"([0-9a-f]{32})"/.exec(text)?.[1];
      expect(id, text).toBeDefined();
      return id as string;
    };
    const approve = async (id: string) => {
      await t.storage.pendingWrites.decide(
        id,
        { userId: person.userId },
        'approve',
        'panel',
        t.deps.clock.now(),
        { grantId: person.grant.id, perGrant: 20, perServer: 200 },
      );
      return id;
    };
    const send = (on: TestApp, id: string) =>
      on
        .post('harbor', person.token, call(SET, { id: 7, label: 'new', approval_id: id }))
        .then((r) => r.text());
    // While it is what was accepted, an approved change goes out.
    await send(t, await approve(await propose()));
    expect(writesSent(t)).toHaveLength(1);

    const id = await approve(await propose());
    const two = await codeExtension({ version: '2.0.0', personal: true });
    await recordCodeExtensions(t.storage, [two], 2);
    const app = redeployed([two]);
    await send(app, id);
    expect(writesSent(t)).toHaveLength(1);
    // Accepted: still not the change of the declaration before, on either server.
    await app.api(app.admin, 'PUT', `${s.path}/acme-tags`, { digest: two.digest, expect: s.one.digest });
    await send(app, id);
    await send(t, id);
    expect(writesSent(t)).toHaveLength(1);
  });

  it('keeps the words of a thrown error out of the answer, the log and the audit', async () => {
    const one = await codeExtension({
      run: () => {
        throw new Error('jane@example.com owes 12');
      },
    });
    const s = await setup(one);
    await s.enable();
    const answer = await answerOf(t, s.p);
    expect(answer).toContain('failed');
    expect(`${answer}\n${await t.seen()}`).not.toContain('jane@example.com');
    expect(t.logs.join()).toContain('extension failed');
  });

  it('keeps tools of scope hidden from a person limited to some stores', async () => {
    const s = await setup();
    await s.enable();
    await t.storage.grants.update(s.p.grant.id, { storeLimit: { websites: ['base'], storeViews: [] } });
    const person = { ...s.p, ...(await writeToken(t, s.p.userId, s.workspace.id)) };
    await t.api(t.owner, 'PUT', `${s.path}/acme-tags/writes`, { digest: s.one.digest, writes: true });
    // The reading tool says it shows nothing of one store; the one that writes is never offered.
    expect(await toolsOf(t, person)).toEqual([TAGS]);
  });

  it('gives a working client the tools of a personal token', async () => {
    const s = await setup();
    await s.enable();
    const client = await writeClient(t, 'harbor', s.p.token);
    expect(await client.tools()).toContain(TAGS);
  });
});
