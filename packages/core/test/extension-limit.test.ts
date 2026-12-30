// SPDX-License-Identifier: Apache-2.0
// Extension tools of every store scope for a person limited to the website "base" (ADR-0017).
import { describe, expect, it } from 'vitest';
import {
  type Connection,
  type Extension,
  extensionPack,
  parseExtension,
  type StoreLimit,
  systemClock,
  TtlCache,
} from '../src/index.ts';
import { CLAIMS, connectExtension, type ExtensionResult } from './harness/extension.ts';
import { fakeStore, type Handler, search } from './harness/fake-store.ts';
import { testContext } from './harness/index.ts';

type Row = Record<string, unknown>;

const LIMIT: StoreLimit = { websites: ['base'], storeViews: [] };
const BOTH: StoreLimit = { websites: ['base'], storeViews: ['qxz_view'] };
const OUTSIDE = /qxz|\b9088\b|\b9601\b/i;

const claim = (id: number, store: number) => ({
  id,
  status: 'open',
  store_id: store,
  text: store === 1 ? 'Ours' : 'QXZ claim',
});
const CLAIM_ROWS = [claim(9601, 9088), claim(1, 1), claim(2, 1)];

/** `honest` keeps to the store filter; otherwise every row comes back. */
function store(honest: boolean): Handler {
  return (r) => {
    const path = r.path.replace(/^\/rest(?:\/(?!V1)\w+)?\/V1/, '');
    if (path === '/store/storeViews')
      return [
        200,
        [
          { id: 1, code: 'default', website_id: 1, store_group_id: 1 },
          { id: 9088, code: 'qxz_view', website_id: 9077, store_group_id: 9099 },
        ],
      ];
    if (path === '/store/websites')
      return [
        200,
        [
          { id: 1, code: 'base' },
          { id: 9077, code: 'qxz_site' },
        ],
      ];
    if (path === '/store/storeGroups')
      return [
        200,
        [
          { id: 1, website_id: 1, root_category_id: 2 },
          { id: 9099, website_id: 9077, root_category_id: 2 },
        ],
      ];
    if (path === '/acme/claims') return search(CLAIM_ROWS, honest ? r.query : new URLSearchParams());
    if (path === '/acme/statuses') return [200, { items: [{ id: 'open', label: 'Open' }], total_count: 1 }];
    if (path === '/acme/tags') return [200, [{ id: 'tag' }]];
    const id = /^\/acme\/claims\/(\d+)$/.exec(path)?.[1];
    if (id !== undefined) {
      const found = CLAIM_ROWS.find((c) => String(c.id) === id);
      return found === undefined ? [404, { message: 'qxz: no claim' }] : [200, found];
    }
    if (r.path === '/graphql') {
      const view = (r.body as { variables: Row }).variables['store'];
      return [200, { data: { acmeNotes: { items: [{ id: view, body: 'note' }] } } }];
    }
    return undefined;
  };
}

const connect = (honest = true, connection: Partial<Connection> = { storeLimit: LIMIT }) =>
  connectExtension({ answer: store(honest), connection });
const everything = (r: ExtensionResult) => r.text + JSON.stringify(r.structured);
const tool = (name: string) => `acme_warranty_${name}`;

/** One call of each tool of the manifest, by scope. */
const CALLS: ReadonlyArray<readonly [scope: string, name: string, args: Row]> = [
  ['filter', 'search_claims', {}],
  ['check', 'get_claim', { claim_id: 1 }],
  ['check', 'get_claim', { claim_id: 9601 }],
  ['hidden', 'list_jobs', {}],
  ['global', 'list_tags', {}],
  ['param', 'list_notes', {}],
];

