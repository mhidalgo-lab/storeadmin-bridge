// SPDX-License-Identifier: Apache-2.0
// An invented store with price rules and coupons that saves a code as the real ones do: limits of use come from the
// rule, whatever was sent.
import type { Handler } from '../fake-store.ts';
import { priceRuleRow } from './promotions.ts';

type Row = Record<string, unknown>;

export interface CouponShop {
  readonly rules: Row[];
  readonly coupons: Row[];
  readonly store: Handler;
}

export function couponShop(mark: (text: string) => string = (t) => t): CouponShop {
  const rules = [
    priceRuleRow(1, { name: mark('No code') }),
    priceRuleRow(4, {
      name: mark('Welcome'),
      coupon_type: 'SPECIFIC_COUPON',
      website_ids: [1],
      uses_per_customer: 1,
      uses_per_coupon: 100,
      to_date: '2026-12-31',
    }),
    priceRuleRow(6, {
      name: mark('Partners'),
      coupon_type: 'SPECIFIC_COUPON',
      use_auto_generation: true,
      simple_action: 'cart_fixed',
      discount_amount: 5,
    }),
  ];
  const coupons: Row[] = [{ coupon_id: 1, rule_id: 4, code: 'WELCOME', is_primary: true }];
  const store: Handler = (r) => {
    const rule = /\/V1\/salesRules\/(\d+)$/.exec(r.path)?.[1];
    if (rule !== undefined) {
      const row = rules.find((x) => String(x['rule_id']) === rule);
      return row === undefined ? [404, { message: 'No such entity.' }] : [200, row];
    }
    if (r.path.endsWith('/V1/store/websites')) return [200, [{ id: 1, code: mark('base') }]];
    if (r.path.endsWith('/V1/coupons/search')) {
      // By code or by rule, one filter; the store compares codes without regard to upper and lower case.
      const at = (key: string) => r.query.get(`searchCriteria[filterGroups][0][filters][0][${key}]`) ?? '';
      const found = coupons.filter((c) => String(c[at('field')]).toLowerCase() === at('value').toLowerCase());
      return [200, { items: found.length === 0 ? null : found, total_count: found.length }];
    }
    if (r.method === 'POST' && r.path.endsWith('/V1/coupons')) {
      const { coupon } = r.body as { coupon: Row };
      const of = rules.find((x) => x['rule_id'] === coupon['rule_id']) as Row;
      const made = {
        ...coupon,
        coupon_id: coupons.length + 1,
        usage_limit: of['uses_per_coupon'],
        usage_per_customer: of['uses_per_customer'],
      };
      coupons.push(made);
      return [200, made];
    }
    if (r.method === 'POST' && r.path.endsWith('/V1/coupons/generate')) {
      const { couponSpec } = r.body as { couponSpec: Row };
      const codes = Array.from(
        { length: Number(couponSpec['quantity']) },
        (_, i) =>
          `${couponSpec['prefix'] ?? ''}${mark('AB')}${String(i).padStart(6, '0')}${couponSpec['suffix'] ?? ''}`,
      );
      coupons.push(...codes.map((code) => ({ rule_id: couponSpec['rule_id'], code })));
      return [200, codes];
    }
    return undefined;
  };
  return { rules, coupons, store };
}
