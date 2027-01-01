// SPDX-License-Identifier: Apache-2.0
// The tasks of one process (ADR-0030), for stdio and the team server. Records and results are in memory only: nothing a
// store answered is written to disk, and everything ends with the process. Each request sees the tasks of its own owner,
// and only while that owner could still reach what the task read.
import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import {
  type DetailedTask,
  type Task,
  type TaskStore,
  TasksExtension,
} from '@modelcontextprotocol/server/ext/tasks';
import { type Clock, systemClock } from '../context.ts';
import type { Logger } from '../logger.ts';
import {
  capError,
  droppedResult,
  progressStatus,
  TASK_LIMITS,
  TASK_STATUS,
  type TaskHosting,
  type TaskLimits,
  type TaskWork,
} from './common.ts';

/** JSON-RPC "internal error", the code of a task that failed rather than answered. */
const INTERNAL_ERROR = -32603;

/** What a caller can reach right now. */
export interface TaskView {
  /** Digest of the switches of the access: a task made under another one is gone. */
  readonly scope: string;
  /** The tools the caller may run as a task. Absent: all. */
  readonly tools?: ReadonlySet<string>;
}

/** Who one request is, and what to record about its tasks. The callbacks never throw, except `recheck`. */
export interface TaskBinding extends TaskView {
  /** Whom the limits count for. */
  readonly person: string;
  /** Everything that must be the same to see a task: person, token, grant and workspace. */
  readonly key: string;
  /** Looks at the access again while a task runs. Undefined: it ended. Throws when it cannot be checked. */
  readonly recheck?: () => Promise<TaskView | undefined>;
  readonly onCreate?: (work: TaskWork) => Promise<void>;
  readonly onCancel?: (tool: string) => Promise<void>;
  /** The work of the task is over, however it ended. */
  readonly onEnd?: () => Promise<void>;
}

export interface TaskHost {
  /** The hosting of one request, or of the one connection of stdio. `started`: a task was made through it. */
  forRequest(binding: TaskBinding): { readonly hosting: TaskHosting; readonly started: () => boolean };
  /** Stops all work, waits until it is recorded and forgets every task. Nothing starts afterwards. */
  close(): Promise<void>;
}

type Ending = 'time' | 'access' | 'closing';

interface Entry {
  readonly id: string;
  readonly person: string;
  readonly key: string;
  readonly scope: string;
  readonly tool: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly callBudget: number;
  readonly abort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  status: 'working' | 'completed' | 'failed' | 'cancelled';
  message: string;
  updatedAt: number;
  ending?: Ending;
  /** As JSON text, so that a reader gets its own copy. */
  result?: string;
  bytes: number;
}

/** A timer that does not keep a Node process alive. */
const quiet = <T>(timer: T): T => {
  (timer as { unref?: () => void }).unref?.();
  return timer;
};

const within = (view: TaskView, entry: Pick<Entry, 'scope' | 'tool'>): boolean =>
  view.scope === entry.scope && (view.tools === undefined || view.tools.has(entry.tool));

