// SPDX-License-Identifier: Apache-2.0
// What both smoke tests check: a real MCP client starts the server with `command` and calls whoami.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

export async function smoke(command: string, args: string[]): Promise<void> {
  const transport = new StdioClientTransport({
    command,
    args,
    env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'smoke', version: '0.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    if (tools.length !== 1 || tools[0]?.name !== 'whoami')
      throw new Error(`unexpected tools: ${tools.map((t) => t.name).join(', ')}`);
    // Without a store there are no prompts and resources.
    const can = client.getServerCapabilities();
    if (can?.prompts !== undefined || can?.resources !== undefined) throw new Error('unexpected prompts');
    const r = (await client.callTool({ name: 'whoami', arguments: {} })) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
    };
    if (r.isError === true || !r.content[0]?.text?.startsWith('storeadmin-bridge '))
      throw new Error('whoami did not answer');
  } finally {
    await client.close().catch(() => undefined);
  }
}
