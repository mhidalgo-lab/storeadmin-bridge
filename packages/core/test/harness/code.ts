// SPDX-License-Identifier: Apache-2.0
// An invented code extension, and a way to call its tools over the invented store.
import { createBudget, DEFAULT_LIMITS, type ToolContext } from '../../src/context.ts';
import { toToolErrorResult } from '../../src/errors.ts';
import type { Extension } from '../../src/extensions/code/sdk.ts';
import {
  CODE_API_VERSION,
  type CodeExtension,
  type Connection,
  codeExtensionPack,
  createLogger,
  parseCodeExtension,
} from '../../src/index.ts';
import { envelopeRenderer } from '../../src/output/envelope.ts';
import { type FakeRequest, fakeStore, type Handler } from './fake-store.ts';
import { testContext } from './index.ts';

// biome-ignore lint/suspicious/noExplicitAny: tests hand functions and declarations that no type allows.
export type Any = any;

export const ORDERS_OP: Any = {
  rest: 'GET /V1/orders',
  search: { status: ['eq', 'in'], entity_id: ['in'], customer_email: ['eq'] },
  sort: ['created_at', 'customer_email'],
};
export const ORDER_OP: Any = { rest: 'GET /V1/orders/{id}', params: { id: { type: 'integer' } } };

/** One reading tool whose function is given by the test. */
export function reader(run: Any, tool: Any = {}, operations: Any = {}): Any {
  return {
    apiVersion: CODE_API_VERSION,
    id: 'acme',
    version: '1.0.0',
    title: 'Order checks for Acme (unofficial)',
    operations: { orders: structuredClone(ORDERS_OP), order: structuredClone(ORDER_OP), ...operations },
    tools: {
      check_orders: {
        title: 'Check orders',
        description: 'Compares the orders of a status with one another. For one order use get_order.',
        input: { status: { type: 'string', maxLength: 20, optional: true } },
        reads: {
          orders: {
            fields: ['entity_id', 'status', 'customer_email', 'items.sku'],
            personalData: ['customer_email'],
          },
          order: { fields: ['entity_id', 'status'] },
        },
        maxRequests: 3,
        storeScope: 'hidden',
        run,
        ...tool,
      },
    },
  } satisfies Record<keyof Omit<Extension<string, never>, 'requires' | 'platforms'>, unknown>;
}

export async function accepted(source: unknown): Promise<CodeExtension> {
  const { extension, errors } = await parseCodeExtension(source);
  if (extension === undefined) throw new Error(errors.join('; '));
  return extension;
}

export interface Called {
  readonly isError: boolean;
  readonly text: string;
  readonly structured: Record<string, unknown>;
  readonly requests: readonly FakeRequest[];
  /** What was logged, one line each. */
  readonly logs: string[];
}

export async function callCode(
  source: unknown,
  args: Record<string, unknown> = {},
  options: {
    connection?: Partial<Connection>;
    answer?: Handler;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Called> {
  const extension = await accepted(source);
  const pack = codeExtensionPack(
    extension,
    options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
  );
  const tool = pack.tools[0];
  if (tool === undefined) throw new Error('no tool');
  const { session, requests } = fakeStore(options.answer, options.connection);
  const logs: string[] = [];
  const ctx: ToolContext = {
    ...testContext(),
    logger: createLogger({ level: 'debug', sink: (line) => logs.push(line) }),
    budget: createBudget(DEFAULT_LIMITS.callBudget),
    stores: { connections: [session.connection], defaultName: 'fake', session: () => session },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  try {
    const out = await tool.handler(tool.inputSchema.parse(args) as never, ctx);
    const structured = (out.structured ?? {}) as Record<string, unknown>;
    return { isError: false, text: out.text, structured, requests, logs };
  } catch (error) {
    const r = toToolErrorResult(error, ctx.requestId, {
      renderUntrusted: envelopeRenderer('0123456789abcdef'),
    });
    const text = (r.content[0] as { text: string }).text;
    return { isError: true, text, structured: {}, requests, logs };
  }
}
