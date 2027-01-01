// SPDX-License-Identifier: Apache-2.0
// An extension from install to uninstall: what a person sees before a change, and that a change names exact versions.
import { MAX_CATALOGUE_CHARS } from '@storeadmin-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAIMS } from '../../core/test/harness/extension.ts';
import { type AdminApp, adminApp, bulky } from './admin-harness.ts';
import { call, listTools } from './helpers.ts';

let t: AdminApp;
afterEach(() => t.close());

/** Version 1.1.0: one tool less, one more, a new path, and other fields and customer data. */
const NEXT = CLAIMS.replace('version: 1.0.0', 'version: 1.1.0')
  .replace('rest: GET /V1/acme/jobs,', 'rest: GET /V1/acme/tasks,')
  .replace('  list_tags:\n    title: List tags', '  list_labels:\n    title: List tags')
  .replace(
    'fields: [id, status, store_id, email, owner.name]',
    'fields: [id, status, store_id, email, owner.name, sku]',
  )
  .replace('personalData: [email, owner.name]', 'personalData: [sku]')
  .replace('storeScope: { check: store_id }', 'storeScope: hidden')
  .replace('Lists every job of the warranty module', 'Lists each job of the warranty module');

async function setup() {
  t = await adminApp();
  const p = await t.person('harbor', { customerData: false });
  const install = async (manifest: string) =>
    (await t.api(t.owner, 'POST', '/extensions', { manifest })).body.digest as string;
  const on = `/workspaces/${p.workspace.id}/extensions`;
  const set = (digest: string, expect_: string | null, id = 'acme-warranty') =>
    t.api(t.admin, 'PUT', `${on}/${id}`, { digest, expect: expect_ });
  const tools = async () =>
    ((await (await t.post('harbor', p.token, listTools)).text()).match(/acme_warranty_\w+/g) ?? []).sort();
  return { p, install, on, set, tools };
}

describe('installed extensions', () => {
  it('turns nothing on, and shows everything it can reach', async () => {
    const s = await setup();
    const digest = await s.install(CLAIMS);
    expect(await s.tools()).toEqual([]);
    const shown = (await t.api(t.admin, 'GET', `/extensions/${digest}`)).body;
    expect(shown).toMatchObject({ extensionId: 'acme-warranty', version: '1.0.0', digest, manifest: CLAIMS });
    expect(shown.operations.map((o: { request: string }) => o.request)).toContain('GET /V1/acme/claims/{id}');
    expect(shown.tools[0]).toMatchObject({
      name: 'acme_warranty_search_claims',
      fields: ['id', 'status', 'store_id', 'email', 'owner.name', 'status_label'],
      personalData: ['email', 'owner.name'],
      storeScope: 'filter store_id',
    });
    expect(shown.characters).toBeGreaterThan(500);
    const list = await t.api(t.admin, 'GET', '/extensions');
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].manifest).toBeUndefined();
    expect((await t.audit())[0]).toMatchObject({
      action: 'extension.install',
      extensionId: 'acme-warranty',
      extensionVersion: '1.0.0',
      extensionDigest: digest,
    });
  });

  it('returns why a manifest is refused, with control characters written out', async () => {
    await setup();
    const res = await t.api(t.owner, 'POST', '/extensions', {
      manifest: CLAIMS.replace('rest: GET /V1/acme/statuses', 'rest: DELETE /V1/acme/statuses'),
    });
    expect(res.status).toBe(422);
    expect(res.body.error.errors.length).toBeGreaterThan(0);
    const hidden = await t.api(t.owner, 'POST', '/extensions', {
      manifest: CLAIMS.replace('title: Search claims', 'title: "Search\\u202e claims\\u0007"'),
    });
    expect(hidden.status).toBe(422);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: none may come back
    expect(JSON.stringify(hidden.body.error.errors)).not.toMatch(/[\u0007\u202e]/);
  });

  it('refuses another text under a version that is installed', async () => {
    const s = await setup();
    await s.install(CLAIMS);
    const again = await t.api(t.owner, 'POST', '/extensions', {
      manifest: CLAIMS.replace('title: List jobs', 'title: List all jobs'),
    });
    expect(again.status, again.text).toBe(409);
  });
});

