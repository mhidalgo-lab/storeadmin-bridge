// SPDX-License-Identifier: Apache-2.0
// Adobe Commerce with B2B: companies, their credit and catalog, and negotiable quotes (ADR-0021).

import { z } from 'zod';
import { adminLinks } from '../commerce/admin-links.ts';
import type { Row } from '../commerce/answer.ts';
import { outsideLimit } from '../commerce/store-limit.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { shapeResult } from '../output/result.ts';
import type { Pack } from '../registry.ts';
import { defineStoreTool } from '../store-tool.ts';
import { together } from '../together.ts';
import type { Access } from './access.ts';
import { facts } from './catalog.ts';
import { HIDDEN_NOTE } from './orders.ts';
import {
  attempt,
  DATE,
  filtersFrom,
  num,
  oneOf,
  PAGE,
  pageResult,
  recordIn,
  rowsIn,
  storeViewId,
  yes,
} from './shared.ts';

export const companies: Operation = defineOperation('b2b.companies', {
  rest: 'GET /V1/company',
  search: { entity_id: ['eq'], company_name: ['like'], status: ['eq'], customer_group_id: ['eq'] },
  sort: ['entity_id'],
});
export const company: Operation = defineOperation('b2b.company', {
  rest: 'GET /V1/company/{company_id}',
  params: { company_id: { type: 'integer' } },
});
export const credits: Operation = defineOperation('b2b.credits', {
  rest: 'GET /V1/companyCredits',
  search: { company_id: ['eq'] },
});
export const sharedCatalogs: Operation = defineOperation('b2b.shared_catalogs', {
  rest: 'GET /V1/sharedCatalog',
  search: { name: ['like'], type: ['eq'], customer_group_id: ['eq'] },
  sort: ['entity_id'],
});
/** Quotes have no list of their own: they are carts, and the store searches them by this name of the attribute. */
const QUOTE_STATUS = 'extension_attribute_negotiable_quote.status';
export const quotes: Operation = defineOperation('b2b.quotes', {
  rest: 'GET /V1/carts/search',
  search: {
    [QUOTE_STATUS]: ['in'],
    store_id: ['in'],
    company_id: ['eq'],
    created_at: ['gteq', 'lteq'],
    updated_at: ['gteq', 'lteq'],
  },
  sort: ['updated_at', 'entity_id'],
});

const COMPANY_STATUS = ['pending', 'active', 'rejected', 'blocked'] as const;
const companyStatus = (v: unknown): string =>
  v === undefined || v === null ? 'unknown' : (COMPANY_STATUS[num(v)] ?? 'unknown');
const CATALOG_TYPE = ['custom', 'public'] as const;
const GROUP = z.number().int().min(0).optional();

const extra = (r: Row): Row => (r['extension_attributes'] ?? {}) as Row;
const quotesOn = (r: Row): boolean | undefined => {
  const on = (extra(r)['quote_config'] as Row | undefined)?.['is_quote_enabled'];
  return on === undefined || on === null ? undefined : yes(on);
};

const searchCompanies = defineStoreTool({
  name: 'search_companies',
  title: 'Search B2B companies',
  description:
    'Find B2B companies by part of the name, status (pending approval, active, rejected, blocked) or customer group, newest first. For the credit and shared catalog of one company use get_company. Paged: pass nextCursor back as cursor.',
  pack: 'b2b',
  // A company belongs to no website.
  storeScope: 'hidden',
  cost: 1,
  needs: [companies],
  input: {
    name: z.string().min(1).max(100).optional().describe('Part of the company name'),
    status: z.enum(COMPANY_STATUS).optional(),
    customer_group_id: GROUP.describe('Companies whose buyers are in this group'),
    ...PAGE,
  },
  handler: (args, call) =>
    pageResult(call, {
      tool: 'search_companies',
      noun: 'companies',
      op: companies,
      args,
      input: {
        fields: [
          'id',
          'company_name',
          'status',
          'customer_group_id',
          'extension_attributes.quote_config.is_quote_enabled',
        ],
        filters: filtersFrom(
          {
            ...args,
            status: args.status === undefined ? undefined : COMPANY_STATUS.indexOf(args.status),
          },
          [
            ['name', 'company_name', 'like'],
            ['status', 'status', 'eq'],
            ['customer_group_id', 'customer_group_id', 'eq'],
          ],
        ),
      },
      columns: ['company_id', 'name', 'status', 'customer_group_id', 'quotes_allowed'],
      row: (r) => ({
        company_id: r['id'],
        name: r['company_name'],
        status: companyStatus(r['status']),
        customer_group_id: r['customer_group_id'],
        quotes_allowed: quotesOn(r),
      }),
    }),
});

