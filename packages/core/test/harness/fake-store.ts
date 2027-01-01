// SPDX-License-Identifier: Apache-2.0
// A store in memory with invented data, that answers like the real ones measured in docs/RESEARCH.md: `fields`,
// search criteria, `items: null` past the last page, a database error for an unknown field, and its error texts.
import type { SessionOptions } from '../../src/commerce/session.ts';
import { type Connection, type FetchLike, Secret, StoreSession } from '../../src/index.ts';

type Row = Record<string, unknown>;

export interface FakeRequest {
  /** The whole address: tests check where a request went. */
  readonly url: string;
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Headers;
  readonly body: unknown;
}
export type FakeReply = readonly [status: number, body: unknown, headers?: Record<string, string>];
/** A body sent as written: what no store module would cut to the fields, or keys an object literal cannot hold. */
export class RawBody {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}
export type Handler = (r: FakeRequest) => FakeReply | undefined;

export const ORDERS: readonly Row[] = Array.from({ length: 45 }, (_, i) => ({
  entity_id: i + 1,
  increment_id: String(100_000_001 + i),
  status: i % 3 === 0 ? 'complete' : 'pending',
  store_id: (i % 2) + 1,
  created_at: `2026-01-${String((i % 28) + 1).padStart(2, '0')} 10:00:00`,
  grand_total: 10 + i,
  customer_email: `ada${i}@example.com`,
  items: [
    { sku: 'MUG-1', qty_ordered: 1, price: 10 },
    { sku: 'TEE 50%', qty_ordered: 2, price: i },
  ],
}));

