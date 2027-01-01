# Decisions (phase 11)

| # | Question | State | Where |
|---|---|---|---|
| 1 | Does 1.0.0 wait for a security review by an outside person? | Decided 2027-01-01: yes. Everything else of the phase ships as 0.11.0. The project's own audits do not count as external | P11-02, P11-04 |
| 2 | Who does that review? | **Open.** The brief is ready | [Brief](../security/external-review-brief.md) |
| 3 | Where is the documentation site? | Decided 2027-01-01: GitHub Pages, built from `main` with Astro Starlight | P11-03 |
| 4 | How long do versions and deprecated names live after 1.0? | Decided 2027-01-01: the previous major gets security fixes for 6 months; a deprecated name works for at least one minor release and 3 months, and goes only with a new major | ADR-0033 |
| 5 | Who merges the version pull request, which publishes? | Decided 2027-01-01: the owner | P11-04 |
| 6 | The npx finding (T53): how is it made public? | Decided 2027-01-01: an open pull request, and a draft security advisory that the owner publishes once 0.11.0 is out | P11-01 |
| 7 | What does disabling a person do to their tokens and apps? | Decided 2027-01-01: it revokes them for good | P11-01 |
| 11 | What do entries use in place of npx? | Decided 2027-01-01: the program installed with `npm install -g`. The plugin has a launcher | P11-01 |
| 8 | Which names change before 1.0 freezes them? | **Open**, for the release candidate of 1.0. The list is below | ADR-0033 |
| 9 | Are changes with approval still experimental at 1.0? | **Open.** Today yes, so they are outside the promise | ADR-0033 |
| 10 | How long is manifest format `v1` read once there is a `v2`? | **Open.** Today as any deprecated name: one minor release and 3 months, until the next major. Authors may need longer | ADR-0033 |

## Names to look at (question 8)

Cheap to change now, breaking after 1.0:

- `SAB_TEST_MODE` is a switch for tests, and would be frozen too.
- `SAB_ADMIN_URL` and `SAB_ADMIN_TOKEN` are about this server, `SAB_ADMIN_USERNAME` and `SAB_ADMIN_PASSWORD` about the store.
- `SAB_WRITES_EXPERIMENTAL` means "changes on the Cloud Service".
- Arguments of tools: `group_id` and `customer_group_id`; `source` and `source_code`; `quantity` counts coupons in one tool and stock in
  another; `format` has two meanings; `number` is a tracking number.
- Commands: `personal-login delete` where the others say `remove`, `token create` where the others say `add`; `--store-view` takes one value
  for a workspace and several for a grant.
- Error codes: `SAB_LIMIT_RESPONSE_TOO_LARGE` beside `SAB_RESPONSE_TOO_LARGE`.
