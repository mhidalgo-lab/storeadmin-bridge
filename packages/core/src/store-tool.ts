// SPDX-License-Identifier: Apache-2.0
// The shared part of every tool that reads a store: which connection and store view, whether the tool may be used
// there, and a client bound to this call.
import { z } from 'zod';
import { type Connection, connectionKey, STORE_VIEW_RE, writesTo } from './commerce/connection.ts';
import { onPlatform } from './commerce/platform.ts';
import type { OperationInput } from './commerce/request.ts';
import { type OperationResult, runOperation } from './commerce/run.ts';
import type { StoreSession } from './commerce/session.ts';
import {
  notGranted,
  storeStructure,
  type Visible,
  type VisibleView,
  visibleIn,
} from './commerce/store-limit.ts';
import type { WriteOperation } from './commerce/write-operation.ts';
import type { ToolContext } from './context.ts';
import { ErrorCode, isSabError, SabError } from './errors.ts';
import type { Operation } from './extensions/manifest.ts';
import {
  defineTool,
  type InputSchema,
  type StoreScope,
  type ToolDefinition,
  type ToolOutput,
} from './tool.ts';
import { toolNotGranted } from './toolset.ts';
import { APPROVAL_SENTENCE, approvalIdArg, EXPERIMENTAL_SENTENCE, refuseUnshown } from './writes/common.ts';
import { writesOff } from './writes/errors.ts';
import type { PreparedWrite, PreviewChange, WritePlan } from './writes/types.ts';

export interface StoreCall {
  readonly ctx: ToolContext;
  readonly connection: Connection;
  /** For summaries, such as `on "staging", store view "fr"`. Ours or checked by a strict pattern. */
  readonly where: string;
  /** For a person with a limit: always one they may see, or none where a tool covers all of theirs. */
  readonly storeView: string | undefined;
  /**
   * Present for a person with a limit (ADR-0017). The tool must then narrow its searches to these, check every row, and
   * leave out what it would say about other stores.
   */
  readonly visible?: CallLimit;
  /** Of this connection. Reading goes through `run`, and a change through the write runner. */
  readonly session: StoreSession;
  /** Runs an operation in the store view of the call. */
  run(op: Operation, input: OperationInput): Promise<OperationResult>;
}

export interface CallLimit extends Visible {
  /** The store view of this call. */
  readonly view: VisibleView | undefined;
  /** The one that requests are made in: always a visible one. */
  readonly readIn: VisibleView;
}

/** Requests that reading what a person may see can add to a call. */
export const LIMIT_COST = 3;

export interface StoreToolSpec<S extends z.ZodRawShape> {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly pack: string;
  readonly storeScope: StoreScope;
  /**
   * What `store_view` means. `read` (default): values are read in that view, or in the one of the connection.
   * `filter`: only records of that view; without it those of every view, because the store does not narrow them itself.
   */
  readonly views?: 'read' | 'filter';
  readonly cost: number;
  /** For a person with a limit. Default: `cost` and the three requests that resolve the limit. */
  readonly limitedCost?: number;
  /**
   * What a person with a limit needs. `one` (default where values are read in a view): a single store view, the one
   * named, else the default one if they may see it, else their only one. `any`: the tool covers all of theirs.
   */
  readonly limitView?: 'one' | 'any';
  /** Without one of these the tool cannot work, so it is not offered. */
  readonly needs: readonly Operation[];
  /** It looks for what is wrong now, so it never reads from the query cache. */
  readonly live?: true;
  /** It can take long: a client that asks may run it as a task (ADR-0030). */
  readonly task?: true;
  readonly input: S;
  readonly handler: (args: z.infer<z.ZodObject<S>>, call: StoreCall) => Promise<ToolOutput>;
}

const VIEW = z.string().regex(STORE_VIEW_RE, 'must be a store view code').optional();

const COMMON = {
  connection: z
    .string()
    .max(40)
    .optional()
    .describe('Name of the store connection. Default: the default one'),
  store_view: VIEW.describe('Code of the store view to read in. Default: the one of the connection'),
};
const COMMON_FILTER = {
  ...COMMON,
  store_view: VIEW.describe('Only records of this store view, by its code. Default: all of them'),
};

