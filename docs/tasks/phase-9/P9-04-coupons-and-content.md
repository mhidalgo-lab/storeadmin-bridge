---
id: P9-04
title: Wave 3: coupons, CMS blocks and pages
status: done
priority: medium
depends: [P9-01]
adr: [0023]
---

## Acceptance

- [x] `create_coupon`, `generate_coupons`, `update_content`
- [x] Scripts and directives in content have a box of their own
- [x] Checked on Mage-OS 4.2 and Adobe Commerce 2.4.9

## Notes

- No usage limits or expiry on a coupon: the store replaces the first with those of the rule and does not enforce the second.
- Text with a whole `<script>` element is refused, because the web service of the store refuses it.
- Not tried: a page in exactly two store views, and a scheduled update of Adobe Commerce.
