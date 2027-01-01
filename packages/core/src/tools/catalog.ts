// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod';
import { adminLinks } from '../commerce/admin-links.ts';
import type { Row } from '../commerce/answer.ts';
import type { Filter } from '../commerce/request.ts';
import { noSuchRecord } from '../commerce/run.ts';
import { outsideLimit } from '../commerce/store-limit.ts';
import { ErrorCode, SabError } from '../errors.ts';
import { defineOperation, type Operation } from '../extensions/manifest.ts';
import { shapeResult } from '../output/result.ts';
import { CACHE_MODEL } from '../query-cache.ts';
import type { Pack } from '../registry.ts';
import { defineStoreTool, LIMIT_COST, type StoreCall } from '../store-tool.ts';
import type { ToolDefinition } from '../tool.ts';
import {
  attempt,
  DATE,
  filtersFrom,
  list,
  num,
  oneOf,
  PAGE,
  pageResult,
  recordIn,
  rowsIn,
  SKU,
  statusName,
  visibilityName,
  yes,
} from './shared.ts';

export const products: Operation = defineOperation('catalog.products', {
  rest: 'GET /V1/products',
  search: {
    sku: ['like', 'eq'],
    name: ['like'],
    status: ['eq'],
    visibility: ['eq', 'in'],
    type_id: ['eq', 'in'],
    category_id: ['eq'],
    website_id: ['in'],
    price: ['eq', 'gteq', 'lteq'],
    // Asked for what is missing only (reports).
    description: ['eq'],
    short_description: ['eq'],
    image: ['eq'],
    weight: ['eq'],
    created_at: ['gteq', 'lteq'],
    updated_at: ['gteq', 'lteq'],
  },
  sort: ['updated_at', 'entity_id'],
});
export const product: Operation = defineOperation('catalog.product', {
  rest: 'GET /V1/products/{sku}',
  params: { sku: { type: 'string' } },
});
/** Whether a product is in one of these websites. A store that does not say which leaves it out. */
export const inWebsites = (p: Row, ids: readonly number[]): boolean => {
  const at = (p['extension_attributes'] as Row | undefined)?.['website_ids'];
  return Array.isArray(at) && at.some((id) => oneOf(ids, id));
};

/**
 * The product with this SKU. One with a slash cannot go into an address, so it is searched. For a person with a limit, one
 * of no visible website is answered exactly like one that does not exist.
 */
export async function readProduct(
  call: StoreCall,
  sku: string,
  fields: readonly string[],
  /** Another store view than the one of the call. The caller checks that the person may see it. */
  storeView?: string,
): Promise<Row> {
  const view = storeView === undefined ? {} : { storeView };
  const { visible } = call;
  const wanted =
    visible === undefined ? fields : [...new Set([...fields, 'sku', 'extension_attributes.website_ids'])];
  const searched = sku.includes('/');
  const missing = () =>
    searched ? new SabError(ErrorCode.NotFound, 'There is no product with this SKU.') : noSuchRecord();
  let found: Row | undefined;
  if (searched) {
    const filters: Filter[] = [{ field: 'sku', condition: 'eq', value: sku }];
    if (visible !== undefined)
      filters.push({ field: 'website_id', condition: 'in', value: visible.websiteIds });
    found = rowsIn(await call.run(products, { ...view, fields: wanted, filters, limit: 1 })).rows[0];
  } else found = recordIn(await call.run(product, { ...view, params: { sku }, fields: wanted }));
  if (found === undefined) throw missing();
  if (
    visible !== undefined &&
    // Another product than the one asked for would lead the next request to one they may not see.
    (String(found['sku']).toLowerCase() !== sku.toLowerCase() || !inWebsites(found, visible.websiteIds))
  )
    throw missing();
  return found;
}

export const categories: Operation = defineOperation(
  'catalog.categories',
  {
    rest: 'GET /V1/categories/list',
    search: {
      entity_id: ['in'],
      name: ['like'],
      parent_id: ['eq'],
      path: ['eq', 'like'],
      is_active: ['eq'],
      level: ['eq'],
    },
    sort: ['position', 'entity_id'],
  },
  undefined,
  CACHE_MODEL,
);

const rootPath = (root: number): string => `1/${root}`;
/** The root itself or below it. "1/2" is not above "1/20". */
const underRoot = (path: unknown, root: number): boolean =>
  typeof path === 'string' && (path === rootPath(root) || path.startsWith(`${rootPath(root)}/`));

