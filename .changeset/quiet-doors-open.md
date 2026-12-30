---
"storeadmin-bridge": minor
---

The team server has a web panel: people sign in with Google, GitHub, Cloudflare Access or an OpenID Connect provider, and owners and admins manage the server in the browser. The panel has the extension library, where everything an extension adds can be read before it is installed. A workspace can ask each person for their own store login (`admin workspace add --personal`), and a password or one-time code is never kept.
