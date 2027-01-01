// SPDX-License-Identifier: Apache-2.0
// Reports over many records (ADR-0021). Every number is complete or says that it is not, and what a report cannot see is
// written in its notes.
import { z } from 'zod';
import type { Row } from '../commerce/answer.ts';
import type { Filter } from '../commerce/request.ts';
import { outsideLimit } from '../commerce/store-limit.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { shapeResult } from '../output/result.ts';
import type { Pack } from '../registry.ts';
import { defineStoreTool, LIMIT_COST, type StoreCall } from '../store-tool.ts';
import { together } from '../together.ts';
import type { Access } from './access.ts';
import { hiddenCategory, inWebsites, product, products, readProduct } from './catalog.ts';
import { orders } from './orders.ts';
import { priceRules } from './promotions.ts';
import { type ActiveRule, activeRule, ruleConflicts } from './rule-conflicts.ts';
import {
  attempt,
  list,
  num,
  oneOf,
  rowsIn,
  SKU,
  statusName,
  storeViewId,
  storeViews,
  visibilityName,
  yes,
} from './shared.ts';

const EXAMPLES = 5;

interface Found {
  /** How many, or at least how many when `complete` is false. */
  readonly count: number;
  readonly complete: boolean;
  readonly rows: readonly Row[];
}

/** The first rows of a search and how many there are. A total is only believed where every row could be checked. */
async function count(
  call: StoreCall,
  op: typeof products,
  input: Parameters<StoreCall['run']>[1],
  inside: (row: Row) => boolean,
): Promise<Found> {
  const got = rowsIn(await call.run(op, { ...input, limit: EXAMPLES }));
  if (call.visible !== undefined && !got.rows.every(inside)) throw outsideLimit();
  if (call.visible === undefined && got.total !== undefined)
    return { count: got.total, complete: true, rows: got.rows };
  return { count: got.rows.length, complete: !got.hasMore, rows: got.rows };
}

const howMany = (f: Found): string => (f.complete ? `${f.count}` : `at least ${f.count}`);
const NO_TOTALS =
  'With your limit to some stores a total cannot be checked, so a count says "at least" when there are more records than the ones shown.';

/** Said once, however many parts failed. */
const partsNote = (failed: readonly string[]): string[] =>
  failed.length === 0 ? [] : [`Not known, because the store did not answer: ${failed.join('; ')}.`];

interface Part {
  readonly name: string;
  readonly why: string;
  readonly filters: readonly Filter[];
}

/** Types with a price and a weight of their own. */
const PRICED = ['simple', 'virtual', 'downloadable'];
const QUALITY: readonly Part[] = [
  {
    name: 'no description',
    why: 'Shoppers and search engines have nothing to read.',
    filters: [{ field: 'description', condition: 'blank', value: '' }],
  },
  {
    name: 'no short description',
    why: 'Often shown at the top of the product page.',
    filters: [{ field: 'short_description', condition: 'blank', value: '' }],
  },
  {
    name: 'no image',
    why: 'The storefront shows a placeholder.',
    filters: [{ field: 'image', condition: 'blank', value: 'no_selection' }],
  },
  {
    name: 'price zero or not set',
    why: 'It can be bought for nothing.',
    filters: [
      { field: 'price', condition: 'blank', value: 0 },
      { field: 'type_id', condition: 'in', value: PRICED },
    ],
  },
  {
    name: 'no weight',
    why: 'Shipping by weight is calculated wrongly.',
    filters: [
      { field: 'weight', condition: 'blank', value: 0 },
      { field: 'type_id', condition: 'eq', value: 'simple' },
    ],
  },
];

/** The website of the store view that was named, or all that a person with a limit may see. */
async function websitesOf(call: StoreCall): Promise<readonly number[] | undefined> {
  const { visible } = call;
  if (visible !== undefined)
    return visible.view === undefined ? visible.websiteIds : [visible.view.websiteId];
  if (call.storeView === undefined) return undefined;
  const { rows } = rowsIn(await call.run(storeViews, { fields: ['id', 'code', 'website_id'], all: true }));
  const found = rows.find((r) => r['code'] === call.storeView);
  if (found === undefined)
    throw new SabError(ErrorCode.InputInvalid, 'There is no store view with this code.', {
      hint: 'list_stores shows the codes.',
    });
  const id = num(found['website_id']);
  if (id === 0)
    throw new SabError(ErrorCode.UpstreamError, 'The store does not say which website this store view has.');
  return [id];
}