/** Which of these categories are in the trees of these roots. A product may be in trees of other websites too. */
export async function categoriesUnder(
  call: StoreCall,
  ids: readonly unknown[],
  roots: readonly number[],
): Promise<unknown[]> {
  const asked = ids.map(num).filter((id) => Number.isInteger(id) && id > 0);
  if (asked.length === 0) return [];
  const { rows } = rowsIn(
    await call.run(categories, {
      fields: ['id', 'path'],
      filters: [{ field: 'entity_id', condition: 'in', value: asked.slice(0, 100) }],
      limit: 100,
    }),
  );
  const inside = rows.filter((r) => roots.some((root) => underRoot(r['path'], root))).map((r) => r['id']);
  return ids.filter((id) => oneOf(asked, id) && inside.some((x) => String(x) === String(id)));
}

/**
 * Whether this caller may not know of the category: then a search in it finds nothing, as with an id that does not
 * exist, or it would say which of their products are also in a category of another website. One request with a limit,
 * none without.
 */
export async function hiddenCategory(call: StoreCall, id: number | undefined): Promise<boolean> {
  if (call.visible === undefined || id === undefined) return false;
  return (await categoriesUnder(call, [id], call.visible.rootCategoryIds)).length === 0;
}

export const attribute: Operation = defineOperation(
  'catalog.attribute',
  { rest: 'GET /V1/products/attributes/{code}', params: { code: { type: 'string' } } },
  undefined,
  CACHE_MODEL,
);

const searchProducts = defineStoreTool({
  name: 'search_products',
  title: 'Search products',
  description:
    'Find products by part of the name or SKU, status, visibility, type, category, price range or dates, as the administration sees them: disabled and hidden ones too. Newest change first. For everything about one SKU use get_product; for why a shopper cannot see it use diagnose_product. Paged: pass nextCursor back as cursor.',
  pack: 'catalog',
  storeScope: 'filter',
  cost: 1,
  // One more for the category.
  limitedCost: 2 + LIMIT_COST,
  needs: [products],
  input: {
    name: z.string().min(1).max(100).optional().describe('Part of the name'),
    sku: z.string().min(1).max(64).optional().describe('Part of the SKU'),
    status: z.enum(['enabled', 'disabled']).optional(),
    visibility: z.enum(['none', 'catalog', 'search', 'both']).optional(),
    type: z
      .string()
      .regex(/^[a-z][a-z0-9_-]{0,31}$/)
      .optional()
      .describe('Such as simple, configurable, bundle, grouped, virtual'),
    category_id: z.number().int().positive().optional().describe('Products assigned to this category'),
    price_from: z.number().min(0).optional(),
    price_to: z.number().min(0).optional(),
    created_from: DATE,
    created_to: DATE,
    updated_from: DATE,
    updated_to: DATE,
    ...PAGE,
  },
  async handler(args, call) {
    const sites = call.visible?.websiteIds;
    const nothing = await hiddenCategory(call, args.category_id);
    const values = {
      website_ids: sites,
      ...args,
      status: args.status === undefined ? undefined : args.status === 'enabled' ? 1 : 2,
      visibility:
        args.visibility === undefined
          ? undefined
          : { none: 1, catalog: 2, search: 3, both: 4 }[args.visibility],
    };
    return pageResult(call, {
      tool: 'search_products',
      noun: 'products',
      op: products,
      args,
      nothing,
      input: {
        fields: [
          'sku',
          'name',
          'type_id',
          'status',
          'visibility',
          'price',
          'updated_at',
          ...(sites === undefined ? [] : ['extension_attributes.website_ids']),
        ],
        filters: filtersFrom(values, [
          ['website_ids', 'website_id', 'in'],
          ['name', 'name', 'like'],
          ['sku', 'sku', 'like'],
          ['status', 'status', 'eq'],
          ['visibility', 'visibility', 'eq'],
          ['type', 'type_id', 'eq'],
          ['category_id', 'category_id', 'eq'],
          ['price_from', 'price', 'gteq'],
          ['price_to', 'price', 'lteq'],
          ['created_from', 'created_at', 'gteq'],
          ['created_to', 'created_at', 'lteq'],
          ['updated_from', 'updated_at', 'gteq'],
          ['updated_to', 'updated_at', 'lteq'],
        ]),
        sort: { field: 'updated_at', tieBy: 'entity_id' },
      },
      ...(sites === undefined
        ? {}
        : { inside: { row: (r: Row) => inWebsites(r, sites), error: outsideLimit } }),
      columns: ['sku', 'name', 'type', 'status', 'visibility', 'price', 'updated_at'],
      row: (r) => ({
        sku: r['sku'],
        name: r['name'],
        type: r['type_id'],
        status: statusName(r['status']),
        visibility: visibilityName(r['visibility']),
        price: r['price'],
        updated_at: r['updated_at'],
      }),
    });
  },
});

