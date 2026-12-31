// SPDX-License-Identifier: Apache-2.0
import type { PackFixture } from './types.ts';

/** The reports read what the other packs hold. In the French store view the mug has a name of its own. */
export const reportsFixture: PackFixture = {
  lists: () => ({}),
  handler: (r, _path, mark) =>
    r.path === '/rest/fr/V1/products/MUG-1'
      ? [
          200,
          {
            id: 1,
            sku: 'MUG-1',
            name: mark('Tasse'),
            type_id: 'simple',
            status: 1,
            visibility: 4,
            price: 10,
            extension_attributes: { website_ids: [1], category_links: [{ category_id: '3' }] },
            custom_attributes: [{ attribute_code: 'color', value: '7' }],
          },
        ]
      : undefined,
  calls: [
    ['report_catalog_quality', { category_id: 3 }],
    ['report_orders_at_risk', { store_view: 'default' }],
    ['report_promotion_conflicts', {}],
    ['compare_store_views', { sku: 'MUG-1', store_views: ['default', 'fr'] }],
  ],
  silent: ['report_orders_at_risk'],
  limited: {
    report_catalog_quality: [{}, { category_id: 2091 }],
    report_orders_at_risk: [{}, { days: 1 }, { store_view: 'default' }],
    report_promotion_conflicts: [{}],
    // Only one store view is visible there: what works with two is in tools-reports.test.ts.
    compare_store_views: [{ sku: 'QXZ-SKU' }, { sku: 'MUG-1', store_views: ['default', 'qxz_view'] }],
  },
};
