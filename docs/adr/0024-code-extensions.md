# ADR-0024: Code extensions

- Status: accepted (2027-01-01)
- Date: 2027-01-01

## Context

A manifest (ADR-0014) covers "call this endpoint, show these fields". Logic across several calls does not fit: comparing two lists,
following an id from one answer into the next request, adding things up. ADR-0003 promised a TypeScript package for that, added by
the operator at deployment, with the server's full rights and no sandbox. The owner decided on 2027-01-01 that it may also propose
changes, and what a new version does to the workspaces that use it (`docs/pending-decisions/phase-10.md`).

Code that runs inside the server cannot be contained by it: it can read the environment and open connections. What can be had is
that an **honest** extension cannot break the rules by mistake, and that a person who reads its declaration knows what it does when
it is honest.

## Decision

### A declaration, and functions

An extension is the default export of a module: an object whose data part follows the rules of a manifest, and one function for each
tool. The data part is the **declaration**. It is checked with the code that checks manifests, and has a digest.

- `operations` are those of ADR-0014: fixed paths and queries, the same refused paths, every key of a body by name.
- A tool has `title`, `description`, `input` (arguments typed `string`, `integer`, `number`, `boolean`, `string[]` or `enum`, each with
  bounds), `reads` (the operations it uses, with the fields of each and which are `personalData`), `maxRequests` and `storeScope`.
- A reading tool has `run(input, store)`. A tool that changes something has `write` and `plan(input, store)`.

The functions get `store`, and nothing else of the server: no credential, address, session, context or `fetch`.

| `store` | |
|---|---|
| `read(operation, { params, filters, sort, page, limit })` | Runs a declared operation that the tool names in `reads` |
| `customerData`, `storeView`, `signal` | What the call may see, where it reads, when to stop |
| `fail(message, hint)` | Ends the call with a message for the person |

A reading function returns `{ summary?, notes?, record?, tables? }`, with plain values and caps on the size. It cannot shape the
answer in another way. There are no `lookups`: the function reads the other list itself. The bounds of an argument have defaults,
`input` is required (`{}` for none, which the types need), and `maxRequests` is 15 at most.
Table names can be text of the store, so they are shown inside the envelope only: the server's lines count the tables, and the
structured output lists them as `{ name, rows }`.

The server does the rest, whatever the function asks for:

- It counts requests, and refuses the one after `maxRequests`. That number is the declared cost (ADR-0010). Finding the id of
  a store view, for an operation that takes one, is one of them.
- An answer has the declared fields only. What is `personalData` is left out where customer data is off, and may then not be searched
  by. An object where a plain value was declared is left out, as in ADR-0015.
- **All text a function returns goes into the envelope**, the summary too: the server cannot know which words came from the store.
- An error that is not from `fail` or from the server is logged, and the person is told only that the extension failed.
- A call ends after 60 s, or sooner when the host says so, also when the function goes on.
- Arguments cannot look like secrets, tool names carry the id, descriptions have the limits and checks of a manifest.

### Writes

`write` names one operation that is a `POST` or `PUT`, its `scope`, its boxes (`confirm`, with `when` on a boolean key of the body) and
`irreversible`, as in a manifest, and `shows`: fixed labels for what the function wants the person to see. `plan` returns
`{ params, body, before?, shows? }` and cannot send. The pipeline is the one of ADR-0023, with its switches, and the separate switch for
each extension.

**The server makes the preview, from the request.** Every parameter and every key of the body is shown by its path with the exact
value that is sent, and which boxes appear follows from the body. What the function adds (`before`, `shows`) is shown
as a quoted value under a declared label, with the note that the code of the extension says so and the server did not check it. The function
runs again before sending, and another result sends nothing. So a wrong or hostile text beside the request cannot change what is
shown of the request. Nothing is read back after the change: the answer says what was sent and what the store replied.

### People limited to some stores

`storeScope` is `hidden` (not offered to them) or `global` (the author says that it shows nothing of one store). A tool with `write`
is always `hidden`. Filtering by store view stays with manifests, where the server can check it.

### The SDK

`storeadmin-bridge/sdk`, in the package that is published already: types, and `defineExtension`, which returns what it gets. An extension
that is built with one version therefore runs in a server of another, as far as `apiVersion` (`storeadmin-bridge/code-v1`) is the
same. Unknown keys are refused. A module that cannot find the package from where it is, such as in a folder mounted into a
container, gets the SDK of the server that loads it.

### Loading

- **Node**: for stdio, `code_extensions` in the file of `SAB_CONFIG`, a list of files and package names, looked up
  from the folder of that file, which must be named by a full path. Or `SAB_CODE_EXTENSIONS`, **full paths of files only**:
  a relative path or a package name would be looked up in the folder the server is started in, which for many clients is the
  project that is open, so a cloned repository could supply the code. `extension check` and `test` take a relative path,
  because a person types it. Loaded once, at the start. This is another setting than `SAB_EXTENSIONS` on purpose: a name in
  a list of data can never make the server run code.
