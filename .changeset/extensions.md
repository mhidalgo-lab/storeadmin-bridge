---
"storeadmin-bridge": minor
---

Extensions: tools for the modules of your store, described in a YAML file. Turn them on with `SAB_EXTENSIONS`, or per
connection in the configuration file. Three come with the package, off by default: `cronjob-manager`, `magefan-blog` and
`mage-os-rma`. `whoami` and `doctor` say which ones your store could use, and `extension check` shows what one reads and says
before you turn it on. To write one: `extension init --from-store` drafts it from the schema of a store, and `extension test`
runs it against invented answers.

Also fixed: a cursor or an argument made by hand could end in an internal error, and clients were not told when only the
modules of a store had changed.