const chooseView = (views: readonly VisibleView[]): SabError =>
  new SabError(ErrorCode.InputInvalid, 'Name the store view to read in with store_view.', {
    hint: `Yours: ${views
      .slice(0, 20)
      .map((v) => v.code)
      .join(', ')}${views.length > 20 ? ', and more: see list_stores' : ''}.`,
  });

/** What the store said about an error may name another store: a person with a limit does not get it. */
export function withoutStoreDetails(error: unknown): unknown {
  if (!isSabError(error) || error.details === undefined || error.localDetails) return error;
  return new SabError(error.code, error.message, {
    ...(error.hint === undefined ? {} : { hint: error.hint }),
    final: error.final,
    cause: error,
  });
}

/** The same context without the cache, so that every read asks the store. */
function asks(ctx: ToolContext): ToolContext {
  const { cacheUse: _, ...rest } = ctx;
  return rest;
}

type Views = 'read' | 'filter';
type CommonArgs = { readonly connection?: string; readonly store_view?: string };

/**
 * Finds the store of a call and what its caller may see there, and runs `use` on it.
 */
async function onStore<T>(
  tool: ToolDefinition,
  { views, limitView }: { readonly views: Views; readonly limitView: 'one' | 'any' },
  a: CommonArgs,
  given: ToolContext,
  use: (call: StoreCall) => Promise<T>,
  live = false,
): Promise<T> {
  const session = given.stores.session(a.connection);
  const { connection } = session;
  const limit = connection.storeLimit;
  // A change is planned, checked and read back against the store as it is now (ADR-0025). So is a diagnosis. And nothing
  // that decides what a person with a limit may see is ever kept: the whole call asks the store, whatever it reads.
  const ctx = tool.kind !== 'read' || live || limit !== undefined ? asks(given) : given;
  const profiles = ctx.toolset?.profiles;
  profiles?.touch(connectionKey(connection));
  ctx.toolset?.check(tool, connection);
  // Also where a host offered it by mistake.
  if (limit !== undefined && tool.storeScope === 'hidden') throw toolNotGranted();
  if (tool.kind !== 'read' && !writesTo(connection)) throw writesOff(connection.name);
  const run = async (op: Operation, input: OperationInput): Promise<OperationResult> => {
    try {
      return await runOperation(ctx, session, op, input);
    } catch (error) {
      if (isSabError(error) && error.code === ErrorCode.NotSupported)
        profiles?.routeMissing(connectionKey(connection));
      throw error;
    }
  };
  const call = (
    storeView: string | undefined,
    readIn: string | undefined,
    everywhere: string,
    visible?: CallLimit,
  ) =>
    use({
      ctx,
      connection,
      session,
      storeView,
      where: `on "${connection.name}", ${storeView === undefined ? everywhere : `store view "${storeView}"`}`,
      ...(visible === undefined ? {} : { visible }),
      run: (op, given) => run(op, readIn === undefined ? given : { storeView: readIn, ...given }),
    });

  if (limit === undefined) {
    const storeView = a.store_view ?? (views === 'read' ? connection.storeView : undefined);
    const everywhere = views === 'read' ? 'default store view' : 'all store views';
    return call(storeView, views === 'read' ? storeView : undefined, everywhere);
  }
  try {
    const visible = visibleIn(await storeStructure(ctx, connection, run), limit);
    const named = visible.views.find((v) => v.code === a.store_view);
    // An unknown code and one of another store get the same answer, before anything else is asked.
    if (a.store_view !== undefined && named === undefined) throw notGranted();
    const usual = visible.views.find((v) => v.code === connection.storeView);
    let view = named;
    if (view === undefined && limitView === 'one') {
      view = usual ?? (visible.views.length === 1 ? visible.views[0] : undefined);
      if (view === undefined) throw chooseView(visible.views);
    }
    const readIn = view ?? usual ?? visible.views.find((v) => v.active) ?? (visible.views[0] as VisibleView);
    return await call(view?.code, readIn.code, 'all your store views', { ...visible, view, readIn });
  } catch (error) {
    throw withoutStoreDetails(error);
  }
}

export function defineStoreTool<S extends z.ZodRawShape>(spec: StoreToolSpec<S>): ToolDefinition {
  const {
    input,
    handler,
    views = 'read',
    limitView = views === 'read' ? 'one' : 'any',
    limitedCost = spec.cost + LIMIT_COST,
    live,
    ...rest
  } = spec;
  const tool: ToolDefinition = defineTool({
    ...rest,
    limitedCost,
    kind: 'read',
    inputSchema: z.object({
      ...input,
      ...(views === 'read' ? COMMON : COMMON_FILTER),
    }) as unknown as InputSchema,
    handler: (args, ctx) =>
      onStore(
        tool,
        { views, limitView },
        args as CommonArgs,
        ctx,
        (call) => handler(args as z.infer<z.ZodObject<S>>, call),
        live,
      ),
  });
  return tool;
}