describe('an extension of a workspace', () => {
  it('is enabled, updated, rolled back and disabled, each by exact digest', async () => {
    const s = await setup();
    const one = await s.install(CLAIMS);
    const two = await s.install(NEXT);

    expect((await s.set(one, two)).status).toBe(409);
    expect((await s.set(one, null)).status).toBe(200);
    // Switched on for the workspace, given to nobody.
    expect(await s.tools()).toEqual([]);
    await t.api(t.admin, 'PATCH', `/grants/${s.p.grant.id}`, { extensions: ['acme-warranty'] });
    expect(await s.tools()).toContain('acme_warranty_list_tags');

    expect((await s.set(two, null)).status).toBe(409);
    expect((await s.set(one, one)).status).toBe(409);
    const updated = await s.set(two, one);
    expect(updated.body).toMatchObject({ digest: two, previousDigest: one, version: '1.1.0' });
    expect(await s.tools()).toContain('acme_warranty_list_labels');
    // Uninstall is refused while it is used, or is the one to go back to.
    expect((await t.api(t.owner, 'DELETE', `/extensions/${one}`)).status).toBe(409);
    expect((await t.api(t.owner, 'DELETE', `/extensions/${two}`)).status).toBe(409);

    expect((await s.set(one, two)).body).toMatchObject({ digest: one, previousDigest: two });
    expect((await t.api(t.admin, 'DELETE', `${s.on}/acme-warranty`)).status).toBe(204);
    expect(await s.tools()).toEqual([]);
    expect((await t.storage.grants.get(s.p.grant.id))?.extensions).toEqual([]);

    const rows = (await t.audit()).filter((r) => r.outcome === 'ok' && r.action.startsWith('extension.'));
    expect(rows.map((r) => [r.action, r.extensionVersion, r.extensionDigest, r.previousDigest])).toEqual([
      ['extension.disable', '1.0.0', one, two],
      ['extension.rollback', '1.0.0', one, two],
      ['extension.update', '1.1.0', two, one],
      ['extension.enable', '1.0.0', one, undefined],
      ['extension.install', '1.1.0', two, undefined],
      ['extension.install', '1.0.0', one, undefined],
    ]);
  });

  it('takes a digest of this extension only, never a version or "latest"', async () => {
    const s = await setup();
    const one = await s.install(CLAIMS);
    for (const digest of ['latest', '1.0.0', undefined])
      expect((await t.api(t.admin, 'PUT', `${s.on}/acme-warranty`, { digest, expect: null })).status).toBe(
        400,
      );
    expect((await s.set(one, null, 'acme-other')).status).toBe(422);
    expect((await s.set(`sha256:${'0'.repeat(64)}`, null)).status).toBe(404);
  });

  it('says what a change makes different, before it is made', async () => {
    const s = await setup();
    const one = await s.install(CLAIMS);
    const two = await s.install(NEXT);
    const first = (await t.api(t.admin, 'GET', `${s.on}/preview?digest=${one}`)).body;
    expect(first.from).toBeUndefined();
    expect(first.tools.added).toHaveLength(5);
    expect(first.catalogue.after).toBeGreaterThan(first.catalogue.before);

    await s.set(one, null);
    const diff = (await t.api(t.admin, 'GET', `${s.on}/preview?digest=${two}`)).body;
    expect(diff.from).toEqual({ version: '1.0.0', digest: one });
    expect(diff.tools).toMatchObject({
      added: ['acme_warranty_list_labels'],
      removed: ['acme_warranty_list_tags'],
    });
    expect(diff.tools.changed.map((c: { name: string }) => c.name)).toEqual([
      'acme_warranty_search_claims',
      'acme_warranty_get_claim',
      'acme_warranty_list_jobs',
    ]);
    expect(diff.paths).toEqual({ added: ['GET /V1/acme/tasks'], removed: ['GET /V1/acme/jobs'] });
    expect(diff.fields.added).toContain('acme_warranty_search_claims.sku');
    expect(diff.personalData).toEqual({
      added: ['acme_warranty_search_claims.sku'],
      unmarked: ['acme_warranty_search_claims.email', 'acme_warranty_search_claims.owner.name'],
    });
    expect(diff.scope).toContainEqual({
      tool: 'acme_warranty_get_claim',
      from: 'check store_id',
      to: 'hidden',
    });
    expect(diff.descriptions.map((d: { text: string }) => d.text).join()).toContain('Lists each job');
    expect(diff.catalogue.limit).toBe(MAX_CATALOGUE_CHARS);
    // A preview changes nothing.
    expect((await t.storage.workspaceExtensions.list(s.p.workspace.id))[0]?.digest).toBe(one);
  });

  it('says what changes around a tool: what it needs, and what is read before a change', async () => {
    const s = await setup();
    const manifest = (version: string, head = '', answer = '') => `apiVersion: storeadmin-bridge/v1
id: demo
version: ${version}
title: Demo, unofficial
${head}operations:
  read:
    rest: GET /V1/demo/{id}
    params: { id: { type: integer } }
${answer}  close:
    rest: PUT /V1/demo/{id}/close
    params: { id: { type: integer } }
    body: { note.text: { type: string } }
tools:
  close:
    title: Close demo
    description: Close one demo record of the store, named by its id.
    operation: close
    fields: [status]
    storeScope: hidden
    write: { scope: all, before: read }
`;
    const one = await s.install(manifest('1.0.0'));
    const two = await s.install(
      manifest(
        '2.0.0',
        'requires: { modules: [Vendor_Other] }\nplatforms: [self-managed]\n',
        '    answer: { error: failed_reason }\n',
      ),
    );
    expect((await s.set(one, null, 'demo')).status).toBe(200);
    const diff = (
      await t.api(t.admin, 'GET', `${s.on.replace('acme-warranty', 'demo')}/preview?digest=${two}`)
    ).body;
    expect(diff.extension).toEqual(['requires', 'platforms']);
    expect(diff.tools.changed).toEqual([{ name: 'demo_close', what: ['what it reads before the change'] }]);
  });

  it('shows the changes of another version apart, and marks them', async () => {
    const s = await setup();
    const one = await s.install(CLAIMS);
    const two = await s.install(
      CLAIMS.replace('version: 1.0.0', 'version: 1.2.0')
        .replace(
          'lookups:',
          '  close:\n    rest: POST /V1/acme/claims/{id}/close\n    params: { id: { type: integer, argument: claim_id } }\n    body: { reason: { value: done } }\nlookups:',
        )
        .concat(
          '  close_claim:\n    title: Close a claim\n    description: Closes one warranty claim by its id, after a person approved.\n    operation: close\n    storeScope: hidden\n    write: { scope: all, irreversible: true }\n',
        ),
    );
    await s.set(one, null);
    const diff = (await t.api(t.admin, 'GET', `${s.on}/preview?digest=${two}`)).body;
    expect(diff.writes).toEqual([
      {
        tool: 'acme_warranty_close_claim',
        new: true,
        what: 'POST /V1/acme/claims/{id}/close, in the whole store; sends reason (always "done"); shows no present state; cannot be taken back',
      },
    ]);
    const shown = (await t.api(t.admin, 'GET', `/extensions/${two}`)).body;
    expect(
      shown.tools.find((x: { name: string }) => x.name === 'acme_warranty_close_claim').write,
    ).toMatchObject({
      request: 'POST /V1/acme/claims/{id}/close',
      body: [{ path: 'reason', source: 'always "done"' }],
      irreversible: true,
    });
  });

  it('is refused when the tool list would grow over the limit, by extension or by pack', async () => {
    const s = await setup();
    await t.api(t.admin, 'PATCH', `/workspaces/${s.p.workspace.id}`, { packs: [] });
    let on = 0;
    let last: { status: number; text: string } | undefined;
    for (let i = 0; i < 8; i++) {
      const id = `acme-bulk${i}`;
      const res = await s.set(await s.install(bulky(id)), null, id);
      last = res;
      if (res.status !== 200) break;
      on++;
    }
    expect(last?.status, last?.text).toBe(409);
    expect(last?.text).toContain(String(MAX_CATALOGUE_CHARS));
    expect(await t.storage.workspaceExtensions.list(s.p.workspace.id)).toHaveLength(on);
    // Fill what is left so that the packs no longer fit.
    for (let tools = 19; tools > 0; tools--) {
      const id = `acme-rest${tools}`;
      await s.set(await s.install(bulky(id, tools)), null, id);
    }
    const packs = await t.api(t.admin, 'PATCH', `/workspaces/${s.p.workspace.id}`, {
      packs: ['catalog', 'orders', 'stock', 'diagnostics'],
    });
    expect(packs.status, packs.text).toBe(409);
  });

  it('needs an owner for customer data, on the workspace and on the grant', async () => {
    const s = await setup();
    const ws = `/workspaces/${s.p.workspace.id}`;
    expect((await t.api(t.admin, 'PATCH', ws, { customerData: true })).status).toBe(403);
    expect((await t.api(t.owner, 'PATCH', ws, { customerData: true })).status).toBe(200);
    expect((await t.api(t.admin, 'PATCH', `/grants/${s.p.grant.id}`, { customerData: true })).status).toBe(
      403,
    );
    expect((await t.api(t.owner, 'PATCH', `/grants/${s.p.grant.id}`, { customerData: true })).status).toBe(
      200,
    );
    expect((await t.api(t.admin, 'PATCH', ws, { customerData: false })).status).toBe(200);
    expect((await t.post('harbor', s.p.token, call('whoami'))).status).toBe(200);
  });
});
