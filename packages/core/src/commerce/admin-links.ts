// SPDX-License-Identifier: Apache-2.0
// Links to records in the Admin of a store (ADR-0026). Off until somebody sets the address of the Admin. The page paths
// are ours, the id is a whole number, so nothing of a store and no argument can change where a link goes.
import type { Connection } from './connection.ts';

/** The page of each kind of record, and the name its id has there. Checked against the source of both platforms. */
export type AdminRecord =
  | 'order'
  | 'invoice'
  | 'shipment'
  | 'credit_memo'
  | 'product'
  | 'attribute'
  | 'customer'
  | 'page'
  | 'block'
  | 'price_rule'
  | 'company'
  | 'return';

export const ADMIN_PAGES: Readonly<Record<AdminRecord, readonly [page: string, id: string]>> = Object.freeze({
  order: ['sales/order/view', 'order_id'],
  invoice: ['sales/invoice/view', 'invoice_id'],
  shipment: ['sales/shipment/view', 'shipment_id'],
  credit_memo: ['sales/creditmemo/view', 'creditmemo_id'],
  product: ['catalog/product/edit', 'id'],
  attribute: ['catalog/product_attribute/edit', 'attribute_id'],
  customer: ['customer/index/edit', 'id'],
  page: ['cms/page/edit', 'page_id'],
  block: ['cms/block/edit', 'block_id'],
  price_rule: ['sales_rule/promo_quote/edit', 'id'],
  company: ['company/index/edit', 'id'],
  return: ['admin/rma/edit', 'id'],
});

export interface AdminLink {
  readonly record: AdminRecord;
  readonly id: number;
  readonly url: string;
}

/** Most links of one result. */
export const MAX_ADMIN_LINKS = 20;
const MAX_URL = 200;
/** What an address of the Admin is made of. Anything else, in a link that people click, is a mistake or a trick. */
const PATH_RE = /^[A-Za-z0-9._~/-]*$/;
const LOOPBACK_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

/**
 * The address of an Admin in its stored form, with its front name (`https://store.example.com/admin`), or what is wrong
 * with it. It may be on another host than the store. The message never repeats the address.
 */
export function normaliseAdminUrl(input: string): { readonly url: string } | { readonly problem: string } {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return { problem: 'is not a valid address: use one like https://store.example.com/admin' };
  }
  if (u.username !== '' || u.password !== '') return { problem: 'must not contain a user name or password' };
  if (u.search !== '' || u.hash !== '' || /[?#]/.test(input))
    return { problem: 'must not contain "?" or "#"' };
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK_RE.test(u.hostname)))
    return { problem: 'must start with https:// (http:// only for a store on this computer)' };
  const url = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  if (!PATH_RE.test(u.pathname) || url.length > MAX_URL)
    return { problem: `must be a plain address of at most ${MAX_URL} characters` };
  return { url };
}

/** A whole number above zero, as the stores give ids; nothing else gets a link. */
function idOf(value: unknown): number | undefined {
  const n =
    typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,15}$/.test(value) ? +value : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/**
 * Links to these records, for the ones that have an id. None without an address; none to a customer where the
 * connection shows no customer data. Build them only after the record passed every check of the caller.
 */
export function adminLinks(
  connection: Connection,
  records: ReadonlyArray<readonly [AdminRecord, unknown]>,
): AdminLink[] {
  const base = connection.storeAdminUrl;
  if (base === undefined) return [];
  return records.flatMap(([record, value]) => {
    const id = idOf(value);
    if (id === undefined || (record === 'customer' && !connection.customerData)) return [];
    const [page, name] = ADMIN_PAGES[record];
    return [{ record, id, url: `${base}/${page}/${name}/${id}/` }];
  });
}
