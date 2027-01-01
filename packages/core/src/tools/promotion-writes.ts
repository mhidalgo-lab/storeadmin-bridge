// SPDX-License-Identifier: Apache-2.0
// New coupon codes for a cart price rule (ADR-0023). Each code is money, so the person sees what the rule gives.
// Measured on the stores (docs/RESEARCH.md): limits of use sent with a code are replaced by those of the rule, and an
// expiry date of a code is kept but not applied at checkout. So neither is an argument.
import { z } from 'zod';
import type { Row } from '../commerce/answer.ts';
import { noSuchRecord } from '../commerce/run.ts';
import { websites } from '../commerce/store-limit.ts';
import { defineWriteOperation, type WriteOperation } from '../commerce/write-operation.ts';
import { ErrorCode, SabError } from '../errors.ts';
import type { Pack } from '../registry.ts';
import { defineStoreWriteTool, type StoreCall } from '../store-tool.ts';
import { together } from '../together.ts';
import type { PreviewChange } from '../writes/types.ts';
import type { WriteAccess } from './access.ts';
import { coupons, priceRule } from './promotions.ts';
import { attempt, num, recordIn, rowsIn, yes } from './shared.ts';

const MAX_GENERATED = 100;
const FORMATS = {
  alphanum: 'letters and digits',
  alpha: 'letters only',
  num: 'digits only',
} as const;

export const createCouponOperation: WriteOperation = defineWriteOperation({
  id: 'promotions.coupon.create',
  write: 'POST /V1/coupons',
  body: z.strictObject({
    coupon: z.strictObject({
      rule_id: z.number().int().positive(),
      code: z.string(),
      is_primary: z.boolean(),
      type: z.literal(0),
    }),
  }),
});
export const generateCouponsOperation: WriteOperation = defineWriteOperation({
  id: 'promotions.coupons.generate',
  write: 'POST /V1/coupons/generate',
  // Codes are saved one by one.
  inPieces: true,
  body: z.strictObject({
    couponSpec: z.strictObject({
      rule_id: z.number().int().positive(),
      quantity: z.number().int().min(1).max(MAX_GENERATED),
      length: z.number().int(),
      format: z.enum(['alphanum', 'alpha', 'num']),
      prefix: z.string().optional(),
      suffix: z.string().optional(),
    }),
  }),
});

const invalid = (message: string, hint?: string): SabError =>
  new SabError(
    ErrorCode.InputInvalid,
    `${message} Nothing was proposed.`,
    hint === undefined ? {} : { hint },
  );

async function rule(call: StoreCall, rule_id: number): Promise<Row> {
  const row = recordIn(
    await call.run(priceRule, {
      params: { rule_id },
      fields: [
        'rule_id',
        'name',
        'is_active',
        'from_date',
        'to_date',
        'website_ids',
        'simple_action',
        'discount_amount',
        'discount_step',
        'simple_free_shipping',
        'coupon_type',
        'use_auto_generation',
        'uses_per_coupon',
        'uses_per_customer',
      ],
    }),
  );
  if (num(row['rule_id']) !== rule_id) throw noSuchRecord('search_price_rules finds the ids.');
  if (row['coupon_type'] === 'NO_COUPON')
    throw invalid(
      'This rule takes no coupon code.',
      'Its coupon setting is changed in the admin of the store.',
    );
  return row;
}

/** Ids, with the codes of the websites where those can be read. */
async function websiteNames(call: StoreCall, ids: unknown): Promise<string> {
  const read = await attempt(call.run(websites, { fields: ['id', 'code'], limit: 100 }).then(rowsIn));
  const codes = new Map('failed' in read ? [] : read.value.rows.map((w) => [num(w['id']), w['code']]));
  const list = Array.isArray(ids) ? ids.map(num) : [];
  return list.map((id) => (codes.has(id) ? `${String(codes.get(id))} (${id})` : String(id))).join(', ');
}

