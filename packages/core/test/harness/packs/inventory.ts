// SPDX-License-Identifier: Apache-2.0
import type { PackFixture } from './types.ts';

// `/inventory/stocks` and `/inventory/source-items` are those of the shop itself (shop.ts).
export const inventoryFixture: PackFixture = {
  lists: (mark) => ({
    '/inventory/sources': [
      {
        source_code: 'default',
        name: mark('Default Source'),
        enabled: true,
        country_id: 'AT',
        contact_name: 'Ada',
        email: 'ada@example.com',
        phone: '5550100',
        street: '1 Sample Street',
        city: 'Vienna',
      },
      {
        source_code: 'east',
        name: mark('East warehouse'),
        enabled: false,
        country_id: 'AT',
        region: mark('Styria'),
        extension_attributes: { is_pickup_location_active: true },
      },
    ],
    '/inventory/stock-source-links': [
      { stock_id: 1, source_code: 'default', priority: 2 },
      { stock_id: 1, source_code: 'east', priority: 1 },
    ],
  }),
  calls: [
    ['list_sources', {}],
    ['list_low_stock', { quantity_to: 20, source: 'east', in_stock: true }],
  ],
  // A SKU, a source code and numbers.
  silent: ['list_low_stock'],
  // Both are hidden from a person with a limit.
  limited: {},
};