- **`serve`** reads no configuration file, so it has `SAB_CODE_EXTENSIONS` only, with full paths.
- **Workers**: `pnpm cf:setup --code-extensions ...` writes the imports to a file that is not in git, and the build compiles them in.
  Without the option the Worker holds none, also when the deployment before had some, and the command says so.
- One that cannot be loaded or is refused stops the start, as in ADR-0015. Nothing is ever installed or fetched.
- While they are loaded, and afterwards, `console` writes to stderr: stdout is the protocol.
- A promise that an extension leaves rejected is logged, and the server goes on.
- The message of an error at loading is not printed at the start, because it may hold anything of the environment.
  `extension check --run-code` shows it.
- A digest cannot be pinned (`#sha256:`): it does not cover the code.
- With stdio a connection then names the ids in `extensions`, like any other.
- `extension check` and `extension test` take a code extension only with `--run-code`, because loading it runs it.

### On the team server

The switches are those of every extension: workspace, grant, and writes apart. Installing is the deployment: nobody can upload code, in
the panel or through the API.

- The digest covers the declaration **without its version**. At the start the server records what it has (`extension_versions`, `kind`
  `code`), and a workspace is pinned to a digest as usual.
- A deployment with the same declaration goes on working everywhere. With another one, the extension is **paused** in each workspace
  that has the old digest: its tools are gone, and the panel and the API say why. An admin accepts the new one after seeing the
  difference. Whether it may write is then off, until an owner allows it.
- The same version number with another declaration stops the start, as does an id that an installed manifest has. A manifest with the
  id of a deployed code extension cannot be installed.
- A change of code alone does not show in the digest. Who deploys decides what runs; the digest says what was declared.

### What the team server records

- A version keeps its `kind` and the declaration as written, never code. Each code version also keeps its digest for good, so one
  number stays one declaration, and an id that was code takes no manifest, also after its record is removed. A record shows the
  last number it was deployed under.
- A start records all that it holds or nothing of it, in one batch, so a start that fails leaves no part behind. `serve` records
  once its port is its own, and answers nothing before. When nothing is new a start costs one query, whatever the number.
- Several instances may start at once. The start that adds a declaration writes one audit row.
- During a rollout an older and a newer deployment run side by side on one database. **An instance serves only what it has
  deployed and the workspace has accepted, both with the same digest.** So an old instance gives no tools of it to a workspace that
  accepted the new declaration, and a new one none to a workspace that did not. Acceptance names the digest that was shown, and an
  instance takes only the one it has deployed. Nothing of this can widen what a workspace may do. A rollback is the same in reverse:
  an admin accepts the older declaration again.
- The view before accepting shows old and new of everything that differs, in full.
- A paused change that a person approved is not sent. `whoami` and the panel say that an extension is paused, and why.
- The names of the tools of everything that is on in a workspace stay taken, also while it is paused or not deployed. Should two
  clash all the same, code wins over a manifest, and the one left out is shown with the reason.
- A record can be removed only through a server that does not have the extension deployed, never beside the database, where that
  is not known. An instance that has it writes it again when the library or a preview is read, so an older instance cannot take it
  away during a rollout.
- `admin` loads the configured modules only for the commands about extensions, and never records.
- Before it deploys, `pnpm cf:setup` refuses what the new Worker would not start with, whenever the database exists. A check that
  cannot be made stops it.

## Consequences

- **A code extension has the server's full rights, on every workspace's data, secrets included.** The guide says it first. Install only code that
  you would put into the server yourself. Manifests stay the default.
- Hard rules 2, 3, 7, 8, 9 and 10 hold for what goes through `store`. Code that goes around it is outside them.
- **State is not protected.** A module stays loaded, so what an extension keeps between calls is shared by every person,
  workspace and store: a cache can show customer data or the rows of another store, and one in `plan` defeats the second
  look before a write. The server cannot enforce this. The rule for authors is: keep nothing between calls, and never cache
  in `plan`.
- `storeadmin-bridge/sdk` and `code-v1` are public contracts.

## Alternatives

- **A sandbox** (`node:vm`, worker threads, WebAssembly). `vm` is no security boundary, the others need another protocol for each host, and
  Workers cannot load code at run time. It would promise more than it keeps.
- **Giving functions the internals of core.** Less to build, but every rule would depend on each author, and each release would break them.
- **The preview of a write made by the extension.** Simpler, and the person would approve a text instead of a request.
- **A digest of the code.** It would have to cover every dependency, and changes with each build. It proves nothing to who reads the panel.
- **A package of its own for the SDK.** A second release to keep in step, for a few types.
