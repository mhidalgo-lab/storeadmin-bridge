# Extension manifest

The reference for `storeadmin-bridge/v1` (ADR-0014). To turn one on: [configuration](configuration.md#extensions). Real examples:
[cron](../../extensions/cronjob-manager/extension.yaml), [blog](../../extensions/magefan-blog/extension.yaml),
[returns](../../extensions/mage-os-rma/extension.yaml). For completion in an editor, use
[the JSON Schema](extension.schema.json); `parseManifest` also checks how the parts fit together.

## Top level

| Key | Meaning |
|---|---|
| `apiVersion` | `storeadmin-bridge/v1` |
| `id` | kebab-case, up to 30 characters. The folder name in this repository |
| `version` | Such as `1.0.0` |
| `title` | Shown to people. Say "for <module> (unofficial)" |
| `requires.modules` | Modules that make the server suggest this extension |
| `platforms` | Where it works: `self-managed`, `saas` (Adobe Commerce as a Cloud Service) or both. Default: `self-managed` only. Servers before 0.8 refuse this key |
| `operations` | 1 to 40 calls to the store |
| `lookups` | Labels for ids |
| `tools` | 1 to 20 tools over the operations |

## Operations

A REST operation is `rest: GET /V1/...`; a GraphQL one is `graphql: query (...) { ... }`.

| Key | Meaning |
|---|---|
| `params` | One entry for each `{name}` in the path or `$name` in the query, plus those sent as `?name=value` |
| `search` | REST: searchable fields and their conditions. Present, even as `{}`, when the endpoint takes `searchCriteria` |
| `sort` | REST with `search`: fields to sort by. The first is the default, newest first |
| `answer` | How to read the answer, when it is not the usual shape |

A parameter is one of:

- `{ type: string }` or `{ type: integer }`: an argument of the tool
- `{ enum: [search, tag] }`: an argument with fixed values
- `{ use: store_view }`, `{ use: page }` or `{ use: limit }`: filled in by the server

For REST, a parameter that is not in the path needs `in: query`:

```yaml
stock:
  rest: GET /V1/acme/stock/{sku}
  params:
    sku: { type: string }
    warehouse: { type: string, in: query, optional: true }
```

`optional` is only for those; the others are always required.

The first two take `argument`, to give it another name, and `description`.

An answer that is a plain list is read as rows without saying so. One that is a bare number, text or `true` is a record
with the field `value`, and so is each row of a list of them.

`answer` has `format` (`json`, or `json-string` for JSON inside a string), `rows` (where the list is), `keyed` (the rows
are an object keyed by name, or a list of such objects; without `rows` it is the whole answer), `total` and
`error` (a field present only when a 200 answer is really a failure). The value of `error` is shown whatever the connection
allows, so its name must say that it is one: `error`, `error_message`, `fault`.

A GraphQL query may not rename fields (`title: email`): the person who reviews it must see the real names.

## Tool arguments

Never written in the manifest. They come from the operation:

| In the operation | Argument |
|---|---|
| Parameter or query variable | Its name, or `argument`. Required unless `optional` |
| `eq` | `status`, one value |
| `in` | `status`, a list |
| `gteq`, `lteq` | `created_at_from`, `created_at_to`, both included |
| `like` | `sku_contains` |
| `search`, `use: page`, or an answer with `rows` | `limit`, `cursor` |

Every tool also takes `connection` and `store_view`, so no argument may have one of these names.

An argument about customer data (in `personalData`, or with a name such as `email`, `phone` or `customer_name`) is refused where the
connection does not allow customer data.

## Tools

| Key | Meaning |
|---|---|
| name | snake_case. Served with the id in front: `search_returns` in `mage-os-rma` is `mage_os_rma_search_returns`. Up to 64 characters in all |
| `title` | Up to 40 characters |
| `description` | 30 to 600 characters: what it is for, which neighbouring tool it is not, whether it is paged |
| `operation` | The operation it calls |
| `fields` | The only fields ever shown; a dot goes into a nested object |
| `personalData` | Those hidden unless the project allows customer data. Mark free text too, and search fields or parameters about a person even if they are not shown |
| `storeScope` | See below |

Names start with `search_` or `find_` for a filtered list, `list_` for a plain one and `get_` for one record.

The answer follows ADR-0009. A list gives rows, the total when the store reports it, and a `cursor` when there is more.
A field the store leaves out is shown as empty, not as an error.

- `customer.name` is shown as `customer_name`. Two fields may not end up with the same name.
- A field that holds an object is not shown, and a note says so: declare the parts you want, such as `address.city`.
- HTML becomes plain text. Long texts of one record get a block of their own.
- A list the store does not page is paged by the server when `answer.rows` says where it is. Without `rows`, only its first
  100 rows are shown.
- Descriptions may name other tools of the extension as they are written here: the model reads the served name.

### Store scope

What happens for a person limited to some store views:

| Value | Meaning |
|---|---|
| `{ filter: store_id }` | A search is always filtered by that field. It must be searchable with `in` |
| `{ check: store_id }` | One record is refused when its field holds another store view. 0, all store views, is refused too when one is asked for |
| `{ param: store }` | The parameter with `use: store_view` is limited to their store views |
| `hidden` | The tool is not offered to them. Use it when the answer does not say which store it belongs to |
| `global` | Offered to everybody: the data belongs to no store. Gives a warning |

## Lookups

```yaml
lookups:
  status_id: { operation: statuses, key: entity_id, label: label }
```

Every tool that shows `status_id` then also shows `status_id_label`. The operation must work without arguments, and
should return a short list: its first 100 rows are read and kept for ten minutes. If it cannot be read, the tool answers
without labels and says so. A label may not be a secret or
about a person: it is shown even where customer data is off. `name` is allowed with a warning.

## Tests file

`storeadmin-bridge extension test <file or id> [tests file]` calls the tools with invented answers, without a store. The file
is `tests.yaml` next to the manifest unless you name another. Unknown keys are refused.

| Key of a case | Meaning |
|---|---|
| `name`, `tool` | One line that says what it proves, and the tool by its short name |
| `args` | Arguments of the tool, `store_view` included |
| `customer_data` | `true` when the connection allows it. Default `false` |
| `answers` | By operation name, the body the store answers with. Another status: `{ http_status: 404, body: ... }`. `store_views` replaces the invented `default` (1) and `fr` (2) |
| `expect.rows` | Number of rows. One record is 1 |
| `expect.error` | The error code. Without it the call must succeed |
| `expect.shows`, `expect.hides` | Texts that must, and must not, be in the answer |

A case fails when the tool asks for something it has no answer for. Fields, tools and operations that no case covers are
warnings.
