// SPDX-License-Identifier: Apache-2.0
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import type { Pack } from '../registry.ts';
import type { Access } from './access.ts';

export const priceRules: Operation = defineOperation('promotions.rules', {
  rest: 'GET /V1/salesRules/search',
  search: { is_active: ['eq'] },
  sort: ['rule_id', 'sort_order'],
});

export const promotionsAccess: readonly Access[] = [];

export const promotionsPack: Pack = {
  id: 'promotions',
  title: 'Cart price rules and coupons',
  byDefault: false,
  tools: [],
};