function discount(row: Row): string {
  const amount = num(row['discount_amount']);
  const kinds: Readonly<Record<string, string>> = {
    by_percent: `${amount} percent off each item it applies to`,
    by_fixed: `${amount} off each item it applies to`,
    cart_fixed: `${amount} off the whole cart`,
    buy_x_get_y: `buy ${num(row['discount_step'])}, get ${amount} free`,
  };
  const kind = String(row['simple_action']);
  const free = num(row['simple_free_shipping']) > 0 ? ', and free shipping' : '';
  return `${Object.hasOwn(kinds, kind) ? kinds[kind] : `${kind}, amount ${amount}`}${free}`;
}

const day = (v: unknown): string => (typeof v === 'string' && v !== '' ? v.slice(0, 10) : '');

async function ruleChanges(call: StoreCall, row: Row): Promise<PreviewChange[]> {
  const limit = (v: unknown) => (num(v) > 0 ? num(v) : 'no limit');
  return [
    { label: 'Price rule id', after: num(row['rule_id']) },
    { label: 'Name of the rule', after: String(row['name'] ?? '') },
    { label: 'Discount', after: discount(row) },
    { label: 'Websites', after: await websiteNames(call, row['website_ids']) },
    { label: 'Rule is active', after: yes(row['is_active']) },
    { label: 'First day', after: day(row['from_date']) || 'no start date' },
    { label: 'Last day', after: day(row['to_date']) || 'no end date' },
    { label: 'Uses of each code (from the rule)', after: limit(row['uses_per_coupon']) },
    { label: 'Uses per customer (from the rule)', after: limit(row['uses_per_customer']) },
  ];
}

const RULE_NOTE =
  'The conditions and customer groups of the rule are not shown here, and a rule outside its days gives no discount. ' +
  'A code works as long as its rule does: an expiry date or limits of its own are not applied by the store, so none are set.';

const RULE_ID = z.number().int().positive().describe('Id from search_price_rules');

const createCoupon = defineStoreWriteTool({
  name: 'create_coupon',
  title: 'Create a coupon code',
  description:
    'Add a new coupon that you name yourself, for example SUMMER10, to a price rule that asks shoppers for one specific coupon. Many random ones: generate_coupons. Looking one up: search_coupons. Not paged. Up to 6 store requests.',
  pack: 'promotion-writes',
  storeScope: 'hidden',
  planCost: 4,
  needs: [priceRule, coupons, createCouponOperation],
  input: {
    rule_id: RULE_ID,
    code: z
      .string()
      .min(1)
      .max(255)
      .regex(/^\S(?:.*\S)?$/, 'must be one line without spaces at its ends')
      .describe('The code a shopper types. Upper and lower case are the same'),
  },
  async plan({ rule_id, code }, call) {
    const row = await rule(call, rule_id);
    if (yes(row['use_auto_generation']))
      throw invalid('This rule makes its own codes.', 'Use generate_coupons.');
    const [same, ofRule] = await together([
      call.run(coupons, {
        fields: ['code'],
        filters: [{ field: 'code', condition: 'eq', value: code }],
        limit: 1,
      }),
      call.run(coupons, {
        fields: ['code', 'is_primary'],
        filters: [{ field: 'rule_id', condition: 'eq', value: rule_id }],
        limit: 100,
      }),
    ]);
    if (rowsIn(same).rows.length > 0)
      throw invalid(
        'A coupon with this code exists already.',
        'search_coupons shows which rule it belongs to.',
      );
    const others = rowsIn(ofRule);
    // A rule has at most one primary code: the one its page in the admin shows.
    const primary = !others.hasMore && !others.rows.some((c) => yes(c['is_primary']));
    return {
      operation: createCouponOperation,
      body: { coupon: { rule_id, code, is_primary: primary, type: 0 } },
      scope: 'all',
      summary: `Create one coupon code for price rule ${rule_id} ${call.where}`,
      changes: [{ label: 'New code', after: code }, ...(await ruleChanges(call, row))],
      notes: [
        RULE_NOTE,
        ...(primary
          ? []
          : [
              'The rule has a code already. This one is added: the page of the rule in the admin may not show it.',
            ]),
      ],
      targets: [`rule ${rule_id}`],
    };
  },
  async readBack({ code }, call) {
    const { rows } = rowsIn(
      await call.run(coupons, {
        fields: ['code', 'rule_id', 'usage_limit', 'usage_per_customer'],
        filters: [{ field: 'code', condition: 'eq', value: code }],
        limit: 1,
      }),
    );
    const c = rows[0];
    if (c === undefined) return [{ label: 'Code', after: 'not found: look with search_coupons' }];
    return [
      { label: 'Code', after: String(c['code']) },
      { label: 'Price rule id', after: num(c['rule_id']) },
      { label: 'Uses of the code', after: num(c['usage_limit']) || 'no limit' },
      { label: 'Uses per customer', after: num(c['usage_per_customer']) || 'no limit' },
    ];
  },
});

