// SPDX-License-Identifier: Apache-2.0
// stdio mode: one MCP connection per process, one fresh context per tool call. stdout carries only MCP frames: logs
// go to stderr through the redacting logger.

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import {
  buildChangingServer,
  builtInRegistry,
  type ChangingServer,
  createBudget,
  createLogger,
  createStores,
  type FetchLike,
  LimiterPool,
  type Logger,
  newRequestId,
  outboundFetch,
  Profiles,
  systemClock,
  type ToolContext,
  Toolset,
  webCryptoRandom,
} from '@storeadmin-bridge/core';
import type { Config, Env } from './config.ts';
import { LoginFile, stateDir } from './logins.ts';
import { ProfileFile } from './profile-file.ts';

/** A look at a store may read its list of endpoints, which is much larger than the answer of a tool. */
const LOOK = { maxResponseBytes: 16 * 1024 * 1024, requestTimeoutMs: 30_000, callBudget: 15 };

export interface Host {
  readonly toolset: Toolset;
  readonly profiles: Profiles;
  readonly contextFor: () => ToolContext;
}

export interface HostOptions {
  /** The tools that are offered may have changed. */
  readonly onChange?: () => void;
  readonly fetch?: FetchLike;
}

/** Everything that lives as long as the process. */
export function createHost(config: Config, env: Env, logger: Logger, options: HostOptions = {}): Host {
  const { limits } = config;
  const dir = stateDir(env);
  const stores = createStores(config.connections, config.defaultConnection, {
    fetch: options.fetch ?? outboundFetch,
    limiters: new LimiterPool(config.concurrency),
    savedLogins: new LoginFile(dir),
    loginHint: (c) =>
      `Run "storeadmin-bridge login ${c.name}" in a terminal with the same settings, then ask again.`,
  });
  const profiles = new Profiles({
    sessions: () => config.connections.map((c) => stores.session(c.name)),
    contextFor: () => ({
      clock: systemClock,
      random: webCryptoRandom,
      budget: createBudget(LOOK.callBudget),
      limits: { ...limits, ...LOOK },
    }),
    cache: new ProfileFile(dir),
    onChange: (name) => {
      logger.info('store profile changed', { connection: name });
      options.onChange?.();
    },
  });
  const toolset = new Toolset({ registry: builtInRegistry(), stores, profiles, maxCost: limits.callBudget });
  return {
    toolset,
    profiles,
    contextFor: () => ({
      requestId: newRequestId(webCryptoRandom),
      clock: systemClock,
      random: webCryptoRandom,
      logger,
      budget: createBudget(limits.callBudget),
      limits,
      stores,
      toolset,
      grantedTools: [],
    }),
  };
}

export async function startStdio(config: Config, env: Env): Promise<void> {
  const logger = createLogger({ level: config.logLevel });
  const servers = new Set<ChangingServer>();
  const offered = () => host.toolset.offered().map((t) => t.name);
  const host = createHost(config, env, logger, {
    onChange: () => {
      const names = offered();
      for (const s of servers) s.offer(names);
    },
  });
  await host.profiles.load();
  host.profiles.start();
  logger.info('serving', { tools: offered().length, stores: config.connections.length });
  serveStdio(() => {
    const built = buildChangingServer({
      tools: host.toolset.possible(),
      offered: offered(),
      contextFor: host.contextFor,
      onToolCall: (e) => logger.info('tool call', { ...e }),
    });
    servers.add(built);
    return built.server;
  });
}
