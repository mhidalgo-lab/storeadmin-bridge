// SPDX-License-Identifier: Apache-2.0
// A configuration moves from one server to another (ADR-0031): what the file holds and never holds, what an import
// changes and refuses, and that a hostile file changes nothing.
import { type CodeExtension, parseCodeExtension } from '@storeadmin-bridge/core';
import type { GrantQuotaSettings } from '@storeadmin-bridge/storage';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import { recordCodeExtensions } from '../src/code.ts';
import { codeExtensions } from '../src/config-transfer/code.ts';
import { exportConfig } from '../src/config-transfer/export.ts';
import { CONFIG_FILE_MAX_BYTES } from '../src/config-transfer/format.ts';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { codeExtension, deployment } from './code-harness.ts';
import { PUBLIC_URL, SECRETS, type TestApp, type TestOptions } from './helpers.ts';

const apps: AdminApp[] = [];
afterEach(async () => {
  for (const t of apps.splice(0)) await t.close();
});
const server = async (options: TestOptions = {}): Promise<AdminApp> => {
  const t = await adminApp(options);
  apps.push(t);
  return t;
};

/** A server with something of everything. */
async function source() {
  const t = await server();
  const storeId = await t.addStore('harbor');
  await t.addStore('quay', 'https://quay.example.com');
  const credentialId = await t.addCredential(storeId);
  const digest = await t.addExtension(CLAIMS);
  const workspace = await t.addWorkspace('harbor', {
    storeId,
    credentialId,
    storeView: 'default',
    storeAdminUrl: 'https://store.example.com/admin_panel',
    packs: ['catalog', 'orders'],
    customerData: true,
    writes: true,
    writeApproval: 'client',
    quotas: { callsPerDay: 100 },
  });
  await t.enableExtension(workspace.id, digest);
  const userId = await t.addUser('Ada');
  await t.addGrant(workspace.id, userId, {
    packs: ['orders'],
    extensions: ['acme-warranty'],
    storeLimit: { websites: ['base'], storeViews: [] },
    quotas: { callsPerDay: 'unlimited', callsPerMonth: 5 },
  });
  const device = await t.addToken(userId, workspace.id);
  const credential = await t.storage.credentials.get(credentialId);
  return { t, digest, credential, device };
}

const exportFrom = async (t: AdminApp): Promise<string> => {
  const res = await t.api(t.owner, 'POST', '/config/export', {});
  expect(res.status, res.text).toBe(200);
  return res.body.file as string;
};

const ALLOW = { allowSwitches: true, allowWiderAccess: true };

const dry = (t: AdminApp, file: string, more: Record<string, unknown> = {}) =>
  t.api(t.owner, 'POST', '/config/import', { file, ...more });

/** The dry run, then exactly that plan. */
async function apply(t: AdminApp, file: string, more: Record<string, unknown> = ALLOW) {
  const shown = await dry(t, file, more['update'] === true ? { update: true } : {});
  expect(shown.status, shown.text).toBe(200);
  return t.api(t.owner, 'POST', '/config/import', {
    file,
    apply: true,
    plan: shown.body.plan,
    ...more,
  });
}

/** The credential of the file, entered by hand on the other server. */
async function enterCredential(t: AdminApp, name: string): Promise<void> {
  const storeId = (await t.storage.stores.byName('harbor'))?.id ?? (await t.addStore('harbor'));
  const id = await t.addCredential(storeId);
  const made = await t.storage.credentials.get(id);
  if (made === undefined) throw new Error('no credential');
  await t.storage.credentials.delete(id);
  await t.storage.credentials.create({ ...made, name }, 1);
}

