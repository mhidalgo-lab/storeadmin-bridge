// SPDX-License-Identifier: Apache-2.0
// Fixed texts about the platform that a person or a client can add to a conversation (ADR-0021). Ours, the same for
// everybody, and without data of a store. They name no tools: a reader may not have them.

export interface StaticResource {
  readonly id: string;
  readonly uri: string;
  readonly title: string;
  readonly description: string;
  readonly text: string;
}

const ORDER_STATES = `# States of an order

An order has a **state**, one of eight that the platform knows, and a **status**, a label that belongs to a state. A store can
add its own statuses, so ask for a status by its code and judge an order by its state.

| State | Meaning | Waits for |
|---|---|---|
| \`new\` | Placed. Nothing is invoiced or shipped | An invoice or a shipment |
| \`pending_payment\` | Placed, and the payment provider has not confirmed yet | The provider. Unpaid orders are canceled after a time |
| \`payment_review\` | The payment is held, often by a fraud check | A person or the provider: accept or deny |
| \`processing\` | Partly or fully invoiced, or partly shipped | The rest of the invoices and shipments |
| \`holded\` | On hold: stopped by a person or a rule | Somebody to release it. It then goes back to the state before |
| \`complete\` | Everything is invoiced and shipped | Nothing |
| \`closed\` | Refunded | Nothing |
| \`canceled\` | Canceled before it was invoiced | Nothing |

- Virtual and downloadable products are never shipped: such an order is complete once it is invoiced.
- A person or an integration can set a state by hand, so an order can be complete with something still open.
- Invoices, shipments and credit memos are documents of their own, and an order can have several of each.
- "Late" is not a state. It is a rule of the shop, such as "processing for more than three days".
`;

const STOCK_FIGURES = `# Which stock figure is which

| Figure | What it is | Use it for |
|---|---|---|
| Quantity in a **source** | What lies in one warehouse or shop | Where the goods are |
| Quantity that can be **sold**, per **stock** | The sources of that stock together, less what open orders have reserved and less the minimum quantity | Whether a shopper can buy it |
| **General** quantity | One figure per product, from the time before sources. It follows only the source \`default\` | Stores without sources, or with only that one |

- A **stock** joins sources and serves websites. A website sells from exactly one stock.
- An order lowers the quantity that can be sold at once. The quantity in the source falls when the order is
  shipped, or when it is invoiced for products that are never shipped.
- With several sources the general quantity, and its "in stock" mark, can be wrong. The other two are right.
- A configurable, bundle or grouped product has no quantity of its own, but it has its own "in stock" mark. Set to out of
  stock, nobody can buy it, whatever the products inside it have. So look at both.
- With backorders on, a product can be sold below zero. Where stock is not managed, it can be sold without any.
`;

const SCOPES = `# Websites, stores and store views

A **website** has stores, a **store** has store views, and a **store view** is what a shopper sees, usually one language.

| Belongs to | What |
|---|---|
| The whole installation | SKU, product type, attributes and their options, customer groups |
| Website | Which products it sells, the stock it sells from, which cart price rules it has. Prices too, if the store is set so |
| Store | The root category, and with it the category tree |
| Store view | Texts such as names and descriptions, whether a category is active, labels of options. Every order belongs to one |

- A value saved for a store view wins over the default value. Without one, the store view shows the default.
- Whether a product is enabled is usually set per website, and its visibility per store view.
- A product that is right in one store view can be missing in another one: other website, other value, other category tree.
- Customer accounts are per website, unless the store shares them between all websites.
- Codes and names are different things: \`fr\` can be the code of the store view "Français".
`;

const guide = (id: string, title: string, description: string, body: string): StaticResource => ({
  id,
  uri: `storeadmin://guide/${id}`,
  title,
  description,
  text: body,
});

export const RESOURCES: readonly StaticResource[] = Object.freeze([
  guide('order-states', 'States of an order', 'What each state means and what it waits for', ORDER_STATES),
  guide(
    'stock-figures',
    'Stock figures',
    'Source, what can be sold, and the general quantity',
    STOCK_FIGURES,
  ),
  guide(
    'scopes',
    'Websites, stores and store views',
    'Where products, prices, texts and orders belong',
    SCOPES,
  ),
]);
