---
"storeadmin-bridge": minor
---

Team server: a store password that was refused is remembered in the database, so that no restart and no other process sends it again and locks the admin user. Requests that arrive together send it once. Enter the credential again after correcting it, or test it (`admin credential test`) once the store accepts it. The shared limits of a store need two database calls for each request instead of about ten.