/** Of the people of a company, or what identifies it to an authority: only where customer data is allowed. */
const CONTACT = [
  'company_email',
  'telephone',
  'street',
  'city',
  'region',
  'postcode',
  'country_id',
  'vat_tax_id',
  'reseller_id',
  'comment',
  'reject_reason',
];

const getCompany = defineStoreTool({
  name: 'get_company',
  title: 'Get a B2B company',
  description:
    'Read one B2B company by its id: status, credit limit, balance and what is left to spend, the shared catalog that sets its prices, and whether its buyers may ask for quotes. Contact, address and tax data only where the connection allows customer data. search_companies finds the id. Not paged.',
  pack: 'b2b',
  storeScope: 'hidden',
  cost: 3,
  needs: [company],
  input: { company_id: z.number().int().positive().describe('From search_companies') },
  async handler({ company_id }, call) {
    const personal = call.connection.customerData;
    const c = recordIn(
      await call.run(company, {
        params: { company_id },
        fields: [
          'id',
          'company_name',
          'legal_name',
          'status',
          'rejected_at',
          'customer_group_id',
          'super_user_id',
          'sales_representative_id',
          'extension_attributes.quote_config.is_quote_enabled',
          'extension_attributes.is_purchase_order_enabled',
          ...(personal ? CONTACT : []),
        ],
      }),
    );
    const group = c['customer_group_id'];
    const [credit, catalog] = await together([
      attempt(
        call
          .run(credits, {
            fields: [
              'company_id',
              'credit_limit',
              'balance',
              'available_limit',
              'currency_code',
              'exceed_limit',
            ],
            filters: [{ field: 'company_id', condition: 'eq', value: company_id }],
            limit: 1,
          })
          .then(rowsIn),
      ),
      group === undefined || group === null
        ? undefined
        : attempt(
            call
              .run(sharedCatalogs, {
                fields: ['id', 'name', 'type', 'customer_group_id'],
                filters: [{ field: 'customer_group_id', condition: 'eq', value: num(group) }],
                limit: 1,
              })
              .then(rowsIn),
          ),
    ]);
    const notes = personal ? [] : [HIDDEN_NOTE];
    const purchaseOrders = extra(c)['is_purchase_order_enabled'];
    const record = {
      company_id: c['id'],
      name: c['company_name'],
      legal_name: c['legal_name'],
      status: companyStatus(c['status']),
      rejected_at: c['rejected_at'],
      customer_group_id: group,
      administrator_customer_id: c['super_user_id'],
      sales_representative_id: c['sales_representative_id'],
      quotes_allowed: quotesOn(c),
      purchase_orders_allowed:
        purchaseOrders === undefined || purchaseOrders === null ? undefined : yes(purchaseOrders),
    };

    let money: Row | undefined;
    if ('failed' in credit)
      notes.push(
        `The credit could not be read (${credit.failed}). Stores only give it to an integration that may access everything.`,
      );
    else {
      const k = credit.value.rows[0];
      if (k === undefined) notes.push('The store keeps no credit for this company.');
      else
        money = {
          // Without a limit the store leaves it out: that is not zero.
          limit: k['credit_limit'] ?? undefined,
          balance: k['balance'],
          available: k['available_limit'],
          currency: k['currency_code'],
          may_exceed_limit: yes(k['exceed_limit']),
        };
      if (num(k?.['balance']) < 0) notes.push('A negative balance is what the company owes.');
    }

    let prices: Row | undefined;
    if (catalog !== undefined && 'failed' in catalog)
      notes.push(`The shared catalog could not be read (${catalog.failed}), so it is not known.`);
    else {
      const k = catalog?.value.rows[0];
      if (k === undefined) notes.push('The customer group of this company has no shared catalog.');
      else prices = { shared_catalog_id: k['id'], name: k['name'], type: CATALOG_TYPE[num(k['type'])] };
    }
    const contact = personal
      ? {
          email: c['company_email'],
          telephone: c['telephone'],
          address:
            ['street', 'city', 'region', 'postcode', 'country_id']
              .flatMap((k) => c[k] ?? [])
              .filter((v) => v !== '')
              .join(', ') || undefined,
          vat_tax_id: c['vat_tax_id'],
          reseller_id: c['reseller_id'],
          comment: c['comment'],
          reject_reason: c['reject_reason'],
        }
      : undefined;
    const block = (source: string, r: Row | undefined) =>
      r === undefined ? [] : [{ source, rows: facts(r), columns: ['field', 'value'] }];
    return shapeResult(call.ctx, {
      summary: `One company, ${call.where}.`,
      notes,
      blocks: [
        ...block('company', record),
        ...block('credit', money),
        ...block('shared catalog', prices),
        ...block('contact', contact),
      ],
      structured: {
        company: record,
        ...(money === undefined ? {} : { credit: money }),
        ...(prices === undefined ? {} : { shared_catalog: prices }),
        ...(contact === undefined ? {} : { contact }),
      },
      links: adminLinks(call.connection, [['company', c['id']]]),
    });
  },
});

