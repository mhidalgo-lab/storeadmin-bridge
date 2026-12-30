---
"storeadmin-bridge": minor
---

Team server: `admin key status` shows how far the move to a new master key is: the versions, what is left, and the credentials that could not be rewrapped (their ids and names, never their values). The admin API has the same at `GET /admin/api/v1/key-rotation`, for admins and owners.
