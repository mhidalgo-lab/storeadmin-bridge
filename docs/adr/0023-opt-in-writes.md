# ADR-0023: Opt-in writes, approved by a person

- Status: accepted (2026-12-31); replaces ADR-0011 for the operations listed here
- Date: 2026-12-31

## Context

ADR-0011 kept the server read-only and promised writes behind preview, approval and audit. An assistant can be steered by text it
reads (threat T1), so a write may never depend on its judgement alone: a person sees the exact change and approves that one
attempt, where the assistant cannot answer for them. The pipeline is a port of the one of `mirakl-bridge` (ADR-0001). The owner
decided on 2026-12-31 who approves, what may send e-mail, and what happens on the Cloud Service (`docs/pending-decisions/phase-9.md`).

## Decision

### What may be written

Four packs, off until they are named, like those of ADR-0021:

| Pack | Tools |
|---|---|
| `order-writes` | `add_order_comment`, `create_shipment`, `add_shipment_tracking` |
| `catalog-writes` | `update_stock`, `update_price`, `update_product` (status, name, texts) |
| `promotion-writes` | `create_coupon`, `generate_coupons` |
| `content-writes` | `update_content` (a CMS page or block) |

Each call changes one record. Refunds, cancellations, invoices, customers, price rules, new products, deleting and imports stay
out until another ADR brings them in. Extensions may declare writes of their own (below).

### Switches, all off by default

A write tool is offered only when every level allows it. Whatever is off is not registered.

| | stdio | Team server |
|---|---|---|
| Deployment | - | `SAB_WRITES=true` |
| Connection | `SAB_WRITES=true`, or `writes: true` in the file | "Writes" on the workspace, owner only |
| Pack | named in `SAB_PACKS` or `packs` | on the workspace, and in the grant |
| Person | - | "May propose changes" on the grant, owner only |
| Token | - | made by the person or an owner; an app only when the person ticked an extra box |
| Writes of extensions | `SAB_WRITE_EXTENSIONS`, or `write_extensions` | a switch per extension on the workspace, owner only |
| Cloud Service | `SAB_WRITES_EXPERIMENTAL=true`, or `writes_experimental: true` | the same variable, and a switch on the workspace |

**The permission of a person to write follows the rules of customer data** (ADR-0016): only an owner switches it on, an admin can
switch it off, and a token that an admin made for somebody else never writes.

### The pipeline

A write tool cannot send anything. It has a `plan`: it checks the arguments, reads the present state, and returns the exact
request and a preview. The runner in core does the rest, the same for every tool:

1. **Plan.** What the store would refuse is refused here.
2. **Propose.** The host keeps a pending write: a random id, who asked, the preview, and a SHA-256 fingerprint of the request
   *and* of all that the person is shown. It lives 10 minutes. A person has at most 5 waiting.
3. **Approve.** A person approves that one write (below). Approving uses up one of the writes of the day.
4. **Claim.** The runner plans again. When the fingerprint is another one, because the arguments or the store changed, nothing is
   sent. Else the approval becomes used and the audit row `write.intent` is written, in one step: no row, no request.
5. **Send**, once. A write is never repeated, not even after a refused sign-in. The session sends one only for a ticket,
   which the runner alone makes, after a claim, and which works once.
6. **Outcome.** `ok`; `error`: the store refused, nothing changed; `unknown`: it was sent and there is no clear answer (no answer in
   time, a status of 500 or more, an answer that cannot be read, or the message about a used nonce, behind which Adobe Commerce
   hides any fault). For `unknown` the tool says to read the state before anything else.
7. **Read back**, where that is possible, and show the state now.

An approval works for one attempt of the same person, token, workspace and request. No argument approves anything: `approval_id`
names a pending write and is worth nothing before a person has approved it.

### Who approves, and where

- **stdio**: in the client (MCP elicitation), with a box to tick. A client that cannot ask cannot write.
- **Team server**: the person who asked, on the page `/account/approvals/<id>` of the panel, after a recent sign-in. The tool answers
  with the link and is called again with `approval_id`.
- An owner can allow **prompts in the client** for a workspace. The server cannot tell a person from a client that answers by
  itself, so with that switch a device or an app can write by itself. The panel says so next to it, and making a device or
  connecting an app that may write needs a recent sign-in.

A preview never hides part of a change. A value too long for one line is shown whole, line by line; a change too large to show is
refused. Text with characters that cannot be shown is refused before anything is proposed. Values are quoted, so that text of the
store cannot pass as ours.

### What needs its own box

- Anything that makes the store **send an e-mail to a customer**. It is off unless the call asks for it.
- What cannot be undone: a shipment.
- A price that changes by more than `SAB_WRITE_PRICE_CHANGE_PCT` (20), a quantity that becomes 0, a product that is switched off.
- Content with scripts, frames, event handlers, forms, redirects, outside style sheets or template directives (`{{...}}`) that were not
  there before. An image or a link of the store itself (`{{media url=...}}`, `{{store url=...}}`) needs none.
- Coupon codes made in a batch.

### Scope

The address of a write always names the store view, or `all`: never the default of the connection silently. The preview says which.
For a person with a store limit (ADR-0017) only `order-writes` is offered, with the order checked as for reading. Products, coupons
and content reach other websites, or do not say which they reach.

### Limits and audit

`SAB_WRITE_LIMIT` (20) approved writes a day for each grant, or for the process with stdio; `SAB_WRITE_LIMIT_SERVER` (200) for a whole
team server. Audit rows: `write.proposed`, `write.approved` or `write.declined` with where, `write.intent`, `write.outcome`. They hold
names, ids and counts, never values. The text of a pending write is removed when it is declined, done or expired, and its row a day later.
With stdio the same events go to the log.

### Extensions

The manifest gets optional keys, so older servers refuse a manifest that uses them (ADR-0014): an operation may be `POST` or `PUT` with a
declared `body`, and a tool that uses one has a `write` part that says which reading operation shows the state before. The same path
rules hold. Such a tool is never offered to a person with a store limit. Reading and writing are separate switches: an installed
extension with writes works read-only until an owner allows its writes in a workspace.

### Cloud Service

Nothing was checked on a real tenant (P8-06). There writes need the switch for experimental ones, and each approval, result and
description says that they are unverified. On self-managed stores each write was checked on Mage-OS 4.2 and Adobe Commerce 2.4.9.

### Error codes

`SAB_WRITES_OFF`, `SAB_APPROVAL_UNAVAILABLE`, `SAB_APPROVAL_INVALID`, `SAB_WRITE_LIMIT`, `SAB_WRITE_OUTCOME_UNKNOWN`.

## Consequences

- Hard rules 2, 3, 7 and 9 of AGENTS.md change with this.
- The store has no version check on most records. Between the second look and the write, about one request long, a change of somebody
  else can still be overwritten. The state read back shows it.
- There is no undo. The result shows the values before, so the opposite change can be asked for, and approved like any other.
- Approval in a client trusts that client.

## Alternatives

- **A `confirm: true` argument.** The assistant would approve its own changes.
- **A second person must approve.** Offered to the owner and left out for now. The stored record has what it would need.
- **Write tools in the packs for reading.** Fewer names, but nobody could give out orders without comments on them.
