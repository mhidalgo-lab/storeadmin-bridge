// SPDX-License-Identifier: Apache-2.0
// stdio mode: one MCP connection per process, one fresh context per tool call. stdout carries only MCP frames: logs
// go to stderr through the redacting logger.

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import {
  buildMcpServer,
  CORE_TOOLS,
  createBudget,
  createLogger,
  createStores,
  LimiterPool,
  newRequestId,
  outboundFetch,
  systemClock,
  ToolRegistry,
  webCryptoRandom,
} from '@storeadmin-bridge/core';
import type { Config, Env } from './config.ts';
import { LoginFile, stateDir } from './logins.ts';

export function startStdio(config: Config, env: Env): void {
  const { limits } = config;
  const logger = createLogger({ level: config.logLevel });
  const stores = createStores(config.connections, config.defaultConnection, {
    fetch: outboundFetch,
    limiters: new LimiterPool(config.concurrency),
    savedLogins: new LoginFile(stateDir(env)),
    loginHint: (c) =>
      `Run "storeadmin-bridge login ${c.name}" in a terminal with the same settings, then ask again.`,
  });
  const registry = new ToolRegistry();
  for (const tool of CORE_TOOLS) registry.register(tool);
  const tools = registry.select({ maxCost: limits.callBudget });
  logger.info('serving', { tools: tools.length, stores: config.connections.length });
  serveStdio(() =>
    buildMcpServer({
      tools,
      contextFor: () => ({
        requestId: newRequestId(webCryptoRandom),
        clock: systemClock,
        random: webCryptoRandom,
        logger,
        budget: createBudget(limits.callBudget),
        limits,
        stores,
        grantedTools: [],
      }),
      onToolCall: (e) => logger.info('tool call', { ...e }),
    }),
  );
}
