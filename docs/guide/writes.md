# Changes to the store

Unofficial and not affiliated with Adobe. The server only reads until you switch changes on. Then an assistant can
**propose** a change, and nothing is sent until a person approves that exact one.

Experimental on Adobe Commerce as a Cloud Service: no change was ever tried on a real tenant.

## What can be changed

Four packs, each off until you name it. One call changes one record.

| Pack | Tool | What it does |
|---|---|---|
| `order-writes` | `add_order_comment` | A comment or note on one order, for staff only unless you ask otherwise |
| | `create_shipment` | Marks goods of an order as sent, with tracking numbers. Cannot be undone |
| | `add_shipment_tracking` | A carrier and tracking code for a shipment |
| `catalog-writes` | `update_stock` | The quantity of one SKU, or in stock and out of stock |
| | `update_price` | The base price or the special price of one SKU |
| | `update_product` | Enable or disable, name, descriptions and meta texts |
| `promotion-writes` | `create_coupon` | One code that you choose, for a price rule that takes a specific coupon |
| | `generate_coupons` | Up to 100 random codes, for a price rule with auto generation |
| `content-writes` | `update_content` | The text, title or switch of one CMS page or block |

A module of your store can have changes too, through an [extension](extensions.md). Each extension is allowed by its id,
apart from the packs, and moving it to another version turns that off on a team server.

## Switch it on

Everything is off by default. A tool that is off is not in the list at all.

### With stdio

| Variable | In the `SAB_CONFIG` file | Meaning |
|---|---|---|
| `SAB_WRITES=true` | `writes: true` | Allows changes for the connection |
| `SAB_PACKS` | `packs` | Name the packs. A list replaces the default one, so name the reading packs too |
| `SAB_WRITES_EXPERIMENTAL=true` | `writes_experimental: true` | Also needed on Adobe Commerce as a Cloud Service |
| `SAB_WRITE_EXTENSIONS` | `write_extensions` | Ids of the extensions that may change something |
| `SAB_WRITE_LIMIT` | | Most approved changes in a day, default 20 |
| `SAB_WRITE_PRICE_CHANGE_PCT` | | A price that changes by more than this many percent needs a box of its own, default 20 |

For example `SAB_WRITES=true` with `SAB_PACKS=catalog,orders,content,promotions,content-writes,promotion-writes`. The
reading packs help the assistant find the record. In the file:

```yaml
connections:
  staging:
    url: https://staging.example.com
    writes: true
    packs: [catalog, orders, content, content-writes]
```

Your client must be able to show a question with a form (MCP elicitation). One that cannot, cannot change anything.

### On a team server

Every level has to allow it:

1. The server: `SAB_WRITES=true` (and `SAB_WRITES_EXPERIMENTAL=true` for Adobe Commerce as a Cloud Service).
2. The workspace: "Allow changes to the store", which only an owner switches on, and the packs. For the Cloud Service a
   second switch. For an extension, "Allow its changes" on that extension.
3. The person: "May propose changes" on the grant, and the same packs. Only an owner switches it on; an admin can switch
   it off.
4. The token: made by the person or by an owner. A token that an admin made for somebody else never changes anything.
   An app that signs in with OAuth only when the person ticked the extra box.

