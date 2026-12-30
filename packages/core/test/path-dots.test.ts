// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { connectShop } from './harness/shop.ts';

it.each(['.', '..'])('sends nothing for the SKU "%s", which would be another address', async (sku) => {
  const t = await connectShop();
  const r = await t.call('get_product', { sku });
  expect(r.text).toMatch(/^SAB_INPUT_INVALID/);
  expect(r.requests).toEqual([]);
});
