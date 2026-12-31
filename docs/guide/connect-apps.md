# Connect apps with OAuth

claude.ai, the Claude apps and most IDEs can connect to a team server without a personal token: you paste an address, sign in in
the browser and approve. The project is unofficial and not affiliated with Adobe.

## Switch it on

For the operator. The server needs an `https` address that the app can reach (claude.ai calls it from the internet, not from your
computer) and a [sign-in provider](self-hosting.md#sign-in-and-the-panel). Then set:

```
SAB_OAUTH=true
```

Without it nothing changes and people connect with personal tokens, which go on working beside it.

To accept only the apps of some hosts, name them: `SAB_OAUTH_CLIENT_HOSTS=claude.ai,*.example.com`. Give this list if you know which
apps your people use: whoever is not in it cannot even ask. It does not cover apps that register themselves, which have a switch of
their own.

A firewall or a login page in front of the server must let these through without a login: `/w/*`, `/.well-known/*`,
`/oauth/token`, `/oauth/revoke` and, if you use it, `/oauth/register`. With Cloudflare Access, add a *Bypass* policy for them. The
server checks them itself.

## Connect

Your address is `https://<server>/w/<workspace>/mcp`. The panel shows it under **My workspaces**.

| App | How |
|---|---|
| claude.ai, Claude Desktop, mobile | On the web or desktop: Settings, Connectors, *Add custom connector*, paste the address, *Connect*. The mobile apps then have it too |
| Claude Code | `claude mcp add --transport http <name> <address>`, then `/mcp` and *Authenticate* |
| VS Code, Cursor and others | An entry with only the address. The app opens the browser when it needs to |

The browser asks you to sign in and shows who asks and what they would get. Check two things: the **host** the app comes from, which was
verified, and not its name, which it chose itself; and where the answer goes. Decline what you did not start.

**Customer data** is a separate box, never ticked for you. It is only there if you may see customer data. To change it
later, connect the app again.

**Changes to the store** are another box, never ticked for you, only there if you may propose changes. Without it the app reads
only. With it, each change still waits for your approval on the **Approvals** page, unless an owner let the clients of that
workspace ask: then tick it only for an app you trust.

An app gets the packs and extensions you have in that workspace. When an administrator adds or takes away something, that holds for
the app too, from its next request.

An approval lasts 90 days, or 30 days without use. You end it yourself under **My devices**.

## Apps that register themselves

Some apps do not publish who they are and register at the server instead. That is off, because anybody can register under any
name. An owner can switch it on under **Apps**, or with:

```
storeadmin-bridge admin app self-registration on
```

Such an app is shown as *not verified*. Switch it off again when everybody is connected: apps that are connected go on.

## Look after them

Under **Apps**, owners and admins see every app that was used, with its live connections. An owner can disable one: its connections
end at once and nobody can approve it until it is enabled again. That is for this app only: to keep its publisher out, leave the host
out of `SAB_OAUTH_CLIENT_HOSTS`. That list decides who may ask. Apps that are connected already go on until you disable them.

```
storeadmin-bridge admin app list
storeadmin-bridge admin app disable <app id>
storeadmin-bridge admin audit list
```

In the audit log the actions start with `oauth.`. `oauth.replay` means that a refresh token was used twice: a copy may be in
other hands, or an app lost an answer. The connection was ended; the person approves again.

## Tried with

| App | Registers with | State |
|---|---|---|
| MCP TypeScript SDK 2.6.0 | document, and by itself | Automatic test of every release |
| Claude (web, desktop, mobile), Claude Code, VS Code | document | The document they publish is accepted (2026-12-31). Not tried on a real server yet |
| Cursor | by itself, according to its forum; it publishes a document too | The document is accepted (2026-12-31). Not tried on a real server yet |

If you try one, please report it with its version.

## When something does not work

| What you see | Why |
|---|---|
| The app asks for a client id, or says that registration is not supported | It registers itself, and that is off: see above |
| *The app could not be checked* | Its document could not be read, is not valid, or its host is not in `SAB_OAUTH_CLIENT_HOSTS`. The log of the server says which: `client metadata refused` or `client refused` |
| *You have no access to this workspace* | You signed in as somebody without a grant, or the address has a typing mistake |
| The app never reaches the sign-in | The server cannot be reached from the internet, or something in front of it asks for a login: see [Switch it on](#switch-it-on) |
| *You have 10 devices already* | That is the limit for a person, tokens included. Revoke one under **My devices** |
| Tools answer `SAB_SIGN_IN_REQUIRED` | A personal workspace needs your own store login: open it in the panel |
