// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { extensionPack, parseExtension, RegistryError, ToolRegistry } from '../src/index.ts';
import { CLAIMS, connectExtension } from './harness/extension.ts';
import { type Handler, search } from './harness/fake-store.ts';

type Row = Record<string, unknown>;
const CLAIM_ROWS: Row[] = Array.from({ length: 30 }, (_, i) => ({
  id: i + 1,
  status: (i % 2) + 1,
  store_id: (i % 2) + 1,
  sku: `S-${i}`,
  email: `ada${i}@example.com`,
  owner: { name: `Ada ${i}`, password_hash: 'never-shown' },
  created_at: `2026-01-${String(i + 1).padStart(2, '0')} 10:00:00`,
}));
const shop: Handler = (r) => {
  const path = r.path.replace(/^\/rest(?:\/\w+)?\/V1/, '');
  if (path === '/acme/claims') return search(CLAIM_ROWS, r.query);
  if (path === '/acme/claims/999') return [404, { message: 'No such claim.' }];
  if (path === '/acme/claims/1')
    return [
      200,
      {
        id: 1,
        status: 1,
        store_id: 1,
        text: `<p>${'word '.repeat(100)}</p><script>x</script>`,
        extra: { inner: 'undeclared' },
        parts: [{ sku: 'A', cost: 3 }, { sku: 'B' }],
        internal: 'undeclared',
      },
    ];
  if (path === '/acme/statuses')
    return search(
      [
        { id: 1, label: 'Open' },
        { id: 2, label: 'Closed' },
      ],
      r.query,
    );
  if (path === '/acme/jobs') return [200, { list: Array.from({ length: 45 }, (_, i) => ({ id: i })) }];
  if (path === '/acme/tags') return [200, Array.from({ length: 130 }, (_, i) => ({ id: i }))];
  if (r.path === '/graphql')
    return [
      200,
      { data: { acmeNotes: { items: [{ id: (r.body as { variables: Row }).variables['store'] }] } } },
    ];
  return undefined;
};
const items = (r: { structured: Row }) => r.structured['items'] as Row[];

