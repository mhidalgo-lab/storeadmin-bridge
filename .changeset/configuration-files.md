---
'storeadmin-bridge': minor
---

Move the configuration of a team server: `admin config export` writes people, stores, workspaces, grants and manifest
extensions to a file without any secret, and `admin config import` merges it into another server (owners only, admin API too).
An import is a dry run until `--apply --plan <digest>`, and what widens access needs `--allow-switches` or
`--allow-wider-access`.
