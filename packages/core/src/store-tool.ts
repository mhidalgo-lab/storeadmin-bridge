// SPDX-License-Identifier: Apache-2.0
// The shared part of every tool that reads a store: which connection and store view, whether the tool may be used
// there, and a client bound to this call.
import { z } from 'zod';
import { type Connection, STORE_VIEW_RE } from './commerce/connection.ts';
import type { OperationInput } from './commerce/request.ts';
import { type OperationResult, runOperation } from './commerce/run.ts';
import type { ToolContext } from './context.ts';
import { ErrorCode, isSabError } from './errors.ts';
import type { Operation } from './extensions/manifest.ts';
import {
  defineTool,
  type InputSchema,
  type StoreScope,
  type ToolDefinition,
  type ToolOutput,
} from './tool.ts';

export interface StoreCall {
  readonly ctx: ToolContext;
  readonly connection: Connection;
  /** For summaries, such as `on "staging", store view "fr"`. Ours or checked by a strict pattern. */
  readonly where: string;
  readonly storeView: string | undefined;
  /** Runs an operation in the store view of the call. */
  run(op: Operation, input: OperationInput): Promise<OperationResult>;
}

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
  /** Without one of these the tool cannot work, so it is not offered. */
  readonly needs: readonly Operation[];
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

export function defineStoreTool<S extends z.ZodRawShape>(spec: StoreToolSpec<S>): ToolDefinition {
  const { input, handler, views = 'read', ...rest } = spec;
  const tool: ToolDefinition = defineTool({
    ...rest,
    kind: 'read',
    inputSchema: z.object({
      ...input,
      ...(views === 'read' ? COMMON : COMMON_FILTER),
    }) as unknown as InputSchema,
    async handler(args, ctx) {
      const a = args as { connection?: string; store_view?: string };
      const session = ctx.stores.session(a.connection);
      const { connection } = session;
      ctx.toolset?.check(tool, connection);
      const profiles = ctx.toolset?.profiles;
      profiles?.touch(connection.name);
      const storeView = a.store_view ?? (views === 'read' ? connection.storeView : undefined);
      const readIn = views === 'read' ? storeView : undefined;
      const everywhere = views === 'read' ? 'default store view' : 'all store views';
      return handler(args as z.infer<z.ZodObject<S>>, {
        ctx,
        connection,
        storeView,
        where: `on "${connection.name}", ${storeView === undefined ? everywhere : `store view "${storeView}"`}`,
        async run(op, given) {
          try {
            return await runOperation(
              ctx,
              session,
              op,
              readIn === undefined ? given : { storeView: readIn, ...given },
            );
          } catch (error) {
            if (isSabError(error) && error.code === ErrorCode.NotSupported)
              profiles?.routeMissing(connection.name);
            throw error;
          }
        },
      });
    },
  });
  return tool;
}