/** Cuts a value as `fields` does; unknown names are ignored. */
function cut(value: unknown, fields: string): unknown {
  const parts: Array<[string, string | undefined]> = [];
  let depth = 0;
  let word = '';
  for (const c of `${fields},`) {
    if (c === ',' && depth === 0) {
      const m = /^([^[]+)(?:\[(.*)\])?$/.exec(word);
      if (m) parts.push([m[1] as string, m[2]]);
      word = '';
      continue;
    }
    if (c === '[') depth++;
    if (c === ']') depth--;
    word += c;
  }
  const one = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(one)
      : v === null || typeof v !== 'object'
        ? v
        : Object.fromEntries(
            parts
              .filter(([k]) => k in v)
              .map(([k, sub]) => [k, sub === undefined ? (v as Row)[k] : cut((v as Row)[k], sub)]),
          );
  return one(value);
}

/** SQL LIKE without upper and lower case: `%` is any text, `_` one character, and a backslash makes either plain. */
function like(pattern: string, text: string): boolean {
  const parts = pattern.toLowerCase().match(/\\?[\s\S]/g) ?? [];
  const chars = [...text.toLowerCase()];
  // reach[i]: the parts so far match the first i characters.
  let reach = chars.map(() => false);
  reach.unshift(true);
  for (const part of parts) {
    if (part === '%') {
      const first = reach.indexOf(true);
      reach = reach.map((_, i) => first >= 0 && i >= first);
    } else
      reach = reach.map(
        (_, i) => i > 0 && reach[i - 1] === true && (part === '_' || part.slice(-1) === chars[i - 1]),
      );
  }
  return reach[chars.length] === true;
}

/** A store can search products by these, although a product lists only the ones that have a value. */
const PRODUCT_ATTRIBUTES = new Set(['description', 'short_description', 'image', 'weight', 'price']);

export function search(rows: readonly Row[], q: URLSearchParams): FakeReply {
  let found = [...rows];
  const key = (g: number, f: number, k: string) => `searchCriteria[filterGroups][${g}][filters][${f}][${k}]`;
  // The store's own names for what a row holds under another one.
  const held = (r: Row, field: string): unknown[] | undefined => {
    if (field === 'website_id' && !(field in r))
      return (r['extension_attributes'] as { website_ids?: unknown[] } | undefined)?.website_ids;
    if (field === 'category_id' && !(field in r) && 'extension_attributes' in r) {
      const more = r['extension_attributes'] as { category_links?: Array<{ category_id: unknown }> };
      return (more.category_links ?? []).map((c) => c.category_id);
    }
    const name = field === 'entity_id' && !(field in r) ? 'id' : field;
    if (name in r) return [r[name]];
    // A name of the store's own for a nested field.
    if (PRODUCT_ATTRIBUTES.has(name) && 'custom_attributes' in r) {
      const custom = r['custom_attributes'] as Array<{ attribute_code: string; value: unknown }>;
      return [custom.find((a) => a.attribute_code === name)?.value];
    }
    const nested = name.split('.').reduce<unknown>((v, k) => (v as Row | undefined)?.[k], r);
    return nested === undefined ? undefined : [nested];
  };
  // All groups must match, and one filter of each group.
  for (let g = 0; q.has(key(g, 0, 'field')); g++) {
    const tests: Array<(r: Row) => boolean> = [];
    for (let f = 0; q.has(key(g, f, 'field')); f++) {
      const at = (k: string) => q.get(key(g, f, k)) ?? '';
      const [field, value, condition] = [at('field'), at('value'), at('conditionType')];
      if (!rows.some((r) => held(r, field) !== undefined))
        return [
          400,
          { message: `SQLSTATE[42S22]: Column not found: '${field}', query was: SELECT * FROM secret_table` },
        ];
      tests.push((r) =>
        (held(r, field) ?? []).some((x) => {
          if (condition === 'null') return x === null || x === undefined;
          // The database keeps yes and no as numbers.
          const v = typeof x === 'boolean' ? String(Number(x)) : String(x);
          if (condition === 'in') return value.split(',').includes(v);
          const [m, n] = [v, value].map((t) => (t.trim() === '' ? Number.NaN : Number(t))) as [
            number,
            number,
          ];
          const numbers = !Number.isNaN(m) && !Number.isNaN(n);
          if (condition === 'gteq') return numbers ? m >= n : v >= value;
          if (condition === 'lteq') return numbers ? m <= n : v <= value;
          return condition === 'like' ? like(value, v) : v === value;
        }),
      );
    }
    found = found.filter((r) => tests.some((t) => t(r)));
  }
  const sort = q.get('searchCriteria[sortOrders][0][field]');
  if (sort !== null) {
    const sign = q.get('searchCriteria[sortOrders][0][direction]') === 'ASC' ? 1 : -1;
    const tie = q.get('searchCriteria[sortOrders][1][field]');
    // Like a database: without a second field, rows with the same value come in any order, another one on each page.
    if (tie === null && Number(q.get('searchCriteria[currentPage]') ?? 1) % 2 === 0) found.reverse();
    // Answers of some lists call their key `id`, which is searched and sorted as `entity_id`.
    const key = (r: Row) => Number(r[tie ?? ''] ?? r['id']);
    found.sort(
      (a, b) => sign * String(a[sort]).localeCompare(String(b[sort])) || (tie === null ? 0 : key(a) - key(b)),
    );
  }
  const size = Number(q.get('searchCriteria[pageSize]') ?? found.length);
  const start = (Number(q.get('searchCriteria[currentPage]') ?? 1) - 1) * size;
  const items = found.slice(start, start + size);
  return [200, { items: items.length === 0 ? null : items, search_criteria: {}, total_count: found.length }];
}

const builtIn: Handler = (r) => {
  if (r.path === '/rest/V1/orders') return search(ORDERS, r.query);
  const id = /^\/rest\/V1\/orders\/([^/]+)$/.exec(r.path)?.[1];
  if (id !== undefined) {
    const row = ORDERS.find((o) => String(o['entity_id']) === decodeURIComponent(id));
    return row === undefined
      ? [404, { message: "The entity that was requested doesn't exist. Verify the entity and try again." }]
      : [200, row];
  }
  if (r.path === '/rest/V1/store/storeViews')
    return [
      200,
      [
        { id: 1, code: 'default' },
        { id: 2, code: 'fr' },
      ],
    ];
  if (r.path === '/rest/V1/modules') return [200, ['Magento_Store']];
  return undefined;
};

/** Answers as a store does: with `fields` cut, and the version page as text. Notes every request. */
export const storeFetch =
  (handler: Handler, requests: FakeRequest[]): FetchLike =>
  async (url, init) => {
    const u = new URL(url);
    const headers = new Headers(init.headers);
    const r: FakeRequest = {
      url,
      method: init.method ?? 'GET',
      path: u.pathname,
      query: u.searchParams,
      headers,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    requests.push(r);
    const [status, body, more] = handler(r) ?? [404, { message: 'Request does not match any route.' }];
    if (body instanceof RawBody) return new Response(body.text, { status, headers: more ?? {} });
    const fields = r.query.get('fields');
    const shown = status === 200 && fields !== null ? cut(body, fields) : body;
    // The version page is text, and so is a web page in place of an answer.
    const raw = typeof shown === 'string' && (shown.startsWith('<') || r.path === '/magento_version');
    const text = raw ? shown : JSON.stringify(shown);
    return new Response(text, { status, headers: more ?? {} });
  };

/** `extra` handlers go first; the last one of a list of answers can be left to the store with `undefined`. */
export function fakeStore(
  extra: Handler = () => undefined,
  over: Partial<Connection> = {},
  options: Partial<Pick<SessionOptions, 'queryCache'>> = {},
): { readonly session: StoreSession; readonly requests: readonly FakeRequest[] } {
  const requests: FakeRequest[] = [];
  const fetch = storeFetch((r) => extra(r) ?? builtIn(r), requests);
  const session = new StoreSession({
    ...options,
    connection: {
      name: 'fake',
      url: 'https://store.example.com',
      platform: 'self-managed',
      customerData: false,
      credential: {
        kind: 'oauth',
        consumerKey: new Secret('fake-consumer-key'),
        consumerSecret: new Secret('fake-consumer-secret'),
        accessToken: new Secret('fake-access-token'),
        accessTokenSecret: new Secret('fake-token-secret'),
      },
      ...over,
    },
    fetch,
    loginHint: 'Sign in again.',
  });
  return { session, requests };
}
