---
"storeadmin-bridge": minor
---

Extensions can declare changes to the store: `POST` or `PUT` with every key that is sent listed, approved like any other change. They stay
off until the writes of that extension are allowed (`SAB_WRITE_EXTENSIONS`, `write_extensions`, or an owner in the workspace). The returns
extension `mage-os-rma` 0.2.0 can add a comment to a return: if you pinned its digest, review it and update the pin.
