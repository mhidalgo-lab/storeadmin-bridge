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

**Code extensions** (ADR-0024) are named by id and digest, never carried. An import that names one which is not deployed says so
and switches nothing of it on.

**Import.**

- A dry run unless `--apply`. It shows every new record and every difference in plain lines.
- Apply needs the digest of the plan that was shown (`--plan`). The digest covers the file, the option `--update`, the
  configuration of the server and the plan. The batch that writes also checks every table it read, and fails as a whole when one
  differs.
- Records are matched by name. Existing ones are left alone unless `--update`. What the file does not name stays.
- Never changed: an account (name, role, disabled), the address of a store, and the store, mode and credential of a workspace.
  What depends on a skipped store or credential is skipped with it. Credentials are never created.
- A new store address passes the rules of one that is typed in, and so does the address of the Admin. A failure refuses the
  whole file.
- `--allow-switches`: customer data, changes, changes on the Cloud Service, approval in the client, changes of an extension.
- `--allow-wider-access`: a new person, store address or grant; a new workspace on a credential of this server; more packs or
  extensions; a wider store limit; a quota raised or removed; an extension installed, switched on or at another version; a new
  or other address of the Admin. Without the flags it needs, nothing is applied.
- One storage batch, with one audit row `config.import` and one row for each record, under one request id.

**Hostile files.** Unknown fields, a key twice, prototype keys, nesting over 8, control and direction characters, names that
refer to nothing and more records than the caps are refused. Manifests are read as on install (no aliases, ADR-0014). No message
repeats a value of the file, except names that passed these checks.

**Limits.** 1000 people, 100 stores, 500 credentials, 200 workspaces, 2000 grants, 100 extension versions. A server with more
moves its database instead. An import stays under 45 calls to D1 (a test on workerd checks it), with one batch for all writes (a batch is one call, and no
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

- No migration. A new storage part, `config` (read, apply), on both adapters.
- `storeadmin-bridge-config` version 1 is a public contract.
- A change anywhere in the configuration between dry run and apply stops the apply, also one that would not matter.