const reportCatalogQuality = defineStoreTool({
  name: 'report_catalog_quality',
  title: 'Report catalogue quality',
  description: `Count the enabled, visible products with content gaps: missing description, image, weight or price, with a few examples of each. For the website of a store view, for one category or for all. To list all products by status or price use search_products. Not paged. Up to ${QUALITY.length + 2} store requests.`,
  pack: 'reports',
  task: true,
  storeScope: 'filter',
  // The last one finds the website of the store view. With a limit that is known, and it looks at the category.
  cost: QUALITY.length + 2,
  limitedCost: QUALITY.length + 2 + LIMIT_COST,
  needs: [products, storeViews],
  input: {
    category_id: z.number().int().positive().optional().describe('Only products assigned to this category'),
  },
  async handler(args, call) {
    // The store does not search by store view: without this the numbers would be those of all websites.
    const sites = await websitesOf(call);
    const base: Filter[] = [
      { field: 'status', condition: 'eq', value: 1 },
      { field: 'visibility', condition: 'in', value: [2, 3, 4] },
      ...(sites === undefined
        ? []
        : [{ field: 'website_id', condition: 'in', value: sites } satisfies Filter]),
      ...(args.category_id === undefined
        ? []
        : [{ field: 'category_id', condition: 'eq', value: args.category_id } satisfies Filter]),
    ];
    const fields = ['sku', 'name', ...(sites === undefined ? [] : ['extension_attributes.website_ids'])];
    const inside = (r: Row) => sites === undefined || inWebsites(r, sites);
    const nothing = await hiddenCategory(call, args.category_id);
    const counted = async (filters: readonly Filter[]): Promise<Found> =>
      nothing
        ? { count: 0, complete: true, rows: [] }
        : count(call, products, { fields, filters: [...base, ...filters] }, inside);
    const [all, ...parts] = await together([counted([]), ...QUALITY.map((q) => attempt(counted(q.filters)))]);
    const failed: string[] = [];
    const gaps: Row[] = [];
    const examples: Row[] = [];
    QUALITY.forEach((q, i) => {
      const got = parts[i] as Awaited<ReturnType<typeof attempt<Found>>>;
      if ('failed' in got) {
        failed.push(`${q.name} (${got.failed})`);
        return;
      }
      gaps.push({
        gap: q.name,
        products: got.value.count,
        complete: got.value.complete,
        why_it_matters: q.why,
      });
      for (const r of got.value.rows) examples.push({ gap: q.name, sku: r['sku'], name: r['name'] });
    });
    return shapeResult(call.ctx, {
      summary: `${howMany(all)} enabled and visible product(s) looked at for ${QUALITY.length} kinds of gap, ${call.where}.`,
      notes: [
        ...partsNote(failed),
        ...(call.visible === undefined ? [] : [NO_TOTALS]),
        ...(call.storeView === undefined
          ? []
          : [
              'Products are those of the website of this store view. Texts and prices are as this store view shows them.',
            ]),
        'Not looked at: products in no category, texts that are only poor, and prices from price rules.',
      ],
      blocks: [
        { source: 'gaps', rows: gaps, columns: ['gap', 'products', 'complete', 'why_it_matters'] },
        { source: 'examples', rows: examples, columns: ['gap', 'sku', 'name'] },
      ],
      structured: { products: all.count, products_complete: all.complete, gaps, examples },
    });
  },
});

const DAY_MS = 86_400_000;
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 19).concat('Z');

