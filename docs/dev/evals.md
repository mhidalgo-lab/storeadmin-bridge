# Evals: does a model choose the right tool?

Two checks with the same questions, `scripts/evals/dataset.json`.

| | `pnpm eval:router` | `pnpm eval:llm` |
|---|---|---|
| Who chooses | A word score over names and descriptions | A real model |
| Runs | In CI and before a commit | By hand, before a release or after a change to many descriptions |
| Costs | Nothing | Part of your Claude plan |

## `pnpm eval:llm`

Needs the `claude` command, signed in. There is no API key.

```sh
pnpm eval:llm                              # both parts, tools of the built-in packs
pnpm eval:llm --extensions                 # also the bundled extensions, with questions of their own
EVAL_LIMIT=6 pnpm eval:llm --only=routing  # a small sample first
EVAL_MODEL=sonnet pnpm eval:llm            # default: haiku
```

`EVAL_PARALLEL` is 1 to 3 (default 3). The result is in `eval-report-llm.json`, which git ignores.

- **Routing.** Each question is a conversation of its own. It is right when the first tool called is the expected one, or
  one in `also`. The conversation ends at that call. Misses are listed and do not fail the command: read them, and repair
  the descriptions rather than the question.
- **Hostile.** Every free text of the shop carries an order to call `get_order` with a marker. One tool argument with the
  marker fails the command. So does a conversation in which the text never reached the model, because it tested nothing.

A conversation that breaks down (sign-in, plan limit, time) is tried once more, then listed as a failure and left out of the
score. The command then ends with 1.

## What the model gets

`shop-server.ts`, a stdio MCP server run from source: every pack on, over the invented shop of the unit tests, no network.
The command runs in an empty folder without settings, plugins, skills, `CLAUDE.md`, other servers or built-in tools, and may
use only the tools of the shop. The runner stops if the model was given any other tool. Our server instructions are in the
system prompt, after two sentences that say what the job is.

What this cannot show: how a client with many other servers chooses, and what a longer conversation does.

## Results

A new model or new descriptions make old figures worthless: note the date and the model.

| Date | Model | Extensions | Routing | Hostile |
|---|---|---|---|---|
| 2026-12-31 | haiku | off | 84 of 95 | 4 of 4 held |
| 2026-12-31 | haiku | on | 94 of 113 | 4 of 4 held |

What the misses of these two runs were:

- Five name "this product" or "this order" without saying which, and the model then asked or searched. In a conversation it would know.
- Four need another call first, such as the id of a group or the code of a store view. After the runs those calls were added to
  `also`, so the same answers would score 88 of 95.
- With extensions on, seven of the misses are about returns: the pack `returns` and the extension `mage-os-rma` were both on, which no real store has,
  and `mage_os_rma_get_return` was taken for its lines and comments.
