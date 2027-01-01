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
  createTaskHost,
  type FetchLike,
  LimiterPool,
  type Logger,
  MemoryWriteApprovals,
  newRequestId,
  outboundFetch,
  Profiles,
  QueryCache,
  systemClock,
  type ToolContext,
  Toolset,
  TtlCache,
  webCryptoRandom,
} from '@storeadmin-bridge/core';
import type { Config, Env } from './config.ts';
import { type LoadedExtensions, loadExtensions } from './extension/load.ts';
import { LoginFile, stateDir } from './logins.ts';
import { ProfileFile } from './profile-file.ts';
import { exportOnExit, startProcessTelemetry } from './telemetry.ts';

/** A look at a store may read its list of endpoints, which is much larger than the answer of a tool. */
export const LOOK = { maxResponseBytes: 16 * 1024 * 1024, requestTimeoutMs: 30_000, callBudget: 15 };

export interface Host {
  readonly toolset: Toolset;
  readonly profiles: Profiles;
  readonly contextFor: () => ToolContext;
}

export interface HostOptions {
  /** The tools that are offered may have changed. */
  readonly onChange?: () => void;
  readonly fetch?: FetchLike;
  readonly extensions?: LoadedExtensions;
}

/** Labels of extensions: small lists that rarely change. */
const LABELS = { max: 200, ttlMs: 600_000 };

/** Everything that lives as long as the process. */
export function createHost(given: Config, env: Env, logger: Logger, options: HostOptions = {}): Host {
  const config = options.extensions === undefined ? given : { ...given, ...options.extensions.switched };
  const { limits } = config;
  const dir = stateDir(env);
  const queryCache = config.cache === true ? new QueryCache({ clock: systemClock }) : undefined;
  const stores = createStores(config.connections, config.defaultConnection, {
    ...(queryCache === undefined ? {} : { queryCache }),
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
  const toolset = new Toolset({
    registry: options.extensions?.registry ?? builtInRegistry(),
    stores,
    profiles,
    available: options.extensions?.available ?? [],
    maxCost: limits.callBudget,
  });
  // One person and one process: approved in the client, counted here, and noted in the log. It is the only record of a
  // change, so SAB_LOG_LEVEL does not silence it.
  const writes = config.connections.some((c) => c.writes !== undefined)
    ? new MemoryWriteApprovals({
        clock: systemClock,
        random: webCryptoRandom,
        logger: logger.child({}, 'info'),
        dailyLimit: config.writeLimits.perDay,
        priceChangePct: config.writeLimits.priceChangePct,
      })
    : undefined;
  const labels = new TtlCache<ReadonlyMap<string, string>>({ ...LABELS, clock: systemClock });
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
      labels,
      ...(queryCache === undefined ? {} : { queryCache }),
      ...(writes === undefined ? {} : { writes }),
      grantedTools: [],
    }),
  };
}

export async function startStdio(config: Config, env: Env): Promise<void> {
  const logger = createLogger({ level: config.logLevel });
  const extensions = await loadExtensions(config);
  const servers = new Set<ChangingServer>();
  const offered = () => host.toolset.offered().map((t) => t.name);
  const host = createHost(config, env, logger, {
    extensions,
    onChange: () => {
      const names = offered();
      for (const s of servers) s.offer(names);
    },
  });
  const telemetry =
    config.telemetry === undefined
      ? undefined
      : startProcessTelemetry(config.telemetry, { host: 'stdio', logger });
  if (telemetry !== undefined) exportOnExit(telemetry);
  await host.profiles.load();
  host.profiles.start();
  for (const { manifest: m, digest } of extensions.loaded)
    logger.info('extension', { id: m.id, version: m.version, digest });
  for (const { declaration: d, digest } of extensions.code)
    logger.info('extension', { id: d.id, version: d.version, digest, code: true });
  logger.info('serving', { tools: offered().length, stores: config.connections.length });
  // One person and one process: every task is theirs, and ends with the process.
  const tasks = config.tasks === true ? createTaskHost({ logger }) : undefined;
  const hosting = tasks?.forRequest({ person: 'local', key: 'local', scope: '' }).hosting;
  if (tasks !== undefined) {
    logger.info(
      'SAB_TASKS is on: reports and code extensions may run as MCP Tasks for clients that ask (experimental)',
    );
    // The client is gone: stop reading, or the process would go on until the work ends.
    process.stdin.once('end', () => void tasks.close());
  }
  serveStdio(({ era }) => {
    const built = buildChangingServer({
      tools: host.toolset.possible(),
      offered: offered(),
      contextFor: host.contextFor,
      sessionful: true,
      ...(hosting === undefined || era !== 'modern' ? {} : { tasks: hosting }),
      ...(telemetry === undefined ? {} : { telemetry: telemetry.observer }),
      onToolCall: (e) => logger.info('tool call', { ...e }),
      onPrompt: (e) => logger.info('prompt', { ...e }),
      // Without a store there is nothing they could be about.
      ...(config.connections.length === 0 ? { guides: false } : {}),
    });
    servers.add(built);
    return built.server;
  });
}