const reportOrdersAtRisk = defineStoreTool({
  name: 'report_orders_at_risk',
  title: 'Report orders at risk',
  description:
    'Count the orders that are stuck or late over the whole store: on hold, in payment review, unpaid for over a day, and new or processing for more than some days, with the oldest of each. For one order use diagnose_order; for other conditions use search_orders. Not paged. Up to 6 store requests.',
  pack: 'reports',
  task: true,
  storeScope: 'filter',
  views: 'filter',
  cost: 6,
  needs: [orders],
  input: {
    days: z
      .number()
      .int()
      .min(1)
      .max(90)
      .optional()
      .describe('Days after which a new or processing order counts as late. Default 3'),
  },
  async handler(args, call) {
    const days = args.days ?? 3;
    const now = call.ctx.clock.now();
    const view = await storeViewId(call);
    const { visible } = call;
    const ids = visible === undefined ? undefined : view === undefined ? visible.viewIds : [view];
    const scope: Filter[] =
      ids !== undefined
        ? [{ field: 'store_id', condition: 'in', value: ids }]
        : view !== undefined
          ? [{ field: 'store_id', condition: 'eq', value: view }]
          : [];
    const before = (n: number): Filter => ({
      field: 'created_at',
      condition: 'lteq',
      value: day(now - n * DAY_MS),
    });
    const state = (value: string): Filter => ({ field: 'state', condition: 'eq', value });
    const risks: readonly Part[] = [
      {
        name: 'on hold',
        why: 'A person or a rule stopped it: it must be released.',
        filters: [state('holded')],
      },
      {
        name: 'payment review',
        why: 'The payment must be accepted or denied first.',
        filters: [state('payment_review')],
      },
      {
        name: 'unpaid for over a day',
        why: 'The payment provider did not confirm.',
        filters: [state('pending_payment'), before(1)],
      },
      {
        name: `new for over ${days} day(s)`,
        why: 'Nothing was invoiced or shipped.',
        filters: [state('new'), before(days)],
      },
      {
        name: `processing for over ${days} day(s)`,
        why: 'Something is left to invoice or to ship.',
        filters: [state('processing'), before(days)],
      },
    ];
    const parts = await together(
      risks.map((r) =>
        attempt(
          count(
            call,
            orders,
            {
              fields: [
                'entity_id',
                'increment_id',
                'status',
                'store_id',
                'grand_total',
                'order_currency_code',
                'created_at',
                'updated_at',
              ],
              filters: [...r.filters, ...scope],
              sort: { field: 'created_at', direction: 'ASC' },
            },
            (row) => ids === undefined || oneOf(ids, row['store_id']),
          ),
        ),
      ),
    );
    const failed: string[] = [];
    const groups: Row[] = [];
    const oldest: Row[] = [];
    risks.forEach((r, i) => {
      const got = parts[i] as Awaited<ReturnType<typeof attempt<Found>>>;
      if ('failed' in got) {
        failed.push(`${r.name} (${got.failed})`);
        return;
      }
      groups.push({ risk: r.name, orders: got.value.count, complete: got.value.complete, meaning: r.why });
      for (const o of got.value.rows) {
        const created = Date.parse(`${String(o['created_at'] ?? '').replace(' ', 'T')}Z`);
        oldest.push({
          risk: r.name,
          order_number: o['increment_id'],
          order_id: o['entity_id'],
          status: o['status'],
          total: o['grand_total'],
          currency: o['order_currency_code'],
          store_view_id: o['store_id'],
          age_days: Number.isNaN(created) ? undefined : Math.max(0, Math.floor((now - created) / DAY_MS)),
          updated_at: o['updated_at'],
        });
      }
    });
    if (groups.length === 0)
      throw new SabError(ErrorCode.UpstreamError, 'The store did not answer any part of this report.', {
        hint: `${failed.join('; ')}. whoami shows whether the store can be reached.`,
      });
    const total = groups.reduce((n, g) => n + num(g['orders']), 0);
    const whole = failed.length === 0 && groups.every((g) => g['complete'] === true);
    return shapeResult(call.ctx, {
      summary: `${whole ? '' : 'At least '}${total} order(s) at risk, ${call.where}.`,
      notes: [
        ...partsNote(failed),
        ...(visible === undefined ? [] : [NO_TOTALS]),
        `Age is counted from the day of the order. Each kind shows its ${EXAMPLES} oldest.`,
      ],
      blocks: [
        { source: 'risks', rows: groups, columns: ['risk', 'orders', 'complete', 'meaning'] },
        {
          source: 'oldest orders',
          rows: oldest,
          columns: [
            'risk',
            'order_number',
            'status',
            'total',
            'currency',
            'store_view_id',
            'age_days',
            'updated_at',
          ],
        },
      ],
      structured: { orders: total, complete: whole, risks: groups, oldest },
    });
  },
});

