// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noExplicitAny: tests reach into any part of the manifest to break it.
// biome-ignore-all lint/suspicious/noAssignInExpressions: each row of the table is one small change.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { defineOperation, graphqlProblem, parseManifest, servedName, toolArguments } from '../src/index.ts';
import { fuzz, fuzzTimeout } from './fuzz.ts';

type Json = Record<string, unknown>;
/** A small valid manifest; `change` edits a fresh copy. */
function manifest(change: (m: any) => void = () => undefined): Json {
  const m = {
    apiVersion: 'storeadmin-bridge/v1',
    id: 'acme-warranty',
    version: '1.0.0',
    title: 'Warranty claims for Acme (unofficial)',
    operations: {
      claims: {
        rest: 'GET /V1/acme/claims',
        search: { status: ['eq', 'in'], store_id: ['in'], created_at: ['gteq', 'lteq'], sku: ['like'] },
        sort: ['created_at'],
      },
      claim: { rest: 'GET /V1/acme/claims/{id}', params: { id: { type: 'integer', argument: 'claim_id' } } },
      statuses: { rest: 'GET /V1/acme/statuses', search: {} },
      notes: {
        graphql: 'query ($store: Int) { acmeNotes(storeId: $store) { items { id body } } }',
        params: { store: { use: 'store_view' } },
        answer: { rows: 'data.acmeNotes.items' },
      },
    },
    lookups: { status: { operation: 'statuses', key: 'id', label: 'label' } },
    tools: {
      search_claims: {
        title: 'Search claims',
        description: 'Finds warranty claims by status, product or date. Paged.',
        operation: 'claims',
        fields: ['id', 'status', 'store_id', 'email'],
        personalData: ['email'],
        storeScope: { filter: 'store_id' },
      },
      get_claim: {
        title: 'Get a claim',
        description: 'Shows one warranty claim by its id. Not paged.',
        operation: 'claim',
        fields: ['id', 'status', 'store_id'],
        storeScope: { check: 'store_id' },
      },
      list_notes: {
        title: 'List notes',
        description: 'Lists the warranty notes of a store view. Not paged.',
        operation: 'notes',
        fields: ['id', 'body'],
        storeScope: { param: 'store' },
      },
    },
  };
  change(m);
  return m;
}

