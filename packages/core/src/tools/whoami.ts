// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { shapeResult } from '../output/result.ts';
import { defineTool, type ToolDefinition } from '../tool.ts';
import { VERSION } from '../version.ts';

export const whoami: ToolDefinition = defineTool({
  name: 'whoami',
  title: 'Check server and connection',
  description:
    'Show the version of this server and the tools it serves. Use it when something does not work as expected; other tools do not need it first. Not paged.',
  kind: 'read',
  pack: 'core',
  storeScope: 'global',
  cost: 0,
  inputSchema: z.object({}),
  async handler(_args, ctx) {
    return shapeResult(ctx, {
      summary: `storeadmin-bridge ${VERSION}: no store is connected.`,
      notes: [
        'This early version cannot connect to a store yet.',
        'Unofficial project, not affiliated with or endorsed by Adobe. Read-only.',
      ],
      structured: { version: VERSION, connections: [], tools: ctx.grantedTools },
    });
  },
});
