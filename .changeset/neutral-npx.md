---
"storeadmin-bridge": minor
---

Security: an open project folder could run its own program with the secrets of your store, because npx runs what the folder it starts
in brings along. The plugin now leaves that folder first, and `config` prints entries that start the installed program (only Claude Desktop with a team server still uses npx, for `mcp-remote`). **Change the entries
you have:** run `npm install -g storeadmin-bridge`, then use `storeadmin-bridge` as the command, without npx, or print the entry again
with `storeadmin-bridge config <client>`. `doctor --clients` finds those that need it.