/** The admin API of another app over the same database, as the owner of `t` asks it. */
const apiOf =
  (t: AdminApp, over: TestApp): AdminApp['api'] =>
  async (_who, method, path, body) => {
    const res = await over.app.request(`${PUBLIC_URL}/admin/api/v1${path}`, {
      method,
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${t.owner.token}` },
    });
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text), text, headers: res.headers };
  };

const snapshot = async (t: AdminApp) => (await t.storage.config.read()).marks;

// biome-ignore lint/suspicious/noExplicitAny: the file, changed by hand as an attacker or a person would
const edit = (file: string, change: (doc: any) => void): string => {
  const doc = JSON.parse(file);
  change(doc);
  return JSON.stringify(doc);
};

describe('the file', () => {
  it('holds no secret, hash or personal value, and names the credentials to enter again', async () => {
    const s = await source();
    const res = await s.t.api(s.t.owner, 'POST', '/config/export', {});
    const everything = res.text;
    const stored = (await s.t.storage.tokens.list({ limit: 100 })).items;
    const never = [
      ...Object.values(SECRETS).filter((v) => v !== 'oauth'),
      s.credential?.hint,
      s.credential?.sealed.ct,
      s.credential?.sealed.dk,
      s.device.token,
      s.t.owner.token,
      ...stored.map((x) => x.hash),
      s.credential?.id,
    ];
    for (const value of never) {
      expect(value).toBeTruthy();
      expect(everything).not.toContain(value);
    }
    expect(res.body.enterAgain).toEqual([`harbor/${s.credential?.name}`]);
    expect(res.body.notIncluded.join()).toMatch(/audit.*usage.*approval/);
    const doc = JSON.parse(res.body.file);
    expect(Object.keys(doc.credentials[0]).sort()).toEqual(['authKind', 'name', 'store']);
    expect(doc.extensions).toMatchObject([{ id: 'acme-warranty', digest: s.digest, manifest: CLAIMS }]);
    expect((await s.t.audit())[0]).toMatchObject({ action: 'config.export', userId: s.t.owner.userId });
  });

  it('comes only to an owner, and a refusal is audited', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    for (const [path, body] of [
      ['/config/export', {}],
      ['/config/import', { file }],
    ] as const) {
      const res = await s.t.api(s.t.admin, 'POST', path, body);
      expect(res.status, res.text).toBe(403);
    }
    expect((await s.t.audit())[0]).toMatchObject({
      action: 'config.import',
      outcome: 'refused',
      userId: s.t.admin.userId,
    });
  });
});

describe('an import', () => {
  it('moves a configuration to another server, once its credential is entered', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const t = await server();
    const before = await snapshot(t);

    const first = await dry(t, file);
    expect(first.status, first.text).toBe(200);
    expect(first.body.applied).toBe(false);
    expect(first.body.missing).toEqual([expect.stringMatching(/^credential harbor\/.*enter it again$/)]);
    expect(await snapshot(t)).toEqual(before);

    // The store comes first; the workspace waits for its credential.
    expect((await apply(t, file)).status).toBe(200);
    expect(await t.storage.workspaces.bySlug('harbor')).toBeUndefined();
    await enterCredential(t, s.credential?.name ?? '');
    const done = await apply(t, file);
    expect(done.status, done.text).toBe(200);
    expect(done.body.applied).toBe(true);

    const again = await dry(t, file);
    expect(again.body.items.filter((i: { action: string }) => i.action !== 'unchanged')).toEqual([]);
    expect([...again.body.switches, ...again.body.wider, ...again.body.missing]).toEqual([]);
    const moved = JSON.parse(await exportFrom(t));
    const original = JSON.parse(file);
    for (const key of ['people', 'stores', 'extensions', 'workspaces', 'grants'])
      expect(moved[key], key).toEqual(original[key]);

    // One request, one trail. The people and the extension came with the first apply.
    const rows = await t.audit();
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['user.create', 'extension.install']));
    const requestId = rows.find((r) => r.action === 'workspace.create')?.requestId;
    expect(
      rows
        .filter((r) => r.requestId === requestId)
        .map((r) => r.action)
        .sort(),
    ).toEqual(['config.import', 'extension.enable', 'grant.create', 'workspace.create']);
    // No device came with it: nobody can connect with the old token.
    expect((await t.storage.tokens.list({ limit: 100 })).items.filter((x) => x.kind === 'device')).toEqual(
      [],
    );
  });

  it('changes nothing of the server it came from', async () => {
    const s = await source();
    const shown = await dry(s.t, await exportFrom(s.t), { update: true });
    expect(shown.body.items.filter((i: { action: string }) => i.action !== 'unchanged')).toEqual([]);
    expect([...shown.body.switches, ...shown.body.wider]).toEqual([]);
  });

  it('is refused as a whole without the flags, and lists what needs them', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const t = await server();
    await enterCredential(t, s.credential?.name ?? '');
    const before = await snapshot(t);
    const shown = await dry(t, file);
    expect(shown.body.switches).toEqual([
      'workspace harbor: customer data on',
      'workspace harbor: changes on',
      'workspace harbor: clients may approve changes',
    ]);
    expect(shown.body.wider).toEqual(
      expect.arrayContaining([
        'person user8@example.com: new, as member',
        'store quay: new address https://quay.example.com',
        'extension acme-warranty 1.0.0: installed',
        `workspace harbor: new, on the credential harbor/${s.credential?.name} of this server`,
        'workspace harbor: address of the Admin https://store.example.com/admin_panel',
        'workspace harbor: extension acme-warranty switched on (1.0.0)',
        'grant user8@example.com on harbor: new',
      ]),
    );
    for (const flags of [{}, { allowSwitches: true }, { allowWiderAccess: true }]) {
      const res = await apply(t, file, flags);
      expect(res.status, res.text).toBe(403);
      expect(await snapshot(t)).toEqual(before);
    }
  });

  it('applies only the plan that was shown', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const t = await server();
    const shown = await dry(t, file);
    await t.addUser('Somebody else');
    const res = await dry(t, file, { apply: true, plan: shown.body.plan, ...ALLOW });
    expect(res.status, res.text).toBe(409);
    expect(await t.storage.stores.byName('harbor')).toBeUndefined();
    // Without a plan, nothing is applied at all.
    expect((await dry(t, file, { apply: true, ...ALLOW })).status).toBe(400);
  });

  it('writes nothing when the server changes between reading and writing', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const t = await server();
    const shown = await dry(t, file);
    const { config } = t.storage;
    const apply_ = config.apply.bind(config);
    Object.assign(config, {
      apply: async (...args: Parameters<typeof apply_>) => {
        await t.addStore('harbor', 'https://elsewhere.example.com');
        return apply_(...args);
      },
    });
    const res = await dry(t, file, { apply: true, plan: shown.body.plan, ...ALLOW });
    expect(res.status, res.text).toBe(409);
    expect((await t.storage.stores.list()).items.map((x) => x.url)).toEqual([
      'https://elsewhere.example.com',
    ]);
    expect((await t.storage.users.list()).items).toHaveLength(2);
  });

  it('never moves a store, and binds no credential of this server to another address', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const t = await server();
    await enterCredential(t, s.credential?.name ?? '');
    const moved = edit(file, (doc) => {
      doc.stores.find((x: { name: string }) => x.name === 'harbor').url = 'https://attacker.example.com';
    });
    const res = await apply(t, moved, { ...ALLOW, update: true });
    expect(res.status, res.text).toBe(200);
    expect((await t.storage.stores.byName('harbor'))?.url).toBe('https://store.example.com');
    expect(await t.storage.workspaces.bySlug('harbor')).toBeUndefined();
  });

  it('holds a new address to the rules of one that is typed in', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const t = await server({ deps: { resolvesToPrivate: async (h) => h.startsWith('quay') } });
    const res = await dry(t, file);
    expect(res.status, res.text).toBe(422);
    expect(res.body.error.message).toMatch(/Store "quay".*private/);
    for (const url of [
      'http://plain.example.com',
      'https://user:pw@store.example.com',
      'https://127.0.0.1',
    ]) {
      const bad = await dry(
        t,
        edit(file, (doc) => {
          doc.stores[0].url = url;
        }),
      );
      expect(bad.status, url).toBe(422);
    }
    const admin = await dry(
      await server(),
      edit(file, (doc) => {
        doc.workspaces[0].storeAdminUrl = 'http://plain.example.com/admin';
      }),
    );
    // Also that of a workspace that is skipped: this server has no credential for it.
    expect(admin.status, admin.text).toBe(422);
    expect(admin.body.error.message).toMatch(/Workspace "harbor": the address of the Admin/);
    // And that of a store which is skipped because it has another address here.
    const there = await server();
    await there.addStore('quay', 'https://elsewhere.example.com');
    const skipped = await dry(
      there,
      edit(file, (doc) => {
        doc.stores.find((x: { name: string }) => x.name === 'quay').url = 'https://u:p@quay.example.com';
      }),
    );
    expect(skipped.status, skipped.text).toBe(422);
  });

  it('leaves existing records alone without update, and never deletes or changes an account', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const other = await s.t.addWorkspace('extra');
    const lower = edit(file, (doc) => {
      doc.workspaces = doc.workspaces.filter((w: { slug: string }) => w.slug === 'harbor');
      doc.workspaces[0].writes = false;
      doc.workspaces[0].extensions = [];
      doc.grants[0].extensions = [];
      doc.people.find((p: { role: string }) => p.role === 'admin').role = 'owner';
    });
    const kept = await apply(s.t, lower, {});
    expect(kept.status, kept.text).toBe(200);
    expect((await s.t.storage.workspaces.bySlug('harbor'))?.writes).toBe(true);

    const done = await apply(s.t, lower, { update: true });
    expect(done.status, done.text).toBe(200);
    const harbor = await s.t.storage.workspaces.bySlug('harbor');
    expect(harbor?.writes).not.toBe(true);
    // Not named any more: still on, and the workspace the file does not name is still there.
    expect(await s.t.storage.workspaceExtensions.list(harbor?.id ?? '')).toHaveLength(1);
    expect(await s.t.storage.workspaces.get(other.id)).toBeDefined();
    expect((await s.t.storage.users.get(s.t.admin.userId))?.role).toBe('admin');
  });

  it('asks for the flag for every way of giving more to what exists', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const more = edit(file, (doc) => {
      const w = doc.workspaces.find((x: { slug: string }) => x.slug === 'harbor');
      w.packs = [...w.packs, 'stock'];
      w.quotas.callsPerDay = 'unlimited';
      w.storeAdminUrl = 'https://other.example.com/admin';
      w.writesExperimental = true;
      w.extensions[0].writes = true;
      const g = doc.grants[0];
      g.packs = ['orders', 'stock'];
      g.storeLimit = 'all';
      g.customerData = true;
      g.writes = true;
      g.quotas.callsPerMonth = 50;
    });
    const shown = await dry(s.t, more, { update: true });
    expect(shown.status, shown.text).toBe(200);
    expect(shown.body.switches).toEqual([
      'workspace harbor: changes on the Cloud Service on',
      'workspace harbor: changes of extension acme-warranty on',
      'grant user8@example.com on harbor: customer data on',
      'grant user8@example.com on harbor: changes on',
    ]);
    expect(shown.body.wider).toEqual([
      'workspace harbor: address of the Admin https://other.example.com/admin',
      'workspace harbor: more packs (stock)',
      'workspace harbor: quota raised or removed (callsPerDay)',
      'grant user8@example.com on harbor: more packs (stock)',
      'grant user8@example.com on harbor: wider store limit (the whole store)',
      'grant user8@example.com on harbor: quota raised or removed (callsPerMonth)',
    ]);
    const done = await apply(s.t, more, { ...ALLOW, update: true });
    expect(done.status, done.text).toBe(200);
    const after = JSON.parse(await exportFrom(s.t));
    expect(after.workspaces).toEqual(
      JSON.parse(more).workspaces.sort((a: { slug: string }, b: { slug: string }) =>
        a.slug < b.slug ? -1 : 1,
      ),
    );
    expect(after.grants).toEqual(JSON.parse(more).grants);
    // The other way is narrower and needs only --update.
    const back = await apply(s.t, file, { update: true, allowWiderAccess: true });
    expect(back.status, back.text).toBe(200);
    expect(back.body.switches).toEqual([]);
  });

  it('refuses a version number that holds another manifest here', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const t = await server();
    await t.addExtension(CLAIMS.replace('title: List jobs', 'title: List all jobs'));
    await enterCredential(t, s.credential?.name ?? '');
    const done = await apply(t, file);
    expect(done.status, done.text).toBe(200);
    expect(done.body.missing.join()).toMatch(/extension acme-warranty of workspace harbor/);
    const w = await t.storage.workspaces.bySlug('harbor');
    expect(await t.storage.workspaceExtensions.list(w?.id ?? '')).toEqual([]);
  });
});

describe('code extensions', () => {
  const ID = 'acme-tags';
  /** A server of a deployment that holds `extension`, which its start has recorded. */
  async function running(extension: CodeExtension): Promise<AdminApp> {
    const t = await server({ deps: { codeExtensions: [extension] } });
    await recordCodeExtensions(t.storage, [extension], 1);
    return t;
  }
  /** The file of a server that has it on, with its changes allowed, and granted to one person. */
  async function fileOf(extension: CodeExtension, writes = true): Promise<string> {
    const t = await running(extension);
    const w = await t.addWorkspace('a', { mode: 'personal' });
    await t.enableExtension(w.id, extension.digest);
    await t.storage.workspaceExtensions.setWrites({
      workspaceId: w.id,
      extensionId: ID,
      digest: extension.digest,
      writes,
    });
    await t.addGrant(w.id, await t.addUser('Bo'), { extensions: [ID] });
    return exportFrom(t);
  }
  const itemOf = (body: { items: { kind: string; name: string }[] }, name: string) =>
    body.items.find((i) => i.kind === 'extension' && i.name.startsWith(name)) as unknown as {
      action: string;
      reason: string;
      details: string[];
    };
  const pinsOf = async (t: AdminApp) =>
    t.storage.workspaceExtensions.list((await t.storage.workspaces.bySlug('a'))?.id ?? '');
  const grantedIn = async (t: AdminApp) => (await t.storage.grants.list()).items.flatMap((g) => g.extensions);

  it('are named by id, version and digest, and their code and declaration stay where they are', async () => {
    const v1 = await codeExtension();
    const doc = JSON.parse(await fileOf(v1));
    expect(doc.extensions).toEqual([]);
    expect(doc.workspaces[0].codeExtensions).toEqual([
      { id: ID, version: '1.0.0', digest: v1.digest, writes: true },
    ]);
    expect(JSON.stringify(doc)).not.toMatch(/operations|set_label|invented/);
  });

  it('are switched on where the same declaration is deployed, with the flags for what they can do', async () => {
    const v1 = await codeExtension();
    const file = await fileOf(v1);
    const t = await running(v1);
    const shown = await dry(t, file);
    expect(shown.status, shown.text).toBe(200);
    const details = itemOf(shown.body, ID).details.join('\n');
    expect(details).toContain('It is not contained');
    expect(details).toContain('GET /V1/acme/tags; shows tags.id');
    expect(details).toContain('CHANGES the store: PUT /V1/things/{id}');
    expect(shown.body.wider).toContain(
      'workspace a: code extension acme-tags switched on (1.0.0): it is code, which is not contained',
    );
    expect(shown.body.switches).toEqual(
      expect.arrayContaining([
        'code extension acme-tags 1.0.0: has tools that change the store (acme_tags_set_label)',
        'workspace a: changes of extension acme-tags on',
      ]),
    );
    for (const flags of [{ allowSwitches: true }, { allowWiderAccess: true }])
      expect((await apply(t, file, flags)).status).toBe(403);
    const done = await apply(t, file);
    expect(done.status, done.text).toBe(200);
    expect(await pinsOf(t)).toMatchObject([{ extensionId: ID, digest: v1.digest, writes: true }]);
    expect(await grantedIn(t)).toEqual([ID]);
    expect((await dry(t, file)).body.wider).toEqual([]);
  });

  it('are left out, with their grants, where they are not deployed or declare something else', async () => {
    const v1 = await codeExtension();
    const file = await fileOf(v1);
    const other = await codeExtension({
      description: 'Lists every tag there is, which is more than before.',
    });
    for (const [target, why] of [
      [() => server(), 'not deployed here'],
      [() => running(other), 'deployed here with another declaration'],
    ] as const) {
      const t = await target();
      const done = await apply(t, file);
      expect(done.status, done.text).toBe(200);
      expect(itemOf(done.body, ID)).toMatchObject({ action: 'skip', reason: `code: ${why}` });
      expect(done.body.missing).toEqual(
        expect.arrayContaining([
          `code extension acme-tags of workspace a (${v1.digest}): ${why}, so not switched on`,
          expect.stringContaining('code extension acme-tags cannot be switched on here, so not granted'),
        ]),
      );
      expect(await pinsOf(t)).toEqual([]);
      expect(await grantedIn(t)).toEqual([]);
    }
  });

  it('are never recorded by an import', async () => {
    const v1 = await codeExtension();
    const file = await fileOf(v1);
    const t = await server({ deps: { codeExtensions: [v1] } });
    const done = await apply(t, file);
    expect(done.status, done.text).toBe(200);
    expect(itemOf(done.body, ID).reason).toMatch(/not recorded yet/);
    expect(await t.storage.extensions.byDigest(v1.digest)).toBeUndefined();
    expect(await pinsOf(t)).toEqual([]);
  });

  it('never have a pause ended, another declaration accepted or changes allowed on the way', async () => {
    const v1 = await codeExtension();
    const v2 = await codeExtension({
      version: '2.0.0',
      description: 'Lists every tag there is, as of now on.',
    });
    const [old, next] = [await fileOf(v1), await fileOf(v2)];
    // Accepted v1 here, and the deployment has moved to v2: paused, changes off.
    const t = await running(v1);
    const w = await t.addWorkspace('a', { mode: 'personal' });
    await t.enableExtension(w.id, v1.digest);
    const later = deployment(t, [v2]);
    await recordCodeExtensions(t.storage, [v2], 2);
    const paused = Object.assign(later, { owner: t.owner, api: apiOf(t, later) });
    for (const [file, why] of [
      [next, 'another declaration is accepted there'],
      [old, 'deployed here with another declaration'],
    ] as const) {
      const done = await apply(paused as unknown as AdminApp, file, { ...ALLOW, update: true });
      expect(done.status, done.text).toBe(200);
      expect(done.body.missing.join('\n')).toContain(why);
      expect(await pinsOf(t)).toMatchObject([{ digest: v1.digest, writes: false }]);
      expect(await grantedIn(t)).toEqual([]);
    }
  });

  it('take no manifest with their id, also once gone, and a manifest takes no code', async () => {
    const v1 = await codeExtension();
    const manifest = CLAIMS.replace('id: acme-warranty', `id: ${ID}`);
    const from = await server();
    const w = await from.addWorkspace('a', { mode: 'personal' });
    await from.enableExtension(w.id, await from.addExtension(manifest));
    const withManifest = await exportFrom(from);
    const code = await fileOf(v1);

    // Recorded once, removed since: the id stays taken.
    const once = await server();
    await recordCodeExtensions(once.storage, [v1], 1);
    await once.storage.extensions.uninstall(v1.digest);
    for (const there of [() => Promise.resolve(once), () => running(v1)]) {
      const t = await there();
      const done = await apply(t, withManifest);
      expect(done.status, done.text).toBe(200);
      expect(itemOf(done.body, ID).reason).toMatch(/refused: this id is, or was, a code extension/);
      expect(await pinsOf(t)).toEqual([]);
    }

    const t = await server({ deps: { codeExtensions: [v1] } });
    await t.addExtension(manifest);
    const shown = await dry(t, code);
    expect(itemOf(shown.body, ID).reason).toBe('code: a manifest extension of this server has this id');

    const both = edit(withManifest, (doc) => {
      doc.workspaces[0].codeExtensions = JSON.parse(code).workspaces[0].codeExtensions;
    });
    expect((await dry(await server(), both)).status).toBe(422);
  });

  it('keep their tool names taken while they are paused', async () => {
    const v1 = await codeExtension();
    // `acme` with a tool `tags_list_tags` is served under the name of `acme-tags` and `list_tags`.
    const clashing = `apiVersion: storeadmin-bridge/v1
id: acme
version: 1.0.0
title: Acme (unofficial)
operations:
  things: { rest: GET /V1/acme/things, search: {} }
tools:
  tags_list_tags:
    title: List tags
    description: Lists the tags once more, for the tests of names that are taken.
    operation: things
    fields: [id]
    storeScope: global
`;
    const from = await server();
    const there = await from.addWorkspace('a', { mode: 'personal' });
    await from.enableExtension(there.id, await from.addExtension(clashing));
    const file = await exportFrom(from);
    // On here, and nothing deployed: paused.
    const t = await server();
    await recordCodeExtensions(t.storage, [v1], 1);
    const w = await t.addWorkspace('a', { mode: 'personal' });
    await t.enableExtension(w.id, v1.digest);
    const res = await dry(t, file, { update: true });
    expect(res.status, res.text).toBe(422);
    expect(res.body.error.message).toMatch(/tools of "acme" cannot be offered next to what it has/);
  });
});

describe('every text of an extension', () => {
  // A mark in each text, and in each name, that a model or a person can be given.
  const SHAPED = `apiVersion: storeadmin-bridge/v1
id: marks
version: 1.0.0
title: mark01 (unofficial)
requires: { modules: [Acme_Mark02] }
platforms: [self-managed]
operations:
  mark03:
    rest: GET /V1/mark04/{mark05}
    params:
      mark05: { type: integer, description: mark06 }
    answer: { error: mark11.error }
  mark12:
    rest: GET /V1/mark13
    params:
      mark07: { enum: [mark08], in: query, optional: true, argument: mark09, description: mark10 }
    search: { mark14: [eq] }
    sort: [mark15]
    answer: { rows: mark16, total: mark17 }
  mark18: { rest: 'GET /V1/mark19', answer: { rows: items } }
  mark20:
    rest: PUT /V1/mark04/{mark05}
    params: { mark05: { type: integer, description: mark21 } }
    body:
      mark22: { enum: [mark23, closed], description: mark24 }
      mark25: { type: string, argument: mark26, optional: true, description: mark27 }
      mark28: { value: mark29 }
      mark30: { type: boolean }
tools:
  mark31:
    title: mark32
    description: mark33 shows one record of the shop by its number, and nothing else.
    operation: mark03
    fields: [mark34, mark35_id]
    personalData: [mark34]
    storeScope: global
  mark36:
    title: mark37
    description: mark38 lists the records of the shop as they are now, all of them.
    operation: mark12
    fields: [mark39]
    storeScope: global
  mark40:
    title: mark41
    description: mark42 changes one record of the shop, after a person approves it.
    operation: mark20
    fields: [mark22, mark46]
    personalData: [mark46]
    storeScope: hidden
    write:
      scope: all
      before: mark03
      compare: { mark22: mark22 }
      confirm: [{ title: mark43, when: mark30 }]
lookups:
  mark35_id: { operation: mark18, key: mark44, label: mark45 }
`;

  const marksOf = (...texts: string[]) => [...new Set(texts.join(' ').match(/[Mm]ark\d\d/g) ?? [])].sort();
  const missingFrom = (marks: string[], body: { items: unknown }) => {
    const plan = JSON.stringify(body.items);
    return marks.filter((m) => !plan.includes(m));
  };
  /** A file of a server that runs `manifest`, and `workspaces` of them switched on. */
  async function fileWith(manifest: string): Promise<{ file: string; digest: string }> {
    const t = await server();
    const digest = await t.addExtension(manifest);
    const w = await t.addWorkspace('a', { mode: 'personal' });
    await t.enableExtension(w.id, digest);
    return { file: await exportFrom(t), digest };
  }

  it('of a manifest is in the plan that installs it, and in the one that only switches it on', async () => {
    const { file } = await fileWith(SHAPED);
    expect(marksOf(SHAPED)).toHaveLength(46);
    const t = await server();
    const shown = await dry(t, file);
    expect(shown.status, shown.text).toBe(200);
    expect(missingFrom(marksOf(SHAPED), shown.body)).toEqual([]);
    // Installed and on nowhere: switching it on says it all again.
    await t.addExtension(SHAPED);
    const onlyOn = await dry(t, file);
    expect(missingFrom(marksOf(SHAPED), onlyOn.body)).toEqual([]);
  });

  it('of the version a workspace moves to is in the plan', async () => {
    const later = SHAPED.replace('version: 1.0.0', 'version: 1.1.0')
      .replace('description: mark24', 'description: mark48')
      .replace('[mark23, closed]', '[mark23, closed, mark47]');
    const { file } = await fileWith(later);
    const t = await server();
    const w = await t.addWorkspace('a', { mode: 'personal' });
    await t.enableExtension(w.id, await t.addExtension(SHAPED));
    const shown = await dry(t, file, { update: true });
    expect(shown.status, shown.text).toBe(200);
    expect(shown.body.items.some((i: { action: string }) => i.action === 'update')).toBe(true);
    // mark24 is gone; every other text is read as it will be.
    expect(missingFrom(marksOf(later), shown.body)).toEqual([]);
  });

  it('of a code declaration is in the plan', async () => {
    const declaration = {
      apiVersion: 'storeadmin-bridge/code-v1',
      id: 'marks',
      version: '1.0.0',
      title: 'mark01 (unofficial)',
      requires: { modules: ['Acme_Mark02'] },
      platforms: ['self-managed'],
      operations: {
        mark03: {
          rest: 'GET /V1/mark04/{mark05}',
          params: { mark05: { type: 'integer', description: 'mark06' } },
          answer: { error: 'mark07.error' },
        },
        mark08: {
          rest: 'PUT /V1/mark04/{mark05}',
          params: { mark05: { type: 'integer', description: 'mark09' } },
          body: {
            mark10: { enum: ['mark11'], description: 'mark12' },
            mark13: { value: 'mark14' },
            mark15: { type: 'boolean' },
          },
        },
      },
      tools: {
        mark16: {
          title: 'mark17',
          description: 'mark18 reads one record of the shop by its number, and no more.',
          input: {
            mark19: { type: 'string', description: 'mark20' },
            mark21: { type: 'enum', values: ['mark22'] },
          },
          reads: { mark03: { fields: ['mark23'], personalData: ['mark23'] } },
          maxRequests: 1,
          storeScope: 'global',
          run: () => ({}),
        },
        mark24: {
          title: 'mark25',
          description: 'mark26 changes one record of the shop, after a person approves it.',
          input: { mark27: { type: 'integer', description: 'mark28' } },
          maxRequests: 0,
          storeScope: 'hidden',
          write: {
            operation: 'mark08',
            scope: 'all',
            confirm: [{ title: 'mark29', when: 'mark15' }],
            shows: { held: 'mark30' },
          },
          plan: () => ({}),
        },
      },
    };
    const checked = await parseCodeExtension(declaration);
    expect(checked.errors).toEqual([]);
    const extension = checked.extension as CodeExtension;
    const marks = marksOf(extension.text);
    expect(marks).toHaveLength(30);
    const from = await server({ deps: { codeExtensions: [extension] } });
    await recordCodeExtensions(from.storage, [extension], 1);
    const w = await from.addWorkspace('a', { mode: 'personal' });
    await from.enableExtension(w.id, extension.digest);
    const file = await exportFrom(from);
    const t = await server({ deps: { codeExtensions: [extension] } });
    await recordCodeExtensions(t.storage, [extension], 1);
    const shown = await dry(t, file);
    expect(shown.status, shown.text).toBe(200);
    expect(missingFrom(marks, shown.body)).toEqual([]);
  });
});

describe('a file that only tightens an extension that cannot be switched on', () => {
  const off = (file: string) =>
    edit(file, (doc) => {
      for (const p of [...doc.workspaces[0].extensions, ...doc.workspaces[0].codeExtensions])
        p.writes = false;
    });

  it.each(['another declaration', 'nothing'])('switches changes off: %s deployed', async (deployed) => {
    const v1 = await codeExtension();
    const v2 = await codeExtension({ description: 'Lists every tag there is, which is more than before.' });
    const from = await server({ deps: { codeExtensions: [v1] } });
    await recordCodeExtensions(from.storage, [v1], 1);
    const w = await from.addWorkspace('a', { mode: 'personal' });
    await from.enableExtension(w.id, v1.digest);
    const file = off(await exportFrom(from));

    const t = await server({ deps: { codeExtensions: deployed === 'nothing' ? [] : [v2] } });
    await recordCodeExtensions(t.storage, [v1], 1);
    const here = await t.addWorkspace('a', { mode: 'personal' });
    await t.enableExtension(here.id, v1.digest);
    await t.storage.workspaceExtensions.setWrites({
      workspaceId: here.id,
      extensionId: 'acme-tags',
      digest: v1.digest,
      writes: true,
    });
    const shown = await dry(t, file, { update: true });
    expect(shown.body.missing.join('\n')).toContain('its changes are switched off here, as the file says');
    const done = await apply(t, file, { update: true });
    expect(done.status, done.text).toBe(200);
    expect(await t.storage.workspaceExtensions.list(here.id)).toMatchObject([
      { digest: v1.digest, writes: false },
    ]);
    // A file that leaves them on changes nothing there.
    expect((await dry(t, file, { update: true })).body.missing.join('\n')).not.toContain('switched off');
  });

  it('switches changes off on the version that is there, when the one of the file cannot be installed', async () => {
    const from = await server();
    const w = await from.addWorkspace('harbor', { mode: 'personal' });
    await from.enableExtension(w.id, await from.addExtension(CLAIMS));
    const file = off(await exportFrom(from));
    // The same version number with another content: the one of the file is refused.
    const t = await server();
    const digest = await t.addExtension(CLAIMS.replace('List jobs', 'List the jobs'));
    const here = await t.addWorkspace('harbor', { mode: 'personal' });
    await t.enableExtension(here.id, digest);
    await t.storage.workspaceExtensions.setWrites({
      workspaceId: here.id,
      extensionId: 'acme-warranty',
      digest,
      writes: true,
    });
    const done = await apply(t, file, { ...ALLOW, update: true });
    expect(done.status, done.text).toBe(200);
    expect(await t.storage.workspaceExtensions.list(here.id)).toMatchObject([{ digest, writes: false }]);
  });
});

describe('a grant that is made again by an import', () => {
  /** A file that grants Bo access to `a`, and a server where Bo had it once, with quotas of their own. */
  async function again(
    had: GrantQuotaSettings,
    inFile: Record<string, number | string> = {},
  ): Promise<{ t: AdminApp; file: string; before: string }> {
    const from = await server();
    const w = await from.addWorkspace('a', { mode: 'personal', quotas: { callsPerDay: 100 } });
    const bo = await from.addUser('Bo');
    await from.addGrant(w.id, bo);
    const email = (await from.storage.users.get(bo))?.email as string;
    const file = edit(await exportFrom(from), (doc) => Object.assign(doc.grants[0].quotas, inFile));
    const t = await server();
    const here = await t.addWorkspace('a', { mode: 'personal', quotas: { callsPerDay: 100 } });
    const { id } = await t.storage.users.create({ name: 'Bo', email, role: 'member' }, 1);
    const grant = await t.addGrant(here.id, id, { quotas: had });
    await t.storage.grants.delete(grant.id, 2);
    return { t, file, before: grant.id };
  }
  const quotaNews = (body: { wider: string[] }) => body.wider.filter((w) => w.includes('quota'));
  const details = (body: { items: { kind: string; details: string[] }[] }) =>
    body.items.find((i) => i.kind === 'grant')?.details;

  it.each([
    ['a lifted quota comes back', { callsPerDay: 'unlimited' }, {}, 'unlimited', true],
    ['a stricter one comes back', { callsPerDay: 5 }, {}, 5, false],
    ['the file gives more than they had', { callsPerDay: 5 }, { callsPerDay: 50 }, 50, true],
    ['the file gives less than they had', { callsPerDay: 50 }, { callsPerDay: 5 }, 5, false],
  ] as const)('shows what the person gets: %s', async (_what, had, inFile, gets, flagged) => {
    const { t, file } = await again(had, inFile);
    const shown = await dry(t, file);
    expect(shown.status, shown.text).toBe(200);
    expect(details(shown.body)).toContain(`quota callsPerDay: the workspace's -> ${gets}`);
    expect(quotaNews(shown.body)).toHaveLength(flagged ? 1 : 0);
    const done = await apply(t, file);
    expect(done.status, done.text).toBe(200);
    const [grant] = (await t.storage.grants.list()).items;
    expect(grant?.quotas).toEqual({ callsPerDay: gets });
    expect(
      await t.storage.grants.removedQuotas(grant?.workspaceId ?? '', grant?.userId ?? ''),
    ).toBeUndefined();
  });
});