`SAB_WRITE_LIMIT` is then the daily number for each grant, and `SAB_WRITE_LIMIT_SERVER` (200) for the whole server.
The commands for these switches are in [self-hosting](self-hosting.md#changes-to-the-store), and for a Worker in
[Cloudflare](cloudflare.md#changes-to-the-store).

On the Free plan of Workers, a tool that changes something is offered only when one call needs at most 6 requests to the
store. All the tools above need 6 or fewer (`update_price` and `create_coupon` need 6), so none of them is hidden. A tool
of an extension that needs more is not offered there.

A person who is limited to some websites or store views is offered `order-writes` only.

## Approving

The person sees the store, the store view, each value before and after, and notes on what the store does with it. Values
are quoted, so that text of the store cannot pass as ours. Read them: that is the whole protection.

Some things have a box of their own, and every box has to be ticked:

- an e-mail to a customer (never sent unless the call asks for it);
- a shipment, which cannot be undone;
- a price that changes a lot, a quantity that becomes 0, a product, page or block that is switched off;
- new coupon codes made in a batch;
- new text with scripts, frames, event handlers, forms, redirects, outside style sheets or `{{...}}` directives that were not there
  before. Images and links of the store itself (`{{media url=...}}`, `{{store url=...}}`) need none.

**In the client** (stdio): a question appears with the change and the boxes. Decline, or leaving a box empty, sends
nothing.

**On the panel** (team server): the tool answers with a link to `/account/approvals/<id>`. Open it, sign in again if
asked, and approve or decline. Then the assistant calls the tool again with the `approval_id`. An owner may also allow
approval in the client for a workspace; read what the panel says next to that choice before you do.

An approval lasts 10 minutes and works once, for that change only. The server reads the store again before it sends: if
something changed in between, you are asked again. At most 5 changes can wait for an answer.

## Content

- `update_content` takes `replacements` (a `find` that is in the text exactly once, and what replaces it) or `content`
  (the whole new text). Prefer replacements: the question stays short, and everything else stays byte for byte.
- A change too large to show is refused. Make several smaller ones.
- The address (identifier), store views, layout and design of a page or block stay. The store does not say in which store
  views it is shown, so a change shows in every one that shows it.
- The web service of the store takes no text with a complete `<script>...</script>` element, also one that was there
  before. Change such a page in the admin of the store.
- On Adobe Commerce, a scheduled update of a page or block is not shown and not changed.

## Coupons

- A code gives what its price rule gives. The question shows the rule: discount, websites, dates and limits of use.
- **Limits of use come from the rule**, and **the store does not apply an expiry date of a single code**, so neither can
  be set. To end a code, end the rule, or delete the code in the admin.
- A code added to a rule that has one already may not show on the page of the rule in the admin. `search_coupons` finds
  it.

## When something goes wrong

| Code | What it means | What to do |
|---|---|---|
| `SAB_WRITES_OFF` | A switch is off | See [Switch it on](#switch-it-on) |
| `SAB_APPROVAL_UNAVAILABLE` | Nobody can be asked here, or nobody has answered yet and the client cannot ask | Use a client that can ask, or a team server |
| `SAB_APPROVAL_INVALID` | The approval is unknown, expired, used, or for another change, for example because the store changed | Ask for the change again and read the new question |
| `SAB_WRITE_LIMIT` | The changes of the day are used up, or too many are waiting | Answer what waits, or try tomorrow |
| `SAB_WRITE_OUTCOME_UNKNOWN` | It was sent and there is no clear answer | See below |

Other codes mean that the store or the server refused, and nothing changed.

**An unknown outcome** means that the change may or may not be in the store: the answer did not arrive, or the store
reported a fault that it may have had after it began. It is never sent again by itself. Read the present state first, with
a read tool or in the admin, and only then ask again. After a batch of coupons, list the codes of the rule with
`search_coupons`: asking again would make new ones.

There is no undo. The result shows the values before, so you can ask for the opposite change, and approve it.

## Permissions of the integration

Give them in the admin under **System > Extensions > Integrations**, on top of those for
[reading](getting-started.md#1-create-an-integration-in-the-store). Only for the tools you use. A change also reads first,
so it needs the reading permission of the same records.

| Tool | Permission to change | Also reads with |
|---|---|---|
| `add_order_comment` | Sales > Operations > Orders > Actions > Comment | Orders > Actions > View |
| `create_shipment` | Sales > Operations > Orders > Actions > Ship | Orders > Actions > View, Shipments |
| `add_shipment_tracking` | Sales > Operations > Shipments | Shipments |
| `update_stock` | Stores > Inventory > Stocks > Source Item Assigning; on a store without inventory sources, Catalog > Inventory | Catalog > Inventory > Products |
| `update_price` | Catalog (the whole entry) | Catalog > Inventory > Products, Stores > Settings > All Stores |
| `update_product` | Catalog > Inventory > Products | Catalog > Inventory > Products |
| `create_coupon`, `generate_coupons` | Marketing > Promotions > Cart Price Rules | The same. Websites are named with Stores > Settings > All Stores, else shown as numbers |
| `update_content`, a page | Content > Elements > Pages > Save Page | Content > Elements > Pages |
| `update_content`, a block | Content > Elements > Blocks | The same |

A credential that can change the store is worth more to a thief: keep it as safe as an admin password, and use one of its
own where you can. `storeadmin-bridge doctor` names the permissions for changes that are missing, when changes are on. A
tool of an extension needs the permission of its module.

## What is not offered

Refunds, cancellations, invoices, customers, price rules, new products, new pages or blocks, deleting anything, imports,
and more than one record in a call. The address of a page cannot be changed.

## What approval does not protect from

- **A person who approves without reading.** Text of the store can steer an assistant into proposing a change. The
  question is where you see it.
- **A client that answers by itself.** Approval in the client trusts the client. Do not use one that accepts questions
  automatically.
- **Somebody else changing the same record.** The store has no version check on most records. A change made between the
  last look and the write, about one request long, can be overwritten.
- **What the store does next.** Indexers, e-mail copies, and modules that react to a change are not shown in the question.

Every step is recorded: proposed, approved or declined, sent, and the outcome. The records hold names, ids and counts,
never values. With stdio they go to the log, whatever `SAB_LOG_LEVEL` says: it is the only record there.