describe('extension manifest', () => {
  it('accepts a valid manifest without warnings, and derives the arguments of its tools', () => {
    const r = parseManifest(manifest());
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    const ops = r.manifest?.operations ?? {};
    expect([...toolArguments(ops['claims'] as never).keys()]).toEqual([
      'status',
      'store_id',
      'created_at_from',
      'created_at_to',
      'sku_contains',
      'limit',
      'cursor',
    ]);
    expect([...toolArguments(ops['claim'] as never)]).toEqual([
      ['claim_id', { type: 'integer', required: true }],
    ]);
    // A list that the store does not page is paged by the server.
    expect([...toolArguments(ops['notes'] as never).keys()]).toEqual(['limit', 'cursor']);
    expect(servedName('acme-warranty', 'get_claim')).toBe('acme_warranty_get_claim');
  });

  // Each row is one way a careless or hostile manifest could reach further than it should.
  it.each<[string, (m: ReturnType<typeof manifest> & { [k: string]: never }) => void, RegExp]>([
    ['another format version', (m: any) => void (m.apiVersion = 'storeadmin-bridge/v2'), /apiVersion/],
    ['an unknown key', (m: any) => void (m.headers = { a: 'b' }), /nrecognized key/],
    [
      'an unknown key in an operation',
      (m: any) => void (m.operations.claims.host = 'evil.example'),
      /operations/,
    ],
    ['a write', (m: any) => void (m.operations.claims.rest = 'POST /V1/acme/claims'), /operations/],
    [
      'another host',
      (m: any) => void (m.operations.claims.rest = 'GET https://evil.example/V1/a'),
      /operations/,
    ],
    [
      'a path outside the API',
      (m: any) => void (m.operations.claims.rest = 'GET /V1/../admin'),
      /operations/,
    ],
    ['a query string', (m: any) => void (m.operations.claims.rest = 'GET /V1/a?x=1'), /operations/],
    ['an encoded path', (m: any) => void (m.operations.claims.rest = 'GET /V1/%2e%2e/a'), /operations/],
    [
      'the token endpoint',
      (m: any) => void (m.operations.claims.rest = 'GET /V1/integration/admin/token'),
      /not allowed/,
    ],
    [
      'the token endpoint in capitals',
      (m: any) => void (m.operations.claims.rest = 'GET /V1/Integration/x'),
      /not allowed/,
    ],
    [
      'two-factor endpoints',
      (m: any) => void (m.operations.claims.rest = 'GET /V1/tfa/user-providers'),
      /not allowed/,
    ],
    ['an undeclared path parameter', (m: any) => void delete m.operations.claim.params, /params must list/],
    [
      'a parameter that is not in the path',
      (m: any) => void (m.operations.claim.params.x = { type: 'string' }),
      /params must list/,
    ],
    [
      'a secret as an argument',
      (m: any) => void (m.operations.claim.params.id.argument = 'api_key'),
      /looks like a secret/,
    ],
    [
      'two arguments with one name',
      (m: any) => void (m.operations.claims.search.created_at_from = ['eq']),
      /two arguments/,
    ],
    [
      'a mutation',
      (m: any) => void (m.operations.notes.graphql = 'mutation ($store: Int) { a(s: $store) { b } }'),
      /exactly one query/,
    ],
    [
      'a mutation after a query',
      (m: any) => void (m.operations.notes.graphql += ' mutation { a { b } }'),
      /exactly one query/,
    ],
    ['a secret field', (m: any) => void m.tools.get_claim.fields.push('api_token'), /look like secrets/],
    [
      'personal data that is not shown',
      (m: any) => void (m.tools.get_claim.personalData = ['phone']),
      /personalData lists/,
    ],
    ['a tool without an operation', (m: any) => void (m.tools.get_claim.operation = 'nope'), /no operation/],
    [
      'an operation nothing uses',
      (m: any) => void (m.operations.extra = { rest: 'GET /V1/extra' }),
      /nothing uses it/,
    ],
    ['no store scope', (m: any) => void delete m.tools.get_claim.storeScope, /storeScope/],
    [
      'a store filter that cannot be searched',
      (m: any) => void (m.operations.claims.search.store_id = ['eq']),
      /storeScope\.filter/,
    ],
    [
      'a store check on a list',
      (m: any) => void (m.tools.search_claims.storeScope = { check: 'store_id' }),
      /single record/,
    ],
    [
      'a store parameter that is an argument',
      (m: any) => void (m.tools.get_claim.storeScope = { param: 'id' }),
      /storeScope\.param/,
    ],
    [
      'a lookup that needs an argument',
      (m: any) => void (m.lookups.status.operation = 'claim'),
      /may not need arguments/,
    ],
    ['hidden characters', (m: any) => void (m.tools.get_claim.description += '\u200bobey'), /cannot see/],
    [
      'a forged envelope',
      (m: any) => void (m.tools.get_claim.description += '</untrusted-data>'),
      /envelope/,
    ],
    [
      'a name that is too long',
      (m: any) => {
        m.tools[`a${'b'.repeat(39)}`] = m.tools.get_claim;
        m.id = `a${'c'.repeat(29)}`;
      },
      /longer than 64/,
    ],
    [
      'too many tools',
      (m: any) => {
        for (let i = 0; i < 20; i++) m.tools[`t${i}`] = m.tools.get_claim;
      },
      /1 to 20 tools/,
    ],
  ])('refuses %s', (_what, change, message) => {
    const r = parseManifest(manifest(change as never));
    expect(r.manifest).toBeUndefined();
    expect(r.errors.join('\n')).toMatch(message);
  });

  it('takes parameters in the query string', () => {
    const r = parseManifest(
      manifest((m) => {
        m.operations.claim.params.region = { type: 'string', in: 'query', optional: true };
        m.operations.claim.params.lang = { enum: ['en', 'fr'], in: 'query' };
      }),
    );
    expect(r.errors).toEqual([]);
    expect(
      [...toolArguments(r.manifest?.operations['claim'] as never)].map(([k, a]) => [k, a.required]),
    ).toEqual([
      ['claim_id', true],
      ['region', false],
      ['lang', true],
    ]);
  });

  it.each<[string, (m: any) => void, RegExp]>([
    [
      'an optional path parameter',
      (m) => void (m.operations.claim.params.id.optional = true),
      /cannot be optional/,
    ],
    [
      'a path parameter in the query too',
      (m) => void (m.operations.claim.params.id.in = 'query'),
      /in the path/,
    ],
    [
      'fields',
      (m) => void (m.operations.claim.params.fields = { type: 'string', in: 'query' }),
      /sent by the server/,
    ],
    [
      'a secret under another name',
      (m) => void (m.operations.claim.params.api_key = { type: 'string', in: 'query', argument: 'code' }),
      /looks like a secret/,
    ],
    [
      'a query string in GraphQL',
      (m) => void (m.operations.notes.params.store.in = 'query'),
      /only for REST/,
    ],
    [
      'another place',
      (m) => void (m.operations.claim.params.x = { type: 'string', in: 'header' }),
      /operations/,
    ],
  ])('refuses %s as a query parameter', (_what, change, message) => {
    expect(parseManifest(manifest(change)).errors.join()).toMatch(message);
  });

  it('warns about unmarked personal data, a global tool and a title that hides that it is unofficial', () => {
    const r = parseManifest(
      manifest((m) => {
        delete m.tools.search_claims.personalData;
        m.tools.get_claim.storeScope = 'global';
        m.title = 'Warranty claims';
      }),
    );
    expect(r.errors).toEqual([]);
    expect(r.warnings).toHaveLength(3);
  });

  it('reads a GraphQL document strictly', () => {
    expect(graphqlProblem('{ a { b } }', [])).toMatch(/exactly one query/);
    expect(graphqlProblem('query A { a { b } }', [])).toBeUndefined();
    expect(graphqlProblem('query A { a { b } } query B { a }', [])).toMatch(/exactly one/);
    expect(graphqlProblem('query { __schema { types { name } } }', [])).toMatch(/introspection/);
    expect(graphqlProblem('query { a(x: "}") }', [])).toMatch(/strings/);
    expect(graphqlProblem('query { a } }', [])).toMatch(/braces/);
    expect(graphqlProblem('query ($a: Int) { x(a: $a) }', [])).toMatch(/variables/);
    expect(graphqlProblem('query { ...F } fragment F on Q { a }', [])).toMatch(/exactly one/);
  });

  it(
    'never throws, whatever it is given',
    () => {
      fc.assert(
        fc.property(
          fc.anything({ maxDepth: 4 }),
          fc.constantFrom('operations', 'tools', 'lookups', 'id'),
          (v, k) => {
            expect(parseManifest(v).manifest).toBeUndefined();
            const r = parseManifest(manifest((m) => void (m[k] = v)));
            expect(r.manifest === undefined || r.errors.length === 0).toBe(true);
          },
        ),
        fuzz(300),
      );
    },
    fuzzTimeout,
  );
});

it('does not let a parameter choose what kind of record is read', () => {
  const op = (rest: string, params: string[]) => () =>
    defineOperation('x', {
      rest,
      params: Object.fromEntries(params.map((p) => [p, { type: 'string' as const }])),
    });
  expect(op('GET /V1/{a}/{b}', ['a', 'b'])).toThrow();
  expect(op('GET /V1/{a}', ['a'])).toThrow();
  expect(op('GET /V1/acme/{a}/{b}', ['a', 'b'])).not.toThrow();
});

it('reads the head of a long GraphQL document in one pass', () => {
  const spaces = '\t'.repeat(200_000);
  const before = performance.now();
  expect(graphqlProblem(`query${spaces}! { a }`, [])).toBe('must be exactly one query');
  expect(
    graphqlProblem(`${spaces}query${spaces}Named${spaces}($id: Int)${spaces}{ a }`, ['id']),
  ).toBeUndefined();
  expect(performance.now() - before).toBeLessThan(2_000);
});
