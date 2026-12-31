// SPDX-License-Identifier: Apache-2.0
// The permission each built-in operation needs, by the names a person sees in the admin of the store (System >
// Extensions > Integrations > API). Taken from the platform's own webapi.xml and acl.xml. `doctor` tries each one.
import type { OperationInput } from '../commerce/request.ts';
import type { WriteOperation } from '../commerce/write-operation.ts';
import type { Operation } from '../extensions/manifest.ts';
import { b2bAccess } from './b2b.ts';
import { attribute, categories, product } from './catalog.ts';
import {
  saveBasePrice,
  saveProduct,
  saveSourceItems,
  saveSpecialPrice,
  saveStockItem,
} from './catalog-writes.ts';
import { contentAccess } from './content.ts';
import { contentWritesAccess } from './content-writes.ts';
import { customersAccess } from './customers.ts';
import { inventoryAccess } from './inventory.ts';
import { addComment, addTrack, shipOrder } from './order-writes.ts';
import { creditMemos, invoices, orders, shipments } from './orders.ts';
import { promotionWritesAccess } from './promotion-writes.ts';
import { promotionsAccess } from './promotions.ts';
import { reportsAccess } from './reports.ts';
import { returnsAccess } from './returns.ts';
import { storeViews } from './shared.ts';
import { salable, sourceItems, stockItem, stocks } from './stock.ts';

export interface Access {
  /** Where to tick it. */
  readonly permission: string;
  readonly pack: string;
  /** Tools that lose something without it. */
  readonly tools: readonly string[];
  readonly op: Operation;
  /** The smallest question that shows whether it is allowed. "Not found" means yes. */
  readonly input: OperationInput;
  /** Not every store has it: then its absence is not a problem. */
  readonly optional?: true;
}

/** The permission a write needs. It cannot be tried without changing something: `doctor` reads the list of endpoints. */
export interface WriteAccess {
  readonly permission: string;
  readonly pack: string;
  readonly tools: readonly string[];
  readonly op: WriteOperation;
  /** Only for a store that has this module, or only for one that does not. */
  readonly module?: { readonly name: string; readonly present: boolean };
}

const INVENTORY = 'Magento_InventoryApi';

export const WRITE_ACCESS: readonly WriteAccess[] = Object.freeze([
  {
    permission: 'Sales > Operations > Orders > Actions > Comment',
    pack: 'order-writes',
    tools: ['add_order_comment'],
    op: addComment,
  },
  {
    permission: 'Sales > Operations > Orders > Actions > Ship',
    pack: 'order-writes',
    tools: ['create_shipment'],
    op: shipOrder,
  },
  {
    permission: 'Sales > Operations > Shipments',
    pack: 'order-writes',
    tools: ['add_shipment_tracking'],
    op: addTrack,
  },
  {
    permission: 'Stores > Inventory > Stocks > Source Item Assigning',
    pack: 'catalog-writes',
    tools: ['update_stock'],
    op: saveSourceItems,
    module: { name: INVENTORY, present: true },
  },
  {
    permission: 'Catalog > Inventory',
    pack: 'catalog-writes',
    tools: ['update_stock'],
    op: saveStockItem,
    module: { name: INVENTORY, present: false },
  },
  { permission: 'Catalog', pack: 'catalog-writes', tools: ['update_price'], op: saveBasePrice },
  { permission: 'Catalog', pack: 'catalog-writes', tools: ['update_price'], op: saveSpecialPrice },
  {
    permission: 'Catalog > Inventory > Products',
    pack: 'catalog-writes',
    tools: ['update_product'],
    op: saveProduct,
  },
  ...promotionWritesAccess,
  ...contentWritesAccess,
]);

/** No store has it, and it is not a secret. */
const NOBODY = 'storeadmin-bridge-check';
const one = (field: string): OperationInput => ({ fields: [field], limit: 1 });

export const ACCESS: readonly Access[] = Object.freeze([
  {
    permission: 'Stores > Settings > All Stores',
    pack: 'core',
    tools: ['list_stores', 'every tool with store_view', 'update_price'],
    op: storeViews,
    input: { fields: ['code'], limit: 100 },
  },
  {
    permission: 'Catalog > Inventory > Products',
    pack: 'catalog',
    tools: [
      'search_products',
      'get_product',
      'diagnose_product',
      'update_stock',
      'update_price',
      'update_product',
    ],
    op: product,
    input: { fields: ['sku'], params: { sku: NOBODY } },
  },
  {
    permission: 'Catalog > Inventory > Categories',
    pack: 'catalog',
    tools: ['list_categories'],
    op: categories,
    input: one('id'),
  },
  {
    permission: 'Stores > Attributes > Product',
    pack: 'catalog',
    tools: ['get_attribute', 'update_price'],
    op: attribute,
    input: { fields: ['attribute_code'], params: { code: 'sku' } },
  },
  {
    permission: 'Sales > Operations > Orders > Actions > View',
    pack: 'orders',
    tools: [
      'search_orders',
      'get_order',
      'list_order_documents',
      'diagnose_order',
      'add_order_comment',
      'create_shipment',
    ],
    op: orders,
    input: one('entity_id'),
  },
  {
    permission: 'Sales > Operations > Invoices',
    pack: 'orders',
    tools: ['list_order_documents'],
    op: invoices,
    input: one('entity_id'),
  },
  {
    permission: 'Sales > Operations > Shipments',
    pack: 'orders',
    tools: ['list_order_documents', 'create_shipment', 'add_shipment_tracking'],
    op: shipments,
    input: one('entity_id'),
  },
  {
    permission: 'Sales > Operations > Credit Memos',
    pack: 'orders',
    tools: ['list_order_documents'],
    op: creditMemos,
    input: one('entity_id'),
  },
  {
    permission: 'Catalog > Inventory',
    pack: 'stock',
    tools: ['get_stock', 'diagnose_product', 'update_stock'],
    op: stockItem,
    input: { fields: ['qty'], params: { sku: NOBODY } },
  },
  {
    permission: 'Stores > Inventory > Sources',
    pack: 'stock',
    tools: ['get_stock', 'update_stock'],
    op: sourceItems,
    input: one('source_code'),
    optional: true,
  },
  {
    permission: 'Stores > Inventory > Stocks',
    pack: 'stock',
    tools: ['get_stock'],
    op: stocks,
    input: one('stock_id'),
    optional: true,
  },
  {
    permission: 'Stores > Inventory > Sales Stock',
    pack: 'stock',
    tools: ['get_stock'],
    op: salable,
    input: { fields: ['value'], params: { sku: NOBODY, stock_id: 1 } },
    optional: true,
  },
  ...inventoryAccess,
  ...promotionsAccess,
  ...contentAccess,
  ...customersAccess,
  ...b2bAccess,
  ...returnsAccess,
  ...reportsAccess,
]);
