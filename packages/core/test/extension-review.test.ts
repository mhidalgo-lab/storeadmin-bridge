// SPDX-License-Identifier: Apache-2.0
// What the review and the security audit of extensions found, one test for each.
import { describe, expect, it } from 'vitest';
import { draftManifest, forTerminal, parseExtension, runFixtures } from '../src/index.ts';
import { connectExtension } from './harness/extension.ts';
import type { Handler } from './harness/fake-store.ts';

type Json = Record<string, unknown>;
const TOOL = {
  title: 'Read things',
  description: 'Reads the invented things of the warranty module, for tests.',
  operation: 'a',
  fields: ['id'],
  storeScope: 'global',
};
const manifest = (operation: Json, tool: Json = {}, rest: Json = {}, operations: Json = {}): string =>
  JSON.stringify({
    apiVersion: 'storeadmin-bridge/v1',
    id: 'x',
    version: '1.0.0',
    title: 'Things (unofficial)',
    operations: { a: operation, ...operations },
    tools: { t: { ...TOOL, ...tool } },
    ...rest,
  });
const acme =
  (status: number, body: unknown): Handler =>
  (r) =>
    r.path.includes('/V1/acme/') ? [status, body] : undefined;
const THINGS = 'GET /V1/acme/things';
const SEARCH = { rest: THINGS, search: {} };
const errorsOf = async (text: string) => (await parseExtension(text)).errors.join('\n');
const query = (fields: string, title = 'items'): Json => ({
  graphql: `query { products { ${title} { ${fields} } } }`,
  answer: { rows: 'data.products.items' },
});
const lookup = (label: string): [Json, Json] => [
  { lookups: { id: { operation: 'b', key: 'id', label } } },
  { b: { rest: 'GET /V1/acme/people' } },
];

describe('what a reviewer must be able to see', () => {
  it('refuses characters in a query that would change the terminal', async () => {
    expect(await errorsOf(manifest(query('sku \u001b[2J')))).toMatch(/graphql: contains characters/);
    expect(await errorsOf(manifest(query('sku \u200b')))).toMatch(/graphql: contains characters/);
    expect(await errorsOf(manifest(query('sku\n\tname'), { fields: ['sku'] }))).toBe('');
  });

  it('writes out the control characters of names it repeats', async () => {
    const e = await errorsOf(manifest(SEARCH, {}, { 'evil\u001b[2J': 1 }));
    expect(e).toContain('evil<U+001B>[2J');
    const { extension } = await parseExtension(manifest(SEARCH));
    if (extension === undefined) throw new Error('refused');
    const r = await runFixtures(extension, '{"cases":[{"name":"x","tool":"no\\u001b[2J"}]}');
    expect(r.cases[0]?.failures).toEqual(['there is no tool "no<U+001B>[2J"']);
    expect(forTerminal('a\nb\u009bc')).toBe('a\nb<U+009B>c');
  });

  it('refuses a query that renames fields, but not one with arguments', async () => {
    expect(await errorsOf(manifest(query('title: email')))).toMatch(/may not rename fields/);
    expect(await errorsOf(manifest(query('id', 'items: customers')))).toMatch(/may not rename fields/);
    expect(await errorsOf(manifest(query('id', 'items(filter: { a: 1 })')))).toBe('');
  });

  it('says which key of an operation is wrong', async () => {
    expect(await errorsOf(manifest({ rest: THINGS, search: 'TODO' }))).toMatch(/^operations\.a\.search: /);
    expect(await errorsOf(manifest({ rest: THINGS, serch: {} }))).toMatch(/operations\.a: .*"serch"/);
  });
});

it.each(['analytics/link', 'passkey/credentials', 'customers/{id}/password/resetLinkToken/{code}'])(
  'refuses %s, which hands out or tests access',
  async (path) => {
    const params = Object.fromEntries(
      [...path.matchAll(/\{(\w+)\}/g)].map((m) => [m[1], { type: 'string' }]),
    );
    expect(await errorsOf(manifest({ rest: `GET /V1/${path}`, params }))).toMatch(/path is not allowed/);
  },
);