const ATTRIBUTE_CODE = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,59}$/, 'must be an attribute code');

const getProduct = defineStoreTool({
  name: 'get_product',
  title: 'Get a product',
  description:
    'Read one product by its exact SKU: status, visibility, price, websites, categories, variants and every attribute value, as saved for the store view. Attribute values of a list are option ids: get_attribute has their labels. For quantities use get_stock. Not paged.',
  pack: 'catalog',
  storeScope: 'check',
  cost: 1,
  // With a limit the categories are read too, to leave out those of other websites.
  limitedCost: 5,
  needs: [product],
  input: {
    sku: SKU,
    attributes: z
      .array(ATTRIBUTE_CODE)
      .min(1)
      .max(50)
      .optional()
      .describe('Only these attributes. Default: all'),
  },
  async handler(args, call) {
    const p = await readProduct(call, args.sku, [
      'id',
      'sku',
      'name',
      'type_id',
      'attribute_set_id',
      'status',
      'visibility',
      'price',
      'weight',
      'created_at',
      'updated_at',
      'extension_attributes.website_ids',
      'extension_attributes.category_links.category_id',
      'extension_attributes.configurable_product_links',
      'custom_attributes',
    ]);
    const more = (p['extension_attributes'] ?? {}) as Row;
    const { visible } = call;
    const notes = ['An attribute that is not listed has no value here.'];
    let websiteIds = more['website_ids'];
    let inCategories = categoryIds(p);
    if (visible !== undefined) {
      websiteIds = (websiteIds as unknown[]).filter((id) => oneOf(visible.websiteIds, id));
      const got = await attempt(categoriesUnder(call, inCategories, visible.rootCategoryIds));
      inCategories = 'failed' in got ? [] : got.value;
      if ('failed' in got)
        notes.push(`The categories could not be checked (${got.failed}), so none are shown.`);
    }
    const record = {
      sku: p['sku'],
      id: p['id'],
      name: p['name'],
      type: p['type_id'],
      attribute_set_id: p['attribute_set_id'],
      status: statusName(p['status']),
      visibility: visibilityName(p['visibility']),
      price: p['price'],
      weight: p['weight'],
      website_ids: websiteIds,
      category_ids: inCategories,
      // A variant may be in other websites only.
      variant_ids: visible === undefined ? more['configurable_product_links'] : undefined,
      created_at: p['created_at'],
      updated_at: p['updated_at'],
    };
    const wanted = args.attributes === undefined ? undefined : new Set(args.attributes);
    const attributes = list(p['custom_attributes'])
      .filter((a) => a['attribute_code'] !== 'category_ids')
      .filter((a) => wanted === undefined || wanted.has(String(a['attribute_code'])))
      .map((a) => ({ attribute: a['attribute_code'], value: a['value'] }));
    return shapeResult(call.ctx, {
      summary: `One product, ${call.where}, with ${attributes.length} attribute value(s).`,
      notes,
      blocks: [
        { source: 'product', rows: facts(record), columns: ['field', 'value'] },
        { source: 'attributes', rows: attributes, columns: ['attribute', 'value'] },
      ],
      structured: { product: record, attributes },
      links: adminLinks(call.connection, [['product', p['id']]]),
    });
  },
});

/** From the links, or from the attribute where the store leaves the links out. */
export function categoryIds(p: Row): unknown[] {
  const links = list((p['extension_attributes'] as Row | undefined)?.['category_links']);
  if (links.length > 0) return links.map((c) => c['category_id']);
  const ids = list(p['custom_attributes']).find((a) => a['attribute_code'] === 'category_ids')?.['value'];
  return Array.isArray(ids) ? ids : [];
}

/** One record as `field | value` lines, without what is empty. */
export const facts = (record: Row): Row[] =>
  Object.entries(record)
    .filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0))
    .map(([field, value]) => ({ field, value }));

