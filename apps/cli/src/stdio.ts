// SPDX-License-Identifier: Apache-2.0
// stdio mode: one MCP connection per process, one fresh context per tool call. stdout carries only MCP frames: logs
// go to stderr through the redacting logger.

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import {
  buildMcpServer,
  CORE_TOOLS,
  createBudget,
  createLogger,
  DEFAULT_LIMITS,
  newRequestId,
  systemClock,
  ToolRegistry,
  webCryptoRandom,
} from '@storeadmin-bridge/core';

export function startStdio(): void {
  const logger = createLogger({ level: 'info' });
  const registry = new ToolRegistry();
  for (const tool of CORE_TOOLS) registry.register(tool);
  const tools = registry.select({ maxCost: DEFAULT_LIMITS.callBudget });
  logger.info('serving', { tools: tools.length });
  serveStdio(() =>
    buildMcpServer({
      tools,
      contextFor: () => ({
        requestId: newRequestId(webCryptoRandom),
        clock: systemClock,
        random: webCryptoRandom,
        logger,
        budget: createBudget(DEFAULT_LIMITS.callBudget),
        limits: DEFAULT_LIMITS,
        grantedTools: [],
      }),
      onToolCall: (e) => logger.info('tool call', { ...e }),
    }),
  );
}
