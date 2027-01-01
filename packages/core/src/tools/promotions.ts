// SPDX-License-Identifier: Apache-2.0
// Cart price rules and their coupons (ADR-0021). A rule names its websites, but the store cannot search by them: for a
// person with a limit the rows are left out here.

import { z } from 'zod';
import { adminLinks } from '../commerce/admin-links.ts';
import type { Row } from '../commerce/answer.ts';
import { noSuchRecord } from '../commerce/run.ts';
import { outsideLimit } from '../commerce/store-limit.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { shapeResult } from '../output/result.ts';
import type { Pack } from '../registry.ts';
import { defineStoreTool, type StoreCall } from '../store-tool.ts';
import { together } from '../together.ts';
import type { Access } from './access.ts';
import { facts } from './catalog.ts';
import { groupNames } from './customers.ts';
import {
  type Args,
  attempt,
  DATE,
  filtersFrom,
  list,
  num,
  oneOf,
  PAGE,
  pageResult,
  recordIn,
  rowsIn,
  yes,
} from './shared.ts';

export const priceRules: Operation = defineOperation('promotions.rules', {
  rest: 'GET /V1/salesRules/search',
  search: {
    rule_id: ['eq', 'in'],
    name: ['like'],
    is_active: ['eq'],
    // The store searches by number (1: no coupon) and answers with a word.
    coupon_type: ['eq', 'in'],
    from_date: ['eq', 'gteq', 'lteq'],
    to_date: ['eq', 'gteq', 'lteq'],
  },
  sort: ['rule_id', 'sort_order'],
});
export const priceRule: Operation = defineOperation('promotions.rule', {
  rest: 'GET /V1/salesRules/{rule_id}',
  params: { rule_id: { type: 'integer' } },
});
export const coupons: Operation = defineOperation('promotions.coupons', {
  rest: 'GET /V1/coupons/search',
  search: { code: ['eq'], rule_id: ['eq'] },
  sort: ['coupon_id'],
});

/** What a list of rules needs of each one. */
export const RULE_FIELDS: readonly string[] = [
  'rule_id',
  'name',
  'is_active',
  'from_date',
  'to_date',
  'website_ids',
  'customer_group_ids',
  'sort_order',
  'stop_rules_processing',
  'simple_action',
  'discount_amount',
  'coupon_type',
  'times_used',
];

/** Whether a rule is for one of the websites a person may see. One that does not say is left out for a limited one. */
export function ruleVisible(call: StoreCall, rule: Row): boolean {
  const { visible } = call;
  const ids = rule['website_ids'];
  return visible === undefined || (Array.isArray(ids) && ids.some((id) => oneOf(visible.websiteIds, id)));
}

/** The websites of a rule without those a person may not see. */
export function ruleWebsites(call: StoreCall, rule: Row): number[] {
  const { visible } = call;
  const ids = Array.isArray(rule['website_ids']) ? rule['website_ids'].map(num) : [];
  return visible === undefined ? ids : ids.filter((id) => visible.websiteIds.includes(id));
}

export type RuleState = 'off' | 'scheduled' | 'ended' | 'running';

/** Active is a switch: a rule that is on may not have begun, or have ended. Whole days, both included, in UTC. */
export function ruleState(rule: Row, now: number): RuleState {
  if (!yes(rule['is_active'])) return 'off';
  const today = new Date(now).toISOString().slice(0, 10);
  const day = (v: unknown) => (typeof v === 'string' && v !== '' ? v.slice(0, 10) : undefined);
  const [from, to] = [day(rule['from_date']), day(rule['to_date'])];
  if (from !== undefined && from > today) return 'scheduled';
  return to !== undefined && to < today ? 'ended' : 'running';
}

const NO_COUPON = 'NO_COUPON';
export const needsCoupon = (rule: Row): boolean | undefined =>
  typeof rule['coupon_type'] === 'string' && rule['coupon_type'] !== ''
    ? rule['coupon_type'] !== NO_COUPON
    : undefined;

const DAY_NOTE = 'state compares the dates of a rule with today in UTC; the store uses its own time zone.';

