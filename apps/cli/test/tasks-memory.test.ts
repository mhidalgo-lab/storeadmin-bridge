// SPDX-License-Identifier: Apache-2.0
// What a finished task keeps of its call (ADR-0030). Here because it forces a collection, which needs Node.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import { createMcpHandler } from '@modelcontextprotocol/server';
import {
  buildMcpServer,
  createBudget,
  createTaskHost,
  DEFAULT_LIMITS,
  defineTool,
  silentLogger,
} from '@storeadmin-bridge/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { testContext } from '../../../packages/core/test/harness/index.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('a finished task', () => {
  it('keeps nothing of the context of its call, listeners on its signal included', async () => {
    const budgets: Array<WeakRef<object>> = [];
    const listening = defineTool({
      name: 'listening',
      title: 'Listening',
      description: 'Leaves a listener on its signal.',
      kind: 'read',
      pack: 'test',
      storeScope: 'global',
      cost: 0,
      task: true,
      inputSchema: z.object({}),
      handler: async (_args, ctx) => {
        ctx.signal?.addEventListener('abort', () => ctx.budget.used);
        return { text: 'ok' };
      },
    });
    let ended = 0;
    const host = createTaskHost({ logger: silentLogger });
    const handler = createMcpHandler(() =>
      buildMcpServer({
        tools: [listening],
        tasks: host.forRequest({ person: 'ada', key: 'ada', scope: '', onEnd: async () => void ended++ })
          .hosting,
        contextFor: () => {
          const budget = createBudget(DEFAULT_LIMITS.callBudget);
          budgets.push(new WeakRef(budget));
          return testContext({ budget });
        },
      }),
    );
    const tasks = new TasksClientExtension();
    const client = new Client(
      { name: 'test', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' }, extensions: [tasks] },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
        fetch: (input, init) => handler.fetch(new Request(String(input), init)),
      }),
    );
    const outcome = await tasks.callTool({ name: 'listening', arguments: {} });
    if (outcome.kind !== 'task') throw new Error('expected a task');
    await tasks.waitFor(outcome.task.taskId, { pollIntervalMs: 5 });
    const alive = () => budgets.some((ref) => ref.deref() !== undefined);
    for (let i = 0; i < 40 && (ended === 0 || alive()); i++) {
      await pause();
      gc();
    }
    expect(budgets.length).toBeGreaterThan(0);
    expect(alive()).toBe(false);
    expect((await tasks.get(outcome.task.taskId)).status).toBe('completed');
    await host.close();
  });
});
