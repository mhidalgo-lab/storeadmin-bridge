---
"storeadmin-bridge": minor
---

Experimental MCP Tasks, off by default (`SAB_TASKS`), over stdio and `serve`: for a client that asks, reports and the reading
tools of code extensions answer at once with a task, which it polls or cancels. Tasks and their results are kept in memory
only. Not on the Worker.

New error codes record why work was stopped: `SAB_CALL_CANCELLED`, `SAB_CALL_STOPPED` and `SAB_ACCESS_ENDED`. A plain
call whose client goes away on `serve` is now recorded as cancelled, not as a time limit.
