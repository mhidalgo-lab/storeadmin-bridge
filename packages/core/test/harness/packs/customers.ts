// SPDX-License-Identifier: Apache-2.0
import type { PackFixture } from './types.ts';

type Row = Record<string, unknown>;

const customer = (id: number, over: Row = {}): Row => ({
  id,
  group_id: 1,
  website_id: 1,
  store_id: 1,
  created_at: `2026-05-0${(id % 9) + 1} 10:00:00`,
  updated_at: '2026-05-20 10:00:00',
  email: `person${id}@example.com`,
  firstname: 'Grace',
  lastname: 'Sample',
  dob: '1990-01-31',
  taxvat: 'TAX-SECRET',
  addresses: [],
  ...over,
});

export const customersFixture: PackFixture = {
  lists: (mark) => ({
    '/customers/search': [
      customer(1, {
        email: 'ada@example.com',
        firstname: mark('Ada'),
        lastname: 'Example',
        custom_attributes: [{ attribute_code: 'nick', value: 'NICK-SECRET' }],
        addresses: [
          {
            firstname: 'Ada',
            lastname: 'Example',
            street: ['1 Sample Street'],
            city: mark('Vienna'),
            region: { region: 'Wien', region_id: 95 },
            postcode: '1010',
            country_id: 'AT',
            telephone: '5550100',
            vat_id: 'TAX-SECRET',
            default_billing: true,
            default_shipping: true,
          },
        ],
      }),
      customer(2, { group_id: 2 }),
      customer(3, { store_id: 2, website_id: 2 }),
    ],
    '/customerGroups/search': [
      { id: 0, code: 'NOT LOGGED IN', tax_class_name: 'Retail Customer' },
      {
        id: 1,
        code: mark('General'),
        tax_class_name: 'Retail Customer',
        extension_attributes: { exclude_website_ids: [2] },
      },
    ],
  }),
  others: {
    lists: {
      '/customers/search': [
        customer(9601, {
          website_id: 9077,
          store_id: 9088,
          email: 'qxz@example.com',
          firstname: 'QXZ',
          lastname: 'QXZ',
        }),
      ],
      // Groups are for the whole store: only the websites they leave out are of others.
      '/customerGroups/search': [
        { id: 8, code: 'Partners', extension_attributes: { exclude_website_ids: [1, 9077] } },
      ],
    },
  },
  calls: [
    ['search_customers', { store_view: 'default' }],
    ['get_customer', { customer_id: 1, store_view: 'default' }],
    ['list_customer_groups', {}],
  ],
  limited: {
    search_customers: [{}, { limit: 1 }, { store_view: 'default' }, { email: 'qxz@example.com' }],
    get_customer: [{ customer_id: 1 }, { email: 'ada@example.com' }, { customer_id: 9601 }],
    list_customer_groups: [{}, { name: 'gen' }],
  },
};
