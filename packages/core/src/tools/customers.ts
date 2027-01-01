// SPDX-License-Identifier: Apache-2.0
// Customers and their groups (ADR-0021). Without permission for customer data only ids, groups and dates are asked for.

import { z } from 'zod';
import { adminLinks } from '../commerce/admin-links.ts';
import type { Row } from '../commerce/answer.ts';
import type { Filter } from '../commerce/request.ts';
import { noSuchRecord } from '../commerce/run.ts';
import { outsideLimit } from '../commerce/store-limit.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { shapeResult } from '../output/result.ts';
import { CACHE_LABELS } from '../query-cache.ts';
import type { Pack } from '../registry.ts';
import { defineStoreTool, type StoreCall } from '../store-tool.ts';
import { together } from '../together.ts';
import type { Access } from './access.ts';
import { facts } from './catalog.ts';
import { HIDDEN_NOTE } from './orders.ts';
import {
  attempt,
  DATE,
  filtersFrom,
  list,
  num,
  oneOf,
  PAGE,
  pageResult,
  rowsIn,
  storeViewId,
} from './shared.ts';

export const customers: Operation = defineOperation('customer.customers', {
  rest: 'GET /V1/customers/search',
  search: {
    entity_id: ['eq'],
    email: ['eq'],
    lastname: ['like'],
    group_id: ['eq'],
    website_id: ['in'],
    store_id: ['eq', 'in'],
    created_at: ['gteq', 'lteq'],
    updated_at: ['gteq', 'lteq'],
  },
  sort: ['created_at', 'entity_id'],
});
export const customerGroups: Operation = defineOperation(
  'customer.groups',
  { rest: 'GET /V1/customerGroups/search', search: { code: ['like'] }, sort: ['id'] },
  undefined,
  CACHE_LABELS,
);

/** The names of the groups by id, as text. A store has few of them; one past the first hundred keeps its id only. */
export async function groupNames(call: StoreCall): Promise<Map<string, unknown>> {
  const { rows } = rowsIn(
    await call.run(customerGroups, {
      fields: ['id', 'code'],
      sort: { field: 'id', direction: 'ASC' },
      limit: 100,
    }),
  );
  return new Map(rows.map((g) => [String(g['id']), g['code']]));
}

/** Not about who the person is. */
const PLAIN = ['id', 'group_id', 'website_id', 'store_id', 'created_at', 'updated_at'];
const NAME = ['firstname', 'lastname', 'email'];
const ADDRESS = [
  'firstname',
  'lastname',
  'company',
  'street',
  'city',
  'region.region',
  'postcode',
  'country_id',
  'telephone',
  'default_billing',
  'default_shipping',
];

const fullName = (r: Row): string | undefined =>
  [r['firstname'], r['lastname']].filter(Boolean).join(' ') || undefined;
const EMAIL = z.email().max(200).optional().describe('Only where the connection allows customer data');

function needsCustomerData(call: StoreCall, values: readonly unknown[]): void {
  if (call.connection.customerData || values.every((v) => v === undefined)) return;
  throw new SabError(
    ErrorCode.InputInvalid,
    'This connection does not allow customer data, so it cannot search by it.',
    { hint: 'Use the customer id, the group or a date.' },
  );
}

/**
 * The store view that was named and, for a person with a limit, what they may see: everybody of a website they have whole,
 * else who signed up in one of their store views (ADR-0021). The store does the filtering: rows dropped here would show
 * by the number of pages that there are more people, and by a search for a name what they are called.
 */
function scope(
  call: StoreCall,
  view: number | undefined,
): { filters: Filter[]; inside: (r: Row) => boolean } {
  const named: Filter[] = view === undefined ? [] : [{ field: 'store_id', condition: 'eq', value: view }];
  const { visible } = call;
  if (visible === undefined) return { filters: named, inside: () => true };
  const whole = call.connection.storeLimit?.websites ?? [];
  const sites = [
    ...new Set(visible.views.filter((v) => whole.includes(v.websiteCode)).map((v) => v.websiteId)),
  ];
  const views: Filter = { field: 'store_id', condition: 'in', value: visible.viewIds };
  return {
    filters: [
      ...named,
      sites.length === 0 ? views : { field: 'website_id', condition: 'in', value: sites, or: views },
    ],
    inside: (r) =>
      oneOf(visible.websiteIds, r['website_id']) &&
      (oneOf(sites, r['website_id']) || oneOf(visible.viewIds, r['store_id'])) &&
      (view === undefined || oneOf([view], r['store_id'])),
  };
}

