# ADR-0002: Naming and disclaimer

- Status: accepted (2026-12-29)
- Date: 2026-12-29

## Context

Adobe's [trademark guidelines](https://www.adobe.com/legal/permissions/trademarks.html) forbid its marks in third-party
product names and forbid shortening them. They allow "for" and "compatible with". So `magento-bridge` and
`adobe-commerce-bridge` are out, and `mage-bridge` is doubtful; MageBridge is also an existing Magento and Joomla
product. `commerce-bridge` is taken on npm.

## Decision

**`storeadmin-bridge`**: it says what it connects to, also to people who do not know the platform.

- The platform is named in the tagline, npm keywords and repository topics: "Unofficial MCP server for Adobe Commerce
  and Magento Open Source".
- MCP server key `storeadmin`, registry name `io.github.mhidalgo-lab/storeadmin-bridge`, prefix `SAB_`.
- Every surface says it is unofficial and not affiliated with Adobe.

## Options

All unused as npm package names and with no match in the MCP Registry on 2026-12-29.

| Name | For | Against |
|---|---|---|
| `storeadmin-bridge` | Clear to anyone; no GitHub repository found with the name | Does not hint at the platform |
| `storeview-bridge` | The platform's own term | Means little to people who do not know it |
| `multistore-bridge` | Many stores and projects is the difference from the others | Could be any platform |
| `storeops-bridge` | Short; daily operations | Vague |
| `adminhtml-bridge` | Magento developers recognise it at once | Obscure to everyone else |
| `ecommerce-bridge`, `ecom-bridge` | Easy to understand | Generic; several repositories have the name |

Rejected:

- `agento-bridge`: AgentoAI ([Genaker/AgentoAI](https://github.com/Genaker/AgentoAI)) is an existing Magento AI and MCP
  project.
- `mygento-bridge`: [Mygento](https://github.com/mygento) is an Adobe Commerce agency that publishes Magento modules.
- `gento-bridge`, `magno-bridge` and similar: free, but Adobe also forbids shortened, modified or confusingly similar
  forms of its marks.

This is not legal advice.