const RULE_PAGE = 100;
const RULE_PAGES = 3;
const MAX_FINDINGS = 50;

const reportPromotionConflicts = defineStoreTool({
  name: 'report_promotion_conflicts',
  title: 'Report promotion conflicts',
  description: `Find active cart price rules that get in each other's way: discounts that add up, a rule that stops the ones after it, equal priority with an undefined winner, and rules past their end date. For what one rule does use get_price_rule. Not paged. Up to ${RULE_PAGES} store requests.`,
  pack: 'reports',
  task: true,
  storeScope: 'check',
  views: 'filter',
  cost: RULE_PAGES,
  needs: [priceRules],
  input: {},
  async handler(_args, call) {
    const sites =
      call.visible === undefined
        ? undefined
        : call.visible.view === undefined
          ? call.visible.websiteIds
          : [call.visible.view.websiteId];
    const rules: ActiveRule[] = [];
    let more = false;
    let read = 0;
    for (let page = 1; page <= RULE_PAGES; page++) {
      const got = rowsIn(
        await call.run(priceRules, {
          fields: [
            'rule_id',
            'name',
            'website_ids',
            'customer_group_ids',
            'from_date',
            'to_date',
            'is_active',
            'sort_order',
            'stop_rules_processing',
            'simple_action',
            'discount_amount',
            'discount_step',
            'uses_per_customer',
            'coupon_type',
            'condition.conditions.condition_type',
            'action_condition.conditions.condition_type',
          ],
          filters: [{ field: 'is_active', condition: 'eq', value: 1 }],
          sort: { field: 'rule_id', direction: 'ASC' },
          page,
          limit: RULE_PAGE,
        }),
      );
      read += got.rows.length;
      for (const r of got.rows) {
        const rule = activeRule(r, sites);
        if (rule !== undefined && yes(r['is_active'])) rules.push(rule);
      }
      more = got.hasMore;
      if (!more) break;
    }
    const today = new Date(call.ctx.clock.now()).toISOString().slice(0, 10);
    const all = ruleConflicts(rules, today);
    const findings = all.slice(0, MAX_FINDINGS);
    return shapeResult(call.ctx, {
      summary: `${all.length} finding(s) among ${rules.length} active cart price rule(s), ${call.where}.`,
      notes: [
        ...(more
          ? [
              sites === undefined
                ? `The store has more active rules than the ${read} that were read: there may be more findings.`
                : 'The store has more active rules than were read: there may be more findings.',
            ]
          : []),
        ...(all.length > findings.length ? [`Only the first ${MAX_FINDINGS} findings are shown.`] : []),
        'Rules are compared by website, customer group, dates, priority and coupon. Their conditions are not: where both have some, the rules may never apply to the same cart.',
        'Days are compared in UTC; the store uses its own time zone.',
        'Two rules that both need a coupon are not compared: Adobe Commerce can be set to take several coupons in one cart, and there both would apply.',
        'Catalogue price rules are not read: the store does not offer them.',
      ],
      blocks: [
        {
          source: 'findings',
          rows: findings,
          columns: [
            'kind',
            'certain',
            'rule_id',
            'rule',
            'other_rule_id',
            'other_rule',
            'from',
            'until',
            'explanation',
          ],
        },
      ],
      structured: {
        rules: rules.length,
        rules_complete: !more,
        findings,
        findings_total: all.length,
      },
    });
  },
});

// With the list of store views this is 8 requests: what one call may cost on the free plan of Cloudflare.
const MAX_VIEWS = 7;
const VIEW_CODE = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/, 'must be a store view code');

