---
name: storeadmin-setup
description: Set up the storeadmin-bridge server when it is not configured or cannot sign in. Use when whoami says that no store is configured, when a storeadmin tool answers SAB_CONFIG_MISSING, SAB_UPSTREAM_AUTH, SAB_UPSTREAM_FORBIDDEN or SAB_SIGN_IN_REQUIRED, or when the user asks how to connect a store.
---

# Setting up storeadmin-bridge

Without a store the server only has `whoami`. The settings are filled in by the user, outside the conversation.

1. **Never ask for a key, token, password or one-time code in the conversation.** If one is pasted anyway, do not repeat
   it, and suggest replacing it: it is now in the transcript.
2. The store needs an integration with read permissions: the guide
   <https://github.com/mhidalgo-lab/storeadmin-bridge/blob/main/docs/guide/getting-started.md> lists the exact ones.
3. For this plugin the user opens `/plugin`, the installed plugin, Configure, and fills in the store address and the
   four values. Then `/reload-plugins` or a new session.
4. For several stores, an admin user, or a store on Adobe Commerce as a Cloud Service, the plugin is not enough:
   after `npm install -g storeadmin-bridge`, `storeadmin-bridge config claude-code` prints an
   entry to add by hand, and docs/reference/configuration.md explains the file.
5. `storeadmin-bridge doctor`, run by the user with the same settings, says what is wrong.
6. `SAB_SIGN_IN_REQUIRED`: the user runs the `login` command that the message names, in a terminal.
