# ADR-0021: Optional packs, reports, prompts and resources

- Status: accepted (2026-12-31)
- Date: 2026-12-31

## Context

Phase 7 adds tools for more parts of a store. Each tool costs context on every turn (L-002), and most stores need only some
of them. Some of the endpoints also behave in ways that ADR-0017 did not know. Measured on Mage-OS 4.2 and Adobe Commerce
2.4.9 (2026-12-31, RESEARCH.md):

- Cart price rules say which websites they are for, but cannot be searched by website.
- CMS pages and blocks never say which store views they are for. A search by `store_id` leaves out the ones for all views.
- Negotiable quotes have no list of their own: they are carts with an extension attribute.
- `GET /V1/returns/{id}` answers 200 with empty fields for a return that does not exist.

## Decision

**Seven packs, all off until they are named** in `SAB_PACKS`, in the file, or on the workspace. An upgrade adds no tool, no
context and no permission by itself. `whoami` and `doctor` name the packs that are off and that the store could use.

| Pack | Tools | For a person with a store limit |
|---|---|---|
| `inventory` | `list_sources`, `list_low_stock` | Hidden: a source may serve other websites (ADR-0017 shows no quantities per source) |
| `promotions` | `search_price_rules`, `get_price_rule`, `search_coupons` | Rules of a visible website, narrowed by us; coupons only of such a rule |
| `content` | `search_content`, `get_content` | Hidden: the store does not say where a page is shown |
| `customers` | `search_customers`, `get_customer`, `list_customer_groups` | Customers of a visible website, filtered and checked; with only some store views of it, those who signed up there. Groups are the same for the whole store |
| `b2b` | `search_companies`, `get_company`, `list_shared_catalogs`, `search_quotes` | Quotes of visible store views, filtered and checked. The others hidden: a company belongs to no website |
| `returns` | `search_returns`, `get_return` | Returns of visible store views, filtered and checked |
| `reports` | `report_catalog_quality`, `report_orders_at_risk`, `report_promotion_conflicts`, `compare_store_views` | As the records they read |

`get_stock` stays in `stock`: it already shows sources and what can be sold for one product.

**A third way to keep a limit.** Where a record names its own websites but the store cannot search by them, the server
leaves out the rows outside the limit instead of ending the call. This is only for what the operation
has no filter for; where one exists, a row outside still ends the call. A row that does not say its websites is left out. A
page may then hold fewer rows than asked for, and there is no total.

Nothing else of the question goes to the store in that case. Filtered by a name first and by website afterwards, the number of
pages would tell what the rules of other websites are called. So the server compares name, dates and switches itself. In the
same way a coupon code that is unknown costs as many requests as one of another website.

**Personal data.** The `customers` pack works without permission for customer data, but then shows only ids, groups, websites
and dates, does not ask the store for the rest, and refuses a search by name or e-mail. Of a company, its name and state are
business data; contact, address and tax fields are personal data. So are comments on quotes and returns.

**Coupon codes are shown.** They work like money, so the pack is off by default and its permission is one of its own.

**Reports** answer with our words and numbers of the store, plus the records behind them. Each count is either complete or
says that it is not. They never read more than their declared cost.

**Prompts** are starting points a person picks in the client. One is offered only when every tool it needs is offered, names
no other tool, and puts its arguments into the text as quoted data. **Resources** are fixed texts of ours, the same for
everybody, without data of a store.

## Consequences

- With every pack on the tool list is over twice as large. It stays under the limit of 60,000 characters with room for
  extensions, and a test holds it.
- A person with a limit may see that a page of price rules has fewer rows than asked for, so that others exist.
- The names of the seven packs are reserved: an extension cannot use one.

## Alternatives

- **On by default.** Easier to find, but larger for everybody and asks for permissions that integrations do not have.
- **More tools in the packs of today.** No new switches, but nobody could leave them out.