const listCategories = defineStoreTool({
  name: 'list_categories',
  title: 'List categories',
  description:
    'List categories by part of the name, parent or level, with their id, place in the tree and whether they are active and in the menu. Go down the tree with parent_id, starting at the root category that list_stores gives. For the products of a category use search_products with category_id. Paged: pass nextCursor back as cursor.',
  pack: 'catalog',
  storeScope: 'filter',
  cost: 1,
  needs: [categories],
  input: {
    name: z.string().min(1).max(100).optional().describe('Part of the name'),
    parent_id: z.number().int().min(0).optional().describe('Only direct children of this category'),
    level: z
      .number()
      .int()
      .min(0)
      .max(20)
      .optional()
      .describe('Depth: 1 is a root category, 2 the main menu'),
    active: z.boolean().optional(),
    ...PAGE,
  },
  handler: (args, call) => {
    // The tree of the store view of the call, and nothing else.
    const root = call.visible?.view?.rootCategoryId;
    if (call.visible !== undefined && root === undefined)
      throw new SabError(
        ErrorCode.UpstreamError,
        'The store does not say which root category this view has.',
      );
    const tree: Filter[] =
      root === undefined ? [] : [{ field: 'path', condition: 'under', value: rootPath(root) }];
    return pageResult(call, {
      tool: 'list_categories',
      noun: 'categories',
      op: categories,
      args,
      input: {
        fields: ['id', 'parent_id', 'name', 'is_active', 'include_in_menu', 'level', 'position', 'path'],
        filters: [
          ...tree,
          ...filtersFrom({ ...args, active: args.active === undefined ? undefined : Number(args.active) }, [
            ['name', 'name', 'like'],
            ['parent_id', 'parent_id', 'eq'],
            ['level', 'level', 'eq'],
            ['active', 'is_active', 'eq'],
          ]),
        ],
        sort: { field: 'position', direction: 'ASC', tieBy: 'entity_id' },
      },
      ...(root === undefined
        ? {}
        : { inside: { row: (r: Row) => underRoot(r['path'], root), error: outsideLimit } }),
      columns: ['id', 'name', 'parent_id', 'active', 'in_menu', 'level', 'path'],
      row: (r) => ({
        id: r['id'],
        name: r['name'],
        parent_id: r['parent_id'],
        active: yes(r['is_active']),
        in_menu: yes(r['include_in_menu']),
        level: r['level'],
        path: r['path'],
      }),
    });
  },
});

const getAttribute = defineStoreTool({
  name: 'get_attribute',
  title: 'Get a product attribute',
  description:
    'Read how one product attribute is set up, by its code: input type, scope, use in search, filters and sorting, and the options with their ids and labels. Use it to understand an attribute value of get_product, or why a filter is missing. Not paged.',
  pack: 'catalog',
  storeScope: 'global',
  cost: 1,
  needs: [attribute],
  input: { code: ATTRIBUTE_CODE.describe('Such as color') },
  async handler(args, call) {
    const a = recordIn(
      await call.run(attribute, {
        params: { code: args.code },
        fields: [
          'attribute_id',
          'attribute_code',
          'default_frontend_label',
          'frontend_input',
          'scope',
          'is_required',
          'is_user_defined',
          'is_unique',
          'is_searchable',
          'is_filterable',
          'is_filterable_in_search',
          'used_for_sort_by',
          'is_comparable',
          'is_visible_on_front',
          'used_in_product_listing',
          'is_used_for_promo_rules',
          'apply_to',
          'options.value',
          'options.label',
        ],
      }),
    );
    const flag = (k: string) => (a[k] === undefined ? undefined : yes(a[k]));
    const record = {
      code: a['attribute_code'],
      id: a['attribute_id'],
      label: a['default_frontend_label'],
      input: a['frontend_input'],
      scope: a['scope'],
      required: flag('is_required'),
      custom: flag('is_user_defined'),
      unique: flag('is_unique'),
      searchable: flag('is_searchable'),
      // 2 is "with products only": still a filter.
      filter_in_categories: num(a['is_filterable']) > 0 || a['is_filterable'] === true,
      filter_in_search: flag('is_filterable_in_search'),
      sortable: flag('used_for_sort_by'),
      comparable: flag('is_comparable'),
      shown_on_product_page: flag('is_visible_on_front'),
      in_product_lists: flag('used_in_product_listing'),
      in_price_rules: flag('is_used_for_promo_rules'),
      product_types: a['apply_to'],
    };
    const options = list(a['options'])
      .filter((o) => String(o['value'] ?? '').trim() !== '')
      .map((o) => ({ id: o['value'], label: o['label'] }));
    return shapeResult(call.ctx, {
      summary: `One attribute with ${options.length} option(s), ${call.where}.`,
      blocks: [
        { source: 'attribute', rows: facts(record), columns: ['field', 'value'] },
        { source: 'options', rows: options, columns: ['id', 'label'] },
      ],
      structured: { attribute: record, options },
      links: adminLinks(call.connection, [['attribute', a['attribute_id']]]),
    });
  },
});

const tools: readonly ToolDefinition[] = [searchProducts, getProduct, listCategories, getAttribute];
export const catalogPack: Pack = {
  id: 'catalog',
  title: 'Products, categories, attributes',
  byDefault: true,
  tools,
};