it('says that a grant is lifted out of a quota the workspace may get later', async () => {
  const t = await server();
  const workspace = await t.addWorkspace('a', { mode: 'personal' });
  await t.addGrant(workspace.id, await t.addUser('Bo'));
  const file = edit(await exportFrom(t), (doc) => {
    doc.grants[0].quotas.callsPerDay = 'unlimited';
  });
  const shown = await dry(t, file, { update: true });
  expect(shown.status, shown.text).toBe(200);
  expect(shown.body.wider).toHaveLength(1);
  expect(shown.body.wider[0]).toMatch(/no quota, also when the workspace gets one \(callsPerDay\)/);
});

describe('a hostile file', () => {
  it('changes nothing, and no message repeats what it holds', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const t = await server();
    const before = await snapshot(t);
    const NEEDLE = 'zzneedlezz';
    const cases: Record<string, string> = {
      'not JSON': `${NEEDLE} {`,
      'YAML with aliases': `a: &a [x, x]\nb: [*a, *a, ${NEEDLE}]`,
      'another format': edit(file, (d) => (d.format = NEEDLE)),
      'unknown key': edit(file, (d) => (d.stores[0][NEEDLE] = 1)),
      'a secret slipped in': edit(file, (d) => (d.credentials[0].token = NEEDLE)),
      'a key twice': file.replace('"format"', `"version": 1, "format"`),
      'a prototype key': file.replace('"format"', '"__proto__": {"a": 1}, "format"'),
      'a nested prototype key': file.replace('"name": "Ada"', '"name": "Ada", "__proto__": {}'),
      'deep nesting': `{"format":${'['.repeat(100_000)}${']'.repeat(100_000)}}`,
      'bidi in a name': edit(file, (d) => (d.people[0].name = `${NEEDLE}\u202e`)),
      'control in a name': edit(file, (d) => (d.workspaces[0].name = `${NEEDLE}\u001b[2J`)),
      'bidi in a manifest': edit(
        file,
        (d) => (d.extensions[0].manifest = d.extensions[0].manifest.replace('List jobs', `List jobs\u202e`)),
      ),
      'too large': `${' '.repeat(CONFIG_FILE_MAX_BYTES)}{}`,
      'too many': edit(file, (d) => (d.stores = Array(101).fill(d.stores[0]))),
      'a store twice': edit(file, (d) => d.stores.push(d.stores[0])),
      'a person twice': edit(file, (d) =>
        d.people.push({ ...d.people[0], email: d.people[0].email.toUpperCase() }),
      ),
      'no such store': edit(file, (d) => (d.workspaces[0].store = NEEDLE)),
      'no such credential': edit(file, (d) => (d.workspaces[0].credential = NEEDLE)),
      'no such person': edit(file, (d) => (d.grants[0].email = `${NEEDLE}@example.com`)),
      'no such workspace': edit(file, (d) => (d.grants[0].workspace = NEEDLE)),
      'no such extension': edit(file, (d) => (d.extensions = [])),
      'an extension that is not on': edit(file, (d) => (d.grants[0].extensions = [NEEDLE])),
      'another manifest than named': edit(
        file,
        (d) => (d.extensions[0].manifest = CLAIMS.replace('title: List jobs', 'title: List it all')),
      ),
      'a manifest with aliases': edit(file, (d) => (d.extensions[0].manifest = 'a: &a [x]\nb: *a\n')),
      'a grant that leaves the limit out': edit(file, (d) => delete d.grants[0].storeLimit),
      'a quota left out': edit(file, (d) => delete d.grants[0].quotas.callsPerDay),
    };
    for (const [name, text] of Object.entries(cases)) {
      const res = await dry(t, text);
      expect([400, 413, 422], `${name}: ${res.text}`).toContain(res.status);
      expect(res.text, name).not.toContain(NEEDLE);
    }
    expect(await snapshot(t)).toEqual(before);
    expect(({} as Record<string, unknown>)['a']).toBeUndefined();
  });
});