interface RuleQuestion {
  readonly name?: string | undefined;
  readonly active?: boolean | undefined;
  readonly needs_coupon?: boolean | undefined;
  readonly starts_from?: string | undefined;
  readonly starts_to?: string | undefined;
  readonly ends_from?: string | undefined;
  readonly ends_to?: string | undefined;
}

/** Its database sees no difference between upper and lower case, nor between letters with and without an accent. */
const plainText = (v: unknown): string =>
  String(v ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();

/** The filters of `search_price_rules` as the store would apply them: no upper and lower case, no match without a day. */
export function ruleMatches(q: RuleQuestion, rule: Row): boolean {
  const between = (value: unknown, from: string | undefined, to: string | undefined): boolean => {
    if (from === undefined && to === undefined) return true;
    const at = Date.parse(String(value ?? '').slice(0, 10));
    return (
      !Number.isNaN(at) &&
      (from === undefined || at >= Date.parse(from)) &&
      (to === undefined || at <= Date.parse(to))
    );
  };
  return (
    (q.name === undefined || plainText(rule['name']).includes(plainText(q.name))) &&
    (q.active === undefined || yes(rule['is_active']) === q.active) &&
    (q.needs_coupon === undefined || needsCoupon(rule) === q.needs_coupon) &&
    between(rule['from_date'], q.starts_from, q.starts_to) &&
    between(rule['to_date'], q.ends_from, q.ends_to)
  );
}

const searchPriceRules = defineStoreTool({
  name: 'search_price_rules',
  title: 'Search cart price rules',
  description:
    'Find cart price rules, the promotions and discounts of the shopping cart, by part of the name, whether they are active or need a coupon, and the days they start or end. Shows discount, priority and whether a rule runs now, was scheduled or ended. For conditions of one rule use get_price_rule; for a code use search_coupons. Paged: pass nextCursor back as cursor.',
  pack: 'promotions',
  storeScope: 'filter',
  limitView: 'any',
  cost: 1,
  needs: [priceRules],
  input: {
    name: z.string().min(1).max(100).optional().describe('Part of the name'),
    active: z.boolean().optional().describe('The switch of the rule, whatever its dates'),
    needs_coupon: z.boolean().optional(),
    starts_from: DATE,
    starts_to: DATE,
    ends_from: DATE.describe('Rules without an end are not found by it'),
    ends_to: DATE,
    ...PAGE,
  },
  handler: (args, call) => {
    const now = call.ctx.clock.now();
    const values: Args = {
      ...args,
      active: args.active === undefined ? undefined : args.active ? 1 : 0,
      without: args.needs_coupon === false ? 1 : undefined,
      with: args.needs_coupon === true ? [2, 3] : undefined,
    };
    const wanted = filtersFrom(values, [
      ['name', 'name', 'like'],
      ['active', 'is_active', 'eq'],
      ['without', 'coupon_type', 'eq'],
      ['with', 'coupon_type', 'in'],
      ['starts_from', 'from_date', 'gteq'],
      ['starts_to', 'from_date', 'lteq'],
      ['ends_from', 'to_date', 'gteq'],
      ['ends_to', 'to_date', 'lteq'],
    ]);
    const limited = call.visible !== undefined;
    return pageResult(call, {
      tool: 'search_price_rules',
      noun: 'price rules',
      op: priceRules,
      args,
      input: {
        fields: RULE_FIELDS,
        // The store cannot keep to the websites here. Asked for a name, it would tell by the number of pages what the rules of
        // other websites are called, so for a person with a limit the rows are compared after they came (ADR-0021).
        filters: limited ? [] : wanted,
      },
      keep: (r) => ruleVisible(call, r) && (!limited || ruleMatches(args, r)),
      notes: limited
        ? [
            DAY_NOTE,
            'Each page is searched after it was read, and rules of websites you may not see are left out: a page can be short or empty while later ones are not.',
          ]
        : [DAY_NOTE],
      columns: [
        'rule_id',
        'name',
        'state',
        'from',
        'to',
        'needs_coupon',
        'discount',
        'amount',
        'priority',
        'stops_later_rules',
        'website_ids',
        'times_used',
      ],
      row: (r) => ({
        rule_id: r['rule_id'],
        name: r['name'],
        state: ruleState(r, now),
        from: r['from_date'],
        to: r['to_date'],
        needs_coupon: needsCoupon(r),
        discount: r['simple_action'],
        amount: r['discount_amount'],
        priority: r['sort_order'],
        stops_later_rules: yes(r['stop_rules_processing']),
        website_ids: ruleWebsites(call, r),
        times_used: r['times_used'],
      }),
    });
  },
});

const OPERATOR: Readonly<Record<string, string>> = {
  '==': 'is',
  '!=': 'is not',
  '{}': 'contains',
  '!{}': 'does not contain',
  '()': 'is one of',
  '!()': 'is not one of',
  '<=>': 'is not set',
};
const MAX_LINES = 100;
/** Of one line, and of all: a condition can hold thousands of SKUs, and structured output is not cut elsewhere. */
const MAX_LINE = 2_000;
const MAX_TEXT = 20_000;
const MAX_DEPTH = 8;

/** The conditions of a rule as indented lines. `cut` when the tree is larger than what is shown. */
export function conditionLines(condition: unknown): { readonly lines: string[]; readonly cut: boolean } {
  const lines: string[] = [];
  let cut = false;
  let size = 0;
  const text = (v: unknown): string => {
    if (Array.isArray(v)) return v.map(text).join(', ');
    return v === null || v === undefined || typeof v === 'object' ? '' : String(v);
  };
  const walk = (c: Row, depth: number): void => {
    if (lines.length >= MAX_LINES || depth > MAX_DEPTH || size >= MAX_TEXT) {
      cut = true;
      return;
    }
    const kind = text(c['condition_type']).split('\\').at(-1) ?? '';
    const parts = list(c['conditions']);
    const sign = text(c['operator']);
    const test = `${OPERATOR[sign] ?? sign} ${sign === '<=>' ? '' : text(c['value'])}`.trim();
    const those = `${c['aggregator_type'] === 'any' ? 'any' : 'all'} of these are`;
    const where = text((c['extension_attributes'] as Row | undefined)?.['attribute_scope']);
    const name = `${text(c['attribute_name']) || kind || 'unknown'}${where === '' ? '' : ` (${where})`}`;
    const holds = !['0', 'false'].includes(text(c['value']));
    const line =
      kind === 'Combine'
        ? `${those} ${holds ? 'true' : 'false'}:`
        : kind === 'Found'
          ? `${holds ? 'a' : 'no'} product in the cart for which ${those} true:`
          : kind === 'Subselect'
            ? `total ${name} ${test}, over the products for which ${those} true:`
            : `${name} ${test}`;
    const long = line.length > MAX_LINE;
    if (long) cut = true;
    lines.push(`${'  '.repeat(depth)}- ${long ? `${line.slice(0, MAX_LINE)}…` : line}`);
    size += Math.min(line.length, MAX_LINE);
    for (const p of parts) walk(p, depth + 1);
  };
  if (
    condition !== null &&
    typeof condition === 'object' &&
    list((condition as Row)['conditions']).length > 0
  )
    walk(condition as Row, 0);
  return { lines, cut };
}

const MAX_CODES = 5;

const getPriceRule = defineStoreTool({
  name: 'get_price_rule',
  title: 'Get a cart price rule',
  description:
    'Read one cart price rule by its id: discount, dates, websites, customer groups, limits of use, priority, its conditions in words, labels, and how many coupons it has with a few of the codes. To find rules use search_price_rules; for every code of a rule use search_coupons. Not paged.',
  pack: 'promotions',
  storeScope: 'check',
  limitView: 'any',
  cost: 3,
  needs: [priceRule],
  input: { rule_id: z.number().int().positive() },
  async handler(args, call) {
    const { rule_id } = args;
    const { visible } = call;
    const r = recordIn(
      await call.run(priceRule, {
        params: { rule_id },
        fields: [
          ...RULE_FIELDS,
          'description',
          'uses_per_customer',
          'uses_per_coupon',
          'discount_qty',
          'discount_step',
          'apply_to_shipping',
          'simple_free_shipping',
          'use_auto_generation',
          'store_labels.store_id',
          'store_labels.store_label',
          'condition',
          'action_condition',
        ],
      }),
    );
    // Before anything else is asked: a rule of another website answers like a missing one.
    if (num(r['rule_id']) !== rule_id || !ruleVisible(call, r)) throw noSuchRecord();
    const [groups, codes] = await together([
      attempt(groupNames(call)),
      needsCoupon(r) === false
        ? undefined
        : attempt(
            call
              .run(coupons, {
                fields: ['code', 'rule_id'],
                filters: [{ field: 'rule_id', condition: 'eq', value: rule_id }],
                limit: MAX_CODES,
              })
              .then(rowsIn),
          ),
    ]);
    if (
      codes !== undefined &&
      'value' in codes &&
      !codes.value.rows.every((c) => num(c['rule_id']) === rule_id)
    )
      throw outsideLimit();

    const notes = [DAY_NOTE];
    if ('failed' in groups)
      notes.push(`The names of the customer groups could not be read (${groups.failed}), so ids are shown.`);
    if (codes !== undefined && 'failed' in codes)
      notes.push(`The coupons could not be read (${codes.failed}).`);
    const shownCodes = codes !== undefined && 'value' in codes ? codes.value.rows.map((c) => c['code']) : [];
    const more = codes !== undefined && 'value' in codes && codes.value.hasMore;
    if (more) notes.push(`Only ${shownCodes.length} coupon codes are shown: search_coupons lists them all.`);
    // A total cannot be checked like a row (ADR-0017).
    const total =
      codes === undefined || 'failed' in codes
        ? undefined
        : visible === undefined
          ? codes.value.total
          : more
            ? undefined
            : shownCodes.length;
    const ids = Array.isArray(r['customer_group_ids']) ? r['customer_group_ids'] : [];
    const rule = {
      rule_id: r['rule_id'],
      name: r['name'],
      description: r['description'],
      state: ruleState(r, call.ctx.clock.now()),
      from: r['from_date'],
      to: r['to_date'],
      website_ids: ruleWebsites(call, r),
      customer_groups: ids.map((id) => ('failed' in groups ? id : (groups.value.get(String(id)) ?? id))),
      discount: r['simple_action'],
      amount: r['discount_amount'],
      most_items_discounted: num(r['discount_qty']) > 0 ? r['discount_qty'] : undefined,
      step_of_items: num(r['discount_step']) > 0 ? r['discount_step'] : undefined,
      also_on_shipping: yes(r['apply_to_shipping']),
      free_shipping: r['simple_free_shipping'],
      priority: r['sort_order'],
      stops_later_rules: yes(r['stop_rules_processing']),
      needs_coupon: needsCoupon(r),
      generated_codes: yes(r['use_auto_generation']),
      coupons: total,
      coupon_codes: shownCodes,
      uses_per_coupon: num(r['uses_per_coupon']) || 'no limit',
      uses_per_customer: num(r['uses_per_customer']) || 'no limit',
      times_used: r['times_used'],
    };
    const labels = list(r['store_labels'])
      .filter((l) => visible === undefined || oneOf(visible.viewIds, l['store_id']))
      .map((l) => ({ store_view_id: l['store_id'], label: l['store_label'] }));
    const [cart, items] = [conditionLines(r['condition']), conditionLines(r['action_condition'])];
    if (cart.lines.length === 0) notes.push('It has no conditions for the cart: every cart qualifies.');
    if (items.lines.length === 0)
      notes.push('It has no conditions for the products: the discount is for all of them.');
    if (cart.cut || items.cut) notes.push('The conditions are longer than what is shown.');
    return shapeResult(call.ctx, {
      summary: `One cart price rule, ${call.where}.`,
      notes,
      blocks: [
        { source: 'rule', rows: facts(rule), columns: ['field', 'value'] },
        { source: 'conditions for the cart', text: cart.lines.join('\n') },
        { source: 'products that get the discount', text: items.lines.join('\n') },
        { source: 'labels', rows: labels, columns: ['store_view_id', 'label'] },
      ],
      structured: { rule, cart_conditions: cart.lines, product_conditions: items.lines, labels },
      links: adminLinks(call.connection, [['price_rule', r['rule_id']]]),
    });
  },
});

const searchCoupons = defineStoreTool({
  name: 'search_coupons',
  title: 'Search coupons',
  description:
    'Look up a coupon code: whether it exists, which price rule it belongs to, whether that rule runs now, and how often the code was used. Or list the codes of a rule by its rule_id. Not for the coupon of an order, which get_order shows. Paged: pass nextCursor back as cursor.',
  pack: 'promotions',
  storeScope: 'filter',
  limitView: 'any',
  cost: 2,
  needs: [coupons],
  input: {
    code: z.string().min(1).max(100).optional().describe('The whole code. Give this, rule_id or both'),
    rule_id: z.number().int().positive().optional().describe('Id from search_price_rules'),
    ...PAGE,
  },
  async handler(args, call) {
    if (args.code === undefined && args.rule_id === undefined)
      throw new SabError(ErrorCode.InputInvalid, 'Give a code or a rule_id.', {
        hint: 'search_price_rules finds the rules that need a coupon.',
      });
    const { visible } = call;
    const now = call.ctx.clock.now();
    let rules = new Map<number, Row>();
    let failed: string | undefined;
    const readRules = async (ids: readonly number[]): Promise<void> => {
      // With a limit always asked: one request less would tell that the code is of no rule at all.
      if (ids.length === 0 && visible === undefined) return;
      const read = call
        .run(priceRules, {
          fields: ['rule_id', 'name', 'is_active', 'from_date', 'to_date', 'website_ids'],
          filters: [{ field: 'rule_id', condition: 'in', value: ids.length === 0 ? [0] : ids }],
          limit: 100,
        })
        .then(rowsIn);
      // Without the rule nobody can say whether a limited person may see the coupon, so then the call fails.
      const got = visible === undefined ? await attempt(read) : { value: await read };
      if ('failed' in got) failed = got.failed;
      else
        rules = new Map(
          got.value.rows.filter((r) => ruleVisible(call, r)).map((r) => [num(r['rule_id']), r]),
        );
    };
    // First, for a limited person: more pages of coupons would tell that a rule of another website exists.
    const first = visible !== undefined && args.rule_id !== undefined;
    if (first) {
      await readRules([args.rule_id as number]);
      if (!rules.has(args.rule_id as number)) throw noSuchRecord('search_price_rules finds the ids.');
    }
    const withRules: StoreCall = {
      ...call,
      run: async (op, input) => {
        const got = await call.run(op, input);
        if (!first) await readRules([...new Set(rowsIn(got).rows.map((c) => num(c['rule_id'])))]);
        return got;
      },
    };
    return pageResult(withRules, {
      tool: 'search_coupons',
      noun: 'coupons',
      op: coupons,
      args,
      input: {
        fields: [
          'code',
          'rule_id',
          'usage_limit',
          'usage_per_customer',
          'times_used',
          'expiration_date',
          'created_at',
        ],
        filters: filtersFrom(args, [
          ['code', 'code', 'eq'],
          ['rule_id', 'rule_id', 'eq'],
        ]),
      },
      ...(visible === undefined ? {} : { keep: (c: Row) => rules.has(num(c['rule_id'])) }),
      notes: () => [
        DAY_NOTE,
        ...(failed === undefined
          ? []
          : [`The rules could not be read (${failed}): whether a code works is not known.`]),
      ],
      columns: [
        'code',
        'rule_id',
        'rule',
        'rule_state',
        'times_used',
        'usage_limit',
        'usage_per_customer',
        'expires',
        'created_at',
      ],
      row: (c) => {
        const rule = rules.get(num(c['rule_id']));
        return {
          code: c['code'],
          rule_id: c['rule_id'],
          rule: rule?.['name'],
          rule_state: rule === undefined ? undefined : ruleState(rule, now),
          times_used: c['times_used'],
          usage_limit: num(c['usage_limit']) || 'no limit',
          usage_per_customer: num(c['usage_per_customer']) || 'no limit',
          expires: c['expiration_date'],
          created_at: c['created_at'],
        };
      },
    });
  },
});

export const promotionsAccess: readonly Access[] = [
  {
    permission: 'Marketing > Promotions > Cart Price Rules',
    pack: 'promotions',
    tools: ['search_price_rules', 'get_price_rule', 'search_coupons'],
    op: priceRules,
    input: { fields: ['rule_id'], limit: 1 },
  },
];

export const promotionsPack: Pack = {
  id: 'promotions',
  title: 'Cart price rules and coupons',
  byDefault: false,
  tools: [searchPriceRules, getPriceRule, searchCoupons],
};
