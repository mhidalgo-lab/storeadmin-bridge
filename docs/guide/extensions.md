# Writing an extension

An extension gives the assistant tools for a module of your store. It is one YAML file that names endpoints and the fields to
show. It holds no code. It reads, and it can declare changes that a person approves one by one. Every key is in the
[reference](../reference/extensions.md).

When a tool needs logic, such as comparing what two endpoints answer, write a [code extension](code-extensions.md) instead.

The module must have a REST or GraphQL API. Many have none: then somebody has to add an endpoint to the store first.

## 1. Draft it from the store

The commands below need the program installed (`npm install -g storeadmin-bridge`), or `npx --prefix / -y storeadmin-bridge` in place of
`storeadmin-bridge`. With the settings of the store in the environment, as for `doctor`:

```sh
storeadmin-bridge extension init --from-store                    # which modules have endpoints
storeadmin-bridge extension init --from-store --module Acme_Warranty --out acme-warranty.yaml
```

With `SAB_CONFIG`, name the connection after `--from-store`. The draft has the endpoints the credential may read, 20 at most;
its comments name those left out. If the
store cannot list its endpoints, start from an [example](../../extensions/mage-os-rma/extension.yaml) and the module's
`etc/webapi.xml`: use only its routes with `method="GET"`.

## 2. Finish it by hand

The store does not know what its data means. The draft says TODO where you have to decide, and it cannot be loaded before you
do.

- **Remove what nobody will ask about.** The returns extension went from 13 endpoints to 4 tools. Each tool costs space in
  every conversation.
- **Descriptions.** The model chooses a tool by its description alone. Say what it is for, which other tool it is not, and
  whether it is paged. Write your own words, not the vendor's.
- **`search`.** Only fields the module can really search by. The others give an error of the database.
- **`fields`.** Only what helps to answer. Leave out internal notes, hashes and tokens.
- **`personalData`.** Everything about a person, and free text that may hold it. The draft guesses by name only.
- **`storeScope`.** What a person limited to some stores may see. When in doubt, `hidden`.
- **`lookups`.** When the answer has ids such as `status_id`, and an endpoint lists what they mean.

## 3. Changes, if it needs any

`init` only drafts reads. A write is written by hand: take a route with `method="POST"` or `"PUT"` from the module's
`etc/webapi.xml`, list every key of its body, and add a `write` part to the tool ([reference](../reference/extensions.md#writes)).
Before you do:

- Read what the module does when it receives the request. An e-mail to a customer needs a box in `confirm`, and a flag that
  triggers one must be an argument or the constant `false`, never left to the store's default.
- Give it a `before`, so that the person sees which record changes.
- Keep it to one record for each call.

The [returns extension](../../extensions/mage-os-rma/extension.yaml) adds a comment to a return this way.

## 4. Check it

```sh
storeadmin-bridge extension check acme-warranty.yaml             # the format, and what it adds
storeadmin-bridge extension check acme-warranty.yaml staging     # tries each endpoint on a store
```

The store is only read, and a write is never tried. "No permission" means that the integration needs one more permission of that module.

## 5. Test it without a store

Put a `tests.yaml` next to it, with invented answers:

```yaml
cases:
  - name: shows the label of the status
    tool: search_claims
    args: { status: ['1'] }
    answers:
      claims: { items: [{ id: 7, status: 1 }], total_count: 1 }
      statuses: { items: [{ id: 1, label: Open }], total_count: 1 }
    expect: { rows: 1, shows: [Open] }
```

```sh
storeadmin-bridge extension test acme-warranty.yaml
```

It runs the same code as the server. Never paste a real answer of a store there: write one with the same shape.

A write is tested the same way. The case answers for the person, and `expect.request` says exactly what must be sent.

## 6. Turn it on

```yaml
extensions: [./acme-warranty.yaml]
connections:
  staging:
    # ...
    extensions: [acme-warranty]
```

or `SAB_EXTENSIONS=/full/path/acme-warranty.yaml` for a single store. Restart the client. `whoami` shows the extension and
what it cannot do on that store.

Writes stay off until you allow them: `writes: true` and `write_extensions: [acme-warranty]` on the connection, or
`SAB_WRITES=true` and `SAB_WRITE_EXTENSIONS=acme-warranty`.

When others can change the file, pin the version you reviewed with the digest that `extension check` prints:
`./acme-warranty.yaml#sha256:...`.

## Sharing one

- Say in the title that it is unofficial, and for which module.
- Extensions for public modules are welcome in this repository. Keep those for paid or private modules, and anything about a
  client, out of it.
