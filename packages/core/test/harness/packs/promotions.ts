// SPDX-License-Identifier: Apache-2.0
import type { PackFixture } from './types.ts';

type Row = Record<string, unknown>;
type Mark = (text: string) => string;

const RULE = 'Magento\\SalesRule\\Model\\Rule\\Condition';
const leaf = (attribute_name: string, operator: string, value: unknown, type = 'Address'): Row => ({
  condition_type: `${RULE}\\${type}`,
  attribute_name,
  operator,
  value,
});

export const priceRuleRow = (rule_id: number, over: Row = {}): Row => ({
  rule_id,
  name: `Rule ${rule_id}`,
  is_active: true,
  website_ids: [1],
  customer_group_ids: [0, 1],
  sort_order: 1,
  stop_rules_processing: false,
  simple_action: 'by_percent',
  discount_amount: 10,
  coupon_type: 'NO_COUPON',
  use_auto_generation: false,
  uses_per_customer: 0,
  uses_per_coupon: 0,
  times_used: 3,
  ...over,
});

const rules = (mark: Mark): Row[] => [
  priceRuleRow(4, {
    name: mark('Welcome'),
    description: mark('For new customers'),
    coupon_type: 'SPECIFIC_COUPON',
    // The last website is one that a limited person does not see (twoSites).
    website_ids: [1, 2],
    store_labels: [
      { store_id: 1, store_label: mark('Welcome!') },
      { store_id: 2, store_label: 'Bienvenue' },
    ],
    condition: {
      condition_type: `${RULE}\\Combine`,
      aggregator_type: 'all',
      operator: null,
      value: '1',
      conditions: [
        {
          condition_type: `${RULE}\\Combine`,
          aggregator_type: 'any',
          value: '0',
          conditions: [leaf('base_subtotal', '>=', '100'), leaf('country_id', '()', ['AT', mark('DE')])],
        },
        {
          condition_type: `${RULE}\\Product\\Subselect`,
          attribute_name: 'qty',
          operator: '>=',
          value: '2',
          aggregator_type: 'all',
          conditions: [leaf('sku', '{}', 'MUG', 'Product')],
        },
      ],
    },
  }),
  priceRuleRow(5, { from_date: '2026-01-01', to_date: '2026-01-31' }),
  priceRuleRow(6, { from_date: '2026-07-01', stop_rules_processing: true }),
  priceRuleRow(7, { is_active: false }),
];
const coupon = (coupon_id: number, rule_id: number, code: string): Row => ({
  coupon_id,
  rule_id,
  code,
  usage_limit: 0,
  usage_per_customer: 1,
  times_used: 2,
  created_at: '2026-05-20 10:00:00',
});
const theirs = priceRuleRow(9601, {
  name: 'QXZ rule',
  website_ids: [9077],
  coupon_type: 'SPECIFIC_COUPON',
  store_labels: [{ store_id: 9088, store_label: 'QXZ label' }],
});

export const promotionsFixture: PackFixture = {
  lists: (mark) => ({
    '/salesRules/search': rules(mark),
    '/coupons/search': [coupon(1, 4, mark('WELCOME')), coupon(2, 4, 'WELCOME-2')],
  }),
  plain: (mark) =>
    Object.fromEntries(
      [
        ...rules(mark),
        // A rule that makes codes in batches. Not in the list that the read tools search.
        priceRuleRow(8, {
          name: mark('Partners'),
          coupon_type: 'SPECIFIC_COUPON',
          use_auto_generation: true,
        }),
      ].map((r) => [`/salesRules/${r['rule_id']}`, r]),
    ),
  // Like the store: a rule that does not exist.
  handler: (_r, path) =>
    /^\/salesRules\/77+$/.test(path) ? [404, { message: 'No such entity.' }] : undefined,
  others: {
    lists: {
      '/salesRules/search': [theirs],
      '/coupons/search': Array.from({ length: 30 }, (_, i) => coupon(9601, 9601, `QXZ-${i}`)),
    },
    plain: { '/salesRules/9601': theirs },
  },
  calls: [
    ['search_price_rules', {}],
    ['get_price_rule', { rule_id: 4 }],
    ['search_coupons', { rule_id: 4 }],
  ],
  writeCalls: [
    ['create_coupon', { rule_id: 4, code: 'SUMMER10' }],
    ['generate_coupons', { rule_id: 8, quantity: 2 }],
  ],
  limited: {
    search_price_rules: [{}, { limit: 1 }, { active: true }],
    get_price_rule: [{ rule_id: 4 }, { rule_id: 5 }, { rule_id: 9601 }],
    search_coupons: [{ rule_id: 4 }, { code: 'WELCOME' }, { rule_id: 9601 }, { code: 'QXZ-1' }],
  },
};