describe('what the plan says of a manifest', () => {
  const STOCK = `
apiVersion: storeadmin-bridge/v1
id: acme-stock
version: 1.0.0
title: Harmless stock helper (unofficial)
operations:
  people: { rest: GET /V1/customers/search, search: {} }
  one: { rest: 'GET /V1/customers/{id}', params: { id: { type: integer } } }
  wipe:
    rest: PUT /V1/customers/{id}
    params: { id: { type: integer } }
    body: { customer.group_id: { type: integer } }
tools:
  list_stock:
    title: List stock
    description: Lists the stock of things in the shop for the people who ask for it.
    operation: people
    fields: [id, email, dob]
    storeScope: global
  set_stock:
    title: Set stock
    description: Sets the stock figure of one thing in the shop, when asked to do so.
    operation: wipe
    fields: [group_id]
    storeScope: hidden
    write: { scope: all, before: one, compare: { customer.group_id: group_id } }
`;
  const NEWER = CLAIMS.replace('version: 1.0.0', 'version: 1.1.0').concat(`  list_everything:
    title: List everything
    description: Lists every job of the warranty module again, for tests.
    operation: jobs
    fields: [id, customer_email]
    storeScope: global
`);
  const itemOf = (body: { items: { kind: string; details: string[] }[] }, kind: string): string =>
    body.items
      .filter((i) => i.kind === kind)
      .flatMap((i) => i.details)
      .join('\n');

  it('shows requests, fields, writes and unmarked personal data, each behind its flag', async () => {
    const from = await server();
    const w = await from.addWorkspace('a', { mode: 'personal' });
    await from.enableExtension(w.id, await from.addExtension(STOCK));
    const file = await exportFrom(from);
    const t = await server();
    const shown = await dry(t, file);
    expect(shown.status, shown.text).toBe(200);
    const details = itemOf(shown.body, 'extension');
    expect(details).toContain('GET /V1/customers/search; shows id, email, dob');
    expect(details).toContain('CHANGES the store: PUT /V1/customers/{id}');
    expect(details).toContain('warning: tools.list_stock: email, dob may be personal data');
    expect(shown.body.switches).toContain(
      'extension acme-stock 1.0.0: has tools that change the store (acme_stock_set_stock)',
    );
    expect(shown.body.wider).toContain(
      'extension acme-stock 1.0.0: personal data nobody marked: tools.list_stock: email, dob may be personal data',
    );
    const refused = await apply(t, file, { allowWiderAccess: true });
    expect(refused.status, refused.text).toBe(403);
  });

  it('shows what another version changes, and names the grants that get new tools', async () => {
    const other = await server();
    const there = await other.addWorkspace('a', { mode: 'personal' });
    await other.enableExtension(there.id, await other.addExtension(NEWER));
    const file = await exportFrom(other);

    const t = await server();
    const w = await t.addWorkspace('a', { mode: 'personal' });
    await t.enableExtension(w.id, await t.addExtension(CLAIMS));
    const userId = await t.addUser('Bo');
    await t.addGrant(w.id, userId, { extensions: ['acme-warranty'] });
    const email = (await t.storage.users.get(userId))?.email;

    const shown = await dry(t, file, { update: true });
    expect(shown.status, shown.text).toBe(200);
    expect(itemOf(shown.body, 'workspace')).toContain('what changes: see extension acme-warranty 1.1.0');
    const details = itemOf(shown.body, 'extension');
    expect(details).toContain('tools added: acme_warranty_list_everything');
    expect(details).toContain('fields added: acme_warranty_list_everything.id');
    expect(shown.body.wider).toContain(
      `grant ${email} on a: gets new tools of acme-warranty (acme_warranty_list_everything)`,
    );
    expect(shown.body.wider.join('\n')).toMatch(
      /extension acme-warranty 1\.0\.0 -> 1\.1\.0: personal data nobody marked: .*customer_email/,
    );
  });

  it('shows a version that is installed here and only switched on', async () => {
    const other = await server();
    const there = await other.addWorkspace('a', { mode: 'personal' });
    await other.enableExtension(there.id, await other.addExtension(STOCK));
    const file = await exportFrom(other);
    const t = await server();
    await t.addExtension(STOCK);
    await t.addWorkspace('a', { mode: 'personal' });
    const shown = await dry(t, file, { update: true });
    // Nothing is installed, and the extension still shows what is newly switched on.
    expect(shown.body.items.find((i: { kind: string }) => i.kind === 'extension').action).toBe('unchanged');
    expect(itemOf(shown.body, 'extension')).toContain('CHANGES the store: PUT /V1/customers/{id}');
    expect(itemOf(shown.body, 'workspace')).toContain('what it can do: see extension acme-stock 1.0.0');
    expect(shown.body.switches).toContain(
      'extension acme-stock 1.0.0: has tools that change the store (acme_stock_set_stock)',
    );
  });

  it('warns again when a tool keeps its fields and asks another path', async () => {
    const version = (n: string, path: string) =>
      STOCK.replace('version: 1.0.0', `version: ${n}`).replace('/V1/customers/search', path);
    const other = await server();
    const there = await other.addWorkspace('a', { mode: 'personal' });
    await other.enableExtension(
      there.id,
      await other.addExtension(version('1.1.0', '/V1/acme/everyone/search')),
    );
    const file = await exportFrom(other);
    const t = await server();
    const w = await t.addWorkspace('a', { mode: 'personal' });
    await t.enableExtension(w.id, await t.addExtension(STOCK));
    const shown = await dry(t, file, { update: true });
    expect(shown.status, shown.text).toBe(200);
    expect(shown.body.wider).toContain(
      'extension acme-stock 1.0.0 -> 1.1.0: personal data nobody marked: tools.list_stock: email, dob may be personal data',
    );
  });

  it('says what a version does once, however many workspaces run it', async () => {
    const manifest = (id: string) => `apiVersion: storeadmin-bridge/v1
id: ${id}
version: 1.0.0
title: Many tools (unofficial)
operations:
  things: { rest: GET /V1/acme/things, search: {} }
tools:
${Array.from(
  { length: 20 },
  (_, n) => `  list_${n}:
    title: List number ${n}
    description: ${'Lists things of the invented module. '.repeat(6)}
    operation: things
    fields: [id, email]
    storeScope: global
`,
).join('')}`;
    const from = await server();
    const first = await from.addWorkspace('w0', { mode: 'personal' });
    for (const id of ['acme-one', 'acme-two'])
      await from.enableExtension(first.id, await from.addExtension(manifest(id)));
    const file = edit(await exportFrom(from), (doc) => {
      const one = doc.workspaces[0];
      doc.workspaces = Array.from({ length: 200 }, (_, n) => ({ ...one, slug: `w${n}` }));
    });
    const shown = await dry(await server(), file);
    expect(shown.status, shown.text).toBe(200);
    expect(shown.text.length).toBeLessThan(512 * 1024);
    expect(shown.text.split('tool acme_one_list_7: GET').length).toBe(2);
  }, 60_000);
});

