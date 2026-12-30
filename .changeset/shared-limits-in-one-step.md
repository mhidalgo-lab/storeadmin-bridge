---
"storeadmin-bridge": minor
---

Team server: a store password that was refused is remembered in the database, so that no restart and no other process sends it again and locks the admin user. Enter the credential again after correcting it. The shared limits of a store need two database calls for each request instead of about ten.
