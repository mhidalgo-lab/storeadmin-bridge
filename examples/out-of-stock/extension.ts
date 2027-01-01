// SPDX-License-Identifier: Apache-2.0
// A reference code extension (ADR-0024) for Magento Open Source with its inventory modules: which products, of one
// category or of all, have no stock to sell from, and disabling one of them. A manifest cannot do this, because it takes two reads and comparing them.
// See docs/guide/code-extensions.md.
import { defineExtension, type Row, type Store } from 'storeadmin-bridge/sdk';

/** Simple, virtual and downloadable: the other types have no stock of their own. */
const TYPES = ['simple', 'virtual', 'downloadable'];
const PAGE_SIZE = 50;
const SOURCE_PAGES = 3;

/** `here` counts in sources that are marked in stock for the SKU, `elsewhere` in those marked out of stock. */
interface Stock {
  readonly here: number;
  readonly elsewhere: number;
}
const NONE: Stock = { here: 0, elsewhere: 0 };

/** The quantity of each SKU by how its sources are marked. A SKU without a source is not in the map. */
async function stockOf(store: Store<'source_items'>, skus: string[]): Promise<Map<string, Stock>> {
  const stock = new Map<string, Stock>();
  for (let page = 1; skus.length > 0; page++) {
    const { rows, hasMore } = await store.read('source_items', {
      filters: [{ field: 'sku', condition: 'in', value: skus }],
      sort: { field: 'sku', direction: 'ASC' },
      page,
    });
    for (const row of rows) {
      const sku = String(row['sku']);
      const so = stock.get(sku) ?? NONE;
      const quantity = Number(row['quantity']);
      const inStock = Number(row['status']) === 1;
      stock.set(sku, {
        here: so.here + (inStock ? quantity : 0),
        elsewhere: so.elsewhere + (inStock ? 0 : quantity),
      });
    }
    if (!hasMore) break;
    // Rows that were not read could make a product look empty.
    if (page === SOURCE_PAGES) return store.fail('These products are in too many sources to add up.');
  }
  return stock;
}

const productOf = (rows: readonly Row[], sku: string): Row | undefined =>
  rows.find((row) => String(row['sku']).toLowerCase() === sku.toLowerCase());

export default defineExtension({
  apiVersion: 'storeadmin-bridge/code-v1',
  id: 'out-of-stock',
  version: '1.0.0',
  title: 'Products without stock (unofficial example)',
  requires: { modules: ['Magento_InventoryApi'] },
  operations: {
    products: {
      rest: 'GET /V1/products',
      search: { category_id: ['eq'], status: ['eq'], type_id: ['in'], sku: ['eq'] },
      sort: ['sku'],
    },
    source_items: {
      rest: 'GET /V1/inventory/source-items',
      search: { sku: ['in'] },
      sort: ['sku'],
    },
    save_product: {
      rest: 'PUT /V1/products/{sku}',
      params: { sku: { type: 'string' } },
      // 2 is "disabled": the tool cannot send anything else.
      body: { 'product.sku': { type: 'string' }, 'product.status': { value: 2 } },
    },
  },
  tools: {
    list_products: {
      title: 'Products without stock',
      description:
        'Lists the enabled products, of one category or of all, that have no quantity in an inventory source that is marked in stock. A source marked out of stock can still hold units. Reads 50 products a page; ask for the next one with page. Not the salable quantity: open orders are not subtracted.',
      input: {
        category_id: {
          type: 'integer',
          min: 1,
          optional: true,
          description: 'Id of the category, from list_categories',
        },
        page: { type: 'integer', min: 1, max: 1000, optional: true },
      },
      reads: {
        products: { fields: ['sku', 'name'] },
        source_items: { fields: ['sku', 'quantity', 'status'] },
      },
      maxRequests: 1 + SOURCE_PAGES,
      storeScope: 'hidden',
      async run(input, store) {
        const page = input.page ?? 1;
        const products = await store.read('products', {
          filters: [
            ...(input.category_id === undefined
              ? []
              : [{ field: 'category_id', condition: 'eq' as const, value: input.category_id }]),
            { field: 'status', condition: 'eq', value: 1 },
            { field: 'type_id', condition: 'in', value: TYPES },
          ],
          sort: { field: 'sku', direction: 'ASC' },
          limit: PAGE_SIZE,
          page,
        });
        const skus = products.rows.map((row) => String(row['sku']));
        // A comma separates the values of a search, so such a SKU cannot be asked for.
        const asked = skus.filter((sku) => !sku.includes(','));
        const stock = await stockOf(store, asked);
        const empty = products.rows.filter((row) => {
          const sku = String(row['sku']);
          return !sku.includes(',') && (stock.get(sku) ?? NONE).here <= 0;
        });
        return {
          summary: `${empty.length} of ${asked.length} enabled products on page ${page} have no quantity in a source marked in stock.`,
          notes: [
            ...(asked.length < skus.length ? ['Products with a comma in their SKU were not checked.'] : []),
            ...(products.hasMore ? [`There are more products: ask for page ${page + 1}.`] : []),
          ],
          tables: [
            {
              name: 'products',
              columns: ['sku', 'name'],
              rows: empty.map((row) => ({ sku: row['sku'] ?? null, name: row['name'] ?? null })),
            },
          ],
        };
      },
    },
    disable_product: {
      title: 'Disable a product without stock',
      description:
        'Disables one product that has no quantity in an inventory source marked in stock, so that shoppers no longer see it. Units in sources marked out of stock do not count. Refuses a product with stock; to disable one anyway use update_product.',
      input: { sku: { type: 'string', maxLength: 64, description: 'Exact SKU' } },
      reads: {
        products: { fields: ['sku', 'name', 'status', 'type_id'] },
        source_items: { fields: ['sku', 'quantity', 'status'] },
      },
      maxRequests: 1 + SOURCE_PAGES,
      storeScope: 'hidden',
      write: {
        operation: 'save_product',
        scope: 'all',
        shows: {
          name: 'Name',
          quantity: 'Quantity in sources marked in stock',
          elsewhere: 'Quantity in sources marked out of stock',
        },
      },
      async plan(input, store) {
        if (input.sku.includes(',')) return store.fail('A SKU with a comma cannot be checked.');
        const found = await store.read('products', {
          filters: [{ field: 'sku', condition: 'eq', value: input.sku }],
        });
        const product = productOf(found.rows, input.sku);
        if (product === undefined) return store.fail('There is no product with this SKU.');
        if (!TYPES.includes(String(product['type_id'])))
          return store.fail('This type of product has no stock of its own.');
        if (Number(product['status']) === 2) return store.fail('This product is disabled already.');
        const sku = String(product['sku']);
        const { here, elsewhere } = (await stockOf(store, [sku])).get(sku) ?? NONE;
        if (here > 0) return store.fail(`This product has ${here} in sources marked in stock.`);
        return {
          params: { sku },
          body: { product: { sku, status: 2 } },
          before: { 'product.status': product['status'] ?? null },
          shows: { name: product['name'] ?? null, quantity: here, elsewhere },
        };
      },
    },
  },
});
