// SPDX-License-Identifier: Apache-2.0
// MCP Tasks (ADR-0030, experimental, off unless a host turns it on): which tools may run as a task, the limits and what
// a host provides. A client that declares the `io.modelcontextprotocol/tasks` extension on a call to one of these tools
// gets a handle back and polls `tasks/get`. Every other call is answered as before.
import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { TasksExtension, TaskToolResult } from '@modelcontextprotocol/server/ext/tasks';
import type { Budget, ToolContext } from '../context.ts';
import { ErrorCode, SabError, toToolErrorResult } from '../errors.ts';
import type { ToolDefinition } from '../tool.ts';

/**
 * Only a tool that says it can take long, and only one that reads. A change is proposed and sent in the call itself, so
 * that a person approves it while they are there (ADR-0023).
 */
export function isTaskCapable(def: Pick<ToolDefinition, 'task' | 'kind' | 'write'>): boolean {
  return def.task === true && def.kind === 'read' && def.write === undefined;
}

export interface TaskLimits {
  /** How long a task and its result are kept, from its start. */
  readonly ttlMs: number;
  /** Longest the work of a task may run. */
  readonly timeLimitMs: number;
  /** How often the client is asked to poll. */
  readonly pollIntervalMs: number;
  /** How often the access behind a running task is checked again. */
  readonly recheckMs: number;
  /** A task whose access could not be checked for this long is stopped. */
  readonly uncheckedMs: number;
  /** How long stopped work may take to end before it is recorded without it. */
  readonly abandonMs: number;
  readonly runningPerPerson: number;
  /** Of one process. */
  readonly running: number;
  /** Tasks of one person, running or finished, that have not expired. */
  readonly keptPerPerson: number;
  readonly kept: number;
  /** Largest result kept, in bytes of its JSON. */
  readonly resultBytes: number;
  /** All results kept for one person together. */
  readonly bytesPerPerson: number;
  readonly bytes: number;
}

export const TASK_LIMITS: TaskLimits = Object.freeze({
  ttlMs: 15 * 60_000,
  timeLimitMs: 5 * 60_000,
  pollIntervalMs: 5_000,
  recheckMs: 2_000,
  uncheckedMs: 15_000,
  abandonMs: 2_000,
  runningPerPerson: 3,
  running: 8,
  keptPerPerson: 20,
  kept: 100,
  resultBytes: 1024 * 1024,
  bytesPerPerson: 8 * 1024 * 1024,
  bytes: 32 * 1024 * 1024,
});

/** What the work of a task is given. */
export interface TaskControl {
  /** Aborted on cancel, time limit, lost access and shutdown: requests to the store and waits stop. */
  readonly signal: AbortSignal;
  /** Told the number of store requests so far. */
  progress(upstreamRequests: number): void;
}

/** One tool call to run as a task. */
export interface TaskWork {
  readonly tool: string;
  readonly requestId: string;
  readonly argNames: readonly string[];
  /** The most store requests of the call, for the status message. */
  readonly callBudget: number;
  /** Runs the tool. Never throws: a failure of the tool is a result with `isError`. */
  run(control: TaskControl): Promise<CallToolResult>;
  /** Records the call as failed, when stopped work does not end by itself. Does nothing once the call is recorded. */
  abandon(): void;
}

/** What a server that offers tasks is built with. */
export interface TaskHosting {
  /** The SDK extension that answers `tasks/get`, `tasks/update` and `tasks/cancel`. */
  readonly extension: TasksExtension;
  /** Starts the call as a task. Throws `SabError` when a limit refuses it: nothing runs then. */
  start(sdk: ServerContext, work: TaskWork): Promise<TaskToolResult>;
}

/** Status messages are fixed text and numbers: never an argument, a name or anything read from a store. */
export const TASK_STATUS: Readonly<
  Record<
    'started' | 'done' | 'doneWithError' | 'cancelled' | 'timeLimit' | 'shutdown' | 'accessEnded',
    string
  >
> = Object.freeze({
  started: 'Started.',
  done: 'Finished.',
  doneWithError: 'Finished with an error: the result explains it.',
  cancelled: 'Cancelled by the client.',
  timeLimit: 'The task ran longer than this server allows.',
  shutdown: 'The server stopped before the task finished.',
  accessEnded: 'Access ended while the task was running.',
});

export const progressStatus = (used: number, budget: number): string =>
  `Reading from the store: ${used} request(s) so far, at most ${budget}.`;

export function capError(which: 'running' | 'kept' | 'full' | 'closed'): SabError {
  const message = {
    running: 'You already have as many tasks running as this server allows.',
    kept: 'You have too many recent tasks on this server.',
    full: 'This server holds as many tasks as it can.',
    closed: 'This server is shutting down.',
  }[which];
  return new SabError(ErrorCode.RateLimited, message, {
    hint:
      which === 'kept'
        ? 'Wait a few minutes until old results expire, then try again.'
        : 'Wait for a running task to finish, or cancel one, then try again.',
    details: { limit: `tasks-${which}` },
    localDetails: true,
  });
}

/**
 * The context of the work of a task: its signal in place of the one of the request, which has been answered, a budget
 * that reports each request, and no way to change the store.
 */
export function taskContext(ctx: ToolContext, control: TaskControl): ToolContext {
  const { writes: _, ...rest } = ctx;
  const inner = ctx.budget;
  const budget: Budget = {
    get limit() {
      return inner.limit;
    },
    get used() {
      return inner.used;
    },
    get remaining() {
      return inner.remaining;
    },
    canSpend: (n) => inner.canSpend(n),
    spend(n, what) {
      inner.spend(n, what);
      control.progress(inner.used);
    },
  };
  return Object.freeze({ ...rest, budget, signal: control.signal });
}

/** The error result that takes the place of a result too large to keep. */
export function droppedResult(message: string, requestId: string): CallToolResult {
  return toToolErrorResult(
    new SabError(ErrorCode.LimitResponseTooLarge, message, {
      hint: 'Ask a narrower question, or try again when earlier tasks have expired.',
    }),
    requestId,
  );
}
