// SPDX-License-Identifier: Apache-2.0
import type { PackFixture } from './types.ts';

type Row = Record<string, unknown>;
type Mark = (text: string) => string;

const time = '2026-05-20 10:00:00';

const company = (mark: Mark): Row => ({
  id: 1,
  // The store sorts by this name of the id.
  entity_id: 1,
  company_name: mark('Sample Workshop'),
  legal_name: mark('Sample Workshop Ltd'),
  status: 1,
  customer_group_id: 4,
  super_user_id: 7,
  sales_representative_id: 1,
  company_email: 'ada@example.com',
  telephone: '5550100',
  street: ['1 Sample Street'],
  city: 'Vienna',
  country_id: 'AT',
  vat_tax_id: 'XX000000',
  comment: mark('Ada pays late'),
  extension_attributes: { quote_config: { is_quote_enabled: true }, is_purchase_order_enabled: false },
});

/** A quote is a cart. The store searches it by other names than those of the answer, so a row holds both. */
const quote = (id: number, status: string | null, over: Row = {}, mark: Mark = (t) => t): Row => ({
  id,
  store_id: 1,
  company_id: 1,
  created_at: time,
  updated_at: time,
  items_count: 2,
  currency: { quote_currency_code: 'EUR' },
  customer: { id: 7, email: 'ada@example.com', firstname: 'Ada', lastname: 'Example' },
  extension_attribute_negotiable_quote: { status },
  extension_attributes: {
    company_id: 1,
    negotiable_quote: {
      quote_id: status === null ? null : id,
      status,
      quote_name: status === null ? null : mark('Mugs for the office'),
      expiration_period: null,
      original_total_price: 100,
      negotiated_total_price: 90,
    },
  },
  ...over,
});

export const b2bFixture: PackFixture = {
  lists: (mark) => ({
    '/company': [
      company(mark),
      { id: 2, entity_id: 2, company_name: 'Waiting Room', status: 0, customer_group_id: 1 },
      { id: 3, entity_id: 3, company_name: 'Blocked Pipes', status: 3, customer_group_id: 9 },
    ],
    '/companyCredits': [
      {
        id: 1,
        company_id: 1,
        credit_limit: 1000,
        balance: -200,
        available_limit: 800,
        currency_code: 'EUR',
        exceed_limit: false,
      },
    ],
    '/sharedCatalog': [
      { id: 1, name: mark('General'), type: 1, customer_group_id: 1, created_at: time },
      { id: 2, name: mark('Workshops'), type: 0, customer_group_id: 4, created_at: time },
    ],
    '/carts/search': [
      quote(11, 'created', {}, mark),
      quote(12, 'declined', { store_id: 2, company_id: 2 }),
      // An ordinary cart has the attribute too, without values.
      quote(13, null),
    ],
  }),
  plain: (mark) => ({
    '/company/1': company(mark),
    '/company/2': { id: 2, company_name: 'Waiting Room', status: 0 },
  }),
  handler: (_r, path) =>
    path === '/company/77' ? [404, { message: 'No such entity with %fieldName = %fieldValue' }] : undefined,
  others: { lists: { '/carts/search': [quote(9701, 'created', { store_id: 9088 }, () => 'QXZ quote')] } },
  calls: [
    ['search_companies', { name: 'm' }],
    ['get_company', { company_id: 1 }],
    ['list_shared_catalogs', {}],
    ['search_quotes', { store_view: 'default' }],
  ],
  limited: { search_quotes: [{}, { limit: 1 }, { status: 'created' }, { store_view: 'default' }] },
};
