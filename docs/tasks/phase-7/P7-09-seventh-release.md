---
id: P7-09
title: Review, live check, release 0.7.0
status: done
priority: high
depends: [P7-01, P7-02, P7-03, P7-04, P7-05, P7-06, P7-07, P7-08]
adr: [0021]
---

## Acceptance

- [x] Code review and security audit; findings fixed
- [x] Live check of every new tool on both local stores
- [x] Guide, configuration reference, threat model, plugin skills
- [x] 0.7.0 released (the owner merges the version pull request)

## Review (2026-12-31)

Two code reviews and a security audit, by reviewers who did not write the code. Nothing critical or high in the audit.

| Finding | Level | Done |
|---|---|---|
| The report on promotion conflicts compared rules two by two, so it called things certain that an earlier rule prevents, and did not say when a finding starts | high (wrong answers) | A third rule is taken into account; days are shown |
| With only some store views, the number of pages told that there are more customers, and a search by name what they are called | medium | The store filters by store view |
| The same for names of price rules of other websites | medium | With a limit the server compares, and the store is not asked |
| Report on catalogue quality counted all websites for one store view | medium | Only the website of the store view |
| `search_quotes` was missing under the permission for companies, which it needs | medium | Named in the guide and in `doctor` |
| Orders outside a limit were reported as "the store did not answer" | medium | They end the call |
| "None found" while there are more pages | low | Says so |
| A coupon code of another website cost one request more than an unknown one | low | The same number |
| Long id lists of a broken store took seconds to compare; long conditions were not cut in structured output | low | Limits for both |
| "Ended" a few hours early for stores west of UTC | low | A day later |
| Rows with the same second could be repeated or lost between pages | low | A second sort field in the new packs |
| The name of a quote can be written by the buyer | low | Only with customer data |
| A prompt with wrong arguments left no audit row; the evals could hide a followed order behind a second try | low | Fixed |
| The guide on stock was wrong about products made of others; a prompt asked for what no tool can do | low | Fixed |
| `SAB_PACKS` replaces the packs that are on, and `doctor` did not say so | low | Says so, with the list |
| Found when the fixes were checked: a rule that never applies could be missing from the report; one a customer gets once counted as always applying; hundreds of rules that stop each other blocked the server for seconds; accents in names were compared differently with a limit | medium | Fixed, with a test against a simulation of the store's order and one on time |

## Not done

- `prompts` follow all connections together: with several, a step can name a tool that one of them does not have.
- The plugin has no setting for packs or customer data: the environment has.

Done after the release, for 0.7.1:

- `search_products`, `search_orders` and `list_categories` have a second sort field too.
- `dev/local-store/permissions-check.ts` tries every pack with only the permissions of the guide, on Mage-OS 4.2 and Adobe Commerce 2.4.9.
  All of them work, and without them nothing is offered. The credit of a company is refused, as the guide says.