export function createTaskHost(options: {
  readonly logger: Logger;
  readonly clock?: Clock;
  readonly limits?: Partial<TaskLimits>;
}): TaskHost {
  const limits: TaskLimits = { ...TASK_LIMITS, ...options.limits };
  const clock = options.clock ?? systemClock;
  const entries = new Map<string, Entry>();
  /** Tasks whose work has not ended, cancelled and expired ones included: they are what the running limits count. */
  const unfinished = new Set<Entry>();
  const runs = new Set<Promise<void>>();
  let closed = false;

  const drop = (entry: Entry): void => {
    if (!entries.delete(entry.id)) return;
    clearTimeout(entry.timer);
    delete entry.result;
    entry.abort.abort();
  };
  const sweep = (): void => {
    const now = clock.now();
    for (const entry of entries.values()) if (entry.expiresAt <= now) drop(entry);
  };
  const held = (person?: string): number => {
    let bytes = 0;
    for (const entry of entries.values())
      if (person === undefined || entry.person === person) bytes += entry.bytes;
    return bytes;
  };

  /** Keeps the result of a task that is still running, or an error in its place when there is no room for it. */
  const complete = (entry: Entry, result: CallToolResult, requestId: string): void => {
    let kept = result;
    let text = JSON.stringify(kept);
    let bytes = new TextEncoder().encode(text).length;
    const refuse =
      bytes > limits.resultBytes
        ? 'The result is larger than a task may keep, so it was dropped.'
        : held(entry.person) + bytes > limits.bytesPerPerson || held() + bytes > limits.bytes
          ? 'This server holds too many results to keep this one, so it was dropped.'
          : undefined;
    if (refuse !== undefined) {
      kept = droppedResult(refuse, requestId);
      text = JSON.stringify(kept);
      bytes = new TextEncoder().encode(text).length;
    }
    entry.status = 'completed';
    entry.message = kept.isError === true ? TASK_STATUS.doneWithError : TASK_STATUS.done;
    entry.result = text;
    entry.bytes = bytes;
    entry.updatedAt = clock.now();
  };

  const fail = (entry: Entry, message: string): void => {
    entry.status = 'failed';
    entry.message = message;
    entry.updatedAt = clock.now();
  };

  const execute = async (entry: Entry, task: TaskWork, binding: TaskBinding): Promise<void> => {
    const logger = options.logger.child({ requestId: task.requestId, tool: task.tool, taskId: entry.id });
    const { signal } = entry.abort;
    const stop = (ending: Ending): void => {
      entry.ending ??= ending;
      entry.abort.abort();
    };
    const limit = quiet(setTimeout(() => stop('time'), limits.timeLimitMs));

    let checked = clock.now();
    let checking = false;
    const holds = async (): Promise<boolean> => {
      if (binding.recheck === undefined) return true;
      const view = await binding.recheck();
      checked = clock.now();
      return view !== undefined && within(view, entry);
    };
    const beat = quiet(
      setInterval(() => {
        if (checking || signal.aborted) return;
        checking = true;
        holds()
          .then(
            (ok) => {
              if (!ok) stop('access');
            },
            (error) => {
              logger.error('could not check the access of a task', { error });
              if (clock.now() - checked >= limits.uncheckedMs) stop('access');
            },
          )
          .finally(() => {
            checking = false;
          });
      }, limits.recheckMs),
    );

    // Work that was stopped gets a moment to end by itself; a function that ignores its signal is then left.
    let abandon: ReturnType<typeof setTimeout> | undefined;
    const abandoned = new Promise<undefined>((resolve) => {
      const wait = () => {
        abandon = setTimeout(resolve, limits.abandonMs, undefined);
      };
      if (signal.aborted) wait();
      else signal.addEventListener('abort', wait, { once: true });
    });
    try {
      const result = await Promise.race([
        task.run({
          signal,
          progress: (used) => {
            if (entry.status !== 'working') return;
            entry.message = progressStatus(used, entry.callBudget);
            entry.updatedAt = clock.now();
          },
        }),
        abandoned,
      ]);
      if (result === undefined) task.abandon();
      // The last look, so that a result is only kept while the access holds.
      if (entry.status === 'working' && entry.ending === undefined && !(await holds().catch(() => false)))
        entry.ending = 'access';
      // Cancelled and expired tasks stay as they are.
      if (entry.status === 'working' && entries.has(entry.id)) {
        if (entry.ending === 'access') fail(entry, TASK_STATUS.accessEnded);
        else if (entry.ending === 'time') fail(entry, TASK_STATUS.timeLimit);
        else if (entry.ending === 'closing' || result === undefined) fail(entry, TASK_STATUS.shutdown);
        else complete(entry, result, task.requestId);
      }
      logger.info('task ended', { status: entry.status, abandoned: result === undefined });
    } catch (error) {
      logger.error('task failed', { error });
      if (entry.status === 'working') fail(entry, TASK_STATUS.shutdown);
    } finally {
      clearTimeout(limit);
      clearTimeout(abandon);
      clearInterval(beat);
      await binding.onEnd?.();
    }
  };

  /** A new entry, when no limit refuses it. Nothing is awaited here, so no two calls pass the same count. */
  const admit = (binding: TaskBinding, task: TaskWork): Entry => {
    if (closed) throw capError('closed');
    sweep();
    const mine = [...unfinished].filter((e) => e.person === binding.person).length;
    if (mine >= limits.runningPerPerson) throw capError('running');
    if (unfinished.size >= limits.running) throw capError('full');
    const kept = [...entries.values()].filter((e) => e.person === binding.person).length;
    if (kept >= limits.keptPerPerson) throw capError('kept');
    if (entries.size >= limits.kept) throw capError('full');
    const now = clock.now();
    const entry: Entry = {
      // 122 random bits: an id cannot be guessed, and it is not what protects the task.
      id: crypto.randomUUID(),
      person: binding.person,
      key: binding.key,
      scope: binding.scope,
      tool: task.tool,
      createdAt: now,
      expiresAt: now + limits.ttlMs,
      callBudget: task.callBudget,
      abort: new AbortController(),
      status: 'working',
      message: TASK_STATUS.started,
      updatedAt: now,
      bytes: 0,
    };
    // So that a result leaves the memory on time, asked for or not.
    entry.timer = quiet(setTimeout(() => drop(entry), limits.ttlMs));
    entries.set(entry.id, entry);
    unfinished.add(entry);
    return entry;
  };

  const snapshot = (entry: Entry): Task => ({
    taskId: entry.id,
    status: entry.status,
    statusMessage: entry.message,
    createdAt: new Date(entry.createdAt).toISOString(),
    lastUpdatedAt: new Date(entry.updatedAt).toISOString(),
    ttlMs: entry.expiresAt - entry.createdAt,
    pollIntervalMs: limits.pollIntervalMs,
  });

  const detailed = (entry: Entry): DetailedTask => {
    const base = snapshot(entry);
    if (entry.status === 'completed')
      return { ...base, status: 'completed', result: JSON.parse(entry.result ?? '{"content":[]}') };
    if (entry.status === 'failed')
      return { ...base, status: 'failed', error: { code: INTERNAL_ERROR, message: entry.message } };
    return { ...base, status: entry.status };
  };

  return {
    forRequest(binding) {
      let started = false;

      /** Unknown, expired, of somebody else and out of reach are all the same to the caller. */
      const find = (id: string): Entry | undefined => {
        const entry = entries.get(id);
        if (entry === undefined || entry.key !== binding.key) return undefined;
        // What the owner can reach has changed: the result is dropped, and does not come back with a later change.
        if (entry.expiresAt <= clock.now() || !within(binding, entry)) {
          drop(entry);
          return undefined;
        }
        return entry;
      };

      const store: TaskStore = {
        create: async (params) => {
          return snapshot(admit(binding, params.context?.['work'] as TaskWork));
        },
        get: async (id) => {
          const entry = find(id);
          return entry === undefined ? undefined : detailed(entry);
        },
        // No tool asks for input: an answer to a task that exists is taken and ignored.
        update: async (id) => find(id) !== undefined,
        cancel: async (id) => {
          const entry = find(id);
          if (entry === undefined) return false;
          if (entry.status !== 'working') return true;
          entry.status = 'cancelled';
          entry.message = TASK_STATUS.cancelled;
          entry.updatedAt = clock.now();
          entry.abort.abort();
          await binding.onCancel?.(entry.tool);
          return true;
        },
      };
      const extension = new TasksExtension(store);
      const hosting: TaskHosting = {
        extension,
        async start(sdk: ServerContext, task: TaskWork) {
          const handle = await extension.create(sdk, {
            ttlMs: limits.ttlMs,
            pollIntervalMs: limits.pollIntervalMs,
            context: { work: task },
          });
          // By the id: on stdio, calls that arrive together share this hosting.
          const entry = entries.get(handle.taskId) as Entry;
          started = true;
          const run: Promise<void> = (async () => {
            await binding.onCreate?.(task);
            await execute(entry, task, binding);
          })()
            .catch((error) => options.logger.error('task could not be recorded', { error }))
            .finally(() => {
              unfinished.delete(entry);
              runs.delete(run);
            });
          runs.add(run);
          return handle;
        },
      };
      return { hosting, started: () => started };
    },

    async close() {
      closed = true;
      for (const entry of unfinished) {
        entry.ending ??= 'closing';
        entry.abort.abort();
      }
      // A task admitted a moment ago gets its run while this waits.
      do await Promise.allSettled([...runs]);
      while (unfinished.size > 0);
      for (const entry of [...entries.values()]) drop(entry);
    },
  };
}
