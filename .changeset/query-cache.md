---
'storeadmin-bridge': minor
---

`SAB_CACHE=true` keeps answers that change rarely (websites and store views, categories, attributes, stock sources, group names)
for up to 10 minutes, per credential, on stdio, `serve` and the Worker. An answer that used it says so. Off by default.