const listSharedCatalogs = defineStoreTool({
  name: 'list_shared_catalogs',
  title: 'List shared catalogs',
  description:
    'List shared catalogs, the product selections with their own prices for business buyers: whether each is public or custom, and which customer group sees it. search_companies with that group gives its companies. Paged: pass nextCursor back as cursor.',
  pack: 'b2b',
  storeScope: 'hidden',
  cost: 1,
  needs: [sharedCatalogs],
  input: {
    name: z.string().min(1).max(100).optional().describe('Part of the name'),
    type: z.enum(CATALOG_TYPE).optional(),
    customer_group_id: GROUP,
    ...PAGE,
  },
  handler: (args, call) =>
    pageResult(call, {
      tool: 'list_shared_catalogs',
      noun: 'shared catalogs',
      op: sharedCatalogs,
      args,
      input: {
        fields: ['id', 'name', 'description', 'type', 'customer_group_id', 'created_at'],
        filters: filtersFrom(
          { ...args, type: args.type === undefined ? undefined : CATALOG_TYPE.indexOf(args.type) },
          [
            ['name', 'name', 'like'],
            ['type', 'type', 'eq'],
            ['customer_group_id', 'customer_group_id', 'eq'],
          ],
        ),
      },
      columns: ['shared_catalog_id', 'name', 'type', 'customer_group_id', 'created_at', 'description'],
      row: (r) => ({
        shared_catalog_id: r['id'],
        name: r['name'],
        type: CATALOG_TYPE[num(r['type'])] ?? 'unknown',
        customer_group_id: r['customer_group_id'],
        created_at: r['created_at'],
        description: r['description'],
      }),
    }),
});

/** Every state of a quote. A search names them all, because that is what tells a quote from an ordinary cart. */
const QUOTE_STATES = [
  'draft_by_admin',
  'draft_by_customer',
  'created',
  'submitted_by_customer',
  'submitted_by_admin',
  'processing_by_customer',
  'processing_by_admin',
  'ordered',
  'expired',
  'declined',
  'closed',
  'used_as_template_parent',
] as const;
const quoteOf = (r: Row): Row => (extra(r)['negotiable_quote'] ?? {}) as Row;