const plain = (r: Row): Row => ({
  customer_id: r['id'],
  group_id: r['group_id'],
  website_id: r['website_id'],
  store_view_id: r['store_id'],
  created_at: r['created_at'],
  updated_at: r['updated_at'],
});

const searchCustomers = defineStoreTool({
  name: 'search_customers',
  title: 'Search customers',
  description:
    'Find or count the customers who registered, by group, day the account was made or last edited, or store view they signed up in. By last name or e-mail only where the connection allows customer data; otherwise just ids, groups and dates. For the addresses of one person use get_customer. Paged: pass nextCursor back as cursor.',
  pack: 'customers',
  storeScope: 'filter',
  views: 'filter',
  cost: 2,
  needs: [customers],
  input: {
    group_id: z.number().int().min(0).optional().describe('Id from list_customer_groups'),
    created_from: DATE,
    created_to: DATE,
    updated_from: DATE,
    updated_to: DATE,
    last_name: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('Part of it. Only where the connection allows customer data'),
    email: EMAIL,
    ...PAGE,
  },
  async handler(args, call) {
    needsCustomerData(call, [args.last_name, args.email]);
    const personal = call.connection.customerData;
    const { filters, inside } = scope(call, await storeViewId(call));
    return pageResult(call, {
      tool: 'search_customers',
      noun: 'customers',
      op: customers,
      args,
      input: {
        fields: [...PLAIN, ...(personal ? NAME : [])],
        filters: [
          ...filters,
          ...filtersFrom(args, [
            ['group_id', 'group_id', 'eq'],
            ['created_from', 'created_at', 'gteq'],
            ['created_to', 'created_at', 'lteq'],
            ['updated_from', 'updated_at', 'gteq'],
            ['updated_to', 'updated_at', 'lteq'],
            ['last_name', 'lastname', 'like'],
            ['email', 'email', 'eq'],
          ]),
        ],
        sort: { field: 'created_at', tieBy: 'entity_id' },
      },
      inside: { row: inside, error: outsideLimit },
      notes: personal ? [] : [HIDDEN_NOTE],
      columns: [
        'customer_id',
        ...(personal ? ['name', 'email'] : []),
        'group_id',
        'website_id',
        'store_view_id',
        'created_at',
        'updated_at',
      ],
      row: (r) => ({ ...plain(r), ...(personal ? { name: fullName(r), email: r['email'] } : {}) }),
    });
  },
});