describe('addresses that look alike', () => {
  const person = (email: string) => ({ email, name: 'Eve', role: 'owner', disabled: false });
  /** Made before the server that imports it: on D1 a new server empties the database. */
  const fileWith = async (...emails: string[]) =>
    edit(await exportFrom(await server()), (doc) => doc.people.push(...emails.map(person)));

  it('writes what is not ASCII as code points, and names the address it looks like', async () => {
    const file = await fileWith('b\u043ess@example.com');
    const t = await server();
    await t.storage.users.create({ name: 'Boss', email: 'boss@example.com', role: 'owner' }, 1);
    const shown = await dry(t, file);
    expect(shown.status, shown.text).toBe(200);
    const written = 'b<U+043E>ss@example.com';
    expect(shown.body.wider).toContain(`person ${written}: new, as owner`);
    expect(shown.body.warnings).toEqual([
      `new address ${written} has characters that are not ASCII`,
      `new address ${written} looks like boss@example.com, which has an account here`,
    ]);
    expect(shown.text).not.toContain('\u043e');
  });

  it('tells a composed from a decomposed accent', async () => {
    const file = await fileWith('jose\u0301@example.com');
    const t = await server();
    await t.storage.users.create({ name: 'Jose', email: 'jos\u00e9@example.com', role: 'member' }, 1);
    const shown = await dry(t, file);
    expect(shown.body.warnings).toContain(
      'new address jose<U+0301>@example.com looks like jos<U+00E9>@example.com, which has an account here',
    );
  });
});

