# ADR-0017: Limiting a person to some websites or store views

- Status: accepted (2026-12-30)
- Date: 2026-12-30

## Context

Every tool already declares a `storeScope` (ADR-0003). The team server needs it to work: an agency or a country team may see
only its own websites. A store does not limit an integration by website, so the limit is ours alone and must not depend on
the store keeping to a filter. Measured on Mage-OS 4.2 and Adobe Commerce 2.4.9 (2026-12-30): `products` can be searched by
`website_id` with `in` and lists `website_ids` in each row, `orders` by `store_id`, `categories` by the start of `path`.

## Decision

A grant may have a **store limit**: codes of websites, of store views, or both. A store view is visible when it or its
website is listed; a new store view of a listed website is visible at once. Codes are used because people know them.

**At each call** core reads the store views, websites and groups (three requests, kept five minutes per credential and
declared in the cost) and turns the limit into ids. When they cannot be read, or nothing matches, the call is refused. There
is no fallback to "everything".

**Rules**

- `store_view` outside the limit is refused before any other request with `SAB_STORE_NOT_GRANTED`. An unknown code gives the
  same answer, so the codes of others cannot be guessed.
- Tools that read values in a store view need one: the one named, else the default of the workspace if it is visible, else the
  only visible one, else the call asks to name one.
- Tools that list records filter by all visible ids. **Every row is checked again**; a row outside ends the call with an
  error, because the store did not keep to the filter.
- A single record outside the limit answers exactly like one that does not exist.
- What an answer says about other stores is left out: ids of other websites, stocks of other websites.
- Lists give no total: it cannot be checked like a row, and would count other stores where a filter is ignored.
- What the store says about an error is left out, because it may name another store.
- A limit that covers more than 500 store views is refused: they would not fit into a filter.
- The three requests count only for people with a limit; for everybody else the cost of a tool is unchanged.

| Tool | For a person with a limit |
|---|---|
| `list_stores` | Only visible store views |
| `search_orders`, `get_order`, `list_order_documents`, `diagnose_order` | `store_id` in the visible ones, and checked |
| `search_products`, `get_product`, `diagnose_product` | Products of a visible website, and checked. Categories of visible trees only, no ids of variants; stock is judged by the storefront of the store view |
| `list_categories` | The tree of the store view's root category |
| `get_attribute` | Unchanged: attributes are the same for the whole store. Labels in the visible store view |
| `get_stock` | Product as above; stocks that sell on a visible website; no quantities per source. The general quantity, which is that of the source `default`, only where the store has no stocks |
| `whoami` | Says that there is a limit and which codes |

**Extensions**: `filter` and `check` as above; `param` takes one visible store view; `global` stays unchanged; `hidden` is not
offered. A value of 0 (all store views) does not count as visible, because a module may use it for something else.

## Consequences

- A person limited to one store view of a website sees the products of the whole website: products belong to websites.
- What only the module knows cannot be checked: an extension tool with `param` trusts the module to keep to the store view.
  Labels come from a list that may not know store views, and are shown only for values that are visible.
- A stock shared by several websites shows its name and what can be sold, also when only one of them is visible.
- Renaming a code in the store changes who sees it. The guide says so.
- The first call in five minutes costs up to three more requests.

## Alternatives

- **Ids in the grant.** Stable, but nobody knows them, and a mistake would not be noticed.
- **A credential per website.** Only Adobe Commerce limits roles by website, and only for admin users.
- **Trust the filter.** A module that ignores it would show another store's records.
