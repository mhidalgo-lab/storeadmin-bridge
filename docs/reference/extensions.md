# Extension manifest

For an extension that is a TypeScript or JavaScript module, see [code extension](code-extensions.md).

The reference for `storeadmin-bridge/v1` (ADR-0014). To turn one on: [configuration](configuration.md#extensions). Real examples:
[cron](../../extensions/cronjob-manager/extension.yaml), [blog](../../extensions/magefan-blog/extension.yaml),
[returns](../../extensions/mage-os-rma/extension.yaml). For completion in an editor, use
[the JSON Schema](extension.schema.json); `parseManifest` also checks how the parts fit together.

What you can rely on from 1.0.0: a `v1` manifest that is accepted stays accepted for the whole major, with the same digest, tool
names, arguments and meaning, except where a security fix must refuse it. A newer key is refused by an older server. A new
built-in pack with the same name as your id, or a tool list past 60,000 characters, can still stop it from being used.
[The promise in full](../adr/0033-public-contract-and-support.md#extension-formats).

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

A REST operation is `rest: GET /V1/...`; a GraphQL one is `graphql: query (...) { ... }`. A REST operation may also be `POST`
or `PUT`: see [Writes](#writes).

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
allows, so its name must say that it is one: `error`, `errors`, `fault`.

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

## Writes

An extension can declare changes to the store. A person approves each one ([ADR-0023](../adr/0023-opt-in-writes.md)), and
they are off until the writes of that extension are allowed: `write_extensions` next to `writes` in the
[configuration](configuration.md). Its reading tools work either way. A person limited to some stores never gets them.

```yaml
operations:
  claim:
    rest: GET /V1/acme/claims/{id}
    params: { id: { type: integer, argument: claim_id } }
  save_claim:
    rest: PUT /V1/acme/claims/{id}
    params: { id: { type: integer, argument: claim_id } }
    body:
      claim.status: { enum: [open, closed], argument: status }
      claim.note: { type: string, argument: note, maxLength: 1000, optional: true }
      claim.notify_customer: { type: boolean, argument: notify_customer }
      claim.source: { value: assistant }
    answer: { error: error }
tools:
  update_claim:
    title: Update a claim
    description: Changes the status of one warranty claim. To read claims use search_claims.
    operation: save_claim
    fields: [status, updated_at]
    storeScope: hidden
    write:
      scope: all
      before: claim
      compare: { claim.status: status }
      confirm:
        - { title: Send an e-mail to the customer, when: notify_customer }
```

### The operation

`body` lists every key that is sent, by dotted path: 1 to 20 of them, and nothing else is ever sent. A value is one of:

| Value | Meaning |
|---|---|
| `{ value: x }` | A constant: a string, number or boolean |
| `{ type: string }` | An argument. Up to 200 characters, or `maxLength` up to 5000 |
| `{ type: integer }`, `{ type: number }` | An argument, 0 or more |
| `{ type: boolean }` | An argument |
| `{ enum: [a, b] }` | An argument with fixed values |

Arguments take `argument` (default: the path with `_` for the dots), `description`, and `optional: true`, and then the key is
left out when the argument is. There are no lists, nulls, templates or free objects. A key cannot be inside another one, and
names such as `__proto__`, `constructor` or a secret are refused.

The paths follow the rules of reading. Parameters are all in the path: no `in: query`, `use`, `search` or `sort`. Of
`answer`, only `error` applies: a 200 answer with that field means the store refused. Nothing else of the answer is shown.

### The tool

`write` is required when the operation writes, and `storeScope` must be `hidden`.

| Key of `write` | Meaning |
|---|---|
| `scope` | Required. `all`: the whole store. `store_view`: the view of the argument `store_view`, which the call must give |
| `before` | The operation that reads one record and shows the present state. Its arguments must be arguments of this tool |
| `compare` | `body.path: field`, for a preview that shows before and after on one line |
| `confirm` | Up to 5 boxes of their own, each `title` and optionally `when`: a boolean argument that is not optional |
| `irreversible` | `true` when it cannot be undone: the tool is marked destructive and gets a box of its own |

`fields` and `personalData` are those of `before`: they are shown before the change and read again after it. Where customer
data is off, the preview says that a value is hidden. What the caller sends is always shown. A change that only creates
something may leave `before` out, with a `POST` and no `fields`; the preview then says that no present state is shown.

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
| `expect.shows`, `expect.hides` | Texts that must, and must not, be in the answer. For a write, in the preview too |
| `approval` | A tool that writes: `approve` (default) or `decline`, as the person |
| `expect.request` | A tool that writes: `method`, `path` from `/V1`, `scope` (`all` or a view) and `body` of the one request sent |

A case fails when the tool asks for something it has no answer for. Fields, tools and operations that no case covers are
warnings.