describe('tools of an extension', () => {
  it('are built from the manifest, with served names in the descriptions too', async () => {
    const { pack } = await connectExtension();
    expect(pack.tools.map((t) => [t.name, t.storeScope, t.cost])).toEqual([
      ['acme_warranty_search_claims', 'filter', 3],
      ['acme_warranty_get_claim', 'check', 3],
      ['acme_warranty_list_jobs', 'hidden', 1],
      ['acme_warranty_list_tags', 'global', 1],
      ['acme_warranty_list_notes', 'filter', 2],
    ]);
    expect(pack.tools[0]?.description).toContain('use acme_warranty_get_claim');
  });

  it('search with declared filters only, page, and add labels', async () => {
    const t = await connectExtension({ answer: shop });
    const args = {
      status: ['1'],
      created_at_from: '2026-01-03',
      created_at_to: '2026-01-20',
      sku_contains: 'S',
    };
    const first = await t.call('acme_warranty_search_claims', { ...args, limit: 4 });
    expect(items(first)[0]).toEqual({ id: 19, status: 1, status_label: 'Open', store_id: 1 });
    expect(first.structured['total']).toBe(9);
    const next = await t.call('acme_warranty_search_claims', {
      ...args,
      cursor: first.structured['nextCursor'],
    });
    expect(items(next)).toHaveLength(4);
    // The labels were kept.
    expect(next.requests.map((q) => q.path)).toEqual(['/rest/V1/acme/claims']);
  });

  it('hide customer data, do not ask for it, and do not search by it', async () => {
    const t = await connectExtension({ answer: shop });
    const r = await t.call('acme_warranty_search_claims');
    expect(r.text).toContain('Customer data is hidden');
    expect(r.requests.at(-1)?.query.get('fields')).not.toMatch(/email|owner/);
    const refused = await t.call('acme_warranty_search_claims', { email: 'ada1@example.com' });
    expect(refused.text).toContain('SAB_INPUT_INVALID');
    expect(refused.requests).toHaveLength(0);

    const open = await connectExtension({ answer: shop, connection: { customerData: true } });
    const shown = await open.call('acme_warranty_search_claims', { email: 'ada1@example.com' });
    expect(items(shown)).toMatchObject([{ email: 'ada1@example.com', owner_name: 'Ada 1' }]);
    expect(JSON.stringify(shown)).not.toContain('never-shown');
  });

  it('narrow a search to the store view, and notice a store that does not', async () => {
    const t = await connectExtension({ answer: shop });
    const r = await t.call('acme_warranty_search_claims', { store_view: 'fr' });
    expect(new Set(items(r).map((x) => x['store_id']))).toEqual(new Set([2]));
    expect(r.text).toContain('store view "fr"');
    const deaf = await connectExtension({
      answer: (q) =>
        q.path.endsWith('/claims') ? [200, { items: CLAIM_ROWS.slice(0, 2), total_count: 2 }] : shop(q),
    });
    const wrong = await deaf.call('acme_warranty_search_claims', { store_view: 'fr' });
    expect(wrong.text).toMatch(/^SAB_UPSTREAM_ERROR: The store did not keep to the store view/);
  });

  it('refuse a record of another store view with the words of a missing one', async () => {
    const t = await connectExtension({ answer: shop });
    expect((await t.call('acme_warranty_get_claim', { claim_id: 1, store_view: 'default' })).isError).toBe(
      false,
    );
    const other = await t.call('acme_warranty_get_claim', { claim_id: 1, store_view: 'fr' });
    const none = await t.call('acme_warranty_get_claim', { claim_id: 999, store_view: 'fr' });
    expect(other.text).toContain('SAB_NOT_FOUND');
    expect(other.text).toBe(none.text);
  });

  it('show a record: long text apart and without markup, and nothing that is not declared', async () => {
    const r = await (await connectExtension({ answer: shop })).call('acme_warranty_get_claim', {
      claim_id: 1,
    });
    expect(r.structured['record']).toMatchObject({
      status_label: 'Open',
      extra: null,
      parts_sku: ['A', 'B'],
    });
    expect(r.text).toContain('source="acme_warranty_get_claim text"');
    expect(r.text).toMatch(/Not shown: extra/);
    expect(JSON.stringify(r)).not.toMatch(/undeclared|<\/?[a-z]+>/i);
  });

  it('page a list that the store does not page, and say when one was cut', async () => {
    const t = await connectExtension({ answer: shop });
    const first = await t.call('acme_warranty_list_jobs', { limit: 40 });
    expect(items(first)).toHaveLength(40);
    const rest = await t.call('acme_warranty_list_jobs', { cursor: first.structured['nextCursor'] });
    expect(items(rest).map((x) => x['id'])).toEqual([40, 41, 42, 43, 44]);
    const bare = await t.call('acme_warranty_list_tags');
    expect(items(bare)).toHaveLength(100);
    expect(bare.text).toContain('Only the first 100 of 130 rows were read.');
  });

  it('fill in the store view of a GraphQL query, 0 for all', async () => {
    const t = await connectExtension({ answer: shop });
    expect(items(await t.call('acme_warranty_list_notes'))).toMatchObject([{ id: 0 }]);
    expect(items(await t.call('acme_warranty_list_notes', { store_view: 'fr' }))).toMatchObject([{ id: 2 }]);
  });

  it('answer without labels when their list cannot be read', async () => {
    const t = await connectExtension({
      answer: (q) => (q.path.endsWith('/statuses') ? [403, { message: 'no' }] : shop(q)),
    });
    const r = await t.call('acme_warranty_get_claim', { claim_id: 1 });
    expect(r.structured['record']).toMatchObject({ status: 1, status_label: null });
    expect(r.text).toContain('labels of status could not be read (SAB_UPSTREAM_FORBIDDEN)');
  });
});

