# What a call costs on Cloudflare

Unofficial and not affiliated with Adobe.

## CPU time

Measured on 2026-12-30 on Workers Free, as Cloudflare reports it (`cpuTime` of `wrangler tail --format json`), against a small
Mage-OS store with one product. 12 calls of each kind, one after the other, on a Worker that was already running. A store with
more data gives longer answers, and those cost more.

| Call | Median, no extensions | Highest | Median, three extensions | Highest |
|---|---|---|---|---|
| List of tools (12, or 21 with extensions) | 12 ms | 17 ms | 14 ms | 18 ms |
| `whoami` | 9 ms | 12 ms | 8 ms | 9 ms |
| `search_products` | 12 ms | 14 ms | 12 ms | 15 ms |
| `get_stock` | 20 ms | 27 ms | 21 ms | 25 ms |
| `diagnose_product` | 17 ms | 21 ms | 19 ms | 22 ms |

- **Extensions add at most about 2 ms** once they are read. An isolate reads and checks them once.
- **The first calls after a deployment cost more**: up to 92 ms in a trial of four calls of each kind.
- **Most calls are over the 10 ms of Workers Free.** Cloudflare stopped none of them, but it may: then the call fails and the log
  says `exceededCpu`. Paid allows 30 s by default.

## Requests

One call to a tool makes 9 calls to D1, and 2 more for each request to the store. On Free, where one invocation may make 50
subrequests, the heaviest one makes 47: `apps/worker/src/plans.ts` derives this and `apps/worker/test/plans.test.ts` measures
its parts.
