# ADR-0031: Configuration files

- Status: accepted
- Date: 2027-01-01

## Context

Moving a server, or building staging from production, meant typing everything again. P10-04 asks for the configuration to move
between servers, extensions included, and for a file that never widens access without a flag.

## Decision

**Two operations of the admin API, for owners.** `POST /config/export` and `POST /config/import`. The CLI commands
`admin config export` and `admin config import` use them, on the database or on a remote server, so a Worker with D1 works like
`serve` with SQLite. There is no page in the panel.

**The file** is JSON, `format: storeadmin-bridge-config`, `version: 1`, at most 768 KiB. It holds people (e-mail, name, role,
disabled), stores, the names and kinds of shared credentials, manifest extensions that a workspace runs (text, version, digest),
workspaces (packs, extensions with their version and write switch, write switches, approval policy, customer data, quotas, store
view, address of the Admin) and grants (packs, extensions, customer data, writes, store limit, quotas). Records name each other,
without ids. Nothing left out means "all": a grant writes its store limit, and every quota its four figures.

**It holds no secret.** No credential value, user name or hint, no personal login, token, session, key or hash. The export reads
none of them. Also left out: devices, identities, approved apps, audit, usage, changes waiting for approval, settings of the
server, versions of extensions that no workspace runs, and the version to go back to. The export says which credentials have to
be entered again.

**Code extensions** (ADR-0024) are named by id, version and digest, never carried. Deploy them first, then import. An import
installs no code and records no deployment.

- It switches one on only where the same declaration is deployed and recorded. Otherwise the plan says why, and neither the
  workspaces nor their grants get it. Beside the database, "deployed" is what `SAB_CODE_EXTENSIONS` names for the command.
- The plan shows its requests, fields, personal data and changes from the declaration, and that code is not contained. Switching
  it on needs `--allow-wider-access`, its tools that change the store `--allow-switches`.
- An import never moves a workspace to another declaration, so it ends no pause and accepts nothing: that is done where the
  difference is shown. Changes are switched on only for the declaration that is deployed.
- A manifest with the id of a code extension, or of one that once was code, is refused, and so is the reverse.
- The names and the size of the tools of code extensions count, paused ones included.

**Quotas that come back.** A grant made again takes the own quotas and counts of the removed one (ADR-0028), also when an
import makes it. The plan shows what the person then gets, and where that is more than the file says, or than they had, it needs
`--allow-wider-access`.

**Import.**

- A dry run unless `--apply`. It shows every new record and every difference in plain lines.
- Apply needs the digest of the plan that was shown (`--plan`). The digest covers the file, the option `--update`, the
  configuration of the server and the plan. The batch that writes also checks every table it read, and fails as a whole when one
  differs.
- Records are matched by name. Existing ones are left alone unless `--update`. Records that the file does not name stay.
- One rule for values: a record that the file names is described in full. With `--update`, a value it leaves out (store view,
  address of the Admin, a quota written `unlimited` or `workspace`, a store limit written `all`) is removed, and the plan shows
  `french -> (not set)`. Removing a quota or a store limit gives more, so it needs the flag.
- Never changed: an account (name, role, disabled), the address of a store, and the store, mode and credential of a workspace.
  What depends on a skipped store or credential is skipped with it. Credentials are never created.
- Every store address and address of the Admin in the file that is not here as it stands passes the rules of one that is
  typed in, also those of records that will be skipped. A failure refuses the whole file.
- For each extension version that is new here or to a workspace, the plan shows what installing shows, from the same code:
  requests, fields, changes to the store and warnings; for another version, the difference. It is said once, in the item of
  the extension, and workspaces refer to it, so that the plan does not grow with them. A warning about personal data counts
  again when a tool asks another path. Grants that get new tools by it are named.
- A grant keeps the packs its workspace does not have, as the server does when a workspace loses one. The plan says so:
  switched on there later, they reach that person. The list for `--allow-wider-access` names them.
- A grant gets an extension only at the version the file names.
- E-mail addresses are written with everything outside ASCII as code points. A new address that is not ASCII, or looks like
  another one, is pointed out. This only warns: a short list of letters, not every look-alike.
- `--allow-switches`: customer data, changes, changes on the Cloud Service, approval in the client, changes of an extension,
  and an extension version with tools that change the store.
- `--allow-wider-access`: a new person, store address or grant; a new workspace on a credential of this server; more packs or
  extensions; a wider store limit; a quota raised or removed; an extension installed, switched on or at another version; a new
  or other address of the Admin; personal data of an extension that is not marked. Without the flags it needs, nothing is
  applied.
- One storage batch, with one audit row `config.import` and one row for each record, under one request id.

**Hostile files.** Unknown fields, a key twice, prototype keys, nesting over 8, control and direction characters, names that
refer to nothing and more records than the caps are refused. A manifest is held to the rule of installing, no more and no
less (no aliases, ADR-0014; a byte order mark or a joiner in a comment passes), so what installs also moves. A refusal names
the extension. No message
repeats a value of the file, except names that passed these checks.

**Limits.** 1000 people (erased ones do not count, disabled ones do), 100 stores, 500 credentials, 200 workspaces, 2000
grants, 100 manifest versions that workspaces run, 500 extension versions and 500 ids of code extensions. A server with more moves its database instead; an admin who adds members
over the limit blocks export and import until an owner erases some. An import that would take the server over a limit is
refused in the plan. An import stays under 45 calls to D1 (a test on workerd checks it), with one batch for all writes (a batch is one call, and no
statement nears 100 parameters), so it fits the subrequests of Free. Its CPU time on Free was not measured.

### Where this differs from mirakl-bridge

| There | Here | Why |
|---|---|---|
| Local database only, no route | Admin API routes | The file never holds secrets, so nothing secret crosses, and a Worker can be configured |
| Secrets optional, sealed under a passphrase, with a MAC | No secrets | Required for this task. Without secrets the reason for the passphrase is gone. A file is not authenticated: read the plan |
| People are never created | New ones are, behind the flag | A configuration with grants is of no use without its people. Accounts that exist are not changed |
| `--apply` recomputes the plan | `--apply` needs the digest of the plan | What is applied is what was shown |
| Each compared record is checked in the batch | Each table is checked | One statement for a table, whatever its size, which D1 needs |

## Consequences

- No migration. A new storage part, `config` (read, removed grants, apply), on both adapters.
- `storeadmin-bridge-config` version 1 is a public contract.
- A change anywhere in the configuration between dry run and apply stops the apply, also one that would not matter.