export interface StoreWriteToolSpec<S extends z.ZodRawShape> {
  readonly name: string;
  readonly title: string;
  /** Without the sentence on approval, which is added. */
  readonly description: string;
  readonly pack: string;
  /** `check`: `plan` verifies that the record is in a visible store view. */
  readonly storeScope: 'check' | 'hidden';
  /** It cannot be taken back. */
  readonly destructive?: true;
  /** Says what `store_view` means here. Absent: the tool has no such argument, because it writes for the whole store. */
  readonly storeView?: string;
  /** Requests of `plan`, and of `readBack`. */
  readonly planCost: number;
  readonly readBackCost?: number;
  /** What it reads, and the one operation it writes with. */
  readonly needs: ReadonlyArray<Operation | WriteOperation>;
  /** `needs` holds several write operations of which the plan picks one, by what the store has. */
  readonly alternatives?: true;
  readonly input: S;
  /**
   * Checks the arguments, reads the present state and returns the exact request with its preview. Runs again before the
   * change is sent: the same state must give the same plan, so nothing in it may depend on the time or on chance.
   */
  readonly plan: (args: z.infer<z.ZodObject<S>>, call: StoreCall) => Promise<WritePlan>;
  readonly readBack?: (
    args: z.infer<z.ZodObject<S>>,
    call: StoreCall,
    plan: WritePlan,
    response: unknown,
  ) => Promise<readonly PreviewChange[]>;
  readonly result?: NonNullable<PreparedWrite['result']>;
}

/**
 * A tool that proposes a change (ADR-0023). It cannot send one: the write runner asks a person and sends what they
 * approved.
 */
export function defineStoreWriteTool<S extends z.ZodRawShape>(spec: StoreWriteToolSpec<S>): ToolDefinition {
  const { input, plan, readBack, result, destructive, storeView, planCost, needs, alternatives, ...rest } =
    spec;
  const readBackCost = readBack === undefined ? 0 : (spec.readBackCost ?? 1);
  const cost = planCost + 1 + readBackCost;
  const onSaas = (op: Operation | WriteOperation) => onPlatform(op, 'saas');
  // Of alternatives one is enough for the tool to be offered there.
  const saas =
    alternatives === true
      ? needs.every((op) => 'write' in op || onSaas(op)) && needs.some((op) => 'write' in op && onSaas(op))
      : needs.every(onSaas);
  const { connection, store_view } = COMMON;
  const tool: ToolDefinition = defineTool({
    name: rest.name,
    title: rest.title,
    description: [rest.description, APPROVAL_SENTENCE, ...(saas ? [EXPERIMENTAL_SENTENCE] : [])].join(' '),
    pack: rest.pack,
    storeScope: rest.storeScope,
    kind: destructive === true ? 'destructive' : 'write',
    needs,
    cost,
    limitedCost: cost + LIMIT_COST,
    // Every text, whatever the tool declares, must reach the approval as it is sent.
    inputSchema: z
      .strictObject({
        ...input,
        connection,
        ...(storeView === undefined ? {} : { store_view: store_view.describe(storeView) }),
        approval_id: approvalIdArg,
      })
      .superRefine((args, ctx) => refuseUnshown(args, ctx)) as unknown as InputSchema,
    write: {
      planCost,
      readBackCost,
      ...(alternatives === true ? { alternatives } : {}),
      prepare: (args, ctx) =>
        onStore(tool, { views: 'filter', limitView: 'any' }, args as CommonArgs, ctx, async (call) => {
          const typed = args as z.infer<z.ZodObject<S>>;
          const made = await plan(typed, call);
          return {
            plan: made,
            call,
            ...(readBack === undefined
              ? {}
              : { readBack: (response: unknown) => readBack(typed, call, made, response) }),
            ...(result === undefined ? {} : { result }),
          };
        }),
    },
    handler: async () => {
      throw new Error(`${spec.name} runs through the write runner only`);
    },
  });
  return tool;
}