const AFFIX = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,20}$/, 'must be 1 to 20 letters, digits, - or _')
  .optional();

const generateCoupons = defineStoreWriteTool({
  name: 'generate_coupons',
  title: 'Generate coupon codes',
  description: `Make a batch of new random vouchers, at most ${MAX_GENERATED}, from a promotion with auto generation, one for each partner or customer. The answer lists them. A single one of your own choice: create_coupon. Not paged.`,
  pack: 'promotion-writes',
  storeScope: 'hidden',
  planCost: 2,
  // The answer of the store holds the codes: nothing more is read.
  readBackCost: 0,
  needs: [priceRule, generateCouponsOperation],
  input: {
    rule_id: RULE_ID,
    quantity: z.number().int().min(1).max(MAX_GENERATED),
    length: z.number().int().min(8).max(32).optional().describe('Random characters of each code. Default 12'),
    format: z.enum(['alphanum', 'alpha', 'num']).optional().describe('Default: alphanum'),
    prefix: AFFIX.describe('Before the random part, such as SUMMER-'),
    suffix: AFFIX,
  },
  async plan({ rule_id, quantity, length = 12, format = 'alphanum', prefix, suffix }, call) {
    const row = await rule(call, rule_id);
    if (!yes(row['use_auto_generation']))
      throw invalid('This rule has no auto generation.', 'create_coupon adds a code that you choose.');
    return {
      operation: generateCouponsOperation,
      body: {
        couponSpec: {
          rule_id,
          quantity,
          length,
          format,
          ...(prefix === undefined ? {} : { prefix }),
          ...(suffix === undefined ? {} : { suffix }),
        },
      },
      scope: 'all',
      summary: `Generate ${quantity} coupon code${quantity === 1 ? '' : 's'} for price rule ${rule_id} ${call.where}`,
      changes: [
        { label: 'New codes', after: quantity },
        { label: 'Random characters in each', after: `${length}, ${FORMATS[format]}` },
        { label: 'Before them', after: prefix ?? '' },
        { label: 'After them', after: suffix ?? '' },
        ...(await ruleChanges(call, row)),
      ],
      confirmations: [{ key: 'codes', title: `Make ${quantity} new codes that each give this discount` }],
      notes: [
        RULE_NOTE,
        'The store makes the codes, so they are not known before. If it fails on the way, some may exist: look with search_coupons.',
      ],
      targets: [`rule ${rule_id}`],
    };
  },
  async readBack(_args, _call, _plan, response) {
    if (!Array.isArray(response) || response.some((c) => typeof c !== 'string'))
      return [{ label: 'Codes', after: 'not in the answer: list them with search_coupons' }];
    return (response as string[]).map((code, i) => ({ label: `New code ${i + 1}`, after: code }));
  },
});

export const promotionWritesAccess: readonly WriteAccess[] = [
  {
    permission: 'Marketing > Promotions > Cart Price Rules',
    pack: 'promotion-writes',
    tools: ['create_coupon'],
    op: createCouponOperation,
  },
  {
    permission: 'Marketing > Promotions > Cart Price Rules',
    pack: 'promotion-writes',
    tools: ['generate_coupons'],
    op: generateCouponsOperation,
  },
];

export const promotionWritesPack: Pack = {
  id: 'promotion-writes',
  title: 'New coupon codes',
  byDefault: false,
  tools: [createCoupon, generateCoupons],
};
