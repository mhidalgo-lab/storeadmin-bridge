# ADR-0032: Checks of client files and team servers, client snippets, setup mode

- Status: accepted
- Date: 2027-01-01

## Context

Setting up a client is where most mistakes happen: each product has its own file and key names, a server that fails to
start shows little, and `doctor` only sees the environment it is run in, not what the client will pass.

## Decision

**`doctor --clients`.** Reads the known configuration files of the clients in [clients](../reference/clients.md), and the
project files of the folder it runs in, and reports on the entries that run this package or point at a team server: broken
JSON or TOML, unknown, deprecated or conflicting settings, secrets written in the file, unsafe addresses. Read only, no
network, no keychain. The files are other people's input: they are opened without blocking, only regular files, with a size
cap; no value from one is printed, an entry is named only when its name is plainly a name, and hidden characters are
removed from paths. Exit 1 on a problem; warnings (a secret in the file) do not fail. The known settings are `ENV_KEYS` of
the configuration, so a new setting is known here without another list.

**`doctor --server <url> [--secret-env NAME | --secret-stdin]`.** A new outbound path of the CLI, only to the address
given: `/healthz`, the two OAuth metadata documents and, with a workspace address and a device token, the MCP `initialize`
and `tools/list`. https (http for this machine), `outboundFetch` (no redirects), 15 seconds a request, 64 KiB (4 MiB for MCP
answers). No tool is called. Only a device token is sent, never one found in a client file, and not over `http` through a proxy of
the environment. Nothing the server says is
printed but numbers, fixed words and a strict version or error code.

**Plain `doctor`** keeps its behaviour and exit codes, and also says why a tool is not offered: Node too old, settings that
are empty or without effect, deprecated settings, secrets taken from the keychain, extensions that no connection turns on or
that the store cannot run, changes switched off, tools above the call budget. All of these are notes.

**Snippets.** `config <client> [--remote [<workspace url>]]` for `claude-code`, `claude-desktop`, `cursor`, `vscode`,
`windsurf`, `codex`, `copilot-cli`, `gemini-cli` and `zed`. The team server forms are the builders of the admin panel
(`@storeadmin-bridge/admin-ui/snippets`). Placeholders only. The workspace address must be `https` (or loopback `http`) with
the path of a workspace, because it is pasted into a shell command.

**Setup mode** is as it was: a stdio server with `SAB_URL` and no credential starts, and `whoami` says what is missing.

## Consequences

- One more runtime dependency of the CLI, `smol-toml` 1.9.1 (BSD-3-Clause, no dependencies of its own), to read the file of
  Codex. Writing a TOML reader for other people's files would be more code to get wrong.
- The places and formats of client files are facts about other products that change without notice. A wrong place means a
  file is silently not checked. VS Code profiles, a Windows client seen from WSL and clients not listed are not read.
