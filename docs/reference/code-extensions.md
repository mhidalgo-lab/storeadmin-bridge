# Code extension

The default export of a module ([ADR-0024](../adr/0024-code-extensions.md), [guide](../guide/code-extensions.md)).
`apiVersion` is `storeadmin-bridge/code-v1`. Types come with `storeadmin-bridge/sdk`; `defineExtension` returns what it gets.
Unknown keys are refused.

What you can rely on from 1.0.0: an extension that a release accepts stays accepted for the whole major, with the same digest
and tool names, and its module still type checks against the SDK, except where a security fix must refuse it. A newer key is
refused by an older server, and a newer member of `store` is missing there. A new built-in pack with the same name as your
id, or a tool list past 60,000 characters, can still stop it from being used.
[The promise in full](../adr/0033-public-contract-and-support.md#extension-formats).

## Top level

`apiVersion`, `id`, `version`, `title`, `requires`, `platforms` and `operations` are those of a
[manifest](extensions.md#top-level). There are no `lookups`: read the other list in the function. `tools` holds the tools.

The digest covers all of this without `version` and without the functions. It cannot be pinned with `#sha256:`.

## Tools

| Key | Meaning |
|---|---|
| `title`, `description` | As in a manifest |
| `input` | The [arguments](#arguments). `{}` for none |
| `reads` | For each operation the function may read: `fields`, and which are `personalData` |
| `maxRequests` | The most requests of one call, 0 to 15. At least 1 for a tool that reads, and 2 for one that reads an operation with the id of a store view |
| `storeScope` | `hidden` (not offered to a person limited to some stores) or `global`. A write is `hidden` |
| `run(input, store)` | For a tool that reads. Returns a [result](#result) |
| `write`, `plan(input, store)` | For a tool that [writes](#writes) |

## Arguments

At most 15. `connection`, `store_view` and `approval_id` belong to the server, and secret-like names are refused. Each may have
`description` and `optional: true`.

| `type` | Bounds, with their defaults |
|---|---|
| `string` | `minLength` 1, `maxLength` 200 |
| `integer`, `number` | `min` 0, `max` 1000000000000 |
| `boolean` | |
| `string[]` | `maxItems` 100, `maxLength` 200; at least one item |
| `enum` | `values` |

## store

| | |
|---|---|
| `read(operation, { params, filters, sort, page, limit })` | `{ rows, total?, hasMore }`. Only operations in `reads`, and the searches and sorts they declare. `limit` is 100 at most |
| `customerData` | Whether the connection shows customer data |
| `storeView` | The store view of the call, if any |
| `signal` | Aborted when the call is over |
| `fail(message, hint)` | Ends the call with `SAB_INPUT_INVALID`. The words are shown as data |

- A row has the declared fields, with a dot in a name written as `_`. A value is plain or a list of plain values: what is an
  object is left out.
- Where customer data is off, `personalData` is left out, cannot be searched or sorted by, and `total` is absent for a person
  limited to some stores. Arguments with names such as `email` are refused.
- Each read counts as one request. The first read of an operation that takes the id of a store view may count as two. The
  request after `maxRequests` is refused.
- A refused or failed read throws an error with `code`, such as `SAB_NOT_FOUND`. One that the function does not catch reaches
  the person as the server words it.

A call ends after 60 seconds. Any other error of the function is logged by its kind and place, without its message, which could hold personal data, and
the person is told that the extension failed. `extension test` shows the message.

## Result

All keys are optional. All of it is shown as data of the store.

| Key | Limits |
|---|---|
| `summary` | A text of 2000 characters |
| `notes` | 20 texts |
| `record` | Names and values, 100 |
| `tables` | 5 tables of `{ name, rows, columns? }`: 500 rows, 50 columns. `name` is lowercase |

Make table names and the keys of `record` and rows constants of your code. They are shown inside the envelope, and the keys
are also in the structured output, so a name taken from the store is text of the store where a model reads it as structure.
The server's own lines say `table 1`, and the structured output has `tables` as a list of `{ name, rows }`.

A value has 10000 characters at most, and the whole result 200000. The server cuts what is longer than one answer may be. A
result of another shape fails the call.

## Writes

`write` has `operation` (a `POST` or `PUT`), `scope` (`all` or `store_view`), `confirm` (`when` names a boolean key of the
body) and `irreversible`, as in a [manifest](extensions.md#writes), and `shows`: labels, by a name of your choice.

`plan` returns:

| Key | Meaning |
|---|---|
| `params` | Exactly the parameters in the path: a text, or for an `integer` a whole number or its digits. Shown as sent |
| `body` | Only declared keys. Every key that is not `optional` must be there, and a constant with its value |
| `before` | Present values, by keys of the body that are sent |
| `shows` | Values for the labels of `write.shows` |

The person sees each parameter and each key by its path with the value that is sent, and the boxes that follow from the body.
`before` and `shows` are marked as what the code says. The rest is [writes](../guide/writes.md), except that nothing is read
back after the change.

## Loading

`code_extensions` in the file of `SAB_CONFIG` takes files, from the folder of that file, and package names; that file must
be named by a full path. `SAB_CODE_EXTENSIONS` takes full paths of files only. A file starts with `./`, `../` or `/`, or
ends in `.ts`, `.mts`, `.cts`, `.mjs` or `.cjs`. Anything else is a package name, one that ends in `.js` too.

## Tests file

As for a [manifest](extensions.md#tests-file). `answers` are by operation.