const getCustomer = defineStoreTool({
  name: 'get_customer',
  title: 'Get a customer',
  description:
    'Read one customer account by id: name of its customer group, website, dates and, where personal data is allowed, e-mail and address book. To find accounts use search_customers; for what somebody bought use search_orders. Not paged.',
  pack: 'customers',
  storeScope: 'check',
  views: 'filter',
  cost: 3,
  needs: [customers],
  input: {
    customer_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Id from search_customers. Give this or email'),
    email: EMAIL,
  },
  async handler(args, call) {
    needsCustomerData(call, [args.email]);
    if ((args.customer_id === undefined) === (args.email === undefined))
      throw new SabError(ErrorCode.InputInvalid, 'Give either customer_id or email.');
    const personal = call.connection.customerData;
    const { filters, inside } = scope(call, await storeViewId(call));
    const [{ rows }, groups] = await together([
      call
        .run(customers, {
          fields: [...PLAIN, ...(personal ? [...NAME, ...ADDRESS.map((f) => `addresses.${f}`)] : [])],
          filters: [
            ...filters,
            ...filtersFrom(args, [
              ['customer_id', 'entity_id', 'eq'],
              ['email', 'email', 'eq'],
            ]),
          ],
          limit: 2,
        })
        .then(rowsIn),
      attempt(groupNames(call)),
    ]);
    // Somebody outside the limit does not exist, also when the store sends them in spite of the filter.
    const found = rows.filter(
      (r) =>
        inside(r) &&
        (args.email === undefined
          ? String(r['id']) === String(args.customer_id)
          : String(r['email']).toLowerCase() === args.email.toLowerCase()),
    );
    if (found.length > 1)
      throw new SabError(ErrorCode.InputInvalid, 'Several websites have a customer with this e-mail.', {
        hint: 'Use customer_id from search_customers.',
      });
    const c = found[0];
    if (c === undefined) throw noSuchRecord('search_customers finds the ids.');
    const customer = {
      ...plain(c),
      group: 'failed' in groups ? undefined : groups.value.get(String(c['group_id'])),
      ...(personal ? { name: fullName(c), email: c['email'] } : {}),
    };
    const addresses = personal
      ? list(c['addresses']).map((a) => ({
          name: fullName(a),
          company: a['company'],
          street: a['street'],
          postcode: a['postcode'],
          city: a['city'],
          region: (a['region'] as Row | undefined)?.['region'],
          country: a['country_id'],
          telephone: a['telephone'],
          default_for:
            [a['default_billing'] === true && 'billing', a['default_shipping'] === true && 'shipping']
              .filter(Boolean)
              .join(', ') || undefined,
        }))
      : undefined;
    return shapeResult(call.ctx, {
      summary: `One customer${addresses === undefined ? '' : ` with ${addresses.length} address(es)`}, ${call.where}.`,
      notes: [
        ...(personal ? [] : [HIDDEN_NOTE]),
        ...('failed' in groups ? [`The names of the groups could not be read (${groups.failed}).`] : []),
      ],
      blocks: [
        { source: 'customer', rows: facts(customer), columns: ['field', 'value'] },
        ...(addresses === undefined
          ? []
          : [
              {
                source: 'addresses',
                rows: addresses,
                columns: [
                  'name',
                  'company',
                  'street',
                  'postcode',
                  'city',
                  'region',
                  'country',
                  'telephone',
                  'default_for',
                ],
              },
            ]),
      ],
      structured: { customer, ...(addresses === undefined ? {} : { addresses }) },
      links: adminLinks(call.connection, [['customer', c['id']]]),
    });
  },
});

const listCustomerGroups = defineStoreTool({
  name: 'list_customer_groups',
  title: 'List customer groups',
  description:
    'Show which customer groups exist, such as General, Wholesale or guests (NOT LOGGED IN), with id and tax class. Price rules and tier prices refer to them by number. For the people in one use search_customers with group_id. Paged: pass nextCursor back as cursor.',
  pack: 'customers',
  storeScope: 'global',
  limitView: 'any',
  cost: 1,
  needs: [customerGroups],
  input: { name: z.string().min(1).max(32).optional().describe('Part of the name'), ...PAGE },
  handler: (args, call) => {
    const sites = call.visible?.websiteIds;
    return pageResult(call, {
      tool: 'list_customer_groups',
      noun: 'customer groups',
      op: customerGroups,
      args,
      input: {
        fields: ['id', 'code', 'tax_class_name', 'extension_attributes.exclude_website_ids'],
        filters: filtersFrom(args, [['name', 'code', 'like']]),
        sort: { field: 'id', direction: 'ASC' },
      },
      columns: ['group_id', 'name', 'tax_class', 'not_in_website_ids'],
      row: (r) => {
        const without = (r['extension_attributes'] as Row | undefined)?.['exclude_website_ids'];
        const shown = Array.isArray(without)
          ? without.map(num).filter((id) => sites === undefined || sites.includes(id))
          : [];
        return {
          group_id: r['id'],
          name: r['code'],
          tax_class: r['tax_class_name'],
          ...(shown.length === 0 ? {} : { not_in_website_ids: shown }),
        };
      },
    });
  },
});

export const customersAccess: readonly Access[] = [
  {
    permission: 'Customers',
    pack: 'customers',
    tools: ['search_customers', 'get_customer'],
    op: customers,
    input: { fields: ['id'], limit: 1 },
  },
  {
    permission: 'Customers > Customer Groups',
    pack: 'customers',
    tools: ['list_customer_groups', 'get_customer', 'get_price_rule'],
    op: customerGroups,
    input: { fields: ['id'], limit: 1 },
  },
];

export const customersPack: Pack = {
  id: 'customers',
  title: 'Customers and customer groups',
  byDefault: false,
  tools: [searchCustomers, getCustomer, listCustomerGroups],
};