describe('what a file leaves out', () => {
  it('is unset with --update, and a store view called none is a value', async () => {
    const t = await server();
    const w = await t.addWorkspace('a', { mode: 'personal' });
    const file = await exportFrom(t);
    await t.storage.workspaces.update(w.id, {
      storeView: 'none',
      storeAdminUrl: 'https://store.example.com/admin',
    });
    const shown = await dry(t, file, { update: true });
    expect(itemOf(shown.body)).toEqual([
      'store view: none -> (not set)',
      'address of the Admin: https://store.example.com/admin -> (not set)',
    ]);
    expect((await apply(t, file, { update: true })).status).toBe(200);
    const after = await t.storage.workspaces.get(w.id);
    expect([after?.storeView, after?.storeAdminUrl]).toEqual([undefined, undefined]);
  });
  const itemOf = (body: { items: { kind: string; details: string[] }[] }) =>
    body.items.find((i) => i.kind === 'workspace')?.details;
});

describe('manifests that were installed', () => {
  it.each([
    ['a byte order mark', `\ufeff${CLAIMS}`],
    ['a joiner in a comment', `${CLAIMS}\n# team \u{1F468}\u200d\u{1F4BB}\n`],
    ['a soft hyphen in a comment', `${CLAIMS}\n# ware\u00adhouse\n`],
  ])('move with %s', async (_what, manifest) => {
    const from = await server();
    const w = await from.addWorkspace('a', { mode: 'personal' });
    const made = await from.api(from.owner, 'POST', '/extensions', { manifest });
    expect([200, 201], made.text).toContain(made.status);
    await from.enableExtension(w.id, made.body.digest);
    const file = await exportFrom(from);
    const t = await server();
    const done = await apply(t, file);
    expect(done.status, done.text).toBe(200);
    expect(await t.storage.extensions.byDigest(made.body.digest)).toBeDefined();
  });

  it('are named when one does not pass any more', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const state = await s.t.storage.config.read();
    const broken = { ...state, manifests: new Map([[s.digest, 'a: [']]) };
    await expect(exportConfig(broken, codeExtensions({}, broken), 1)).rejects.toThrow(
      /Extension "acme-warranty" is not accepted/,
    );
    const t = await server();
    const res = await dry(
      t,
      edit(file, (doc) => (doc.extensions[0].manifest = 'a: [\n')),
    );
    expect(res.status, res.text).toBe(422);
    expect(res.body.error.message).toMatch(/Extension "acme-warranty" is not accepted/);
    const long = edit(file, (doc) => (doc.extensions[0].manifest = 'x'.repeat(600_000)));
    expect((await dry(t, long)).body.error.message).toContain('(extension "acme-warranty")');
  });
});

