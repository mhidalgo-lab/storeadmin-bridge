---
id: P9-06
title: Verification on a writable instance, threat model, release
status: doing
priority: high
depends: [P9-01, P9-02, P9-03, P9-04, P9-05]
adr: [0023]
---

## Acceptance

- [x] Code reviews and security audit; findings fixed
- [x] Live check of every write on both local stores
- [x] Guide, configuration reference, threat model, plugin skills
- [ ] 0.9.0 released (the owner merges the version pull request)

## Review (2026-12-31)

Three code reviews (core and tools, team server, coupons and content) and a security audit, by reviewers who did not write the code.
Nobody got a change sent without an approval, twice, or in another person's name. No critical finding.

| Finding | Level | Done |
|---|---|---|
| Active content that got no box of its own: entities with many zeros, `base`, `meta` refresh, forms, outside style sheets, Alpine.js attributes, handlers added in two steps, a comment closed in another way | high | The check reads as browsers do, with a test for each |
| One text of 100,000 characters kept that check busy for 27 seconds | medium | Linear patterns, tested on hostile texts |
| A shipment that named a bundle and one of its parts showed other parts than it sent; a part named alone was always refused by the store | high | One or the other, as measured on both stores |
| The special price of a bundle is a percentage and was shown as money | high | Refused |
| An extension whose store answers success with an empty list of errors was told that it was refused | high | Empty means none |
| New days for a deep discount, or a discount that is over, needed no box | medium | Measured against the base price |
| The approval in the client cut the text that goes away at 200 characters, and that of a whole CMS page | medium | Shown whole; what is too long is refused |
| The place of a replacement in a page was not evident | medium | Shown with the text around it |
| Stock without inventory sources: the preview could contradict the request | medium | Says what the store does, or refuses |
| A person limited to some stores got the store's own words when a send failed | medium | Taken out, as when reading |
| The team server told the assistant "read-only tools" at the start, also where it could change something | medium | Says that a person approves |
| The approval page read as if untouched values would be cleared | medium | Shown as one value |
| An unknown extension in `write_extensions`, or a pack that writes without `SAB_WRITES`, was accepted without a word | medium | Stops the start |
| Extensions could write with `store_view: admin`, which is the whole store, and show the state of another record | low | Refused |
| A server of the version before could keep the switch of an extension while changing its version | low | A trigger in the database |
| Waiting changes outlived the access of an app or of a disabled person | low | They go with it |
| Where the client may approve, an old session was enough to give an app or device that right | low | Needs a recent sign-in |
| The page said "sent" when nothing was; the guide's commands took packs away | low | Corrected |

The auditor then checked the fixes, and found these in them:

| Finding | Level | Done |
|---|---|---|
| Hidden characters, which are written out in an approval, could push the new text past the 200 characters of a quote | high | Measured as it is shown |
| One of the new patterns took 26 seconds for 100,000 spaces | high | Corrected, and tested with more such texts |
| Active content still without a box: `@import`, the short form of Alpine.js bindings, an address after a quote left open | low | Added |
| The record shown before a change of an extension could be read by a parameter that the store ignores | low | It must be in the address |
| A device or app connected with an old session got the right to write once changes were switched on | low | Only with a recent sign-in |
| Stock without inventory sources ignored the threshold at which a product is out of stock | low | Read and used |

## Not done

- Nothing was checked on a tenant of the Cloud Service, nor on real Cloudflare.
- The rule of a coupon is shown without its conditions and customer groups; the preview says so.
- Moving a handler that is there already to another element of a page asks for no box.
