// SPDX-License-Identifier: Apache-2.0
import type { Pack } from '../registry.ts';
import type { Access } from './access.ts';

export const promotionsAccess: readonly Access[] = [];

export const promotionsPack: Pack = {
  id: 'promotions',
  title: 'Cart price rules and coupons',
  byDefault: false,
  tools: [],
};