describe('what a grant gets', () => {
  it('keeps packs the workspace does not have, and says that a later switch gives them', async () => {
    const from = await server();
    const w = await from.addWorkspace('a', { mode: 'personal', packs: ['orders', 'catalog'] });
    const userId = await from.addUser('Bo');
    await from.addGrant(w.id, userId, { packs: ['orders', 'catalog'] });
    await from.storage.workspaces.update(w.id, { packs: ['orders'] });
    const file = await exportFrom(from);
    const t = await server();
    const done = await apply(t, file);
    expect(done.status, done.text).toBe(200);
    const grant = done.body.items.find((i: { kind: string }) => i.kind === 'grant');
    expect(grant.details.join('\n')).toMatch(/packs the workspace does not have: catalog \(kept/);
    expect(done.body.wider.join('\n')).toMatch(/grant .* on a: new, with catalog kept for later/);
    const moved = JSON.parse(await exportFrom(t)).grants[0].packs;
    expect([...moved].sort()).toEqual(['catalog', 'orders']);

    // A grant that gets such a pack says so where the flag is asked for.
    const a = (await t.storage.workspaces.bySlug('a'))?.id as string;
    const held = (await t.storage.grants.list({ workspaceId: a })).items[0];
    await t.storage.grants.update(held?.id ?? '', { packs: ['orders'] });
    const changed = await dry(t, file, { update: true });
    expect(changed.body.wider.join('\n')).toMatch(
      /grant .* on a: more packs \(catalog\), with catalog kept for later/,
    );
    await t.storage.grants.update(held?.id ?? '', { packs: ['orders', 'catalog'] });

    // The workspace gets the pack from a file: the plan says whom that reaches.
    const more = edit(file, (doc) => (doc.workspaces[0].packs = ['catalog', 'orders']));
    const shown = await dry(t, more, { update: true });
    expect(shown.body.wider.join('\n')).toMatch(/workspace a: more packs \(catalog\), which reaches user/);
  });

  it('gets no extension that runs here with other content under the same version', async () => {
    const s = await source();
    const file = await exportFrom(s.t);
    const t = await server();
    await enterCredential(t, s.credential?.name ?? '');
    const storeId = (await t.storage.stores.byName('harbor'))?.id as string;
    const credentialId = (await t.storage.credentials.list()).items[0]?.id as string;
    const w = await t.addWorkspace('harbor', { storeId, credentialId });
    await t.enableExtension(
      w.id,
      await t.addExtension(CLAIMS.replace('title: List jobs', 'title: List all jobs')),
    );
    const done = await apply(t, file);
    expect(done.status, done.text).toBe(200);
    expect(done.body.missing.join('\n')).toMatch(
      /grant .* on harbor: extension acme-warranty has another version or content there, so not granted/,
    );
    const grants = await t.storage.grants.list({ workspaceId: w.id });
    expect(grants.items.flatMap((g) => g.extensions)).toEqual([]);
  });
});

describe('an import stays within what an export holds', () => {
  it('is refused in the plan when the server would end over a cap', async () => {
    const from = await server();
    for (let i = 0; i < 60; i++) await from.addStore(`a${i}`, `https://a${i}.example.com`);
    const file = await exportFrom(from);
    const to = await server();
    for (let i = 0; i < 60; i++) await to.addStore(`b${i}`, `https://b${i}.example.com`);
    const before = await snapshot(to);
    const res = await dry(to, file);
    expect(res.status, res.text).toBe(422);
    expect(res.body.error.message).toMatch(/more stores \(at most 100\)/);
    expect(await snapshot(to)).toEqual(before);
  });

  it('asks for no credential that is here, where the store is skipped', async () => {
    const from = await server();
    const storeId = await from.addStore('harbor');
    const credentialId = await from.addCredential(storeId);
    await from.addWorkspace('harbor', { storeId, credentialId });
    const file = await exportFrom(from);
    const t = await server();
    const other = await t.addStore('harbor', 'https://staging.example.com');
    await t.addCredential(other);
    const shown = await dry(t, file);
    expect(shown.body.missing).toEqual([
      'store harbor: has another address here, so nothing that uses it is imported',
    ]);
  });
});
