# ADR-0027: Secrets in the keychain of the system, for local use

- Status: accepted
- Date: 2027-01-01

## Context

A person who runs the server for themselves writes the secrets of a store into the configuration file of the MCP client,
in plain text, where they are copied, synced and backed up. Every desktop system has a place for this. Node has no API for
it: the choice is a native dependency or the tools of the system.

## Decision

**The tools of the system, no dependency.** Only `apps/cli` uses them.

| System | Store | Tool | How the secret goes in |
|---|---|---|---|
| macOS | login keychain (generic password) | `/usr/bin/security` | `security -i`, the command on standard input (`-w` on the command line shows in the process list) |
| Windows | Credential Manager (generic, this machine) | Windows PowerShell under `%SystemRoot%`, calling `CredReadW`, `CredWriteW`, `CredDeleteW` | standard input; the script is a constant sent as `-EncodedCommand` |
| Linux | Secret Service | `secret-tool` in a system folder | `secret-tool store`, standard input |

A tool is started by absolute path, without a shell, with a 60 second limit, a 64 KiB cap on its output, a fixed working
folder and only the variables it needs to find the session of the user. Its output becomes messages of ours and is never
passed on. After a store the item is read back, because not every tool reports a failed write.

**One item for one sign-in.** An item holds the four values of an integration, or the bearer token, the password of an
admin user or the client secret of an Adobe credential, together with where they may be sent: the store address in its
stored form, the kind and, for an admin user and an Adobe credential, the user name or client id. It is a small JSON object
in base64url, at most 2560 bytes (the Windows limit), which four keys of 256 characters and a long address fit in.

**Commands.** `storeadmin-bridge keychain store <name> --url <store> [--kind oauth|bearer|admin|ims] [--username]
[--client-id] [--secret-env]`, `keychain check <name>`, `keychain delete <name>`. Secrets are typed at a hidden prompt,
piped, or read from named variables; never an argument, never printed.

**Reference.** Where a local configuration expects a secret (the seven `SAB_*` secrets; the same keys in a `SAB_CONFIG`
file, written there or held in a referenced variable), `keychain:<name>` takes it from the item. For an integration each of
the four settings names the item and takes its own part. The secrets are handed out only when the connection names the same
address, kind and user. A configuration without a reference starts no process.

No stored secret is released while `NODE_TLS_REJECT_UNAUTHORIZED=0`: without certificate checks the address says nothing
about who reads the request. On Windows, PowerShell is started only when `SystemRoot` is `<drive>:\Windows`. An item is read once for a start.

`serve` and the Worker refuse a reference: they have their own sealed storage and no desktop keychain. `admin` and
`keychain store` refuse a reference given as a secret.

**Logins made by hand stay in their file.** `login` keeps the tokens of admin users in `logins.json`, readable by its user
only. They end within hours and hold no password, and the server reads them during requests, where starting a process
each time would not do.

## Consequences

- The binding holds for the address: editing the address of the store, the kind or the user does not get a stored secret
  to another server. It does not cover who edits the command or the environment of the server process, in the file of an
  MCP client for example: `NODE_OPTIONS` runs code in it, and a proxy with a certificate authority of its own
  (`NODE_USE_ENV_PROXY`, `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`) reads what it sends. Proxies have good uses, so they are
  not refused; `doctor --clients` names these variables.
- It is no defence against code running as the same user: such code can ask the store itself (macOS trusts the `security`
  tool that made the item; Windows and an unlocked Secret Service give any process of the user its items).
- Headless Linux, containers and most WSL setups have no Secret Service; they keep using variables.
- Restricted PowerShell (constrained language mode) blocks the Windows path.
- A locked store may show a prompt while the client waits for the server to start. On Windows a start with references takes
  about a second longer for each item.
- A secret that itself starts with `keychain:` cannot be written directly in the configuration.

## Alternatives considered

A native keychain module: compiled code in the supply chain, built for each platform, for one feature. One new variable for
each secret: more names and combinations to refuse. An item for each of the four values: four prompts and four things to
keep in step. Binding by name only: an edited address would receive the secret.
