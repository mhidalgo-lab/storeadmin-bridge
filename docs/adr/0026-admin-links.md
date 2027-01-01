# ADR-0026: Links to records in the Admin

- Status: accepted
- Date: 2027-01-01

## Context

An answer names an order or a product, and the person then searches it by hand in the Admin. The server knows the address of the
storefront, not that of the Admin: its front name is chosen by each store and is a small secret. The owner decided on 2027-01-01
that links are off until somebody sets that address (`docs/pending-decisions/phase-10.md`).

## Decision

**The setting.** `SAB_STORE_ADMIN_URL` (`store_admin_url` in the file of `SAB_CONFIG`), and on the team server a field of the
workspace. Not `SAB_ADMIN_URL`, which the remote admin commands take. It includes the front name, as in
`https://store.example.com/admin`, and may be on another host than the store. `https` only (`http` for this computer), no user,
password, query or fragment, a plain host name or IPv6 address, plain characters, at most 200. An address copied from the
browser, with a page or a session key after the front name, is refused. The server never calls it.

**On the team server** only an owner who signed in within the last ten minutes sets, changes or removes it, because people
click on these links. The audit log records the change without the value.

**A link** is the address, a fixed path of ours and the id of the record, which must be a whole number above zero. Nothing else
of a store or of an argument goes into it.

**Where.** `get_order`, `diagnose_order`, `list_order_documents`, `get_product`, `diagnose_product`, `get_attribute`,
`get_customer`, `get_content`, `get_price_rule`, `get_company`, `get_return`. List tools give none. `get_stock` has no product id.
Links are built after every check of the caller: none for a record that a person's store limit hides, and none to a customer
where customer data is off.

**Output.** `adminLinks: [{ record, number?, record_id, url }]` in the structured content, and one line each in the text
(`In the Admin: invoice 900000001 (record id 31) ...`: the number of a document where it is only digits, so that each link can
be matched to its row), apart from the rows so
that no cap removes them, at most 20. Without the address the output and the requests are as before; with it, a few reads ask
for the id as one more field.

**Secret key.** With "Add Secret Key to URLs" on, which is the default, the Admin answers a link without the key by showing the
dashboard, except for the pages of orders, products and companies, which are open without it. The server cannot make the key: it is tied to the person's session.
The guide says so. We do not advise switching it off: it protects signed-in admins against links of other sites that act in
their name (cross-site request forgery).

## Page paths, and how they were checked

Read in the controllers and routes of both local stores (Mage-OS and Adobe Commerce, sources in the containers): the route, the
controller of the page and the name of the parameter it reads. Then opened in a signed-in browser on both stores (2027-01-01), with
the secret key on and off. With it on, order, product and company pages opened and the others showed the dashboard. With it off,
each opened the right record. Invoices and credit memos were **not tried**: the stores have none.

| Record | Path after the address | Note |
|---|---|---|
| Order, invoice, shipment, credit memo | `sales/<kind>/view/<kind>_id/N` | Order: open without the secret key |
| Product | `catalog/product/edit/id/N` | Open without the secret key |
| Attribute | `catalog/product_attribute/edit/attribute_id/N` | |
| Customer | `customer/index/edit/id/N` | |
| CMS page, block | `cms/page/edit/page_id/N`, `cms/block/edit/block_id/N` | |
| Cart price rule | `sales_rule/promo_quote/edit/id/N` | |
| Company | `company/index/edit/id/N` | Adobe Commerce only. Open without the secret key |
| Return | `admin/rma/edit/id/N` | Adobe Commerce only; the route of the module is `admin` |

**To verify:** the pages of invoices and credit memos; on Adobe Commerce, that the ids of price rules and CMS records are
those the Admin takes where Content Staging is used. Adobe Commerce as a Cloud Service has another Admin, which was not looked
at: the paths may not fit there.

## Consequences

New contracts: the two setting names, `--store-admin-url`, `storeAdminUrl` in the admin API, `adminLinks` in results, and a
column of the workspaces table.