const compareStoreViews = defineStoreTool({
  name: 'compare_store_views',
  title: 'Compare a product by store view',
  description: `Compare one SKU between store views and show only what differs: name, status, visibility, price and every other attribute, such as a translation that is missing. To read all values in a single store view use get_product. Not paged. Up to ${MAX_VIEWS + 1} store requests.`,
  pack: 'reports',
  task: true,
  storeScope: 'check',
  limitView: 'any',
  cost: MAX_VIEWS + 1,
  needs: [product, storeViews],
  input: {
    sku: SKU,
    store_views: z
      .array(VIEW_CODE)
      .min(1)
      .max(MAX_VIEWS)
      .optional()
      .describe(`Codes to compare. Default: the active ones, at most ${MAX_VIEWS}`),
  },
  async handler(args, call) {
    const { visible } = call;
    const known =
      visible === undefined
        ? rowsIn(await call.run(storeViews, { fields: ['id', 'code', 'is_active'], all: true }))
            .rows.filter((v) => num(v['id']) > 0)
            .map((v) => ({ code: String(v['code']), active: yes(v['is_active']) }))
        : visible.views.map((v) => ({ code: v.code, active: v.active }));
    const wanted = [
      ...new Set([
        ...(call.storeView === undefined ? [] : [call.storeView]),
        ...(args.store_views ?? known.filter((v) => v.active).map((v) => v.code)),
      ]),
    ].filter((c) => VIEW_CODE.safeParse(c).success);
    if (wanted.some((c) => !known.some((v) => v.code === c)))
      throw visible === undefined
        ? new SabError(ErrorCode.InputInvalid, 'There is no store view with one of these codes.', {
            hint: 'list_stores shows the codes.',
          })
        : new SabError(ErrorCode.StoreNotGranted, 'You may not see a store view with one of these codes.', {
            hint: 'list_stores shows the store views you may see.',
          });
    const compared = wanted.slice(0, MAX_VIEWS);
    if (compared.length < 2)
      throw new SabError(ErrorCode.InputInvalid, 'Two store views are needed to compare.', {
        hint: 'Name them in store_views. list_stores shows the codes, also of the ones that are not active.',
      });
    const read = await together(
      compared.map((code) =>
        readProduct(
          call,
          args.sku,
          ['sku', 'name', 'status', 'visibility', 'price', 'weight', 'custom_attributes'],
          code,
        ),
      ),
    );
    const values = new Map<string, unknown[]>();
    read.forEach((p, i) => {
      const put = (name: string, value: unknown) => {
        const row = values.get(name) ?? Array.from({ length: read.length });
        row[i] = value;
        values.set(name, row);
      };
      put('name', p['name']);
      put('status', statusName(p['status']));
      put('visibility', visibilityName(p['visibility']));
      put('price', p['price']);
      put('weight', p['weight']);
      // The ids of categories are the same in every store view, and may be those of another website.
      for (const a of list(p['custom_attributes']))
        if (a['attribute_code'] !== 'category_ids') put(String(a['attribute_code']), a['value']);
    });
    const text = (v: unknown): string => (v === undefined || v === null ? '' : JSON.stringify(v));
    const differences: Row[] = [];
    let same = 0;
    for (const [attribute, row] of values) {
      const groups = new Map<string, { value: unknown; views: string[] }>();
      row.forEach((value, i) => {
        const g = groups.get(text(value)) ?? { value, views: [] };
        g.views.push(compared[i] as string);
        groups.set(text(value), g);
      });
      if (groups.size === 1) same++;
      else
        for (const g of groups.values())
          differences.push({ attribute, store_views: g.views, value: g.value ?? '(no value)' });
    }
    const differ = values.size - same;
    return shapeResult(call.ctx, {
      summary: `${differ} of ${values.size} value(s) of one product differ between ${compared.length} store views, on "${call.connection.name}", store view ${compared.map((c) => `"${c}"`).join(', ')}.`,
      notes: [
        ...(wanted.length > compared.length
          ? [`Only ${MAX_VIEWS} of ${wanted.length} store views were compared: name others in store_views.`]
          : []),
        'A store view without a value of its own shows the general one, so equal values can also mean that a translation is missing.',
      ],
      blocks: [{ source: 'differences', rows: differences, columns: ['attribute', 'store_views', 'value'] }],
      structured: { sku: args.sku, store_views: compared, same, differences },
    });
  },
});

export const reportsPack: Pack = {
  id: 'reports',
  title: 'Reports over many records',
  byDefault: false,
  tools: [reportCatalogQuality, reportOrdersAtRisk, reportPromotionConflicts, compareStoreViews],
};

export const reportsAccess: readonly Access[] = [
  {
    permission: 'Marketing > Promotions > Cart Price Rules',
    pack: 'reports',
    tools: ['report_promotion_conflicts'],
    op: priceRules,
    input: { fields: ['rule_id'], limit: 1 },
  },
];
