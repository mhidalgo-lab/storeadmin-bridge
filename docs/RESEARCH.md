# Research

Checked 2026-12-29. READMEs and listings were read; none of these projects was installed or run.

## Similar projects

| Project | Kind | Closest overlap | What is missing for us |
|---|---|---|---|
| [@hiberus-magento/magento-rest](https://www.npmjs.com/package/@hiberus-magento/magento-rest) 0.8.0, Apache-2.0 | External, TypeScript | The widest tool set; writes off by default; customer data opt-in; stdio or HTTP | Describes itself as serving one instance; no extension mechanism found in its README |
| [@kaishj91/magento-mcp](https://www.npmjs.com/package/@kaishj91/magento-mcp) 0.3.0, Apache-2.0 | External, TypeScript | Reads the store's schema; custom routes through a reviewed local "route profiles" file; careful limits | Read-only stdio; one process per store and scope; bearer only; generic query tool instead of named tools |
| [magebitcom/magento2-mcp-module](https://github.com/magebitcom/magento2-mcp-module) 1.4.2, MIT | Magento module, PHP | Extensible with sub-modules; per-tool admin ACL; OAuth 2.1; audit log; also logs, cron, indexers | Must be installed in every store; one server per store; extensions are PHP modules deployed with the store |
| [@fahadhussain777/magento-mcp](https://www.npmjs.com/package/@fahadhussain777/magento-mcp) 0.1.6, MIT | External, TypeScript | REST with OAuth 1.0a, plus GraphQL | One store; includes direct SQL; writes confirmed by an argument the model itself sends |
| [thomastx05/magento-mcp](https://github.com/thomastx05/magento-mcp), MIT | External, TypeScript | Two-step bulk changes, diagnostics | One store, local only |
| [@adobe-commerce/commerce-extensibility-tools](https://www.npmjs.com/package/@adobe-commerce/commerce-extensibility-tools) | Adobe | None: App Builder development and docs search | Different purpose |

Other PHP modules (Freento, miniOrange, Rise Commerce, Yu-dev) also run inside the store.

**Adobe's own Commerce MCP server.** Announced in 2026 and, according to two third-party articles updated in November
2026 ([Atwix](https://www.atwix.com/adobe-commerce/adobe-commerce-ai/),
[Scandiweb](https://scandiweb.com/blog/adobe-commerce-ai-features/)), still "Coming Soon", with editions, price and
tools unpublished. They describe it as data for building shopping agents. Adobe's announcement page could not be read.
This is the largest risk to the project: check its status at the end of every phase.
Looked at again on 2026-12-29, at the end of phase 1: web search found no release.

**At the end of phase 2 (2026-12-29) it exists**, as the
[Shopper MCP Server](https://experienceleague.adobe.com/en/docs/commerce/shopper-mcp/overview) (page updated 2026-12-18; read
through a summary, not tried). It is for shoppers: product discovery and cart are generally available, checkout and custom
tools are early access. It covers Adobe Commerce on premises, on cloud infrastructure and as a Cloud Service, and Optimizer;
Magento Open Source is not mentioned. Nothing in it reads the orders of any customer, stock per source or the endpoints of
other modules, and a shopper's assistant is one of our non-goals. The plan does not change. Watch its custom tools, which
forward to an App Builder server: they are the nearest thing to our extensions.

**Conclusion: build, for the combination nobody was found to offer.** One external server for many stores, with
per-person access, and store-specific tools switched per project without deploying anything into the store. A team
with a single store that can install PHP modules is probably better served by Magebit's module.

**Worth learning from** (ideas, not code): route profiles checked against the live schema (kaishj91); inventory answers
that say when legacy stock is misleading, and content writes that say what else Magento changes (hiberus).

## Modules for the first extensions

Method (2026-12-29): about 1,300 open source modules listed on Packagist, sorted by total installs; the 480
most-installed GitHub repositories among them were checked for `webapi.xml` and `schema.graphqls`, at the root or in
`src/`. 83 had one; 26 of those had a GET route that needs admin permission. Suites that keep modules in other folders
can be missed. Installs include automated builds, so they show popularity only roughly.

**Most of the popular modules checked expose no API**, including Mageplaza's core module, several Yireo modules and
Fooman's email attachments, so there is nothing for an extension to call.

| Module | Installs | Admin GET routes | Why |
|---|---|---|---|
| **[ethanyehuda/magento2-cronjobmanager](https://github.com/Ethan3600/magento2-CronjobManager)** | 3.1 M | 4 | First: small, and gives cron status, which core REST is not expected to have |
| **[magefan/module-blog](https://github.com/magefan/module-blog)** | 2.6 M | 11 | Content per store view |
| **[mage-os/module-rma](https://github.com/mage-os/module-rma)** | 98 k | 13 + GraphQL | Returns: search, order links, comments, personal data. The best test of the format |
| [mageplaza/magento-2-blog-extension](https://github.com/mageplaza/magento-2-blog) | 849 k | 29 | Alternative to Magefan's blog |
| [snowdog/module-menu](https://github.com/SnowdogApps/magento2-menu) | 2.1 M | 1 + GraphQL | Good GraphQL example |
| [tig/postnl-magento2](https://github.com/postnl/postnl-magento2) | 630 k | 13 | Carrier shipments |
| [m2epro/magento2-extension](https://github.com/m2epro/magento2-extension) | 756 k | 3 | eBay and Amazon orders |

Payment modules (Adyen, Mollie, Amazon Pay) mostly expose checkout calls, which are out of scope. Paid modules
(Amasty, Aheadworks and others) can be added from real projects under the rules of ADR-0003.

## Platform facts

Documented, from Adobe's developer documentation:

- **OAuth 1.0a** integrations sign with HMAC-SHA256; tokens do not expire unless revoked.
  [Source](https://developer.adobe.com/commerce/webapi/get-started/authentication/gs-authentication-oauth)
- **Integration tokens as plain bearer tokens are off by default** (`oauth/consumer/enable_integration_as_bearer`), and
  Adobe does not recommend turning it on. **Admin tokens** are documented to last 4 hours by default (we measured 1 hour, see below) and need two-factor authentication.
  [Source](https://developer.adobe.com/commerce/webapi/get-started/authentication/gs-authentication-token)
- **With two-factor on, `POST /V1/integration/admin/token` never returns a token**: it points to the provider endpoints,
  such as `/V1/tfa/provider/google/authenticate` with a one-time code.
  [Source](https://github.com/magento/security-package/blob/HEAD/TwoFactorAuth/Model/AdminAccessTokenService.php)
- **Search criteria**: filters in a group are ORed, groups are ANDed, only top-level attributes. Without a page size,
  everything is returned. [Source](https://developer.adobe.com/commerce/webapi/rest/use-rest/performing-searches)
- **Input limits** are optional and configurable per store; when on, the default maximum page size is 300.
  [Source](https://developer.adobe.com/commerce/webapi/get-started/api-security)
- **The store describes itself.** `GET /rest/<store_code>/schema?services=...` returns a JSON schema that can include
  third-party modules and extension attributes, limited to what the token may access.
  [Source](https://github.com/adobedocs/commerce-webapi/blob/main/src/pages/rest/quick-reference/generate-local.md)
- **GraphQL** introspection is on by default and can be disabled; default limits are complexity 300 and depth 20.
  [Source](https://github.com/adobedocs/commerce-webapi/blob/main/src/pages/graphql/usage/security-configuration.md)
- **Cloud Service (SaaS)** uses IMS tokens only, a different URL (`https://<server>.api.commerce.adobe.com/<tenant>/`),
  a `Store` header instead of the store code in the path, and fewer endpoints.
  [Source](https://github.com/adobedocs/commerce-webapi/blob/main/src/pages/rest/index.md)

### Measured on the local store

`dev/local-store`, 2026-12-29: Mage-OS 4.2.0 in developer mode, almost no data, no CDN.

- An OAuth 1.0a request signed with Web Crypto (HMAC-SHA256) is accepted, bracketed search parameters included.
- The same integration's token sent as a plain bearer token gets 401 with the default settings.
- Full schema for an integration with every permission: 390 paths, 704 KB, 0.1 to 0.8 s. Without credentials: 60 paths,
  120 KB. So the schema shows only what the caller may use.
- Paths in the schema: cron manager 9, Magefan blog 23, Mage-OS returns 19. All three also declare writes, which an
  extension must leave out while the server is read-only.
- Magefan's lists take type, term, store, page and limit as path segments, not `searchCriteria`. The manifest format has
  to allow that (P0-06).
- **Version**: `GET /magento_version` answers `Mage-OS/4.2 (Community)` without a login, with no patch level. Turning a
  module off left it unchanged, while the module list went from 349 to 348 and the schema from 390 to 381 paths.
- **Limited credential** (one permission): the schema shrinks from 390 to 68 paths; the module list stays complete.
- **Production mode** gives the same schema. Developer mode adds a stack trace to error answers; production does not.
- **Error shapes**: a path that does not exist gives 404 "Request does not match any route."; a record that does not
  exist gives 404 with the module's own message. A missing permission gives **401**, not 403, with "The consumer isn't
  authorized to access %resources.", so a 401 does not always mean a bad credential.
- Empty fields are left out of an answer instead of being sent as null.

### Admin logins

`spikes/admin-login`, 2026-12-29. Mage-OS 4.2.0 and Adobe Commerce 2.4.9 gave the same results.

| Case | Answer |
|---|---|
| Two-factor off, right password | 200 and a token |
| Two-factor on, password only | 400, with `active_providers` in the parameters: this is how to know a code is needed |
| Two-factor on, not set up by the user | 400, a different message for each endpoint |
| Password and Google code | 200 and a token |
| Same code again, or the one before it | 200: codes can be reused for a short time. A code 90 s old is refused |
| Wrong code | 401 "Invalid code." |
| Wrong password | 401 |
| Right password after 7 wrong ones | 401, same message as a wrong password. A token from before still works |
| Two-factor module off, provider endpoint | 404, no such route |

- The token is a JWT, valid 60 minutes by default (`webapi/jwtauth/admin_expiration`). It holds its own expiry.
- An expired token, an invented one and a missing permission all give the same 401.
- A second sign-in does not end the first. Changing the lifetime does not change tokens already given.
- An administrator sees the same schema as an integration with every permission.
- Mage-OS adds passkeys as a second factor. They cannot be typed, so such a user needs Google Authenticator or an
  integration.

### REST and GraphQL details

- `fields` works on lists, nested objects and extension attributes, and cut one order from 3,019 to 76 bytes. Unknown
  names are ignored without an error.
- No page size limit by default: 100,000 is accepted, and 0 returns everything. The server must set its own.
- Searching by an unknown field gives a 400 that contains the SQL query. Only declared fields may be sent, and such
  messages must stay inside the envelope or be dropped.
- A page past the end gives `items: null`, not an empty list. A search without any criteria is a 400.
- GraphQL treats an integration or an administrator like a guest: store data yes, customer data no (HTTP 403 with an
  `errors` list). Admin data has to come from REST.

- **OAuth 1.0a signing on Workers**: the same code runs in `workerd` and is accepted, bracketed search included.
- **Customer groups**: a guest and an integration see the general price (20). A signed-in wholesale customer sees
  their own (12). Group prices for our server come from
  `tier_prices` in `GET /V1/products/{sku}`.
- **System facts**: core has no REST path for indexers, cron or cache on either edition, only for bulk operations.

### Hosted and customized stores

2026-12-29, from read-only GET requests to a hosted store, and from an invented module on the local store.

- Signed requests work through a CDN, and the 401 and 404 shapes stay the same. No 403 from a CDN was seen.
- A page of 20 rows took about 2 s and one of 100 up to 6 s, so page size matters more than on a local store. 20
  products without `fields` were over 500 KB.
- **One endpoint can break the schema of the whole store.** With `@return json` in the documentation of one service (not
  a real type), every schema request fails with a 500, for any service, while all endpoints keep working. A CDN may
  show this as its own 503 page. The store profile must work without a schema.
- **"The nonce is already being used by the consumer" does not mean a repeated nonce.** Two causes seen:
  - Adobe Commerce gives this message for a wrong token or secret, also on the local store without a CDN. Mage-OS gives
    the real reason.
  - Behind the CDN, for a request that the store itself fails on. We think the CDN sends it again and the second copy is
    refused, but could not check that. It is sometimes a passing fault: the next try worked.
- **GraphQL may be closed.** A module can ask for its own token or headers before Magento sees the request, so a valid
  integration gets a 403. Tools that need GraphQL must be able to be missing.
- **One bad record can fail a whole page** of a list with a 404. That is not an empty list.
- `/magento_version` can answer with more headers than Node accepts, so the version may not be readable.
- Some paths answer without a credential, so they cannot prove that a credential works.
- **Custom endpoints are looser than core ones.** Common shapes: arguments in the query string instead of the path or
  `searchCriteria`, answers without declared fields, and `array` answers, where Magento drops the outer keys
  (`{"sku": "A1"}` arrives as `["A1"]`). Manifest version 1 describes the first (`in: query`), but not the last.

### Limiting access to a website

- An integration has no website setting, on either edition.
- Adobe Commerce can limit an administrator's role to websites. Tested over REST with a customer and an order of
  another website: both lists came back empty and the order was refused (401), but **the customer was returned when
  asked for by id**. CMS pages and the list of websites were not limited.
- So a limited administrator is a useful second barrier on Commerce, but our server must enforce store scope itself.

### The extension format on real answers

`spikes/extension-format`, 2026-12-29, Mage-OS 4.2.0. All three manifests work without special cases.

- Cron Job Manager returns its jobs as one object, keyed by job code, inside a list.
- Magefan Blog answers with JSON inside a string, and reports a missing post as a 200 with an `error` field.
- Magefan's GraphQL lists take the store view as an argument.

### Drafting an extension from the schema

`spikes/extension-draft`, 2026-12-29. A returns manifest written by hand from the module's source, against one drafted
from the schema:

| | Mage-OS RMA | Cron Job Manager | Magefan Blog |
|---|---|---|---|
| Read operations found | 13 | 4 | 19 |
| With known answer fields | 13 | 2 | 0 |

- For returns the draft had every field of the hand-written tools, and the same personal-data and store-scope guesses.
- The schema never says: which fields can be searched, what an id means, or what an operation is for. Descriptions are
  empty for all of this module.
- Magefan declares its answers as plain text, so its fields can only come from a sample answer or the documentation.
- A person cut 13 operations to 4 tools and 4 lookups (`status_id` to its label). The format needs lookups.
- Personal data was guessed by field name. That worked here, but free text and unusual names need a person.

### Adobe Commerce against Mage-OS

Local Adobe Commerce 2.4.9 with B2B 1.5.3, `spikes/store-profile`, 2026-12-29.

| | Mage-OS 4.2.0 with the three modules | Adobe Commerce 2.4.9 with B2B |
|---|---|---|
| `/magento_version` | `Mage-OS/4.2 (Community)` | `Magento/2.4 (B2B)` |
| Modules | 349 | 572 |
| Paths, readable | 390, 216 | 493, 251 |
| Schema | 704 KB | 884 KB |

- 74 readable paths exist only on Adobe Commerce. The useful groups for tools: companies, teams and roles, company
  credit, shared catalogs, negotiable quotes and templates, returns, gift cards on carts, gift wrapping, customer store
  credit, and lists of webhooks and event subscriptions.
- Both have returns, with different paths and fields: `/V1/returns` on Commerce, `/V1/rma` from the Mage-OS module.
  Only the paths tell which one a store has.
- The edition says `B2B` when that extension is installed.

## Permissions and wrong settings (2026-12-29)

- Twelve permissions are enough for every built-in tool, and `GET /V1/modules` works with any of them: checked with an
  integration that had exactly those, and one that had two. The names in the admin come from the modules' `acl.xml`.
- A list of modules answers for any permission, but the schema only lists what the credential may read: 94 endpoints with
  the twelve, 43 with two, 216 with all.
- An access token of the wrong length is a 400, not a 401: "The token length is invalid". A store view that does not
  exist is a 400 "Specified request cannot be processed" over REST and "Requested store is not found" over GraphQL. Mage-OS
  4.2 and Adobe Commerce 2.4.9 say the same.
- A SKU with a slash works in the address when it is encoded, on both. The server searches for it instead, so that a value
  can never change the path.
- What is left to ship after a refund depends on the version. Mage-OS 4.2 and Adobe Commerce 2.4.9 count ordered - shipped -
  refunded - canceled; a copy of `module-sales` 103.0.7-p8 takes off only the larger of shipped and refunded. Where the
  two differ, `diagnose_order` says that it is not known.

## Optional packs (2026-12-31)

Measured on Mage-OS 4.2 and Adobe Commerce 2.4.9 with B2B 1.5.3, the same on both unless it says otherwise.

- **Cart price rules** cannot be searched by website (400 with the SQL query). `coupon_type` is searched by number (1 none, 2
  specific, 3 auto) and answered as a word. A rule without dates leaves the fields out. Rules are applied by `sort_order` alone, so
  two with the same one have no defined order (read in the platform's code). A cart may take several coupons on Adobe Commerce.
- **Coupons**: limits sent when one is created are not kept; they seem to come from the rule. Codes and customer e-mails are
  searched without regard to upper and lower case.
- **CMS** pages and blocks never say their store views. A search by `store_id` finds only those assigned to exactly that view, not the ones
  for all views. `content` is raw HTML, with `{{...}}` directives as they are.
- **Missing values**: `null` finds products without a value of an attribute, and can share a filter group with `eq` for an empty
  text, `no_selection` or 0. It works on `/V1`, `/default/V1` and `/all/V1`.
- **Sources**: source items can be sorted by `quantity` and then `source_item_id`.
- **Customers**: an answer has birthday and tax number unless `fields` leaves them out. Groups are searched by `id`.
- **B2B** (Adobe Commerce): quotes are carts with `extension_attributes.negotiable_quote`; ordinary carts carry it with empty values.
  The filter is `extension_attribute_negotiable_quote.status`. A company is `id` in an answer and `entity_id` in a search. Its status
  is 0 pending, 1 approved, 2 rejected, 3 blocked. A negative credit balance is what it owes. `/V1/sharedCatalog/{id}/companies` is JSON in a string.
- **Returns** (Adobe Commerce): `GET /V1/returns/{id}` answers 200 with empty fields for one that does not exist. Reason, condition
  and resolution are option ids; `/V1/returnsAttributeMetadata` has the labels.

## Cloud Service (SaaS), from the documentation (2026-12-31)

Nothing here was seen on a real tenant. Sources: [commerce-webapi](https://github.com/adobedocs/commerce-webapi) at `22c28fc`, with the OpenAPI
file of SaaS dated December 2026, and [adobe-dev-console](https://github.com/AdobeDocs/adobe-dev-console).

- **Endpoints.** 237 readable paths, against 251 for an administrator of Adobe Commerce 2.4.9. Compared by script with every path of
  our tools: all exist, **except CMS pages and blocks**. The answers have every field of 2.4.9 and some more; only
  `extension_attributes.is_pagebuilder_enabled` of an attribute is missing. `/V1/modules` exists. 47 paths exist only there, such as gift
  card accounts, wishlists, catalog price rules and `/V1/system/config`.
- **Address**: `https://<region>[-<environment>].api.commerce.adobe.com/<tenant id>/V1/...`, without `/rest` or a store view. The `Store` header
  takes `all`, `default` or a code; one of Adobe's own examples leaves it out.
- **Sign-in**: Adobe IMS only; integrations and admin tokens do not work. Scopes for both kinds: `AdobeID`, `openid`, `email`, `profile`,
  `additional_info.roles`, `additional_info.projectedProductContext`, `commerce.accs`. Requests also carry `x-api-key` and `x-gw-ims-org-id`.
- **Tokens** last 24 hours by default, told by `expires_in` in seconds. A refresh token (14 days) needs the scope `offline_access`, and "not all APIs and
  Services support" it. The redirect address must be `https`; one that does not match falls back to the default of the app.
- **GraphQL**: `products` takes `skus` and answers another type, `ProductView`. It is documented to need headers for website, store, store view and
  customer group. The core `products` and `categories` queries do not exist.
- The version page and the REST schema are not mentioned for SaaS.

## Changes to orders and products (2026-12-31)

Measured on Mage-OS 4.2 and Adobe Commerce 2.4.9, the same on both unless it says otherwise. Price scope was global.

Saving a product (`PUT /V1/products/{sku}`):

- A body with the SKU and only what changes keeps categories and positions, links, options, websites, URL key, tier prices and
  bundle options. It writes the value in the store view of the address, or for all views with `all`. Related links are
  stored again with new ids.
- `status` in a store view is written for every view of its website.
- A product with a special price: saving in a view also writes its first day for the views of that website; with no first
  day, today is set. An empty `meta_title` is stored as no value.
- Adobe Commerce: only the current version changes; a scheduled update keeps its own values.

Prices:

- `base-prices` and `special-price` answer 200 with `[]`, or with a list of errors with `message` and `parameters`.
- With a global price scope, a base price for one store is **saved for all** without a word; a special price is refused.
- Without `price_from` and `price_to` the days stay. Mage-OS accepts a first day after the last one.
- Adobe Commerce: days make a scheduled update. It needs `price_from`, in the future, and the product shows the price only
  from then on. A special price without days has no date attributes, and `special-price-delete` wants the very dates that
  `special-price-information` lists (1970 to 2038).

Stock:

- `POST /V1/inventory/source-items` needs `status`, and answers 200 `[]` for a SKU that does not exist. Quantity 0 in the
  default source marks the stock item out of stock.
- `PUT /V1/products/{sku}/stockItems/{itemId}` changes the given fields, in the source `default` only. Quantity 0 sets out of
  stock; a later quantity does not set it back.

Shipments and comments:

- `POST /V1/order/{id}/ship` with `{}` ships all that is left. A quantity above what is left is **silently cut down**.
- A bundle that ships as one is named alone; its parts then count as shipped too. A bundle that ships by parts takes
  the parts alone. The store refuses the other way, and the bundle line together with a part, with a clear message. `{}` ships both kinds
  right.
- The special price of a bundle is a **percentage** of its price: 80 on a bundle of 50.00 sells at 40.00.
- Without `source_code` the store chooses; with a source that has no stock it answers only that the shipment could not be
  saved. A new order moves to processing; no invoice is made.
- `POST /V1/orders/{id}/comments` keeps the status when it is left out in 2.4.9. Older versions would clear it, so we send
  it. A status of another state is refused. With `is_customer_notified` 0 the configured copy addresses still get the e-mail
  (read in the platform's code).

Permissions, as the admin names them: Sales > Operations > Orders > Actions > Comment, and > Ship; Sales > Operations >
Shipments (tracking); Catalog (both price endpoints); Catalog > Inventory > Products (saving a product); Stores > Inventory >
Stocks > Source Item Assigning; Catalog > Inventory (stock item).

Cloud Service: the OpenAPI file at `22c28fc` has all these endpoints. None was tried on a tenant.

## Changes to content and coupons (2026-12-31)

Measured on Mage-OS 4.2 and Adobe Commerce 2.4.9, the same on both, by writing and then reading the tables and the API.
`dev/local-store/writes-check-content.ts` repeats the checks.

Saving a page or block (`PUT /V1/cmsPage/{id}`, `PUT /V1/cmsBlock/{id}`):

- A body with only what changes keeps the store views (also when the address says `all` or another view), layout, theme
  and its days, meta texts, sort order and the URL rewrite. Assigned to several views was not tried; the platform's code
  loads the whole list and saves it again.
- **A page saved without `identifier` gets a new one made from its title**, also when only the text is sent. It fails when
  another page has that address. So the identifier and title of the store are always sent. A block keeps its identifier.
- Content comes back byte for byte: CRLF, spaces at line ends, invisible characters, entities.
- Any text with a complete `<script ...>...</script>` is refused with 400 `does not contains valid value`, also one that
  the page had already. An unclosed `<script>`, event handlers, frames, `javascript:` and `{{...}}` directives are taken.
- Adobe Commerce keeps versions of pages and blocks for scheduled updates. Only the current one is read and saved (read
  in the platform's code; no scheduled update was tried).

Coupons:

- `POST /V1/coupons` replaces `usage_limit` and `usage_per_customer` with those of the rule, without a word.
- `expiration_date` is stored and **not applied**: a code with a date in the past was accepted in a cart.
- A second code on a rule without auto generation is accepted when `is_primary` is not true; only one code of a rule can
  be the primary one, which its page in the admin shows. A code that exists, in any case, is 400.
- `POST /V1/coupons/generate` answers the codes. Formats are `alphanum`, `alpha` and `num`. It needs a rule with auto
  generation. It saves the codes one by one, and may make them longer than asked when the space is small.

Permissions, as the admin names them: Content > Elements > Pages > Save Page; Content > Elements > Blocks; Marketing >
Promotions > Cart Price Rules. A limited integration was not tried against these writes.

Cloud Service: the OpenAPI file at `22c28fc` has `POST /V1/coupons` and `/V1/coupons/generate`, and no CMS. Not tried on a
tenant.
