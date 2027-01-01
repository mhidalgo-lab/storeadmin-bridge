---
"storeadmin-bridge": patch
---

Findings of the security review before 1.0:

- Requests to the OAuth sign-in and token addresses without an account can no longer use up the daily database writes of Cloudflare
  Free.
- Remote admin commands do not send the admin token to a proxy in clear text, or with certificate checks off.
- A person with a limit to some stores no longer learns from a search which of their products are in a category of another website.
- `generate_coupons` says that the outcome is unknown when the store stops half way, not that nothing changed.
- With stdio, the record of changes is written to the log at every `SAB_LOG_LEVEL`.
- The review of an extension shows more: where the message of a failed change comes from, what a change shows first, and when an update
  changes the modules or platforms it is for.
- `serve` warns when requests seem to come through a proxy that is not in `SAB_TRUSTED_PROXIES`.
