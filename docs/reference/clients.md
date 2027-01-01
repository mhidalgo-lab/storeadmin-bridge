# MCP clients

What `config <client>` prints and `doctor --clients` reads. Taken from the documentation of each product, not tried in the
products themselves: `to verify` until somebody does.

## Formats

| Client | Local (stdio) | Team server | Source | Read on | Real client |
|---|---|---|---|---|---|
| Claude Code | `claude mcp add ... -- npx -y storeadmin-bridge` | `claude mcp add --transport http` with `--header` | <https://code.claude.com/docs/en/mcp> | 2027-01-01 | to verify |
| Claude Desktop | `mcpServers`, `command`, `args`, `env` | the third-party `mcp-remote` bridge | <https://modelcontextprotocol.io/docs/develop/connect-local-servers> (local; `mcp-remote` not read again) | 2027-01-01 | to verify |
| Cursor | `mcpServers`, `type: "stdio"`, `command`, `args`, `env` | `mcpServers`, `url`, `headers` | <https://cursor.com/docs/context/mcp> (redirected to <https://docs.grok.com/build/agents-window/mcp>) | 2027-01-01 | to verify |
| VS Code | `servers`, `type: "stdio"`, `inputs` | `servers`, `type: "http"`, `url`, `headers` | <https://code.visualstudio.com/docs/agents/reference/mcp-configuration>. The page says this format goes away in February 2027: then use the `copilot-cli` form | 2027-01-01 | to verify |
| GitHub Copilot CLI | `mcpServers`, `type: "local"`, `tools` | `type: "http"`, `url`, `headers`, `tools` | <https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers>; `COPILOT_HOME` from the VS Code page above | 2027-01-01 | to verify |
| Windsurf | `mcpServers`, `command`, `args`, `env` | `mcpServers`, `serverUrl`, `headers` | <https://docs.devin.ai/windsurf/plugins/cascade/mcp.md> | 2027-01-01 | to verify |
| Codex | `[mcp_servers.<name>]`, `command`, `args`, `.env` table | `url`, `http_headers` | <https://learn.chatgpt.com/docs/extend/mcp>; `CODEX_HOME` from <https://github.com/openai/codex> (`codex-rs/utils/home-dir`, through Context7) | 2027-01-01 | to verify |
| Gemini CLI | `mcpServers`, `command`, `args`, `env` | `httpUrl`, `headers`. The sources call `httpUrl` deprecated for `url` with `type`, the documentation still shows it | <https://github.com/google-gemini/gemini-cli> (`docs/tools/mcp-server.md`, through Context7) | 2027-01-01 | to verify |
| Zed | `context_servers`, `command`, `args`, `env` | `context_servers`, `url`, `headers` | <https://zed.dev/docs/ai/mcp> (the folder of the settings file is not stated there) | 2027-01-01 | to verify |

## Files that are checked

`~` is the home folder. "Application folder" is `%APPDATA%` on Windows, `~/Library/Application Support` on macOS and
`$XDG_CONFIG_HOME` or `~/.config` on Linux.

| Client | Files | In the folder where `doctor` runs |
|---|---|---|
| Claude Code | `~/.claude.json` (and `$CLAUDE_CONFIG_DIR/.claude.json`) | `.mcp.json` |
| Claude Desktop | application folder, `Claude/claude_desktop_config.json` | |
| Cursor | `~/.cursor/mcp.json` | `.cursor/mcp.json` |
| VS Code, Insiders | application folder, `Code/User/mcp.json`, `Code - Insiders/User/mcp.json` | `.vscode/mcp.json` |
| Windsurf | `devin/mcp_config.json` in `%APPDATA%` or `~/.config`; `~/.codeium/windsurf/mcp_config.json`, `~/.codeium/mcp_config.json` | `.devin/mcp_config.json`, `mcp_config.local.json` |
| Codex | `$CODEX_HOME` or `~/.codex`, `config.toml` | `.codex/config.toml` |
| GitHub Copilot CLI | `$COPILOT_HOME` or `~/.copilot`, `mcp-config.json` | `.mcp.json` |
| Gemini CLI | `~/.gemini/settings.json` | `.gemini/settings.json` |
| Zed | `settings.json` in `%APPDATA%\Zed`, `~/.config/zed` (macOS), `$XDG_CONFIG_HOME/zed` or `~/.config/zed` (Linux) | `.zed/settings.json` |

Zed's folders are from `config_dir()` in <https://github.com/zed-industries/zed/blob/main/crates/paths/src/paths.rs>, read
2027-01-01. A Flatpak install has its own folder, which is not read.
