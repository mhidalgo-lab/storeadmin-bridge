// SPDX-License-Identifier: Apache-2.0
// A configuration moves from one server to another (ADR-0031): what the file holds and never holds, what an import
// changes and refuses, and that a hostile file changes nothing.
import { afterEach, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import type { CodeExtensions } from '../src/config-transfer/code.ts';
import { exportConfig } from '../src/config-transfer/export.ts';
import { CONFIG_FILE_MAX_BYTES, parseConfigFile } from '../src/config-transfer/format.ts';
import { planImport } from '../src/config-transfer/import.ts';
import { type AdminApp, adminApp } from './admin-harness.ts';
import { SECRETS, type TestOptions } from './helpers.ts';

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
    expect(admin.status, admin.text).toBe(200);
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
  const DIGEST = `sha256:${'a'.repeat(64)}`;
  const withCode = (file: string) =>
    edit(file, (doc) => {
      doc.workspaces[0].codeExtensions = [{ id: 'acme-code', digest: DIGEST, writes: false }];
      doc.grants[0].extensions = ['acme-code', 'acme-warranty'];
    });

  it('names one that is not deployed, and switches nothing of it on', async () => {
    const s = await source();
    const file = withCode(await exportFrom(s.t));
    const shown = await dry(s.t, file, { update: true });
    expect(shown.status, shown.text).toBe(200);
    expect(shown.body.missing).toContain(
      `code extension acme-code of workspace harbor (${DIGEST}): not deployed here`,
    );
    expect(shown.body.items.filter((i: { action: string }) => i.action !== 'unchanged')).toEqual([]);
  });

  it('writes a code version by id and digest only', async () => {
    const s = await source();
    const code: CodeExtensions = { isCode: (d) => d === s.digest, has: () => false, deployed: () => false };
    const { file } = exportConfig(await s.t.storage.config.read(), code, 1);
    const doc = JSON.parse(file);
    expect(doc.extensions).toEqual([]);
    expect(doc.workspaces[0].codeExtensions).toEqual([
      { id: 'acme-warranty', digest: s.digest, writes: false },
    ]);
    expect(file).not.toContain('operations');

    // Deployed on the other side (and so recorded in its library): switched on, with the flag.
    const t = await server();
    await t.addExtension(CLAIMS);
    await enterCredential(t, s.credential?.name ?? '');
    const here: CodeExtensions = {
      isCode: (d) => d === s.digest,
      has: () => true,
      deployed: (id, digest) => id === 'acme-warranty' && digest === s.digest,
    };
    const { plan, changes } = await planImport({
      deps: t.deps,
      doc: parseConfigFile(file),
      state: await t.storage.config.read(),
      code: here,
      update: false,
      now: 1,
      audit: (extra) => ({ at: 1, kind: 'admin', action: 'config.import', outcome: 'ok', ...extra }),
    });
    expect(plan.wider).toContain('workspace harbor: extension acme-warranty switched on (1.0.0)');
    expect(changes.pins).toMatchObject([{ extensionId: 'acme-warranty', digest: s.digest }]);
    expect(changes.grants[0]?.extensions).toEqual(['acme-warranty']);
  });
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
      'bidi in a manifest': edit(file, (d) => (d.extensions[0].manifest += `# \u202e\n`)),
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
