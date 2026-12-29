// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { describeConnection } from '../commerce/connection.ts';
import { shapeResult } from '../output/result.ts';
import { defineTool, type ToolDefinition } from '../tool.ts';
import { VERSION } from '../version.ts';

export const whoami: ToolDefinition = defineTool({
  name: 'whoami',
  title: 'Check server and connection',
  description:
    'Show the version of this server, the stores it is set up for and the tools it serves. It does not contact a store. Use it when something does not work as expected; other tools do not need it first. Not paged.',
  kind: 'read',
  pack: 'core',
  storeScope: 'global',
  cost: 0,
  inputSchema: z.object({}),
  async handler(_args, ctx) {
    const { connections, defaultName } = ctx.stores;
    const listed = connections.map(describeConnection);
    return shapeResult(ctx, {
      summary:
        listed.length === 0
          ? `storeadmin-bridge ${VERSION}: no store is configured.`
          : `storeadmin-bridge ${VERSION}: ${listed.length} store${listed.length === 1 ? '' : 's'} configured.`,
      notes: [
        ...(listed.length === 0
          ? ['Set the address and the credential of a store: see docs/reference/configuration.md.']
          : listed.map(
              (c) =>
                `${c['name']}${c['name'] === defaultName ? ' (default)' : ''}: ${c['url']}, ${c['platform']}, signs in as ${c['signIn']}.`,
            )),
        'This early version has no tools that read a store yet.',
        'Unofficial project, not affiliated with or endorsed by Adobe. Read-only.',
      ],
      structured: {
        version: VERSION,
        connections: listed,
        defaultConnection: defaultName ?? null,
        tools: ctx.grantedTools,
      },
    });
  },
});