describe('customer data', () => {
  it.each(['email', 'customer.name', 'api_token', 'reference', 'preferred_contact', 'default_value'])(
    'cannot leave as the report of a failure in "%s"',
    async (error) => {
      expect(await errorsOf(manifest({ rest: THINGS, answer: { error } }))).toMatch(/answer\.error/);
    },
  );

  it.each(['error', 'result.errorCode', 'failure_reason'])('may be a failure in "%s"', async (error) => {
    expect(await errorsOf(manifest({ rest: THINGS, answer: { error } }))).toBe('');
  });

  it.each(['billing.city', 'comment', 'email_address'])('cannot be the label "%s"', async (label) => {
    expect(await errorsOf(manifest(SEARCH, {}, ...lookup(label)))).toMatch(/cannot be a label/);
  });

  it('gives a warning for the label "name"', async () => {
    const r = await parseExtension(manifest(SEARCH, {}, ...lookup('name')));
    expect(r.errors).toEqual([]);
    expect(r.warnings.join()).toMatch(/lookups\.id: "name" may be personal data/);
  });

  it('is not searched by: names that identify a person, and those that the author marks', async () => {
    const op = {
      rest: THINGS,
      search: { customer_name: ['like'], email_address: ['eq'], city: ['eq'], remark: ['like'] },
    };
    const open = await parseExtension(manifest(op));
    expect(open.warnings.join()).toMatch(/: city can be searched by/);
    const text = manifest(op, { personalData: ['city', 'remark'] });
    expect((await parseExtension(text)).warnings.join()).not.toMatch(/city/);
    const t = await connectExtension({ manifest: text, answer: acme(200, { items: [] }) });
    for (const arg of ['customer_name_contains', 'email_address', 'city', 'remark_contains']) {
      const r = await t.call('x_t', { [arg]: 'x' });
      expect([arg, r.text]).toEqual([arg, expect.stringContaining('does not allow customer data')]);
      expect(r.requests).toHaveLength(0);
    }
  });

  it.each(['protect_code', 'confirmation', 'consumer_key'])('knows that %s is a secret', async (field) => {
    expect(await errorsOf(manifest(SEARCH, { fields: [field] }))).toMatch(/look like secrets/);
  });
});

describe('reading answers', () => {
  it('asks for the total where the manifest says it is', async () => {
    const t = await connectExtension({
      manifest: manifest({ ...SEARCH, answer: { total: 'meta.count' } }),
      answer: acme(200, { items: [{ id: 1 }, { id: 2 }], meta: { count: 57 } }),
    });
    const r = await t.call('x_t', { limit: 2 });
    expect(r.requests[0]?.query.has('fields')).toBe(false);
    expect(r.structured['total']).toBe(57);
  });

  it('reports a paged answer that is not a list as unexpected', async () => {
    const op = {
      rest: 'GET /V1/acme/p/{page}/{limit}',
      params: { page: { use: 'page' }, limit: { use: 'limit' } },
    };
    const wrong = await connectExtension({ manifest: manifest(op), answer: acme(200, { items: [] }) });
    expect((await wrong.call('x_t')).text).toMatch(/^SAB_UPSTREAM_ERROR/);
    // The numbers in the path are the server's: no record of the caller is missing.
    const broken = await connectExtension({ manifest: manifest(op), answer: acme(404, { message: 'No.' }) });
    expect((await broken.call('x_t')).text).toMatch(/^SAB_UPSTREAM_REJECTED: .*could not build this page/);
  });

  it('reads the labels of the store view that was asked for', async () => {
    const text = manifest(
      SEARCH,
      {},
      { lookups: { id: { operation: 'b', key: 'id', label: 'label' } } },
      { b: { rest: 'GET /V1/acme/labels', params: { store: { use: 'store_view', in: 'query' } } } },
    );
    const t = await connectExtension({
      manifest: text,
      answer: (r) =>
        r.path.endsWith('/labels')
          ? [200, [{ id: 1, label: `view ${r.query.get('store')}` }]]
          : r.path === '/rest/fr/V1/store/storeViews'
            ? [200, [{ id: 2, code: 'fr' }]]
            : acme(200, { items: [{ id: 1 }], total_count: 1 })(r),
    });
    expect(t.pack.tools[0]?.cost).toBe(3);
    const r = await t.call('x_t', { store_view: 'fr' });
    expect(r.structured['items']).toEqual([{ id: 1, id_label: 'view 2' }]);
    expect(r.requests).toHaveLength(3);
  });

  it('says when long HTML was cut before it was read', async () => {
    const content = `${'<b class="x"></b>'.repeat(5_000)}THE-END`;
    const t = await connectExtension({
      manifest: manifest({ rest: THINGS }, { fields: ['content'] }),
      answer: acme(200, { content }),
    });
    const r = await t.call('x_t');
    expect(r.text).not.toContain('THE-END');
    expect(r.text).toContain('Shortened: content.');
  });

  it('shows a list of plain values', async () => {
    const t = await connectExtension({
      manifest: manifest({ rest: THINGS }, { fields: ['value'] }),
      answer: acme(200, ['alpha', 7]),
    });
    expect((await t.call('x_t')).structured['items']).toEqual([{ value: 'alpha' }, { value: 7 }]);
  });

  it('takes a group without rows, which PHP writes as []', async () => {
    const t = await connectExtension({
      manifest: manifest({ rest: THINGS, answer: { keyed: true } }),
      answer: acme(200, [{ a: { id: 1 } }, []]),
    });
    expect((await t.call('x_t')).structured['items']).toEqual([{ id: 1 }]);
  });
});

it('drafts an argument name that is accepted when it had to be cut', () => {
  const name = `${'a'.repeat(33)}_bcd`;
  const draft = draftManifest(
    {
      paths: {
        '/V1/acme/x': { get: { tags: ['acmeX'], parameters: [{ name, in: 'query', type: 'string' }] } },
      },
    },
    ['Acme_X'],
    'Acme_X',
  );
  expect(draft?.text).toContain(`argument: ${'a'.repeat(33)} }`);
});
