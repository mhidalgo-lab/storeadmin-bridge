# Decisions (phase 10)

| # | Question | State | Where |
|---|---|---|---|
| 1 | May code extensions change a store? | Decided 2027-01-01: yes, only through the approval pipeline of ADR-0023 | ADR-0024 |
| 2 | What happens in a workspace when a deployment brings another version of a code extension? | Decided 2027-01-01: it keeps working while the declaration is the same, and pauses until an admin accepts a changed one | ADR-0024 |
| 3 | Links to the Admin of a store? | Decided 2027-01-01: off until someone sets the address of the Admin for a connection or workspace | P10-03 |
| 4 | Who merges the version pull request, which publishes? | Decided 2027-01-01: the owner | P10-06 |
| 5 | Who may loosen a quota, of a workspace or of one person? | Decided 2027-01-01: owners only | ADR-0028 |
