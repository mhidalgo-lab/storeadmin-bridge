---
"storeadmin-bridge": minor
---

Security: the plugin and the entries that `config` prints start npx with `--prefix`, so that an open project folder cannot run its
own program with the secrets of your store. **Change the entries you have**: put `"--prefix", "/"` before the other arguments of
npx, or print them again with `npx --prefix / -y storeadmin-bridge config <client>`. `doctor --clients` finds those that need it.