const searchQuotes = defineStoreTool({
  name: 'search_quotes',
  title: 'Search negotiable quotes',
  description:
    'Find negotiable quotes, the prices that B2B buyers ask for and sellers answer: by status, company or dates, last changed first, with the amount before and after negotiation and the expiry. get_company tells more about the buyer. Paged: pass nextCursor back as cursor.',
  pack: 'b2b',
  storeScope: 'filter',
  views: 'filter',
  cost: 2,
  // Every store has carts: the companies say that this one has B2B.
  needs: [quotes, companies],
  input: {
    status: z
      .enum(QUOTE_STATES)
      .optional()
      .describe(
        'created is new; submitted_by_customer waits for the seller, submitted_by_admin for the buyer',
      ),
    company_id: z.number().int().positive().optional(),
    created_from: DATE,
    created_to: DATE,
    updated_from: DATE,
    updated_to: DATE,
    ...PAGE,
  },
  async handler(args, call) {
    const view = await storeViewId(call);
    const personal = call.connection.customerData;
    const ids = view !== undefined ? [view] : call.visible?.viewIds;
    return pageResult(call, {
      tool: 'search_quotes',
      noun: 'quotes',
      op: quotes,
      args,
      input: {
        fields: [
          'id',
          'store_id',
          'created_at',
          'updated_at',
          'items_count',
          'currency.quote_currency_code',
          'extension_attributes.company_id',
          ...[
            'quote_id',
            'status',
            // Free text, often of the buyer.
            ...(personal ? ['quote_name'] : []),
            'expiration_period',
            'original_total_price',
            'negotiated_total_price',
          ].map((f) => `extension_attributes.negotiable_quote.${f}`),
          ...(personal ? ['customer.id', 'customer.email', 'customer.firstname', 'customer.lastname'] : []),
        ],
        filters: filtersFrom(
          { ...args, states: args.status === undefined ? QUOTE_STATES : [args.status], store_ids: ids },
          [
            ['states', QUOTE_STATUS, 'in'],
            ['store_ids', 'store_id', 'in'],
            ['company_id', 'company_id', 'eq'],
            ['created_from', 'created_at', 'gteq'],
            ['created_to', 'created_at', 'lteq'],
            ['updated_from', 'updated_at', 'gteq'],
            ['updated_to', 'updated_at', 'lteq'],
          ],
        ),
        sort: { field: 'updated_at', tieBy: 'entity_id' },
      },
      ...(call.visible === undefined || ids === undefined
        ? {}
        : { inside: { row: (r: Row) => oneOf(ids, r['store_id']), error: outsideLimit } }),
      // An ordinary cart has the attribute too, but empty. It is never shown.
      keep: (r) => typeof quoteOf(r)['status'] === 'string',
      columns: [
        'quote_id',
        'name',
        'status',
        'total_before',
        'total',
        'currency',
        'lines',
        'company_id',
        'store_view_id',
        'expires_on',
        'created_at',
        'updated_at',
        ...(personal ? ['customer', 'customer_email'] : []),
      ],
      row: (r) => {
        const q = quoteOf(r);
        const who = (r['customer'] ?? {}) as Row;
        return {
          quote_id: r['id'],
          name: q['quote_name'],
          status: q['status'],
          total_before: q['original_total_price'],
          total: q['negotiated_total_price'],
          currency: (r['currency'] as Row | undefined)?.['quote_currency_code'],
          lines: r['items_count'],
          company_id: extra(r)['company_id'],
          store_view_id: r['store_id'],
          expires_on: q['expiration_period'],
          created_at: r['created_at'],
          updated_at: r['updated_at'],
          ...(personal
            ? {
                customer: [who['firstname'], who['lastname']].filter(Boolean).join(' ') || undefined,
                customer_email: who['email'],
                customer_id: who['id'],
              }
            : {}),
        };
      },
    });
  },
});

export const b2bAccess: readonly Access[] = [
  {
    permission: 'Customers > Companies',
    pack: 'b2b',
    tools: ['search_companies', 'get_company', 'search_quotes'],
    op: companies,
    input: { fields: ['id'], limit: 1 },
    optional: true,
  },
  {
    // The endpoint asks for a permission that the tree of an integration does not have.
    permission: 'Company credit (only with Resource Access: All)',
    pack: 'b2b',
    tools: ['get_company'],
    op: credits,
    input: { fields: ['company_id'], limit: 1 },
    optional: true,
  },
  {
    permission: 'Catalog > Shared Catalog',
    pack: 'b2b',
    tools: ['list_shared_catalogs', 'get_company'],
    op: sharedCatalogs,
    input: { fields: ['id'], limit: 1 },
    optional: true,
  },
  {
    permission: 'Carts > Manage carts',
    pack: 'b2b',
    tools: ['search_quotes'],
    op: quotes,
    input: { fields: ['id'], limit: 1 },
    optional: true,
  },
];

export const b2bPack: Pack = {
  id: 'b2b',
  title: 'Companies, shared catalogs and quotes',
  byDefault: false,
  tools: [searchCompanies, getCompany, listSharedCatalogs, searchQuotes],
};