describe('extension tools for a person with a limit', () => {
  it('has a case for every tool of the manifest', async () => {
    const t = await connect();
    expect([...new Set(CALLS.map(([, name]) => tool(name)))].sort()).toEqual(
      t.pack.tools.map((x) => x.name).sort(),
    );
    expect(CLAIMS).toContain('storeScope: hidden');
  });

  describe.each([true, false])('honest store: %s', (honest) => {
    it.each(CALLS)('%s: %s %j shows nothing of the other website', async (_scope, name, args) => {
      const t = await connect(honest);
      const r = await t.call(tool(name), args);
      expect(everything(r)).not.toMatch(OUTSIDE);
      const def = t.pack.tools.find((x) => x.name === tool(name));
      expect(r.requests.length).toBeLessThanOrEqual(def?.limitedCost ?? 0);
    });
  });

  it('filters by every visible view, and checks each row', async () => {
    const t = await connect();
    const r = await t.call(tool('search_claims'));
    expect((r.structured['items'] as Row[]).map((c) => c['id'])).toEqual([1, 2]);
    expect(r.structured).not.toHaveProperty('total');
    const two = await (await connect(true, { storeLimit: BOTH })).call(tool('search_claims'));
    expect(two.structured['items']).toHaveLength(3);
    const bad = await (await connect(false)).call(tool('search_claims'));
    expect(bad.text).toMatch(/^SAB_UPSTREAM_ERROR: The store returned records outside your limit/);
  });

  it('answers a record of another store like a missing one', async () => {
    const t = await connect();
    const theirs = await t.call(tool('get_claim'), { claim_id: 9601 });
    const none = await t.call(tool('get_claim'), { claim_id: 777 });
    expect(theirs.text).toMatch(/^SAB_NOT_FOUND/);
    expect(none.text).toBe(theirs.text);
    // Any visible view will do, unless one is named.
    const both = await connect(true, { storeLimit: BOTH });
    expect((await both.call(tool('get_claim'), { claim_id: 9601 })).isError).toBe(false);
    expect((await both.call(tool('get_claim'), { claim_id: 9601, store_view: 'default' })).text).toBe(
      none.text,
    );
  });

  it('wants every entry of a list to be of a visible view', async () => {
    const manifest = CLAIMS.replace(
      'search: { status: [eq, in], store_id: [in]',
      'search: { status: [eq, in], parts.store_id: [in]',
    )
      .replace('fields: [id, status, store_id, email, owner.name]', 'fields: [id, parts.name]')
      .replace('    personalData: [email, owner.name]\n', '')
      .replace('storeScope: { filter: store_id }', 'storeScope: { filter: parts.store_id }');
    const parts = [
      { name: 'ours', store_id: 1 },
      { name: 'QXZ part', store_id: 9088 },
    ];
    const lists = store(true);
    const t = await connectExtension({
      manifest,
      connection: { storeLimit: LIMIT },
      answer: (r) =>
        r.path.endsWith('/acme/claims') ? [200, { items: [{ id: 1, parts }], total_count: 1 }] : lists(r),
    });
    const r = await t.call(tool('search_claims'));
    expect(r.text).toMatch(/^SAB_UPSTREAM_ERROR/);
    expect(everything(r)).not.toMatch(OUTSIDE);
  });

  it('gives a parameter exactly one visible view', async () => {
    const one = await (await connect()).call(tool('list_notes'));
    expect(one.structured['items']).toMatchObject([{ id: 1 }]);
    const two = await connect(true, { storeLimit: BOTH });
    expect((await two.call(tool('list_notes'))).text).toMatch(/^SAB_INPUT_INVALID: Name the store view/);
  });

  it('refuses a view outside the limit before anything else', async () => {
    const t = await connect();
    for (const [, name, args] of CALLS.filter(([scope]) => scope !== 'hidden')) {
      const r = await t.call(tool(name), { ...args, store_view: 'qxz_view' });
      expect(r.text, name).toMatch(/^SAB_STORE_NOT_GRANTED/);
      expect(
        r.requests.every((q) => q.path.includes('/V1/store/')),
        name,
      ).toBe(true);
    }
  });

  it('does not offer a hidden tool, nor name it', async () => {
    const t = await connect();
    const hidden = tool('list_jobs');
    const names = t.toolset.possible().map((x) => x.name);
    expect(names).toContain(tool('list_tags'));
    expect(names).not.toContain(hidden);
    expect(t.toolset.offered().map((x) => x.name)).not.toContain(hidden);
    expect(t.toolset.granted([hidden, tool('list_tags')])).toEqual([tool('list_tags')]);
    const r = await t.call(hidden);
    expect(r.text).toMatch(/^SAB_STORE_NOT_GRANTED/);
    expect(r.requests).toHaveLength(0);
  });

  it('keeps labels by the key of the credential and the view they were read in', async () => {
    const labels = new TtlCache<ReadonlyMap<string, string>>({ max: 10, ttlMs: 60_000, clock: systemClock });
    const kept: string[] = [];
    const set = labels.set.bind(labels);
    labels.set = (key, value) => {
      kept.push(key);
      set(key, value);
    };
    const { extension } = await parseExtension(CLAIMS);
    const def = extensionPack(extension as Extension).tools.find((x) => x.name === tool('search_claims'));
    const { session } = fakeStore(store(true), {
      storeLimit: LIMIT,
      key: 'k1',
      extensions: ['acme-warranty'],
    });
    const stores = { connections: [session.connection], defaultName: 'fake', session: () => session };
    await def?.handler({} as never, testContext({ labels, stores }));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toContain('"k1","default",1,');
  });
});