describe('switches and requirements', () => {
  const reads = ['/V1/acme/claims', '/V1/acme/claims/{}', '/V1/acme/jobs', '/V1/acme/tags'];

  it('offer nothing until the connection names the extension, but suggest it when its module is there', async () => {
    const t = await connectExtension({ on: false, profile: { modules: ['Acme_Warranty'] } });
    expect(t.toolset.offered().some((x) => x.pack === 'acme-warranty')).toBe(false);
    expect(t.toolset.suggested({ platform: 'self-managed', extensions: [] } as never)).toMatchObject([
      { id: 'acme-warranty', found: ['Acme_Warranty'] },
    ]);
    expect((await t.call('acme_warranty_list_jobs')).text).toContain('add it to the extensions');
  });

  it.each([
    ['everything is there', { modules: ['Acme_Warranty'], reads }, 5, undefined],
    ['nothing is known', {}, 5, undefined],
    [
      'the module is not installed',
      { modules: ['Other_One'], reads: [] },
      0,
      /does not have the module Acme_Warranty/,
    ],
    ['the credential may not', { modules: ['Acme_Warranty'], reads: reads.slice(2) }, 3, /no permission/],
    // The queries of GraphQL are not listed anywhere: the module decides.
    ['only GraphQL could answer', { modules: ['Other_One'] }, 4, /does not have the module/],
  ])('know what works when %s', async (_what, profile, offered, reason) => {
    const t = await connectExtension({ profile });
    expect(t.toolset.offered().filter((x) => x.pack === 'acme-warranty')).toHaveLength(offered);
    const [state] = t.toolset.extensions({
      name: 'fake',
      extensions: ['acme-warranty'],
      platform: 'self-managed',
      credential: {},
    } as never);
    if (reason === undefined) expect(state?.reason).toBeUndefined();
    else expect(state?.reason).toMatch(reason);
  });
});

describe('a manifest as text', () => {
  it('has a digest of what it says, not of how it is written', async () => {
    const of = async (text: string) => (await parseExtension(text)).extension?.digest;
    const digest = await of(CLAIMS);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await of(`# a comment\n${CLAIMS}`)).toBe(digest);
    expect(
      await of(CLAIMS.replace('id: acme-warranty\nversion: 1.0.0', 'version: 1.0.0\nid: acme-warranty')),
    ).toBe(digest);
    expect(await of(CLAIMS.replace('For one claim', 'For a claim'))).not.toBe(digest);
  });

  it.each([
    ['an anchor and an alias', CLAIMS.replace('[id, body]', '&a [id, body]'), /anchor/],
    ['a tag', CLAIMS.replace('1.0.0', '!!str 1.0.0'), /tag/],
    ['an unknown tag', CLAIMS.replace('1.0.0', '!js 1.0.0'), /not plain YAML/],
    ['a key that appears twice', `${CLAIMS}\nid: other`, /not plain YAML/],
    ['a second document', `${CLAIMS}\n---\nid: other`, /not plain YAML/],
    ['a list', '[1, 2]', /no keys/],
    ['too much text', `${CLAIMS}#${'x'.repeat(140_000)}`, /larger than/],
    ['deep nesting', 'a: '.concat('['.repeat(60_000)), /YAML/],
    [
      'a terminal sequence',
      CLAIMS.replace('Lists every job', '"Lists \\e[2J every job').replace(
        'module, for tests.\n    operation: jobs',
        'module, for tests."\n    operation: jobs',
      ),
      /cannot see/,
    ],
    [
      'an argument of the server',
      CLAIMS.replace('argument: claim_id', 'argument: store_view'),
      /belongs to the server/,
    ],
    ['a secret as a label', CLAIMS.replace('label: label', 'label: api_token'), /secret/],
    ['a person as a label', CLAIMS.replace('label: label', 'label: customer_email'), /personal data/],
    ['two fields with one name', CLAIMS.replace('parts.sku]', 'parts.sku, parts_sku]'), /shown as parts_sku/],
    [
      'a field with the name of a label',
      CLAIMS.replace('parts.sku]', 'status_label]'),
      /shown as status_label/,
    ],
    ['a prototype', CLAIMS.replace('parts.sku]', '__proto__]'), /field name/],
  ])('is refused with %s', async (_what, text, message) => {
    const r = await parseExtension(text);
    expect(r.extension).toBeUndefined();
    expect(r.errors.join('\n')).toMatch(message);
  });

  it('cannot take a tool that exists, and then adds none', async () => {
    const { extension } = await parseExtension(CLAIMS);
    if (extension === undefined) throw new Error('refused');
    const pack = extensionPack(extension);
    const last = { ...(pack.tools.at(-1) as (typeof pack.tools)[number]), pack: 'other' };
    const registry = new ToolRegistry().registerPack({
      id: 'other',
      title: 'Other',
      byDefault: true,
      tools: [last],
    });
    expect(() => registry.registerPack(pack)).toThrow(RegistryError);
    expect(registry.list()).toHaveLength(1);
    expect(registry.pack('acme-warranty')).toBeUndefined();
  });
});
