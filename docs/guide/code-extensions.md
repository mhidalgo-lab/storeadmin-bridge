# Writing a code extension

A code extension adds tools that a [manifest](extensions.md) cannot: comparing two lists, following an id from one answer into
the next request, adding things up. It is a TypeScript or JavaScript module that you give to the server.

## What code may do

**Everything the server can.** A code extension is not sandboxed. It runs in the process of the server with its full rights: it
can read every secret and setting, the data of every store and workspace, and files, and it can open any connection. Install
only code that you would put into the server yourself, and read the code of what it imports too.

The server holds an **honest** extension to its rules, so that a mistake cannot break them:

- It reads through operations that the extension declares, and gets only the declared fields.
- Customer data is left out where it is off.
- It makes no more requests than the tool declares.
- All the text it returns reaches the assistant marked as data, not as instructions.
- It cannot send a change. It proposes one, the server shows exactly what would be sent, and a person approves it.

Code that goes around `store` is outside all of this. Nothing in the server can stop it. Use a manifest when one is enough.

One rule is yours to keep, because the server cannot: **keep nothing between calls**. A module stays loaded, so a variable
outside the functions is shared by every call. A cache of rows can show one person the customer data or the store that
another one asked for. Never cache what `plan` reads: it runs again to see whether the store changed, and a remembered
answer defeats that.

## 1. Write it

```sh
npm install storeadmin-bridge
```

```ts
import { defineExtension } from 'storeadmin-bridge/sdk';

export default defineExtension({
  apiVersion: 'storeadmin-bridge/code-v1',
  id: 'acme-warranty',
  version: '1.0.0',
  title: 'Warranty claims (unofficial)',
  operations: {
    claims: { rest: 'GET /V1/acme/claims', search: { status: ['eq'] } },
  },
  tools: {
    count_claims: {
      title: 'Count warranty claims',
      description: 'Counts the warranty claims with one status.',
      input: { status: { type: 'enum', values: ['open', 'closed'] } },
      reads: { claims: { fields: ['id'] } },
      maxRequests: 1,
      storeScope: 'hidden',
      async run(input, store) {
        const { total } = await store.read('claims', {
          filters: [{ field: 'status', condition: 'eq', value: input.status }],
          limit: 1,
        });
        return { record: { status: input.status, claims: total ?? null } };
      },
    },
  },
});
```

`npm init` writes `"type": "commonjs"` into `package.json`, and Node then does not load `import` from a `.ts` file. Name the
file `extension.mts`, or set `"type": "module"`.

Everything except the functions is the **declaration**: the same ideas as a manifest, and checked by the same rules. The types
give `input` from the declared arguments, and refuse the name of an operation that you did not declare. Every key, and what a
function gets and returns, is in the [reference](../reference/code-extensions.md).

[examples/out-of-stock](../../examples/out-of-stock/extension.ts) is a complete one, for Magento with its inventory modules. It
lists products without stock, which takes two reads, and disables one of them.

## 2. Check and test it

Both commands load the module, which runs it. That is why they want `--run-code`.

```sh
storeadmin-bridge extension check ./extension.ts --run-code            # what it declares
storeadmin-bridge extension check ./extension.ts staging --run-code    # tries each read on a store
storeadmin-bridge extension test ./extension.ts --run-code             # the cases of tests.yaml next to it
```

`tests.yaml` is the [same file as for a manifest](extensions.md#5-test-it-without-a-store): invented answers, and what must
come of them. No store is needed. A write is tested the same way.

## 3. Turn it on

With `SAB_CONFIG`:

```yaml
code_extensions: [./extension.ts]         # files, from the folder of this file, and package names
connections:
  staging:
    # ...
    extensions: [acme-warranty]           # ids, as for manifests
```

Without it, for a single store:

```sh
SAB_CODE_EXTENSIONS=/full/path/extension.ts     # full paths of files only, separated by commas
```

The variable takes neither a relative path nor a package name, and `SAB_CONFIG` must be a full path when its file has
`code_extensions`. Many clients start the server in the folder of the project that is open, and a project you cloned could
then say which code runs.

The module is loaded once, when the server starts. One that cannot be loaded or used stops the start. Restart after a change.
`whoami` and `doctor` show that an extension is code. Writes stay off until you allow them, as for a
[manifest](extensions.md#6-turn-it-on).

`console` writes to stderr, so it does not disturb the protocol. Do not write to `process.stdout`.

Node runs `.ts` files itself, by removing the types: do not use `enum`, `namespace` or parameter properties. It does not do
this inside `node_modules`, so a package has to ship JavaScript.

## On a team server

Read this first: a team server serves many people from one loaded module. **Whatever the extension keeps between calls is shared by
every person, workspace and store.** A cache, a counter or a "current store" in a variable can hand one team the data of another.
The server cannot see or stop this. Keep nothing outside the functions.

The code comes with the deployment. Nobody can upload or install it in the panel, through the API or with `admin`.

- `serve`: `SAB_CODE_EXTENSIONS`, full paths of files, separated by commas. In a container, mount the folder read-only and name
  the files by their path inside it. One that cannot be loaded or used stops the start.
- Cloudflare: [compiled in by `pnpm cf:setup`](cloudflare.md#code-extensions).

After the start it is in the library of the panel, marked as code. It is switched on for a workspace, granted to people and
allowed to write like any other extension. A person with a store limit gets only its tools with `storeScope: 'global'`.

**A new deployment.** With the same declaration, also under a new version number, everything goes on. With another one, the
extension is paused in every workspace that used the old one: no tools, and changes that wait for an approval are not sent. An
admin opens the workspace, reads the difference and accepts it. Changes stay off until an owner allows them again. A change in
the declaration needs a new version number, or the start stops. A change of code alone shows nowhere.

`admin` on the database loads the modules only for the `extension` commands, so a broken one does not stop you from revoking a
token. Without `SAB_CODE_EXTENSIONS` there it cannot say what the server has deployed.

An id that was once a code extension stays code for good: no manifest can take it, also after its record was removed.

While an old and a new deployment run side by side, each serves only what it has and the workspace accepted, so a workspace may
lose the tools on one of them for a moment.

## Writes

A tool with `write` has `plan` in place of `run`. It returns the request to propose:

```ts
write: { operation: 'save_claim', scope: 'all', shows: { customer: 'Opened by' } },
async plan(input, store) {
  const { rows } = await store.read('claim', { params: { id: input.claim_id } });
  if (rows[0]?.['status'] === 'closed') return store.fail('This claim is closed already.');
  return {
    params: { id: input.claim_id },
    body: { claim: { status: 'closed' } },
    before: { 'claim.status': rows[0]?.['status'] ?? null },
    shows: { customer: rows[0]?.['name'] ?? null },
  };
},
```

The person sees every parameter and every key of the body with the value that is sent, written by the server. `before` and
`shows` are shown as what the code says. `plan` runs again just before sending, and another result sends nothing: put nothing
in it that depends on time or chance. Nothing is read back after the change.
