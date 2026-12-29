# Decisions (phase 0)

| # | Question | State | Where |
|---|---|---|---|
| 1 | Name | Decided 2026-12-29: `storeadmin-bridge` | ADR-0002 |
| 2 | Test stores | Decided 2026-12-29: several Magento environments, plus a project's Adobe Commerce Cloud staging environments, read-only and never recorded in the repository | P0-04 |
| 3 | Credentials | Decided 2026-12-29: integration and admin user are both supported. With two-factor on, a person types the code; the secret is not stored | ADR-0004 |
| 4 | First extensions | Decided 2026-12-29: popular open source modules first, paid ones from real projects later. Cron manager, Magefan blog and Mage-OS returns | RESEARCH.md, P0-05 |
| 5 | Code base | Decided 2026-12-29: new repository, reusing the platform parts of `mirakl-bridge` | ADR-0001 |
| 6 | SaaS (Cloud Service) | Decided 2026-12-29: part of the plan, as its own phase 8; there is no tenant to test on yet | ADR-0004, P8-06 |
